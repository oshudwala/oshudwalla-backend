import { Response } from 'express';
import { z } from 'zod';
import { prisma } from '../../config/prisma';
import { AuthRequest } from '../../middlewares/auth.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import { ApiError } from '../../utils/apiError';
import { ApiResponse } from '../../utils/ApiResponse';

const text = z.string().nullish();
const measure = z.union([z.string(), z.number()]).nullish();
const visit = z.object({
    id: text, name: z.string().trim().min(1), phone: text, age: measure, gender: text,
    bloodGroup: text, chronicConditions: text, allergies: text, symptoms: text,
    diagnosis: text, doctorName: text, clinicName: text,
    vitals: z.object({ bp: measure, pulse: measure, temp: measure, weight: measure, spO2: measure }),
    prescription: z.object({
        medicines: z.array(z.object({ name: z.string(), dosage: text, duration: text })),
        advice: text, completedAt: text,
    }),
});

export const listVisits = asyncHandler(async (req: AuthRequest, res: Response) => {
    const rows = await prisma.clinicalVisit.findMany({
        where: { ownerId: req.user!.userId },
        select: { id: true, record: true, createdAt: true },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    res.set('Cache-Control', 'private, no-store').json(new ApiResponse(200, rows, 'Patient history'));
});

export const addVisit = asyncHandler(async (req: AuthRequest, res: Response) => {
    const data = visit.safeParse(req.body);
    if (!data.success) throw new ApiError(400, 'Invalid clinical visit');
    const row = await prisma.clinicalVisit.create({
        data: { ownerId: req.user!.userId, record: data.data },
        select: { id: true },
    });
    res.status(201).json(new ApiResponse(201, row, 'Visit recorded'));
});
