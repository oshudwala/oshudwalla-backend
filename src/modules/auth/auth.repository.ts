import { RoleName } from '@prisma/client';
import { prisma } from '../../config/prisma';


export const findUserByPhoneOrEmail = async (phone: string, email?: string) => {
    const raw = String(phone || '').trim();
    const digits = raw.replace(/[^0-9]/g, '');
    const normalized =
        digits.length === 12 && digits.startsWith('91')
            ? digits.slice(2)
            : digits.length === 11 && digits.startsWith('0')
                ? digits.slice(1)
                : digits;
    const phoneVariants = normalized.length >= 10
        ? Array.from(new Set([raw, normalized, `+91${normalized}`, `91${normalized}`, `0${normalized}`]))
        : [raw];

    return await prisma.user.findFirst({
        where: {
            OR: [
                { phone: { in: phoneVariants } },
                ...(email ? [{ email: email.trim().toLowerCase() }] : []),
            ],
        },
        include: { role: true },
    });
};

export const getRoleByName = async (roleName: RoleName) => {
    return await prisma.role.findUnique({ 
        where: { name: roleName } 
    });
};

export const createNewUser = async (userData: any) => {
    return await prisma.user.create({
        data: userData,
        select: { id: true, fullName: true, phone: true, email: true, role: true }
    });
};

export const createNewSession = async (sessionData: any) => {
    return await prisma.session.create({ 
        data: sessionData 
    });
};

export const saveRefreshToken = async (tokenData: any) => {
    return await prisma.refreshToken.create({ 
        data: tokenData 
    });
};

export const getSessionWithUser = async (sessionId: string) => {
    return await prisma.session.findUnique({
        where: { id: sessionId },
        include: { user: { include: { role: true } } }
    });
};

export const getActiveRefreshToken = async (sessionId: string, tokenHash: string) => {
    return await prisma.refreshToken.findFirst({
        where: { sessionId, tokenHash, usedAt: null, revokedAt: null }
    });
};

export const revokeSession = async (sessionId: string, reason: string) => {
    return await prisma.session.update({
        where: { id: sessionId },
        data: { revokedAt: new Date(), revokedReason: reason }
    });
};

export const markRefreshTokenUsed = async (tokenId: string) => {
    return await prisma.refreshToken.update({
        where: { id: tokenId },
        data: { usedAt: new Date() }
    });
};

export const findUserForLogin = async (identifier: string) => {
    const raw = String(identifier || '').trim();
    const digits = raw.replace(/[^0-9]/g, '');
    const normalized =
        digits.length === 12 && digits.startsWith('91')
            ? digits.slice(2)
            : digits.length === 11 && digits.startsWith('0')
                ? digits.slice(1)
                : digits;
    const phoneVariants = normalized.length >= 10
        ? Array.from(new Set([raw, normalized, `+91${normalized}`, `91${normalized}`, `0${normalized}`]))
        : [raw];

    return await prisma.user.findFirst({
        where: {
            OR: [
                { phone: { in: phoneVariants } },
                { email: raw.toLowerCase() },
            ],
        },
        select: {
            id: true,
            fullName: true,
            email: true,
            phone: true,
            passwordHash: true,
            status: true,
            deletedAt: true,
            role: { select: { name: true } },
            patientProfile: { select: { bloodGroup: true, gender: true, dateOfBirth: true } },
            riderProfile: { select: { status: true } },
            pharmacyStaff: {
                select: {
                    isActive: true,
                    pharmacy: {
                        select: {
                            status: true,
                            deletedAt: true,
                            hasClinicService: true,
                            hasMedicineService: true,
                            isPrimary: true,
                        },
                    },
                },
            },
            receptionistDoctors: {
                where: { isActive: true },
                select: {
                    pharmacyDoctor: {
                        select: {
                            pharmacy: {
                                select: { status: true, deletedAt: true },
                            },
                        },
                    },
                },
            },
        },
    });
};

export const createSessionWithRefreshToken = async (data: {
    userId: string;
    userAgent?: string;
    ipAddress?: string;
    tokenHash: string;
    expiresAt: Date;
}) => {
    return await prisma.session.create({
        data: {
            userId: data.userId,
            userAgent: data.userAgent,
            ipAddress: data.ipAddress,
            refreshTokens: {
                create: {
                    tokenHash: data.tokenHash,
                    expiresAt: data.expiresAt,
                },
            },
        },
        select: { id: true },
    });
};
