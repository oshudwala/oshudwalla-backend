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
        req.user = decoded;
        await assertAccountActive(req.user!.userId);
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