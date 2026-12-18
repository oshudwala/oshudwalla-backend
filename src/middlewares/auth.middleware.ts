import { Request, Response, NextFunction } from 'express';
import { verifyAccessToken } from '../utils/jwt.util';
import { ApiError } from '../utils/apiError';
import { RoleName } from '@prisma/client';
import { prisma } from '../config/prisma';
import { assertAccountActive } from '../utils/accountStatus';

export interface AuthRequest extends Request {
    user?: { userId: string; role: string };
    sessionId?: string;
}

export const authenticate = async (req: AuthRequest, res: Response, next: NextFunction) => {
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
        return next(new ApiError(401, 'Unauthorized'));
    }

    const token = authHeader.split(' ')[1];
    let decoded: ReturnType<typeof verifyAccessToken>;
    try {
        decoded = verifyAccessToken(token);
    } catch (error) {
        return next(new ApiError(401, 'Invalid or expired token'));
    }

    try {
        if (!decoded.sessionId) throw new ApiError(401, 'Session refresh required');
        const role = await assertAccountActive(decoded.userId, decoded.sessionId);
        req.user = { userId: decoded.userId, role };
        req.sessionId = decoded.sessionId;
        next();
    } catch (error) {
        next(error);
    }
};

const __roleCache = new Map<string, { role: string; exp: number }>();

export const authorizeRoles = (...allowedRoles: RoleName[]) => {
    return async (req: AuthRequest, res: Response, next: NextFunction) => {
        try {
            const userId = req.user?.userId;
            if (!userId) {
                return next(new ApiError(401, 'Unauthorized access'));
            }

            // Fast 30s role cache + CLINIC/PHARMACY alias
            const now = Date.now();
            const cachedRole = __roleCache.get(userId);
            let roleName: string | null = cachedRole && cachedRole.exp > now ? cachedRole.role : null;
            if (!roleName) {
                const user = await prisma.user.findUnique({
                    where: { id: userId },
                    include: { role: true }
                });
                roleName = user?.role?.name || null;
                if (roleName) __roleCache.set(userId, { role: roleName, exp: now + 30000 });
            }

            const isAllowed =
                Boolean(roleName) &&
                (allowedRoles.includes(roleName as RoleName) ||
                    (roleName === "CLINIC" && allowedRoles.includes("PHARMACY" as RoleName)));

            if (!isAllowed) {
                return next(new ApiError(403, 'Forbidden: You do not have permission to access this resource'));
            }

            next();
        } catch (error) {
            next(error);
        }
    };
};

export const requireFacilityAccess = (mode: 'CLINIC' | 'PHARMACY') => {
    return async (req: AuthRequest, res: Response, next: NextFunction) => {
        try {
            const userId = req.user?.userId;
            if (!userId) return next(new ApiError(401, 'Unauthorized access'));

            const user = await prisma.user.findUnique({
                where: { id: userId },
                include: { role: true },
            });
            const roleName = user?.role?.name;
            if (!roleName) return next(new ApiError(403, 'Forbidden'));

            // SUPER_ADMIN always has both; RECEPTIONIST/DOCTOR have clinic access
            if (roleName === 'SUPER_ADMIN') return next();
            if (mode === 'CLINIC' && (roleName === 'RECEPTIONIST' || roleName === 'DOCTOR')) {
                return next();
            }

            const staffLinks = await prisma.pharmacyStaff.findMany({
                where: { userId, isActive: true },
                include: { pharmacy: { select: { hasClinicService: true, hasMedicineService: true, isPrimary: true } } },
            });

            const hasAccess = staffLinks.some((s) =>
                mode === 'CLINIC'
                    ? Boolean(s.pharmacy?.hasClinicService)
                    : Boolean(s.pharmacy?.hasMedicineService || s.pharmacy?.isPrimary)
            );

            if (!hasAccess) {
                return next(
                    new ApiError(
                        403,
                        mode === 'CLINIC'
                            ? 'Forbidden: Your account does not have Clinic Access enabled'
                            : 'Forbidden: Your account does not have Pharmacy Access enabled'
                    )
                );
            }

            next();
        } catch (error) {
            next(error);
        }
    };
};
