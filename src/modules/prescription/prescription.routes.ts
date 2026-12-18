import { Router } from 'express';
import { authenticate, authorizeRoles, requireFacilityAccess } from '../../middlewares/auth.middleware';
import { validate } from '../../middlewares/validate.middleware';
import { autoUploadPrescriptionFiles } from '../../middlewares/autoUpload.middleware';
import * as c from './prescription.controller';
import { createPrescriptionSchema, reviewPrescriptionSchema, pharmacyParamSchema } from './prescription.validation';

const router = Router();

router.use(authenticate);

router.post('/', authorizeRoles('PATIENT'), autoUploadPrescriptionFiles(), validate(createPrescriptionSchema), c.submitPrescription);
router.post('/upload', authorizeRoles('PATIENT'), autoUploadPrescriptionFiles(), validate(createPrescriptionSchema), c.submitPrescription);
router.get('/', authorizeRoles('SUPER_ADMIN', 'PHARMACY', 'RECEPTIONIST', 'DOCTOR'), requireFacilityAccess('PHARMACY'), c.getPharmacyPrescriptionsForCurrentUser);
router.get('/my', authorizeRoles('PATIENT'), c.getMyPrescriptions);
router.get('/pharmacy/:pharmacyId', authorizeRoles('SUPER_ADMIN', 'PHARMACY', 'RECEPTIONIST', 'DOCTOR'), requireFacilityAccess('PHARMACY'), validate(pharmacyParamSchema), c.getPharmacyPrescriptions);
router.patch('/:id/review', authorizeRoles('SUPER_ADMIN', 'PHARMACY', 'RECEPTIONIST', 'DOCTOR'), requireFacilityAccess('PHARMACY'), validate(reviewPrescriptionSchema), c.reviewPrescription);
router.patch('/:id/assign-doctor', authorizeRoles('SUPER_ADMIN', 'PHARMACY', 'RECEPTIONIST'), async (req: any, res: any) => {
  try {
    const { prisma } = await import("../../config/prisma");
    const { doctorId, doctorName, pharmacyDoctorId, note } = req.body || {};
    const rx = await prisma.prescription.findUnique({ where: { id: req.params.id } });
    if (!rx) return res.status(404).json({ success: false, message: "Prescription not found" });
    if (req.user?.role !== "SUPER_ADMIN") {
      if (!req.user?.userId || !rx.pharmacyId) return res.status(403).json({ success: false, message: "Forbidden" });
      const staffLink = await prisma.pharmacyStaff.findFirst({
        where: { userId: req.user.userId, pharmacyId: rx.pharmacyId, isActive: true },
      });
      if (!staffLink) {
        return res.status(403).json({ success: false, message: "You can only manage prescriptions for your own pharmacy" });
      }
    }
    let resolvedDoctorName = doctorName || rx.doctorName;
    if (doctorId && !resolvedDoctorName) {
      const doc = await prisma.doctor.findUnique({ where: { id: doctorId }, select: { fullName: true } });
      if (doc?.fullName) resolvedDoctorName = doc.fullName;
    }
    const cleanNote = (rx.patientNote || "").replace(/\[meta:[^\]]+\]/g, "").trim();
    const metaTag = `[meta:doctorId=${doctorId || ""}|pdId=${pharmacyDoctorId || ""}]`;
    const updated = await prisma.prescription.update({
      where: { id: rx.id, pharmacyId: rx.pharmacyId },
      data: {
        doctorName: resolvedDoctorName || null,
        patientNote: [cleanNote, note, metaTag].filter(Boolean).join(" ").trim(),
      },
    });
    return res.status(200).json({ statusCode: 200, success: true, data: { ...updated, assignedDoctorId: doctorId || null, assignedPharmacyDoctorId: pharmacyDoctorId || null }, message: "Prescription assigned to doctor" });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err?.message || "Failed to assign doctor" });
  }
});

export default router;
