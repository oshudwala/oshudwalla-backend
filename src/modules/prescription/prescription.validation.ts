import { z } from 'zod';

const fileItem = z.object({
    storageKey: z.string().trim().min(2, 'Cloudinary public_id / storageKey is required').max(300),
    mimeType: z.string().trim().transform(m => m === 'image/jpg' ? 'image/jpeg' : m),
    sizeBytes: z.number().int().min(1).max(10 * 1024 * 1024),
    checksumSha256: z.string().trim().min(8).max(128),
});

const deliveryAddressObject = z.object({
    fullName: z.string().trim().max(120).optional().nullable(),
    phone: z.string().trim().max(20).optional().nullable(),
    line1: z.string().trim().min(2, 'House / street address is required').max(300),
    line2: z.string().trim().max(200).optional().nullable(),
    area: z.string().trim().max(150).optional().nullable(),
    landmark: z.string().trim().max(200).optional().nullable(),
    city: z.string().trim().max(100).optional().nullable(),
    state: z.string().trim().max(100).optional().nullable(),
    pincode: z.string().trim().max(20).optional().nullable(),
});

export const createPrescriptionSchema = z.object({
    body: z.object({
        pharmacyId: z.string().uuid().optional().nullable().or(z.literal('')).transform(val => val || undefined),
        doctorName: z.string().trim().max(120).optional().nullable().or(z.literal('')).transform(val => val || undefined),
        patientNote: z.string().trim().max(500).optional().nullable().or(z.literal('')).transform(val => val || undefined),
        deliveryAddress: z.union([deliveryAddressObject, z.string().trim().min(2).max(400)]).optional().nullable(),
        address: z.string().trim().max(400).optional().nullable(),
        line1: z.string().trim().max(300).optional().nullable(),
        line2: z.string().trim().max(200).optional().nullable(),
        area: z.string().trim().max(150).optional().nullable(),
        landmark: z.string().trim().max(200).optional().nullable(),
        city: z.string().trim().max(100).optional().nullable(),
        state: z.string().trim().max(100).optional().nullable(),
        pincode: z.string().trim().max(20).optional().nullable(),
        files: z.array(fileItem).min(1, 'At least one prescription file is required').max(10),
    }),
});

export const reviewPrescriptionSchema = z.object({
    params: z.object({ id: z.string().uuid('Invalid prescription id') }),
    body: z.object({
        status: z.enum(['VERIFIED', 'REJECTED']),
        rejectionReason: z.string().trim().max(300).optional().nullable(),
    }).refine((d) => d.status !== 'REJECTED' || Boolean(d.rejectionReason && d.rejectionReason.length >= 3), {
        message: 'rejectionReason is required when rejecting a prescription',
        path: ['rejectionReason'],
    }),
});

export const pharmacyParamSchema = z.object({
    params: z.object({ pharmacyId: z.string().uuid('Invalid pharmacyId') }),
});
