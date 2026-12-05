import { OrderStatus, RoleName } from '@prisma/client';
import { ApiError } from '../../utils/apiError';
import * as orderRepo from './order.repository';
import { enqueueNotification } from '../notification/notification.queue';
import { prisma } from '../../config/prisma';
import { calcPlatformFeePaise } from '../billing/billing.service';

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

const notifyPharmacyAndAdmins = async (
    pharmacyId: string,
    payload: { title: string; body: string; data?: any }
) => {
    try {
        const staff = await prisma.pharmacyStaff.findMany({
            where: { pharmacyId, isActive: true },
            select: { userId: true },
        });
        const admins = await prisma.user.findMany({
            where: { status: 'ACTIVE', role: { name: 'SUPER_ADMIN' } },
            select: { id: true },
        });
        const userIds = Array.from(new Set([...staff.map((s) => s.userId), ...admins.map((a) => a.id)]));
        await Promise.allSettled(
            userIds.map((uid) =>
                enqueueNotification({
                    userId: uid,
                    title: payload.title,
                    body: payload.body,
                    data: payload.data,
                })
            )
        );
    } catch {}
};

export const placeOrder = async (first: any, second: any, third?: any) => {
    let patientId: string;
    let body: any;
    let actor: Actor;

    if (third !== undefined) {
        patientId = first;
        body = second;
        actor = third;
    } else {
        body = first;
        actor = second;
        patientId = actor.id;
    }

    const order = await orderRepo.placeOrderFromCartTx(
        patientId,
        body.addressId ?? null,
        body.pharmacyId ?? null,
        body.prescriptionId ?? null,
        body.couponCode ? String(body.couponCode).trim().toUpperCase() : null,
        body.idempotencyKey ? String(body.idempotencyKey).trim() : null,
        actor,
        body.items ?? null,
        body.coinsUsed !== undefined && body.coinsUsed !== null ? Number(body.coinsUsed) : null,
        Boolean(body.useCoins),
        body,
        body.address ?? null
    );

    // Non-blocking notifications: Patient + Pharmacy Staff + Super Admin
    void enqueueNotification({
        userId: order.patientId,
        title: `Order #${order.orderNumber} Placed`,
        body: 'Your medicine order has been sent to the pharmacy for review.',
        data: { orderId: order.id, orderNumber: order.orderNumber, link: '/orders' },
    });

    void notifyPharmacyAndAdmins(order.pharmacyId, {
        title: `New Order #${order.orderNumber}`,
        body: `A new medicine order (₹${(Number(order.totalPaise || 0) / 100).toFixed(2)}) is awaiting review.`,
        data: { orderId: order.id, orderNumber: order.orderNumber, link: '/pharmacy/orders' },
    });

    return order;
};

export const createWalkInOrder = async (body: any, actor: Actor) => {
    const order = await orderRepo.createWalkInOrderTx(body, actor);

    // Notify Patient
    void enqueueNotification({
        userId: order.patientId,
        title: `Order #${order.orderNumber} Approved & Preparing`,
        body: 'Your prescription has been verified and the pharmacy is preparing your medicines.',
        data: { orderId: order.id, orderNumber: order.orderNumber, link: '/orders' },
    });

    // Notify Pharmacy Staff & Super Admin
    void notifyPharmacyAndAdmins(order.pharmacyId, {
        title: `Order #${order.orderNumber} - Preparing`,
        body: 'Prescription approved. Please pack medicines and mark Packed when ready for rider pickup.',
        data: { orderId: order.id, orderNumber: order.orderNumber, link: '/pharmacy/orders' },
    });

    return order;
};

export const getMyOrders = async (patientId: string) => {
    return orderRepo.listPatientOrders(patientId);
};

export const getPharmacyOrders = async (first?: any, second?: any) => {
    let actor: Actor | undefined;
    let requestedPharmacyId: string | undefined;

    if (typeof first === 'string') {
        requestedPharmacyId = first;
        actor = second;
    } else if (first && typeof first === 'object' && first.role) {
        actor = first;
        requestedPharmacyId = second;
    }

    if (!actor) return [];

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
            title: `Order #${order.orderNumber} Approved & Preparing`,
            body: 'The pharmacy has approved your order and is preparing your medicines.',
            data: { orderId: order.id, orderNumber: order.orderNumber, link: '/orders' },
        });
    } else if (toStatus === 'READY_FOR_PICKUP') {
        // 1. Notify Patient
        void enqueueNotification({
            userId: order.patientId,
            title: `Order #${order.orderNumber} Packed & Ready`,
            body: 'Your medicines are packed and ready for rider pickup.',
            data: { orderId: order.id, orderNumber: order.orderNumber, link: '/orders' },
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
                            title: `Order #${order.orderNumber} Packed - Assign Rider`,
                            body: 'Pharmacy has packed the order. Please assign a delivery rider now.',
                            data: { orderId: order.id, orderNumber: order.orderNumber, link: '/admin/orders' },
                        })
                    )
                );
            } catch {}
        })();
    } else if (toStatus === 'REJECTED') {
        void enqueueNotification({
            userId: order.patientId,
            title: `Order #${order.orderNumber} Rejected`,
            body: reason || 'Your order could not be fulfilled by the pharmacy.',
            data: { orderId: order.id, orderNumber: order.orderNumber, link: '/orders' },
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
    const order = await orderRepo.findOrderForCancel(orderId);
    if (!order) throw new ApiError(404, 'Order not found');

    if (actor.role === 'PATIENT' && order.patientId !== actor.id) {
        throw new ApiError(403, 'You can only cancel your own orders');
    }

    if (actor.role === 'RIDER') {
        const riderProfile = await prisma.riderProfile.findFirst({
            where: { OR: [{ userId: actor.id }, { id: actor.id }] },
            select: { id: true, userId: true },
        });
        const riderMatchIds = new Set(
            [actor.id, riderProfile?.userId, riderProfile?.id].filter(Boolean)
        );
        const deliveryRiderId = order.delivery?.riderId;
        const batchRiderId = order.delivery?.batch?.riderId;
        const isAssignedToRider =
            (deliveryRiderId && riderMatchIds.has(deliveryRiderId)) ||
            (batchRiderId && riderMatchIds.has(batchRiderId));

        if (!isAssignedToRider) {
            throw new ApiError(403, 'You can only cancel deliveries assigned to you');
        }
    }

    if (['DELIVERED', 'CANCELLED', 'REJECTED', 'RETURNED'].includes(order.status)) {
        throw new ApiError(400, `Order cannot be cancelled in ${order.status} status`);
    }

    if (
        actor.role === 'PATIENT' &&
        ['PICKED_UP', 'SHIPPED', 'DELIVERY_FAILED'].includes(order.status)
    ) {
        throw new ApiError(
            400,
            'Order cannot be cancelled once it is out for delivery. Only the delivery rider can cancel it now.'
        );
    }

    const updated = await orderRepo.transitionOrderStatusTx(order, 'CANCELLED', cancelReason, actor);

    const cancellerText =
        actor.role === 'RIDER'
            ? 'delivery rider'
            : actor.role === 'SUPER_ADMIN'
              ? 'admin'
              : 'customer';
    const cancelledByLabel =
        actor.role === 'RIDER' ? 'Rider' : actor.role === 'SUPER_ADMIN' ? 'Admin' : 'Patient';

    // Dispatch notifications asynchronously after response cycle so HTTP cancel responds immediately
    setImmediate(() => {
        void enqueueNotification({
            userId: order.patientId,
            title: `Order #${order.orderNumber} Cancelled`,
            body:
                actor.role === 'RIDER'
                    ? `Your order was cancelled by the delivery rider${cancelReason ? `: ${cancelReason}` : '.'}`
                    : cancelReason || 'Your order has been cancelled.',
            data: { orderId: order.id, orderNumber: order.orderNumber, link: '/orders' },
        });

        void notifyPharmacyAndAdmins(order.pharmacyId, {
            title: `Order #${order.orderNumber} Cancelled by ${cancelledByLabel}`,
            body: cancelReason
                ? `Cancelled by ${cancellerText}: ${cancelReason}`
                : `Order #${order.orderNumber} was cancelled by ${cancellerText}.`,
            data: { orderId: order.id, orderNumber: order.orderNumber, link: '/pharmacy/orders' },
        });

        const assignedRiderId = order.delivery?.riderId;
        if (assignedRiderId && actor.role !== 'RIDER') {
            void enqueueNotification({
                userId: assignedRiderId,
                title: `Order #${order.orderNumber} Cancelled`,
                body: `This order was cancelled by the ${cancellerText}. Do not deliver.`,
                data: { orderId: order.id, orderNumber: order.orderNumber, link: '/rider/deliveries' },
            });
        }
    });

    return {
        id: updated.orderNumber || updated.id,
        backendId: updated.id,
        orderNumber: updated.orderNumber,
        status: updated.status,
        cancelReason: updated.cancelReason || cancelReason || null,
        cancelledAt: updated.cancelledAt || new Date().toISOString(),
        cancelledByRole: actor.role,
        cancelledByLabel,
    };
};

export const getPharmacyOrdersForCurrentUser = async (actor: Actor) => {
    return getPharmacyOrders(actor);
};

export const getOrderInvoiceData = async (orderId: string, actor: Actor) => {
    const order = await orderRepo.findOrderWithDetails(orderId);
    if (!order) throw new ApiError(404, 'Order not found');

    if (actor.role === 'PATIENT' && order.patientId !== actor.id) {
        throw new ApiError(403, 'You are not authorized to view this invoice');
    }

    if (actor.role === 'PHARMACY' || actor.role === 'RECEPTIONIST') {
        const link = await orderRepo.findActiveOwnerLink(actor.id, order.pharmacyId);
        if (!link) {
            const primary = await orderRepo.findPrimaryPharmacy();
            if (!primary || primary.id !== order.pharmacyId) {
                throw new ApiError(403, 'You are not authorized to view this invoice');
            }
        }
    }

    const subtotal = Number(order.subtotalPaise || 0) / 100;
    const addr = (order.deliveryAddress as any) || {};

    let packagingFee = 6;
    if ((order as any).packagingFeePaise !== undefined && (order as any).packagingFeePaise !== null) {
        packagingFee = Number((order as any).packagingFeePaise) / 100;
    } else if (addr.packagingFee !== undefined && addr.packagingFee !== null) {
        packagingFee = Number(addr.packagingFee);
    } else if (addr.packagingFeePaise !== undefined && addr.packagingFeePaise !== null) {
        packagingFee = Number(addr.packagingFeePaise) / 100;
    } else if (subtotal <= 0) {
        packagingFee = 0;
    }

    const discount = Number(order.couponDiscountPaise || 0) / 100;
    const coinDiscount = Number(order.coinDiscountPaise || 0) / 100;
    const finalMedicine = Math.max(0, subtotal - discount);

    let platformFee = calcPlatformFeePaise(Math.round(finalMedicine * 100)) / 100;
    if ((order as any).platformFeePaise !== undefined && (order as any).platformFeePaise !== null) {
        platformFee = Number((order as any).platformFeePaise) / 100;
    } else if (addr.platformFee !== undefined && addr.platformFee !== null) {
        platformFee = Number(addr.platformFee);
    } else if (addr.platformFeePaise !== undefined && addr.platformFeePaise !== null) {
        platformFee = Number(addr.platformFeePaise) / 100;
    }

    const deliveryFee = Number(order.deliveryFeePaise || 0) / 100;
    const total = Math.max(0, finalMedicine - coinDiscount + deliveryFee + packagingFee + platformFee);

    return {
        ...order,
        packageFee: packagingFee,
        packagingFee,
        platformFee,
        deliveryFee,
        total,
        totalPaise: Math.round(total * 100),
    };
};

export const verifyOrderPrescription = async (orderId: string, actor: Actor) => {
    const order = await orderRepo.findOrderById(orderId);
    if (!order) throw new ApiError(404, 'Order not found');

    if (actor.role !== 'SUPER_ADMIN') {
        const link = await orderRepo.findActiveOwnerLink(actor.id, order.pharmacyId);
        if (!link) {
            const primary = await orderRepo.findPrimaryPharmacy();
            if (!primary || primary.id !== order.pharmacyId) {
                throw new ApiError(403, 'You can only verify orders for your own pharmacy');
            }
        }
    }

    return await orderRepo.verifyOrderPrescriptionTx(order.id, actor);
};
