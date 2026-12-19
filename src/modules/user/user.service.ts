import { Prisma, Gender, PrismaClient } from '@prisma/client';
import { ApiError } from '../../utils/apiError';
import * as userRepo from './user.repository';

const prisma = new PrismaClient();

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

const attachUserMetadata = async (profile: any) => {
    if (!profile?.id) return profile;
    try {
        const settings = await prisma.platformSetting.findMany({
            where: { key: { in: ['user_avatars', 'rider_profile_extras', 'user_patient_details'] } },
        });
        const avatarMap = (settings.find((s) => s.key === 'user_avatars')?.value as Record<string, string>) || {};
        const extrasMap = (settings.find((s) => s.key === 'rider_profile_extras')?.value as Record<string, any>) || {};
        const patientDetailsMap = (settings.find((s) => s.key === 'user_patient_details')?.value as Record<string, any>) || {};
        const avatarUrl = avatarMap[profile.id] || profile.avatarUrl || null;
        const extras = extrasMap[profile.id] || {};
        const pDetails = patientDetailsMap[profile.id] || {};
        const resolvedGender = profile.patientProfile?.gender || pDetails.gender || undefined;
        const resolvedAge =
            pDetails.age !== undefined && pDetails.age !== null
                ? pDetails.age
                : computeAgeFromDob(profile.patientProfile?.dateOfBirth);
        const resolvedNotes =
            pDetails.visitNotes ?? profile.patientProfile?.medicalNotes ?? undefined;
        return {
            ...profile,
            ...(avatarUrl ? { avatarUrl, avatar: avatarUrl } : {}),
            ...(resolvedAge !== null && resolvedAge !== undefined ? { age: resolvedAge } : {}),
            ...(resolvedGender ? { gender: resolvedGender } : {}),
            ...(resolvedNotes !== undefined ? { visitNotes: resolvedNotes, medicalNotes: resolvedNotes } : {}),
            ...(pDetails.reason ? { lastVisitReason: pDetails.reason } : {}),
            ...(extras.zone !== undefined ? { zone: extras.zone } : {}),
            ...(extras.address !== undefined ? { address: extras.address } : {}),
            ...(extras.upiId !== undefined ? { upiId: extras.upiId } : {}),
        };
    } catch {
        return profile;
    }
};

export const fetchProfile = async (userId: string) => {
    if (!userId) throw new ApiError(401, 'Unauthorized access');
    const profile = await userRepo.getUserProfile(userId);
    if (!profile) throw new ApiError(404, 'User profile not found');
    return await attachUserMetadata(profile);
};

export const modifyProfile = async (userId: string, data: any) => {
    if (!userId) throw new ApiError(401, 'Unauthorized access');

    const {
        fullName,
        name,
        email,
        dateOfBirth,
        age,
        gender,
        bloodGroup,
        allergies,
        medicalNotes,
        visitNotes,
        avatarUrl,
        vehicleType,
        vehicleNumber,
        licenseNumber,
        zone,
        address,
        upiId,
    } = data || {};

    // ---- User table er data ----
    const userData: Prisma.UserUpdateInput = {};
    const resolvedName = fullName ?? name;
    if (resolvedName !== undefined && resolvedName !== null) {
        userData.fullName = String(resolvedName).trim();
    }
    if (email !== undefined) {
        userData.email = email ? String(email).trim().toLowerCase() : null;
    }

    // ---- PatientProfile table er data ----
    const patientData: {
        dateOfBirth?: Date | null;
        gender?: Gender | null;
        bloodGroup?: string | null;
        allergies?: string | null;
        medicalNotes?: string | null;
    } = {};
    if (dateOfBirth !== undefined) {
        patientData.dateOfBirth = dateOfBirth ? new Date(dateOfBirth) : null;
    } else if (age !== undefined) {
        const ageNum = age === null ? null : Number(age);
        patientData.dateOfBirth =
            ageNum !== null && Number.isFinite(ageNum) && ageNum >= 0
                ? new Date(Date.UTC(new Date().getUTCFullYear() - Math.round(ageNum), 0, 1))
                : null;
    }
    if (gender !== undefined) patientData.gender = gender ? (String(gender).trim().toUpperCase() as Gender) : null;
    if (bloodGroup !== undefined) patientData.bloodGroup = bloodGroup ? String(bloodGroup).trim() : null;
    if (allergies !== undefined) patientData.allergies = allergies ? String(allergies).trim() : null;
    const resolvedMedNotes = visitNotes !== undefined ? visitNotes : medicalNotes;
    if (resolvedMedNotes !== undefined) patientData.medicalNotes = resolvedMedNotes ? String(resolvedMedNotes).trim() : null;

    // ---- RiderProfile table er data ----
    const riderData: {
        vehicleType?: string | null;
        vehicleNumber?: string | null;
        licenseNumber?: string | null;
    } = {};
    if (vehicleType !== undefined) riderData.vehicleType = vehicleType ? String(vehicleType).trim() : null;
    if (vehicleNumber !== undefined) riderData.vehicleNumber = vehicleNumber ? String(vehicleNumber).trim().toUpperCase() : null;
    if (licenseNumber !== undefined) riderData.licenseNumber = licenseNumber ? String(licenseNumber).trim().toUpperCase() : null;

    try {
        const updated = await userRepo.updateUserAndPatientProfile(userId, userData, patientData, riderData);

        if (avatarUrl !== undefined) {
            try {
                const cur = await prisma.platformSetting.findUnique({ where: { key: 'user_avatars' } });
                const prevMap = (cur?.value && typeof cur.value === 'object' ? cur.value : {}) as Record<string, string>;
                const nextMap = { ...prevMap };
                if (avatarUrl) nextMap[userId] = String(avatarUrl).trim();
                else delete nextMap[userId];
                await prisma.platformSetting.upsert({
                    where: { key: 'user_avatars' },
                    update: { value: nextMap },
                    create: { key: 'user_avatars', value: nextMap },
                });
            } catch { /* best-effort avatar persistence */ }
        }

        if (age !== undefined || gender !== undefined || resolvedMedNotes !== undefined) {
            try {
                const cur = await prisma.platformSetting.findUnique({ where: { key: 'user_patient_details' } });
                const prevMap = (cur?.value && typeof cur.value === 'object' ? cur.value : {}) as Record<string, any>;
                const currentItem = prevMap[userId] || {};
                const nextItem = {
                    ...currentItem,
                    ...(age !== undefined ? { age: age === null ? null : Number(age) } : {}),
                    ...(gender !== undefined ? { gender: gender ? String(gender).trim() : null } : {}),
                    ...(resolvedMedNotes !== undefined ? { visitNotes: resolvedMedNotes ? String(resolvedMedNotes).trim() : null } : {}),
                    updatedAt: new Date().toISOString(),
                };
                await prisma.platformSetting.upsert({
                    where: { key: 'user_patient_details' },
                    update: { value: { ...prevMap, [userId]: nextItem } },
                    create: { key: 'user_patient_details', value: { [userId]: nextItem } },
                });
            } catch { /* best-effort patient detail metadata */ }
        }

        if (zone !== undefined || address !== undefined || upiId !== undefined) {
            try {
                const cur = await prisma.platformSetting.findUnique({ where: { key: 'rider_profile_extras' } });
                const prevMap = (cur?.value && typeof cur.value === 'object' ? cur.value : {}) as Record<string, any>;
                const currentExtras = prevMap[userId] || {};
                const nextExtras = {
                    ...currentExtras,
                    ...(zone !== undefined ? { zone: zone ? String(zone).trim() : null } : {}),
                    ...(address !== undefined ? { address: address ? String(address).trim() : null } : {}),
                    ...(upiId !== undefined ? { upiId: upiId ? String(upiId).trim() : null } : {}),
                };
                await prisma.platformSetting.upsert({
                    where: { key: 'rider_profile_extras' },
                    update: { value: { ...prevMap, [userId]: nextExtras } },
                    create: { key: 'rider_profile_extras', value: { ...prevMap, [userId]: nextExtras } },
                });
            } catch { /* best-effort rider metadata persistence */ }
        }

        return await attachUserMetadata(updated);
    } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError) {
            if (err.code === 'P2002') throw new ApiError(409, 'Ei email ta onno account e already use hocche');
            if (err.code === 'P2025') throw new ApiError(404, 'User not found');
        }
        throw err;
    }
};
