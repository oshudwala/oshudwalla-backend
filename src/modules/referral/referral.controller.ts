import { Response } from 'express';
import { RoleName } from '@prisma/client';
import { asyncHandler } from '../../utils/asyncHandler';
import { ApiResponse } from '../../utils/ApiResponse';
import { AuthRequest } from '../../middlewares/auth.middleware';
import * as service from './referral.service';

const actorOf = (req: AuthRequest) => ({ id: req.user!.userId, role: req.user!.role as RoleName });

export const getMyReferral = asyncHandler(async (req: AuthRequest, res: Response) => {
    const data = await service.getMyReferralSummary(req.user!.userId);
    res.status(200).json(new ApiResponse(200, data, 'Referral and Oshud coins retrieved successfully'));
});

export const applyReferral = asyncHandler(async (req: AuthRequest, res: Response) => {
    const rawCode = req.body.referralCode || req.body.code || req.body.referrerId;
    const data = await service.applyReferral(req.user!.userId, rawCode);
    res.status(201).json(new ApiResponse(201, data, 'Referral code applied successfully'));
});

export const rewardReferral = asyncHandler(async (req: AuthRequest, res: Response) => {
    const rewardCoins = req.body.rewardCoins !== undefined ? Number(req.body.rewardCoins) : 5000;
    const data = await service.rewardReferral(req.params.id, rewardCoins, actorOf(req));
    res.status(200).json(new ApiResponse(200, data, 'Referral rewarded and coins credited'));
});
