import { z } from 'zod';

export const applyReferralSchema = z.object({
    body: z.object({
        referralCode: z.string().trim().min(2).max(60).optional().nullable(),
        referrerId: z.string().trim().min(2).max(60).optional().nullable(),
        code: z.string().trim().min(2).max(60).optional().nullable(),
    }).refine((data) => Boolean(data.referralCode || data.referrerId || data.code), {
        message: 'A valid referralCode or referrerId is required',
    }),
});

export const rewardReferralSchema = z.object({
    params: z.object({ id: z.string().uuid('Invalid referral id') }),
    body: z.object({
        rewardCoins: z.coerce.number().int().min(1).max(50000).default(5000).optional(),
    }),
});
