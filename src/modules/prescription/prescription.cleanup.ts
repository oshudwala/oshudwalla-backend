import { prisma } from '../../config/prisma';
import { deleteCloudinaryImage } from '../../utils/cloudinary.util';

export const ACCEPTED_RETENTION_MS = 3 * 24 * 60 * 60 * 1000; // 3 days for pharmacy-accepted items
export const APPROVED_RETENTION_MS = ACCEPTED_RETENTION_MS;
export const PRESCRIPTION_CLEANUP_DELAY_MS = ACCEPTED_RETENTION_MS;
export const CANCELLED_RETENTION_MS = 24 * 60 * 60 * 1000; // 24 hours (1 day) for cancelled/rejected items
export const REJECTED_RETENTION_MS = CANCELLED_RETENTION_MS;

// Zero-Redis cleanup scheduler (BullMQ removed to protect Upstash Redis quota)
export const prescriptionCleanupQueue = null;

let lastPurgeAt = 0;
let activePurgePromise: Promise<void> | null = null;
const PURGE_THROTTLE_MS = 15 * 60 * 1000; // At most once every 15 minutes from request paths // At most once per minute from request paths

/**
 * Storage retention policy:
 * - Pharmacy-accepted (VERIFIED or accepted order) prescriptions: cleared after 3 days (72h)
 * - Cancelled / Rejected prescriptions (or cancelled/rejected orders): deleted after 24 hours (1 day)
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
            const nowDate = new Date(now);
            const cancelledCutoff = new Date(now - CANCELLED_RETENTION_MS);
            const acceptedCutoff = new Date(now - ACCEPTED_RETENTION_MS);

            const expiredRows = await prisma.prescription.findMany({
                where: {
                    OR: [
                        // 1. Rejected or Cancelled prescriptions -> delete after 24 hours
                        {
                            status: { in: ['REJECTED', 'CANCELLED'] },
                            OR: [
                                { expiresAt: { lte: nowDate } },
                                { expiresAt: null, updatedAt: { lt: cancelledCutoff } },
                            ],
                        },
                        // 2. Pharmacy-accepted (VERIFIED) prescriptions -> clear after 3 days
                        {
                            status: 'VERIFIED',
                            OR: [
                                { expiresAt: { lte: nowDate } },
                                { expiresAt: null, verifiedAt: { lt: acceptedCutoff } },
                                { expiresAt: null, verifiedAt: null, updatedAt: { lt: acceptedCutoff } },
                            ],
                        },
                        // 3. Prescriptions linked only to Cancelled/Rejected orders -> delete after 24 hours
                        {
                            orders: {
                                some: {
                                    status: { in: ['CANCELLED', 'REJECTED'] },
                                    OR: [
                                        { cancelledAt: { lt: cancelledCutoff } },
                                        { cancelledAt: null, updatedAt: { lt: cancelledCutoff } },
                                    ],
                                },
                                none: {
                                    status: { notIn: ['CANCELLED', 'REJECTED'] },
                                },
                            },
                        },
                        // 4. Prescriptions linked to Pharmacy-accepted/fulfilled orders -> clear after 3 days
                        {
                            orders: {
                                some: {
                                    status: {
                                        in: [
                                            'ACCEPTED',
                                            'PREPARING',
                                            'READY_FOR_PICKUP',
                                            'RIDER_ASSIGNED',
                                            'PICKED_UP',
                                            'SHIPPED',
                                            'DELIVERED',
                                        ],
                                    },
                                    OR: [
                                        { acceptedAt: { lt: acceptedCutoff } },
                                        { acceptedAt: null, updatedAt: { lt: acceptedCutoff } },
                                    ],
                                },
                                none: {
                                    placedAt: { gte: acceptedCutoff },
                                },
                            },
                        },
                    ],
                },
                take: 50,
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

            console.log(
                `[PrescriptionRetention] Auto-cleared ${expiredIds.length} expired prescription(s) and ${storageKeys.length} Cloudinary file(s)`
            );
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

    const initialTimer = setTimeout(() => {
        void purgeExpiredPrescriptions(true);
    }, 30 * 1000); // Let server finish boot/health-check first
    if (typeof initialTimer.unref === 'function') {
        initialTimer.unref();
    }

    const timer = setInterval(() => {
        void purgeExpiredPrescriptions(true);
    }, 60 * 60 * 1000); // 1-hour lightweight retention sweep

    if (typeof timer.unref === 'function') {
        timer.unref();
    }
};

// Retained as a no-op export so callers stay compatible; DB-backed scheduler above handles exact 3d/24h cleanup reliably
export const schedulePrescriptionImageCleanup = async (
    _prescriptionId: string,
    _storageKeys: string[]
) => {
    return;
};
