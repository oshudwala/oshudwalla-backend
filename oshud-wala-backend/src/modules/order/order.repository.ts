import crypto from 'crypto';
import { OrderStatus, RoleName } from '@prisma/client';
import { prisma } from '../../config/prisma';
import { ApiError } from '../../utils/apiError';
import { decryptOtp } from '../delivery/delivery.crypto';
import { processFirstOrderReferralAndBonusTx } from '../referral/referral.repository';

const isUuid = (val: any): boolean =>
    typeof val === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(val);

export type Actor = { id: string; role: RoleName };

export const findActiveOwnerLink = (userId: string, pharmacyId: string) =>
    prisma.pharmacyStaff.findFirst({ where: { userId, pharmacyId, isActive: true } });

export const findStaffPharmacy = (userId: string) =>
    prisma.pharmacyStaff.findFirst({ where: { userId, isActive: true } });

export const findPrimaryPharmacy = () =>
    prisma.pharmacy.findFirst({ where: { isPrimary: true, status: 'ACTIVE' } });

export const findOrderById = (id: string) =>
    prisma.order.findFirst({
        where: isUuid(id) ? { OR: [{ id }, { orderNumber: id }] } : { orderNumber: id },
        include: { items: true },
    });

export const findOrderWithDetails = (id: string) =>
    prisma.order.findFirst({
        where: isUuid(id) ? { OR: [{ id }, { orderNumber: id }] } : { orderNumber: id },
        include: {
            items: { include: { product: true } },
            pharmacy: true,
            patient: { select: { id: true, fullName: true, phone: true, email: true } },
            prescription: true,
            delivery: {
                include: {
                    rider: { select: { id: true, fullName: true, phone: true } },
                    batch: true,
                },
            },
            deliveryOtps: {
                where: { status: 'ACTIVE' },
                orderBy: { createdAt: 'desc' },
                take: 1,
            },
        },
    });

export const placeOrderFromCartTx = (
    patientId: string,
    addressId: string | null,
    pharmacyId: string | null,
    prescriptionId: string | null,
    couponCode: string | null,
    idempotencyKey: string | null,
    actor: Actor,
    passedItems: any = null,
    coinsUsedRequested: number | null = null,
    useCoinsRequested: boolean = false,
    passedFees: any = null,
    passedAddress: any = null
) =>
    prisma.$transaction(
        async (tx) => {
            if (idempotencyKey) {
                const existing = await tx.order.findUnique({
                    where: { patientId_idempotencyKey: { patientId, idempotencyKey } },
                    include: { items: true },
                });
                if (existing) return existing;
            }

            let address = (addressId && isUuid(addressId))
                ? await tx.address.findFirst({
                    where: { id: addressId, userId: patientId, deletedAt: null },
                })
                : null;

            if (!address) {
                address = await tx.address.findFirst({
                    where: { userId: patientId, deletedAt: null },
                    orderBy: { isDefault: 'desc' },
                });
            }

            if (!address) {
                const addrData = typeof passedAddress === 'object' && passedAddress !== null ? passedAddress : {};
                const user = await tx.user.findUnique({ where: { id: patientId } });
                address = await tx.address.create({
                    data: {
                        userId: patientId,
                        fullName: addrData.fullName || addrData.recipient || user?.fullName || 'Patient',
                        phone: addrData.phone || user?.phone || '9999999999',
                        line1: addrData.line1 || (typeof passedAddress === 'string' && passedAddress.length > 0 ? passedAddress : 'Delivery Address'),
                        city: addrData.city || 'Kolkata',
                        state: addrData.state || 'WB',
                        pincode: addrData.pincode || '700001',
                        label: 'Home',
                        isDefault: true,
                    },
                });
            }

            let cart = await tx.cart.findUnique({
                where: { userId: patientId },
                include: { items: { include: { product: true } } },
            });

            if (
                (!cart || cart.items.length === 0) &&
                passedItems &&
                Array.isArray(passedItems) &&
                passedItems.length > 0
            ) {
                if (!cart) {
                    cart = await tx.cart.create({
                        data: { userId: patientId },
                        include: { items: { include: { product: true } } },
                    });
                }
                for (const it of passedItems) {
                    const pid = it.productId || it.id;
                    let prod: any = null;
                    if (pid && isUuid(pid)) {
                        prod = await tx.product.findUnique({ where: { id: pid } });
                    }
                    if (!prod && it.name) {
                        prod = await tx.product.findFirst({
                            where: { name: { equals: String(it.name).trim(), mode: 'insensitive' }, isActive: true },
                        });
                    }
                    if (!prod) {
                        prod = await tx.product.findFirst({ where: { isActive: true } });
                    }
                    if (prod) {
                        await tx.cartItem.upsert({
                            where: { cartId_productId: { cartId: cart.id, productId: prod.id } },
                            update: { quantity: Number(it.quantity || it.qty || 1) },
                            create: {
                                cartId: cart.id,
                                productId: prod.id,
                                quantity: Number(it.quantity || it.qty || 1),
                            },
                        });
                    }
                }
                cart = await tx.cart.findUnique({
                    where: { id: cart.id },
                    include: { items: { include: { product: true } } },
                });
            }

            if (!cart || cart.items.length === 0) {
                throw new ApiError(400, 'Your cart is empty');
            }

            const primary =
                (await tx.pharmacy.findFirst({
                    where: { isPrimary: true, status: 'ACTIVE' },
                })) ||
                (await tx.pharmacy.findFirst({
                    where: { status: 'ACTIVE', hasMedicineService: true },
                }));
            if (!primary) throw new ApiError(400, 'No active Primary Pharmacy configured');
            const targetPharmacyId = primary.id;

            const needsRx = cart.items.some((i) => i.product.requiresPrescription);
            if (needsRx) {
                if (!prescriptionId) {
                    throw new ApiError(
                        400,
                        'A valid prescriptionId is required for prescription medicines in your cart'
                    );
                }
                const rx = await tx.prescription.findFirst({
                    where: { id: prescriptionId, patientId },
                });
                if (!rx) throw new ApiError(404, 'Prescription not found');
                if (rx.status === 'REJECTED' || rx.status === 'CANCELLED' || rx.status === 'EXPIRED') {
                    throw new ApiError(400, `Prescription cannot be used in ${rx.status} status`);
                }
            }

            let subtotalPaise = 0;
            const orderItemsData = cart.items.map((item) => {
                let unitPricePaise = item.product.mrpPaise;
                let mrpPaise = item.product.mrpPaise;

                if (item.product.description) {
                    try {
                        const meta = JSON.parse(item.product.description);
                        if (meta && typeof meta === 'object') {
                            if (meta.sellingPricePaise !== undefined) unitPricePaise = Number(meta.sellingPricePaise);
                            else if (meta.sellingPrice !== undefined) unitPricePaise = Math.round(Number(meta.sellingPrice) * 100);
                            if (meta.mrpPaise !== undefined) mrpPaise = Number(meta.mrpPaise);
                            else if (meta.mrp !== undefined) mrpPaise = Math.round(Number(meta.mrp) * 100);
                        }
                    } catch {}
                }

                if (passedItems && Array.isArray(passedItems)) {
                    const match = passedItems.find((p: any) => p.productId === item.productId || p.id === item.productId || p.name === item.product.name);
                    if (match) {
                        if (match.price !== undefined || match.sellingPrice !== undefined) {
                            unitPricePaise = Math.round(Number(match.price || match.sellingPrice) * 100);
                        }
                        if (match.mrp !== undefined) {
                            mrpPaise = Math.round(Number(match.mrp) * 100);
                        }
                    }
                }

                const lineTotalPaise = unitPricePaise * item.quantity;
                subtotalPaise += lineTotalPaise;
                return {
                    productId: item.productId,
                    nameSnapshot: item.product.name,
                    quantity: item.quantity,
                    mrpPaise,
                    unitPricePaise,
                    lineTotalPaise,
                    requiresPrescription: item.product.requiresPrescription,
                };
            });

            let couponId: string | null = null;
            let discountPaise = 0;

            if (couponCode) {
                const cleanCode = String(couponCode).trim().toUpperCase();
                const coupon = await tx.coupon.findUnique({ where: { code: cleanCode } });
                if (!coupon || !coupon.isActive) {
                    throw new ApiError(404, `Coupon "${cleanCode}" is invalid or inactive`);
                }

                const now = new Date();
                if (now < coupon.validFrom) {
                    throw new ApiError(400, `Coupon "${coupon.code}" is not active yet`);
                }
                if (now > coupon.validTo) {
                    throw new ApiError(400, `Coupon "${coupon.code}" has expired`);
                }
                if (subtotalPaise < coupon.minOrderPaise) {
                    const minRs = Math.round(coupon.minOrderPaise / 100);
                    throw new ApiError(
                        400,
                        `Minimum order amount of ₹${minRs} required for coupon "${coupon.code}"`
                    );
                }
                if (coupon.usageLimitTotal !== null && coupon.usedCount >= coupon.usageLimitTotal) {
                    throw new ApiError(400, `Coupon "${coupon.code}" has reached its usage limit`);
                }

                const perUserLimit = coupon.usageLimitPerUser ?? 1;
                const userUsedCount = await tx.couponRedemption.count({
                    where: { couponId: coupon.id, userId: patientId },
                });
                if (userUsedCount >= perUserLimit) {
                    throw new ApiError(400, `You have already used coupon "${coupon.code}"`);
                }

                discountPaise =
                    coupon.discountType === 'PERCENT'
                        ? Math.round((subtotalPaise * coupon.discountValue) / 100)
                        : coupon.discountValue;

                if (coupon.maxDiscountPaise !== null && discountPaise > coupon.maxDiscountPaise) {
                    discountPaise = coupon.maxDiscountPaise;
                }
                if (discountPaise > subtotalPaise) discountPaise = subtotalPaise;
                couponId = coupon.id;
            }

            let coinsUsed = 0;
            let coinDiscountPaise = 0;
            if ((coinsUsedRequested !== null && coinsUsedRequested > 0) || useCoinsRequested) {
                const coinAccount = await tx.coinAccount.findUnique({ where: { userId: patientId } });
                const availableCoins = coinAccount?.balance || 0;
                if (availableCoins > 0) {
                    const remainingSubtotalPaise = Math.max(0, subtotalPaise - discountPaise);
                    const requested =
                        coinsUsedRequested !== null && coinsUsedRequested > 0
                            ? Math.min(coinsUsedRequested, availableCoins)
                            : availableCoins;
                    coinsUsed = Math.min(requested, remainingSubtotalPaise);
                    coinDiscountPaise = coinsUsed;
                    if (coinsUsed > 0) {
                        const newBalance = availableCoins - coinsUsed;
                        await tx.coinAccount.update({
                            where: { id: coinAccount!.id },
                            data: { balance: newBalance },
                        });
                    }
                }
            }

            // Fee calculations:
            // Packaging fee: fixed ₹6 (600 paise)
            let packagingFeePaise = 600;
            if (passedFees && passedFees.packagingFeePaise !== undefined && passedFees.packagingFeePaise !== null) {
                packagingFeePaise = Number(passedFees.packagingFeePaise);
            } else if (passedFees && passedFees.packagingFee !== undefined && passedFees.packagingFee !== null) {
                packagingFeePaise = Math.round(Number(passedFees.packagingFee) * 100);
            } else if (subtotalPaise <= 0) {
                packagingFeePaise = 0;
            }

            // Platform fee: tiered based on subtotal in rupees
            const subtotalRs = subtotalPaise / 100;
            const calcPlatformFeeRs =
                subtotalRs <= 0 ? 0 :
                subtotalRs < 999 ? 9 :
                subtotalRs < 1999 ? 12 :
                subtotalRs < 2999 ? 15 :
                subtotalRs < 3999 ? 20 :
                subtotalRs < 5000 ? 25 : 30;

            let platformFeePaise = calcPlatformFeeRs * 100;
            if (passedFees && passedFees.platformFeePaise !== undefined && passedFees.platformFeePaise !== null) {
                platformFeePaise = Number(passedFees.platformFeePaise);
            } else if (passedFees && passedFees.platformFee !== undefined && passedFees.platformFee !== null) {
                platformFeePaise = Math.round(Number(passedFees.platformFee) * 100);
            }

            // Delivery fee rule: Below ₹499 is ₹30 (3000 paise), ₹499+ is FREE (0 paise)
            let deliveryFeePaise = subtotalPaise < 49900 ? 3000 : 0;
            if (passedFees && passedFees.deliveryFeePaise !== undefined && passedFees.deliveryFeePaise !== null) {
                deliveryFeePaise = Number(passedFees.deliveryFeePaise);
            } else if (passedFees && passedFees.deliveryFee !== undefined && passedFees.deliveryFee !== null) {
                deliveryFeePaise = Math.round(Number(passedFees.deliveryFee) * 100);
            }

            const totalPaise = Math.max(
                0,
                subtotalPaise - discountPaise - coinDiscountPaise + deliveryFeePaise + packagingFeePaise + platformFeePaise
            );
            const orderNumber = `ORD-${Date.now()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
            const deliveryOtp = String(crypto.randomInt(1000, 10000));

            const order = await tx.order.create({
                data: {
                    orderNumber,
                    patientId,
                    pharmacyId: targetPharmacyId,
                    prescriptionId: prescriptionId ?? null,
                    couponId,
                    addressId: address.id,
                    deliveryAddress: {
                        fullName: address.fullName,
                        phone: address.phone,
                        line1: address.line1,
                        line2: address.line2,
                        landmark: address.landmark,
                        city: address.city,
                        state: address.state,
                        pincode: address.pincode,
                        deliveryOtp,
                        packagingFee: packagingFeePaise / 100,
                        packagingFeePaise,
                        packageFee: packagingFeePaise / 100,
                        platformFee: platformFeePaise / 100,
                        platformFeePaise,
                        deliveryFee: deliveryFeePaise / 100,
                        deliveryFeePaise,
                    },
                    status: 'PENDING_PHARMACY_REVIEW',
                    paymentMethod: 'COD',
                    paymentStatus: 'PENDING',
                    subtotalPaise,
                    couponDiscountPaise: discountPaise,
                    coinDiscountPaise,
                    deliveryFeePaise,
                    totalPaise,
                    coinsUsed,
                    idempotencyKey,
                    items: { create: orderItemsData },
                    history: {
                        create: {
                            fromStatus: null,
                            toStatus: 'PENDING_PHARMACY_REVIEW',
                            actorId: actor.id,
                            actorRole: actor.role,
                        },
                    },
                },
                include: { items: true },
            });

            try {
                await tx.$executeRawUnsafe(
                    `UPDATE orders SET "packagingFeePaise" = $1, "platformFeePaise" = $2 WHERE id = $3::uuid`,
                    packagingFeePaise,
                    platformFeePaise,
                    order.id
                );
            } catch (err) {}

            if (coinsUsed > 0) {
                const coinAccount = await tx.coinAccount.findUnique({ where: { userId: patientId } });
                if (coinAccount) {
                    await tx.coinTransaction.create({
                        data: {
                            accountId: coinAccount.id,
                            type: 'REDEEMED',
                            amount: -coinsUsed,
                            balanceAfter: coinAccount.balance,
                            referenceType: 'ORDER',
                            referenceId: order.id,
                        },
                    });
                }
            }

            if (couponId) {
                await tx.couponRedemption.create({
                    data: { couponId, userId: patientId, orderId: order.id, discountPaise },
                });
                await tx.coupon.update({
                    where: { id: couponId },
                    data: { usedCount: { increment: 1 } },
                });
            }

            await processFirstOrderReferralAndBonusTx(
                tx,
                order.id,
                patientId,
                Math.max(subtotalPaise, totalPaise)
            );

            await tx.cartItem.deleteMany({ where: { cartId: cart.id } });

            await tx.auditLog.create({
                data: {
                    actorId: actor.id,
                    actorRole: actor.role,
                    action: 'ORDER_PLACED',
                    entityType: 'Order',
                    entityId: order.id,
                    after: {
                        orderNumber: order.orderNumber,
                        totalPaise,
                        discountPaise,
                        coinDiscountPaise,
                        coinsUsed,
                        couponId,
                        pharmacyId: targetPharmacyId,
                    } as any,
                },
            });

            if (prescriptionId) {
                try {
                    await tx.prescription.update({
                        where: { id: prescriptionId },
                        data: {
                            status: 'VERIFIED',
                            verifiedById: actor.id,
                            verifiedAt: new Date(),
                        },
                    });
                } catch {}
            }

            return {
                ...order,
                deliveryOtp,
                packagingFee: packagingFeePaise / 100,
                packageFee: packagingFeePaise / 100,
                packagingFeePaise,
                platformFee: platformFeePaise / 100,
                platformFeePaise,
                deliveryFee: deliveryFeePaise / 100,
                deliveryFeePaise,
                total: Number(order.totalPaise || 0) / 100,
                subtotal: Number(order.subtotalPaise || 0) / 100,
                coinDiscount: Number(coinDiscountPaise || 0) / 100,
                coinsUsed,
            };
        },
        { maxWait: 10000, timeout: 30000 }
    );

export const formatSingleOrder = (o: any) => {
    let otp = (o.deliveryAddress as any)?.deliveryOtp;
    if (!otp && o.deliveryOtps && o.deliveryOtps.length > 0) {
        try {
            otp = decryptOtp(o.deliveryOtps[0].otpCiphertext);
        } catch {}
    }
    if (!otp) {
        const hashNum = parseInt(
            crypto.createHash('md5').update(o.id || o.orderNumber).digest('hex').slice(0, 4),
            16
        );
        otp = String(1000 + (hashNum % 9000));
    }

    if (!(o.deliveryAddress as any)?.deliveryOtp) {
        prisma.order
            .update({
                where: { id: o.id },
                data: {
                    deliveryAddress: {
                        ...((o.deliveryAddress as any) || {}),
                        deliveryOtp: otp,
                    },
                },
            })
            .catch(() => {});
    }

    const subtotal = Number(o.subtotalPaise || 0) / 100;
    const addr = (o.deliveryAddress as any) || {};
    const deliveryFee = o.deliveryFeePaise !== undefined && o.deliveryFeePaise !== null
        ? Number(o.deliveryFeePaise || 0) / 100
        : (addr.deliveryFee !== undefined && addr.deliveryFee !== null ? Number(addr.deliveryFee) : 0);

    let packagingFee = 6;
    if (o.packagingFeePaise !== undefined && o.packagingFeePaise !== null) {
        packagingFee = Number(o.packagingFeePaise) / 100;
    } else if (addr.packagingFeePaise !== undefined && addr.packagingFeePaise !== null) {
        packagingFee = Number(addr.packagingFeePaise) / 100;
    } else if (addr.packagingFee !== undefined && addr.packagingFee !== null) {
        packagingFee = Number(addr.packagingFee);
    } else if (addr.packageFee !== undefined && addr.packageFee !== null) {
        packagingFee = Number(addr.packageFee);
    } else if (subtotal <= 0) {
        packagingFee = 0;
    }

    const subtotalRs = subtotal;
    const calcPlatformFeeRs =
        subtotalRs <= 0
            ? 0
            : subtotalRs < 999
            ? 9
            : subtotalRs < 1999
            ? 12
            : subtotalRs < 2999
            ? 15
            : subtotalRs < 3999
            ? 20
            : subtotalRs < 5000
            ? 25
            : 30;

    let platformFee = calcPlatformFeeRs;
    if (o.platformFeePaise !== undefined && o.platformFeePaise !== null) {
        platformFee = Number(o.platformFeePaise) / 100;
    } else if (addr.platformFeePaise !== undefined && addr.platformFeePaise !== null) {
        platformFee = Number(addr.platformFeePaise) / 100;
    } else if (addr.platformFee !== undefined && addr.platformFee !== null) {
        platformFee = Number(addr.platformFee);
    }

    const discount = Number(o.couponDiscountPaise || 0) / 100;
    const coinDiscount = Number(o.coinDiscountPaise || 0) / 100;
    const discountType = addr.discountType || (discount > 0 ? 'PERCENT' : undefined);
    const discountValue =
        addr.discountValue || (discount > 0 && subtotal > 0 ? Math.round((discount / subtotal) * 100) : 0);

    const expectedTotal = Math.max(0, subtotal - discount - coinDiscount + deliveryFee + packagingFee + platformFee);
    let total = Number(o.totalPaise || 0) / 100;

    if (total <= 0 || ((packagingFee > 0 || platformFee > 0) && Math.abs(total - (subtotal - discount - coinDiscount + deliveryFee)) < 0.05)) {
        total = expectedTotal;
    }

    const grossBill = total;
    // Net earning: gross bill minus platform fee, packaging fee & delivery charge
    const netEarning = Math.max(0, grossBill - platformFee - packagingFee - deliveryFee);

    const riderUser = o.delivery?.rider;
    const assignedRider = riderUser
        ? {
              id: riderUser.id,
              userId: riderUser.id,
              name: riderUser.fullName,
              fullName: riderUser.fullName,
              phone: riderUser.phone,
              vehicle: 'Express Courier Partner',
          }
        : null;

    const STATUS_RANK: Record<string, number> = {
        PENDING_PHARMACY_REVIEW: 1,
        AWAITING_CUSTOMER_CONFIRMATION: 1,
        ACCEPTED: 2,
        PREPARING: 2,
        READY_FOR_PICKUP: 3,
        RIDER_ASSIGNED: 4,
        PICKED_UP: 5,
        SHIPPED: 5,
        OUT_FOR_DELIVERY: 5,
        DELIVERED: 6,
    };
    const rank = STATUS_RANK[o.status] || 1;

    return {
        id: o.orderNumber || o.id,
        backendId: o.id,
        orderNumber: o.orderNumber,
        status: o.status,
        placedAt: o.placedAt,
        createdAt: o.placedAt,
        total,
        subtotal,
        deliveryFee,
        packagingFee,
        packageFee: packagingFee,
        packagingFeePaise: Math.round(packagingFee * 100),
        platformFee,
        platformFeePaise: Math.round(platformFee * 100),
        grossBill,
        netEarning,
        discount,
        discountType,
        discountValue,
        coinDiscount,
        coinDiscountPaise: o.coinDiscountPaise || 0,
        coinsUsed: o.coinsUsed || 0,
        totalPaise: Math.round(total * 100),
        subtotalPaise: o.subtotalPaise,
        deliveryFeePaise: Math.round(deliveryFee * 100),
        paymentMethod: (addr as any)?.paymentMethod || o.paymentMethod || 'COD',
        paymentStatus: o.paymentStatus,
        deliveryOtp: otp,
        customerName: addr.fullName || o.patient?.fullName || 'Customer',
        customerPhone: addr.phone || o.patient?.phone || '',
        address:
            [addr.line1, addr.area, addr.city, addr.pincode].filter(Boolean).join(', ') ||
            addr.line1 ||
            'Saved Address',
        area: addr.area || '',
        landmark: addr.landmark || '',
        pharmacyId: o.pharmacyId || o.pharmacy?.id,
        pharmacy: o.pharmacy,
        pharmacyName: o.pharmacy?.name || 'Licensed Partner Pharmacy',
        pharmacyAddress:
            [(o.pharmacy as any)?.line1, (o.pharmacy as any)?.city].filter(Boolean).join(', ') ||
            'Dispensary Hub',
        pharmacyPhone: o.pharmacy?.phone || '',
        pharmacyEmail: o.pharmacy?.email || '',
        rider: assignedRider,
        assignedRider,
        items: (o.items || []).map((it: any) => {
            const qty = Number(it.quantity || it.qty || 1);
            const unitPrice =
                it.unitPrice !== undefined && it.unitPrice !== null && Number(it.unitPrice) > 0
                    ? Number(it.unitPrice)
                    : it.price !== undefined && it.price !== null && Number(it.price) > 0
                    ? Number(it.price)
                    : it.unitPricePaise !== undefined && it.unitPricePaise !== null && Number(it.unitPricePaise) > 0
                    ? Number(it.unitPricePaise) / 100
                    : it.mrpPaise !== undefined && it.mrpPaise !== null && Number(it.mrpPaise) > 0
                    ? Number(it.mrpPaise) / 100
                    : it.lineTotalPaise && qty > 0
                    ? (Number(it.lineTotalPaise) / 100) / qty
                    : it.lineTotal && qty > 0
                    ? Number(it.lineTotal) / qty
                    : 0;

            const lineTotal =
                it.lineTotal !== undefined && it.lineTotal !== null && Number(it.lineTotal) > 0
                    ? Number(it.lineTotal)
                    : it.lineTotalPaise !== undefined && it.lineTotalPaise !== null && Number(it.lineTotalPaise) > 0
                    ? Number(it.lineTotalPaise) / 100
                    : unitPrice * qty;

            return {
                id: it.id,
                productId: it.productId,
                name: it.nameSnapshot || it.product?.name || 'Prescription Medicine',
                quantity: qty,
                qty,
                price: unitPrice,
                unitPrice,
                mrp: it.mrpPaise ? Number(it.mrpPaise) / 100 : unitPrice,
                unitPricePaise: Math.round(unitPrice * 100),
                mrpPaise: it.mrpPaise || Math.round(unitPrice * 100),
                lineTotal,
                lineTotalPaise: Math.round(lineTotal * 100),
                requiresPrescription: Boolean(it.requiresPrescription || it.product?.requiresPrescription),
                prescriptionVerified: Boolean(it.prescriptionVerified),
                image: it.product?.imageUrls?.[0] || null,
            };
        }),
        timeline: [
            {
                status: o.prescriptionId
                    ? 'Prescription Uploaded & Order Created'
                    : 'Order Placed & Confirmed',
                time: new Date(o.placedAt).toLocaleTimeString([], {
                    hour: '2-digit',
                    minute: '2-digit',
                }),
                completed: rank >= 1,
            },
            {
                status: 'Pharmacy Approved & Preparing',
                time: rank >= 2 ? 'Completed' : 'In Review',
                completed: rank >= 2,
            },
            {
                status: 'Packed & Ready for Pickup',
                time: rank >= 3 ? 'Packed' : 'Pending',
                completed: rank >= 3,
            },
            {
                status: 'Rider Assigned',
                time:
                    rank >= 4
                        ? assignedRider?.name
                            ? `Assigned: ${assignedRider.name}`
                            : 'Assigned'
                        : 'Pending',
                completed: rank >= 4,
            },
            {
                status: 'Picked Up & Out for Delivery',
                time: rank >= 5 ? 'On the Way' : 'Pending',
                completed: rank >= 5,
            },
            {
                status: 'Delivered (OTP Verified)',
                time: rank >= 6 ? 'Delivered' : 'Pending',
                completed: rank >= 6,
            },
        ],
    };
};

export const listPatientOrders = async (patientId: string) => {
    let userPhone: string | null = null;
    if (isUuid(patientId)) {
        const user = await prisma.user.findUnique({ where: { id: patientId } });
        if (user?.phone) userPhone = user.phone.replace(/[^0-9]/g, '');
    }

    const whereClause: any = isUuid(patientId)
        ? {
              OR: [
                  { patientId },
                  ...(userPhone ? [{ patient: { phone: { contains: userPhone.slice(-10) } } }] : []),
                  ...(userPhone
                      ? [{ deliveryAddress: { path: ['phone'], string_contains: userPhone.slice(-10) } }]
                      : []),
              ],
          }
        : userPhone
        ? {
              OR: [
                  { patient: { phone: { contains: userPhone.slice(-10) } } },
                  { deliveryAddress: { path: ['phone'], string_contains: userPhone.slice(-10) } },
              ],
          }
        : {};

    const orders = await prisma.order.findMany({
        where: whereClause,
        orderBy: { placedAt: 'desc' },
        include: {
            items: { include: { product: true } },
            pharmacy: { select: { id: true, name: true, phone: true, line1: true, city: true, email: true } },
            patient: { select: { id: true, fullName: true, phone: true } },
            delivery: {
                include: {
                    rider: { select: { id: true, fullName: true, phone: true } },
                },
            },
            deliveryOtps: {
                where: { status: 'ACTIVE' },
                orderBy: { createdAt: 'desc' },
                take: 1,
            },
        },
    });

    return orders.map(formatSingleOrder);
};

export const listOrdersByPatient = listPatientOrders;

export const listPharmacyOrders = async (pharmacyId: string) => {
    const orders = await prisma.order.findMany({
        where: { pharmacyId },
        orderBy: { placedAt: 'desc' },
        include: {
            items: { include: { product: true } },
            pharmacy: { select: { id: true, name: true, phone: true, line1: true, city: true, email: true } },
            patient: { select: { id: true, fullName: true, phone: true } },
            delivery: {
                include: {
                    rider: { select: { id: true, fullName: true, phone: true } },
                    batch: true,
                },
            },
            deliveryOtps: {
                where: { status: 'ACTIVE' },
                orderBy: { createdAt: 'desc' },
                take: 1,
            },
        },
    });
    return orders.map(formatSingleOrder);
};

export const listAllOrders = async () => {
    const orders = await prisma.order.findMany({
        orderBy: { placedAt: 'desc' },
        include: {
            items: { include: { product: true } },
            pharmacy: { select: { id: true, name: true, phone: true, line1: true, city: true, email: true } },
            patient: { select: { id: true, fullName: true, phone: true } },
            delivery: {
                include: {
                    rider: { select: { id: true, fullName: true, phone: true } },
                    batch: true,
                },
            },
            deliveryOtps: {
                where: { status: 'ACTIVE' },
                orderBy: { createdAt: 'desc' },
                take: 1,
            },
        },
    });
    return orders.map(formatSingleOrder);
};

export const createWalkInOrderTx = (body: any, actor: Actor) =>
    prisma.$transaction(
        async (tx) => {
            let targetPharmacyId: string;
            if (actor.role === 'PHARMACY' || actor.role === 'RECEPTIONIST') {
                const staff = await tx.pharmacyStaff.findFirst({
                    where: { userId: actor.id, isActive: true },
                });
                if (staff) {
                    targetPharmacyId = staff.pharmacyId;
                } else {
                    const primary = await tx.pharmacy.findFirst({
                        where: { isPrimary: true, status: 'ACTIVE' },
                    });
                    if (!primary) throw new ApiError(400, 'No active Primary Pharmacy configured');
                    targetPharmacyId = primary.id;
                }
            } else {
                const primary = await tx.pharmacy.findFirst({
                    where: { isPrimary: true, status: 'ACTIVE' },
                });
                if (!primary) throw new ApiError(400, 'No active Primary Pharmacy configured');
                targetPharmacyId = primary.id;
            }

            const cleanPhone = String(body.customerPhone).trim().replace(/[^0-9]/g, '');
            let patient = await tx.user.findFirst({ where: { phone: cleanPhone } });
            if (!patient) {
                const patientRole = await tx.role.findFirst({ where: { name: 'PATIENT' } });
                patient = await tx.user.create({
                    data: {
                        fullName: body.customerName,
                        phone: cleanPhone,
                        roleId: patientRole?.id || '',
                        passwordHash: crypto.randomBytes(32).toString('hex'),
                    },
                });
            }

            const subtotalPaise = Math.round(Number(body.subtotal) * 100);
            const discountPaise = Math.round((Number(body.discount) || 0) * 100);
            const deliveryFeePaise =
                body.deliveryType === 'PICKUP'
                    ? 0
                    : body.deliveryFee !== undefined
                    ? Math.round(Number(body.deliveryFee) * 100)
                    : Number(body.subtotal) < 499
                    ? 3000
                    : 0;
            const packagingFeePaise = Math.round((Number(body.packagingFee) ?? 6) * 100);
            const subtotalRs = Number(body.subtotal) || 0;
            const calcPlatformFeeRs =
                subtotalRs <= 0
                    ? 0
                    : subtotalRs < 999
                    ? 9
                    : subtotalRs < 1999
                    ? 12
                    : subtotalRs < 2999
                    ? 15
                    : subtotalRs < 3999
                    ? 20
                    : subtotalRs < 5000
                    ? 25
                    : 30;
            const platformFeePaise = Math.round(
                (body.platformFee !== undefined && Number(body.platformFee) > 0
                    ? Number(body.platformFee)
                    : calcPlatformFeeRs) * 100
            );
            const totalPaise = Math.max(
                0,
                subtotalPaise - discountPaise + packagingFeePaise + platformFeePaise + deliveryFeePaise
            );

            const orderNumber = `OW-WALK-${Date.now().toString().slice(-6)}-${crypto
                .randomBytes(2)
                .toString('hex')
                .toUpperCase()}`;
            const deliveryOtp = String(crypto.randomInt(1000, 10000));

            let fallbackProduct = await tx.product.findFirst({ where: { isActive: true } });
            if (!fallbackProduct) {
                let cat = await tx.category.findFirst();
                if (!cat) {
                    cat = await tx.category.create({
                        data: { name: 'Medicines', slug: `medicines-${Date.now()}` },
                    });
                }
                fallbackProduct = await tx.product.create({
                    data: {
                        name: 'Prescribed Medicine',
                        slug: `med-${Date.now()}`,
                        categoryId: cat.id,
                        mrpPaise: 5000,
                    },
                });
            }

            let linkedPrescriptionId: string | undefined = undefined;
            if (body.prescriptionId && isUuid(body.prescriptionId)) {
                const rx = await tx.prescription.findUnique({ where: { id: body.prescriptionId } });
                if (rx) linkedPrescriptionId = rx.id;
            }

            const orderItemsData = await Promise.all(
                body.items.map(async (it: any) => {
                    let finalProductId = fallbackProduct!.id;
                    if (it.productId && isUuid(it.productId)) {
                        const prod = await tx.product.findUnique({ where: { id: it.productId } });
                        if (prod) finalProductId = prod.id;
                    }
                    return {
                        productId: finalProductId,
                        nameSnapshot: it.name,
                        quantity: Number(it.quantity || it.qty || 1),
                        mrpPaise: Math.round((Number(it.price) || 0) * 100),
                        unitPricePaise: Math.round((Number(it.price) || 0) * 100),
                        lineTotalPaise: Math.round(
                            (Number(it.price) || 0) * Number(it.quantity || it.qty || 1) * 100
                        ),
                        requiresPrescription: false,
                        prescriptionVerified: true,
                    };
                })
            );

            const initialStatus = body.status === 'READY_FOR_PICKUP' ? 'READY_FOR_PICKUP' : 'PREPARING';

            const order = await tx.order.create({
                data: {
                    orderNumber,
                    patientId: patient.id,
                    pharmacyId: targetPharmacyId,
                    prescriptionId: linkedPrescriptionId,
                    deliveryAddress: {
                        fullName: body.customerName,
                        phone: cleanPhone,
                        line1:
                            body.address ||
                            (body.deliveryType === 'PICKUP'
                                ? 'Counter Pickup'
                                : 'Home Delivery Address'),
                        area: body.area || 'City Centre',
                        city: 'Kolkata',
                        pincode: body.pincode || '',
                        deliveryType: body.deliveryType,
                        discountType: body.discountType || 'PERCENT',
                        discountValue: body.discountValue || 0,
                        notes: body.notes || '',
                        deliveryOtp,
                        packagingFee: packagingFeePaise / 100,
                        packagingFeePaise,
                        packageFee: packagingFeePaise / 100,
                        platformFee: platformFeePaise / 100,
                        platformFeePaise,
                        deliveryFee: deliveryFeePaise / 100,
                        deliveryFeePaise,
                    },
                    status: initialStatus,
                    paymentMethod: 'COD',
                    paymentStatus: 'PENDING',
                    subtotalPaise,
                    couponDiscountPaise: discountPaise,
                    deliveryFeePaise,
                    totalPaise,
                    items: { create: orderItemsData },
                    history: {
                        create: {
                            fromStatus: null,
                            toStatus: initialStatus,
                            actorId: actor.id,
                            actorRole: actor.role,
                        },
                    },
                },
                include: {
                    items: true,
                    patient: { select: { id: true, fullName: true, phone: true } },
                    delivery: {
                        include: {
                            rider: { select: { id: true, fullName: true, phone: true } },
                        },
                    },
                },
            });

            try {
                await tx.$executeRawUnsafe(
                    `UPDATE orders SET "packagingFeePaise" = $1, "platformFeePaise" = $2 WHERE id = $3::uuid`,
                    packagingFeePaise,
                    platformFeePaise,
                    order.id
                );
            } catch (err) {}

            if (linkedPrescriptionId) {
                try {
                    await tx.prescription.update({
                        where: { id: linkedPrescriptionId },
                        data: {
                            status: 'VERIFIED',
                            verifiedById: actor.id,
                            verifiedAt: new Date(),
                        },
                    });
                } catch {}
            }

            await processFirstOrderReferralAndBonusTx(
                tx,
                order.id,
                patient.id,
                Math.max(subtotalPaise, totalPaise)
            );

            return {
                ...order,
                deliveryOtp,
                packagingFee: packagingFeePaise / 100,
                packageFee: packagingFeePaise / 100,
                packagingFeePaise,
                platformFee: platformFeePaise / 100,
                platformFeePaise,
                deliveryFee: deliveryFeePaise / 100,
                deliveryFeePaise,
                total: Number(order.totalPaise || 0) / 100,
                subtotal: Number(order.subtotalPaise || 0) / 100,
            };
        },
        { maxWait: 10000, timeout: 30000 }
    );

export const transitionOrderStatusTx = (
    order: any,
    toStatus: OrderStatus,
    reason: string | null,
    actor: Actor
) =>
    prisma.$transaction(
        async (tx) => {
            const now = new Date();
            const data: any = { status: toStatus };
            if (toStatus === 'ACCEPTED') data.acceptedAt = now;
            if (toStatus === 'READY_FOR_PICKUP') data.readyAt = now;
            if (toStatus === 'CANCELLED') {
                data.cancelledAt = now;
                data.cancelReason = reason;
            }

            const updated = await tx.order.update({
                where: { id: order.id },
                data,
                include: { items: true },
            });

            await tx.orderStatusHistory.create({
                data: {
                    orderId: order.id,
                    fromStatus: order.status,
                    toStatus,
                    actorId: actor.id,
                    actorRole: actor.role,
                    reason,
                },
            });

            await tx.auditLog.create({
                data: {
                    actorId: actor.id,
                    actorRole: actor.role,
                    action: 'ORDER_STATUS_UPDATED',
                    entityType: 'Order',
                    entityId: order.id,
                    before: { status: order.status } as any,
                    after: { status: updated.status, reason } as any,
                },
            });

            return updated;
        },
        { maxWait: 10000, timeout: 30000 }
    );

export const verifyOrderPrescriptionTx = async (orderId: string, actor: Actor) =>
    prisma.$transaction(
        async (tx) => {
            const order = await tx.order.findFirst({
                where: isUuid(orderId) ? { OR: [{ id: orderId }, { orderNumber: orderId }] } : { orderNumber: orderId },
                include: { prescription: true, items: true },
            });
            if (!order) throw new ApiError(404, 'Order not found');

            const now = new Date();
            await tx.orderItem.updateMany({
                where: { orderId: order.id },
                data: { prescriptionVerified: true },
            });

            if (order.prescriptionId) {
                await tx.prescription.update({
                    where: { id: order.prescriptionId },
                    data: {
                        status: 'VERIFIED',
                        verifiedById: actor.id,
                        verifiedAt: now,
                    },
                });
            }

            await tx.auditLog.create({
                data: {
                    actorId: actor.id,
                    actorRole: actor.role,
                    action: 'PRESCRIPTION_VERIFIED_FOR_ORDER',
                    entityType: 'Order',
                    entityId: order.id,
                },
            });

            const updated = await tx.order.findUnique({
                where: { id: order.id },
                include: {
                    items: { include: { product: true } },
                    prescription: true,
                    pharmacy: { select: { id: true, name: true, phone: true, line1: true, city: true, email: true } },
                    patient: { select: { id: true, fullName: true, phone: true } },
                    delivery: {
                        include: {
                            rider: { select: { id: true, fullName: true, phone: true } },
                        },
                    },
                },
            });

            return formatSingleOrder(updated);
        },
        { maxWait: 10000, timeout: 30000 }
    );
