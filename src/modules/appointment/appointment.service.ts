import { prisma } from '../../config/prisma';
import { AppointmentStatus, QueueStatus, RoleName } from '@prisma/client';
import { ApiError } from '../../utils/apiError';
import * as repo from './appointment.repository';
import * as notificationService from '../notification/notification.service';
import { getIO } from '../../config/socket';
import { getConsultationSessions, todayIstIso } from '../schedule/schedule.service';

type Actor = { id: string; role: RoleName };

const toUtcDate = (iso: string): Date => new Date(`${iso}T00:00:00.000Z`);
const todayUtcDate = (): Date => toUtcDate(new Date().toISOString().slice(0, 10));


const emitQueueUpdate = (pharmacyDoctorId: string, appointmentDate: Date | string, action: string, meta: Record<string, any> = {}) => {
    try {
        const io = getIO();
        if (!io) return;
        const dateStr = typeof appointmentDate === "string"
            ? appointmentDate.slice(0, 10)
            : new Date(appointmentDate).toISOString().slice(0, 10);
        io.emit("queue:updated", {
            pharmacyDoctorId,
            queueDate: dateStr,
            action,
            ...meta,
            timestamp: new Date().toISOString(),
        });
    } catch (err) {
        console.warn("[Queue Socket Emit Warning]:", (err as any)?.message || err);
    }
};

const safeNotify = async (userId: string | undefined | null, payload: {
    eventType: string;
    title: string;
    body: string;
    priority?: 'LOW' | 'NORMAL' | 'HIGH' | 'URGENT';
    data?: Record<string, any>;
}) => {
    if (!userId) return;
    try {
        await notificationService.createNotification(userId, {
            userId,
            category: 'APPOINTMENT',
            eventType: payload.eventType,
            title: payload.title,
            body: payload.body,
            priority: payload.priority || 'NORMAL',
            data: payload.data || {},
        });
    } catch (err) {
        console.warn('[Appointment Notification Warning]:', (err as any)?.message || err);
    }
};

const assertCanManageClinicQueue = async (pharmacyDoctorId: string, actor: Actor) => {
    const pd = await repo.findPharmacyDoctorContext(pharmacyDoctorId);
    if (!pd) throw new ApiError(404, 'Doctor-pharmacy assignment not found');

    if (actor.role === 'SUPER_ADMIN') return pd;

    if (actor.role === 'PHARMACY' || actor.role === 'RECEPTIONIST') {
        const staff = await repo.findActiveStaffLink(actor.id, pd.pharmacyId);
        if (!staff) throw new ApiError(403, 'You can only manage appointments/queue for your own pharmacy');
        return pd;
    }

    if (actor.role === 'DOCTOR') {
        if (pd.doctor.userId !== actor.id) throw new ApiError(403, 'You can only manage your own appointments');
        return pd;
    }

    throw new ApiError(403, 'Forbidden');
};

const assertValidConsultationDate = async (pharmacyDoctorId: string, dateIso: string) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateIso)) throw new ApiError(400, 'Date must be YYYY-MM-DD');
    if (dateIso < todayIstIso()) throw new ApiError(400, 'Cannot book an appointment for a past date');
    const r = await getConsultationSessions(pharmacyDoctorId, dateIso, dateIso);
    if (r.days.length === 0) {
        throw new ApiError(400, 'Doctor has no consultation at this clinic on the selected date');
    }
};

const normalizeGenderEnum = (val: any): 'MALE' | 'FEMALE' | 'OTHER' | null => {
    if (!val) return null;
    const upper = String(val).trim().toUpperCase();
    if (upper === 'MALE' || upper === 'M') return 'MALE';
    if (upper === 'FEMALE' || upper === 'F') return 'FEMALE';
    if (upper === 'OTHER' || upper === 'O') return 'OTHER';
    return null;
};

const formatGenderDisplay = (val: any): string | null => {
    const norm = normalizeGenderEnum(val);
    if (!norm) return null;
    return norm.charAt(0) + norm.slice(1).toLowerCase();
};

const computeAgeFromDob = (dob?: Date | string | null): number | null => {
    if (!dob) return null;
    const d = new Date(dob);
    if (Number.isNaN(d.getTime())) return null;
    const now = new Date();
    let age = now.getUTCFullYear() - d.getUTCFullYear();
    const mDiff = now.getUTCMonth() - d.getUTCMonth();
    if (mDiff < 0 || (mDiff === 0 && now.getUTCDate() < d.getUTCDate())) age -= 1;
    return age >= 0 && age <= 120 ? age : null;
};

const loadPatientVisitMetadata = async () => {
    try {
        const rows = await prisma.platformSetting.findMany({
            where: { key: { in: ['user_patient_details', 'appointment_visit_details'] } },
        });
        const userDetailsMap = (rows.find((r) => r.key === 'user_patient_details')?.value || {}) as Record<string, any>;
        const apptDetailsMap = (rows.find((r) => r.key === 'appointment_visit_details')?.value || {}) as Record<string, any>;
        return { userDetailsMap, apptDetailsMap };
    } catch {
        return { userDetailsMap: {}, apptDetailsMap: {} };
    }
};

const persistUserAndAppointmentPatientDetails = async (params: {
    userId: string;
    appointmentId: string;
    patientName?: string | null;
    patientPhone?: string | null;
    age?: number | string | null;
    gender?: string | null;
    reason?: string | null;
    visitNotes?: string | null;
}) => {
    const rawAge = params.age;
    const parsedAge =
        rawAge !== undefined && rawAge !== null && String(rawAge).trim() !== ''
            ? Math.max(0, Math.min(120, Math.round(Number(rawAge))))
            : null;
    const cleanAge = parsedAge !== null && Number.isFinite(parsedAge) ? parsedAge : null;
    const genderEnum = normalizeGenderEnum(params.gender);
    const genderDisplay = formatGenderDisplay(params.gender);
    const cleanVisitNotes = params.visitNotes ? String(params.visitNotes).trim() : null;
    const cleanReason = params.reason ? String(params.reason).trim() : null;
    const cleanName = params.patientName ? String(params.patientName).trim() : null;
    const cleanPhone = params.patientPhone ? String(params.patientPhone).trim() : null;

    try {
        // 1. Persist onto User & PatientProfile in DB under the user's ID
        const existingProfile = await prisma.patientProfile.findUnique({ where: { userId: params.userId } });
        const profileUpdate: any = {};
        if (genderEnum) profileUpdate.gender = genderEnum;
        if (cleanVisitNotes) profileUpdate.medicalNotes = cleanVisitNotes;
        if (cleanAge !== null && !existingProfile?.dateOfBirth) {
            profileUpdate.dateOfBirth = new Date(Date.UTC(new Date().getUTCFullYear() - cleanAge, 0, 1));
        }
        if (Object.keys(profileUpdate).length > 0) {
            await prisma.patientProfile.upsert({
                where: { userId: params.userId },
                update: profileUpdate,
                create: { userId: params.userId, ...profileUpdate },
            });
        }
        if (cleanName) {
            const existingUser = await prisma.user.findUnique({ where: { id: params.userId }, select: { fullName: true } });
            if (existingUser && !existingUser.fullName?.trim()) {
                await prisma.user.update({ where: { id: params.userId }, data: { fullName: cleanName } });
            }
        }

        // 2. Persist user-level & appointment-level structured patient visit records
        const { userDetailsMap, apptDetailsMap } = await loadPatientVisitMetadata();
        const prevUser = userDetailsMap[params.userId] || {};
        const nextUser = {
            ...prevUser,
            ...(cleanName ? { patientName: cleanName } : {}),
            ...(cleanPhone ? { patientPhone: cleanPhone } : {}),
            ...(cleanAge !== null ? { age: cleanAge } : {}),
            ...(genderDisplay ? { gender: genderDisplay } : {}),
            ...(cleanReason ? { reason: cleanReason } : {}),
            ...(cleanVisitNotes !== null ? { visitNotes: cleanVisitNotes } : {}),
            updatedAt: new Date().toISOString(),
        };
        const nextAppt = {
            userId: params.userId,
            ...(cleanName ? { patientName: cleanName } : {}),
            ...(cleanPhone ? { patientPhone: cleanPhone } : {}),
            ...(cleanAge !== null ? { patientAge: cleanAge } : prevUser.age != null ? { patientAge: prevUser.age } : {}),
            ...(genderDisplay ? { patientGender: genderDisplay } : prevUser.gender ? { patientGender: prevUser.gender } : {}),
            ...(cleanReason ? { reason: cleanReason } : {}),
            ...(cleanVisitNotes !== null ? { visitNotes: cleanVisitNotes } : {}),
            bookedAt: new Date().toISOString(),
        };

        await Promise.all([
            prisma.platformSetting.upsert({
                where: { key: 'user_patient_details' },
                update: { value: { ...userDetailsMap, [params.userId]: nextUser } },
                create: { key: 'user_patient_details', value: { [params.userId]: nextUser } },
            }),
            prisma.platformSetting.upsert({
                where: { key: 'appointment_visit_details' },
                update: { value: { ...apptDetailsMap, [params.appointmentId]: nextAppt } },
                create: { key: 'appointment_visit_details', value: { [params.appointmentId]: nextAppt } },
            }),
        ]);
    } catch (err) {
        console.warn('[Persist Patient Details Warning]:', (err as any)?.message || err);
    }

    return {
        patientAge: cleanAge,
        patientGender: genderDisplay,
        visitNotes: cleanVisitNotes,
        notes: cleanVisitNotes,
    };
};

export const bookAppointment = async (body: any, actor: Actor) => {
    // Strict Option B: Block booking if clinic has marked this doctor as OFFLINE (Unavailable)
    {
        let checkPdId = body.pharmacyDoctorId || null;
        if (!checkPdId && body.slotId) {
            const slotRow = await prisma.appointmentSlot.findUnique({
                where: { id: body.slotId },
                select: { pharmacyDoctorId: true },
            });
            checkPdId = slotRow?.pharmacyDoctorId || null;
        }
        let preloadedScheduleCount: number | null = null;
        if (!body.slotId) {
            const dateIso = String(body.date || body.slotDate || '').slice(0, 10);
            if (!body.pharmacyDoctorId || !dateIso) throw new ApiError(400, 'pharmacyDoctorId and date are required');
            if (!/^\d{4}-\d{2}-\d{2}$/.test(dateIso)) throw new ApiError(400, 'Date must be YYYY-MM-DD');
            if (dateIso < todayIstIso()) throw new ApiError(400, 'Cannot book an appointment for a past date');
        }

        if (checkPdId) {
            const [pdRow, dutySetting, schedCount] = await Promise.all([
                prisma.pharmacyDoctor.findUnique({
                    where: { id: checkPdId },
                    select: { id: true, doctorId: true, doctor: { select: { userId: true } } },
                }),
                prisma.platformSetting.findUnique({ where: { key: 'doctor_duty_statuses' } }),
                !body.slotId && body.pharmacyDoctorId
                    ? prisma.doctorSchedule.count({
                          where: { pharmacyDoctorId: body.pharmacyDoctorId, isActive: true },
                      })
                    : Promise.resolve(null),
            ]);
            preloadedScheduleCount = schedCount;
            const dutyMap = (dutySetting?.value && typeof dutySetting.value === 'object' ? dutySetting.value : {}) as Record<string, any>;
            const globalEntry =
                (pdRow?.doctorId && dutyMap[pdRow.doctorId]?.scope === 'GLOBAL' ? dutyMap[pdRow.doctorId] : null) ||
                (pdRow?.doctor?.userId && dutyMap[pdRow.doctor.userId]?.scope === 'GLOBAL' ? dutyMap[pdRow.doctor.userId] : null);
            const status =
                dutyMap[checkPdId]?.status ||
                globalEntry?.status ||
                'AVAILABLE';
            if (status === 'OFFLINE') {
                throw new ApiError(400, 'This doctor is currently unavailable at this clinic. Booking will reopen once this clinic marks the doctor as Available.');
            }
        }

        if (!body.slotId) {
            const dateIso = String(body.date || body.slotDate || '').slice(0, 10);
            const scheduleCount =
                preloadedScheduleCount !== null
                    ? preloadedScheduleCount
                    : await prisma.doctorSchedule.count({
                          where: { pharmacyDoctorId: body.pharmacyDoctorId, isActive: true },
                      });
            if (scheduleCount > 0) {
                await assertValidConsultationDate(body.pharmacyDoctorId, dateIso);
            }
        }
    }
    const created: any = await repo.bookAppointmentTx(actor.id, body, actor);

    const savedDetails = await persistUserAndAppointmentPatientDetails({
        userId: actor.id,
        appointmentId: created.id,
        patientName: body.patientName,
        patientPhone: body.patientPhone,
        age: body.patientAge ?? body.age,
        gender: body.patientGender ?? body.gender,
        reason: body.reason,
        visitNotes: body.visitNotes ?? body.notes,
    });

    // Emit live socket update immediately so queue boards refresh at once
    emitQueueUpdate(created.pharmacyDoctorId, created.appointmentDate, 'BOOKED', { tokenNumber: created.tokenNumber });

    // Dispatch all booking notifications in parallel in the background (non-blocking for fast confirmation)
    void (async () => {
        try {
            const patientNotifyPromise = safeNotify(actor.id, {
                eventType: 'APPOINTMENT_BOOKED',
                title: `Appointment Confirmed — Token #${created.tokenNumber}`,
                body: `Your appointment is booked for ${new Date(created.appointmentDate).toISOString().slice(0, 10)}. Your queue token is #${created.tokenNumber}.`,
                priority: 'NORMAL',
                data: {
                    link: '/appointments/my-appointments',
                    appointmentId: created.id,
                    tokenNumber: created.tokenNumber,
                    pharmacyDoctorId: created.pharmacyDoctorId,
                },
            });

            const [pdInfo, admins] = await Promise.all([
                prisma.pharmacyDoctor.findUnique({
                    where: { id: created.pharmacyDoctorId },
                    include: {
                        doctor: { select: { fullName: true, userId: true } },
                        pharmacy: {
                            select: {
                                name: true,
                                staff: { where: { isActive: true }, select: { userId: true } },
                            },
                        },
                    },
                }),
                prisma.user.findMany({
                    where: { status: 'ACTIVE', role: { name: 'SUPER_ADMIN' } },
                    select: { id: true },
                }),
            ]);

            const staffUserIds = new Set<string>();
            pdInfo?.pharmacy?.staff?.forEach((st) => {
                if (st.userId && st.userId !== created.patientId) staffUserIds.add(st.userId);
            });
            if (pdInfo?.doctor?.userId && pdInfo.doctor.userId !== created.patientId) {
                staffUserIds.add(pdInfo.doctor.userId);
            }
            const docName = pdInfo?.doctor?.fullName || "Doctor";
            const doctorUserId = pdInfo?.doctor?.userId;

            const notifyTasks: Promise<any>[] = [patientNotifyPromise];

            for (const uid of staffUserIds) {
                notifyTasks.push(
                    safeNotify(uid, {
                        eventType: 'NEW_APPOINTMENT_BOOKED',
                        title: `New Booking — Token #${created.tokenNumber}`,
                        body: `New patient booked Token #${created.tokenNumber} for Dr. ${docName}.`,
                        priority: 'HIGH',
                        data: {
                            link: uid === doctorUserId ? '/doctor/appointments' : '/pharmacy',
                            appointmentId: created.id,
                            pharmacyDoctorId: created.pharmacyDoctorId,
                            tokenNumber: created.tokenNumber,
                        },
                    })
                );
            }

            for (const admin of admins) {
                if (admin.id !== created.patientId && !staffUserIds.has(admin.id)) {
                    notifyTasks.push(
                        safeNotify(admin.id, {
                            eventType: 'NEW_APPOINTMENT_BOOKED',
                            title: `New Booking — Token #${created.tokenNumber}`,
                            body: `Patient booked Token #${created.tokenNumber} for Dr. ${docName}.`,
                            priority: 'HIGH',
                            data: {
                                link: '/admin/appointments',
                                appointmentId: created.id,
                                pharmacyDoctorId: created.pharmacyDoctorId,
                                tokenNumber: created.tokenNumber,
                            },
                        })
                    );
                }
            }

            await Promise.allSettled(notifyTasks);
        } catch (e) {
            console.warn("[Clinic Booking Notify Warning]:", (e as any)?.message || e);
        }
    })();
    return {
        ...created,
        ...savedDetails,
        ...(body.patientName ? { patientName: String(body.patientName).trim() } : {}),
        ...(body.patientPhone ? { patientPhone: String(body.patientPhone).trim() } : {}),
    };
};

export const fetchMyAppointments = async (patientId: string) => {
    const { prisma } = await import("../../config/prisma");
    const [rows, doctorImagesSetting, visitMeta] = await Promise.all([
        prisma.appointment.findMany({
            where: { patientId },
            orderBy: [{ appointmentDate: "desc" }, { tokenNumber: "asc" }],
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
                pharmacyDoctor: {
                    include: {
                        pharmacy: {
                            select: {
                                id: true,
                                name: true,
                                city: true,
                                line1: true,
                                line2: true,
                                state: true,
                                pincode: true,
                                phone: true,
                                logoUrl: true,
                            },
                        },
                        doctor: {
                            select: {
                                id: true,
                                userId: true,
                                fullName: true,
                                qualifications: true,
                                experienceYears: true,
                                specializations: {
                                    include: { specialization: { select: { id: true, name: true } } },
                                },
                            },
                        },
                        schedules: {
                            where: { isActive: true },
                            select: { dayOfWeek: true, startMinute: true, endMinute: true, specificDate: true, weekOfMonth: true, isActive: true },
                        },
                    },
                },
            },
        }),
        prisma.platformSetting.findUnique({ where: { key: 'doctor_images' } }).catch(() => null),
        loadPatientVisitMetadata(),
    ]);

    const doctorImages = (doctorImagesSetting?.value && typeof doctorImagesSetting.value === 'object'
        ? doctorImagesSetting.value
        : {}) as Record<string, string>;

    // Batch-fetch QueueDay records for live Now Serving token & queue status
    const queuePairs = new Map<string, { pharmacyDoctorId: string; queueDate: Date }>();
    for (const r of rows) {
        if (r.pharmacyDoctorId && r.appointmentDate) {
            const iso = new Date(r.appointmentDate).toISOString().slice(0, 10);
            const key = `${r.pharmacyDoctorId}:${iso}`;
            if (!queuePairs.has(key)) {
                queuePairs.set(key, { pharmacyDoctorId: r.pharmacyDoctorId, queueDate: new Date(`${iso}T00:00:00.000Z`) });
            }
        }
    }

    const queueMap = new Map<string, { currentTokenNumber: number | null; status: string }>();
    if (queuePairs.size > 0) {
        try {
            const queueRows = await prisma.queueDay.findMany({
                where: { OR: Array.from(queuePairs.values()) },
                select: { pharmacyDoctorId: true, queueDate: true, currentTokenNumber: true, status: true },
            });
            for (const qd of queueRows) {
                const iso = new Date(qd.queueDate).toISOString().slice(0, 10);
                queueMap.set(`${qd.pharmacyDoctorId}:${iso}`, {
                    currentTokenNumber: qd.currentTokenNumber,
                    status: qd.status,
                });
            }
        } catch {
            // QueueDay enrichment is non-fatal
        }
    }

    // Enriched with doctor image, specializations, clinic address, live queue, and schedule time
    return rows.map((a: any) => {
        const appointmentTime = resolveAppointmentTimeLabel(a);
        const doc = a.pharmacyDoctor?.doctor;
        const pharm = a.pharmacyDoctor?.pharmacy;
        const dateIso = a.appointmentDate ? new Date(a.appointmentDate).toISOString().slice(0, 10) : '';
        const qInfo = dateIso ? queueMap.get(`${a.pharmacyDoctorId}:${dateIso}`) : undefined;

        const doctorImage =
            (doc?.id && doctorImages[doc.id]) ||
            (doc?.userId && doctorImages[doc.userId]) ||
            '';
        const specNames = Array.isArray(doc?.specializations)
            ? doc.specializations.map((s: any) => s.specialization?.name || s.name).filter(Boolean).join(', ')
            : '';
        const clinicAddress = [pharm?.line1, pharm?.line2, pharm?.city, pharm?.state, pharm?.pincode]
            .filter(Boolean)
            .join(', ');
        const feePaise = a.feePaise != null ? Number(a.feePaise) : (a.pharmacyDoctor?.consultationFeePaise ?? 0);

        const apptMeta = visitMeta?.apptDetailsMap?.[a.id] || {};
        const userMeta = visitMeta?.userDetailsMap?.[a.patientId] || {};
        const prof = a.patient?.patientProfile || {};
        const resolvedAge =
            apptMeta.patientAge ?? userMeta.age ?? computeAgeFromDob(prof.dateOfBirth) ?? null;
        const resolvedGender =
            apptMeta.patientGender ?? formatGenderDisplay(userMeta.gender ?? prof.gender) ?? null;
        const resolvedVisitNotes =
            apptMeta.visitNotes ?? userMeta.visitNotes ?? prof.medicalNotes ?? null;

        return {
            ...a,
            date: dateIso,
            appointmentTime,
            slotTime: appointmentTime,
            scheduleLabel: appointmentTime,
            doctorId: doc?.id || '',
            doctorName: doc?.fullName || 'Specialist Doctor',
            doctorImage,
            doctorQualifications: doc?.qualifications || '',
            doctorSpecialization: specNames || 'General Consultation',
            doctorExperienceYears: doc?.experienceYears ?? null,
            clinicId: pharm?.id || '',
            clinicName: pharm?.name || 'Partner Clinic Chamber',
            clinicAddress: clinicAddress || pharm?.city || '',
            clinicPhone: pharm?.phone || '',
            consultationFeePaise: feePaise,
            fee: feePaise > 0 ? Math.round(feePaise / 100) : 0,
            patientName: a.patientName || apptMeta.patientName || a.patient?.fullName || 'Patient',
            patientPhone: a.patientPhone || apptMeta.patientPhone || a.patient?.phone || '',
            patientAge: resolvedAge,
            patientGender: resolvedGender,
            visitNotes: resolvedVisitNotes,
            notes: resolvedVisitNotes,
            currentServingToken: qInfo?.currentTokenNumber ? `#${qInfo.currentTokenNumber}` : null,
            queueStatus: qInfo?.status || null,
            pharmacyDoctor: a.pharmacyDoctor
                ? {
                      ...a.pharmacyDoctor,
                      doctor: doc ? { ...doc, imageUrl: doctorImage } : doc,
                  }
                : a.pharmacyDoctor,
        };
    });
};

export const fetchPharmacyDoctorAppointments = async (pharmacyDoctorId: string, date: string | undefined, actor: Actor) => {
    await assertCanManageClinicQueue(pharmacyDoctorId, actor);
    const [rows, visitMeta] = await Promise.all([
        repo.listPharmacyDoctorAppointments(pharmacyDoctorId, date ? toUtcDate(date) : undefined),
        loadPatientVisitMetadata(),
    ]);
    return (rows || []).map((a: any) => {
        const apptMeta = visitMeta.apptDetailsMap?.[a.id] || {};
        const userMeta = visitMeta.userDetailsMap?.[a.patientId] || {};
        const prof = a.patient?.patientProfile || {};
        const resolvedAge =
            apptMeta.patientAge ?? userMeta.age ?? computeAgeFromDob(prof.dateOfBirth) ?? null;
        const resolvedGender =
            apptMeta.patientGender ?? formatGenderDisplay(userMeta.gender ?? prof.gender) ?? null;
        const resolvedVisitNotes =
            apptMeta.visitNotes ?? userMeta.visitNotes ?? prof.medicalNotes ?? null;
        return {
            ...a,
            patientName: apptMeta.patientName || a.patient?.fullName || 'Patient',
            patientPhone: apptMeta.patientPhone || a.patient?.phone || '',
            patientAge: resolvedAge,
            patientGender: resolvedGender,
            visitNotes: resolvedVisitNotes,
            notes: resolvedVisitNotes,
        };
    });
};

export const cancelAppointment = async (appointmentId: string, cancelReason: string | null | undefined, actor: Actor) => {
    const appointment = await repo.findAppointmentById(appointmentId);
    if (!appointment) throw new ApiError(404, 'Appointment not found');

    if (actor.role === 'PATIENT') {
        if (appointment.patientId !== actor.id) throw new ApiError(403, 'You can only cancel your own appointment');
    } else {
        await assertCanManageClinicQueue(appointment.pharmacyDoctorId, actor);
    }

    if (appointment.status === 'COMPLETED' || appointment.status === 'CANCELLED' || appointment.status === 'NO_SHOW') {
        throw new ApiError(400, `Cannot cancel an appointment in ${appointment.status} status`);
    }

    const cancelled = await repo.cancelAppointmentTx(appointment, cancelReason ? String(cancelReason).trim() : null, actor);

    await safeNotify(appointment.patientId, {
        eventType: 'APPOINTMENT_CANCELLED',
        title: `Appointment Cancelled — Token #${appointment.tokenNumber}`,
        body: cancelReason
            ? `Your appointment (Token #${appointment.tokenNumber}) was cancelled: ${cancelReason}`
            : `Your appointment (Token #${appointment.tokenNumber}) has been cancelled.`,
        priority: 'NORMAL',
        data: { appointmentId: appointment.id, tokenNumber: appointment.tokenNumber },
    });

    const shifted = (cancelled as any).shifted || [];
    for (const item of shifted) {
        await safeNotify(item.patientId, {
            eventType: 'QUEUE_TOKEN_UPDATED',
            title: `Queue Updated — New Token #${item.newToken}`,
            body: `Your queue serial moved up from #${item.oldToken} to #${item.newToken}.`,
            priority: 'HIGH',
            data: { appointmentId: item.id, oldToken: item.oldToken, tokenNumber: item.newToken },
        });
    }

    emitQueueUpdate(appointment.pharmacyDoctorId, appointment.appointmentDate, 'CANCELLED', { shiftedCount: shifted.length });
    return cancelled;
};

export const updateAppointmentStatus = async (
    appointmentId: string,
    status: AppointmentStatus,
    doctorNotes: string | undefined,
    actor: Actor
) => {
    const appointment = await repo.findAppointmentById(appointmentId);
    if (!appointment) throw new ApiError(404, 'Appointment not found');

    await assertCanManageClinicQueue(appointment.pharmacyDoctorId, actor);

    // Keep CANCELLED strictly locked, but allow clinic to recall skipped (NO_SHOW) or completed tokens
    if (appointment.status === 'CANCELLED') {
        throw new ApiError(400, 'Appointment is already CANCELLED and cannot be modified');
    }
    if (appointment.status === 'NO_SHOW' && !['IN_CONSULTATION', 'CHECKED_IN', 'BOOKED'].includes(status)) {
        throw new ApiError(400, 'Skipped appointment can only be recalled back to active consultation or waiting queue');
    }
    if (appointment.status === 'COMPLETED' && status !== 'IN_CONSULTATION') {
        throw new ApiError(400, 'Completed appointment can only be recalled to IN_CONSULTATION');
    }

    // Prevent duplicate status transitions
    if (appointment.status === status) {
        throw new ApiError(400, `Appointment is already in ${status} status`);
    }

    // Route cancellation through cancelAppointment so queue shifting & cancellation rules are enforced
    if (status === 'CANCELLED') {
        return await cancelAppointment(appointmentId, doctorNotes || 'Cancelled by clinic staff', actor);
    }

    const updated = await repo.updateAppointmentStatusTx(appointment, status, doctorNotes, actor);

    // Send real-time queue notifications based on status transition
    if (status === 'CHECKED_IN') {
        void safeNotify(appointment.patientId, {
            eventType: 'QUEUE_CHECKED_IN',
            title: `Checked In — Token #${appointment.tokenNumber}`,
            body: `You are checked in for your appointment. Please wait for your turn.`,
            data: { appointmentId: appointment.id, tokenNumber: appointment.tokenNumber },
        });
    } else if (status === 'IN_CONSULTATION') {
        // 1. Notify the called patient
        void safeNotify(appointment.patientId, {
            eventType: 'QUEUE_YOUR_TURN',
            title: `It's Your Turn! — Token #${appointment.tokenNumber}`,
            body: `Token #${appointment.tokenNumber} is now being called. Please proceed to the doctor's cabin.`,
            priority: 'HIGH',
            data: { appointmentId: appointment.id, tokenNumber: appointment.tokenNumber },
        });

        // 2. Notify the next waiting patient in the queue
        try {
            const queue = await repo.getQueueForDate(appointment.pharmacyDoctorId, appointment.appointmentDate);
            const nextWaiting = (queue?.appointments || []).find(
                (entry: any) =>
                    entry.tokenNumber > appointment.tokenNumber &&
                    (entry.status === 'BOOKED' || entry.status === 'CHECKED_IN')
            );
            const nextFull = nextWaiting ? await repo.findAppointmentById(nextWaiting.id) : null;
            if (nextWaiting && nextFull?.patientId) {
                void safeNotify(nextFull.patientId, {
                    eventType: 'QUEUE_UP_NEXT',
                    title: `Get Ready! You're Next — Token #${nextWaiting.tokenNumber}`,
                    body: `Currently serving Token #${appointment.tokenNumber}. Please be ready near the consultation room.`,
                    priority: 'HIGH',
                    data: {
                        appointmentId: nextWaiting.id,
                        tokenNumber: nextWaiting.tokenNumber,
                        currentTokenNumber: appointment.tokenNumber,
                    },
                });
            }
        } catch (err) {
            console.warn('[Next-In-Queue Notification Warning]:', (err as any)?.message || err);
        }
    } else if (status === 'COMPLETED') {
        void safeNotify(appointment.patientId, {
            eventType: 'APPOINTMENT_COMPLETED',
            title: `Consultation Completed — Token #${appointment.tokenNumber}`,
            body: `Your consultation for Token #${appointment.tokenNumber} is complete. Get well soon!`,
            data: { appointmentId: appointment.id, tokenNumber: appointment.tokenNumber },
        });
    } else if (status === 'NO_SHOW') {
        void safeNotify(appointment.patientId, {
            eventType: 'QUEUE_SKIPPED',
            title: `Token #${appointment.tokenNumber} Skipped`,
            body: `You were marked as No-Show for Token #${appointment.tokenNumber}. Please contact the reception desk.`,
            priority: 'HIGH',
            data: { appointmentId: appointment.id, tokenNumber: appointment.tokenNumber },
        });
    }

    emitQueueUpdate(appointment.pharmacyDoctorId, appointment.appointmentDate, status, { tokenNumber: appointment.tokenNumber });
    return updated;
};

export const fetchLiveQueue = async (pharmacyDoctorId: string, date?: string) => {
    const pd = await repo.findPharmacyDoctorContext(pharmacyDoctorId);
    if (!pd) throw new ApiError(404, 'Doctor-pharmacy assignment not found');
    return await repo.getQueueForDate(pharmacyDoctorId, date ? toUtcDate(date) : todayUtcDate());
};

export const setQueueStatus = async (pharmacyDoctorId: string, queueDate: string, status: QueueStatus, actor: Actor) => {
    await assertCanManageClinicQueue(pharmacyDoctorId, actor);
    return await repo.updateQueueStatusTx(pharmacyDoctorId, toUtcDate(queueDate), status, actor);
};


export const startChamberSession = async (
    pharmacyDoctorId: string,
    dateStr: string | undefined,
    actor: Actor
) => {
    await assertCanManageClinicQueue(pharmacyDoctorId, actor);
    const targetDateStr = dateStr || new Date().toISOString().slice(0, 10);
    const targetDate = new Date(`${targetDateStr}T00:00:00.000Z`);

    const { prisma } = await import("../../config/prisma");
    const pdInfo = await prisma.pharmacyDoctor.findUnique({
        where: { id: pharmacyDoctorId },
        include: {
            doctor: { select: { fullName: true } },
            pharmacy: { select: { name: true } },
        },
    });

    const appointments = await prisma.appointment.findMany({
        where: {
            pharmacyDoctorId,
            appointmentDate: targetDate,
            status: { in: ["BOOKED", "CHECKED_IN"] },
        },
        orderBy: { tokenNumber: "asc" },
    });

    const docName = pdInfo?.doctor?.fullName || "Doctor";
    const clinicName = pdInfo?.pharmacy?.name || "Clinic";

    // Non-blocking broadcast to all waiting patients
    for (const appt of appointments) {
        void safeNotify(appt.patientId, {
            eventType: "CHAMBER_STARTED",
            title: `Dr. ${docName} Chamber Started!`,
            body: `Dr. ${docName} has started the chamber at ${clinicName}. Please get ready — your serial token is #${appt.tokenNumber}.`,
            priority: "HIGH",
            data: {
                appointmentId: appt.id,
                pharmacyDoctorId,
                tokenNumber: appt.tokenNumber,
            },
        });
    }

    emitQueueUpdate(pharmacyDoctorId, targetDate, "CHAMBER_STARTED", {
        notifiedCount: appointments.length,
    });

    return {
        pharmacyDoctorId,
        date: targetDateStr,
        notifiedCount: appointments.length,
        message: `Chamber started and ${appointments.length} patients notified`,
    };
};


export const lookupWalkInPatient = async (phoneRaw: string) => {
    const phone = String(phoneRaw || "").replace(/\D/g, "").slice(-10);
    if (phone.length < 10) return { found: false, patient: null };
    const { prisma } = await import("../../config/prisma");
    const [user, visitMeta] = await Promise.all([
        prisma.user.findFirst({
            where: { phone: { endsWith: phone } },
            select: {
                id: true,
                fullName: true,
                phone: true,
                email: true,
                patientProfile: { select: { dateOfBirth: true, gender: true, medicalNotes: true } },
            },
        }),
        loadPatientVisitMetadata(),
    ]);
    if (!user) return { found: false, patient: null };
    const userMeta = visitMeta.userDetailsMap?.[user.id] || {};
    const age = userMeta.age ?? computeAgeFromDob(user.patientProfile?.dateOfBirth) ?? null;
    const gender = formatGenderDisplay(userMeta.gender ?? user.patientProfile?.gender);
    const visitNotes = userMeta.visitNotes ?? user.patientProfile?.medicalNotes ?? null;
    return {
        found: true,
        patient: {
            ...user,
            ...(age !== null ? { age } : {}),
            ...(gender ? { gender } : {}),
            ...(visitNotes ? { visitNotes, medicalNotes: visitNotes } : {}),
        },
    };
};

export const fastWalkInBook = async (
    body: {
        pharmacyDoctorId: string;
        phone: string;
        fullName: string;
        email?: string;
        date?: string;
        slotId?: string;
        reason?: string;
        patientAge?: number | string | null;
        age?: number | string | null;
        patientGender?: string | null;
        gender?: string | null;
        visitNotes?: string | null;
        notes?: string | null;
    },
    actor: Actor
) => {
    await assertCanManageClinicQueue(body.pharmacyDoctorId, actor);
    const { prisma } = await import("../../config/prisma");
    const phone = String(body.phone || "").replace(/\D/g, "").slice(-10);
    if (phone.length < 10) throw new ApiError(400, "Valid 10-digit phone number is required");
    if (!body.fullName?.trim()) throw new ApiError(400, "Patient name is required");

    const dateStr = String(body.date || todayIstIso()).slice(0, 10);
    // Validate against real schedule BEFORE creating any patient record
    await assertValidConsultationDate(body.pharmacyDoctorId, dateStr);

    // Enforce assigned slot capacity strictly:
    // - If slotId was passed, forward it to bookAppointment so capacity is validated and bookedCount increments.
    // - If slotId was omitted (e.g. Web walk-in counter), resolve slots for that date and consume an open slot
    //   when slots exist, rejecting once all assigned slots are full.
    let resolvedSlotId: string | undefined = body.slotId ? String(body.slotId) : undefined;
    if (!resolvedSlotId) {
        const { fetchSlots } = await import("../schedule/schedule.service");
        const daySlots = await fetchSlots(body.pharmacyDoctorId, { date: dateStr }).catch(() => []);
        if (Array.isArray(daySlots) && daySlots.length > 0) {
            const openSlot = daySlots.find(
                (sl: any) => sl.status === "OPEN" && Number(sl.bookedCount || 0) < Number(sl.capacity || 0)
            );
            if (!openSlot) {
                throw new ApiError(409, "All assigned slots for this doctor on the selected date are full.");
            }
            resolvedSlotId = openSlot.id;
        }
    }

    // 1. Find existing patient or create fast
    let patient = await prisma.user.findFirst({ where: { phone: { endsWith: phone } } });
    if (!patient) {
        const role = await prisma.role.findFirst({ where: { name: "PATIENT" } });
        if (!role) throw new ApiError(500, "PATIENT role not configured");
        const bcryptMod = await import("bcrypt");
        const passwordHash = await bcryptMod.default.hash(phone, 8);
        patient = await prisma.user.create({
            data: {
                fullName: body.fullName.trim(),
                phone,
                email: body.email?.trim() || null,
                passwordHash,
                roleId: role.id,
                status: "ACTIVE",
            },
        });
    }

    // 2. Book against open slot if available, else via doctor's active QueueDay serial
    return await bookAppointment(
        {
            pharmacyDoctorId: body.pharmacyDoctorId,
            date: dateStr,
            ...(resolvedSlotId ? { slotId: resolvedSlotId } : {}),
            reason: body.reason || "Walk-in Consultation",
            patientName: body.fullName.trim(),
            patientPhone: phone,
            patientAge: body.patientAge ?? body.age,
            patientGender: body.patientGender ?? body.gender,
            visitNotes: body.visitNotes ?? body.notes,
        },
        { id: patient.id, role: "PATIENT" as any }
    );
};


const formatMin12h = (mins?: number | null): string => {
    if (mins === null || mins === undefined || !Number.isFinite(mins)) return "Live Serial Queue";
    const h24 = Math.floor(mins / 60) % 24;
    const m = mins % 60;
    const period = h24 >= 12 ? "PM" : "AM";
    const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
    return `${String(h12).padStart(2, "0")}:${String(m).padStart(2, "0")} ${period}`;
};

const resolveAppointmentTimeLabel = (a: any): string => {
    if (a?.slot && typeof a.slot.startMinute === "number" && typeof a.slot.endMinute === "number") {
        return `${formatMin12h(a.slot.startMinute)} – ${formatMin12h(a.slot.endMinute)}`;
    }
    const schedules: any[] = a?.pharmacyDoctor?.schedules || [];
    if (!schedules.length || !a?.appointmentDate) return "Live Serial Queue";

    const dateIso =
        a.appointmentDate instanceof Date
            ? a.appointmentDate.toISOString().slice(0, 10)
            : String(a.appointmentDate).slice(0, 10);
    const utcDate = new Date(`${dateIso}T00:00:00.000Z`);
    const dow = utcDate.getUTCDay(); // 0=Sun..6=Sat (timezone-safe for @db.Date)
    const weekOfMonth = Math.ceil(utcDate.getUTCDate() / 7);

    const active = schedules.filter((sc) => sc && sc.isActive !== false);
    const specific = active.filter(
        (sc) => sc.specificDate && new Date(sc.specificDate).toISOString().slice(0, 10) === dateIso
    );
    const matching = specific.length
        ? specific
        : active.filter((sc) => {
              if (sc.specificDate) return false;
              if (Number(sc.dayOfWeek) !== dow) return false;
              if (sc.weekOfMonth && Number(sc.weekOfMonth) !== weekOfMonth) return false;
              return true;
          });

    if (!matching.length) return "Live Serial Queue";

    const sorted = [...matching].sort((x, y) => Number(x.startMinute) - Number(y.startMinute));
    return sorted
        .map((sc) => `${formatMin12h(sc.startMinute)} – ${formatMin12h(sc.endMinute)}`)
        .join(", ");
};


const buildScopedAppointmentWhere = async (query: any, actor: Actor) => {
    const { prisma } = await import("../../config/prisma");
    const where: any = {};

    // Role-based scoping
    if (actor.role === "SUPER_ADMIN") {
        if (query.pharmacyId || query.clinicId) {
            where.pharmacyDoctor = { pharmacyId: String(query.pharmacyId || query.clinicId) };
        }
    } else if (actor.role === "DOCTOR") {
        const doc = await prisma.doctor.findFirst({ where: { userId: actor.id }, select: { id: true } });
        if (!doc) return { empty: true, where };
        where.pharmacyDoctor = { doctorId: doc.id };
    } else {
        // PHARMACY, CLINIC, RECEPTIONIST -> scope to their active pharmacies
        const staffRows = await prisma.pharmacyStaff.findMany({
            where: { userId: actor.id, isActive: true },
            select: { pharmacyId: true },
        });
        const pharmacyIds = staffRows.map((s) => s.pharmacyId);
        if (pharmacyIds.length === 0) return { empty: true, where };

        const requestedClinicId = query.pharmacyId || query.clinicId;
        if (requestedClinicId && !pharmacyIds.includes(String(requestedClinicId))) {
            return { empty: true, where };
        }
        where.pharmacyDoctor = {
            pharmacyId: requestedClinicId ? String(requestedClinicId) : { in: pharmacyIds },
        };
    }

    if (query.pharmacyDoctorId) {
        where.pharmacyDoctorId = String(query.pharmacyDoctorId);
    }
    if (query.doctorId) {
        where.pharmacyDoctor = { ...(where.pharmacyDoctor || {}), doctorId: String(query.doctorId) };
    }
    if (query.status && query.status !== "ALL") {
        where.status = String(query.status);
    }

    // Date / Date Range filter
    if (query.date) {
        const d = new Date(`${String(query.date).slice(0, 10)}T00:00:00.000Z`);
        const next = new Date(d.getTime() + 86400000);
        where.appointmentDate = { gte: d, lt: next };
    } else if (query.dateFrom || query.dateTo) {
        where.appointmentDate = {};
        if (query.dateFrom) {
            where.appointmentDate.gte = new Date(`${String(query.dateFrom).slice(0, 10)}T00:00:00.000Z`);
        }
        if (query.dateTo) {
            const end = new Date(`${String(query.dateTo).slice(0, 10)}T00:00:00.000Z`);
            where.appointmentDate.lt = new Date(end.getTime() + 86400000);
        }
    }

    // Search by patient name, phone, or token number
    if (query.search && String(query.search).trim()) {
        const q = String(query.search).trim();
        const num = Number(q);
        where.OR = [
            { patient: { fullName: { contains: q, mode: "insensitive" } } },
            { patient: { phone: { contains: q } } },
            ...(Number.isInteger(num) && num > 0 ? [{ tokenNumber: num }] : []),
        ];
    }

    return { empty: false, where };
};

export const listAllAppointments = async (query: any, actor: Actor) => {
    const { prisma } = await import("../../config/prisma");
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 25));
    const skip = (page - 1) * limit;

    const { empty, where } = await buildScopedAppointmentWhere(query, actor);
    if (empty) {
        return { items: [], pagination: { page, limit, total: 0, totalPages: 0 } };
    }

    const [total, rows, visitMeta] = await Promise.all([
        prisma.appointment.count({ where }),
        prisma.appointment.findMany({
            where,
            skip,
            take: limit,
            orderBy: [{ appointmentDate: "desc" }, { tokenNumber: "asc" }],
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
                pharmacyDoctor: {
                    select: {
                        id: true,
                        consultationFeePaise: true,
                        pharmacy: { select: { id: true, name: true, city: true } },
                        doctor: { select: { id: true, fullName: true, qualifications: true } },
                        schedules: {
                            where: { isActive: true },
                            select: { dayOfWeek: true, startMinute: true, endMinute: true, specificDate: true, weekOfMonth: true, isActive: true },
                        },
                    },
                },
            },
        }),
        loadPatientVisitMetadata(),
    ]);

    const items = rows.map((a: any) => {
        const apptMeta = visitMeta.apptDetailsMap?.[a.id] || {};
        const userMeta = visitMeta.userDetailsMap?.[a.patientId] || {};
        const prof = a.patient?.patientProfile || {};
        const resolvedAge =
            apptMeta.patientAge ?? userMeta.age ?? computeAgeFromDob(prof.dateOfBirth) ?? null;
        const resolvedGender =
            apptMeta.patientGender ?? formatGenderDisplay(userMeta.gender ?? prof.gender) ?? null;
        const resolvedVisitNotes =
            apptMeta.visitNotes ?? userMeta.visitNotes ?? prof.medicalNotes ?? null;
        return {
            id: a.id,
            tokenNumber: a.tokenNumber,
            status: a.status,
            reason: a.reason,
            visitNotes: resolvedVisitNotes,
            notes: resolvedVisitNotes,
            appointmentDate: a.appointmentDate ? a.appointmentDate.toISOString().slice(0, 10) : "",
            appointmentTime: resolveAppointmentTimeLabel(a),
            patientId: a.patientId,
            patientName: apptMeta.patientName || a.patient?.fullName || "Patient",
            patientPhone: apptMeta.patientPhone || a.patient?.phone || "",
            patientAge: resolvedAge,
            patientGender: resolvedGender,
            doctorId: a.pharmacyDoctor?.doctor?.id || "",
            doctorName: a.pharmacyDoctor?.doctor?.fullName || "Doctor",
            pharmacyDoctorId: a.pharmacyDoctorId,
            clinicId: a.pharmacyDoctor?.pharmacy?.id || "",
            clinicName: a.pharmacyDoctor?.pharmacy?.name || "Clinic",
            createdAt: a.createdAt,
        };
    });

    return {
        items,
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
};

export const exportAppointmentsCsv = async (query: any, actor: Actor): Promise<string> => {
    const { prisma } = await import("../../config/prisma");
    const { empty, where } = await buildScopedAppointmentWhere(query, actor);
    const headers = [
        "Appointment ID",
        "Token Number",
        "Patient Name",
        "Patient Phone",
        "Doctor Name",
        "Clinic Name",
        "Appointment Date",
        "Appointment Time",
        "Appointment Status",
    ];
    if (empty) return headers.join(",") + "\n";

    const rows = await prisma.appointment.findMany({
        where,
        take: 5000,
        orderBy: [{ appointmentDate: "desc" }, { tokenNumber: "asc" }],
        include: {
            patient: { select: { fullName: true, phone: true } },
            slot: { select: { startMinute: true, endMinute: true } },
            pharmacyDoctor: {
                select: {
                    pharmacy: { select: { name: true } },
                    doctor: { select: { fullName: true } },
                },
            },
        },
    });

    const esc = (v: any) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const lines = [headers.join(",")];
    for (const a of rows as any[]) {
        const timeStr = a.slot
            ? `${formatMin12h(a.slot.startMinute)} - ${formatMin12h(a.slot.endMinute)}`
            : "Live Serial Queue";
        lines.push(
            [
                a.id,
                a.tokenNumber ?? "",
                a.patient?.fullName || "Patient",
                a.patient?.phone || "",
                a.pharmacyDoctor?.doctor?.fullName || "Doctor",
                a.pharmacyDoctor?.pharmacy?.name || "Clinic",
                a.appointmentDate ? a.appointmentDate.toISOString().slice(0, 10) : "",
                timeStr,
                a.status,
            ]
                .map(esc)
                .join(",")
        );
    }
    return lines.join("\n") + "\n";
};
