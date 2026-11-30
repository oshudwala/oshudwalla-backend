import { z } from 'zod';

export const requestWithdrawalSchema = z.object({
    body: z.object({
        amount: z.coerce.number().min(1).optional(),
        amountPaise: z.coerce.number().int().min(100, 'Minimum withdrawal is 100 paise (₹1)').optional(),
        payoutDetails: z.object({
            method: z.enum([
                'UPI',
                'OFFLINE_CASH',
                'OFFLINE_SETTLEMENT',
                'BANK',
                'BANK_TRANSFER',
                'CASH',
                'upi',
                'offline_cash',
                'offline_settlement',
                'bank',
                'bank_transfer',
                'cash',
            ]),
            upiId: z.string().trim().max(100).optional().nullable(),
            accountNumber: z.string().trim().max(30).optional().nullable(),
            ifsc: z.string().trim().max(20).optional().nullable(),
            accountHolder: z.string().trim().max(100).optional().nullable(),
            note: z.string().trim().max(300).optional().nullable(),
            notes: z.string().trim().max(300).optional().nullable(),
        }),
        idempotencyKey: z.string().trim().min(4).max(100).optional().nullable(),
    }),
});

export const reviewWithdrawalSchema = z.object({
    params: z.object({ id: z.string().uuid('Invalid withdrawal id') }),
    body: z.object({
        decision: z.enum(['PAID', 'REJECTED']),
        method: z.string().trim().max(50).optional().nullable(),
        referenceNo: z.string().trim().max(120).optional().nullable(),
        rejectionReason: z.string().trim().max(300).optional().nullable(),
        password: z.string().optional().nullable(),
    }),
});