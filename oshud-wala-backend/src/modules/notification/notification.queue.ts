import { prisma } from '../../config/prisma';
import * as notificationRepo from './notification.repository';
import { emitToUser } from '../../config/socket';
import { sendFcmPush } from '../../config/firebase';

export interface NotificationPayload {
  userId: string;
  title: string;
  body: string;
  data?: any;
  category?: any;
  eventType?: string;
  priority?: any;
}

export const enqueueNotification = async (payload: NotificationPayload) => {
  if (!payload.userId || !payload.title || !payload.body) return null;

  // 1. Save to PostgreSQL
  const saved = await notificationRepo.createInAppNotification({
    userId: payload.userId,
    category: payload.category || 'ORDER',
    eventType: payload.eventType || 'ORDER_UPDATE',
    title: payload.title,
    body: payload.body,
    data: payload.data || {},
    priority: payload.priority || 'NORMAL',
  });

  // 2. Instant Real-time WebSocket Push
  emitToUser(payload.userId, 'new_notification', saved);
  console.log(`🔔 [Notification] Sent to user:${payload.userId} | ${payload.title}`);

  // 3. Android FCM Push (Non-blocking background)
  void (async () => {
    try {
      const deviceTokens = await prisma.deviceToken.findMany({
        where: { userId: payload.userId },
        select: { token: true },
      });
      const tokens = deviceTokens.map((d) => d.token).filter(Boolean);
      if (tokens.length > 0) {
        await sendFcmPush(tokens, payload.title, payload.body, {
          notificationId: saved.id,
          ...(payload.data || {}),
        });
      }
    } catch (err) {
      console.warn('FCM background push warning:', err);
    }
  })();

  return saved;
};

/**
 * Notify Pharmacy Staff (for target pharmacy) + ALL active SUPER_ADMIN users
 */
export const notifyPharmacyAndAdmins = async (
  pharmacyId: string | null | undefined,
  payload: Omit<NotificationPayload, 'userId'>
) => {
  try {
    const targetUserIds = new Set<string>();

    // 1. Pharmacy Staff of the target pharmacy
    if (pharmacyId) {
      const staffList = await prisma.pharmacyStaff.findMany({
        where: { pharmacyId, isActive: true },
        select: { userId: true },
      });
      staffList.forEach((s) => targetUserIds.add(s.userId));
    }

    // 2. All active SUPER_ADMIN users
    const admins = await prisma.user.findMany({
      where: {
        status: 'ACTIVE',
        role: { name: 'SUPER_ADMIN' },
      },
      select: { id: true },
    });
    admins.forEach((a) => targetUserIds.add(a.id));

    if (targetUserIds.size === 0) {
      console.warn('⚠️ [Notification] No pharmacy staff or super admin found to notify.');
      return;
    }

    await Promise.allSettled(
      Array.from(targetUserIds).map((uid) =>
        enqueueNotification({
          userId: uid,
          ...payload,
        })
      )
    );
  } catch (err) {
    console.warn('notifyPharmacyAndAdmins warning:', err);
  }
};