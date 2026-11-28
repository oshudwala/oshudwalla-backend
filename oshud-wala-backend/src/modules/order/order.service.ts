import { OrderStatus, PrismaClient, RoleName } from '@prisma/client';
import { ApiError } from '../../utils/apiError';
import * as repo from './order.repository';
import { enqueueNotification } from '../notification/notification.queue';

const prisma = new PrismaClient();

type Actor = { id: string; role: RoleName };

const ALLOWED_PHARMACY_TRANSITIONS: Record<string, OrderStatus[]> = {
    PENDING_PHARMACY_REVIEW: ['ACCEPTED', 'REJECTED', 'PREPARING'],
    ACCEPTED: ['PREPARING', 'READY_FOR_PICKUP'],
    PREPARING: ['READY_FOR_PICKUP'],
    READY_FOR_PICKUP: ['PREPARING', 'RIDER_ASSIGNED'],
};

// Helper: Notify all active staff of a pharmacy
const notifyPharmacyStaff = async (
    pharmacyId: string | null | undefined,
    payload: { title: string; body: string; eventType: string; data?: any; priority?: string }
) => {
    if (!pharmacyId) return;
    try {
        const staffList = await prisma.pharmacyStaff.findMany({
            where: { pharmacyId, isActive: true },
            select: { userId: true },
        });

        await Promise.allSettled(
            staffList.map((staff) =>
                enqueueNotification({
                    userId: staff.userId,
                    category: 'ORDER',
                    eventType: payload.eventType,
                    title: payload.title,
                    body: payload.body,
                    data: payload.data || {},
                    priority: payload.priority || 'HIGH',
                })
            )
        );
    } catch (err) {
        console.warn('notifyPharmacyStaff warning:', err);
    }
};

// Helper: Build status-specific message for patient
const getStatusNotificationCopy = (orderNumber: string, status: OrderStatus, reason?: string | null) => {
    switch (status) {
        case 'ACCEPTED':
            return {
                title: `Order Accepted #${orderNumber}`,
                body: 'Your pharmacy has accepted your order and will start preparing your medicines shortly.',
            };
        case 'PREPARING':
            return {
                title: `Preparing Your Medicines #${orderNumber}`,
                body: 'The pharmacist is verifying and packing your medicines.',
            };
        case 'READY_FOR_PICKUP':
            return {
                title: `Order Packed & Ready #${orderNumber}`,
                body: 'Your order is packed and ready for rider pickup.',
            };
        case 'RIDER_ASSIGNED':
            return {
                title: `Delivery Rider Assigned #${orderNumber}`,
                body: 'A delivery partner has been assigned to pick up and deliver your order.',
            };
        case 'REJECTED':
            return {
                title: `Order Rejected #${orderNumber}`,
                body: reason
                    ? `Your order could not be fulfilled: ${reason}`
                    : 'Your order could not be fulfilled by the pharmacy.',
            };
        case 'CANCELLED':
            return {
                title: `Order Cancelled #${orderNumber}`,
                body: reason
                    ? `Your order has been cancelled. Reason: ${reason}`
                    : 'Your order has been cancelled.',
            };
        default:
            return {
                title: `Order Update #${orderNumber}`,
                body: `Your order status has been updated to ${String(status).replace(/_/g, ' ')}.`,
            };
    }
};

export const placeOrder = async (body: any, actor: Actor) => {
    const createdOrder: any = await repo.placeOrderFromCartTx(
        actor.id,
        body.addressId,
        body.pharmacyId ?? null,
        body.prescriptionId ?? null,
        body.couponCode ? String(body.couponCode).trim().toUpperCase() : null,
        body.idempotencyKey ? String(body.idempotencyKey).trim() : null,
        actor,
        body.items ?? null,
        body.coinsUsed !== undefined && body.coinsUsed !== null ? Number(body.coinsUsed) : null,
        Boolean(body.useCoins)
    );

    // Fire-and-forget notifications (DB + WebSocket + Android FCM)
    try {
        const orderId = createdOrder?.id;
        const orderNumber = createdOrder?.orderNumber || orderId || 'NEW';
        const totalRupees = createdOrder?.totalPaise
            ? `₹${(createdOrder.totalPaise / 100).toFixed(2)}`
            : '';

        // 1. Notify Patient
        await enqueueNotification({
            userId: actor.id,
            category: 'ORDER',
            eventType: 'ORDER_PLACED',
            title: `Order Placed #${orderNumber}`,
            body: `Your medicine order ${totalRupees ? `(${totalRupees}) ` : ''}has been placed and sent to the pharmacy for review.`,
            data: {
                orderId,
                orderNumber,
                link: `/orders?order=${orderId}`,
            },
            priority: 'NORMAL',
        });

        // 2. Notify Fulfilling Pharmacy Staff
        await notifyPharmacyStaff(createdOrder?.pharmacyId, {
            eventType: 'NEW_ORDER_RECEIVED',
            title: `New Order Received #${orderNumber}`,
            body: `A new medicine order ${totalRupees ? `worth ${totalRupees} ` : ''}is awaiting your review.`,
            data: {
                orderId,
                orderNumber,
                link: '/pharmacy/orders',
            },
            priority: 'HIGH',
        });
    } catch (err) {
        console.warn('placeOrder notification warning:', err);
    }

    return createdOrder;
};

export const createWalkInOrder = async (body: any, actor: Actor) => {
    return await repo.createWalkInOrderTx(body, actor);
};

export const getMyOrders = async (patientId: string) => {
    return await repo.listPatientOrders(patientId);
};

export const getPharmacyOrders = async (pharmacyId: string, actor: Actor) => {
    const primary = await repo.findPrimaryPharmacy();
    if (primary && primary.id !== pharmacyId && actor.role !== 'SUPER_ADMIN') {
        return [];
    }
    if (actor.role !== 'SUPER_ADMIN') {
        const link = await repo.findActiveOwnerLink(actor.id, pharmacyId);
        if (!link) throw new ApiError(403, 'You can only view orders for your own pharmacy');
    }
    return await repo.listPharmacyOrders(pharmacyId);
};

export const getPharmacyOrdersForCurrentUser = async (actor: Actor) => {
    if (actor.role === 'SUPER_ADMIN') {
        return await repo.listAllOrders();
    }
    const primary = await repo.findPrimaryPharmacy();
    if (!primary) return [];
    const link = await repo.findActiveOwnerLink(actor.id, primary.id);
    if (!link) {
        return [];
    }
    return await repo.listPharmacyOrders(primary.id);
};

export const updateOrderStatus = async (
    orderId: string,
    toStatus: OrderStatus,
    reason: string | null | undefined,
    actor: Actor
) => {
    const order = await repo.findOrderById(orderId);
    if (!order) throw new ApiError(404, 'Order not found');

    if (actor.role !== 'SUPER_ADMIN') {
        const link = await repo.findActiveOwnerLink(actor.id, order.pharmacyId);
        if (!link) throw new ApiError(403, 'You can only manage orders for your own pharmacy');
    }

    const allowed = ALLOWED_PHARMACY_TRANSITIONS[order.status] ?? [];
    if (!allowed.includes(toStatus)) {
        throw new ApiError(400, `Invalid order transition from ${order.status} to ${toStatus}`);
    }

    const cleanReason = reason ? String(reason).trim() : null;
    const updatedOrder: any = await repo.transitionOrderStatusTx(order, toStatus, cleanReason, actor);

    // Notify Patient about status update
    try {
        const orderNumber = updatedOrder?.orderNumber || (order as any).orderNumber || order.id;
        const copy = getStatusNotificationCopy(orderNumber, toStatus, cleanReason);

        if (order.patientId) {
            await enqueueNotification({
                userId: order.patientId,
                category: toStatus === 'READY_FOR_PICKUP' || toStatus === 'RIDER_ASSIGNED' ? 'DELIVERY' : 'ORDER',
                eventType: `ORDER_${toStatus}`,
                title: copy.title,
                body: copy.body,
                data: {
                    orderId: order.id,
                    orderNumber,
                    status: toStatus,
                    link: `/orders?order=${order.id}`,
                },
                priority: toStatus === 'REJECTED' || toStatus === 'RIDER_ASSIGNED' ? 'HIGH' : 'NORMAL',
            });
        }
    } catch (err) {
        console.warn('updateOrderStatus notification warning:', err);
    }

    return updatedOrder;
};

export const cancelOrder = async (orderId: string, cancelReason: string | null | undefined, actor: Actor) => {
    const order = await repo.findOrderById(orderId);
    if (!order) throw new ApiError(404, 'Order not found');

    if (actor.role === 'PATIENT' && order.patientId !== actor.id) {
        throw new ApiError(403, 'You can only cancel your own order');
    }

    if (order.status !== 'PENDING_PHARMACY_REVIEW' && order.status !== 'ACCEPTED') {
        throw new ApiError(400, `Cannot cancel order in ${order.status} status`);
    }

    const cleanReason = cancelReason ? String(cancelReason).trim() : null;
    const cancelledOrder: any = await repo.transitionOrderStatusTx(
        order,
        'CANCELLED',
        cleanReason,
        actor
    );

    // Notify Patient & Pharmacy Staff
    try {
        const orderNumber = cancelledOrder?.orderNumber || (order as any).orderNumber || order.id;

        if (order.patientId) {
            await enqueueNotification({
                userId: order.patientId,
                category: 'ORDER',
                eventType: 'ORDER_CANCELLED',
                title: `Order Cancelled #${orderNumber}`,
                body: cleanReason
                    ? `Your order has been cancelled. Reason: ${cleanReason}`
                    : 'Your order has been cancelled successfully.',
                data: {
                    orderId: order.id,
                    orderNumber,
                    status: 'CANCELLED',
                    link: `/orders?order=${order.id}`,
                },
                priority: 'NORMAL',
            });
        }

        await notifyPharmacyStaff(order.pharmacyId, {
            eventType: 'ORDER_CANCELLED',
            title: `Order Cancelled #${orderNumber}`,
            body: cleanReason
                ? `Order #${orderNumber} was cancelled. Reason: ${cleanReason}`
                : `Order #${orderNumber} has been cancelled.`,
            data: {
                orderId: order.id,
                orderNumber,
                link: '/pharmacy/orders',
            },
            priority: 'NORMAL',
        });
    } catch (err) {
        console.warn('cancelOrder notification warning:', err);
    }

    return cancelledOrder;
};

export const getOrderInvoiceData = async (orderId: string, actor: Actor) => {
    const order = await repo.findOrderWithDetails(orderId);
    if (!order) throw new ApiError(404, 'Order not found');

    if (actor.role === 'PATIENT' && order.patientId !== actor.id) {
        throw new ApiError(403, 'You can only view invoices for your own orders');
    }
    if (actor.role === 'PHARMACY') {
        const link = await repo.findActiveOwnerLink(actor.id, order.pharmacyId);
        if (!link) {
            const primary = await repo.findPrimaryPharmacy();
            if (primary && primary.id !== order.pharmacyId) {
                throw new ApiError(403, 'You can only view invoices for your own pharmacy orders');
            }
        }
    }
    return order;
};