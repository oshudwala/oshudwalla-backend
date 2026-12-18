import jwt from 'jsonwebtoken';
import crypto from 'crypto';

// Never accept tokens signed with a public fallback key.
if (!process.env.JWT_SECRET && process.env.NODE_ENV === 'production') {
    throw new Error('JWT_SECRET is required in production');
}
const JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex');

export const generateAccessToken = (userId: string, role: string, sessionId: string): string => {
    return jwt.sign({ userId, role, sessionId }, JWT_SECRET, { expiresIn: '15m' });
};

export const verifyAccessToken = (token: string): any => {
    return jwt.verify(token, JWT_SECRET);
};

export const generateRefreshTokenString = (): string => {
    return crypto.randomBytes(40).toString('hex');
};

export const hashToken = (token: string): string => {
    return crypto.createHash('sha256').update(token).digest('hex');
};