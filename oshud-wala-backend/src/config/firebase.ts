import admin from 'firebase-admin';

let isFirebaseReady = false;

try {
  if (!admin.apps.length && process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
    });
    isFirebaseReady = true;
    console.log('🔥 Firebase Admin initialized for Android FCM');
  }
} catch (err: any) {
  console.warn('⚠️ Firebase Admin init skipped:', err.message);
}

export const sendFcmPush = async (
  tokens: string[],
  title: string,
  body: string,
  data: Record<string, any> = {}
) => {
  if (!isFirebaseReady || !tokens.length) return;

  // FCM data values must be strings
  const stringData: Record<string, string> = {};
  Object.entries(data).forEach(([k, v]) => {
    if (v !== undefined && v !== null) {
      stringData[k] = typeof v === 'string' ? v : JSON.stringify(v);
    }
  });

  try {
    await admin.messaging().sendEachForMulticast({
      tokens,
      notification: { title, body },
      data: stringData,
      android: {
        priority: 'high',
        notification: {
          sound: 'default',
          channelId: 'oshudwala_orders',
        },
      },
    });
  } catch (err: any) {
    console.warn('⚠️ FCM send error:', err.message);
  }
};