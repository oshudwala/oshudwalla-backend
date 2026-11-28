import { RoleName } from '@prisma/client';
import * as repo from './cashCollection.repository';
import { enqueueNotification } from '../notification/notification.queue';

type Actor = { id: string; role: RoleName };

export const getMyCash = async (riderId: string) => repo.getRiderCashSummary(riderId);

export const submitDeposit = async (riderId: string, body: any) => {
    const amountPaise = body.amountPaise || (body.amount ? Math.round(Number(body.amount) * 100) : undefined);
    const collectionIds = Array.isArray(body.collectionIds) ? Array.from(new Set<string>(body.collectionIds)) : undefined;
    return repo.submitDepositTx(
        riderId,
        amountPaise,
        body.method || 'CASH_HANDOVER',
        body.referenceNo ? String(body.referenceNo).trim() : null,
        collectionIds
    );
};

export const verifyDeposit = async (depositId: string, body: any, actor: Actor) => {
    const cleanReason = body.rejectionReason ? String(body.rejectionReason).trim() : null;
    const result: any = await repo.verifyDepositTx(
        depositId,
        body.decision,
        cleanReason,
        actor,
        body.password
    );

    try {
        const riderId = result?.riderId || result?.deposit?.riderId;
        if (riderId) {
            const isApproved = body.decision === 'APPROVED' || body.decision === 'VERIFIED';
            await enqueueNotification({
                userId: riderId,
                category: 'SYSTEM',
                eventType: isApproved ? 'DEPOSIT_VERIFIED' : 'DEPOSIT_REJECTED',
                title: isApproved ? 'Cash Deposit Approved' : 'Cash Deposit Rejected',
                body: isApproved
                    ? 'Your COD cash deposit has been verified and approved by admin.'
                    : cleanReason
                      ? `Your COD cash deposit was rejected: ${cleanReason}`
                      : 'Your COD cash deposit was rejected. Please contact admin.',
                data: { depositId, decision: body.decision, link: '/rider/cash' },
                priority: 'HIGH',
            });
        }
    } catch (err) {
        console.warn('verifyDeposit notification warning:', err);
    }

    return result;
};

export const listDeposits = async (riderId?: string) => repo.listAllDeposits(riderId);

export const listRiderCashSummaries = async () => repo.listAllRidersCashOverview();