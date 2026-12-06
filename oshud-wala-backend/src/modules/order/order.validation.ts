import { z } from 'zod';

export const createOrderSchema = z.object({
    body: z.object({
        addressId: z.string().uuid('Valid addressId is required').optional().nullable(),
        address: z.any().optional().nullable(),
        pharmacyId: z.string().uuid().optional().nullable(),
        prescriptionId: z.string().uuid().optional().nullable().or(z.literal('')).transform(val => val || undefined),
        couponCode: z.string().trim().min(2).max(40).optional().nullable(),
        idempotencyKey: z.string().trim().min(4).max(100).optional().nullable(),
        coinsUsed: z.coerce.number().int().min(0).optional().nullable(),
        useCoins: z.boolean().optional().nullable(),
        packagingFee: z.coerce.number().optional().nullable(),
        packagingFeePaise: z.coerce.number().int().optional().nullable(),
        platformFee: z.coerce.number().optional().nullable(),
        platformFeePaise: z.coerce.number().int().optional().nullable(),
        deliveryFee: z.coerce.number().optional().nullable(),
        deliveryFeePaise: z.coerce.number().int().optional().nullable(),
        total: z.coerce.number().optional().nullable(),
        totalPaise: z.coerce.number().int().optional().nullable(),
        items: z.array(
            z.object({
                productId: z.string().optional().nullable(),
                id: z.string().optional().nullable(),
                name: z.string().optional().nullable(),
                price: z.coerce.number().optional().nullable(),
                mrp: z.coerce.number().optional().nullable(),
                quantity: z.coerce.number().int().min(1).optional().default(1),
                qty: z.coerce.number().int().min(1).optional(),
                image: z.string().optional().nullable(),
                prescriptionRequired: z.boolean().optional().nullable(),
                requiresPrescription: z.boolean().optional().nullable(),
                category: z.string().optional().nullable(),
                categoryId: z.string().optional().nullable(),
                packSize: z.string().optional().nullable(),
            })
        ).optional().nullable(),
    }),
});

export const createWalkInOrderSchema = z.object({
    body: z.object({
        customerName: z.string().trim().min(1).max(120),
        customerPhone: z.string().trim().max(20).optional().nullable(),
        deliveryType: z.enum(['DELIVERY', 'PICKUP']).default('DELIVERY').optional(),
        prescriptionId: z.string().trim().optional().nullable(),
        address: z.string().trim().max(300).optional().nullable(),
        line1: z.string().trim().max(300).optional().nullable(),
        line2: z.string().trim().max(200).optional().nullable(),
        area: z.string().trim().max(150).optional().nullable(),
        landmark: z.string().trim().max(200).optional().nullable(),
        city: z.string().trim().max(100).optional().nullable(),
        state: z.string().trim().max(100).optional().nullable(),
        pincode: z.string().trim().max(20).optional().nullable(),
        items: z.array(
            z.object({
                name: z.string().trim().min(1),
                quantity: z.coerce.number().min(1).default(1),
                qty: z.coerce.number().min(1).optional(),
                price: z.coerce.number().min(0),
                productId: z.string().trim().optional().nullable(),
            })
        ).min(1, 'At least one medicine item is required'),
        subtotal: z.coerce.number().min(0),
        discount: z.coerce.number().min(0).default(0).optional(),
        discountType: z.enum(['PERCENT', 'FLAT']).optional().nullable(),
        discountValue: z.coerce.number().min(0).optional().nullable(),
        packagingFee: z.coerce.number().min(0).default(6).optional(),
        platformFee: z.coerce.number().min(0).default(0).optional(),
        deliveryFee: z.coerce.number().min(0).default(0).optional(),
        total: z.coerce.number().min(0),
        notes: z.string().trim().max(500).optional().nullable(),
    }),
});

export const updateOrderStatusSchema = z.object({
    params: z.object({ id: z.string().trim().min(1, 'Order id or orderNumber is required') }),
    body: z.object({
        status: z.enum(['ACCEPTED', 'PREPARING', 'READY_FOR_PICKUP', 'REJECTED']),
        reason: z.string().trim().max(300).optional().nullable(),
    }),
});

export const cancelOrderSchema = z.object({
    params: z.object({ id: z.string().trim().min(1, 'Order id or orderNumber is required') }),
    body: z.object({
        cancelReason: z.string().trim().max(300).optional().nullable(),
    }),
});

export const orderPharmacyParamSchema = z.object({
    params: z.object({ pharmacyId: z.string().uuid('Invalid pharmacyId') }),
});
