import { prisma } from '../../config/prisma';
import * as notificationRepo from './notification.repository';
import { emitToUser } from '../../config/socket';
import { sendFcmToUser } from '../../config/firebase';
import { sendWebPushToUser } from '../../config/webPush';

export interface NotificationPayload {
  userId: string;
  title: string;
  body: string;
  data?: any;
  category?: any;
  eventType?: string;
  priority?: any;
  bypassQuietHours?: boolean;
  awaitPush?: boolean;
}

export const enqueueNotification = async (payload: NotificationPayload) => {
  if (!payload.userId || !payload.title || !payload.body) return null;

  try {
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

    // 3. Dispatch Web Push & Mobile FCM Push concurrently so slow/failing WebPush never delays or blocks FCM
    const dispatchPush = async () => {
      const webPushPromise = sendWebPushToUser(payload.userId, {
        title: payload.title,
        body: payload.body,
        tag: saved.id,
        url: payload.data?.link || '/',
        data: {
          notificationId: saved.id,
          category: saved.category,
          eventType: saved.eventType,
          ...(payload.data || {}),
        },
      }).catch((err) => {
        console.warn('WebPush background warning:', err);
        return { sent: 0, total: 0 };
      });

      const fcmPromise = sendFcmToUser(payload.userId, {
        title: payload.title,
        body: payload.body,
        category: String(saved.category || 'ORDER'),
        eventType: String(saved.eventType || 'ORDER_UPDATE'),
        priority: String(saved.priority || 'NORMAL'),
        bypassQuietHours: Boolean(payload.bypassQuietHours || String(payload.priority || '').toUpperCase() === 'URGENT'),
        data: {
          notificationId: saved.id,
          ...(payload.data || {}),
        },
      }).catch((err) => {
        console.warn('FCM background push warning:', err);
        return { sent: 0, failed: 0, total: 0, errors: ['fcm_exception'], firebaseConfigured: false, firebaseProjectId: null, activeDeviceTokens: 0, reason: 'fcm_exception' };
      });

      const [, fcmSettled] = await Promise.allSettled([webPushPromise, fcmPromise]);
      if (fcmSettled.status === 'fulfilled') {
        return fcmSettled.value;
      }
      return { sent: 0, failed: 0, total: 0, errors: ['fcm_exception'], firebaseConfigured: false, firebaseProjectId: null, activeDeviceTokens: 0, reason: 'fcm_exception' };
    };

    if (payload.awaitPush) {
      const fcmResult = await dispatchPush();
      return { ...saved, fcmResult };
    }

    void dispatchPush();
    return saved;
  } catch (err) {
    console.error(`❌ [Notification] Failed for user:${payload.userId} (${payload.title}):`, err);
    return null;
  }
};

/**
 * Notify Pharmacy Staff (for target pharmacy) + ALL active SUPER_ADMIN users
 */
export const notifyPharmacyAndAdmins = async (
  pharmacyId: string | null | undefined,
  payload: Omit<NotificationPayload, 'userId'>
) => {
  try {
    const [staffList, admins] = await Promise.all([
      pharmacyId
        ? prisma.pharmacyStaff.findMany({
            where: { pharmacyId, isActive: true },
            select: { userId: true },
          })
        : Promise.resolve([]),
      prisma.user.findMany({
        where: {
          status: 'ACTIVE',
          role: { name: 'SUPER_ADMIN' },
        },
        select: { id: true },
      }),
    ]);

    const targetUserIds = new Set<string>([
      ...staffList.map((s) => s.userId),
      ...admins.map((a) => a.id),
    ]);

    console.log(
      `📢 [notifyPharmacyAndAdmins] pharmacyId=${pharmacyId || 'NONE'} | staff=${staffList.length} | admins=${admins.length} | total=${targetUserIds.size}`
    );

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
    console.error('❌ notifyPharmacyAndAdmins error:', err);
  }
};