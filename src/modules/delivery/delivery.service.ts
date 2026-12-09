import { RoleName } from '@prisma/client';
import { prisma } from '../../config/prisma';
import { ApiError } from '../../utils/apiError';
import * as repo from './delivery.repository';
import { decryptOtp } from './delivery.crypto';
import { enqueueNotification } from '../notification/notification.queue';

type Actor = { id: string; role: RoleName };

// Helper: Safely resolve patientId & orderNumber from delivery/order result
const resolveOrderMeta = async (result: any) => {
    const directOrder = result?.order || result;
    const orderId = directOrder?.orderId || directOrder?.id || result?.orderId;
    let patientId = directOrder?.patientId || result?.patientId;
    let orderNumber = directOrder?.orderNumber || result?.orderNumber;

    if (orderId && (!patientId || !orderNumber)) {
        const order = await prisma.order.findUnique({
            where: { id: orderId },
            select: { id: true, orderNumber: true, patientId: true },
        });
        if (order) {
            patientId = patientId || order.patientId;
            orderNumber = orderNumber || order.orderNumber;
        }
    }

    return { orderId, patientId, orderNumber: orderNumber || orderId || '' };
};

export const assignDeliveries = async (riderId: string, orderIds: string[], actor: Actor) => {
    const uniqueOrderIds = Array.from(new Set(orderIds));
    const result: any = await repo.assignOrdersToRiderTx(riderId, uniqueOrderIds, actor);

    // Instant non-blocking parallel push -> Rider + User (Patient)
    void (async () => {
        try {
            const targetRiderUserId: string = result.riderUserId;
            const riderName: string = result.riderName || 'Delivery Partner';
            const orders: Array<{ id: string; orderNumber: string; patientId: string | null }> =
                result.assignedOrders || [];

            const orderNumbers = orders.map((o) => `#${o.orderNumber || o.id}`).join(', ');
            console.log(`🛵 [AssignDelivery] riderUserId=${targetRiderUserId} | orders=${orderNumbers}`);

            await Promise.allSettled([
                // 1. Notify Rider
                targetRiderUserId
                    ? enqueueNotification({
                          userId: targetRiderUserId,
                          category: 'DELIVERY',
                          eventType: 'DELIVERY_ASSIGNED',
                          title:
                              orders.length > 1
                                  ? `${orders.length} New Deliveries Assigned`
                                  : `New Delivery Assigned ${orderNumbers}`,
                          body: `You have been assigned ${orders.length} order(s) (${orderNumbers}) for pickup and delivery.`,
                          data: { orderIds: orders.map((o) => o.id), link: '/rider/deliveries' },
                          priority: 'HIGH',
                      })
                    : Promise.resolve(),

                // 2. Notify each Patient
                ...orders
                    .filter((o) => o.patientId)
                    .map((o) =>
                        enqueueNotification({
                            userId: o.patientId as string,
                            category: 'DELIVERY',
                            eventType: 'ORDER_RIDER_ASSIGNED',
                            title: `Rider Assigned #${o.orderNumber || o.id}`,
                            body: `${riderName} has been assigned to deliver your order #${o.orderNumber || o.id}.`,
                            data: {
                                orderId: o.id,
                                orderNumber: o.orderNumber,
                                riderName,
                                status: 'RIDER_ASSIGNED',
                                link: `/orders?order=${o.id}`,
                            },
                            priority: 'HIGH',
                        })
                    ),
            ]);
        } catch (err) {
            console.error('❌ assignDeliveries notification error:', err);
        }
    })();

    return result;
};

export const getOrderPickupQr = async (orderId: string, actor: Actor) => {
    return await repo.getOrderPickupQr(orderId, actor);
};

export const getMyDeliveries = async (riderId: string, actor: Actor) => {
    return await repo.listRiderDeliveries(riderId, actor);
};

export const scanPickupQr = async (qrToken: string, actor: Actor) => {
    const result: any = await repo.scanPickupQrTx(qrToken, actor.id, actor);

    // Non-blocking: Notify every patient in the scanned batch that order is Out for Delivery
    void (async () => {
        try {
            if (result?.alreadyVerified) return; // re-scan e notification jabe na
            const scannedOrderIds: string[] = Array.isArray(result?.orders)
                ? result.orders.map((o: any) => o.id).filter(Boolean)
                : [];

            console.log(`📦 [ScanPickup] notifying ${scannedOrderIds.length} order(s)`);
            if (scannedOrderIds.length > 0) {
                const dbOrders = await prisma.order.findMany({
                    where: { id: { in: scannedOrderIds } },
                    select: { id: true, orderNumber: true, patientId: true },
                });

                await Promise.allSettled(
                    dbOrders
                        .filter((o) => o.patientId)
                        .map((o) =>
                            enqueueNotification({
                                userId: o.patientId as string,
                                category: 'DELIVERY',
                                eventType: 'ORDER_OUT_FOR_DELIVERY',
                                title: `Out for Delivery #${o.orderNumber}`,
                                body: 'Your delivery rider has picked up your medicines from the pharmacy and is on the way!',
                                data: {
                                    orderId: o.id,
                                    orderNumber: o.orderNumber,
                                    status: 'OUT_FOR_DELIVERY',
                                    link: `/orders?order=${o.id}`,
                                },
                                priority: 'HIGH',
                            })
                        )
                );
            }
        } catch (err) {
            console.warn('scanPickupQr notification warning:', err);
        }
    })();

    return result;
};

export const markArrived = async (deliveryId: string, actor: Actor) => {
    const result: any = await repo.markArrivedAndGenerateOtpTx(deliveryId, actor.id, actor);

    // Non-blocking: Notify Patient that Rider has arrived
    void (async () => {
        try {
            const { orderId, patientId, orderNumber } = await resolveOrderMeta(result);
            if (patientId) {
                await enqueueNotification({
                    userId: patientId,
                    category: 'DELIVERY',
                    eventType: 'RIDER_ARRIVED',
                    title: `Rider Arrived at Your Location #${orderNumber}`,
                    body: 'Your delivery partner has arrived. Please open your order to share the delivery OTP.',
                    data: {
                        orderId,
                        orderNumber,
                        deliveryId,
                        status: 'ARRIVED',
                        link: `/orders?order=${orderId}`,
                    },
                    priority: 'HIGH',
                });
            }
        } catch (err) {
            console.warn('markArrived notification warning:', err);
        }
    })();

    return result;
};

export const getCustomerDeliveryOtp = async (orderId: string, customerId: string) => {
    const record = await repo.findActiveCustomerDeliveryOtp(orderId, customerId);
    if (!record) throw new ApiError(404, 'No active delivery OTP found for this order');
    if (record.expiresAt < new Date()) throw new ApiError(400, 'Delivery OTP has expired');
    return {
        orderId,
        otp: decryptOtp(record.otpCiphertext),
        expiresAt: record.expiresAt,
    };
};

export const completeDelivery = async (
    deliveryId: string,
    otp: string,
    actor: Actor,
    paymentMethod?: string
) => {
    const result: any = await repo.completeDeliveryWithOtpTx(deliveryId, actor.id, otp, actor, paymentMethod);

    // Non-blocking: Notify Patient that order is Delivered
    void (async () => {
        try {
            const { orderId, patientId, orderNumber } = await resolveOrderMeta(result);
            if (patientId) {
                await enqueueNotification({
                    userId: patientId,
                    category: 'DELIVERY',
                    eventType: 'ORDER_DELIVERED',
                    title: `Order Delivered #${orderNumber}`,
                    body: 'Your medicines have been delivered successfully. Thank you for choosing Oshud Wala!',
                    data: {
                        orderId,
                        orderNumber,
                        deliveryId,
                        status: 'DELIVERED',
                        link: `/orders?order=${orderId}`,
                    },
                    priority: 'NORMAL',
                });
            }
        } catch (err) {
            console.warn('completeDelivery notification warning:', err);
        }
    })();

    return result;
};