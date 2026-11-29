import { OrderStatus, RoleName } from '@prisma/client';
import { ApiError } from '../../utils/apiError';
import * as orderRepo from './order.repository';
import {
    enqueueNotification,
    notifyPharmacyAndAdmins,
} from '../notification/notification.queue';
import { prisma } from '../../config/prisma';

type Actor = { id: string; role: RoleName };

const ALLOWED_TRANSITIONS: Record<string, OrderStatus[]> = {
    PENDING_PHARMACY_REVIEW: ['ACCEPTED', 'PREPARING', 'REJECTED', 'CANCELLED'],
    AWAITING_CUSTOMER_CONFIRMATION: ['ACCEPTED', 'PREPARING', 'REJECTED', 'CANCELLED'],
    ACCEPTED: ['PREPARING', 'READY_FOR_PICKUP', 'REJECTED', 'CANCELLED'],
    PREPARING: ['READY_FOR_PICKUP', 'CANCELLED'],
    READY_FOR_PICKUP: ['RIDER_ASSIGNED', 'CANCELLED'],
    RIDER_ASSIGNED: ['PICKED_UP', 'SHIPPED', 'CANCELLED'],
    PICKED_UP: ['SHIPPED', 'DELIVERED'],
    SHIPPED: ['DELIVERED', 'DELIVERY_FAILED'],
};

export const placeOrder = async (patientId: string, body: any, actor: Actor) => {
    const order = await orderRepo.placeOrderFromCartTx(
        patientId,
        body.addressId,
        body.pharmacyId ?? null,
        body.prescriptionId ?? null,
        body.couponCode ?? null,
        body.idempotencyKey ?? null,
        actor,
        body.items ?? null,
        body.coinsUsed ?? null,
        Boolean(body.useCoins)
    );

    // Non-blocking notifications: Patient + Pharmacy Staff + Super Admin
    void enqueueNotification({
        userId: order.patientId,
        category: 'ORDER',
        eventType: 'ORDER_PLACED',
        title: `Order #${order.orderNumber} Placed`,
        body: 'Your medicine order has been sent to the pharmacy for review.',
        data: { orderId: order.id, orderNumber: order.orderNumber, link: '/orders' },
        priority: 'HIGH',
    });

    void notifyPharmacyAndAdmins(order.pharmacyId, {
        category: 'ORDER',
        eventType: 'ORDER_PLACED',
        title: `New Order #${order.orderNumber}`,
        body: `A new medicine order (₹${(Number(order.totalPaise || 0) / 100).toFixed(2)}) is awaiting review.`,
        data: { orderId: order.id, orderNumber: order.orderNumber, link: '/pharmacy/orders' },
        priority: 'HIGH',
    });

    return order;
};

export const createWalkInOrder = async (body: any, actor: Actor) => {
    const order = await orderRepo.createWalkInOrderTx(body, actor);

    // Notify Patient
    void enqueueNotification({
        userId: order.patientId,
        category: 'ORDER',
        eventType: 'ORDER_PREPARING',
        title: `Order #${order.orderNumber} Approved & Preparing`,
        body: 'Your prescription has been verified and the pharmacy is preparing your medicines.',
        data: { orderId: order.id, orderNumber: order.orderNumber, link: '/orders' },
        priority: 'HIGH',
    });

    // Notify Pharmacy Staff & Super Admin
    void notifyPharmacyAndAdmins(order.pharmacyId, {
        category: 'ORDER',
        eventType: 'ORDER_PREPARING',
        title: `Order #${order.orderNumber} - Preparing`,
        body: 'Prescription approved. Please pack medicines and mark Packed when ready for rider pickup.',
        data: { orderId: order.id, orderNumber: order.orderNumber, link: '/pharmacy/orders' },
        priority: 'HIGH',
    });

    return order;
};

export const getMyOrders = async (patientId: string) => {
    return orderRepo.listPatientOrders(patientId);
};

export const getPharmacyOrders = async (actor: Actor, requestedPharmacyId?: string) => {
    if (actor.role === 'SUPER_ADMIN') {
        if (requestedPharmacyId) {
            return orderRepo.listPharmacyOrders(requestedPharmacyId);
        }
        return orderRepo.listAllOrders();
    }

    if (requestedPharmacyId) {
        const link = await orderRepo.findActiveOwnerLink(actor.id, requestedPharmacyId);
        if (!link) throw new ApiError(403, 'You do not have access to this pharmacy');
        return orderRepo.listPharmacyOrders(requestedPharmacyId);
    }

    const staff = await orderRepo.findStaffPharmacy(actor.id);
    if (staff) {
        return orderRepo.listPharmacyOrders(staff.pharmacyId);
    }

    const primary = await orderRepo.findPrimaryPharmacy();
    if (!primary) return [];
    return orderRepo.listPharmacyOrders(primary.id);
};

export const getOrderDetails = async (orderId: string, actor: Actor) => {
    const order = await orderRepo.findOrderWithDetails(orderId);
    if (!order) throw new ApiError(404, 'Order not found');

    if (actor.role === 'PATIENT' && order.patientId !== actor.id) {
        throw new ApiError(403, 'You are not authorized to view this order');
    }

    return orderRepo.formatSingleOrder(order);
};

export const updateOrderStatus = async (
    orderId: string,
    toStatus: OrderStatus,
    reason: string | null,
    actor: Actor
) => {
    const order = await orderRepo.findOrderById(orderId);
    if (!order) throw new ApiError(404, 'Order not found');

    // Pharmacy staff access check
    if (actor.role === 'PHARMACY' || actor.role === 'RECEPTIONIST') {
        const link = await orderRepo.findActiveOwnerLink(actor.id, order.pharmacyId);
        if (!link) {
            // Allow if primary pharmacy fallback
            const primary = await orderRepo.findPrimaryPharmacy();
            if (!primary || primary.id !== order.pharmacyId) {
                throw new ApiError(403, 'You are not authorized to update orders for this pharmacy');
            }
        }
    }

    // Idempotent check: if already at target status, return cleanly
    if (order.status === toStatus) {
        const details = await orderRepo.findOrderWithDetails(order.id);
        return orderRepo.formatSingleOrder(details || order);
    }

    const allowed = ALLOWED_TRANSITIONS[order.status] || [];
    if (!allowed.includes(toStatus)) {
        throw new ApiError(
            400,
            `Invalid status transition from ${order.status} to ${toStatus}`
        );
    }

    const updated = await orderRepo.transitionOrderStatusTx(order, toStatus, reason, actor);

    // Step-by-step notifications
    if (toStatus === 'ACCEPTED' || toStatus === 'PREPARING') {
        void enqueueNotification({
            userId: order.patientId,
            category: 'ORDER',
            eventType: 'ORDER_PREPARING',
            title: `Order #${order.orderNumber} Approved & Preparing`,
            body: 'The pharmacy has approved your order and is preparing your medicines.',
            data: { orderId: order.id, orderNumber: order.orderNumber, link: '/orders' },
            priority: 'HIGH',
        });
    } else if (toStatus === 'READY_FOR_PICKUP') {
        // 1. Notify Patient
        void enqueueNotification({
            userId: order.patientId,
            category: 'ORDER',
            eventType: 'ORDER_PACKED',
            title: `Order #${order.orderNumber} Packed & Ready`,
            body: 'Your medicines are packed and ready for rider pickup.',
            data: { orderId: order.id, orderNumber: order.orderNumber, link: '/orders' },
            priority: 'HIGH',
        });

        // 2. Notify Super Admins to assign a rider
        void (async () => {
            try {
                const admins = await prisma.user.findMany({
                    where: { status: 'ACTIVE', role: { name: 'SUPER_ADMIN' } },
                    select: { id: true },
                });
                await Promise.allSettled(
                    admins.map((a) =>
                        enqueueNotification({
                            userId: a.id,
                            category: 'ORDER',
                            eventType: 'ORDER_READY_FOR_PICKUP',
                            title: `Order #${order.orderNumber} Packed - Assign Rider`,
                            body: 'Pharmacy has packed the order. Please assign a delivery rider now.',
                            data: { orderId: order.id, orderNumber: order.orderNumber, link: '/admin/orders' },
                            priority: 'HIGH',
                        })
                    )
                );
            } catch {}
        })();
    } else if (toStatus === 'REJECTED') {
        void enqueueNotification({
            userId: order.patientId,
            category: 'ORDER',
            eventType: 'ORDER_REJECTED',
            title: `Order #${order.orderNumber} Rejected`,
            body: reason || 'Your order could not be fulfilled by the pharmacy.',
            data: { orderId: order.id, orderNumber: order.orderNumber, link: '/orders' },
            priority: 'HIGH',
        });
    }

    const details = await orderRepo.findOrderWithDetails(updated.id);
    return orderRepo.formatSingleOrder(details || updated);
};

export const cancelOrder = async (
    orderId: string,
    cancelReason: string | null,
    actor: Actor
) => {
    const order = await orderRepo.findOrderById(orderId);
    if (!order) throw new ApiError(404, 'Order not found');

    if (actor.role === 'PATIENT' && order.patientId !== actor.id) {
        throw new ApiError(403, 'You can only cancel your own orders');
    }

    if (['PICKED_UP', 'SHIPPED', 'DELIVERED', 'CANCELLED'].includes(order.status)) {
        throw new ApiError(400, `Order cannot be cancelled in ${order.status} status`);
    }

    const updated = await orderRepo.transitionOrderStatusTx(order, 'CANCELLED', cancelReason, actor);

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