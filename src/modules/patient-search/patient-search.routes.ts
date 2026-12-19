import { Router, Response } from 'express';
import { prisma } from '../../config/prisma';
import { authenticate, authorizeRoles, AuthRequest } from '../../middlewares/auth.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import { ApiResponse } from '../../utils/ApiResponse';
import { ApiError } from '../../utils/apiError';

const router = Router();
router.use(authenticate);

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Fast Patient Search: ?q=<patientId | phone | name>
router.get(
    '/search',
    authorizeRoles('SUPER_ADMIN', 'PHARMACY', 'RECEPTIONIST', 'DOCTOR'),
    asyncHandler(async (req: AuthRequest, res: Response) => {
        const q = String(req.query.q || '').trim();
        if (!q) throw new ApiError(400, 'Query param q (patient ID, phone, or name) is required');

        const limit = Math.min(Number(req.query.limit) || 15, 50);

        // 1. Direct exact UUID lookup (fastest - primary key index)
        if (UUID_REGEX.test(q)) {
            const patient = await prisma.user.findUnique({
                where: { id: q },
                select: {
                    id: true,
                    fullName: true,
                    phone: true,
                    email: true,
                    status: true,
                    createdAt: true,
                },
            });
            return res.status(200).json(new ApiResponse(200, patient ? [patient] : [], 'Patient search result'));
        }

        // 2. Indexed phone or name lookup
        const patients = await prisma.user.findMany({
            where: {
                role: { name: 'PATIENT' },
                OR: [
                    { phone: { contains: q } },
                    { fullName: { contains: q, mode: 'insensitive' } },
                ],
            },
            select: {
                id: true,
                fullName: true,
                phone: true,
                email: true,
                status: true,
                createdAt: true,
            },
            take: limit,
            orderBy: { createdAt: 'desc' },
        });

        res.status(200).json(new ApiResponse(200, patients, 'Patient search results'));
    })
);


const normalizeIndianPhone = (raw: string): string => {
    const digits = String(raw || '').replace(/[^0-9]/g, '');
    if (digits.length === 12 && digits.startsWith('91')) return digits.slice(2);
    if (digits.length === 11 && digits.startsWith('0')) return digits.slice(1);
    return digits;
};

// Smart Patient Identification by Mobile Number: GET /patients/lookup?phone=9876543210
router.get(
    '/lookup',
    authorizeRoles('SUPER_ADMIN', 'PHARMACY', 'RECEPTIONIST', 'DOCTOR'),
    asyncHandler(async (req: AuthRequest, res: Response) => {
        const rawPhone = String(req.query.phone || '').trim();
        const normalized = normalizeIndianPhone(rawPhone);
        if (normalized.length < 10) {
            throw new ApiError(400, 'A valid 10-digit mobile number is required');
        }

        const phoneVariants = Array.from(
            new Set([normalized, `+91${normalized}`, `91${normalized}`, `0${normalized}`])
        );

        const patient = await prisma.user.findFirst({
            where: {
                role: { name: 'PATIENT' },
                deletedAt: null,
                phone: { in: phoneVariants },
            },
            select: {
                id: true,
                fullName: true,
                phone: true,
                email: true,
                status: true,
                phoneVerifiedAt: true,
                createdAt: true,
                addresses: {
                    where: { deletedAt: null },
                    orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
                    take: 5,
                    select: {
                        id: true,
                        label: true,
                        fullName: true,
                        phone: true,
                        line1: true,
                        line2: true,
                        landmark: true,
                        city: true,
                        state: true,
                        pincode: true,
                        isDefault: true,
                    },
                },
                _count: {
                    select: {
                        orders: true,
                        prescriptions: true,
                    },
                },
            },
        });

        if (!patient) {
            return res.status(200).json(
                new ApiResponse(200, { exists: false, phone: normalized, patient: null }, 'New patient')
            );
        }

        return res.status(200).json(
            new ApiResponse(200, { exists: true, phone: normalized, patient }, 'Existing patient identified')
        );
    })
);

export default router;
