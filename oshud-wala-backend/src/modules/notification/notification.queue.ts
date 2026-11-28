import { prisma } from '../../config/prisma';
import * as notificationRepo from './notification.repository';
import { emitToUser } from '../../config/socket';
import { sendFcmPush } from '../../config/firebase';

export const enqueueNotification = async (payload: {
  userId: string;
  title: string;
  body: string;
  data?: any;
  category?: any;
  eventType?: string;
  priority?: any;
}) => {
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

  // 2. Instant Real-time WebSocket Push (0ms delay)
  emitToUser(payload.userId, 'new_notification', saved);

  // 3. Android FCM Push — Fire-and-forget (API response slow hobe na)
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