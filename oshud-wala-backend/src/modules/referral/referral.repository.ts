import crypto from 'crypto';
import { RoleName } from '@prisma/client';
import { prisma } from '../../config/prisma';
import { ApiError } from '../../utils/apiError';

type Actor = { id: string; role: RoleName };

const isUuid = (val: any): boolean =>
    typeof val === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(val);

/**
 * Ensures the patient has a unique stored referralCode in the database.
 * If none exists, generates a unique code like OSHUD + 6 hex chars and persists it.
 */
export const getOrCreateReferralCode = async (tx: any, userId: string): Promise<string> => {
    const user = await tx.user.findUnique({
        where: { id: userId },
        select: { id: true, referralCode: true, fullName: true },
    });
    if (!user) throw new ApiError(404, 'User not found');
    if (user.referralCode) return user.referralCode;

    let code = '';
    let isUnique = false;
    let attempts = 0;
    while (!isUnique && attempts < 10) {
        attempts++;
        const rand = crypto.randomBytes(3).toString('hex').toUpperCase();
        code = `OSHUD${rand}`;
        const existing = await tx.user.findUnique({ where: { referralCode: code } });
        if (!existing) {
            isUnique = true;
        }
    }

    if (!code) {
        code = `OSHUD${Date.now().toString(36).toUpperCase()}`;
    }

    await tx.user.update({
        where: { id: userId },
        data: { referralCode: code },
    });
    return code;
};

export const getMyReferralAndCoins = async (userId: string) => {
    return await prisma.$transaction(async (tx) => {
        const referralCode = await getOrCreateReferralCode(tx, userId);

        const coinAccount = await tx.coinAccount.upsert({
            where: { userId },
            create: { userId, balance: 0 },
            update: {},
            include: { entries: { orderBy: { createdAt: 'desc' }, take: 50 } },
        });

        const referrals = await tx.referral.findMany({
            where: { referrerId: userId },
            orderBy: { createdAt: 'desc' },
            include: {
                referredUser: {
                    select: { id: true, fullName: true, phone: true, createdAt: true },
                },
            },
        });

        const appliedReferral = await tx.referral.findUnique({
            where: { referredUserId: userId },
            include: {
                referrer: {
                    select: { id: true, fullName: true, referralCode: true },
                },
            },
        });

        // Calculate total earned coins from transaction ledger
        const totalEarnedCoins = coinAccount.entries
            .filter((e) => e.amount > 0)
            .reduce((sum, e) => sum + e.amount, 0);

        return {
            referralCode,
            referralId: userId,
            coinAccount,
            balance: coinAccount.balance,
            rupeeValue: Number((coinAccount.balance / 100).toFixed(2)),
            totalInvited: referrals.length,
            totalEarnedCoins,
            totalEarnedRupees: Number((totalEarnedCoins / 100).toFixed(2)),
            referrals,
            appliedReferral,
            entries: coinAccount.entries,
        };
    });
};

export const applyReferralTx = (referredUserId: string, codeOrId: string) =>
    prisma.$transaction(async (tx) => {
        const cleanCode = String(codeOrId || '').trim();
        if (!cleanCode) {
            throw new ApiError(400, 'Referral code cannot be blank');
        }

        const referrer = await tx.user.findFirst({
            where: {
                OR: [
                    { referralCode: { equals: cleanCode, mode: 'insensitive' } },
                    ...(isUuid(cleanCode) ? [{ id: cleanCode }] : []),
                ],
            },
            select: { id: true, status: true, referralCode: true, fullName: true },
        });

        if (!referrer || referrer.status !== 'ACTIVE') {
            throw new ApiError(404, 'Invalid referral code or user does not exist');
        }

        if (referrer.id === referredUserId) {
            throw new ApiError(400, 'You cannot refer yourself');
        }

        const existing = await tx.referral.findUnique({ where: { referredUserId } });
        if (existing) {
            throw new ApiError(409, 'A referral code has already been applied for this account');
        }

        // Only new users who have not placed a completed/active order can apply
        const orderCount = await tx.order.count({
            where: { patientId: referredUserId, status: { not: 'CANCELLED' } },
        });
        if (orderCount > 0) {
            throw new ApiError(400, 'Referral codes can only be applied before placing your first order');
        }

        return await tx.referral.create({
            data: {
                referrerId: referrer.id,
                referredUserId,
                status: 'PENDING',
            },
            include: {
                referrer: { select: { id: true, fullName: true, referralCode: true } },
            },
        });
    });

export const rewardReferralTx = (referralId: string, rewardCoins: number = 5000, actor: Actor) =>
    prisma.$transaction(
        async (tx) => {
            const ref = await tx.referral.findUnique({
                where: { id: referralId },
                include: { referrer: true, referredUser: true },
            });
            if (!ref) throw new ApiError(404, 'Referral not found');
            if (ref.status === 'REWARDED') throw new ApiError(400, 'Referral is already rewarded');
            if (ref.status === 'VOID') throw new ApiError(400, 'Referral is void');

            const referrerReward = rewardCoins || 5000;
            const referredReward = 2000;

            // 1. Credit Referrer (5,000 Oshud Coins)
            const refAccount = await tx.coinAccount.upsert({
                where: { userId: ref.referrerId },
                create: { userId: ref.referrerId, balance: 0 },
                update: {},
            });
            const newRefBalance = refAccount.balance + referrerReward;
            await tx.coinAccount.update({
                where: { id: refAccount.id },
                data: { balance: newRefBalance },
            });
            await tx.coinTransaction.create({
                data: {
                    accountId: refAccount.id,
                    type: 'REFERRAL_REWARD',
                    amount: referrerReward,
                    balanceAfter: newRefBalance,
                    referenceType: 'REFERRAL',
                    referenceId: ref.id,
                },
            });

            // 2. Credit Referred User (2,000 Oshud Coins)
            const newPatientAccount = await tx.coinAccount.upsert({
                where: { userId: ref.referredUserId },
                create: { userId: ref.referredUserId, balance: 0 },
                update: {},
            });
            const newPatientBalance = newPatientAccount.balance + referredReward;
            await tx.coinAccount.update({
                where: { id: newPatientAccount.id },
                data: { balance: newPatientBalance },
            });
            await tx.coinTransaction.create({
                data: {
                    accountId: newPatientAccount.id,
                    type: 'REFERRAL_REWARD',
                    amount: referredReward,
                    balanceAfter: newPatientBalance,
                    referenceType: 'REFERRAL',
                    referenceId: ref.id,
                },
            });

            const updated = await tx.referral.update({
                where: { id: ref.id },
                data: { status: 'REWARDED', rewardCoins: referrerReward, rewardedAt: new Date() },
            });

            await tx.auditLog.create({
                data: {
                    actorId: actor.id,
                    actorRole: actor.role,
                    action: 'REFERRAL_REWARDED',
                    entityType: 'Referral',
                    entityId: ref.id,
                    after: {
                        referrerReward,
                        referrerBalance: newRefBalance,
                        referredReward,
                        referredBalance: newPatientBalance,
                    } as any,
                },
            });

            return {
                referral: updated,
                referrerCoinBalance: newRefBalance,
                referredCoinBalance: newPatientBalance,
            };
        },
        { maxWait: 10000, timeout: 30000 }
    );

/**
 * Handles automatic rewarding when an order is placed or delivered:
 * 1. If it is the user's first order and has a PENDING referral:
 *    - Referrer receives 5,000 Oshud Coins
 *    - Referred new patient receives 2,000 Oshud Coins
 *    - Referral status marked REWARDED with qualifyingOrderId
 * 2. If order total/subtotal is >= Rs 299 (29900 paise):
 *    - Patient receives 500 Oshud Coins bonus
 */
export const processFirstOrderReferralAndBonusTx = async (
    tx: any,
    orderId: string,
    patientId: string,
    orderTotalPaise: number
) => {
    // 1. Process Referral Reward on First Order
    const pendingRef = await tx.referral.findUnique({
        where: { referredUserId: patientId },
    });

    if (pendingRef && pendingRef.status === 'PENDING') {
        const previousOrders = await tx.order.count({
            where: {
                patientId,
                id: { not: orderId },
                status: { not: 'CANCELLED' },
            },
        });

        if (previousOrders === 0) {
            // Referrer gets 5,000 Oshud Coins
            const refAccount = await tx.coinAccount.upsert({
                where: { userId: pendingRef.referrerId },
                create: { userId: pendingRef.referrerId, balance: 0 },
                update: {},
            });
            const newRefBalance = refAccount.balance + 5000;
            await tx.coinAccount.update({
                where: { id: refAccount.id },
                data: { balance: newRefBalance },
            });
            await tx.coinTransaction.create({
                data: {
                    accountId: refAccount.id,
                    type: 'REFERRAL_REWARD',
                    amount: 5000,
                    balanceAfter: newRefBalance,
                    referenceType: 'REFERRAL',
                    referenceId: pendingRef.id,
                },
            });

            // Referred user gets 2,000 Oshud Coins
            const patientAccount = await tx.coinAccount.upsert({
                where: { userId: patientId },
                create: { userId: patientId, balance: 0 },
                update: {},
            });
            const newPatientBalance = patientAccount.balance + 2000;
            await tx.coinAccount.update({
                where: { id: patientAccount.id },
                data: { balance: newPatientBalance },
            });
            await tx.coinTransaction.create({
                data: {
                    accountId: patientAccount.id,
                    type: 'REFERRAL_REWARD',
                    amount: 2000,
                    balanceAfter: newPatientBalance,
                    referenceType: 'REFERRAL',
                    referenceId: pendingRef.id,
                },
            });

            // Mark referral as REWARDED
            await tx.referral.update({
                where: { id: pendingRef.id },
                data: {
                    status: 'REWARDED',
                    rewardCoins: 5000,
                    rewardedAt: new Date(),
                    qualifyingOrderId: orderId,
                },
            });
        }
    }

    // 2. Bonus for orders >= Rs 299 (29900 paise) -> 500 Oshud Coins
    if (orderTotalPaise >= 29900) {
        const patientAccount = await tx.coinAccount.upsert({
            where: { userId: patientId },
            create: { userId: patientId, balance: 0 },
            update: {},
        });

        const existingBonus = await tx.coinTransaction.findFirst({
            where: {
                accountId: patientAccount.id,
                type: 'ADJUSTMENT',
                referenceType: 'ORDER_BONUS_ABOVE_299',
                referenceId: orderId,
            },
        });

        if (!existingBonus) {
            const bonusBalance = patientAccount.balance + 500;
            await tx.coinAccount.update({
                where: { id: patientAccount.id },
                data: { balance: bonusBalance },
            });
            await tx.coinTransaction.create({
                data: {
                    accountId: patientAccount.id,
                    type: 'ADJUSTMENT',
                    amount: 500,
                    balanceAfter: bonusBalance,
                    referenceType: 'ORDER_BONUS_ABOVE_299',
                    referenceId: orderId,
                },
            });
        }
    }
};
