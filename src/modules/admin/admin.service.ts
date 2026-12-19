import { ApiError } from '../../utils/apiError';
import * as adminRepo from './admin.repository';
import { RoleName, UserStatus } from '@prisma/client';
import { prisma } from '../../config/prisma';

export const fetchAllUsers = async (page: number = 1, limit: number = 10) => {
    const skip = (page - 1) * limit;
    return await adminRepo.getAllUsers(skip, limit);
};

const syncFacilitySuspensionForUser = async (userId: string, status?: UserStatus) => {
    if (!status) return;
    const isBlocked = status === 'SUSPENDED' || status === 'DEACTIVATED';
    if (isBlocked) {
        await prisma.session.deleteMany({ where: { userId } }).catch(() => {});
    }

    const ownedLinks = await prisma.pharmacyStaff.findMany({
        where: { userId, staffRole: 'OWNER' },
        include: { pharmacy: { select: { id: true, isPrimary: true } } },
    });

    for (const link of ownedLinks) {
        if (!link.pharmacy || (isBlocked && link.pharmacy.isPrimary)) continue;
        const pharmacyId = link.pharmacy.id;
        await prisma.pharmacy.update({
            where: { id: pharmacyId },
            data: { status: isBlocked ? 'SUSPENDED' : 'ACTIVE' },
        }).catch(() => {});

        const [staffRows, recRows] = await Promise.all([
            prisma.pharmacyStaff.findMany({ where: { pharmacyId }, select: { userId: true } }),
            prisma.receptionistDoctor.findMany({
                where: { pharmacyDoctor: { pharmacyId } },
                select: { receptionistUserId: true },
            }),
        ]);
        const ids = Array.from(
            new Set([
                ...staffRows.map((s) => s.userId),
                ...recRows.map((r) => r.receptionistUserId),
            ].filter(Boolean))
        );
        if (ids.length > 0) {
            await prisma.user.updateMany({
                where: { id: { in: ids }, role: { name: { not: 'SUPER_ADMIN' } } },
                data: { status: isBlocked ? 'SUSPENDED' : 'ACTIVE' },
            }).catch(() => {});
            if (isBlocked) {
                await prisma.session.deleteMany({ where: { userId: { in: ids } } }).catch(() => {});
            }
        }
    }
};

export const modifyUserAccess = async (userId: string, roleName: RoleName, status?: UserStatus) => {
    try {
        const updated = await adminRepo.updateUserRoleAndStatus(userId, roleName, status);
        await syncFacilitySuspensionForUser(userId, status);
        return updated;
    } catch (error) {
        throw new ApiError(400, "Failed to update user access. Check if role exists.");
    }
};

export const updateUserProfile = async (
    userId: string,
    body: { fullName?: string; email?: string | null; phone?: string; status?: UserStatus; roleName?: RoleName }
) => {
    const existing = await prisma.user.findUnique({ where: { id: userId } });
    if (!existing) throw new ApiError(404, "User not found");

    const phone = body.phone ? String(body.phone).replace(/[^0-9]/g, '') : undefined;
    const email = body.email !== undefined ? (body.email ? String(body.email).trim().toLowerCase() : null) : undefined;

    if (phone && phone !== existing.phone) {
        const conflict = await prisma.user.findFirst({ where: { phone, NOT: { id: userId } } });
        if (conflict) throw new ApiError(409, "Phone number is already registered to another account");
    }

    if (email && email !== existing.email) {
        const conflict = await prisma.user.findFirst({ where: { email, NOT: { id: userId } } });
        if (conflict) throw new ApiError(409, "Email address is already registered to another account");
    }

    const updated = await adminRepo.updateUserDetails(userId, { ...body, phone, email });
    await syncFacilitySuspensionForUser(userId, body.status);
    return updated;
};

export const updateSetting = async (key: string, value: any, adminId: string) => {
    return await adminRepo.upsertPlatformSetting(key, value, adminId);
};

export const fetchAllSettings = async () => {
    return await adminRepo.getPlatformSettings();
};

export const deleteUser = async (userId: string) => {
    try {
        return await adminRepo.deleteUserById(userId);
    } catch (error: any) {
        console.error("Failed to delete user:", error);
        throw new ApiError(500, "Failed to delete user profile from database.");
    }
};
