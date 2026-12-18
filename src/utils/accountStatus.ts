import { prisma } from '../config/prisma';
import { ApiError } from './apiError';

export const SUSPENDED_MESSAGE =
    'Your account has been suspended by the Super Admin. Please contact the Super Admin for assistance.';

// Throws if the user, their rider profile, or all of their pharmacies/clinics are blocked.
export const assertAccountActive = async (userId: string, sessionId?: string) => {
    const user = await prisma.user.findUnique({
        where: { id: userId, ...(sessionId ? { sessions: { some: { id: sessionId, revokedAt: null } } } : {}) },
        include: {
            role: true,
            riderProfile: true,
            pharmacyStaff: { include: { pharmacy: true } },
            receptionistDoctors: {
                where: { isActive: true },
                include: { pharmacyDoctor: { include: { pharmacy: true } } },
            },
        },
    });

    if (!user || user.deletedAt) throw new ApiError(401, 'Unauthorized');

    let blocked = user.status !== 'ACTIVE';

    if (user.role.name === 'RIDER' && user.riderProfile?.status === 'SUSPENDED') blocked = true;

    if (user.role.name === 'PHARMACY' || user.role.name === 'RECEPTIONIST') {
        const links = user.pharmacyStaff.length > 0
            ? user.pharmacyStaff.map((s) => ({ active: s.isActive, place: s.pharmacy }))
            : user.receptionistDoctors.map((r) => ({ active: true, place: r.pharmacyDoctor.pharmacy }));
        const canWork = links.some(
            ({ active, place }) =>
                active && !place.deletedAt && place.status !== 'SUSPENDED' && place.status !== 'CLOSED'
        );
        if (links.length > 0 && !canWork) blocked = true;
    }

    if (blocked) throw new ApiError(403, SUSPENDED_MESSAGE);
    return user.role.name;
};
