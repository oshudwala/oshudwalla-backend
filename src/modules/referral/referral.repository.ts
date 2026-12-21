import crypto from 'crypto';
import { OrderStatus, RoleName } from '@prisma/client';
import { prisma } from '../../config/prisma';
import { ApiError } from '../../utils/apiError';

type Actor = { id: string; role: RoleName };

export const REFERRER_REWARD_COINS = 2500;
export const REFERRED_REWARD_COINS = 1500;
export const MIN_REFERRAL_ORDER_PAISE = 49900; // Order must be strictly greater than Rs 499 (> 49900 paise)

const NON_QUALIFYING_ORDER_STATUSES: OrderStatus[] = [
    'CANCELLED',
    'REJECTED',
    'DELIVERY_FAILED',
    'RETURNED',
];

const normalizePhoneLast10 = (phone?: string | null): string => {
    const digits = String(phone || '').replace(/[^0-9]/g, '');
    return digits.length >= 10 ? digits.slice(-10) : digits;
};

const isUuid = (val: any): boolean =>
    typeof val === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(val);

/**
 * Shared atomic helper to credit referrer (2,500 coins) & referred user (1,500 coins)
 * and transition the Referral row from PENDING -> REWARDED idempotently.
 */
const creditReferralRewardTx = async (
    tx: any,
    ref: { id: string; referrerId: string; referredUserId: string; status: string },
    qualifyingOrderId?: string | null,
    referrerReward: number = REFERRER_REWARD_COINS,
    referredReward: number = REFERRED_REWARD_COINS
) => {
    if (!ref || ref.status !== 'PENDING') return null;
    if (!ref.referrerId || !ref.referredUserId || ref.referrerId === ref.referredUserId) {
        return null;
    }

    // Ensure unique qualifyingOrderId won't collide across referrals
    let safeOrderId = qualifyingOrderId || undefined;
    if (safeOrderId) {
        const alreadyLinked = await tx.referral.findFirst({
            where: { qualifyingOrderId: safeOrderId, NOT: { id: ref.id } },
            select: { id: true },
        });
        if (alreadyLinked) safeOrderId = undefined;
    }

    // Atomic status claim with row-level lock prevents double-rewarding under concurrent triggers
    const claimed = await tx.referral.updateMany({
        where: { id: ref.id, status: 'PENDING' },
        data: {
            status: 'REWARDED',
            rewardCoins: referrerReward,
            rewardedAt: new Date(),
            ...(safeOrderId ? { qualifyingOrderId: safeOrderId } : {}),
        },
    });
    if (!claimed || claimed.count === 0) {
        return null;
    }

    // Idempotency guard: avoid duplicate referral coin credits even under edge conditions
    const existingRewardTx = await tx.coinTransaction.findFirst({
        where: {
            type: 'REFERRAL_REWARD',
            referenceType: 'REFERRAL',
            referenceId: ref.id,
        },
    });

    let newRefBalance = 0;
    let newPatientBalance = 0;

    if (!existingRewardTx) {
        // 1. Credit Referrer (2,500 Oshud Coins = Rs 25)
        const refAccount = await tx.coinAccount.upsert({
            where: { userId: ref.referrerId },
            create: { userId: ref.referrerId, balance: 0 },
            update: {},
        });
        newRefBalance = refAccount.balance + referrerReward;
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

        // 2. Credit Referred User (1,500 Oshud Coins = Rs 15)
        const patientAccount = await tx.coinAccount.upsert({
            where: { userId: ref.referredUserId },
            create: { userId: ref.referredUserId, balance: 0 },
            update: {},
        });
        newPatientBalance = patientAccount.balance + referredReward;
        await tx.coinAccount.update({
            where: { id: patientAccount.id },
            data: { balance: newPatientBalance },
        });
        await tx.coinTransaction.create({
            data: {
                accountId: patientAccount.id,
                type: 'REFERRAL_REWARD',
                amount: referredReward,
                balanceAfter: newPatientBalance,
                referenceType: 'REFERRAL',
                referenceId: ref.id,
            },
        });
    }

    const updated = await tx.referral.findUnique({ where: { id: ref.id } });

    return {
        referral: updated,
        referrerCoinBalance: newRefBalance,
        referredCoinBalance: newPatientBalance,
    };
};

/**
 * Reconciles any PENDING referrals involving userId where the referred user
 * has already placed/completed a qualifying order > Rs 499.
 */
const reconcilePendingReferralsForUserTx = async (tx: any, userId: string) => {
    const pendingReferrals = await tx.referral.findMany({
        where: {
            status: 'PENDING',
            OR: [{ referrerId: userId }, { referredUserId: userId }],
        },
    });

    for (const ref of pendingReferrals) {
        const qualifyingOrder = await tx.order.findFirst({
            where: {
                patientId: ref.referredUserId,
                status: { notIn: NON_QUALIFYING_ORDER_STATUSES },
                OR: [
                    { subtotalPaise: { gt: MIN_REFERRAL_ORDER_PAISE } },
                    { totalPaise: { gt: MIN_REFERRAL_ORDER_PAISE } },
                ],
            },
            orderBy: { placedAt: 'asc' },
            select: { id: true },
        });

        if (qualifyingOrder) {
            await creditReferralRewardTx(tx, ref, qualifyingOrder.id);
        }
    }
};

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

        // Automatically detect & credit any qualifying orders (> Rs 499) for pending referrals
        await reconcilePendingReferralsForUserTx(tx, userId);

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
    }, { maxWait: 10000, timeout: 30000 });
};

export const applyReferralTx = (referredUserId: string, codeOrId: string) =>
    prisma.$transaction(async (tx) => {
        const cleanCode = String(codeOrId || '').trim();
        if (!cleanCode) {
            throw new ApiError(400, 'Referral code cannot be blank');
        }

        const [referredUser, referrer] = await Promise.all([
            tx.user.findUnique({
                where: { id: referredUserId },
                select: { id: true, phone: true, email: true, status: true },
            }),
            tx.user.findFirst({
                where: {
                    OR: [
                        { referralCode: { equals: cleanCode, mode: 'insensitive' } },
                        ...(isUuid(cleanCode) ? [{ id: cleanCode }] : []),
                    ],
                },
                select: { id: true, status: true, referralCode: true, fullName: true, phone: true },
            }),
        ]);

        if (!referredUser || referredUser.status !== 'ACTIVE') {
            throw new ApiError(403, 'Account is not eligible for referrals');
        }

        if (!referrer || referrer.status !== 'ACTIVE') {
            throw new ApiError(404, 'Invalid referral code or user does not exist');
        }

        if (referrer.id === referredUserId) {
            throw new ApiError(400, 'You cannot refer yourself');
        }

        const referredPhone = normalizePhoneLast10(referredUser.phone);
        const referrerPhone = normalizePhoneLast10(referrer.phone);
        if (referredPhone && referrerPhone && referredPhone === referrerPhone) {
            throw new ApiError(400, 'Self-referral or duplicate phone referral is not allowed');
        }

        const existing = await tx.referral.findUnique({ where: { referredUserId } });
        if (existing) {
            throw new ApiError(409, 'A referral code has already been applied for this account');
        }

        // Prevent mutual or multi-hop circular referral loops (e.g. A -> B and B -> A, or A -> B -> C -> A)
        let cursorUserId: string | null = referrer.id;
        const visited = new Set<string>([referredUserId]);
        for (let depth = 0; depth < 25 && cursorUserId; depth += 1) {
            if (visited.has(cursorUserId)) {
                throw new ApiError(400, 'Mutual or circular referral loops are not allowed');
            }
            visited.add(cursorUserId);
            const upstream: { referrerId: string | null } | null = await tx.referral.findUnique({
                where: { referredUserId: cursorUserId },
                select: { referrerId: true },
            });
            cursorUserId = upstream?.referrerId || null;
        }

        // Only new users who have not placed a qualifying > Rs 499 order can apply
        const qualifyingOrderCount = await tx.order.count({
            where: {
                patientId: referredUserId,
                status: { notIn: NON_QUALIFYING_ORDER_STATUSES },
                OR: [
                    { subtotalPaise: { gt: MIN_REFERRAL_ORDER_PAISE } },
                    { totalPaise: { gt: MIN_REFERRAL_ORDER_PAISE } },
                ],
            },
        });
        if (qualifyingOrderCount > 0) {
            throw new ApiError(400, 'Referral codes can only be applied before placing your first qualifying order');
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
    }, { maxWait: 10000, timeout: 30000 });

export const rewardReferralTx = (referralId: string, rewardCoins: number = REFERRER_REWARD_COINS, actor: Actor) =>
    prisma.$transaction(
        async (tx) => {
            const ref = await tx.referral.findUnique({
                where: { id: referralId },
                include: { referrer: true, referredUser: true },
            });
            if (!ref) throw new ApiError(404, 'Referral not found');
            if (ref.status === 'REWARDED') throw new ApiError(400, 'Referral is already rewarded');
            if (ref.status === 'VOID') throw new ApiError(400, 'Referral is void');

            const referrerReward = rewardCoins || REFERRER_REWARD_COINS;
            const referredReward = REFERRED_REWARD_COINS;

            const result = await creditReferralRewardTx(tx, ref, ref.qualifyingOrderId, referrerReward, referredReward);
            if (!result) throw new ApiError(400, 'Unable to reward referral');

            await tx.auditLog.create({
                data: {
                    actorId: actor.id,
                    actorRole: actor.role,
                    action: 'REFERRAL_REWARDED',
                    entityType: 'Referral',
                    entityId: ref.id,
                    after: {
                        referrerReward,
                        referrerBalance: result.referrerCoinBalance,
                        referredReward,
                        referredBalance: result.referredCoinBalance,
                    } as any,
                },
            });

            return result;
        },
        { maxWait: 10000, timeout: 30000 }
    );

/**
 * Handles automatic rewarding when an order is placed or delivered:
 * 1. If the patient has a PENDING referral and this order is > Rs 499 (49900 paise):
 *    - Referrer receives 2,500 Oshud Coins (Rs 25)
 *    - Referred new patient receives 1,500 Oshud Coins (Rs 15)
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
    const order = await tx.order.findUnique({
        where: { id: orderId },
        select: { id: true, status: true, subtotalPaise: true, totalPaise: true },
    });

    if (order && NON_QUALIFYING_ORDER_STATUSES.includes(order.status)) {
        return;
    }

    const effectiveAmountPaise = Math.max(
        order?.subtotalPaise || 0,
        order?.totalPaise || 0,
        orderTotalPaise || 0
    );

    // 1. Process Referral Reward on first qualifying order (> Rs 499)
    const pendingRef = await tx.referral.findUnique({
        where: { referredUserId: patientId },
    });

    if (pendingRef && pendingRef.status === 'PENDING' && effectiveAmountPaise > MIN_REFERRAL_ORDER_PAISE) {
        await creditReferralRewardTx(tx, pendingRef, orderId);
    }

    // 2. Bonus for orders >= Rs 299 (29900 paise) -> 500 Oshud Coins
    if (effectiveAmountPaise >= 29900) {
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
