import * as notificationRepo from './notification.repository';
import { emitToUser } from '../../config/socket';
import { sendFcmToUser } from '../../config/firebase';
import { sendWebPushToUser } from '../../config/webPush';

export interface NotificationJobPayload {
  userId: string;
  title: string;
  body: string;
  data?: Record<string, any>;
  category?: any;
  eventType?: string;
  priority?: any;
  bypassQuietHours?: boolean;
}

/**
 * Direct notification processor (DB + WebSocket + Mobile FCM).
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

  // 3. Dispatch Web Push & Mobile FCM push concurrently so errors/latency in one never block the other
  await Promise.allSettled([
    sendWebPushToUser(userId, {
      title,
      body,
      tag: saved.id,
      url: data?.link || '/',
      data: {
        notificationId: saved.id,
        category: saved.category,
        eventType: saved.eventType,
        ...(data || {}),
      },
    }),
    sendFcmToUser(userId, {
      title,
      body,
      category: String(saved.category || 'SYSTEM'),
      eventType: String(saved.eventType || 'PUSH_NOTIFICATION'),
      priority: String(saved.priority || 'NORMAL'),
      bypassQuietHours: Boolean(payload.bypassQuietHours || String(priority || '').toUpperCase() === 'URGENT'),
      data: {
        notificationId: saved.id,
        ...(data || {}),
      },
    }),
  ]);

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