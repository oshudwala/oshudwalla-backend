import { z } from 'zod';

export const addCartItemSchema = z.object({
    body: z.object({
        productId: z.string().min(1, 'Valid productId is required'),
        quantity: z.number().int().min(1).max(50).default(1),
        name: z.string().optional(),
        price: z.number().optional(),
        mrp: z.number().optional(),
        image: z.string().optional(),
        prescriptionRequired: z.boolean().optional(),
        requiresPrescription: z.boolean().optional(),
        category: z.string().optional(),
        categoryId: z.string().optional(),
        packSize: z.string().optional(),
    }),
});

export const updateCartItemSchema = z.object({
    params: z.object({ productId: z.string().min(1, 'Invalid productId') }),
    body: z.object({
        quantity: z.number().int().min(0).max(50),
    }),
});

export const removeCartItemSchema = z.object({
    params: z.object({ productId: z.string().min(1, 'Invalid productId') }),
});
