import fs from 'fs';
import path from 'path';
import admin from 'firebase-admin';
import { prisma } from './prisma';

let isFirebaseReady = false;
let firebaseInitError: string | null = null;
let firebaseProjectId: string | null = null;
let loggedMissingWarning = false;

const escapeControlCharsInsideJsonStrings = (input: string): string => {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inString) {
      if (escaped) {
        out += ch;
        escaped = false;
      } else if (ch === '\\') {
        out += ch;
        escaped = true;
      } else if (ch === '"') {
        out += ch;
        inString = false;
      } else if (ch === '\n') {
        out += '\\n';
      } else if (ch === '\r') {
        out += '\\r';
      } else {
        out += ch;
      }
    } else {
      if (ch === '"') inString = true;
      out += ch;
    }
  }
  return out;
};

const parseRawServiceAccountJson = (raw: string): Record<string, any> => {
  let trimmed = String(raw || '').trim();
  if (!trimmed) {
    throw new Error('Empty Firebase service account string');
  }

  const tryParseObject = (input: string): Record<string, any> => {
    let val: any;
    try {
      val = JSON.parse(input);
    } catch {
      // Escape raw newlines ONLY inside JSON string literals (preserves pretty-printed multi-line JSON!)
      val = JSON.parse(escapeControlCharsInsideJsonStrings(input));
    }
    if (typeof val === 'string') {
      val = JSON.parse(val);
    }
    return val;
  };

  let parsed: Record<string, any>;
  try {
    parsed = tryParseObject(trimmed);
  } catch {
    // Strip wrapping single/double quotes added by some hosting UIs or .env parsers
    const unwrapped =
      (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
      (trimmed.startsWith('"') && trimmed.endsWith('"'))
        ? trimmed.slice(1, -1).trim()
        : trimmed;
    parsed = tryParseObject(unwrapped);
  }

  if (typeof parsed?.private_key === 'string') {
    parsed.private_key = parsed.private_key
      .replace(/\\r\\n/g, '\n')
      .replace(/\\n/g, '\n')
      .replace(/\r\n/g, '\n');
  }
  return parsed;
};

const loadServiceAccount = (): Record<string, any> | null => {
  try {
    if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON && process.env.FIREBASE_SERVICE_ACCOUNT_JSON.trim().length > 10) {
      return parseRawServiceAccountJson(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
    }
    if (process.env.FIREBASE_SERVICE_ACCOUNT_BASE64 && process.env.FIREBASE_SERVICE_ACCOUNT_BASE64.trim().length > 10) {
      const decoded = Buffer.from(process.env.FIREBASE_SERVICE_ACCOUNT_BASE64.trim(), 'base64').toString('utf8');
      return parseRawServiceAccountJson(decoded);
    }
    if (
      process.env.FIREBASE_PROJECT_ID &&
      process.env.FIREBASE_CLIENT_EMAIL &&
      process.env.FIREBASE_PRIVATE_KEY
    ) {
      return {
        type: 'service_account',
        project_id: process.env.FIREBASE_PROJECT_ID.trim(),
        client_email: process.env.FIREBASE_CLIENT_EMAIL.trim(),
        private_key: process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n'),
      };
    }
    if (process.env.FIREBASE_SERVICE_ACCOUNT_PATH) {
      const resolved = path.resolve(process.cwd(), process.env.FIREBASE_SERVICE_ACCOUNT_PATH);
      if (fs.existsSync(resolved)) {
        return JSON.parse(fs.readFileSync(resolved, 'utf8'));
      }
    }
  } catch (err: any) {
    firebaseInitError = err?.message || 'firebase_service_account_parse_error';
    console.warn('⚠️ Firebase service account parse warning:', firebaseInitError);
  }
  return null;
};

const ensureFirebaseInitialized = () => {
  if (isFirebaseReady) return true;

  try {
    if (admin.apps.length > 0) {
      isFirebaseReady = true;
      firebaseProjectId = (admin.app().options?.projectId as string) || firebaseProjectId || null;
      firebaseInitError = null;
      return true;
    }

    const serviceAccount = loadServiceAccount();
    if (serviceAccount) {
      admin.initializeApp({
        credential: admin.credential.cert(serviceAccount),
      });
      isFirebaseReady = true;
      firebaseProjectId = serviceAccount.project_id || null;
      firebaseInitError = null;
      console.log(`🔥 Firebase Admin initialized for Mobile FCM Push (project: ${firebaseProjectId || 'unknown'})`);
      return true;
    }

    if (!firebaseInitError) {
      firebaseInitError = 'firebase_credentials_missing';
    }
    if (!loggedMissingWarning) {
      loggedMissingWarning = true;
      console.warn(
        '⚠️ Firebase Admin not configured (set FIREBASE_SERVICE_ACCOUNT_JSON, FIREBASE_SERVICE_ACCOUNT_BASE64, or FIREBASE_PROJECT_ID + FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY)'
      );
    }
    return false;
  } catch (err: any) {
    firebaseInitError = err?.message || 'firebase_init_failed';
    if (!loggedMissingWarning) {
      loggedMissingWarning = true;
      console.warn('⚠️ Firebase Admin init skipped:', firebaseInitError);
    }
    return false;
  }
};

ensureFirebaseInitialized();

export const isFirebaseConfigured = () => ensureFirebaseInitialized();
export const getFirebaseStatus = () => {
  ensureFirebaseInitialized();
  return {
    configured: isFirebaseReady,
    projectId: firebaseProjectId,
    initError: firebaseInitError,
  };
};

const INVALID_FCM_ERROR_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
  'messaging/mismatched-credential',
]);

const isInsideQuietHours = (
  startMin: number | null | undefined,
  endMin: number | null | undefined,
  timeZone?: string | null
) => {
  if (
    startMin === null ||
    startMin === undefined ||
    endMin === null ||
    endMin === undefined
  ) {
    return false;
  }
  try {
    const tz = timeZone || 'Asia/Kolkata';
    const timeStr = new Date().toLocaleTimeString('en-GB', {
      timeZone: tz,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    const [hh, mm] = timeStr.split(':').map(Number);
    if (Number.isNaN(hh) || Number.isNaN(mm)) return false;
    const nowMin = hh * 60 + mm;
    if (startMin <= endMin) {
      return nowMin >= startMin && nowMin < endMin;
    }
    return nowMin >= startMin || nowMin < endMin;
  } catch {
    return false;
  }
};

export const sendFcmPush = async (
  tokens: string[],
  title: string,
  body: string,
  data: Record<string, any> = {}
) => {
  ensureFirebaseInitialized();
  const uniqueTokens = Array.from(new Set((tokens || []).map((t) => String(t || '').trim()).filter(Boolean)));
  if (!isFirebaseReady || uniqueTokens.length === 0) {
    return {
      sent: 0,
      failed: 0,
      total: uniqueTokens.length,
      errors: [] as string[],
      reason: !isFirebaseReady ? firebaseInitError || 'firebase_not_configured' : 'no_tokens',
    };
  }

  // FCM data values must be strings
  const stringData: Record<string, string> = {};
  Object.entries({ title, body, ...data }).forEach(([k, v]) => {
    if (v !== undefined && v !== null) {
      stringData[k] = typeof v === 'string' ? v : JSON.stringify(v);
    }
  });

  const tag = stringData.notificationId || stringData.announcementId || stringData.tag || undefined;
  if (tag && !stringData.tag) {
    stringData.tag = tag;
  }
  let totalSent = 0;
  let totalFailed = 0;
  const allErrors: string[] = [];

  // Send in chunks of 500 (FCM multicast limit)
  for (let i = 0; i < uniqueTokens.length; i += 500) {
    const batch = uniqueTokens.slice(i, i + 500);
    try {
      const response = await admin.messaging().sendEachForMulticast({
        tokens: batch,
        notification: { title, body },
        data: stringData,
        android: {
          priority: 'high',
          ttl: 86400 * 1000,
          notification: {
            sound: 'default',
            defaultSound: true,
            defaultVibrateTimings: true,
            defaultLightSettings: true,
            color: '#075C40',
            channelId: 'oshudwala_orders',
            priority: 'max',
            visibility: 'public',
            ...(tag ? { tag } : {}),
          },
        },
        apns: {
          headers: {
            'apns-priority': '10',
            ...(tag ? { 'apns-collapse-id': tag.slice(0, 64) } : {}),
          },
          payload: {
            aps: {
              alert: { title, body },
              sound: 'default',
            },
          },
        },
      });

      totalSent += response.successCount || 0;
      totalFailed += response.failureCount || 0;

      const deadTokensByReason: Record<string, string[]> = {};
      response.responses?.forEach((resItem, idx) => {
        if (!resItem.success) {
          const code = resItem.error?.code || 'unknown';
          if (!allErrors.includes(code)) allErrors.push(code);
          console.warn('⚠️ FCM token delivery failed:', code, resItem.error?.message || '');
          if (INVALID_FCM_ERROR_CODES.has(code)) {
            if (!deadTokensByReason[code]) deadTokensByReason[code] = [];
            deadTokensByReason[code].push(batch[idx]);
          }
        }
      });

      for (const [reason, badTokens] of Object.entries(deadTokensByReason)) {
        if (badTokens.length > 0) {
          await prisma.deviceToken
            .updateMany({
              where: { token: { in: badTokens } },
              data: {
                isActive: false,
                invalidatedAt: new Date(),
                invalidReason: reason,
              },
            })
            .catch(() => {});
        }
      }
    } catch (err: any) {
      totalFailed += batch.length;
      const errCode = String(err?.code || err?.message || 'fcm_batch_error');
      if (!allErrors.includes(errCode)) allErrors.push(errCode);
      console.warn('⚠️ FCM send error:', err?.message || err);
    }
  }

  return {
    sent: totalSent,
    failed: totalFailed,
    total: uniqueTokens.length,
    errors: allErrors,
    reason: allErrors.length > 0 && totalSent === 0 ? allErrors[0] : null,
  };
};

export const sendFcmToUser = async (
  userId: string,
  payload: {
    title: string;
    body: string;
    category?: string;
    eventType?: string;
    priority?: string;
    bypassQuietHours?: boolean;
    data?: Record<string, any>;
  }
) => {
  if (!ensureFirebaseInitialized()) {
    return {
      sent: 0,
      failed: 0,
      total: 0,
      errors: [] as string[],
      firebaseConfigured: false,
      firebaseProjectId: null,
      activeDeviceTokens: 0,
      reason: firebaseInitError || 'firebase_not_configured',
    };
  }
  if (!userId || !payload?.title || !payload?.body) {
    return {
      sent: 0,
      failed: 0,
      total: 0,
      errors: [] as string[],
      firebaseConfigured: true,
      firebaseProjectId,
      activeDeviceTokens: 0,
      reason: 'invalid_payload',
    };
  }

  try {
    const [globalSetting, categoryPref, deviceTokens] = await Promise.all([
      prisma.notificationSetting.findUnique({ where: { userId } }),
      payload.category
        ? prisma.notificationPreference
            .findUnique({
              where: { userId_category: { userId, category: payload.category as any } },
            })
            .catch(() => null)
        : Promise.resolve(null),
      prisma.deviceToken.findMany({
        where: { userId, isActive: true, platform: { not: 'WEB' } },
        select: { token: true },
      }),
    ]);

    if (globalSetting && globalSetting.pushEnabled === false) {
      return {
        sent: 0,
        failed: 0,
        total: 0,
        errors: [] as string[],
        firebaseConfigured: true,
        firebaseProjectId,
        activeDeviceTokens: deviceTokens.length,
        reason: 'push_disabled_global',
      };
    }
    if (categoryPref && categoryPref.pushEnabled === false) {
      return {
        sent: 0,
        failed: 0,
        total: 0,
        errors: [] as string[],
        firebaseConfigured: true,
        firebaseProjectId,
        activeDeviceTokens: deviceTokens.length,
        reason: 'push_disabled_category',
      };
    }
    if (
      !payload.bypassQuietHours &&
      payload.priority !== 'URGENT' &&
      globalSetting &&
      isInsideQuietHours(
        globalSetting.quietStartMinute,
        globalSetting.quietEndMinute,
        globalSetting.timezone
      )
    ) {
      return {
        sent: 0,
        failed: 0,
        total: 0,
        errors: [] as string[],
        firebaseConfigured: true,
        firebaseProjectId,
        activeDeviceTokens: deviceTokens.length,
        reason: 'quiet_hours',
      };
    }

    const tokens = deviceTokens.map((d) => d.token).filter(Boolean);
    if (tokens.length === 0) {
      return {
        sent: 0,
        failed: 0,
        total: 0,
        errors: [] as string[],
        firebaseConfigured: true,
        firebaseProjectId,
        activeDeviceTokens: 0,
        reason: 'no_active_device_tokens',
      };
    }

    const res = await sendFcmPush(tokens, payload.title, payload.body, {
      ...(payload.data || {}),
      ...(payload.category ? { category: payload.category } : {}),
      ...(payload.eventType ? { eventType: payload.eventType } : {}),
    });
    return {
      ...res,
      firebaseConfigured: true,
      firebaseProjectId,
      activeDeviceTokens: tokens.length,
    };
  } catch (err: any) {
    console.warn('⚠️ FCM sendToUser warning:', err?.message || err);
    return {
      sent: 0,
      failed: 0,
      total: 0,
      errors: [String(err?.code || err?.message || 'fcm_error')],
      firebaseConfigured: isFirebaseReady,
      firebaseProjectId,
      activeDeviceTokens: 0,
      reason: err?.message || 'fcm_error',
    };
  }
};

export const sendFcmToRoles = async (
  targetRoles: string[],
  payload: {
    title: string;
    body: string;
    tag?: string;
    data?: Record<string, any>;
  }
) => {
  if (!ensureFirebaseInitialized() || !payload?.title || !payload?.body) {
    return { sent: 0, total: 0 };
  }

  try {
    const normalizedRoles = (targetRoles || []).map((r) => String(r).trim().toUpperCase()).filter(Boolean);
    const isAll = normalizedRoles.length === 0 || normalizedRoles.includes('ALL');

    const deviceRows = await prisma.deviceToken.findMany({
      where: { isActive: true, platform: { not: 'WEB' } },
      select: {
        token: true,
        user: {
          select: {
            status: true,
            role: { select: { name: true } },
            notificationSetting: { select: { pushEnabled: true } },
          },
        },
      },
    });

    const tokens = deviceRows
      .filter((row) => {
        if (row.user?.status && row.user.status !== 'ACTIVE') return false;
        if (row.user?.notificationSetting && row.user.notificationSetting.pushEnabled === false) {
          return false;
        }
        if (isAll) return true;
        const roleName = String(row.user?.role?.name || '').toUpperCase();
        return normalizedRoles.includes(roleName);
      })
      .map((row) => row.token)
      .filter(Boolean);

    if (tokens.length === 0) return { sent: 0, total: 0 };

    return await sendFcmPush(tokens, payload.title, payload.body, {
      ...(payload.tag ? { tag: payload.tag } : {}),
      ...(payload.data || {}),
    });
  } catch (err: any) {
    console.warn('⚠️ FCM sendToRoles warning:', err?.message || err);
    return { sent: 0, total: 0 };
  }
};
