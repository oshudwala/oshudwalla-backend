import { sha256Hex } from '../src/modules/delivery/delivery.crypto';
import { listRiderDeliveries, completeDeliveryWithOtpTx } from '../src/modules/delivery/delivery.repository';
import { prisma } from '../src/config/prisma';

jest.mock('../src/config/prisma', () => ({ prisma: { delivery: { findMany: jest.fn() }, $transaction: jest.fn() } }));
jest.mock('../src/modules/referral/referral.repository', () => ({ processFirstOrderReferralAndBonusTx: jest.fn() }));

const tx = {
    deliveryStatusHistory: { create: jest.fn() },
    order: { update: jest.fn() },
    orderStatusHistory: { create: jest.fn() },
    cashCollection: { upsert: jest.fn(), deleteMany: jest.fn() },
    delivery: { findFirst: jest.fn(), update: jest.fn() },
    deliveryOtp: { findFirst: jest.fn(), updateMany: jest.fn() },
};
const delivery = { id: 'd', riderId: 'r', status: 'PICKED_UP', order: { status: 'OUT_FOR_DELIVERY' } };
const complete = (id = 'r', otp = '1234') =>
    completeDeliveryWithOtpTx('order-number', id, otp, { id, role: 'RIDER' });

beforeEach(() => {
    jest.resetAllMocks();
    (prisma.$transaction as jest.Mock).mockImplementation(fn => fn(tx));
    tx.delivery.findFirst.mockResolvedValue(delivery);
});
test.each([null, { ...delivery, riderId: null }, { ...delivery, riderId: 'other' }])(
    'missing, unassigned or foreign delivery rejected before OTP', async record => {
        tx.delivery.findFirst.mockResolvedValue(record);
        await expect(complete()).rejects.toThrow(/not found|not assigned/);
        expect(tx.deliveryOtp.findFirst).not.toHaveBeenCalled();
        expect(tx.delivery.update).not.toHaveBeenCalled();
    });
test('assigned rider retry does not double-credit', async () => {
    tx.delivery.findFirst.mockResolvedValue({ ...delivery, status: 'DELIVERED' });
    await expect(complete()).resolves.toMatchObject({ alreadyDelivered: true });
    expect(tx.delivery.update).not.toHaveBeenCalled();
});

test('empty rider history stays scoped and addresses omit the OTP', async () => {
    const query = prisma.delivery.findMany as jest.Mock;
    query.mockResolvedValueOnce([]).mockResolvedValue([{ order: { deliveryAddress: { deliveryOtp: '1234', city: 'City' } } }]);
    expect(await listRiderDeliveries('r')).toEqual([]);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith(expect.objectContaining({ where: { riderId: 'r' } }));
    expect((await listRiderDeliveries('r'))[0].order.deliveryAddress).toEqual({ city: 'City' });
});

const active = {
    id: 'code', riderId: 'r', expiresAt: new Date(Date.now() + 60000),
    attempts: 4, maxAttempts: 5, otpHash: sha256Hex('d:1234'),
};
test.each([null, { ...active, expiresAt: new Date(0) }, { ...active, attempts: 5 },
    { ...active, riderId: 'previous' }])('unusable OTP cannot complete delivery', async record => {
    tx.deliveryOtp.findFirst.mockResolvedValue(record);
    await expect(complete()).rejects.toThrow(/expired/);
    expect(tx.delivery.update).not.toHaveBeenCalled();
});
test('wrong code commits lock before returning error, even when stored in address', async () => {
    tx.delivery.findFirst.mockResolvedValue({ ...delivery, order: { deliveryAddress: { deliveryOtp: '9876' } } });
    tx.deliveryOtp.findFirst.mockResolvedValue(active);
    await expect(complete('r', '9876')).rejects.toThrow(/Invalid delivery OTP/);
    expect(tx.deliveryOtp.updateMany).toHaveBeenCalledWith(expect.objectContaining({
        data: { attempts: 5, status: 'LOCKED' },
    }));
    await expect((prisma.$transaction as jest.Mock).mock.results[0].value).resolves.toBeNull();
});
test.each([0, 1])('only one successful claim reaches the delivery write (%i)', async count => {
    tx.deliveryOtp.findFirst.mockResolvedValue(active);
    tx.deliveryOtp.updateMany.mockResolvedValue({ count });
    tx.delivery.update.mockRejectedValue(new Error('reached delivery write'));
    await expect(complete()).rejects.toThrow(count ? /reached delivery write/ : /changed/);
    expect(tx.delivery.update).toHaveBeenCalledTimes(count);
});

test.each(['COD', 'UPI'])('valid OTP completes %s and keeps cash accounting separate', async method => {
    tx.delivery.findFirst.mockResolvedValue({
        ...delivery, orderId: 'order', order: { ...delivery.order, totalPaise: 6000 },
    });
    tx.deliveryOtp.findFirst.mockResolvedValue(active);
    tx.deliveryOtp.updateMany.mockResolvedValue({ count: 1 });
    tx.delivery.update.mockResolvedValue(delivery);
    const result = await completeDeliveryWithOtpTx('order', 'r', '1234', { role: 'RIDER', id: 'r' }, method);
    expect(result).toMatchObject({ status: 'DELIVERED', paymentMethod: method });
    expect(tx.cashCollection.upsert).toHaveBeenCalledTimes(method === 'COD' ? 1 : 0);
    expect(tx.cashCollection.deleteMany).toHaveBeenCalledTimes(method === 'UPI' ? 1 : 0);
});
