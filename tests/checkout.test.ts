import { placeOrderFromCartTx } from '../src/modules/order/order.repository';
import { prisma } from '../src/config/prisma';

jest.mock('../src/config/prisma', () => ({ prisma: { $transaction: jest.fn() } }));
jest.mock('../src/modules/referral/referral.repository', () => ({}));
jest.mock('../src/modules/pharmacy/pharmacy.repository', () => ({}));
jest.mock('../src/modules/prescription/prescription.repository', () => ({}));

const id = '12345678-1234-4123-8123-123456789012';
const item = { productId: id, quantity: 2, name: 'Medicine' };
const tx = {
    address: { findFirst: jest.fn(), create: jest.fn() },
    product: { findFirst: jest.fn(), findMany: jest.fn() },
    cart: { findUnique: jest.fn() },
    cartItem: { createMany: jest.fn() },
    pharmacy: { findFirst: jest.fn() },
    coupon: { findUnique: jest.fn() },
};
const checkout = (items: any[]) => placeOrderFromCartTx('patient', id, null, null, null, null,
    { id: 'patient', role: 'PATIENT' }, items);

beforeEach(() => {
    jest.resetAllMocks();
    tx.address.findFirst.mockResolvedValue({ id });
    (prisma.$transaction as jest.Mock).mockImplementation(fn => fn(tx));
    tx.cart.findUnique.mockResolvedValue({ id: 'cart', items: [] });
});

test('unknown UUID cannot fall through to a substitute', async () => {
    await expect(checkout([item])).rejects.toThrow(/unavailable/);
    expect(tx.product.findFirst).toHaveBeenCalledWith({ where: { id, isActive: true } });
    expect(tx.product.findMany).not.toHaveBeenCalled();
    expect(tx.cartItem.createMany).not.toHaveBeenCalled();
});
test('ambiguous legacy name rejects the whole selection', async () => {
    tx.product.findFirst.mockResolvedValue({ id });
    tx.product.findMany.mockResolvedValue([{ id: 'a' }, { id: 'b' }]);
    await expect(checkout([item, { name: 'Other' }])).rejects.toThrow(/ambiguous/);
    expect(tx.cartItem.createMany).not.toHaveBeenCalled();
});
test('existing cart with stale quantities cannot silently replace checkout', async () => {
    tx.product.findFirst.mockResolvedValue({ id });
    tx.cart.findUnique.mockResolvedValue({ items: [{ ...item, quantity: 1 }] });
    await expect(checkout([item])).rejects.toThrow(/cart has changed/);
});
test('exact product and quantity pass through to pharmacy selection', async () => {
    tx.product.findFirst.mockResolvedValue({ id });
    tx.cart.findUnique.mockResolvedValueOnce({ id: 'cart', items: [] })
        .mockResolvedValue({ items: [{ ...item, product: { isActive: true } }] });
    await expect(checkout([item])).rejects.toThrow(/Primary Pharmacy/);
    expect(tx.cartItem.createMany).toHaveBeenCalledWith({ data: [{ cartId: 'cart', productId: id, quantity: 2 }] });
});

test('coupon threshold uses saved selling price, never the submitted price', async () => {
    const product = { id, isActive: true, mrpPaise: 5000, description: '{"sellingPricePaise":3000}' };
    tx.product.findFirst.mockResolvedValue(product);
    tx.cart.findUnique.mockResolvedValue({ items: [{ ...item, product }] });
    tx.pharmacy.findFirst.mockResolvedValue({ id: 'pharmacy' });
    tx.coupon.findUnique.mockResolvedValue({ isActive: true, minOrderPaise: 7000 });
    await expect(placeOrderFromCartTx('patient', id, null, null, 'CODE', null,
        { id: 'patient', role: 'PATIENT' }, [{ ...item, price: 999 }])).rejects.toThrow(/Minimum order amount/);
});

test('a missing or foreign address never falls back to another destination', async () => {
    tx.address.findFirst.mockResolvedValue(null);
    await expect(checkout([item])).rejects.toThrow(/no longer available/);
    expect(tx.address.findFirst).toHaveBeenCalledTimes(1);
    expect(tx.address.findFirst).toHaveBeenCalledWith({ where: { id, userId: 'patient', deletedAt: null } });
    expect(tx.address.create).not.toHaveBeenCalled();
});
test('missing address cannot create a placeholder', async () => {
    await expect(placeOrderFromCartTx('patient', null, null, null, null, null,
        { id: 'patient', role: 'PATIENT' }, [item])).rejects.toThrow(/complete delivery address/);
    expect(tx.address.create).not.toHaveBeenCalled();
});
