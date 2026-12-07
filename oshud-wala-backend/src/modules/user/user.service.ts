import { Prisma, Gender } from '@prisma/client';
import { ApiError } from '../../utils/apiError';
import * as userRepo from './user.repository';

export const fetchProfile = async (userId: string) => {
    if (!userId) throw new ApiError(401, 'Unauthorized access');
    const profile = await userRepo.getUserProfile(userId);
    if (!profile) throw new ApiError(404, 'User profile not found');
    return profile;
};

export const modifyProfile = async (userId: string, data: any) => {
    if (!userId) throw new ApiError(401, 'Unauthorized access');

    const { fullName, name, email, dateOfBirth, gender, bloodGroup, allergies, medicalNotes } = data || {};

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

    try {
        return await userRepo.updateUserAndPatientProfile(userId, userData, patientData);
    } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError) {
            if (err.code === 'P2002') throw new ApiError(409, 'Ei email ta onno account e already use hocche');
            if (err.code === 'P2025') throw new ApiError(404, 'User not found');
        }
        throw err;
    }
};
