import { ApiError } from '../../utils/apiError';

// All money in integer PAISE.
export const PACKAGING_FEE_PAISE = 600; // fixed Rs 6 per order
export const LOW_VALUE_DELIVERY_LIMIT_PAISE = 49900; // Rs 499
export const LOW_VALUE_DELIVERY_FEE_PAISE = 3000; // Rs 30
const WALK_IN_PREFIX = 'OW-WALK';

// "below" is exclusive: final amount < below  => fee
const PLATFORM_FEE_SLABS: ReadonlyArray<{ below: number; fee: number }> = [
    { below: 100000, fee: 900 },
    { below: 200000, fee: 1200 },
    { below: 300000, fee: 1500 },
    { below: 400000, fee: 2000 },
    { below: 500000, fee: 2500 },
];
const TOP_PLATFORM_FEE_PAISE = 3000;

const assertPaise = (value: number, name: string) => {
    if (!Number.isInteger(value) || value < 0) {
        throw new ApiError(400, `${name} must be a non-negative integer (paise)`);
    }
};

export const calcPercentDiscountPaise = (totalMrpPaise: number, percent: number): number => {
    assertPaise(totalMrpPaise, 'totalMrpPaise');
    if (typeof percent !== 'number' || Number.isNaN(percent) || percent < 0 || percent > 100) {
        throw new ApiError(400, 'discount percent must be between 0 and 100');
    }
    return Math.round((totalMrpPaise * percent) / 100);
};

export const calcPlatformFeePaise = (finalMedicinePaise: number): number => {
    assertPaise(finalMedicinePaise, 'finalMedicinePaise');
    for (const slab of PLATFORM_FEE_SLABS) {
        if (finalMedicinePaise < slab.below) return slab.fee;
    }
    return TOP_PLATFORM_FEE_PAISE;
};

export const calcDeliveryFeePaise = (
    finalMedicinePaise: number,
    opts: { isPickup?: boolean; higherValueFeePaise?: number } = {}
): number => {
    assertPaise(finalMedicinePaise, 'finalMedicinePaise');
    if (opts.isPickup) return 0;
    if (finalMedicinePaise <= LOW_VALUE_DELIVERY_LIMIT_PAISE) return LOW_VALUE_DELIVERY_FEE_PAISE;
    const existing = opts.higherValueFeePaise ?? 0;
    assertPaise(existing, 'higherValueFeePaise');
    return existing;
};

export type OrderBill = {
    totalMrpPaise: number;
    discountPaise: number; // pharmacy discount (reduces pharmacy earning)
    finalMedicinePaise: number; // MRP - pharmacy discount
    packagingFeePaise: number;
    deliveryFeePaise: number;
    platformFeePaise: number;
    platformFundedDiscountPaise: number; // coupon + coins: reduces patient payable, NOT pharmacy earning
    patientPayablePaise: number;
    pharmacyEarningPaise: number; // = finalMedicinePaise only
};

export const calculateOrderBill = (input: {
    totalMrpPaise: number;
    discountPaise?: number;
    platformFundedDiscountPaise?: number;
    isPickup?: boolean;
    higherValueDeliveryFeePaise?: number;
}): OrderBill => {
    const totalMrpPaise = input.totalMrpPaise;
    const discountPaise = input.discountPaise ?? 0;
    const platformFundedDiscountPaise = input.platformFundedDiscountPaise ?? 0;
    assertPaise(totalMrpPaise, 'totalMrpPaise');
    assertPaise(discountPaise, 'discountPaise');
    assertPaise(platformFundedDiscountPaise, 'platformFundedDiscountPaise');
    if (discountPaise > totalMrpPaise) {
        throw new ApiError(400, 'Discount cannot be more than total MRP');
    }

    const finalMedicinePaise = totalMrpPaise - discountPaise;
    const packagingFeePaise = PACKAGING_FEE_PAISE;
    const deliveryFeePaise = calcDeliveryFeePaise(finalMedicinePaise, {
        isPickup: input.isPickup,
        higherValueFeePaise: input.higherValueDeliveryFeePaise,
    });
    const platformFeePaise = calcPlatformFeePaise(finalMedicinePaise);

    const gross = finalMedicinePaise + packagingFeePaise + deliveryFeePaise + platformFeePaise;

    return {
        totalMrpPaise,
        discountPaise,
        finalMedicinePaise,
        packagingFeePaise,
        deliveryFeePaise,
        platformFeePaise,
        platformFundedDiscountPaise,
        patientPayablePaise: Math.max(0, gross - platformFundedDiscountPaise),
        pharmacyEarningPaise: finalMedicinePaise,
    };
};

/**
 * Read the bill of an EXISTING order row. Never recalculates new orders:
 *  1. new orders carry an exact snapshot in deliveryAddress.billing
 *  2. legacy orders are rebuilt from the stored columns (history is not rewritten)
 */
export const billFromOrder = (o: any): OrderBill => {
    const snap = (o?.deliveryAddress as any)?.billing;
    if (snap && Number.isInteger(snap.pharmacyEarningPaise) && Number.isInteger(snap.patientPayablePaise)) {
        return {
            ...snap,
            platformFundedDiscountPaise: Number(snap.platformFundedDiscountPaise || 0),
        } as OrderBill;
    }

    const subtotal = Number(o?.subtotalPaise || 0);
    const coupon = Number(o?.couponDiscountPaise || 0);
    const coin = Number(o?.coinDiscountPaise || 0);
    const walkIn = String(o?.orderNumber || '').startsWith(WALK_IN_PREFIX);

    // Walk-in: couponDiscountPaise holds the pharmacy counter discount.
    // Cart order: subtotal is already the selling price; coupon/coins are platform funded.
    const discountPaise = walkIn ? Math.min(coupon, subtotal) : 0;
    const platformFundedDiscountPaise = walkIn ? coin : coupon + coin;
    const finalMedicinePaise = Math.max(0, subtotal - discountPaise);
    const packagingFeePaise = Number(o?.packagingFeePaise ?? PACKAGING_FEE_PAISE);
    const platformFeePaise = Number(o?.platformFeePaise ?? calcPlatformFeePaise(finalMedicinePaise));
    const deliveryFeePaise = Number(o?.deliveryFeePaise || 0);
    const computed = Math.max(
        0,
        finalMedicinePaise + packagingFeePaise + deliveryFeePaise + platformFeePaise - platformFundedDiscountPaise
    );

    return {
        totalMrpPaise: subtotal,
        discountPaise,
        finalMedicinePaise,
        packagingFeePaise,
        deliveryFeePaise,
        platformFeePaise,
        platformFundedDiscountPaise,
        patientPayablePaise: o?.totalPaise ? Number(o.totalPaise) : computed,
        pharmacyEarningPaise: finalMedicinePaise,
    };
};