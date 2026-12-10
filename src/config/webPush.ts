import crypto from 'crypto';
import webpush from 'web-push';
import { prisma } from './prisma';

let vapidInitPromise: Promise<{ publicKey: string; privateKey: string; subject: string }> | null = null;

const getOrInitVapidKeys = async (): Promise<{ publicKey: string; privateKey: string; subject: string }> => {
    if (vapidInitPromise) return vapidInitPromise;

    vapidInitPromise = (async () => {
        const subject = process.env.VAPID_SUBJECT || 'mailto:support@oshudwala.in';
        let publicKey = (process.env.VAPID_PUBLIC_KEY || '').trim();
        let privateKey = (process.env.VAPID_PRIVATE_KEY || '').trim();

        if (!publicKey || !privateKey) {
            const existing = await prisma.platformSetting.findUnique({
                where: { key: 'web_push_vapid' },
            });
            const stored = (existing?.value && typeof existing.value === 'object' ? existing.value : null) as any;

            if (stored?.publicKey && stored?.privateKey) {
                publicKey = String(stored.publicKey);
                privateKey = String(stored.privateKey);
            } else {
                const generated = webpush.generateVAPIDKeys();
                publicKey = generated.publicKey;
                privateKey = generated.privateKey;
                await prisma.platformSetting.upsert({
                    where: { key: 'web_push_vapid' },
                    update: { value: { publicKey, privateKey, subject } },
                    create: { key: 'web_push_vapid', value: { publicKey, privateKey, subject } },
                });
            }
        }

        webpush.setVapidDetails(subject, publicKey, privateKey);
        return { publicKey, privateKey, subject };
    })();

    try {
        return await vapidInitPromise;
    } catch (err) {
        vapidInitPromise = null;
        throw err;
    }
};

export const getVapidPublicKey = async (): Promise<string> => {
    const { publicKey } = await getOrInitVapidKeys();
    return publicKey;
};

export interface WebPushSubscriptionInput {
    endpoint: string;
    keys: {
        p256dh: string;
        auth: string;
    };
}

const makeWebDeviceId = (endpoint: string) =>
    `webpush_${crypto.createHash('sha256').update(endpoint).digest('hex').slice(0, 24)}`;

export const saveWebPushSubscription = async (
    userId: string,
    subscription: WebPushSubscriptionInput,
    userAgent?: string
) => {
    const endpoint = String(subscription?.endpoint || '').trim();
    const p256dh = String(subscription?.keys?.p256dh || '').trim();
    const auth = String(subscription?.keys?.auth || '').trim();

    if (!endpoint || !p256dh || !auth) {
        throw new Error('Invalid push subscription payload');
    }

    const deviceId = makeWebDeviceId(endpoint);
    const tokenStr = JSON.stringify({ endpoint, keys: { p256dh, auth } });
    const deviceModel = userAgent ? userAgent.slice(0, 120) : 'Chrome Web';

    return await prisma.$transaction(async (tx) => {
        await tx.deviceToken.deleteMany({
            where: {
                token: tokenStr,
                NOT: { AND: [{ userId }, { deviceId }] },
            },
        });

        return await tx.deviceToken.upsert({
            where: { userId_deviceId: { userId, deviceId } },
            update: {
                token: tokenStr,
                platform: 'WEB',
                deviceModel,
                isActive: true,
                invalidatedAt: null,
                invalidReason: null,
                lastSeenAt: new Date(),
            },
            create: {
                userId,
                deviceId,
                token: tokenStr,
                platform: 'WEB',
                deviceModel,
                isActive: true,
                lastSeenAt: new Date(),
            },
        });
    });
};

export const removeWebPushSubscription = async (userId: string, endpoint: string) => {
    const cleanEndpoint = String(endpoint || '').trim();
    if (!cleanEndpoint) return;
    const deviceId = makeWebDeviceId(cleanEndpoint);
    await prisma.deviceToken.deleteMany({
        where: { userId, deviceId, platform: 'WEB' },
    });
};

export const sendWebPushToUser = async (
    userId: string,
    payload: {
        title: string;
        body: string;
        url?: string;
        tag?: string;
        data?: Record<string, any>;
    }
) => {
    try {
        await getOrInitVapidKeys();

        const webTokens = await prisma.deviceToken.findMany({
            where: { userId, platform: 'WEB', isActive: true },
            select: { id: true, token: true },
        });

        if (webTokens.length === 0) return { sent: 0, total: 0 };

        const message = JSON.stringify({
            title: payload.title || 'Oshud Wala',
            body: payload.body || 'You have a new update.',
            icon: '/emblem.png',
            badge: '/emblem.png',
            tag: payload.tag || `oshud-${Date.now()}`,
            url: payload.url || payload.data?.link || '/',
            data: payload.data || {},
        });

        let sent = 0;
        await Promise.allSettled(
            webTokens.map(async (row) => {
                let parsed: WebPushSubscriptionInput | null = null;
                try {
                    const obj = JSON.parse(row.token);
                    if (obj?.endpoint && obj?.keys?.p256dh && obj?.keys?.auth) {
                        parsed = obj;
                    }
                } catch {
                    return;
                }
                if (!parsed) return;

                try {
                    await webpush.sendNotification(parsed, message, {
                        TTL: 86400,
                        urgency: 'high',
                    });
                    sent++;
                } catch (err: any) {
                    const code = err?.statusCode;
                    if (code === 404 || code === 410) {
                        await prisma.deviceToken.update({
                            where: { id: row.id },
                            data: {
                                isActive: false,
                                invalidatedAt: new Date(),
                                invalidReason: `WEBPUSH_${code}`,
                            },
                        }).catch(() => {});
                    }
                }
            })
        );

        return { sent, total: webTokens.length };
    } catch {
        return { sent: 0, total: 0 };
    }
};


export const sendWebPushToRoles = async (
    targetRoles: string[],
    payload: {
        title: string;
        body: string;
        url?: string;
        tag?: string;
        data?: Record<string, any>;
    }
) => {
    try {
        await getOrInitVapidKeys();
        const normalizedRoles = (targetRoles || []).map((r) => String(r).trim().toUpperCase()).filter(Boolean);
        const isAll = normalizedRoles.length === 0 || normalizedRoles.includes('ALL');

        const webTokens = await prisma.deviceToken.findMany({
            where: { platform: 'WEB', isActive: true },
            select: {
                id: true,
                token: true,
                user: { select: { status: true, role: { select: { name: true } } } },
            },
        });

        const matching = webTokens.filter((row) => {
            if (row.user?.status && row.user.status !== 'ACTIVE') return false;
            if (isAll) return true;
            const roleName = String(row.user?.role?.name || '').toUpperCase();
            return normalizedRoles.includes(roleName);
        });

        if (matching.length === 0) return { sent: 0, total: 0 };

        const message = JSON.stringify({
            title: payload.title || 'Oshud Wala',
            body: payload.body || 'You have a new update.',
            icon: '/emblem.png',
            badge: '/emblem.png',
            tag: payload.tag || `oshud-role-${Date.now()}`,
            url: payload.url || payload.data?.link || '/',
            data: payload.data || {},
        });

        let sent = 0;
        await Promise.allSettled(
            matching.map(async (row) => {
                let parsed: WebPushSubscriptionInput | null = null;
                try {
                    const obj = JSON.parse(row.token);
                    if (obj?.endpoint && obj?.keys?.p256dh && obj?.keys?.auth) parsed = obj;
                } catch {
                    return;
                }
                if (!parsed) return;

                try {
                    await webpush.sendNotification(parsed, message, { TTL: 86400, urgency: 'high' });
                    sent++;
                } catch (err: any) {
                    const code = err?.statusCode;
                    if (code === 404 || code === 410) {
                        await prisma.deviceToken.update({
                            where: { id: row.id },
                            data: { isActive: false, invalidatedAt: new Date(), invalidReason: `WEBPUSH_${code}` },
                        }).catch(() => {});
                    }
                }
            })
        );

        return { sent, total: matching.length };
    } catch {
        return { sent: 0, total: 0 };
    }
};
