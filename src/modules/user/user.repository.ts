import { PrismaClient, Prisma } from '@prisma/client';

const prisma = new PrismaClient();

// GET ar PUT dujon ei same shape return korbe
const profileSelect = Prisma.validator<Prisma.UserSelect>()({
    id: true,
    fullName: true,
    phone: true,
    email: true,
    referralCode: true,
    role: { select: { name: true } },
    patientProfile: true,
    riderProfile: true,
    coinAccount: { select: { balance: true } }
});

export const getUserProfile = async (userId: string) => {
    return await prisma.user.findUnique({
        where: { id: userId },
        select: profileSelect
    });
};

export const updateUserAndPatientProfile = async (
    userId: string,
    userData: Prisma.UserUpdateInput,
    patientData: Prisma.PatientProfileUncheckedUpdateInput,
    riderData?: {
        vehicleType?: string | null;
        vehicleNumber?: string | null;
        licenseNumber?: string | null;
    }
) => {
    return await prisma.$transaction(async (tx) => {
        // 1. Email bodlale emailVerifiedAt reset hobe
        if (userData.email !== undefined) {
            const current = await tx.user.findUnique({ where: { id: userId }, select: { email: true } });
            if (current && current.email !== userData.email) {
                userData.emailVerifiedAt = null;
            }
        }

        // 2. User update
        if (Object.keys(userData).length > 0) {
            await tx.user.update({ where: { id: userId }, data: userData });
        }

        // 3. PatientProfile: na thakle create, thakle update
        if (Object.keys(patientData).length > 0) {
            await tx.patientProfile.upsert({
                where: { userId },
                update: patientData,
                create: { userId, ...(patientData as object) }
            });
        }

        // 4. RiderProfile: update or create when rider fields are submitted
        if (riderData && Object.keys(riderData).length > 0) {
            await tx.riderProfile.upsert({
                where: { userId },
                update: riderData,
                create: { userId, ...riderData }
            });
        }

        return await tx.user.findUnique({ where: { id: userId }, select: profileSelect });
    });
};
