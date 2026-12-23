import { Request, Response, NextFunction } from 'express';
import { verifyAccessToken } from '../utils/jwt.util';
import { ApiError } from '../utils/apiError';
import { RoleName } from '@prisma/client';
import { assertAccountActive, CachedAccountContext } from '../utils/accountStatus';

export interface AuthRequest extends Request {
    user?: { userId: string; role: string };
    sessionId?: string;
    accountCtx?: CachedAccountContext;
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
    } catch {
        return next(new ApiError(401, 'Invalid or expired token'));
    }

    try {
        req.user = decoded;
        req.accountCtx = await assertAccountActive(decoded.userId);
        next();
    } catch (error) {
        next(error);
    }
};

export const authorizeRoles = (...allowedRoles: RoleName[]) => {
    return async (req: AuthRequest, res: Response, next: NextFunction) => {
        try {
            const userId = req.user?.userId;
            if (!userId) {
                return next(new ApiError(401, 'Unauthorized access'));
            }

            const ctx = req.accountCtx || (await assertAccountActive(userId));
            req.accountCtx = ctx;
            const roleName = ctx.roleName || null;

            const isAllowed =
                Boolean(roleName) &&
                (allowedRoles.includes(roleName as RoleName) ||
                    (roleName === 'CLINIC' && allowedRoles.includes('PHARMACY' as RoleName)));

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

            const ctx = req.accountCtx || (await assertAccountActive(userId));
            req.accountCtx = ctx;
            const roleName = ctx.roleName;
            if (!roleName) return next(new ApiError(403, 'Forbidden'));

            // SUPER_ADMIN always has both; RECEPTIONIST/DOCTOR have clinic access
            if (roleName === 'SUPER_ADMIN') return next();
            if (mode === 'CLINIC' && (roleName === 'RECEPTIONIST' || roleName === 'DOCTOR')) {
                return next();
            }

            const hasAccess = mode === 'CLINIC' ? ctx.hasClinicAccess : ctx.hasPharmacyAccess;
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
