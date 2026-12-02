import {
    calcPercentDiscountPaise,
    calcPlatformFeePaise,
    calcDeliveryFeePaise,
    calculateOrderBill,
} from './billing.service';

const rs = (n: number) => Math.round(n * 100);

describe('platform fee slabs (on final discounted amount)', () => {
    test.each([
        [499, 9], [500, 9], [999, 9], [999.99, 9],
        [1000, 12], [1999, 12], [1999.99, 12],
        [2000, 15], [2999, 15],
        [3000, 20], [3999, 20],
        [4000, 25], [4999, 25], [4999.99, 25],
        [5000, 30], [5500, 30],
    ])('Rs %s -> Rs %s', (amountRs, feeRs) => {
        expect(calcPlatformFeePaise(rs(amountRs))).toBe(rs(feeRs));
    });
});

describe('delivery fee', () => {
    test('Rs 499 and below -> Rs 30', () => {
        expect(calcDeliveryFeePaise(rs(499))).toBe(3000);
        expect(calcDeliveryFeePaise(rs(100))).toBe(3000);
    });
    test('above Rs 499 -> existing higher-value rule (default free)', () => {
        expect(calcDeliveryFeePaise(rs(500))).toBe(0);
        expect(calcDeliveryFeePaise(rs(500), { higherValueFeePaise: 2000 })).toBe(2000);
    });
    test('pickup is always free', () => {
        expect(calcDeliveryFeePaise(rs(100), { isPickup: true })).toBe(0);
    });
});

describe('discount', () => {
    test('10% of Rs 500 = Rs 50', () => {
        expect(calcPercentDiscountPaise(rs(500), 10)).toBe(5000);
    });
    test('0% = 0', () => {
        expect(calcPercentDiscountPaise(rs(500), 0)).toBe(0);
    });
    test('invalid percent throws', () => {
        expect(() => calcPercentDiscountPaise(rs(500), 101)).toThrow();
    });
});

describe('calculateOrderBill', () => {
    test('Example A: Rs 500, 10% off -> payable Rs 495, earning Rs 450', () => {
        const bill = calculateOrderBill({
            totalMrpPaise: rs(500),
            discountPaise: calcPercentDiscountPaise(rs(500), 10),
        });
        expect(bill.finalMedicinePaise).toBe(rs(450));
        expect(bill.packagingFeePaise).toBe(rs(6));
        expect(bill.deliveryFeePaise).toBe(rs(30));
        expect(bill.platformFeePaise).toBe(rs(9));
        expect(bill.patientPayablePaise).toBe(rs(495));
        expect(bill.pharmacyEarningPaise).toBe(rs(450));
    });

    test('Example B: Rs 1500 no discount -> platform Rs 12', () => {
        const bill = calculateOrderBill({ totalMrpPaise: rs(1500) });
        expect(bill.platformFeePaise).toBe(rs(12));
        expect(bill.deliveryFeePaise).toBe(0);
        expect(bill.patientPayablePaise).toBe(rs(1500 + 6 + 12));
    });

    test('Example C: Rs 5500 no discount -> platform Rs 30', () => {
        const bill = calculateOrderBill({ totalMrpPaise: rs(5500) });
        expect(bill.platformFeePaise).toBe(rs(30));
        expect(bill.pharmacyEarningPaise).toBe(rs(5500));
    });

    test('discount can drop the order into a lower slab', () => {
        // Rs 1100 - 10% = Rs 990 -> slab Rs 9, not Rs 12
        const bill = calculateOrderBill({
            totalMrpPaise: rs(1100),
            discountPaise: calcPercentDiscountPaise(rs(1100), 10),
        });
        expect(bill.finalMedicinePaise).toBe(rs(990));
        expect(bill.platformFeePaise).toBe(rs(9));
    });

    test('discount can bring order under Rs 499 delivery limit', () => {
        // Rs 540 - 10% = Rs 486 -> delivery Rs 30
        const bill = calculateOrderBill({
            totalMrpPaise: rs(540),
            discountPaise: calcPercentDiscountPaise(rs(540), 10),
        });
        expect(bill.deliveryFeePaise).toBe(rs(30));
    });

    test('packaging is always Rs 6 whatever the price or discount', () => {
        expect(calculateOrderBill({ totalMrpPaise: rs(50) }).packagingFeePaise).toBe(600);
        expect(calculateOrderBill({ totalMrpPaise: rs(9000), discountPaise: rs(900) }).packagingFeePaise).toBe(600);
    });

    test('pharmacy earning never includes packaging, delivery or platform fee', () => {
        const bill = calculateOrderBill({ totalMrpPaise: rs(300) });
        expect(bill.pharmacyEarningPaise).toBe(bill.finalMedicinePaise);
        expect(bill.patientPayablePaise).toBeGreaterThan(bill.pharmacyEarningPaise);
    });

    test('rejects discount above MRP and non-integer paise', () => {
        expect(() => calculateOrderBill({ totalMrpPaise: 1000, discountPaise: 2000 })).toThrow();
        expect(() => calculateOrderBill({ totalMrpPaise: 10.5 })).toThrow();
    });
});
