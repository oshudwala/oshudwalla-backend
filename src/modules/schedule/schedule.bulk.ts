import { Request, Response, NextFunction } from 'express';
import { RoleName } from '@prisma/client';
import { prisma } from '../../config/prisma';
import { ApiError } from '../../utils/apiError';
import { generateSlots, DEFAULT_SLOT_CAPACITY, resolveEffectiveScheduleCapacity } from './schedule.service';
import { flushDoctorPublicCache } from '../doctor/doctor.routes';
import { clearPharmacyPublicCache } from '../pharmacy/pharmacy.routes';

type Actor = { id: string; role: RoleName };

const toUtcDate = (iso: string): Date => new Date(`${iso}T00:00:00.000Z`);
const fmtMin = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const getWeekOfMonth = (d: Date) => Math.ceil(d.getUTCDate() / 7);

const rulesOverlap = (a: any, b: any): boolean => {
    const aStartsBeforeBEnds = !b.validTo || a.validFrom <= b.validTo;
    const bStartsBeforeAEnds = !a.validTo || b.validFrom <= a.validTo;
    if (!aStartsBeforeBEnds || !bStartsBeforeAEnds) return false;

    const timeOverlap = a.startMinute < b.endMinute && b.startMinute < a.endMinute;
    if (!timeOverlap) return false;

    if (a.recurrenceType === 'DAILY' || b.recurrenceType === 'DAILY') return true;
    if (a.recurrenceType === 'SPECIFIC_DATE' && b.recurrenceType === 'SPECIFIC_DATE') {
        return a.specificDate?.toISOString().slice(0, 10) === b.specificDate?.toISOString().slice(0, 10);
    }
    if (a.recurrenceType === 'SPECIFIC_DATE' && b.recurrenceType === 'MONTHLY_WEEK_DAY') {
        return a.specificDate != null && a.specificDate.getUTCDay() === b.dayOfWeek && getWeekOfMonth(a.specificDate) === b.weekOfMonth;
    }
    if (a.recurrenceType === 'MONTHLY_WEEK_DAY' && b.recurrenceType === 'SPECIFIC_DATE') {
        return b.specificDate != null && b.specificDate.getUTCDay() === a.dayOfWeek && getWeekOfMonth(b.specificDate) === a.weekOfMonth;
    }
    if (a.recurrenceType === 'MONTHLY_WEEK_DAY' && b.recurrenceType === 'MONTHLY_WEEK_DAY') {
        return a.dayOfWeek === b.dayOfWeek && a.weekOfMonth === b.weekOfMonth;
    }
    return a.dayOfWeek === b.dayOfWeek;
};

/**
 * GET /schedules/assignments/all
 * Single DB query returning all clinic-doctor assignments with their active schedules.
 * Replaces 40-70 N+1 HTTP calls from AdminAssignDoctorsPage.
 */
export const listAllAssignmentsFast = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const user = (req as any).user;
        const role = String(user?.role || '');

        let pharmacyFilter: any = undefined;
        if (role !== 'SUPER_ADMIN') {
            const links = await prisma.pharmacyStaff.findMany({
                where: { userId: user.userId, isActive: true },
                select: { pharmacyId: true },
            });
            const ids = links.map((l) => l.pharmacyId);
            if (ids.length === 0) {
                return res.status(200).json({ success: true, data: [] });
            }
            pharmacyFilter = { in: ids };
        }

        const rows = await prisma.pharmacyDoctor.findMany({
            where: pharmacyFilter ? { pharmacyId: pharmacyFilter } : undefined,
            orderBy: { createdAt: 'desc' },
            include: {
                pharmacy: {
                    select: { id: true, name: true, line1: true, line2: true, city: true, status: true },
                },
                doctor: {
                    select: {
                        id: true,
                        fullName: true,
                        qualifications: true,
                        specializations: {
                            include: { specialization: { select: { name: true } } },
                        },
                    },
                },
                schedules: {
                    where: { isActive: true },
                    orderBy: [{ startMinute: 'asc' }, { dayOfWeek: 'asc' }],
                },
            },
        });

        const formatted = rows
            .filter((pd) => pd.pharmacy && pd.doctor)
            .map((pd) => {
                const specList = Array.isArray(pd.doctor.specializations)
                    ? pd.doctor.specializations
                          .map((ds: any) => ds?.specialization?.name)
                          .filter(Boolean)
                          .join(', ')
                    : '';

                return {
                    id: pd.id,
                    pharmacyDoctorId: pd.id,
                    pharmacyId: pd.pharmacyId,
                    clinicId: pd.pharmacyId,
                    clinicName: pd.pharmacy.name,
                    clinicCity: pd.pharmacy.city || 'Kolkata',
                    clinicAddress: [pd.pharmacy.line1, pd.pharmacy.line2, pd.pharmacy.city].filter(Boolean).join(', '),
                    doctorId: pd.doctorId,
                    doctorName: pd.doctor.fullName || '',
                    doctorSpecialization: specList || 'Specialist',
                    doctorQualifications: pd.doctor.qualifications || '',
                    consultationFeePaise: pd.consultationFeePaise || 0,
                    isActive: pd.isActive,
                    createdAt: pd.createdAt,
                    schedules: (pd.schedules || []).map((s: any) => ({
                        ...s,
                        slotCapacity: resolveEffectiveScheduleCapacity(s),
                    })),
                };
            });

        return res.status(200).json({ success: true, data: formatted });
    } catch (err) {
        return next(err);
    }
};

/**
 * POST /schedules/bulk-sync
 * Atomic single-request assign/edit: upserts clinic fee, replaces old schedules (if replaceExisting),
 * checks conflicts in-memory with 1 DB read, bulk-inserts all new schedule rules, and triggers
 * 30-day slot generation asynchronously so Super Admin UI finishes in <500ms.
 */
export const bulkSyncSchedules = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const user = (req as any).user;
        const actor: Actor = { id: user.userId, role: user.role as RoleName };
        const body = req.body || {};

        const replaceExisting = body.replaceExisting !== false;
        const rawRules = Array.isArray(body.rules) ? body.rules : [];
        const hasFee = body.consultationFeePaise !== undefined && body.consultationFeePaise !== null && body.consultationFeePaise !== '';
        const feePaise = hasFee ? Math.max(0, Math.round(Number(body.consultationFeePaise))) : undefined;

        const todayIstIso = new Date(Date.now() + 330 * 60 * 1000).toISOString().slice(0, 10);
        const todayUtc = toUtcDate(todayIstIso);

        // Resolve authorization + target PharmacyDoctor
        let targetPharmacyId: string | null = body.pharmacyId || null;
        let existingPd: any = null;

        if (body.pharmacyDoctorId) {
            existingPd = await prisma.pharmacyDoctor.findUnique({
                where: { id: String(body.pharmacyDoctorId) },
                include: {
                    pharmacy: { select: { id: true, status: true } },
                    doctor: { select: { id: true, userId: true } },
                },
            });
            if (!existingPd) throw new ApiError(404, 'Doctor-clinic assignment not found');
            targetPharmacyId = existingPd.pharmacyId;
        }

        if (!targetPharmacyId) {
            throw new ApiError(400, 'pharmacyDoctorId or pharmacyId is required');
        }

        if (actor.role !== 'SUPER_ADMIN') {
            if (['PHARMACY', 'CLINIC', 'RECEPTIONIST'].includes(String(actor.role))) {
                const staffLink = await prisma.pharmacyStaff.findFirst({
                    where: { userId: actor.id, pharmacyId: targetPharmacyId, isActive: true },
                    select: { id: true },
                });
                if (!staffLink) throw new ApiError(403, 'You can only manage schedules for your own clinic');
            } else if (actor.role === 'DOCTOR') {
                if (!existingPd || existingPd.doctor?.userId !== actor.id) {
                    throw new ApiError(403, 'You can only manage your own schedule');
                }
            } else {
                throw new ApiError(403, 'Forbidden');
            }
        }

        // Parse & validate incoming rules up front
        const validRecs = new Set(['DAILY', 'WEEKLY', 'MONTHLY_WEEK_DAY', 'SPECIFIC_DATE']);
        const parsedRules: any[] = [];
        for (const r of rawRules) {
            const rec = String(r.recurrenceType || 'WEEKLY').toUpperCase();
            if (!validRecs.has(rec)) continue;
            const startMinute = Math.round(Number(r.startMinute));
            const endMinute = Math.round(Number(r.endMinute));
            if (!Number.isFinite(startMinute) || !Number.isFinite(endMinute) || startMinute < 0 || endMinute > 1440 || startMinute >= endMinute) {
                throw new ApiError(400, 'Each schedule rule must have valid startMinute < endMinute');
            }
            const specificDate = rec === 'SPECIFIC_DATE' && r.specificDate ? toUtcDate(String(r.specificDate).slice(0, 10)) : null;
            if (rec === 'SPECIFIC_DATE' && !specificDate) {
                throw new ApiError(400, 'specificDate is required for SPECIFIC_DATE recurrence');
            }
            const dayOfWeek = rec === 'SPECIFIC_DATE' && specificDate
                ? specificDate.getUTCDay()
                : rec === 'DAILY'
                ? 0
                : Math.max(0, Math.min(6, Math.round(Number(r.dayOfWeek ?? 0))));
            const weekOfMonth = rec === 'MONTHLY_WEEK_DAY' ? Math.max(1, Math.min(5, Math.round(Number(r.weekOfMonth ?? 1)))) : null;
            const slotDurationMinutes = Math.min(
                240,
                Math.max(5, Math.round(Number(r.slotDurationMinutes || (endMinute - startMinute))))
            );
            const slotCapacity = Math.min(
                200,
                Math.max(1, Math.round(Number(r.slotCapacity || DEFAULT_SLOT_CAPACITY)))
            );
            const slotFeePaise =
                r.consultationFeePaise !== undefined && r.consultationFeePaise !== null && r.consultationFeePaise !== ''
                    ? Math.max(0, Math.round(Number(r.consultationFeePaise)))
                    : null;
            const validFrom = r.validFrom ? toUtcDate(String(r.validFrom).slice(0, 10)) : todayUtc;
            const validTo = r.validTo ? toUtcDate(String(r.validTo).slice(0, 10)) : null;

            parsedRules.push({
                recurrenceType: rec as any,
                dayOfWeek,
                weekOfMonth,
                specificDate,
                startMinute,
                endMinute,
                slotDurationMinutes,
                slotCapacity,
                consultationFeePaise: slotFeePaise,
                validFrom,
                validTo,
                isActive: true,
            });
        }

        // Single atomic transaction
        const txResult = await prisma.$transaction(
            async (tx) => {
                let pd = existingPd;

                if (!pd) {
                    const doctorId = String(body.doctorId || '').trim();
                    if (!doctorId) throw new ApiError(400, 'doctorId is required');
                    const found = await tx.pharmacyDoctor.findFirst({
                        where: { pharmacyId: targetPharmacyId!, doctorId },
                    });
                    if (found) {
                        pd = await tx.pharmacyDoctor.update({
                            where: { id: found.id },
                            data: {
                                isActive: true,
                                ...(feePaise !== undefined ? { consultationFeePaise: feePaise } : {}),
                            },
                        });
                    } else {
                        pd = await tx.pharmacyDoctor.create({
                            data: {
                                pharmacyId: targetPharmacyId!,
                                doctorId,
                                consultationFeePaise: feePaise ?? 0,
                                isActive: true,
                            },
                        });
                    }
                } else if (feePaise !== undefined || pd.isActive === false) {
                    pd = await tx.pharmacyDoctor.update({
                        where: { id: pd.id },
                        data: {
                            isActive: true,
                            ...(feePaise !== undefined ? { consultationFeePaise: feePaise } : {}),
                        },
                    });
                }

                // Single query for all active schedules of this doctor across clinics
                const existingDoctorSchedules = await tx.doctorSchedule.findMany({
                    where: {
                        isActive: true,
                        pharmacyDoctor: { doctorId: pd.doctorId, isActive: true },
                    },
                    include: {
                        pharmacyDoctor: { include: { pharmacy: { select: { name: true } } } },
                    },
                });

                const otherSchedules = replaceExisting
                    ? existingDoctorSchedules.filter((s) => s.pharmacyDoctorId !== pd.id)
                    : existingDoctorSchedules;

                const toInsert: any[] = [];
                let skipped = 0;

                for (const inc of parsedRules) {
                    // Check duplicate if appending
                    if (!replaceExisting) {
                        const isDup = existingDoctorSchedules.some(
                            (x) =>
                                x.pharmacyDoctorId === pd.id &&
                                x.recurrenceType === inc.recurrenceType &&
                                x.dayOfWeek === inc.dayOfWeek &&
                                (x.weekOfMonth ?? null) === (inc.weekOfMonth ?? null) &&
                                (x.specificDate ? x.specificDate.toISOString().slice(0, 10) : '') ===
                                    (inc.specificDate ? inc.specificDate.toISOString().slice(0, 10) : '') &&
                                x.startMinute === inc.startMinute &&
                                x.endMinute === inc.endMinute
                        );
                        if (isDup) {
                            skipped += 1;
                            continue;
                        }
                    }

                    // Check cross-clinic conflict
                    for (const ex of otherSchedules) {
                        if (rulesOverlap(inc, ex)) {
                            throw new ApiError(
                                409,
                                `Timing conflict! Doctor already has a schedule at "${ex.pharmacyDoctor.pharmacy.name}" (${fmtMin(ex.startMinute)} - ${fmtMin(ex.endMinute)})`
                            );
                        }
                    }

                    // Check intra-payload conflict
                    for (const prev of toInsert) {
                        if (rulesOverlap(inc, prev)) {
                            throw new ApiError(
                                409,
                                `Overlapping slots inside request (${fmtMin(inc.startMinute)} - ${fmtMin(inc.endMinute)})`
                            );
                        }
                    }

                    toInsert.push({ ...inc, pharmacyDoctorId: pd.id });
                }

                if (replaceExisting) {
                    await tx.doctorSchedule.updateMany({
                        where: { pharmacyDoctorId: pd.id, isActive: true },
                        data: { isActive: false },
                    });
                    await tx.appointmentSlot.deleteMany({
                        where: {
                            pharmacyDoctorId: pd.id,
                            slotDate: { gte: todayUtc },
                            bookedCount: 0,
                        },
                    });
                }

                if (toInsert.length > 0) {
                    await tx.doctorSchedule.createMany({ data: toInsert });
                }

                await tx.auditLog.create({
                    data: {
                        actorId: actor.id,
                        actorRole: actor.role,
                        action: replaceExisting ? 'DOCTOR_SCHEDULES_BULK_UPDATED' : 'DOCTOR_SCHEDULES_BULK_CREATED',
                        entityType: 'PharmacyDoctor',
                        entityId: pd.id,
                        after: {
                            createdCount: toInsert.length,
                            skippedCount: skipped,
                            consultationFeePaise: pd.consultationFeePaise,
                        } as any,
                    },
                });

                return {
                    pharmacyDoctorId: pd.id,
                    created: toInsert.length,
                    skipped,
                    failed: [] as string[],
                };
            },
            { maxWait: 10000, timeout: 30000 }
        );

        flushDoctorPublicCache();
        clearPharmacyPublicCache();

        // Fire-and-forget 30-day slot pre-generation in background (UI does not block!)
        if (txResult.created > 0) {
            const toDate = new Date(todayUtc.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
            void generateSlots(
                {
                    pharmacyDoctorId: txResult.pharmacyDoctorId,
                    fromDate: todayIstIso,
                    toDate,
                },
                actor
            ).catch(() => {
                /* Non-fatal: fetchSlots also computes slots dynamically on demand */
            });
        }

        return res.status(200).json({ success: true, data: txResult });
    } catch (err) {
        return next(err);
    }
};
