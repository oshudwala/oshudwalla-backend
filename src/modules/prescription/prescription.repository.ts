import crypto from 'crypto';
import { PrescriptionStatus, RoleName } from '@prisma/client';
import { prisma } from '../../config/prisma';

type Actor = { id: string; role: RoleName };

let columnEnsured = false;
export const ensurePrescriptionAddressColumn = async (db: any = prisma) => {
    if (columnEnsured) return;
    try {
        await db.$executeRawUnsafe(
            'ALTER TABLE prescriptions ADD COLUMN IF NOT EXISTS "deliveryAddress" JSONB'
        );
        columnEnsured = true;
    } catch {
        // Ignore if permissions prevent DDL; column may already exist via schema push
    }
};

export const savePrescriptionAddressTx = async (
    tx: any,
    prescriptionId: string,
    deliveryAddress: Record<string, any> | null | undefined
) => {
    if (!deliveryAddress || Object.keys(deliveryAddress).length === 0) return;
    await ensurePrescriptionAddressColumn(tx);
    await tx.$executeRaw`
        UPDATE prescriptions
        SET "deliveryAddress" = ${JSON.stringify(deliveryAddress)}::jsonb
        WHERE id = ${prescriptionId}::uuid
    `;
};

export const hydratePrescriptionAddresses = async <T extends Record<string, any>>(
    rows: T[]
): Promise<Array<T & { deliveryAddress?: any }>> => {
    const ids = Array.from(new Set(rows.map((r) => r?.id).filter((id): id is string => Boolean(id))));
    if (ids.length === 0) return rows;

    await ensurePrescriptionAddressColumn();
    try {
        const extraRows = await prisma.$queryRaw<Array<{ id: string; deliveryAddress: any }>>`
            SELECT id::text AS id, "deliveryAddress"
            FROM prescriptions
            WHERE id::text = ANY(${ids})
        `;
        const byId = new Map(extraRows.map((r) => [r.id, r.deliveryAddress]));
        return rows.map((r) => {
            if (!r?.id) return r;
            return {
                ...r,
                deliveryAddress: byId.get(r.id) ?? r.deliveryAddress ?? null,
            };
        });
    } catch {
        return rows;
    }
};

export const findUserSummary = (id: string) =>
    prisma.user.findUnique({ where: { id }, select: { id: true, fullName: true, phone: true } });

export const findPharmacyById = (id: string) => prisma.pharmacy.findUnique({ where: { id } });

export const findPrimaryMedicinePharmacy = async () => {
    const primary = await prisma.pharmacy.findFirst({
        where: { isPrimary: true, status: 'ACTIVE' },
    });
    if (primary) return primary;
    const medicinePh = await prisma.pharmacy.findFirst({
        where: { status: 'ACTIVE', hasMedicineService: true },
    });
    if (medicinePh) return medicinePh;
    return await prisma.pharmacy.findFirst({
        where: { status: 'ACTIVE' },
    });
};

export const findStaffPharmacyByUserId = (userId: string) =>
    prisma.pharmacyStaff.findFirst({
        where: { userId },
        select: { pharmacyId: true, isActive: true },
        orderBy: { createdAt: 'desc' },
    });

export const listAllPrescriptions = async () => {
    const rows = await prisma.prescription.findMany({
        orderBy: { createdAt: 'desc' },
        include: {
            files: true,
            patient: { select: { id: true, fullName: true, phone: true } },
            pharmacy: { select: { id: true, name: true } },
        },
    });
    return await hydratePrescriptionAddresses(rows);
};

export const findActiveOwnerLink = (userId: string, pharmacyId: string) =>
    prisma.pharmacyStaff.findFirst({ where: { userId, pharmacyId, isActive: true } });

export const findPrescriptionById = async (id: string) => {
    const row = await prisma.prescription.findUnique({
        where: { id },
        include: { files: true, pharmacy: { select: { id: true, name: true } } },
    });
    if (!row) return null;
    const [hydrated] = await hydratePrescriptionAddresses([row]);
    return hydrated;
};

export const createPrescriptionTx = (
    patientId: string,
    pharmacyId: string,
    doctorName: string | null,
    patientNote: string | null,
    files: any[],
    expiresAt: Date,
    actor: Actor,
    deliveryAddress: Record<string, any> | null = null
) =>
    prisma.$transaction(
        async (tx) => {
            const prescriptionNumber = `RX-${Date.now()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
            const created = await tx.prescription.create({
                data: {
                    prescriptionNumber,
                    patientId,
                    pharmacyId,
                    status: 'SUBMITTED',
                    doctorName,
                    patientNote,
                    expiresAt,
                    files: { create: files },
                    history: {
                        create: {
                            fromStatus: null,
                            toStatus: 'SUBMITTED',
                            actorId: actor.id,
                        },
                    },
                },
                include: { files: true, pharmacy: { select: { id: true, name: true } } },
            });

            if (deliveryAddress) {
                await savePrescriptionAddressTx(tx, created.id, deliveryAddress);
            }

            await tx.auditLog.create({
                data: {
                    actorId: actor.id,
                    actorRole: actor.role,
                    action: 'PRESCRIPTION_SUBMITTED',
                    entityType: 'Prescription',
                    entityId: created.id,
                    after: {
                        prescriptionNumber: created.prescriptionNumber,
                        pharmacyId,
                        expiresAt,
                        deliveryAddress,
                    } as any,
                },
            });

            return { ...created, deliveryAddress };
        },
        { maxWait: 10000, timeout: 30000 }
    );

export const listPatientPrescriptions = async (patientId: string) => {
    const rows = await prisma.prescription.findMany({
        where: { patientId },
        orderBy: { createdAt: 'desc' },
        include: { files: true, pharmacy: { select: { id: true, name: true } } },
    });
    return await hydratePrescriptionAddresses(rows);
};

export const listPharmacyPrescriptions = async (pharmacyId: string) => {
    const rows = await prisma.prescription.findMany({
        where: { pharmacyId },
        orderBy: { createdAt: 'desc' },
        include: {
            files: true,
            patient: { select: { id: true, fullName: true, phone: true } },
            pharmacy: { select: { id: true, name: true } },
        },
    });
    return await hydratePrescriptionAddresses(rows);
};

export const reviewPrescriptionTx = (
    prescription: any,
    status: PrescriptionStatus,
    rejectionReason: string | null,
    actor: Actor
) =>
    prisma.$transaction(
        async (tx) => {
            const updated = await tx.prescription.update({
                where: { id: prescription.id },
                data: {
                    status,
                    rejectionReason: status === 'REJECTED' || status === 'CANCELLED' ? rejectionReason : null,
                    verifiedById: actor.id,
                    verifiedAt: status === 'VERIFIED' ? new Date() : null,
                    expiresAt:
                        status === 'VERIFIED'
                            ? new Date(Date.now() + 3 * 24 * 60 * 60 * 1000)
                            : status === 'REJECTED' || status === 'CANCELLED'
                              ? new Date(Date.now() + 24 * 60 * 60 * 1000)
                              : null,
                },
                include: { files: true },
            });

            await tx.prescriptionStatusHistory.create({
                data: {
                    prescriptionId: prescription.id,
                    fromStatus: prescription.status,
                    toStatus: status,
                    actorId: actor.id,
                    reason: rejectionReason,
                },
            });

            await tx.auditLog.create({
                data: {
                    actorId: actor.id,
                    actorRole: actor.role,
                    action: status === 'VERIFIED' ? 'PRESCRIPTION_VERIFIED' : 'PRESCRIPTION_REJECTED',
                    entityType: 'Prescription',
                    entityId: prescription.id,
                    before: { status: prescription.status } as any,
                    after: { status: updated.status, rejectionReason } as any,
                },
            });

            return updated;
        },
        { maxWait: 10000, timeout: 30000 }
    );
