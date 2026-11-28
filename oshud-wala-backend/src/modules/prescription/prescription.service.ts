import { PrescriptionStatus, RoleName } from '@prisma/client';
import { ApiError } from '../../utils/apiError';
import * as repo from './prescription.repository';
import { PRESCRIPTION_CLEANUP_DELAY_MS, schedulePrescriptionImageCleanup } from './prescription.cleanup';
import { enqueueNotification, notifyPharmacyAndAdmins } from '../notification/notification.queue';

type Actor = { id: string; role: RoleName };

export const submitPrescription = async (body: any, actor: Actor) => {
    try {
        let targetPharmacyId = body.pharmacyId || null;
        if (targetPharmacyId) {
            const ph = await repo.findPharmacyById(targetPharmacyId);
            if (!ph || ph.status !== 'ACTIVE') targetPharmacyId = null;
        }
        if (!targetPharmacyId) {
            const primary = await repo.findPrimaryMedicinePharmacy();
            if (!primary) throw new ApiError(400, 'No active Primary Pharmacy configured');
            targetPharmacyId = primary.id;
        }

        const expiresAt = new Date(Date.now() + PRESCRIPTION_CLEANUP_DELAY_MS);

        // Step 1: Save to PostgreSQL first (with Cloudinary file links)
        const created = await repo.createPrescriptionTx(
            actor.id,
            targetPharmacyId,
            body.doctorName ? String(body.doctorName).trim() : null,
            body.patientNote ? String(body.patientNote).trim() : (body.notes ? String(body.notes).trim() : null),
            body.files,
            expiresAt,
            actor
        );

        // Step 2: Schedule Cloudinary photo auto-deletion after 48 hours (non-blocking)
        void schedulePrescriptionImageCleanup(
            created.id,
            body.files.map((f: any) => f.storageKey)
        );

        // Step 3: DB save confirmed -> Notify Pharmacy/Clinic + Super Admin (with Cloudinary link)
        const firstFileUrl = body.files?.[0]?.url || body.files?.[0]?.fileUrl || null;

        void notifyPharmacyAndAdmins(targetPharmacyId, {
            category: 'PRESCRIPTION',
            eventType: 'PRESCRIPTION_SUBMITTED',
            title: `New Prescription Uploaded (#${created.prescriptionNumber})`,
            body: `Patient submitted prescription #${created.prescriptionNumber} for pharmacist audit & verification.`,
            data: {
                prescriptionId: created.id,
                prescriptionNumber: created.prescriptionNumber,
                imageUrl: firstFileUrl,
                link: '/pharmacy/prescriptions',
            },
            priority: 'HIGH',
        }).catch((err) => console.warn('submitPrescription notification warning:', err));

        return created;
    } catch (err: any) {
        // If DB save or submission fails -> Notify Patient immediately
        if (actor?.id) {
            void enqueueNotification({
                userId: actor.id,
                category: 'PRESCRIPTION',
                eventType: 'PRESCRIPTION_UPLOAD_FAILED',
                title: 'Prescription Upload Failed',
                body: err?.message
                    ? `Your prescription could not be uploaded: ${err.message}. Please try again.`
                    : 'Your prescription could not be uploaded due to a technical issue. Please try again.',
                data: {
                    status: 'FAILED',
                    link: '/prescriptions',
                },
                priority: 'HIGH',
            }).catch((notifErr) => console.warn('submitPrescription failure-notification warning:', notifErr));
        }

        throw err;
    }
};

export const getMyPrescriptions = async (patientId: string) => {
    return await repo.listPatientPrescriptions(patientId);
};

export const getPharmacyPrescriptions = async (pharmacyId: string, actor: Actor) => {
    const primary = await repo.findPrimaryMedicinePharmacy();
    if (primary && primary.id !== pharmacyId && actor.role !== 'SUPER_ADMIN') {
        return [];
    }
    if (actor.role !== 'SUPER_ADMIN') {
        const link = await repo.findActiveOwnerLink(actor.id, pharmacyId);
        if (!link) throw new ApiError(403, 'You can only view prescriptions for your own pharmacy');
    }
    return await repo.listPharmacyPrescriptions(pharmacyId);
};

export const getPharmacyPrescriptionsForCurrentUser = async (actor: Actor) => {
    const primary = await repo.findPrimaryMedicinePharmacy();

    if (actor.role === 'SUPER_ADMIN') {
        return await repo.listAllPrescriptions();
    }

    const staff = await repo.findStaffPharmacyByUserId(actor.id);
    const pharmacyId = staff?.pharmacyId;

    if (pharmacyId) {
        return await repo.listPharmacyPrescriptions(pharmacyId);
    }

    if (primary) {
        return await repo.listPharmacyPrescriptions(primary.id);
    }

    return [];
};

export const reviewPrescription = async (
    id: string,
    status: PrescriptionStatus,
    rejectionReason: string | null | undefined,
    actor: Actor
) => {
    const existing = await repo.findPrescriptionById(id);
    if (!existing) throw new ApiError(404, 'Prescription not found');

    if (actor.role !== 'SUPER_ADMIN') {
        if (!existing.pharmacyId) throw new ApiError(403, 'Forbidden');
        const link = await repo.findActiveOwnerLink(actor.id, existing.pharmacyId);
        if (!link) throw new ApiError(403, 'You can only review prescriptions for your own pharmacy');
    }

    if (existing.status === 'VERIFIED' || existing.status === 'REJECTED' || existing.status === 'CANCELLED') {
        throw new ApiError(400, `Prescription is already ${existing.status}`);
    }

    const cleanReason = rejectionReason ? String(rejectionReason).trim() : null;
    const reviewed = await repo.reviewPrescriptionTx(existing, status, cleanReason, actor);

    // Notify Patient about Prescription Verification / Rejection (non-blocking)
    if (existing.patientId) {
        const isVerified = status === 'VERIFIED';
        void enqueueNotification({
            userId: existing.patientId,
            category: 'PRESCRIPTION',
            eventType: `PRESCRIPTION_${status}`,
            title: isVerified
                ? `Prescription Approved #${existing.prescriptionNumber}`
                : `Prescription Rejected #${existing.prescriptionNumber}`,
            body: isVerified
                ? 'Your prescription has been verified by the pharmacist. You can now proceed with your medicine order.'
                : cleanReason
                  ? `Your prescription was not approved: ${cleanReason}`
                  : `Your prescription status has been updated to ${status}.`,
            data: {
                prescriptionId: existing.id,
                prescriptionNumber: existing.prescriptionNumber,
                status,
                link: '/prescriptions',
            },
            priority: 'HIGH',
        }).catch((err) => console.warn('reviewPrescription notification warning:', err));
    }

    return reviewed;
};