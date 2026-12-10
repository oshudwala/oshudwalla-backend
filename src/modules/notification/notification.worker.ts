import { PrismaClient } from '@prisma/client';
import * as notificationRepo from './notification.repository';
import { emitToUser } from '../../config/socket';
import { sendFcmPush } from '../../config/firebase';
import { sendWebPushToUser } from '../../config/webPush';

const prisma = new PrismaClient();

export interface NotificationJobPayload {
  userId: string;
  title: string;
  body: string;
  data?: Record<string, any>;
  category?: any;
  eventType?: string;
  priority?: any;
}

/**
 * Direct notification processor (DB + WebSocket + Android FCM).
 * BullMQ/Redis is intentionally bypassed so Redis is reserved strictly for Login OTP.
 */
export const processNotificationJob = async (payload: NotificationJobPayload) => {
  const { userId, title, body, data, category, eventType, priority } = payload;

  if (!userId || !title || !body) {
    return { status: 'skipped', time: new Date().toISOString() };
  }

  // 1. Save to PostgreSQL
  const saved = await notificationRepo.createInAppNotification({
    userId,
    category: category || 'SYSTEM',
    eventType: eventType || 'PUSH_NOTIFICATION',
    title,
    body,
    data: data || {},
    priority: priority || 'NORMAL',
  });

  // 2. Real-time WebSocket push (Web & Live App)
  emitToUser(userId, 'new_notification', saved);

  // 3. Background Web Push (works when Chrome is closed)
  await sendWebPushToUser(userId, {
    title,
    body,
    tag: saved.id,
    url: data?.link || '/',
    data: { notificationId: saved.id, ...(data || {}) },
  });

  // 4. Android FCM push
  try {
    const deviceTokens = await prisma.deviceToken.findMany({
      where: { userId, isActive: true, platform: { not: 'WEB' } },
      select: { token: true },
    });
    const tokens = deviceTokens.map((d) => d.token).filter(Boolean);
    if (tokens.length > 0) {
      await sendFcmPush(tokens, title, body, {
        notificationId: saved.id,
        ...(data || {}),
      });
    }
  } catch (err) {
    console.warn('FCM push warning:', err);
  }

  return {
    status: 'sent',
    notificationId: saved.id,
    time: new Date().toISOString(),
  };
};

/**
 * Safe no-op stub so existing imports in server.ts (e.g., graceful shutdown)
 * continue to work without polling Redis.
 */
export const notificationWorker = {
  on: (_event: string, _listener: (...args: any[]) => void) => notificationWorker,
  close: async () => {
    return;
  },
};

export default notificationWorker;