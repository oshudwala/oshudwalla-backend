import { Prisma, Gender, PrismaClient } from '@prisma/client';
import { ApiError } from '../../utils/apiError';
import * as userRepo from './user.repository';

const prisma = new PrismaClient();

const attachUserMetadata = async (profile: any) => {
    if (!profile?.id) return profile;
    try {
        const settings = await prisma.platformSetting.findMany({
            where: { key: { in: ['user_avatars', 'rider_profile_extras'] } },
        });
        const avatarMap = (settings.find((s) => s.key === 'user_avatars')?.value as Record<string, string>) || {};
        const extrasMap = (settings.find((s) => s.key === 'rider_profile_extras')?.value as Record<string, any>) || {};
        const avatarUrl = avatarMap[profile.id] || profile.avatarUrl || null;
        const extras = extrasMap[profile.id] || {};
        return {
            ...profile,
            ...(avatarUrl ? { avatarUrl, avatar: avatarUrl } : {}),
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
        gender,
        bloodGroup,
        allergies,
        medicalNotes,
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
    if (dateOfBirth !== undefined) patientData.dateOfBirth = dateOfBirth ? new Date(dateOfBirth) : null;
    if (gender !== undefined) patientData.gender = gender ? (String(gender).trim().toUpperCase() as Gender) : null;
    if (bloodGroup !== undefined) patientData.bloodGroup = bloodGroup ? String(bloodGroup).trim() : null;
    if (allergies !== undefined) patientData.allergies = allergies ? String(allergies).trim() : null;
    if (medicalNotes !== undefined) patientData.medicalNotes = medicalNotes ? String(medicalNotes).trim() : null;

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
