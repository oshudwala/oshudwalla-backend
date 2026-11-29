import { OrderStatus, RoleName } from '@prisma/client';
import { ApiError } from '../../utils/apiError';
import * as repo from './order.repository';
import { enqueueNotification, notifyPharmacyAndAdmins } from '../notification/notification.queue';

type Actor = { id: string; role: RoleName };

const ALLOWED_PHARMACY_TRANSITIONS: Record<string, OrderStatus[]> = {
    PENDING_PHARMACY_REVIEW: ['ACCEPTED', 'REJECTED', 'PREPARING'],
    ACCEPTED: ['PREPARING', 'READY_FOR_PICKUP'],
    PREPARING: ['READY_FOR_PICKUP'],
    READY_FOR_PICKUP: ['PREPARING', 'RIDER_ASSIGNED'],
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

    // Non-blocking notifications (DB + WebSocket + Android FCM)
    const orderId = createdOrder?.id;
    const orderNumber = createdOrder?.orderNumber || orderId || 'NEW';
    const totalRupees = createdOrder?.totalPaise
        ? `₹${(createdOrder.totalPaise / 100).toFixed(2)}`
        : '';

    void Promise.allSettled([
        // 1. Notify Patient
        enqueueNotification({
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
        }),
        // 2. Notify Fulfilling Pharmacy Staff + Super Admin
        notifyPharmacyAndAdmins(createdOrder?.pharmacyId, {
            category: 'ORDER',
            eventType: 'NEW_ORDER_RECEIVED',
            title: `New Order Received #${orderNumber}`,
            body: `A new medicine order ${totalRupees ? `worth ${totalRupees} ` : ''}is awaiting review.`,
            data: {
                orderId,
                orderNumber,
                link: '/pharmacy/orders',
            },
            priority: 'HIGH',
        }),
    ]).catch((err) => console.warn('placeOrder notification warning:', err));

    return createdOrder;
};

export const createWalkInOrder = async (body: any, actor: Actor) => {
    const created: any = await repo.createWalkInOrderTx(body, actor);

    // Non-blocking: Notify Patient (Approved & Preparing)
    if (created?.patientId) {
        void enqueueNotification({
            userId: created.patientId,
            category: 'ORDER',
            eventType: 'ORDER_PREPARING',
            title: `Order Approved & Preparing #${created.orderNumber}`,
            body: 'Your prescription has been approved and the pharmacy is now preparing your medicines.',
            data: {
                orderId: created.id,
                orderNumber: created.orderNumber,
                status: created.status,
                link: `/orders?order=${created.id}`,
            },
            priority: 'HIGH',
        }).catch((err) => console.warn('createWalkInOrder notification warning:', err));
    }

    return created;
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

    const orderNumber = updatedOrder?.orderNumber || (order as any).orderNumber || order.id;
    const copy = getStatusNotificationCopy(orderNumber, toStatus, cleanReason);

    // 1. Notify Patient about status update (Non-blocking)
    if (order.patientId) {
        void enqueueNotification({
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
        }).catch((err) => console.warn('updateOrderStatus patient notification warning:', err));
    }

    // 2. When Pharmacy clicks "Packed" (READY_FOR_PICKUP) -> Notify Super Admin to assign a Rider
    if (toStatus === 'READY_FOR_PICKUP') {
        void notifyPharmacyAndAdmins(null, {
            category: 'DELIVERY',
            eventType: 'ORDER_READY_FOR_PICKUP',
            title: `Order Packed & Ready #${orderNumber}`,
            body: `Order #${orderNumber} is packed by the pharmacy and ready for rider assignment.`,
            data: {
                orderId: order.id,
                orderNumber,
                status: 'READY_FOR_PICKUP',
                link: '/admin/orders',
            },
            priority: 'HIGH',
        }).catch((err) => console.warn('updateOrderStatus admin notification warning:', err));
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

    const orderNumber = cancelledOrder?.orderNumber || (order as any).orderNumber || order.id;

    // Non-blocking: Notify Patient, Pharmacy Staff & Super Admin
    void Promise.allSettled([
        order.patientId
            ? enqueueNotification({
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
              })
            : Promise.resolve(),
        notifyPharmacyAndAdmins(order.pharmacyId, {
            category: 'ORDER',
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
        }),
    ]).catch((err) => console.warn('cancelOrder notification warning:', err));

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
    const subtotal = Number(order.subtotalPaise || 0) / 100;
    const packagingFee = 6;
    const platformFee =
        subtotal <= 0 ? 0 :
        subtotal < 999 ? 9 :
        subtotal < 1999 ? 12 :
        subtotal < 2999 ? 15 :
        subtotal < 3999 ? 20 :
        subtotal < 5000 ? 25 : 30;

    return {
        ...order,
        packageFee: packagingFee,
        packagingFee,
        platformFee,
    };
};

xport const verifyOrderPrescription = async (orderId: string, actor: Actor) => {
    const order = await repo.findOrderById(orderId);
    if (!order) throw new ApiError(404, 'Order not found');
    if (actor.role !== 'SUPER_ADMIN') {
        const link = await repo.findActiveOwnerLink(actor.id, order.pharmacyId);
        if (!link) {
            const primary = await repo.findPrimaryPharmacy();
            if (primary && primary.id !== order.pharmacyId) {
                throw new ApiError(403, 'You can only verify orders for your own pharmacy');
            }
        }
    }
    return await repo.verifyOrderPrescriptionTx(order.id, actor);
};