import { RoleName, SlotStatus } from '@prisma/client';
import { ApiError } from '../../utils/apiError';
import * as repo from './schedule.repository';
import { assertNoDoctorTimingConflict } from './schedule.conflict';

type Actor = { id: string; role: RoleName };

const toUtcDate = (iso: string): Date => new Date(`${iso}T00:00:00.000Z`);
const dateKey = (d: Date): string => d.toISOString().slice(0, 10);
const getWeekOfMonth = (d: Date): number => Math.ceil(d.getUTCDate() / 7);
export const DEFAULT_SLOT_CAPACITY = 25;

export const resolveEffectiveScheduleCapacity = (s: any): number => {
    const cap = Number(s?.slotCapacity || 0);
    const dur = Number(s?.slotDurationMinutes || 0);
    if (!Number.isFinite(cap) || cap <= 0) return DEFAULT_SLOT_CAPACITY;
    // Legacy schedules created before explicit slotCapacity default was fixed stored 1 for session-long windows
    if (cap === 1 && dur >= 60) return DEFAULT_SLOT_CAPACITY;
    return cap;
};

const assertCanManagePharmacyDoctor = async (pharmacyDoctorId: string, actor: Actor) => {
    const pd = await repo.findPharmacyDoctorWithContext(pharmacyDoctorId);
    if (!pd || !pd.isActive) throw new ApiError(404, 'Active doctor-pharmacy assignment not found');
    if (pd.pharmacy.status !== 'ACTIVE') throw new ApiError(400, 'Pharmacy is not ACTIVE');

    if (actor.role === 'SUPER_ADMIN') return pd;

    if (['PHARMACY', 'CLINIC', 'RECEPTIONIST'].includes(String(actor.role))) {
        const ownerLink = await repo.findActiveOwnerLink(actor.id, pd.pharmacyId);
        if (!ownerLink) throw new ApiError(403, 'You can only manage schedules for your own pharmacy');
        return pd;
    }

    if (actor.role === 'DOCTOR') {
        if (pd.doctor.userId !== actor.id) throw new ApiError(403, 'You can only manage your own schedule');
        return pd;
    }

    throw new ApiError(403, 'Forbidden');
};

export const createSchedule = async (body: any, actor: Actor) => {
    const pd = await assertCanManagePharmacyDoctor(body.pharmacyDoctorId, actor);

    const validFrom = toUtcDate(body.validFrom);
    const validTo = body.validTo ? toUtcDate(body.validTo) : null;
    if (validTo && validTo < validFrom) {
        throw new ApiError(400, 'validTo must be on or after validFrom');
    }

    const recurrenceType = body.recurrenceType || 'WEEKLY';
    const specificDate = body.specificDate ? toUtcDate(body.specificDate) : null;
    const dayOfWeek =
        recurrenceType === 'SPECIFIC_DATE' && specificDate
            ? specificDate.getUTCDay()
            : body.dayOfWeek ?? 0;
    const weekOfMonth = recurrenceType === 'MONTHLY_WEEK_DAY' ? body.weekOfMonth : null;

    // Cross-clinic & same-clinic conflict check
    await assertNoDoctorTimingConflict(pd.doctorId, {
        recurrenceType,
        dayOfWeek,
        weekOfMonth,
        specificDate,
        startMinute: body.startMinute,
        endMinute: body.endMinute,
        validFrom,
        validTo,
    });

    return await repo.createScheduleWithAudit(
        {
            pharmacyDoctorId: body.pharmacyDoctorId,
            recurrenceType,
            dayOfWeek,
            weekOfMonth,
            specificDate,
            startMinute: body.startMinute,
            endMinute: body.endMinute,
            slotDurationMinutes: body.slotDurationMinutes,
            slotCapacity: body.slotCapacity ?? DEFAULT_SLOT_CAPACITY,
            consultationFeePaise: body.consultationFeePaise != null ? Number(body.consultationFeePaise) : null,
            validFrom,
            validTo,
            isActive: true,
        },
        actor
    );
};

export const fetchSchedules = async (pharmacyDoctorId: string) => {
    const pd = await repo.findPharmacyDoctorWithContext(pharmacyDoctorId);
    if (!pd) throw new ApiError(404, 'Doctor-pharmacy assignment not found');
    const data = await repo.getSchedulesAndExceptions(pharmacyDoctorId);
    return {
        ...data,
        schedules: (data.schedules || []).map((s: any) => ({
            ...s,
            slotCapacity: resolveEffectiveScheduleCapacity(s),
        })),
    };
};

export const saveException = async (body: any, actor: Actor) => {
    await assertCanManagePharmacyDoctor(body.pharmacyDoctorId, actor);
    const exceptionDate = toUtcDate(body.exceptionDate);
    return await repo.upsertExceptionWithAudit(
        body.pharmacyDoctorId,
        exceptionDate,
        {
            type: body.type,
            startMinute: body.type === 'LEAVE' ? null : body.startMinute,
            endMinute: body.type === 'LEAVE' ? null : body.endMinute,
            reason: body.reason ? String(body.reason).trim() : null,
        },
        actor
    );
};

export const matchesScheduleOnDate = (s: any, current: Date, key: string, dow: number, wom: number): boolean => {
    if (s.validFrom > current || (s.validTo && s.validTo < current)) return false;

    switch (s.recurrenceType) {
        case 'DAILY':
            return true;
        case 'SPECIFIC_DATE':
            return s.specificDate ? dateKey(s.specificDate) === key : false;
        case 'MONTHLY_WEEK_DAY':
            return s.dayOfWeek === dow && s.weekOfMonth === wom;
        case 'WEEKLY':
        default:
            return s.dayOfWeek === dow;
    }
};

export const generateSlots = async (body: any, actor: Actor) => {
    const pd = await assertCanManagePharmacyDoctor(body.pharmacyDoctorId, actor);
    const fromDate = toUtcDate(body.fromDate);
    const toDate = toUtcDate(body.toDate);

    const diffDays = Math.floor((toDate.getTime() - fromDate.getTime()) / (24 * 60 * 60 * 1000)) + 1;
    if (diffDays > 31) {
        throw new ApiError(400, 'Cannot generate slots for more than 31 days at a time');
    }

    const { schedules, exceptions, holidays } = await repo.getGenerationInputs(pd.id, pd.pharmacyId, fromDate, toDate);
    const holidaySet = new Set(holidays.map((h) => dateKey(h.holidayDate)));
    const exceptionMap = new Map(exceptions.map((e) => [dateKey(e.exceptionDate), e]));

    const slotsToCreate: any[] = [];

    for (let i = 0; i < diffDays; i++) {
        const current = new Date(fromDate.getTime() + i * 24 * 60 * 60 * 1000);
        const key = dateKey(current);

        if (holidaySet.has(key)) continue;

        const exc = exceptionMap.get(key);
        if (exc && exc.type === 'LEAVE') continue;

        const dow = current.getUTCDay();
        const wom = getWeekOfMonth(current);
        const daySchedules = schedules.filter((s) => matchesScheduleOnDate(s, current, key, dow, wom));
        if (daySchedules.length === 0) continue;

        if (exc && exc.type === 'MODIFIED_HOURS' && exc.startMinute != null && exc.endMinute != null) {
            const base = daySchedules[0];
            for (let m = exc.startMinute; m + base.slotDurationMinutes <= exc.endMinute; m += base.slotDurationMinutes) {
                slotsToCreate.push({
                    pharmacyDoctorId: pd.id,
                    slotDate: current,
                    startMinute: m,
                    endMinute: m + base.slotDurationMinutes,
                    capacity: resolveEffectiveScheduleCapacity(base),
                    consultationFeePaise: base.consultationFeePaise ?? null,
                    bookedCount: 0,
                    status: 'OPEN',
                });
            }
            continue;
        }

        for (const s of daySchedules) {
            for (let m = s.startMinute; m + s.slotDurationMinutes <= s.endMinute; m += s.slotDurationMinutes) {
                slotsToCreate.push({
                    pharmacyDoctorId: pd.id,
                    slotDate: current,
                    startMinute: m,
                    endMinute: m + s.slotDurationMinutes,
                    capacity: resolveEffectiveScheduleCapacity(s),
                    consultationFeePaise: s.consultationFeePaise ?? null,
                    bookedCount: 0,
                    status: 'OPEN',
                });
            }
        }
    }

    const createdCount = await repo.bulkCreateSlotsWithAudit(pd.id, slotsToCreate, actor);
    return { createdCount, attemptedCount: slotsToCreate.length, fromDate: body.fromDate, toDate: body.toDate };
};

export const fetchSlots = async (pharmacyDoctorId: string, query: any) => {
    const whereDate: any = {};
    if (query.date) {
        whereDate.slotDate = toUtcDate(query.date);
    } else if (query.fromDate || query.toDate) {
        whereDate.slotDate = {};
        if (query.fromDate) whereDate.slotDate.gte = toUtcDate(query.fromDate);
        if (query.toDate) whereDate.slotDate.lte = toUtcDate(query.toDate);
    }
    let slots = await repo.listSlots(pharmacyDoctorId, whereDate);

    // If no pre-generated slots exist for this date, dynamically compute from DoctorSchedule
    if (slots.length === 0 && query.date) {
        const targetDate = toUtcDate(query.date);
        const dayOfWeek = targetDate.getUTCDay();
        const pd = await repo.findPharmacyDoctorWithContext(pharmacyDoctorId);
        if (pd) {
            const { schedules, exceptions, holidays } = await repo.getGenerationInputs(
                pharmacyDoctorId,
                pd.pharmacyId,
                targetDate,
                targetDate
            );
            const key = dateKey(targetDate);
            const isHoliday = holidays.some((h) => dateKey(h.holidayDate) === key);
            const exc = exceptions.find((e) => dateKey(e.exceptionDate) === key);

            if (!isHoliday && (!exc || exc.type !== 'LEAVE')) {
                const wom = getWeekOfMonth(targetDate);
                let matching = schedules.filter((s) => matchesScheduleOnDate(s, targetDate, key, dayOfWeek, wom));
                const dynamicSlots: any[] = [];
                for (const s of matching) {
                    const sMin = (exc && exc.type === 'MODIFIED_HOURS' && exc.startMinute != null) ? exc.startMinute : s.startMinute;
                    const eMin = (exc && exc.type === 'MODIFIED_HOURS' && exc.endMinute != null) ? exc.endMinute : s.endMinute;
                    for (let m = sMin; m + s.slotDurationMinutes <= eMin; m += s.slotDurationMinutes) {
                        dynamicSlots.push({
                            pharmacyDoctorId,
                            slotDate: targetDate,
                            startMinute: m,
                            endMinute: m + s.slotDurationMinutes,
                            capacity: resolveEffectiveScheduleCapacity(s),
                            consultationFeePaise: s.consultationFeePaise ?? null,
                            bookedCount: 0,
                            status: 'OPEN' as SlotStatus,
                        });
                    }
                }
                if (dynamicSlots.length > 0) {
                    await (repo as any).prisma?.appointmentSlot?.createMany?.({
                        data: dynamicSlots,
                        skipDuplicates: true,
                    }) || await import('../../config/prisma').then((m) => m.prisma.appointmentSlot.createMany({
                        data: dynamicSlots,
                        skipDuplicates: true,
                    }));
                    slots = await repo.listSlots(pharmacyDoctorId, whereDate);
                }
            }
        }
    } else if (slots.length > 0 && query.date) {
        // Sync existing future/today OPEN slots if active schedule capacity was increased beyond stored capacity
        const targetDate = toUtcDate(query.date);
        const dayOfWeek = targetDate.getUTCDay();
        const pd = await repo.findPharmacyDoctorWithContext(pharmacyDoctorId);
        if (pd) {
            const { schedules } = await repo.getGenerationInputs(
                pharmacyDoctorId,
                pd.pharmacyId,
                targetDate,
                targetDate
            );
            const key = dateKey(targetDate);
            const wom = getWeekOfMonth(targetDate);
            const matching = schedules.filter((s) => matchesScheduleOnDate(s, targetDate, key, dayOfWeek, wom));
            if (matching.length > 0) {
                const { prisma } = await import('../../config/prisma');
                const updates: Promise<any>[] = [];
                for (const sl of slots as any[]) {
                    const rules = matching.filter(
                        (s) => sl.startMinute >= s.startMinute && sl.endMinute <= s.endMinute
                    );
                    const targetCap = rules.reduce(
                        (mx, r) => Math.max(mx, resolveEffectiveScheduleCapacity(r)),
                        0
                    );
                    if (rules.length > 0 && sl.status === 'OPEN' && targetCap > Number(sl.capacity || 0)) {
                        sl.capacity = targetCap;
                        updates.push(
                            prisma.appointmentSlot.update({
                                where: { id: sl.id },
                                data: { capacity: targetCap },
                            })
                        );
                    }
                }
                if (updates.length > 0) await Promise.all(updates);
            }
        }
    }

    const formatMinute = (min: number) => {
        const h = Math.floor(min / 60);
        const m = min % 60;
        const period = h >= 12 ? 'PM' : 'AM';
        const displayH = h % 12 === 0 ? 12 : h % 12;
        const displayM = m < 10 ? `0${m}` : m;
        return `${displayH}:${displayM} ${period}`;
    };

    return slots.map((s: any) => ({
        ...s,
        startTimeFormatted: formatMinute(s.startMinute),
        endTimeFormatted: formatMinute(s.endMinute),
        slotTime: formatMinute(s.startMinute),
        availableCapacity: Math.max(0, s.capacity - s.bookedCount),
    }));
};

export const setSlotStatus = async (slotId: string, status: SlotStatus, actor: Actor) => {
    const slot = await repo.findSlotWithContext(slotId);
    if (!slot) throw new ApiError(404, 'Appointment slot not found');
    await assertCanManagePharmacyDoctor(slot.pharmacyDoctorId, actor);
    return await repo.updateSlotStatusWithAudit(slot, status, actor);
};

const IST_OFFSET_MS = 330 * 60 * 1000;
export const todayIstIso = (): string => new Date(Date.now() + IST_OFFSET_MS).toISOString().slice(0, 10);

const fmt12 = (min: number) => {
    const h = Math.floor(min / 60);
    const m = min % 60;
    return `${h % 12 === 0 ? 12 : h % 12}:${String(m).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`;
};

// Real consultation sessions per date for ONE doctor at ONE clinic (pharmacyDoctorId)
export const getConsultationSessions = async (pharmacyDoctorId: string, fromIso: string, toIso: string) => {
    const pd = await repo.findPharmacyDoctorWithContext(pharmacyDoctorId);
    if (!pd || !pd.isActive) throw new ApiError(404, 'Active doctor-pharmacy assignment not found');
    if (pd.pharmacy.status !== 'ACTIVE') throw new ApiError(400, 'Pharmacy is not ACTIVE');

    const from = toUtcDate(fromIso);
    const to = toUtcDate(toIso);
    const diffDays = Math.floor((to.getTime() - from.getTime()) / 86400000) + 1;
    if (!(diffDays >= 1 && diffDays <= 60)) throw new ApiError(400, 'Date range must be between 1 and 60 days');

    const { schedules, exceptions, holidays } = await repo.getGenerationInputs(pd.id, pd.pharmacyId, from, to);
    const holidaySet = new Set(holidays.map((h: any) => dateKey(h.holidayDate)));
    const excMap = new Map(exceptions.map((e: any) => [dateKey(e.exceptionDate), e]));
    const active = schedules.filter((s: any) => s.isActive !== false);

    const days: Array<{ date: string; sessions: any[] }> = [];
    for (let i = 0; i < diffDays; i++) {
        const cur = new Date(from.getTime() + i * 86400000);
        const key = dateKey(cur);
        if (holidaySet.has(key)) continue;
        const exc: any = excMap.get(key);
        if (exc && exc.type === 'LEAVE') continue;

        const match = active.filter((s: any) =>
            matchesScheduleOnDate(s, cur, key, cur.getUTCDay(), getWeekOfMonth(cur))
        );
        if (match.length === 0) continue;

        const raw: any[] =
            exc && exc.type === 'MODIFIED_HOURS' && exc.startMinute != null && exc.endMinute != null
                ? [{ id: null, startMinute: exc.startMinute, endMinute: exc.endMinute }]
                : match.map((s: any) => ({ id: s.id, startMinute: s.startMinute, endMinute: s.endMinute }));

        days.push({
            date: key,
            sessions: raw
                .sort((a, b) => a.startMinute - b.startMinute)
                .map((s) => ({
                    scheduleId: s.id,
                    startMinute: s.startMinute,
                    endMinute: s.endMinute,
                    startTime: fmt12(s.startMinute),
                    endTime: fmt12(s.endMinute),
                })),
        });
    }
    return { pharmacyDoctorId: pd.id, pharmacyId: pd.pharmacyId, days };
};


export const deleteSchedule = async (scheduleId: string, actor: Actor) => {
    const schedule = await repo.findScheduleById(scheduleId);
    if (!schedule || !schedule.isActive) throw new ApiError(404, "Active doctor schedule not found");
    await assertCanManagePharmacyDoctor(schedule.pharmacyDoctorId, actor);
    return await repo.deactivateScheduleWithAudit(schedule, actor);
};
