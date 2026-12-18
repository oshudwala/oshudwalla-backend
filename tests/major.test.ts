import { createNotification } from '../src/modules/notification/notification.service';
import { createInAppNotification } from '../src/modules/notification/notification.repository';
jest.mock('../src/modules/notification/notification.repository', () => ({ createInAppNotification: jest.fn() }));
jest.mock('../src/config/webPush', () => ({ sendWebPushToUser: jest.fn() }));
import doctors from '../src/modules/doctor/doctor.routes';
jest.mock('../src/modules/pharmacy/pharmacy.routes', () => ({ clearPharmacyPublicCache: jest.fn() }));
import bcrypt from 'bcrypt';
import { verifyDepositTx } from '../src/modules/cashCollection/cashCollection.repository';
import { reviewWithdrawalTx } from '../src/modules/wallet/wallet.repository';
import prescriptions from '../src/modules/prescription/prescription.routes';
import express from 'express';
import request from 'supertest';
import orders from '../src/modules/order/order.routes';
import { prisma } from '../src/config/prisma';
import { generateAccessToken } from '../src/utils/jwt.util';

jest.mock('../src/modules/notification/notification.queue', () => ({}));
jest.mock('../src/modules/order/order.invoice', () => ({}));
jest.mock('../src/config/prisma', () => ({ prisma: {
    user: { findUnique: jest.fn() }, pharmacyStaff: { findMany: jest.fn(), findFirst: jest.fn() },
    clinicalVisit: { create: jest.fn(), findMany: jest.fn() },
    platformSetting: { findUnique: jest.fn(), upsert: jest.fn() }, doctor: { findUnique: jest.fn() },
    prescription: { findUnique: jest.fn(), update: jest.fn() },
    order: { findFirst: jest.fn() }, $transaction: jest.fn(),
} }));
const db = prisma as any;
const app = express();
app.use(express.json());
app.use('/orders', orders);
const token = 'Bearer ' + generateAccessToken('staff', 'PHARMACY', 'sid');
beforeEach(() => {
    jest.resetAllMocks();
    db.user.findUnique.mockResolvedValue({ status: 'ACTIVE', role: { name: 'PHARMACY' },
        pharmacyStaff: [], receptionistDoctors: [] });
    db.pharmacyStaff.findMany.mockResolvedValue([{ pharmacy: { hasMedicineService: true } }]);
});
test('pharmacy verification requires active membership in the actual order pharmacy', async () => {
    db.order.findFirst.mockResolvedValue({ id: 'order', pharmacyId: 'shop' });
    const verify = () => request(app).patch('/orders/ORD-1/verify-prescription').set('Authorization', token);
    await verify().expect(403);
    expect(db.$transaction).not.toHaveBeenCalled();
    db.pharmacyStaff.findFirst.mockResolvedValue({ userId: 'staff' });
    db.$transaction.mockResolvedValue({ id: 'order' });
    const res = await verify().expect(200);
    expect(res.body.data.id).toBe('order');
    expect(db.pharmacyStaff.findFirst).toHaveBeenCalledWith({ where: { userId: 'staff', pharmacyId: 'shop', isActive: true } });
});

app.use('/prescriptions', prescriptions);
test('assignment checks the authenticated staff user and target facility', async () => {
    db.prescription.findUnique.mockResolvedValue({ id: 'rx', pharmacyId: 'shop' });
    const assign = () => request(app).patch('/prescriptions/rx/assign-doctor')
        .set('Authorization', token).send({ doctorName: 'Doctor' });
    await assign().expect(403);
    expect(db.pharmacyStaff.findFirst).toHaveBeenCalledWith({ where: { userId: 'staff', pharmacyId: 'shop', isActive: true } });
    expect(db.prescription.update).not.toHaveBeenCalled();
    db.pharmacyStaff.findFirst.mockResolvedValue({ userId: 'staff' });
    await assign().expect(200);
});

test.each(['deposit', 'withdrawal'])('%s authorization uses the signed-in admin password', async kind => {
    const actor = { id: 'a', role: 'SUPER_ADMIN' as const };
    const run = (password: string) => kind === 'deposit'
        ? verifyDepositTx('d', 'VERIFIED', null, actor, password)
        : reviewWithdrawalTx('w', 'PAID', 'BANK_TRANSFER', null, null, actor, password);
    const passwordHash = await bcrypt.hash('real credential', 4);
    const findUnique = jest.fn().mockResolvedValue(null);
    db.$transaction.mockImplementation((fn: any) => fn({
        user: { findUnique: async () => ({ ...actor, role: { name: actor.role }, passwordHash }) },
        cashDeposit: { findUnique }, withdrawalRequest: { findUnique },
    }));
    await expect(run('incorrect')).rejects.toThrow(/Incorrect Admin Password/);
    expect(findUnique).not.toHaveBeenCalled();
    await expect(run('real credential')).rejects.toThrow(/not found/);
    expect(findUnique).toHaveBeenCalledTimes(1);
});

app.use('/doctors', doctors);
test('doctor duty updates propagate to own chambers only', async () => {
    db.user.findUnique.mockResolvedValue({ status: 'ACTIVE', role: { name: 'DOCTOR' } });
    db.doctor.findUnique.mockResolvedValue({ id: 'doc', pharmacies: [{ id: 'chamber' }] });
    const patch = (id: string) => request(app).patch('/doctors/availability/' + id)
        .set('Authorization', 'Bearer ' + generateAccessToken('doctorUser', 'DOCTOR', 'sid')).send({ status: 'OFFLINE' });
    await patch('other').expect(403);
    const result = await patch('doctorUser').expect(200);
    expect(result.body.data.statuses.chamber.status).toBe('OFFLINE');
});

test('record ownership comes only from the session and read access is scoped', async () => {
    const url = '/doctors/records/visits';
    await request(app).get(url).set('Authorization', token).expect(403);
    db.user.findUnique.mockResolvedValue({ status: 'ACTIVE', role: { name: 'DOCTOR' } });
    const auth = 'Bearer ' + generateAccessToken('dr', 'DOCTOR', 'sid');
    db.clinicalVisit.create.mockResolvedValue({ id: 'visit' });
    await request(app).post(url).set('Authorization', auth).send({
        name: 'Patient', ownerId: 'different', vitals: {}, prescription: { medicines: [] },
    }).expect(201);
    expect(db.clinicalVisit.create.mock.calls[0][0].data.ownerId).toBe('dr');
    db.clinicalVisit.findMany.mockResolvedValue([]);
    await request(app).get(url).set('Authorization', auth).expect(200);
    expect(db.clinicalVisit.findMany.mock.calls[0][0].where).toEqual({ ownerId: 'dr' });
});

test('notifications allow self or verified admin recipients only', async () => {
    const create = createInAppNotification as jest.Mock;
    create.mockResolvedValue({ id: 'event' });
    await expect(createNotification('staff', { userId: 'other' })).rejects.toThrow(/another account/);
    expect(create).not.toHaveBeenCalled();
    await createNotification('staff', { title: 'self' });
    db.user.findUnique.mockResolvedValue({ role: { name: 'SUPER_ADMIN' } });
    await createNotification('admin', { userId: 'other' });
    expect(create.mock.calls.map(([payload]) => payload.userId)).toEqual(['staff', 'other']);
});

test('revoked access fails before the order handler', async () => {
    db.user.findUnique.mockResolvedValue(null);
    await request(app).patch('/orders/o/verify-prescription').set('Authorization', token).expect(401);
    expect(db.user.findUnique.mock.calls[0][0].where.sessions.some).toEqual({ id: 'sid', revokedAt: null });
    expect(db.order.findFirst).not.toHaveBeenCalled();
});
