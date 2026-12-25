import crypto from 'crypto';
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

const VALID_NOTIFICATION_CATEGORIES = new Set([
    'ORDER',
    'DELIVERY',
    'PRESCRIPTION',
    'APPOINTMENT',
    'QUEUE',
    'PAYMENT',
    'WALLET',
    'REFERRAL',
    'SUPPORT',
    'SECURITY',
    'PHARMACY',
    'SYSTEM',
]);

export const normalizeNotificationCategory = (category: any) => {
    const upper = String(category || 'SYSTEM').trim().toUpperCase();
    return VALID_NOTIFICATION_CATEGORIES.has(upper) ? upper : 'SYSTEM';
};

export const normalizeNotificationPriority = (priority: any) => {
    const upper = String(priority || 'NORMAL').trim().toUpperCase();
    return upper === 'HIGH' || upper === 'URGENT' ? 'HIGH' : 'NORMAL';
};

export const saveOrUpdateDeviceToken = async (userId: string, fcmToken: string, deviceType: any, deviceId?: string) => {
    const normalizedToken = String(fcmToken || '').trim();
    const cleanedDeviceId = typeof deviceId === 'string' ? deviceId.trim() : '';
    const resolvedDeviceId =
        cleanedDeviceId ||
        `fcm_${crypto.createHash('sha256').update(normalizedToken).digest('hex').slice(0, 24)}`;
    const now = new Date();

    // Atomic upsert respecting BOTH unique constraints: token @unique and @@unique([userId, deviceId]).
    // Handles account switching on the same device AND FCM token rotation on the same deviceId without P2002 crashes.
    return await prisma.$transaction(async (tx) => {
        await tx.deviceToken.deleteMany({
            where: {
                token: normalizedToken,
                NOT: { AND: [{ userId }, { deviceId: resolvedDeviceId }] },
            },
        });

        return await tx.deviceToken.upsert({
            where: { userId_deviceId: { userId, deviceId: resolvedDeviceId } },
            update: {
                token: normalizedToken,
                platform: deviceType,
                isActive: true,
                invalidatedAt: null,
                invalidReason: null,
                lastSeenAt: now,
            },
            create: {
                userId,
                token: normalizedToken,
                platform: deviceType,
                deviceId: resolvedDeviceId,
                isActive: true,
                lastSeenAt: now,
            },
        });
    });
};

export const removeDeviceToken = async (userId: string, fcmToken: string) => {
    return await prisma.deviceToken.deleteMany({
        where: { userId, token: fcmToken }
    });
};

export const getNotificationSettings = async (userId: string) => {
    return await prisma.notificationSetting.findUnique({
        where: { userId }
    });
};

export const getNotificationPreferences = async (userId: string) => {
    return await prisma.notificationPreference.findMany({
        where: { userId }
    });
};

export const upsertGlobalSettings = async (userId: string, data: any) => {
    return await prisma.notificationSetting.upsert({
        where: { userId },
        update: data,
        create: { userId, ...data }
    });
};

export const upsertCategoryPreferences = async (userId: string, categories: any[]) => {
    return await prisma.$transaction(
        categories.map(cat =>
            prisma.notificationPreference.upsert({
                where: { userId_category: { userId, category: cat.category } },
                update: { pushEnabled: cat.pushEnabled, inAppEnabled: cat.inAppEnabled },
                create: { userId, category: cat.category, pushEnabled: cat.pushEnabled, inAppEnabled: cat.inAppEnabled }
            })
        )
    );
};

// ---------------------------------------------------------------------------
// IN-APP NOTIFICATION REPOSITORY (Strictly scoped by userId)
// ---------------------------------------------------------------------------

export interface NotificationQueryOptions {
    page?: number;
    limit?: number;
    unreadOnly?: boolean;
    category?: any;
}

export const getNotificationsByUser = async (userId: string, options: NotificationQueryOptions = {}) => {
    const page = Math.max(1, Number(options.page) || 1);
    const limit = Math.max(1, Math.min(100, Number(options.limit) || 20));
    const skip = (page - 1) * limit;

    const where: any = {
        userId,
        NOT: {
            dedupeKey: { startsWith: 'init_' }
        }
    };
    if (options.unreadOnly) {
        where.readAt = null;
    }
    if (options.category) {
        where.category = options.category;
    }

    const [items, total, unreadCount] = await Promise.all([
        prisma.notification.findMany({
            where,
            orderBy: { createdAt: 'desc' },
            skip,
            take: limit,
        }),
        prisma.notification.count({ where }),
        prisma.notification.count({
            where: {
                userId,
                readAt: null,
                NOT: {
                    dedupeKey: { startsWith: 'init_' }
                }
            }
        }),
    ]);

    return {
        items,
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit) || 1,
        unreadCount,
    };
};

export const getUnreadCountByUser = async (userId: string) => {
    return await prisma.notification.count({
        where: {
            userId,
            readAt: null,
            NOT: {
                dedupeKey: { startsWith: 'init_' }
            }
        }
    });
};

export const markNotificationRead = async (notificationId: string, userId: string) => {
    return await prisma.notification.updateMany({
        where: { id: notificationId, userId },
        data: { readAt: new Date() }
    });
};

export const markAllNotificationsRead = async (userId: string) => {
    return await prisma.notification.updateMany({
        where: { userId, readAt: null },
        data: { readAt: new Date() }
    });
};

export const deleteNotification = async (notificationId: string, userId: string) => {
    return await prisma.notification.deleteMany({
        where: { id: notificationId, userId }
    });
};

export const clearReadNotifications = async (userId: string) => {
    return await prisma.notification.deleteMany({
        where: { userId, readAt: { not: null } }
    });
};

export const createInAppNotification = async (data: {
    userId: string;
    doctorId?: string;
    category: any;
    eventType: string;
    title: string;
    body: string;
    data?: any;
    priority?: any;
    dedupeKey?: string;
}) => {
    const dedupeKey = data.dedupeKey || `notif_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
    return await prisma.notification.create({
        data: {
            userId: data.userId,
            doctorId: data.doctorId,
            category: normalizeNotificationCategory(data.category) as any,
            eventType: data.eventType || 'IN_APP_MESSAGE',
            title: data.title,
            body: data.body,
            data: data.data || {},
            priority: normalizeNotificationPriority(data.priority) as any,
            dedupeKey,
        }
    });
};

const _pharmacySyncAt = new Map<string, number>();
const PHARMACY_SYNC_THROTTLE_MS = 30_000;

export const syncPharmacyNotifications = async (userId: string, role?: string) => {
    const now = Date.now();
    const lastRun = _pharmacySyncAt.get(userId) || 0;
    if (now - lastRun < PHARMACY_SYNC_THROTTLE_MS) {
        return;
    }
    _pharmacySyncAt.set(userId, now);
    if (_pharmacySyncAt.size > 1000) {
        const oldestKey = _pharmacySyncAt.keys().next().value;
        if (oldestKey) _pharmacySyncAt.delete(oldestKey);
    }

    try {
        const user = await prisma.user.findUnique({
            where: { id: userId },
            include: { role: true, pharmacyStaff: true },
        });

        const isPharmacy =
            role === 'PHARMACY' ||
            user?.role?.name === 'PHARMACY' ||
            (user?.pharmacyStaff && user.pharmacyStaff.some((s: any) => s.isActive));

        if (!isPharmacy) return;

        // Find primary or associated pharmacy
        let targetPharmacyId = user?.pharmacyStaff?.find((s: any) => s.isActive)?.pharmacyId;
        if (!targetPharmacyId) {
            const primary = await prisma.pharmacy.findFirst({
                where: { isPrimary: true, status: 'ACTIVE' },
            });
            targetPharmacyId = primary?.id;
        }
        if (!targetPharmacyId) {
            const anyActive = await prisma.pharmacy.findFirst({
                where: { status: 'ACTIVE' },
            });
            targetPharmacyId = anyActive?.id;
        }

        if (!targetPharmacyId) return;

        // 1. Sync pending prescriptions for this pharmacy (concurrent batch)
        const pendingRx = await prisma.prescription.findMany({
            where: {
                status: { in: ['SUBMITTED', 'FORWARDED_TO_PHARMACY', 'PHARMACY_VERIFYING'] },
                OR: [{ pharmacyId: targetPharmacyId }, { pharmacyId: null }],
            },
            take: 20,
            orderBy: { createdAt: 'desc' },
            select: { id: true, prescriptionNumber: true },
        });

        await Promise.allSettled(
            pendingRx.map((rx) => {
                const dedupeKey = `rx_audit_${rx.id}`;
                return prisma.notification.upsert({
                    where: { userId_dedupeKey: { userId, dedupeKey } },
                    create: {
                        userId,
                        category: 'PRESCRIPTION',
                        eventType: 'PRESCRIPTION_SUBMITTED',
                        title: `Prescription Awaiting Audit #${rx.prescriptionNumber}`,
                        body: `Prescription #${rx.prescriptionNumber} submitted for pharmacist verification & dispensing.`,
                        data: {
                            prescriptionId: rx.id,
                            prescriptionNumber: rx.prescriptionNumber,
                            link: '/pharmacy/prescriptions',
                        },
                        priority: 'HIGH',
                        dedupeKey,
                    },
                    update: {},
                });
            })
        );

        // 2. Sync orders requiring pharmacy fulfillment (concurrent batch)
        const activeOrders = await prisma.order.findMany({
            where: {
                pharmacyId: targetPharmacyId,
                status: { in: ['ACCEPTED', 'PREPARING', 'READY_FOR_PICKUP'] },
            },
            take: 20,
            orderBy: { placedAt: 'desc' },
            select: { id: true, orderNumber: true, status: true, totalPaise: true },
        });

        await Promise.allSettled(
            activeOrders.map((o) => {
                const dedupeKey = `ord_action_${o.status.toLowerCase()}_${o.id}`;
                let title = `Order #${o.orderNumber}`;
                let body = `Order #${o.orderNumber} for ₹${(o.totalPaise / 100).toFixed(2)}`;
                let link = '/pharmacy/orders';

                if (o.status === 'PREPARING') {
                    title = `Order #${o.orderNumber} - Approved & Preparing`;
                    body = `Prescription approved. Pack medicines and click "Prepared" when ready for pickup.`;
                    link = '/pharmacy/orders';
                } else if (o.status === 'READY_FOR_PICKUP') {
                    title = `Order #${o.orderNumber} - Approved & Prepared`;
                    body = `Medicines packed and ready for rider pickup and handover.`;
                    link = '/pharmacy/pickup';
                }

                return prisma.notification.upsert({
                    where: { userId_dedupeKey: { userId, dedupeKey } },
                    create: {
                        userId,
                        category: o.status === 'READY_FOR_PICKUP' ? 'DELIVERY' : 'ORDER',
                        eventType: `ORDER_${o.status}`,
                        title,
                        body,
                        data: { orderId: o.id, orderNumber: o.orderNumber, link },
                        priority: 'NORMAL',
                        dedupeKey,
                    },
                    update: {},
                });
            })
        );
    } catch (err) {
        console.warn('syncPharmacyNotifications warning:', err);
    }
};