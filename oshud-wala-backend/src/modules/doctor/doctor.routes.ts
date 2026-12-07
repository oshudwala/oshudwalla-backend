import { Router } from 'express';
import {
    onboardDoctor,
    getDoctorsList,
    listGlobalDoctors,
    getDoctorById,
    createGlobalDoctor,
    updateGlobalDoctor,
    assignDoctor,
    updateAssignmentStatus,
} from './doctor.controller';
import { validate } from '../../middlewares/validate.middleware';
import { autoUpload } from '../../middlewares/autoUpload.middleware';
import {
    addDoctorSchema,
    createGlobalDoctorSchema,
    updateGlobalDoctorSchema,
    getDoctorByIdSchema,
    assignDoctorSchema,
    updateAssignmentStatusSchema,
} from './doctor.validation';
import { authenticate, authorizeRoles } from '../../middlewares/auth.middleware';

const router = Router();

// Lightweight 60s in-memory cache for public doctor directory & detail
const doctorPublicCache = new Map<string, { data: any; expiresAt: number }>();
const DOCTOR_CACHE_TTL_MS = 60_000;

const cachePublicDoctorGet = (req: any, res: any, next: any) => {
    const key = req.originalUrl;
    const hit = doctorPublicCache.get(key);
    if (hit && hit.expiresAt > Date.now()) {
        res.setHeader('X-Cache', 'HIT');
        res.setHeader('Cache-Control', 'public, max-age=60');
        return res.status(200).json(hit.data);
    }
    const origJson = res.json.bind(res);
    res.json = (body: any) => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
            doctorPublicCache.set(key, { data: body, expiresAt: Date.now() + DOCTOR_CACHE_TTL_MS });
            res.setHeader('Cache-Control', 'public, max-age=60');
        }
        return origJson(body);
    };
    next();
};

const clearDoctorPublicCache = (_req: any, _res: any, next: any) => {
    doctorPublicCache.clear();
    next();
};


// Public global doctor directory & doctor details
router.get('/', cachePublicDoctorGet, listGlobalDoctors);
router.get('/:id', cachePublicDoctorGet, validate(getDoctorByIdSchema), getDoctorById);

// Protected routes below
router.use(authenticate);
router.use((req, res, next) => { if (req.method !== 'GET') doctorPublicCache.clear(); next(); });

router.post('/', authorizeRoles('SUPER_ADMIN'), validate(createGlobalDoctorSchema), createGlobalDoctor);

// Pharmacy-doctor assignment (declared before '/:id')
router.get('/pharmacy/:pharmacyId', getDoctorsList);
router.post('/onboard', authorizeRoles('SUPER_ADMIN', 'PHARMACY', 'RECEPTIONIST'), validate(addDoctorSchema), onboardDoctor);
router.post('/assign', authorizeRoles('SUPER_ADMIN', 'PHARMACY', 'RECEPTIONIST'), validate(assignDoctorSchema), assignDoctor);
// Super Admin: remove a doctor from a clinic (hard delete if no history, else deactivate)
router.delete('/assign/:assignmentId', authorizeRoles('SUPER_ADMIN'), async (req, res, next) => {
    try {
        const id = req.params.assignmentId;
        const { prisma } = await import('../../config/prisma');
        const pd = await prisma.pharmacyDoctor.findUnique({
            where: { id },
            select: { id: true, pharmacyId: true, doctorId: true },
        });
        if (!pd) return res.status(404).json({ success: false, message: 'Assignment not found' });

        const apptCount = await prisma.appointment.count({ where: { pharmacyDoctorId: id } });
        let mode: 'DELETED' | 'DEACTIVATED' = 'DEACTIVATED';

        if (apptCount === 0) {
            try {
                await prisma.$transaction(async (tx) => {
                    await tx.pharmacyStaff.updateMany({ where: { licenseNo: id }, data: { licenseNo: null } });
                    await tx.pharmacyDoctor.delete({ where: { id } });
                });
                mode = 'DELETED';
            } catch (e) {
                console.warn('[Assignment hard delete blocked, deactivating instead]:', (e as any)?.message);
            }
        }

        if (mode === 'DEACTIVATED') {
            await prisma.$transaction(async (tx) => {
                await tx.pharmacyDoctor.update({ where: { id }, data: { isActive: false } });
                await tx.doctorSchedule.updateMany({ where: { pharmacyDoctorId: id }, data: { isActive: false } });
            });
        }

        try {
            await prisma.auditLog.create({
                data: {
                    actorId: (req as any).user?.userId,
                    actorRole: 'SUPER_ADMIN',
                    action: 'DOCTOR_ASSIGNMENT_REMOVED',
                    entityType: 'PharmacyDoctor',
                    entityId: id,
                    after: { mode, appointmentCount: apptCount } as any,
                },
            });
        } catch { /* audit is best-effort */ }

        try {
            const { getIO } = await import('../../config/socket');
            getIO()?.emit('doctor-assignment:changed', {
                action: mode, pharmacyDoctorId: id, pharmacyId: pd.pharmacyId, doctorId: pd.doctorId,
            });
        } catch { /* socket is best-effort */ }

        return res.json({ success: true, data: { id, mode, appointmentCount: apptCount } });
    } catch (e) {
        return next(e);
    }
});

router.patch('/assign/:assignmentId/status', authorizeRoles('SUPER_ADMIN', 'PHARMACY', 'RECEPTIONIST'), validate(updateAssignmentStatusSchema), updateAssignmentStatus);

// Single doctor profile update (Admin or linked Pharmacy/Clinic Receptionist)
router.put('/:id', authorizeRoles('SUPER_ADMIN', 'PHARMACY', 'RECEPTIONIST'), validate(updateGlobalDoctorSchema), updateGlobalDoctor);

export default router;
