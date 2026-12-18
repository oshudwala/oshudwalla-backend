import { addItem } from '../src/modules/cart/cart.service';
import { prisma } from '../src/config/prisma';

jest.mock('../src/config/prisma', () => ({ prisma: {
    product: { findMany: jest.fn(), create: jest.fn() },
    cart: { findUniqueOrThrow: jest.fn(), upsert: jest.fn() }, cartItem: { upsert: jest.fn() },
} }));

test('unmatched metadata cannot create an active medicine', async () => {
    (prisma.product.findMany as jest.Mock).mockResolvedValue([]);
    await expect(addItem('u', 'unknown', 1, { name: 'Unknown', price: 1 })).rejects.toThrow(/Active product/);
    expect(prisma.product.create).not.toHaveBeenCalled();
    expect(prisma.cart.upsert).not.toHaveBeenCalled();
});
test('unique legacy match uses saved price and prescription flag', async () => {
    const product = { id: 'p', mrpPaise: 5000, requiresPrescription: true };
    (prisma.product.findMany as jest.Mock).mockResolvedValue([product]);
    (prisma.cart.upsert as jest.Mock).mockResolvedValue({ id: 'cart' });
    (prisma.cart.findUniqueOrThrow as jest.Mock).mockResolvedValue({ id: 'cart', items: [{ product, quantity: 2 }] });
    const cart = await addItem('u', 'slug', 2, { name: 'Medicine', price: 1, requiresPrescription: false });
    expect(cart).toMatchObject({ subtotalPaise: 10000, requiresPrescription: true });
});
