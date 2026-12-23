import { prisma } from '../config/prisma';
import { ApiError } from './apiError';

export const SUSPENDED_MESSAGE =
    'Your account has been suspended by the Super Admin. Please contact the Super Admin for assistance.';

export interface CachedAccountContext {
    blocked: boolean;
    deleted: boolean;
    roleName: string;
    hasClinicAccess: boolean;
    hasPharmacyAccess: boolean;
    exp: number;
}

const ACCOUNT_STATUS_TTL_MS = 30 * 1000; // 30s fast RAM cache
const MAX_CACHE_ENTRIES = 2000;
const accountStatusCache = new Map<string, CachedAccountContext>();

export const invalidateAccountStatusCache = (userId?: string) => {
    if (!userId) {
        accountStatusCache.clear();
        return;
    }
    accountStatusCache.delete(userId);
};

// Throws if the user, their rider profile, or all of their pharmacies/clinics are blocked.
// Returns resolved role & facility flags so downstream middlewares skip redundant DB queries.
export const evaluateAndCacheAccountStatus = (userId: string, user: any): CachedAccountContext => {
    const now = Date.now();
    if (!user || user.deletedAt) {
        accountStatusCache.delete(userId);
        throw new ApiError(401, 'Unauthorized');
    }

    const roleName = user.role?.name || '';
    let blocked = user.status !== 'ACTIVE';

    if (roleName === 'RIDER' && user.riderProfile?.status === 'SUSPENDED') {
        blocked = true;
    }

    const staffList = Array.isArray(user.pharmacyStaff) ? user.pharmacyStaff : [];
    const recepList = Array.isArray(user.receptionistDoctors) ? user.receptionistDoctors : [];

    if (roleName === 'PHARMACY' || roleName === 'RECEPTIONIST') {
        const links = [
            ...staffList.map((s: any) => ({ active: s.isActive, place: s.pharmacy })),
            ...recepList.map((r: any) => ({ active: true, place: r.pharmacyDoctor?.pharmacy })),
        ];
        const canWork = links.some(
            ({ active, place }) =>
                active && place && !place.deletedAt && place.status !== 'SUSPENDED' && place.status !== 'CLOSED'
        );
        if (links.length > 0 && !canWork) blocked = true;
    }

    const hasClinicAccess = staffList.some(
        (s: any) => s.isActive && Boolean(s.pharmacy?.hasClinicService)
    );
    const hasPharmacyAccess = staffList.some(
        (s: any) => s.isActive && Boolean(s.pharmacy?.hasMedicineService || s.pharmacy?.isPrimary)
    );

    const entry: CachedAccountContext = {
        blocked,
        deleted: false,
        roleName,
        hasClinicAccess,
        hasPharmacyAccess,
        exp: now + ACCOUNT_STATUS_TTL_MS,
    };

    if (accountStatusCache.size >= MAX_CACHE_ENTRIES) {
        const firstKey = accountStatusCache.keys().next().value;
        if (firstKey) accountStatusCache.delete(firstKey);
    }
    accountStatusCache.set(userId, entry);

    if (blocked) throw new ApiError(403, SUSPENDED_MESSAGE);
    return entry;
};

export const assertAccountActive = async (userId: string): Promise<CachedAccountContext> => {
    const now = Date.now();
    const cached = accountStatusCache.get(userId);
    if (cached && cached.exp > now) {
        if (cached.deleted) throw new ApiError(401, 'Unauthorized');
        if (cached.blocked) throw new ApiError(403, SUSPENDED_MESSAGE);
        return cached;
    }

    const user = await prisma.user.findUnique({
        where: { id: userId },
        select: {
            status: true,
            deletedAt: true,
            role: { select: { name: true } },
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

    if (!user || user.deletedAt) {
        accountStatusCache.delete(userId);
        throw new ApiError(401, 'Unauthorized');
    }

    const roleName = user.role?.name || '';
    let blocked = user.status !== 'ACTIVE';

    if (roleName === 'RIDER' && user.riderProfile?.status === 'SUSPENDED') {
        blocked = true;
    }

    if (roleName === 'PHARMACY' || roleName === 'RECEPTIONIST') {
        const links = [
            ...user.pharmacyStaff.map((s) => ({ active: s.isActive, place: s.pharmacy })),
            ...user.receptionistDoctors.map((r) => ({ active: true, place: r.pharmacyDoctor.pharmacy })),
        ];
        const canWork = links.some(
            ({ active, place }) =>
                active && place && !place.deletedAt && place.status !== 'SUSPENDED' && place.status !== 'CLOSED'
        );
        if (links.length > 0 && !canWork) blocked = true;
    }

    const hasClinicAccess = user.pharmacyStaff.some(
        (s) => s.isActive && Boolean(s.pharmacy?.hasClinicService)
    );
    const hasPharmacyAccess = user.pharmacyStaff.some(
        (s) => s.isActive && Boolean(s.pharmacy?.hasMedicineService || s.pharmacy?.isPrimary)
    );

    const entry: CachedAccountContext = {
        blocked,
        deleted: false,
        roleName,
        hasClinicAccess,
        hasPharmacyAccess,
        exp: now + ACCOUNT_STATUS_TTL_MS,
    };

    if (accountStatusCache.size >= MAX_CACHE_ENTRIES) {
        const firstKey = accountStatusCache.keys().next().value;
        if (firstKey) accountStatusCache.delete(firstKey);
    }
    accountStatusCache.set(userId, entry);

    if (blocked) throw new ApiError(403, SUSPENDED_MESSAGE);
    return entry;
};
