import { deleteCloudinaryImage } from '../../utils/cloudinary.util';

export const PRESCRIPTION_CLEANUP_DELAY_MS = 48 * 60 * 60 * 1000; // 48 hours (2 days)

// Zero-Redis cleanup scheduler (BullMQ removed to protect Upstash Redis quota)
export const prescriptionCleanupQueue = null;

export const schedulePrescriptionImageCleanup = async (
    _prescriptionId: string,
    storageKeys: string[]
) => {
    if (!storageKeys || storageKeys.length === 0 || process.env.NODE_ENV === 'test') return;

    // Schedule lightweight delayed cleanup without touching Redis
    // (Note: Max safe setTimeout in Node.js is ~24.8 days, so 48h works cleanly)
    const timer = setTimeout(async () => {
        for (const key of storageKeys) {
            try {
                await deleteCloudinaryImage(key);
            } catch (err) {
                console.warn('Prescription image cleanup warning:', (err as any)?.message || err);
            }
        }
    }, PRESCRIPTION_CLEANUP_DELAY_MS);

    // Do not keep Node.js process alive just for this timer
    if (typeof timer.unref === 'function') {
        timer.unref();
    }
};