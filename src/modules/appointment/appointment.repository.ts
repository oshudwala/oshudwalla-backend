import crypto from 'crypto';
import { AppointmentStatus, QueueStatus, RoleName } from '@prisma/client';
import { prisma } from '../../config/prisma';
import { ApiError } from '../../utils/apiError';
import {
    DEFAULT_SLOT_CAPACITY,
    matchesScheduleOnDate,
    resolveEffectiveScheduleCapacity,
} from '../schedule/schedule.service';

type Actor = { id: string; role: RoleName };

export const findPharmacyDoctorContext = (pharmacyDoctorId: string) =>
    prisma.pharmacyDoctor.findUnique({
        where: { id: pharmacyDoctorId },
        include: {
            doctor: { select: { id: true, userId: true, fullName: true } },
            pharmacy: { select: { id: true, name: true, status: true } },
        },
    });

export const findActiveStaffLink = (userId: string, pharmacyId: string) =>
    prisma.pharmacyStaff.findFirst({
        where: { userId, pharmacyId, isActive: true },
    });

export const findAppointmentById = (id: string) =>
    prisma.appointment.findUnique({
        where: { id },
        include: {
            slot: true,
            pharmacyDoctor: {
                include: {
                    doctor: { select: { id: true, userId: true, fullName: true } },
                    pharmacy: { select: { id: true, name: true } },
                },
            },
        },
    });

export const bookAppointmentTx = (
    patientId: string,
    body: any,
    actor: Actor
) =>
    prisma.$transaction(
        async (tx) => {
            const idempotencyKey = body.idempotencyKey ? String(body.idempotencyKey).trim() : null;
            const reason = body.reason ? String(body.reason).trim() : null;

            if (idempotencyKey) {
                const existing = await tx.appointment.findUnique({
                    where: { patientId_idempotencyKey: { patientId, idempotencyKey } },
                });
                if (existing) return existing;
            }

            if (!body.slotId) {
                const rawDate = String(body.date || body.slotDate || '').slice(0, 10);
                if (!body.pharmacyDoctorId || !rawDate) {
                    throw new ApiError(400, 'pharmacyDoctorId and date are required');
                }
                const targetDate = new Date(`${rawDate}T00:00:00.000Z`);

                const [pdc, activeSchedules, existingActiveCount] = await Promise.all([
                    tx.pharmacyDoctor.findUnique({
                        where: { id: body.pharmacyDoctorId },
                        include: { pharmacy: { select: { status: true } } },
                    }),
                    tx.doctorSchedule.findMany({
                        where: { pharmacyDoctorId: body.pharmacyDoctorId, isActive: true },
                    }),
                    tx.appointment.count({
                        where: {
                            pharmacyDoctorId: body.pharmacyDoctorId,
                            appointmentDate: targetDate,
                            status: { not: 'CANCELLED' },
                        },
                    }),
                ]);
                if (!pdc || !pdc.isActive || pdc.pharmacy.status !== 'ACTIVE') {
                    throw new ApiError(400, 'Doctor or pharmacy is not active');
                }

                // Enforce assigned capacity (or default 25 when no schedules/slots are assigned)
                const key = targetDate.toISOString().slice(0, 10);
                const dow = targetDate.getUTCDay();
                const wom = Math.ceil(targetDate.getUTCDate() / 7);
                const matched = activeSchedules.filter((s) =>
                    matchesScheduleOnDate(s, targetDate, key, dow, wom)
                );
                let maxDayCapacity = DEFAULT_SLOT_CAPACITY;
                if (activeSchedules.length > 0 && matched.length > 0) {
                    const computedCap = matched.reduce((sum, s) => {
                        const span = Math.max(5, Number(s.endMinute) - Number(s.startMinute));
                        const dur = Math.max(5, Number(s.slotDurationMinutes || span));
                        const windowCount = Math.max(1, Math.floor(span / dur));
                        return sum + windowCount * resolveEffectiveScheduleCapacity(s);
                    }, 0);
                    if (computedCap > 0) maxDayCapacity = computedCap;
                }
                if (existingActiveCount >= maxDayCapacity) {
                    throw new ApiError(409, 'All assigned slots for this doctor on the selected date are full.');
                }

                // Token issue first: row-locks QueueDay, so concurrent bookings serialize
                const qd = await tx.queueDay.upsert({
                    where: { pharmacyDoctorId_queueDate: { pharmacyDoctorId: pdc.id, queueDate: targetDate } },
                    create: { pharmacyDoctorId: pdc.id, queueDate: targetDate, lastTokenIssued: 1, status: 'OPEN' },
                    update: { lastTokenIssued: { increment: 1 } },
                });

                // Multiple bookings allowed from the same patient/number

                const apptNo = `APT-${Date.now()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
                const appt = await tx.appointment.create({
                    data: {
                        appointmentNumber: apptNo,
                        patientId,
                        pharmacyDoctorId: pdc.id,
                        appointmentDate: targetDate,
                        tokenNumber: qd.lastTokenIssued,
                        status: 'BOOKED',
                        feePaise: (() => {
                            const reqStart = body.startMinute != null ? Number(body.startMinute) : null;
                            const chosenSched =
                                (reqStart != null
                                    ? matched.find((s) => reqStart >= Number(s.startMinute) && reqStart < Number(s.endMinute))
                                    : null) || matched[0];
                            return chosenSched?.consultationFeePaise != null
                                ? Number(chosenSched.consultationFeePaise)
                                : pdc.consultationFeePaise;
                        })(),
                        reason,
                        idempotencyKey,
                    },
                });
                await tx.auditLog.create({
                    data: {
                        actorId: actor.id,
                        actorRole: actor.role,
                        action: 'APPOINTMENT_BOOKED',
                        entityType: 'Appointment',
                        entityId: appt.id,
                        after: appt as any,
                    },
                });
                return appt;
            }

            const slotId = body.slotId;
            if (!slotId) throw new ApiError(400, 'Appointment slot could not be identified');

            // Lock the slot row to prevent concurrent overbooking
            const lockedSlots = await tx.$queryRaw<
                Array<{ id: string; pharmacyDoctorId: string; slotDate: Date; startMinute: number; endMinute: number; capacity: number; bookedCount: number; status: string; consultationFeePaise?: number | null; }>
            >`SELECT id, "pharmacyDoctorId", "consultationFeePaise", "slotDate", "startMinute", "endMinute", capacity, "bookedCount", status FROM appointment_slots WHERE id = ${slotId}::uuid FOR UPDATE`;

            const slot = lockedSlots[0];
            if (!slot) throw new ApiError(404, 'Appointment slot not found');
            if (slot.status !== 'OPEN') throw new ApiError(400, 'This slot is blocked and not open for booking');
            if (slot.bookedCount >= slot.capacity) {
                const slotRules = await tx.doctorSchedule.findMany({
                    where: { pharmacyDoctorId: slot.pharmacyDoctorId, isActive: true },
                });
                const slotKey = new Date(slot.slotDate).toISOString().slice(0, 10);
                const slotDateObj = new Date(`${slotKey}T00:00:00.000Z`);
                const matchedCap = slotRules
                    .filter(
                        (r) =>
                            matchesScheduleOnDate(r, slotDateObj, slotKey, slotDateObj.getUTCDay(), Math.ceil(slotDateObj.getUTCDate() / 7)) &&
                            slot.startMinute >= r.startMinute &&
                            slot.endMinute <= r.endMinute
                    )
                    .reduce((mx, r) => Math.max(mx, resolveEffectiveScheduleCapacity(r)), 0);
                if (matchedCap > slot.capacity) {
                    slot.capacity = matchedCap;
                    await tx.appointmentSlot.update({
                        where: { id: slot.id },
                        data: { capacity: matchedCap },
                    });
                }
            }
            if (slot.bookedCount >= slot.capacity) throw new ApiError(409, 'This slot is already full');

            const pd = await tx.pharmacyDoctor.findUnique({
                where: { id: slot.pharmacyDoctorId },
                include: { pharmacy: { select: { status: true } } },
            });
            if (!pd || !pd.isActive || pd.pharmacy.status !== 'ACTIVE') {
                throw new ApiError(400, 'Doctor or pharmacy is not active');
            }

            // Increment slot bookedCount
            await tx.appointmentSlot.update({
                where: { id: slot.id },
                data: { bookedCount: { increment: 1 } },
            });

            // Atomically issue next token number for (pharmacyDoctorId, slotDate)
            const queueDay = await tx.queueDay.upsert({
                where: {
                    pharmacyDoctorId_queueDate: {
                        pharmacyDoctorId: slot.pharmacyDoctorId,
                        queueDate: slot.slotDate,
                    },
                },
                create: {
                    pharmacyDoctorId: slot.pharmacyDoctorId,
                    queueDate: slot.slotDate,
                    lastTokenIssued: 1,
                    status: 'OPEN',
                },
                update: {
                    lastTokenIssued: { increment: 1 },
                },
            });

            const appointmentNumber = `APT-${Date.now()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

            const appointment = await tx.appointment.create({
                data: {
                    appointmentNumber,
                    patientId,
                    pharmacyDoctorId: slot.pharmacyDoctorId,
                    slotId: slot.id,
                    appointmentDate: slot.slotDate,
                    tokenNumber: queueDay.lastTokenIssued,
                    status: 'BOOKED',
                    feePaise: slot.consultationFeePaise != null ? Number(slot.consultationFeePaise) : pd.consultationFeePaise,
                    reason,
                    idempotencyKey,
                },
                include: {
                    slot: { select: { id: true, slotDate: true, startMinute: true, endMinute: true } },
                },
            });

            await tx.auditLog.create({
                data: {
                    actorId: actor.id,
                    actorRole: actor.role,
                    action: 'APPOINTMENT_BOOKED',
                    entityType: 'Appointment',
                    entityId: appointment.id,
                    after: appointment as any,
                },
            });

            return appointment;
        },
        { maxWait: 10000, timeout: 30000 }
    );

export const listPatientAppointments = async (patientId: string) => {
    const appointments = await prisma.appointment.findMany({
        where: { patientId },
        orderBy: { bookedAt: 'desc' },
        include: {
            slot: { select: { id: true, slotDate: true, startMinute: true, endMinute: true } },
            pharmacyDoctor: {
                select: {
                    id: true,
                    doctor: {
                        select: {
                            id: true,
                            fullName: true,
                            qualifications: true,
                            specializations: { include: { specialization: true } },
                        },
                    },
                    pharmacy: { select: { id: true, name: true, city: true, line1: true, line2: true, phone: true } },
                },
            },
        },
    });

    const formatMinute = (min: number) => {
        const h = Math.floor(min / 60);
        const m = min % 60;
        const period = h >= 12 ? 'PM' : 'AM';
        const displayH = h % 12 === 0 ? 12 : h % 12;
        const displayM = m < 10 ? `0${m}` : m;
        return `${displayH}:${displayM} ${period}`;
    };

    return appointments.map((a: any) => {
        const doc = a.pharmacyDoctor?.doctor;
        const cln = a.pharmacyDoctor?.pharmacy;
        const spec = doc?.specializations?.map((s: any) => s.specialization?.name).filter(Boolean).join(', ') || 'General Physician';
        const slotTime = a.slot?.startMinute != null ? formatMinute(a.slot.startMinute) : null;
        const dateStr = a.appointmentDate ? new Date(a.appointmentDate).toLocaleDateString('en-IN', {
            day: 'numeric',
            month: 'short',
            year: 'numeric',
        }) : 'Scheduled';

        return {
            ...a,
            doctorName: doc?.fullName || 'Assigned Doctor',
            doctorSpecialization: spec,
            doctorDegree: doc?.qualifications || 'MBBS',
            clinicName: cln?.name || 'Chamber Clinic',
            clinicAddress: [cln?.line1, cln?.line2, cln?.city].filter(Boolean).join(', '),
            date: dateStr,
            slotTime,
            fee: ((a.feePaise || 0) / 100).toFixed(0),
        };
    });
};

export const listPharmacyDoctorAppointments = (pharmacyDoctorId: string, appointmentDate?: Date) =>
    prisma.appointment.findMany({
        where: {
            pharmacyDoctorId,
            ...(appointmentDate ? { appointmentDate } : {}),
        },
        orderBy: [{ appointmentDate: 'asc' }, { tokenNumber: 'asc' }],
        include: {
            patient: {
                select: {
                    id: true,
                    fullName: true,
                    phone: true,
                    email: true,
                    patientProfile: { select: { dateOfBirth: true, gender: true, medicalNotes: true } },
                },
            },
            slot: { select: { id: true, startMinute: true, endMinute: true } },
        },
    });

export const cancelAppointmentTx = (appointment: any, cancelReason: string | null, actor: Actor) =>
    prisma.$transaction(
        async (tx) => {
            const oldToken = appointment.tokenNumber;

            // Free up the token number safely (negative value avoids unique collision)
            const minNeg = await tx.appointment.aggregate({
                where: {
                    pharmacyDoctorId: appointment.pharmacyDoctorId,
                    appointmentDate: appointment.appointmentDate,
                    tokenNumber: { lt: 0 },
                },
                _min: { tokenNumber: true },
            });
            const archivedToken = (minNeg._min.tokenNumber ?? 0) - 1;

            const updated = await tx.appointment.update({
                where: { id: appointment.id },
                data: {
                    status: 'CANCELLED',
                    tokenNumber: archivedToken,
                    cancelledAt: new Date(),
                    cancelReason,
                },
            });

            if (appointment.slotId) {
                await tx.appointmentSlot.update({
                    where: { id: appointment.slotId },
                    data: { bookedCount: { decrement: 1 } },
                });
            }

            // Shift all higher active tokens down by 1 (e.g. #3 -> #2, #4 -> #3)
            const higherAppointments = await tx.appointment.findMany({
                where: {
                    pharmacyDoctorId: appointment.pharmacyDoctorId,
                    appointmentDate: appointment.appointmentDate,
                    status: { not: 'CANCELLED' },
                    tokenNumber: { gt: oldToken },
                },
                orderBy: { tokenNumber: 'asc' },
            });

            const shifted: Array<{ id: string; patientId: string; oldToken: number; newToken: number }> = [];
            for (const item of higherAppointments) {
                const newToken = item.tokenNumber - 1;
                await tx.appointment.update({
                    where: { id: item.id },
                    data: { tokenNumber: newToken },
                });
                shifted.push({
                    id: item.id,
                    patientId: item.patientId,
                    oldToken: item.tokenNumber,
                    newToken,
                });
            }

            // Recalculate QueueDay lastTokenIssued so next booking gets exact next serial
            const maxActive = await tx.appointment.aggregate({
                where: {
                    pharmacyDoctorId: appointment.pharmacyDoctorId,
                    appointmentDate: appointment.appointmentDate,
                    status: { not: 'CANCELLED' },
                    tokenNumber: { gt: 0 },
                },
                _max: { tokenNumber: true },
            });

            await tx.queueDay.updateMany({
                where: {
                    pharmacyDoctorId: appointment.pharmacyDoctorId,
                    queueDate: appointment.appointmentDate,
                },
                data: {
                    lastTokenIssued: maxActive._max.tokenNumber ?? 0,
                },
            });

            await tx.auditLog.create({
                data: {
                    actorId: actor.id,
                    actorRole: actor.role,
                    action: 'APPOINTMENT_CANCELLED',
                    entityType: 'Appointment',
                    entityId: appointment.id,
                    before: { status: appointment.status, tokenNumber: oldToken } as any,
                    after: { status: updated.status, cancelReason, shiftedCount: shifted.length } as any,
                },
            });

            return { ...updated, shifted };
        },
        { maxWait: 10000, timeout: 30000 }
    );

export const updateAppointmentStatusTx = (
    appointment: any,
    status: AppointmentStatus,
    doctorNotes: string | undefined,
    actor: Actor
) =>
    prisma.$transaction(
        async (tx) => {
            const now = new Date();
            const data: any = { status };
            if (status === 'CHECKED_IN') data.checkedInAt = now;
            if (status === 'IN_CONSULTATION') { data.startedAt = now; data.completedAt = null; }
            if (status === 'COMPLETED') data.completedAt = now;
            if (doctorNotes !== undefined) data.doctorNotes = doctorNotes;

            const updated = await tx.appointment.update({
                where: { id: appointment.id },
                data,
            });

            if (status === 'IN_CONSULTATION') {
                await tx.queueDay.upsert({
                    where: {
                        pharmacyDoctorId_queueDate: {
                            pharmacyDoctorId: appointment.pharmacyDoctorId,
                            queueDate: appointment.appointmentDate,
                        },
                    },
                    create: {
                        pharmacyDoctorId: appointment.pharmacyDoctorId,
                        queueDate: appointment.appointmentDate,
                        lastTokenIssued: appointment.tokenNumber,
                        currentTokenNumber: appointment.tokenNumber,
                        status: 'OPEN',
                    },
                    update: {
                        currentTokenNumber: appointment.tokenNumber,
                    },
                });
            }

            await tx.auditLog.create({
                data: {
                    actorId: actor.id,
                    actorRole: actor.role,
                    action: 'APPOINTMENT_STATUS_UPDATED',
                    entityType: 'Appointment',
                    entityId: appointment.id,
                    before: { status: appointment.status } as any,
                    after: { status: updated.status } as any,
                },
            });

            return updated;
        },
        { maxWait: 10000, timeout: 30000 }
    );

export const getQueueForDate = async (pharmacyDoctorId: string, queueDate: Date) => {
    const [queueDay, appointments] = await prisma.$transaction([
        prisma.queueDay.findUnique({
            where: { pharmacyDoctorId_queueDate: { pharmacyDoctorId, queueDate } },
        }),
        prisma.appointment.findMany({
            where: {
                pharmacyDoctorId,
                appointmentDate: queueDate,
                status: { in: ['BOOKED', 'CHECKED_IN', 'IN_CONSULTATION', 'COMPLETED'] },
            },
            orderBy: { tokenNumber: 'asc' },
            select: {
                id: true,
                appointmentNumber: true,
                tokenNumber: true,
                status: true,
            },
        }),
    ]);

    return {
        queueDate: queueDate.toISOString().slice(0, 10),
        status: queueDay?.status ?? 'OPEN',
        currentTokenNumber: queueDay?.currentTokenNumber ?? null,
        lastTokenIssued: queueDay?.lastTokenIssued ?? 0,
        appointments,
    };
};

export const updateQueueStatusTx = (pharmacyDoctorId: string, queueDate: Date, status: QueueStatus, actor: Actor) =>
    prisma.$transaction(
        async (tx) => {
            const queueDay = await tx.queueDay.upsert({
                where: { pharmacyDoctorId_queueDate: { pharmacyDoctorId, queueDate } },
                create: { pharmacyDoctorId, queueDate, status },
                update: { status },
            });

            await tx.auditLog.create({
                data: {
                    actorId: actor.id,
                    actorRole: actor.role,
                    action: 'QUEUE_STATUS_UPDATED',
                    entityType: 'QueueDay',
                    entityId: queueDay.id,
                    after: { status: queueDay.status, queueDate } as any,
                },
            });

            return queueDay;
        },
        { maxWait: 10000, timeout: 30000 }
    );
