import { prisma } from '../../config/prisma';
import { deleteCloudinaryImage } from '../../utils/cloudinary.util';

export const PRESCRIPTION_CLEANUP_DELAY_MS = 48 * 60 * 60 * 1000; // 48 hours (Cloudinary temp asset window)
export const REJECTED_RETENTION_MS = 24 * 60 * 60 * 1000; // 24 hours
export const APPROVED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

// Zero-Redis cleanup scheduler (BullMQ removed to protect Upstash Redis quota)
export const prescriptionCleanupQueue = null;

let lastPurgeAt = 0;
let activePurgePromise: Promise<void> | null = null;
const PURGE_THROTTLE_MS = 60 * 1000; // At most once per minute from request paths

/**
 * Deletes rejected prescriptions older than 24 hours and approved (VERIFIED)
 * prescriptions older than 7 days, along with their Cloudinary files.
 * Linked Order rows are detached (prescriptionId = null) so invoices & ledgers stay intact.
 */
export const purgeExpiredPrescriptions = async (force = false): Promise<void> => {
    if (process.env.NODE_ENV === 'test') return;

    const now = Date.now();
    if (!force && now - lastPurgeAt < PURGE_THROTTLE_MS) {
        return;
    }
    if (activePurgePromise) {
        return activePurgePromise;
    }

    activePurgePromise = (async () => {
        try {
            const rejectedCutoff = new Date(Date.now() - REJECTED_RETENTION_MS);
            const approvedCutoff = new Date(Date.now() - APPROVED_RETENTION_MS);

            const expiredRows = await prisma.prescription.findMany({
                where: {
                    OR: [
                        {
                            status: 'REJECTED',
                            OR: [
                                { expiresAt: { lte: new Date() } },
                                { expiresAt: null, updatedAt: { lt: rejectedCutoff } },
                            ],
                        },
                        {
                            status: 'VERIFIED',
                            OR: [
                                { verifiedAt: { lt: approvedCutoff } },
                                { verifiedAt: null, updatedAt: { lt: approvedCutoff } },
                            ],
                        },
                    ],
                },
                select: {
                    id: true,
                    files: { select: { storageKey: true } },
                },
            });

            if (expiredRows.length === 0) {
                lastPurgeAt = Date.now();
                return;
            }

            const expiredIds = expiredRows.map((r) => r.id);
            const storageKeys = expiredRows.flatMap((r) => r.files.map((f) => f.storageKey)).filter(Boolean);

            if (storageKeys.length > 0) {
                await Promise.allSettled(
                    storageKeys.map((key) =>
                        deleteCloudinaryImage(key).catch(() => null)
                    )
                );
            }

            console.log(`[PrescriptionRetention] Auto-deleted ${expiredIds.length} expired prescription(s) and ${storageKeys.length} file(s)`);
            await prisma.$transaction(async (tx) => {
                await tx.order.updateMany({
                    where: { prescriptionId: { in: expiredIds } },
                    data: { prescriptionId: null },
                });

                await tx.prescription.deleteMany({
                    where: { id: { in: expiredIds } },
                });
            });

            lastPurgeAt = Date.now();
        } catch (err: any) {
            console.warn('purgeExpiredPrescriptions warning:', err?.message || err);
        } finally {
            activePurgePromise = null;
        }
    })();

    return activePurgePromise;
};

let cleanupIntervalStarted = false;
export const startPrescriptionRetentionScheduler = () => {
    if (cleanupIntervalStarted || process.env.NODE_ENV === 'test') return;
    cleanupIntervalStarted = true;

    void purgeExpiredPrescriptions(true);

    const timer = setInterval(() => {
        void purgeExpiredPrescriptions(true);
    }, 15 * 60 * 1000); // 15-minute retention sweep

    if (typeof timer.unref === 'function') {
        timer.unref();
    }
};

export const schedulePrescriptionImageCleanup = async (
    _prescriptionId: string,
    storageKeys: string[]
) => {
    if (!storageKeys || storageKeys.length === 0 || process.env.NODE_ENV === 'test') return;

    const timer = setTimeout(async () => {
        for (const key of storageKeys) {
            try {
                await deleteCloudinaryImage(key);
            } catch (err) {
                console.warn('Prescription image cleanup warning:', (err as any)?.message || err);
            }
        }
    }, PRESCRIPTION_CLEANUP_DELAY_MS);

    if (typeof timer.unref === 'function') {
        timer.unref();
    }
};
