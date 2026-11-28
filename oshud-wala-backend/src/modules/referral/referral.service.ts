import { RoleName } from '@prisma/client';
import * as repo from './referral.repository';

type Actor = { id: string; role: RoleName };

export const getMyReferralSummary = (userId: string) => repo.getMyReferralAndCoins(userId);
export const applyReferral = (userId: string, codeOrId: string) => repo.applyReferralTx(userId, codeOrId);
export const rewardReferral = (id: string, rewardCoins: number, actor: Actor) => repo.rewardReferralTx(id, rewardCoins, actor);
