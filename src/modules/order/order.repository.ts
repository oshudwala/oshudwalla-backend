import crypto from 'crypto';
import { OrderStatus, RoleName } from '@prisma/client';
import { prisma } from '../../config/prisma';
import { ApiError } from '../../utils/apiError';
import { calculateOrderBill, calcPlatformFeePaise } from '../billing/billing.service';
import { decryptOtp } from '../delivery/delivery.crypto';
import { processFirstOrderReferralAndBonusTx } from '../referral/referral.repository';
import { hydratePharmacyRegFields } from '../pharmacy/pharmacy.repository';
import { hydratePrescriptionAddresses } from '../prescription/prescription.repository';

const sanitizeNonDemoAddrField = (val: any): string => {
    const str = String(val || '').trim();
    if (!str) return '';
    const lower = str.toLowerCase();
    if (
        lower === 'home delivery address' ||
        lower === 'home delivery address (provided by patient)' ||
        lower === 'direct delivery address' ||
        lower === 'direct patient delivery address' ||
        lower === 'kolkata central & suburban' ||
        lower === 'registered delivery address'
    ) {
        return '';
    }
    return str;
};

const hydrateOrderPharmacies = async (orders: any[]) => {
    const uniquePharmsMap = new Map<string, any>();
    for (const o of orders) {
        if (o?.pharmacy?.id && !uniquePharmsMap.has(o.pharmacy.id)) {
            uniquePharmsMap.set(o.pharmacy.id, o.pharmacy);
        }
    }
    const pharms = Array.from(uniquePharmsMap.values());

    const cancelActorIds = Array.from(
        new Set(
            orders
                .filter((o) => o?.status === 'CANCELLED' && Array.isArray(o.history))
                .map((o) => o.history.find((h: any) => h.toStatus === 'CANCELLED')?.actorId)
                .filter((id): id is string => Boolean(id && isUuid(id)))
        )
    );

    const [hydratedPharms, cancelUsers] = await Promise.all([
        pharms.length > 0 ? hydratePharmacyRegFields(pharms) : Promise.resolve([]),
        cancelActorIds.length > 0
            ? prisma.user.findMany({
                  where: { id: { in: cancelActorIds } },
                  select: { id: true, fullName: true, role: { select: { name: true } } },
              })
            : Promise.resolve([]),
    ]);

    const byId = new Map(hydratedPharms.map((p: any) => [p.id, p]));
    const actorMap = new Map(cancelUsers.map((u: any) => [u.id, u]));

    let result = orders.map((o) => {
        let next = o?.pharmacy?.id ? { ...o, pharmacy: byId.get(o.pharmacy.id) || o.pharmacy } : o;
        if (next?.status === 'CANCELLED' && Array.isArray(next.history)) {
            const cancelEntry = next.history.find((h: any) => h.toStatus === 'CANCELLED');
            const actorUser = cancelEntry?.actorId ? actorMap.get(cancelEntry.actorId) : null;
            if (cancelEntry || actorUser) {
                next = {
                    ...next,
                    _cancelledByRole: cancelEntry?.actorRole || actorUser?.role?.name || null,
                    _cancelledByName: actorUser?.fullName || null,
                };
            }
        }
        return next;
    });

    const rxs = result.map((o) => o?.prescription).filter(Boolean);
    if (rxs.length > 0) {
        const hydratedRxs = await hydratePrescriptionAddresses(rxs);
        const rxById = new Map(hydratedRxs.map((r: any) => [r.id, r]));
        result = result.map((o) =>
            o?.prescription?.id
                ? { ...o, prescription: rxById.get(o.prescription.id) || o.prescription }
                : o
        );
    }

    return result;
};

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

export const findOrderForCancel = (id: string) =>
    prisma.order.findFirst({
        where: isUuid(id) ? { OR: [{ id }, { orderNumber: id }] } : { orderNumber: id },
        select: {
            id: true,
            orderNumber: true,
            patientId: true,
            pharmacyId: true,
            status: true,
            subtotalPaise: true,
            totalPaise: true,
            coinsUsed: true,
            coinDiscountPaise: true,
            delivery: {
                select: {
                    id: true,
                    riderId: true,
                    status: true,
                    batch: { select: { riderId: true } },
                },
            },
        },
    });

export const findOrderWithDetails = async (id: string) => {
    const order = await prisma.order.findFirst({
        where: isUuid(id) ? { OR: [{ id }, { orderNumber: id }] } : { orderNumber: id },
        include: {
            items: { include: { product: true } },
            pharmacy: true,
            patient: { select: { id: true, fullName: true, phone: true, email: true } },
            prescription: {
                include: {
                    files: true,
                    patient: { select: { id: true, fullName: true, phone: true } },
                },
            },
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
            history: {
                orderBy: { createdAt: 'asc' },
            },
        },
    });
    if (!order) return null;
    const [hydrated] = await hydrateOrderPharmacies([order]);
    return hydrated;
};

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
            const [existingOrder, specificAddress, defaultAddress, initialCart, primaryPharm, fallbackPharm] =
                await Promise.all([
                    idempotencyKey
                        ? tx.order.findUnique({
                              where: { patientId_idempotencyKey: { patientId, idempotencyKey } },
                              include: { items: true },
                          })
                        : Promise.resolve(null),
                    addressId && isUuid(addressId)
                        ? tx.address.findFirst({
                              where: { id: addressId, userId: patientId, deletedAt: null },
                          })
                        : Promise.resolve(null),
                    tx.address.findFirst({
                        where: { userId: patientId, deletedAt: null },
                        orderBy: { isDefault: 'desc' },
                    }),
                    tx.cart.findUnique({
                        where: { userId: patientId },
                        include: { items: { include: { product: true } } },
                    }),
                    tx.pharmacy.findFirst({
                        where: { isPrimary: true, status: 'ACTIVE' },
                    }),
                    tx.pharmacy.findFirst({
                        where: { status: 'ACTIVE', hasMedicineService: true },
                    }),
                ]);

            if (existingOrder) return existingOrder;

            let address = specificAddress || defaultAddress;
            if (!address) {
                const addrData = typeof passedAddress === 'object' && passedAddress !== null ? passedAddress : {};
                const user = await tx.user.findUnique({
                    where: { id: patientId },
                    select: { fullName: true, phone: true },
                });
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

            let cart = initialCart;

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

                const uuidIds = Array.from(
                    new Set(
                        passedItems
                            .map((it: any) => it.productId || it.id)
                            .filter((pid: any) => pid && isUuid(pid))
                    )
                );
                const [byIdProducts, fallbackActiveProd] = await Promise.all([
                    uuidIds.length > 0
                        ? tx.product.findMany({ where: { id: { in: uuidIds } } })
                        : Promise.resolve([]),
                    tx.product.findFirst({ where: { isActive: true } }),
                ]);
                const prodById = new Map(byIdProducts.map((pr: any) => [pr.id, pr]));

                const resolvedPairs = await Promise.all(
                    passedItems.map(async (it: any) => {
                        const pid = it.productId || it.id;
                        let prod: any = pid && prodById.has(pid) ? prodById.get(pid) : null;
                        if (!prod && it.name) {
                            prod = await tx.product.findFirst({
                                where: { name: { equals: String(it.name).trim(), mode: 'insensitive' }, isActive: true },
                            });
                        }
                        if (!prod) prod = fallbackActiveProd;
                        return prod ? { prod, quantity: Number(it.quantity || it.qty || 1) } : null;
                    })
                );

                const dedupedQty = new Map<string, number>();
                for (const pair of resolvedPairs) {
                    if (pair) dedupedQty.set(pair.prod.id, pair.quantity);
                }

                await Promise.all(
                    Array.from(dedupedQty.entries()).map(([productId, quantity]) =>
                        tx.cartItem.upsert({
                            where: { cartId_productId: { cartId: cart!.id, productId } },
                            update: { quantity },
                            create: { cartId: cart!.id, productId, quantity },
                        })
                    )
                );

                cart = await tx.cart.findUnique({
                    where: { id: cart.id },
                    include: { items: { include: { product: true } } },
                });
            }

            if (!cart || cart.items.length === 0) {
                throw new ApiError(400, 'Your cart is empty');
            }

            const primary = primaryPharm || fallbackPharm;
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

            // Fees: backend billing service is the ONLY source of truth
            const bill = calculateOrderBill({
                totalMrpPaise: subtotalPaise,
                discountPaise,
            });
            const packagingFeePaise = bill.packagingFeePaise;
            const platformFeePaise = bill.platformFeePaise;
            const deliveryFeePaise = bill.deliveryFeePaise;
            const totalPaise = Math.max(0, bill.patientPayablePaise - coinDiscountPaise);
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
                    packagingFeePaise,
                    platformFeePaise,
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
                address: formatOrderAddressString(order.deliveryAddress),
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

const formatOrderAddressString = (addr: any): string => {
    if (!addr || typeof addr !== 'object') return '';
    const line1 = String(addr.line1 || '').trim();
    const line2 = String(addr.line2 || '').trim();
    const area = String(addr.area || '').trim();
    const landmark = String(addr.landmark || '').trim();
    const city = String(addr.city || '').trim();
    const state = String(addr.state || '').trim();
    const pincode = String(addr.pincode || '').trim();
    const parts = [
        line1,
        line2 && line2.toLowerCase() !== area.toLowerCase() ? line2 : '',
        area,
        landmark ? `Near ${landmark}` : '',
        city,
        state,
    ].filter(Boolean);
    const base = parts.join(', ');
    if (base && pincode) return `${base} - ${pincode}`;
    return base || pincode || line1 || '';
};

const formatTimeIST = (dt: any): string => {
    if (!dt) return '';
    const d = new Date(dt);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString('en-IN', {
        hour: '2-digit',
        minute: '2-digit',
        hour12: true,
        timeZone: 'Asia/Kolkata',
    });
};

const getHistoryTimestamp = (history: any[], statuses: string[]): any => {
    if (!Array.isArray(history)) return null;
    const match = history.find((h: any) => statuses.includes(h.toStatus));
    return match?.createdAt || null;
};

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

    const discount = Number(o.couponDiscountPaise || 0) / 100;
    const coinDiscount = Number(o.coinDiscountPaise || 0) / 100;
    const finalMedicine = Math.max(0, subtotal - discount);

    // Stored fee wins (old orders are never recalculated); fallback = billing service
    let platformFee = calcPlatformFeePaise(Math.round(finalMedicine * 100)) / 100;
    if (o.platformFeePaise !== undefined && o.platformFeePaise !== null) {
        platformFee = Number(o.platformFeePaise) / 100;
    } else if (addr.platformFeePaise !== undefined && addr.platformFeePaise !== null) {
        platformFee = Number(addr.platformFeePaise) / 100;
    } else if (addr.platformFee !== undefined && addr.platformFee !== null) {
        platformFee = Number(addr.platformFee);
    }

    const discountType = addr.discountType || (discount > 0 ? 'PERCENT' : undefined);
    const discountValue =
        addr.discountValue || (discount > 0 && subtotal > 0 ? Math.round((discount / subtotal) * 100) : 0);

    const expectedTotal = Math.max(0, finalMedicine - coinDiscount + deliveryFee + packagingFee + platformFee);
    let total = Number(o.totalPaise || 0) / 100;
    if (total <= 0 || ((packagingFee > 0 || platformFee > 0) && Math.abs(total - (subtotal - discount - coinDiscount + deliveryFee)) < 0.05)) {
        total = expectedTotal;
    }

    const grossBill = total; // patient payable
    // Pharmacy net earning = final discounted medicine amount ONLY
    const netEarning = finalMedicine;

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

    const GENERIC_CUSTOMER_NAMES = new Set([
        'customer',
        'walk-in customer',
        'walk in customer',
        'patient',
        'registered patient',
        'not specified',
    ]);
    const pickCustomerName = (...candidates: Array<any>) => {
        for (const raw of candidates) {
            const val = typeof raw === 'string' ? raw.trim() : '';
            if (val && !GENERIC_CUSTOMER_NAMES.has(val.toLowerCase())) {
                return val;
            }
        }
        return 'Customer';
    };
    const pickCustomerPhone = (...candidates: Array<any>) => {
        for (const raw of candidates) {
            const val = typeof raw === 'string' ? raw.trim() : '';
            if (val && val.toLowerCase() !== 'not specified') {
                return val;
            }
        }
        return '';
    };

    const isCancelled = o.status === 'CANCELLED' || o.status === 'REJECTED';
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
        CANCELLED: 0,
        REJECTED: 0,
    };
    const rank = isCancelled ? 0 : (STATUS_RANK[o.status] || 1);

    const cancelHistoryEntry = Array.isArray(o.history)
        ? [...o.history].reverse().find((h: any) => h.toStatus === 'CANCELLED' || h.toStatus === 'REJECTED') || null
        : null;
    const cancelledByRole =
        o.status === 'CANCELLED'
            ? o._cancelledByRole || cancelHistoryEntry?.actorRole || null
            : null;
    const cancelledByLabel =
        cancelledByRole === 'RIDER'
            ? 'Rider'
            : cancelledByRole === 'PATIENT'
              ? 'Patient'
              : cancelledByRole === 'SUPER_ADMIN'
                ? 'Admin'
                : cancelledByRole === 'PHARMACY'
                  ? 'Pharmacy'
                  : o.status === 'CANCELLED'
                    ? 'Patient'
                    : null;
    const cancelledByName = o.status === 'CANCELLED' ? o._cancelledByName || null : null;

    return {
        id: o.orderNumber || o.id,
        backendId: o.id,
        orderNumber: o.orderNumber,
        status: o.status,
        cancelReason: o.cancelReason || cancelHistoryEntry?.reason || null,
        cancelledAt: o.cancelledAt || cancelHistoryEntry?.createdAt || null,
        cancelledByRole,
        cancelledByLabel,
        cancelledByName,
        placedAt: o.placedAt,
        createdAt: o.placedAt,
        acceptedAt: o.acceptedAt || getHistoryTimestamp(o.history, ['ACCEPTED', 'PREPARING']) || null,
        readyAt: o.readyAt || getHistoryTimestamp(o.history, ['READY_FOR_PICKUP']) || null,
        assignedAt: o.delivery?.assignedAt || getHistoryTimestamp(o.history, ['RIDER_ASSIGNED']) || null,
        pickedUpAt: o.delivery?.pickedUpAt || getHistoryTimestamp(o.history, ['OUT_FOR_DELIVERY', 'PICKED_UP']) || null,
        deliveredAt: o.deliveredAt || o.delivery?.deliveredAt || getHistoryTimestamp(o.history, ['DELIVERED']) || null,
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
        finalMedicineAmount: finalMedicine,
        deliveryType: addr.deliveryType || 'DELIVERY',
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
        customerName: pickCustomerName(
            addr.fullName,
            o.patient?.fullName,
            o.prescription?.patient?.fullName
        ),
        customerPhone: pickCustomerPhone(
            addr.phone,
            o.patient?.phone,
            o.prescription?.patient?.phone
        ),
        patient: o.patient || null,
        prescriptionId: o.prescriptionId || o.prescription?.id || null,
        prescription: o.prescription || null,
        hasPrescription: Boolean(o.prescriptionId || o.prescription || (o.items || []).some((it: any) => it.requiresPrescription || it.product?.requiresPrescription)),
        address: formatOrderAddressString(addr) || formatOrderAddressString(o.prescription?.deliveryAddress),
        line1: addr.line1 || o.prescription?.deliveryAddress?.line1 || '',
        line2: addr.line2 || o.prescription?.deliveryAddress?.line2 || '',
        area: addr.area || o.prescription?.deliveryAddress?.area || '',
        landmark: addr.landmark || o.prescription?.deliveryAddress?.landmark || '',
        city: addr.city || o.prescription?.deliveryAddress?.city || '',
        state: addr.state || o.prescription?.deliveryAddress?.state || '',
        pincode: addr.pincode || o.prescription?.deliveryAddress?.pincode || '',
        pharmacyId: o.pharmacyId || o.pharmacy?.id,
        pharmacy: o.pharmacy,
        pharmacyName: o.pharmacy?.name || 'Licensed Partner Pharmacy',
        pharmacyAddress:
            [(o.pharmacy as any)?.line1, (o.pharmacy as any)?.city].filter(Boolean).join(', ') ||
            'Dispensary Hub',
        pharmacyPhone: o.pharmacy?.phone || '',
        pharmacyEmail: o.pharmacy?.email || '',
        pharmacyGstin: (o.pharmacy as any)?.gstin || '',
        pharmacyCode: (o.pharmacy as any)?.pharmacyCode || '',
        pharmacyLicense: (o.pharmacy as any)?.licenseNumber || '',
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
        timeline: (() => {
            const history = Array.isArray(o.history) ? o.history : [];
            const placedTs = o.placedAt || o.createdAt || null;
            const acceptedTs = o.acceptedAt || getHistoryTimestamp(history, ['ACCEPTED', 'PREPARING']) || null;
            const readyTs = o.readyAt || getHistoryTimestamp(history, ['READY_FOR_PICKUP']) || null;
            const assignedTs = o.delivery?.assignedAt || getHistoryTimestamp(history, ['RIDER_ASSIGNED']) || null;
            const pickedUpTs = o.delivery?.pickedUpAt || getHistoryTimestamp(history, ['OUT_FOR_DELIVERY', 'PICKED_UP']) || null;
            const deliveredTs = o.deliveredAt || o.delivery?.deliveredAt || getHistoryTimestamp(history, ['DELIVERED']) || null;
            const cancelledTs = o.cancelledAt || cancelHistoryEntry?.createdAt || null;

            if (isCancelled) {
                return [
                    {
                        status: o.prescriptionId
                            ? 'Prescription Uploaded & Order Created'
                            : 'Order Placed & Confirmed',
                        timestamp: placedTs,
                        time: formatTimeIST(placedTs) || 'Placed',
                        completed: true,
                    },
                    {
                        status: o.status === 'REJECTED' ? 'Order Rejected' : 'Order Cancelled',
                        timestamp: cancelledTs,
                        time: formatTimeIST(cancelledTs) || 'Cancelled',
                        completed: true,
                    },
                ];
            }

            return [
                {
                    status: o.prescriptionId
                        ? 'Prescription Uploaded & Order Created'
                        : 'Order Placed & Confirmed',
                    timestamp: placedTs,
                    time: formatTimeIST(placedTs) || 'Placed',
                    completed: rank >= 1,
                },
                {
                    status: 'Pharmacy Approved & Preparing',
                    timestamp: rank >= 2 ? acceptedTs : null,
                    time: rank >= 2 ? (formatTimeIST(acceptedTs) || 'Completed') : 'In Review',
                    completed: rank >= 2,
                },
                {
                    status: 'Packed & Ready for Pickup',
                    timestamp: rank >= 3 ? readyTs : null,
                    time: rank >= 3 ? (formatTimeIST(readyTs) || 'Packed') : 'Pending',
                    completed: rank >= 3,
                },
                {
                    status: 'Rider Assigned',
                    timestamp: rank >= 4 ? assignedTs : null,
                    time:
                        rank >= 4
                            ? [formatTimeIST(assignedTs), assignedRider?.name ? `(${assignedRider.name})` : '']
                                  .filter(Boolean)
                                  .join(' ') || 'Assigned'
                            : 'Pending',
                    completed: rank >= 4,
                },
                {
                    status: 'Picked Up & Out for Delivery',
                    timestamp: rank >= 5 ? pickedUpTs : null,
                    time: rank >= 5 ? (formatTimeIST(pickedUpTs) || 'On the Way') : 'Pending',
                    completed: rank >= 5,
                },
                {
                    status: 'Delivered (OTP Verified)',
                    timestamp: rank >= 6 ? deliveredTs : null,
                    time: rank >= 6 ? (formatTimeIST(deliveredTs) || 'Delivered') : 'Pending',
                    completed: rank >= 6,
                },
            ];
        })(),
    };
};

export const listPatientOrders = async (patientId: string) => {
    let userPhone: string | null = null;
    if (isUuid(patientId)) {
        const user = await prisma.user.findUnique({ where: { id: patientId }, select: { phone: true } });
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
        take: 80,
        include: {
            items: { include: { product: true } },
            pharmacy: { select: { id: true, name: true, phone: true, line1: true, city: true, email: true, licenseNumber: true } },
            patient: { select: { id: true, fullName: true, phone: true } },
            prescription: {
                include: {
                    files: true,
                    patient: { select: { id: true, fullName: true, phone: true } },
                },
            },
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
            history: {
                orderBy: { createdAt: 'asc' },
            },
        },
    });

    const hydratedOrders = await hydrateOrderPharmacies(orders);
    return hydratedOrders.map(formatSingleOrder);
};

export const listOrdersByPatient = listPatientOrders;

export const listPharmacyOrders = async (pharmacyId: string) => {
    const orders = await prisma.order.findMany({
        where: { pharmacyId },
        orderBy: { placedAt: 'desc' },
        take: 150,
        include: {
            items: { include: { product: true } },
            pharmacy: { select: { id: true, name: true, phone: true, line1: true, city: true, email: true, licenseNumber: true } },
            patient: { select: { id: true, fullName: true, phone: true } },
            prescription: {
                include: {
                    files: true,
                    patient: { select: { id: true, fullName: true, phone: true } },
                },
            },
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
            history: {
                orderBy: { createdAt: 'asc' },
            },
        },
    });
    const hydratedOrders = await hydrateOrderPharmacies(orders);
    return hydratedOrders.map(formatSingleOrder);
};

export const listAllOrders = async () => {
    const orders = await prisma.order.findMany({
        orderBy: { placedAt: 'desc' },
        take: 200,
        include: {
            items: { include: { product: true } },
            pharmacy: { select: { id: true, name: true, phone: true, line1: true, city: true, email: true, licenseNumber: true } },
            patient: { select: { id: true, fullName: true, phone: true } },
            prescription: {
                include: {
                    files: true,
                    patient: { select: { id: true, fullName: true, phone: true } },
                },
            },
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
            history: {
                orderBy: { createdAt: 'asc' },
            },
        },
    });
    const hydratedOrders = await hydrateOrderPharmacies(orders);
    return hydratedOrders.map(formatSingleOrder);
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

            let linkedPrescriptionId: string | undefined = undefined;
            let rxAddr: Record<string, any> | null = null;
            let rxPatientId: string | null = null;
            if (body.prescriptionId && isUuid(body.prescriptionId)) {
                const rx = await tx.prescription.findUnique({ where: { id: body.prescriptionId } });
                if (rx) {
                    linkedPrescriptionId = rx.id;
                    rxPatientId = rx.patientId;
                    const [hydratedRx] = await hydratePrescriptionAddresses([rx as any]);
                    const rawRxAddr = hydratedRx?.deliveryAddress;
                    if (rawRxAddr && typeof rawRxAddr === 'object') {
                        rxAddr = rawRxAddr as Record<string, any>;
                    }
                }
            }

            const rawDigits = String(body.customerPhone || rxAddr?.phone || '').trim().replace(/[^0-9]/g, '');
            const cleanPhone =
                rawDigits.length === 12 && rawDigits.startsWith('91')
                    ? rawDigits.slice(2)
                    : rawDigits.length === 11 && rawDigits.startsWith('0')
                        ? rawDigits.slice(1)
                        : rawDigits;
            const phoneVariants = cleanPhone
                ? Array.from(new Set([cleanPhone, `+91${cleanPhone}`, `91${cleanPhone}`, `0${cleanPhone}`]))
                : [];

            let patient = rxPatientId
                ? await tx.user.findUnique({ where: { id: rxPatientId } })
                : null;
            if (!patient && phoneVariants.length > 0) {
                // Always link to existing patient without overwriting their profile
                patient = await tx.user.findFirst({
                    where: { phone: { in: phoneVariants }, deletedAt: null },
                });
            }
            if (!patient) {
                const patientRole = await tx.role.findFirst({ where: { name: 'PATIENT' } });
                patient = await tx.user.create({
                    data: {
                        fullName: String(body.customerName || rxAddr?.fullName || 'Patient').trim(),
                        phone: cleanPhone || `9${Date.now().toString().slice(-9)}`,
                        roleId: patientRole?.id || '',
                        passwordHash: crypto.randomBytes(32).toString('hex'),
                    },
                });
            }

            const subtotalPaise = Math.round(Number(body.subtotal) * 100);
            const discountPaise = Math.round((Number(body.discount) || 0) * 100);
            const bill = calculateOrderBill({
                totalMrpPaise: subtotalPaise,
                discountPaise,
                isPickup: body.deliveryType === 'PICKUP',
            });
            const packagingFeePaise = bill.packagingFeePaise;
            const platformFeePaise = bill.platformFeePaise;
            const deliveryFeePaise = bill.deliveryFeePaise;
            const totalPaise = bill.patientPayablePaise;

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
            const isPickup = body.deliveryType === 'PICKUP';
            const addrLine1 = isPickup
                ? 'In-Store Counter Pickup'
                : sanitizeNonDemoAddrField(body.line1 || body.address) || sanitizeNonDemoAddrField(rxAddr?.line1 || rxAddr?.address);
            const addrLine2 = isPickup ? '' : sanitizeNonDemoAddrField(body.line2) || sanitizeNonDemoAddrField(rxAddr?.line2);
            const addrArea = isPickup
                ? 'In-Store Counter'
                : sanitizeNonDemoAddrField(body.area) || sanitizeNonDemoAddrField(rxAddr?.area) || addrLine2;
            const addrLandmark = isPickup ? '' : sanitizeNonDemoAddrField(body.landmark) || sanitizeNonDemoAddrField(rxAddr?.landmark);
            const addrCity = isPickup ? '' : sanitizeNonDemoAddrField(body.city) || sanitizeNonDemoAddrField(rxAddr?.city);
            const addrState = isPickup ? '' : sanitizeNonDemoAddrField(body.state) || sanitizeNonDemoAddrField(rxAddr?.state);
            const addrPincode = isPickup ? '' : sanitizeNonDemoAddrField(body.pincode) || sanitizeNonDemoAddrField(rxAddr?.pincode);
            const addrFullName = String(body.customerName || rxAddr?.fullName || patient.fullName || '').trim();
            const addrPhone = String(cleanPhone || rxAddr?.phone || patient.phone || '').trim();

            let linkedAddressId: string | undefined = undefined;
            if (!isPickup && addrLine1 && addrCity && addrPincode) {
                const existingAddress = await tx.address.findFirst({
                    where: {
                        userId: patient.id,
                        line1: addrLine1,
                        pincode: addrPincode,
                        deletedAt: null,
                    },
                    select: { id: true },
                });
                if (existingAddress) {
                    linkedAddressId = existingAddress.id;
                } else {
                    const savedAddr = await tx.address.create({
                        data: {
                            userId: patient.id,
                            label: linkedPrescriptionId ? 'Prescription Delivery' : 'Walk-in Delivery',
                            fullName: addrFullName || body.customerName,
                            phone: addrPhone,
                            line1: addrLine1,
                            line2: addrLine2 || addrArea || null,
                            landmark: addrLandmark || null,
                            city: addrCity,
                            state: addrState || 'West Bengal',
                            pincode: addrPincode,
                        },
                        select: { id: true },
                    });
                    linkedAddressId = savedAddr.id;
                }
            }

            const order = await tx.order.create({
                data: {
                    orderNumber,
                    patientId: patient.id,
                    pharmacyId: targetPharmacyId,
                    prescriptionId: linkedPrescriptionId,
                    ...(linkedAddressId ? { addressId: linkedAddressId } : {}),
                    deliveryAddress: {
                        fullName: addrFullName || body.customerName,
                        phone: addrPhone,
                        line1: addrLine1,
                        line2: addrLine2,
                        area: addrArea,
                        landmark: addrLandmark,
                        city: addrCity,
                        state: addrState,
                        pincode: addrPincode,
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
                    packagingFeePaise,
                    platformFeePaise,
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
                address: formatOrderAddressString(order.deliveryAddress),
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
            });

            if (toStatus === 'CANCELLED') {
                // Only run delivery/OTP/cash cleanup if order actually had delivery or was beyond ready
                if (order.delivery || ['RIDER_ASSIGNED', 'PICKED_UP', 'SHIPPED', 'DELIVERY_FAILED'].includes(order.status)) {
                    await tx.deliveryOtp.updateMany({
                        where: { orderId: order.id, status: 'ACTIVE' },
                        data: { status: 'SUPERSEDED' },
                    });

                    const existingDelivery = order.delivery || (await tx.delivery.findUnique({ where: { orderId: order.id } }));
                    if (existingDelivery && existingDelivery.status !== 'DELIVERED' && existingDelivery.status !== 'CANCELLED') {
                        await tx.delivery.update({
                            where: { id: existingDelivery.id },
                            data: { status: 'CANCELLED' },
                        });
                        await tx.deliveryStatusHistory.create({
                            data: {
                                deliveryId: existingDelivery.id,
                                fromStatus: existingDelivery.status,
                                toStatus: 'CANCELLED',
                                riderId: existingDelivery.riderId,
                                actorId: actor.id,
                            },
                        });
                    }

                    await tx.cashCollection.deleteMany({ where: { orderId: order.id } });
                }

                // Refund any Oshud Coins redeemed on this order (idempotent)
                const redeemedCoins = Number(order.coinsUsed || order.coinDiscountPaise || 0);
                if (redeemedCoins > 0 && order.patientId) {
                    const coinAccount = await tx.coinAccount.upsert({
                        where: { userId: order.patientId },
                        create: { userId: order.patientId, balance: 0 },
                        update: {},
                    });
                    const alreadyRefunded = await tx.coinTransaction.findFirst({
                        where: {
                            accountId: coinAccount.id,
                            type: 'REFUNDED',
                            referenceType: 'ORDER',
                            referenceId: order.id,
                        },
                    });
                    if (!alreadyRefunded) {
                        const newBalance = coinAccount.balance + redeemedCoins;
                        await tx.coinAccount.update({
                            where: { id: coinAccount.id },
                            data: { balance: newBalance },
                        });
                        await tx.coinTransaction.create({
                            data: {
                                accountId: coinAccount.id,
                                type: 'REFUNDED',
                                amount: redeemedCoins,
                                balanceAfter: newBalance,
                                referenceType: 'ORDER',
                                referenceId: order.id,
                            },
                        });
                    }
                }

                // Reverse above-299 order bonus only if order was eligible (>= Rs 299)
                if (order.patientId && Math.max(order.subtotalPaise || 0, order.totalPaise || 0) >= 29900) {
                    const bonusTx = await tx.coinTransaction.findFirst({
                        where: {
                            type: 'ADJUSTMENT',
                            referenceType: 'ORDER_BONUS_ABOVE_299',
                            referenceId: order.id,
                        },
                        include: { account: true },
                    });
                    if (bonusTx && bonusTx.amount > 0 && bonusTx.account) {
                        const alreadyReversed = await tx.coinTransaction.findFirst({
                            where: {
                                accountId: bonusTx.accountId,
                                type: 'ADJUSTMENT',
                                referenceType: 'ORDER_CANCELLED_BONUS_REVERSAL',
                                referenceId: order.id,
                            },
                        });
                        if (!alreadyReversed) {
                            const deduct = Math.min(bonusTx.account.balance, bonusTx.amount);
                            const newBalance = bonusTx.account.balance - deduct;
                            await tx.coinAccount.update({
                                where: { id: bonusTx.accountId },
                                data: { balance: newBalance },
                            });
                            await tx.coinTransaction.create({
                                data: {
                                    accountId: bonusTx.accountId,
                                    type: 'ADJUSTMENT',
                                    amount: -deduct,
                                    balanceAfter: newBalance,
                                    referenceType: 'ORDER_CANCELLED_BONUS_REVERSAL',
                                    referenceId: order.id,
                                },
                            });
                        }
                    }
                }
            }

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
                    prescription: {
                include: {
                    files: true,
                    patient: { select: { id: true, fullName: true, phone: true } },
                },
            },
                    pharmacy: { select: { id: true, name: true, phone: true, line1: true, city: true, email: true, licenseNumber: true } },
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
