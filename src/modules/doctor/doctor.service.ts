import { sendWebPushToRoles } from '../../config/webPush';
import { RoleName } from '@prisma/client';
import { ApiError } from '../../utils/apiError';
import * as doctorRepo from './doctor.repository';
import { prisma } from '../../config/prisma';
import { resolveEffectiveScheduleCapacity } from '../schedule/schedule.service';

type Actor = { id: string; role: RoleName };

const persistDoctorImage = async (doctorId: string, userId?: string | null, imageUrl?: string | null) => {
    if (!doctorId || !imageUrl || !String(imageUrl).trim()) return;
    const cleanUrl = String(imageUrl).trim();
    try {
        const cur = await prisma.platformSetting.findUnique({ where: { key: 'doctor_images' } });
        const prevMap = (cur?.value && typeof cur.value === 'object' ? cur.value : {}) as Record<string, string>;
        const nextMap: Record<string, string> = { ...prevMap, [doctorId]: cleanUrl };
        if (userId) nextMap[userId] = cleanUrl;
        await prisma.platformSetting.upsert({
            where: { key: 'doctor_images' },
            update: { value: nextMap },
            create: { key: 'doctor_images', value: nextMap },
        });
    } catch { /* best-effort image metadata */ }
};

export const addDoctor = async (pharmacyId: string, doctorData: any) => {
    try {
        const doctor = await doctorRepo.onboardDoctorToPharmacy(pharmacyId, doctorData);
        if (doctor?.id && doctorData.imageUrl) {
            await persistDoctorImage(doctor.id, doctor.userId || doctor.user?.id, doctorData.imageUrl);
        }
        return await attachDoctorImages(doctor);
    } catch (error: any) {
        if (error instanceof ApiError) throw error;
        console.error('Add Doctor Error:', error);
        throw new ApiError(500, 'Failed to onboard doctor');
    }
};

export const fetchPharmacyDoctors = async (pharmacyId: string) => {
    const rows = await doctorRepo.getPharmacyDoctors(pharmacyId);
    try {
        const cur = await prisma.platformSetting.findUnique({ where: { key: 'doctor_images' } });
        const imgMap = (cur?.value && typeof cur.value === 'object' ? cur.value : {}) as Record<string, string>;
        return rows.map((row: any) => {
            if (!row?.doctor) return row;
            const d = row.doctor;
            const resolved = imgMap[d.id] || (d.userId ? imgMap[d.userId] : '') || d.imageUrl || '';
            return resolved ? { ...row, doctor: { ...d, imageUrl: resolved } } : row;
        });
    } catch {
        return rows;
    }
};

// ---------------- Step 4: Global Doctor Profile & PharmacyDoctor Assignment ----------------

const attachDoctorImages = async (docs: any | any[]) => {
    try {
        const settings = await prisma.platformSetting.findMany({
            where: { key: { in: ['doctor_images', 'doctor_fees', 'doctor_duty_statuses'] } },
        });
        const imgSetting = settings.find((s) => s.key === 'doctor_images');
        const feeSetting = settings.find((s) => s.key === 'doctor_fees');
        const dutySetting = settings.find((s) => s.key === 'doctor_duty_statuses');
        const dutyMap = (dutySetting?.value && typeof dutySetting.value === 'object' ? dutySetting.value : {}) as Record<string, any>;
        const imgMap = (imgSetting?.value && typeof imgSetting.value === 'object' ? imgSetting.value : {}) as Record<string, string>;
        const feeMap = (feeSetting?.value && typeof feeSetting.value === 'object' ? feeSetting.value : {}) as Record<string, number>;

        const apply = (d: any) => {
            if (!d) return d;
            const resolved = imgMap[d.id] || (d.userId ? imgMap[d.userId] : '') || d.imageUrl || '';
            const assignedFee = d.pharmacies?.[0]?.consultationFeePaise;
            const storedFee = feeMap[d.id] ?? (d.userId ? feeMap[d.userId] : undefined);
            const resolvedFee = assignedFee ?? storedFee ?? d.consultationFeePaise ?? null;
            const globalEntry =
                (dutyMap[d.id]?.scope === 'GLOBAL' ? dutyMap[d.id] : null) ||
                (d.userId && dutyMap[d.userId]?.scope === 'GLOBAL' ? dutyMap[d.userId] : null);
            const globalRawDuty = globalEntry?.status || null;
            const pharmaciesWithDuty = Array.isArray(d.pharmacies)
                ? d.pharmacies.map((pd: any) => {
                    const pdRaw = (pd?.id && dutyMap[pd.id]?.status) || globalRawDuty || 'AVAILABLE';
                    const pdDuty = pdRaw === 'ON_BREAK' ? 'AVAILABLE' : pdRaw;
                    return {
                        ...pd,
                        schedules: Array.isArray(pd?.schedules)
                            ? pd.schedules.map((s: any) => ({
                                ...s,
                                slotCapacity: resolveEffectiveScheduleCapacity(s),
                            }))
                            : pd?.schedules,
                        dutyStatus: pdDuty,
                        isUnavailable: pdDuty === 'OFFLINE',
                    };
                })
                : d.pharmacies;

            let dutyStatus = 'AVAILABLE';
            if (Array.isArray(pharmaciesWithDuty) && pharmaciesWithDuty.length > 0) {
                const allOffline = pharmaciesWithDuty.every((pd: any) => pd.dutyStatus === 'OFFLINE');
                const anyInConsultation = pharmaciesWithDuty.some((pd: any) => pd.dutyStatus === 'IN_CONSULTATION');
                dutyStatus = allOffline ? 'OFFLINE' : (anyInConsultation ? 'IN_CONSULTATION' : 'AVAILABLE');
            } else if (globalRawDuty) {
                dutyStatus = globalRawDuty === 'ON_BREAK' ? 'AVAILABLE' : globalRawDuty;
            }
            return {
                ...d,
                imageUrl: resolved,
                dutyStatus,
                isUnavailable: dutyStatus === 'OFFLINE',
                pharmacies: pharmaciesWithDuty,
                ...(resolvedFee !== null ? { consultationFeePaise: resolvedFee } : {}),
            };
        };
        return Array.isArray(docs) ? docs.map(apply) : apply(docs);
    } catch {
        return docs;
    }
};

export const fetchGlobalDoctors = async (q?: string, specializationId?: string) => {
    const docs = await doctorRepo.listGlobalDoctors(q, specializationId);
    return await attachDoctorImages(docs);
};

export const fetchDoctorById = async (id: string) => {
    const doc = await doctorRepo.findDoctorById(id);
    if (!doc) throw new ApiError(404, 'Doctor not found');
    return await attachDoctorImages(doc);
};

export const createGlobalDoctor = async (body: any, actor: Actor) => {
    const uniqueSpecIds = Array.from(new Set<string>(body.specializationIds));
    const foundCount = await doctorRepo.countSpecializations(uniqueSpecIds);
    if (foundCount !== uniqueSpecIds.length) {
        throw new ApiError(404, 'One or more specializations not found');
    }

    const data = {
        fullName: String(body.fullName).trim(),
        phone: body.phone ? String(body.phone).trim() : null,
        email: body.email ? String(body.email).trim().toLowerCase() : null,
        registrationNumber: body.registrationNumber ? String(body.registrationNumber).trim() : null,
        qualifications: body.qualifications ? String(body.qualifications).trim() : null,
        experienceYears: body.experienceYears ?? null,
        bio: body.bio ? String(body.bio).trim() : null,
        languages: body.languages ?? [],
        isVerified: body.isVerified ?? false,
    };

    try {
        const created = await doctorRepo.createGlobalDoctorWithAudit(data, uniqueSpecIds, actor);
        void sendWebPushToRoles(['SUPER_ADMIN'], {
            title: 'New Doctor Added',
            body: `Dr. ${created.fullName} has been added to Oshud Wala.`,
            url: '/admin/doctors',
            tag: `doctor_${created.id}`,
            data: { doctorId: created.id, link: '/admin/doctors' },
        });
        return created;
    } catch (error: any) {
        if (error?.code === 'P2002') {
            throw new ApiError(409, 'A doctor with this phone, email, or registrationNumber already exists');
        }
        console.error('Create global doctor error:', error);
        throw new ApiError(500, 'Failed to create doctor');
    }
};

export const updateGlobalDoctor = async (id: string, body: any, actor: Actor) => {
    let existing = await doctorRepo.findDoctorById(id);
    if (!existing) {
        existing = await doctorRepo.findDoctorByUserId(id);
    }
    if (!existing) {
        const legacyUser = await prisma.user.findUnique({ where: { id } });
        if (legacyUser) {
            await prisma.doctor.create({
                data: {
                    userId: legacyUser.id,
                    fullName: body.fullName ? String(body.fullName).trim() : legacyUser.fullName,
                    phone: legacyUser.phone,
                    email: legacyUser.email,
                    isVerified: true,
                },
            });
            existing = await doctorRepo.findDoctorByUserId(id);
        }
    }
    if (!existing) throw new ApiError(404, 'Doctor not found');
    const doctorId = existing.id;

    if (actor.role !== 'SUPER_ADMIN') {
        const staffAccess = await doctorRepo.findStaffAccessToDoctor(actor.id, doctorId);
        if (!staffAccess) {
            throw new ApiError(403, 'You can only update doctors practicing at your clinic/pharmacy');
        }
    }

    let uniqueSpecIds: string[] | undefined;
    if (body.specializationIds !== undefined) {
        uniqueSpecIds = Array.from(new Set<string>(body.specializationIds));
        const foundCount = await doctorRepo.countSpecializations(uniqueSpecIds);
        if (foundCount !== uniqueSpecIds.length) {
            throw new ApiError(404, 'One or more specializations not found');
        }
    }

    const data: any = {};
    if (body.fullName !== undefined) data.fullName = String(body.fullName).trim();
    if (body.phone !== undefined) data.phone = body.phone ? String(body.phone).trim() : null;
    if (body.email !== undefined) data.email = body.email ? String(body.email).trim().toLowerCase() : null;
    if (body.registrationNumber !== undefined) data.registrationNumber = body.registrationNumber ? String(body.registrationNumber).trim() : null;
    if (body.qualifications !== undefined) data.qualifications = body.qualifications ? String(body.qualifications).trim() : null;
    if (body.experienceYears !== undefined) data.experienceYears = body.experienceYears;
    if (body.bio !== undefined) data.bio = body.bio ? String(body.bio).trim() : null;
    if (body.languages !== undefined) data.languages = body.languages;
    if (body.isVerified !== undefined) data.isVerified = body.isVerified;
    if (body.isFeatured !== undefined) data.isFeatured = body.isFeatured;

    // Check duplicate phone/email if changed
    if (data.phone && data.phone !== existing.phone) {
        const phoneConflict = await prisma.user.findFirst({
            where: { phone: data.phone, NOT: existing.userId ? { id: existing.userId } : undefined }
        });
        if (phoneConflict) throw new ApiError(409, "Phone number is already in use by another account");
    }
    if (data.email && data.email !== existing.email) {
        const emailConflict = await prisma.user.findFirst({
            where: { email: data.email, NOT: existing.userId ? { id: existing.userId } : undefined }
        });
        if (emailConflict) throw new ApiError(409, "Email address is already in use by another account");
    }

    try {
        const updated = await doctorRepo.updateGlobalDoctorWithAudit(doctorId, existing, data, uniqueSpecIds, actor, body.consultationFeePaise);
        if (body.consultationFeePaise !== undefined) {
            const feeVal = body.consultationFeePaise === null ? 0 : Number(body.consultationFeePaise);
            const cur = await prisma.platformSetting.findUnique({ where: { key: 'doctor_fees' } });
            const prevMap = (cur?.value && typeof cur.value === 'object' ? cur.value : {}) as Record<string, number>;
            const nextMap: Record<string, number> = { ...prevMap, [doctorId]: feeVal };
            if (existing.userId) nextMap[existing.userId] = feeVal;
            await prisma.platformSetting.upsert({
                where: { key: 'doctor_fees' },
                update: { value: nextMap },
                create: { key: 'doctor_fees', value: nextMap },
            });
        }
        if (body.imageUrl) {
            await persistDoctorImage(doctorId, existing.userId, body.imageUrl);
        }
        return await attachDoctorImages(updated);
    } catch (error: any) {
        if (error instanceof ApiError) throw error;
        if (error?.code === 'P2002') {
            throw new ApiError(409, 'This registration number, phone, or email is already used by another doctor');
        }
        console.error('Update global doctor error:', error);
        throw new ApiError(500, 'Failed to update doctor');
    }
};

export const assignDoctorToPharmacy = async (body: any, actor: Actor) => {
    const pharmacy = await doctorRepo.findPharmacyById(body.pharmacyId);
    if (!pharmacy) throw new ApiError(404, 'Pharmacy not found');
    if (pharmacy.status !== 'ACTIVE') throw new ApiError(400, 'Pharmacy is not ACTIVE');

    if (actor.role !== 'SUPER_ADMIN') {
        const link = await doctorRepo.findActiveStaffLink(actor.id, body.pharmacyId);
        if (!link) throw new ApiError(403, 'You can only assign doctors to your own pharmacy');
    }

    const doctor = await doctorRepo.findDoctorById(body.doctorId);
    if (!doctor) throw new ApiError(404, 'Doctor not found');

    try {
        return await doctorRepo.upsertPharmacyDoctorWithAudit(body.pharmacyId, body.doctorId, body.consultationFeePaise ?? 0, actor);
    } catch (error: any) {
        console.error('Assign doctor error:', error);
        throw new ApiError(500, 'Failed to assign doctor to pharmacy');
    }
};

export const setAssignmentStatus = async (assignmentId: string, isActive: boolean, actor: Actor) => {
    const assignment = await doctorRepo.findAssignmentById(assignmentId);
    if (!assignment) throw new ApiError(404, 'Doctor assignment not found');

    if (actor.role !== 'SUPER_ADMIN') {
        const link = await doctorRepo.findActiveStaffLink(actor.id, assignment.pharmacyId);
        if (!link) throw new ApiError(403, 'You can only manage doctor assignments for your own pharmacy');
    }

    try {
        return await doctorRepo.updateAssignmentStatusWithAudit(assignment, isActive, actor);
    } catch (error: any) {
        console.error('Update assignment status error:', error);
        throw new ApiError(500, 'Failed to update assignment status');
    }
};

export const removeGlobalDoctor = async (id: string, actor: Actor) => {
    let existing = await doctorRepo.findDoctorById(id);
    if (!existing) {
        existing = await doctorRepo.findDoctorByUserId(id);
    }
    if (!existing) {
        throw new ApiError(404, 'Doctor not found');
    }

    try {
        const result = await doctorRepo.deleteGlobalDoctorWithAudit(existing, actor);

        // Best-effort cleanup of auxiliary settings keys
        try {
            const keys = ['doctor_images', 'doctor_fees', 'featured_doctors'];
            const settings = await prisma.platformSetting.findMany({ where: { key: { in: keys } } });
            for (const s of settings) {
                if (s.key === 'featured_doctors' && Array.isArray(s.value)) {
                    const nextArr = (s.value as any[]).filter(
                        (v) => v !== existing!.id && v !== existing!.userId
                    );
                    if (nextArr.length !== (s.value as any[]).length) {
                        await prisma.platformSetting.update({
                            where: { key: s.key },
                            data: { value: nextArr },
                        });
                    }
                } else if (s.value && typeof s.value === 'object' && !Array.isArray(s.value)) {
                    const nextMap = { ...(s.value as Record<string, any>) };
                    let changed = false;
                    if (existing!.id in nextMap) {
                        delete nextMap[existing!.id];
                        changed = true;
                    }
                    if (existing!.userId && existing!.userId in nextMap) {
                        delete nextMap[existing!.userId];
                        changed = true;
                    }
                    if (changed) {
                        await prisma.platformSetting.update({
                            where: { key: s.key },
                            data: { value: nextMap },
                        });
                    }
                }
            }
        } catch { /* best-effort metadata cleanup */ }

        return result;
    } catch (error: any) {
        if (error instanceof ApiError) throw error;
        console.error('Delete doctor error:', error);
        throw new ApiError(500, 'Failed to delete doctor from database');
    }
};
