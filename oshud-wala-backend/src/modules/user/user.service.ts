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

    const { fullName, name, email, phone, avatarUrl, dateOfBirth, gender, bloodGroup, allergies, medicalNotes } = data || {};

    const userData: any = {};
    const resolvedName = fullName !== undefined ? fullName : name;
    if (resolvedName !== undefined) userData.fullName = String(resolvedName).trim();
    if (email !== undefined) userData.email = email === '' ? null : email;
    if (phone !== undefined) userData.phone = phone;
    if (avatarUrl !== undefined) userData.avatarUrl = avatarUrl;

    const patientData: any = {};
    if (dateOfBirth !== undefined) {
        patientData.dateOfBirth = dateOfBirth ? new Date(dateOfBirth) : null;
    }
    if (gender !== undefined) {
        patientData.gender = gender ? String(gender).trim().toUpperCase() : null;
    }
    if (bloodGroup !== undefined) {
        patientData.bloodGroup = bloodGroup ? String(bloodGroup).trim() : null;
    }
    if (allergies !== undefined) {
        patientData.allergies = allergies ? String(allergies).trim() : null;
    }
    if (medicalNotes !== undefined) {
        patientData.medicalNotes = medicalNotes ? String(medicalNotes).trim() : null;
    }

    return await userRepo.updateUserAndPatientProfile(userId, userData, patientData);
};