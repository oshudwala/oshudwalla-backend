import { Router } from 'express';
import {
    onboardDoctor,
    getDoctorsList,
    listGlobalDoctors,
    getDoctorById,
    createGlobalDoctor,
    updateGlobalDoctor,
    removeGlobalDoctor,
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
import { clearPharmacyPublicCache } from '../pharmacy/pharmacy.routes';

const router = Router();

// Lightweight 60s in-memory cache for public doctor directory & detail
const doctorPublicCache = new Map<string, { data: any; expiresAt: number }>();
export const flushDoctorPublicCache = () => doctorPublicCache.clear();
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
router.get('/availability', async (_req, res, next) => {
    try {
        const { prisma } = await import('../../config/prisma');
        const setting = await prisma.platformSetting.findUnique({ where: { key: 'doctor_duty_statuses' } });
        res.status(200).json({ success: true, data: (setting?.value as Record<string, any>) || {} });
    } catch (e) { next(e); }
});
router.get('/:id', cachePublicDoctorGet, validate(getDoctorByIdSchema), getDoctorById);

// Protected routes below
router.use(authenticate);
router.use((req, res, next) => {
    if (req.method !== 'GET') {
        doctorPublicCache.clear();
        clearPharmacyPublicCache();
    }
    next();
});

router.post('/', authorizeRoles('SUPER_ADMIN'), validate(createGlobalDoctorSchema), createGlobalDoctor);

// Pharmacy-doctor assignment (declared before '/:id')
router.get('/pharmacy/:pharmacyId', getDoctorsList);
router.post('/onboard', authorizeRoles('SUPER_ADMIN', 'PHARMACY', 'RECEPTIONIST'), validate(addDoctorSchema), onboardDoctor);
router.post('/assign', authorizeRoles('SUPER_ADMIN', 'PHARMACY', 'RECEPTIONIST'), validate(assignDoctorSchema), assignDoctor);
// Remove a doctor assignment from a clinic (hard delete if no history, else deactivate)
router.delete('/assign/:assignmentId', authorizeRoles('SUPER_ADMIN', 'PHARMACY', 'RECEPTIONIST'), async (req, res, next) => {
    try {
        const id = String(req.params.assignmentId || '').trim();
        if (!/^[0-9a-fA-F-]{36}$/.test(id)) {
            return res.status(404).json({ success: false, message: 'Assignment not found' });
        }

        const { prisma } = await import('../../config/prisma');
        const pd = await prisma.pharmacyDoctor.findUnique({
            where: { id },
            select: { id: true, pharmacyId: true, doctorId: true },
        });
        if (!pd) return res.status(404).json({ success: false, message: 'Assignment not found' });

        // Clinic owners/receptionists may only unassign doctors from their own active clinic
        if ((req as any).user?.role !== 'SUPER_ADMIN') {
            const staffLink = await prisma.pharmacyStaff.findFirst({
                where: { userId: (req as any).user?.userId, pharmacyId: pd.pharmacyId, isActive: true },
                select: { id: true },
            });
            if (!staffLink) {
                return res.status(403).json({
                    success: false,
                    message: 'You can only unassign doctors from your own clinic',
                });
            }
        }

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

        doctorPublicCache.clear();
        clearPharmacyPublicCache();

        try {
            await prisma.auditLog.create({
                data: {
                    actorId: (req as any).user?.userId,
                    actorRole: (req as any).user?.role || 'SUPER_ADMIN',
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

// Persist clinic/doctor live availability status (AVAILABLE | ON_BREAK | OFFLINE | IN_CONSULTATION)
router.patch('/availability/:id', authorizeRoles('SUPER_ADMIN', 'PHARMACY', 'RECEPTIONIST', 'DOCTOR'), async (req, res, next) => {
    try {
        const id = String(req.params.id || '').trim();
        const status = String(req.body?.status || '').toUpperCase();
        const reqScope = String(req.body?.scope || '').toUpperCase();
        const allowed = new Set(['AVAILABLE', 'OFFLINE', 'IN_CONSULTATION']);
        if (!id || !allowed.has(status)) {
            return res.status(400).json({ success: false, message: 'Valid id and status (AVAILABLE, OFFLINE, IN_CONSULTATION) are required' });
        }
        const { prisma } = await import('../../config/prisma');
        const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
        const pdRow = isUuid
            ? await prisma.pharmacyDoctor.findUnique({
                where: { id },
                select: { id: true, pharmacyId: true, doctorId: true, doctor: { select: { userId: true } } },
            })
            : null;

        const isClinicScoped = Boolean(pdRow) || reqScope === 'CLINIC';
        const existing = await prisma.platformSetting.findUnique({ where: { key: 'doctor_duty_statuses' } });
        const map: Record<string, any> =
            existing?.value && typeof existing.value === 'object' && !Array.isArray(existing.value)
                ? { ...(existing.value as Record<string, any>) }
                : {};

        const updatedBy = (req as any).user?.userId || null;
        if (isClinicScoped) {
            // Only affect this specific clinic's PharmacyDoctor assignment — never other clinics
            map[id] = {
                status,
                scope: 'CLINIC',
                pharmacyDoctorId: pdRow?.id || id,
                pharmacyId: pdRow?.pharmacyId || (req.body?.pharmacyId ? String(req.body.pharmacyId).trim() : null),
                doctorId: pdRow?.doctorId || null,
                updatedAt: new Date().toISOString(),
                updatedBy,
            };
            // Clean up any legacy unscoped global key written by older clinic toggles so other clinics stay unaffected
            if (pdRow?.doctorId && map[pdRow.doctorId] && map[pdRow.doctorId].scope !== 'GLOBAL') {
                delete map[pdRow.doctorId];
            }
            if (pdRow?.doctor?.userId && map[pdRow.doctor.userId] && map[pdRow.doctor.userId].scope !== 'GLOBAL') {
                delete map[pdRow.doctor.userId];
            }
        } else {
            map[id] = {
                status,
                scope: 'GLOBAL',
                updatedAt: new Date().toISOString(),
                updatedBy,
            };
        }

        await prisma.platformSetting.upsert({
            where: { key: 'doctor_duty_statuses' },
            update: { value: map as any, updatedBy },
            create: { key: 'doctor_duty_statuses', value: map as any, updatedBy },
        });
        doctorPublicCache.clear();
        clearPharmacyPublicCache();
        try {
            const { getIO } = await import('../../config/socket');
            getIO()?.emit('doctor-availability:changed', {
                id,
                pharmacyDoctorId: pdRow?.id || (isClinicScoped ? id : null),
                pharmacyId: pdRow?.pharmacyId || null,
                doctorId: pdRow?.doctorId || (isClinicScoped ? null : id),
                scope: isClinicScoped ? 'CLINIC' : 'GLOBAL',
                status,
            });
        } catch {}
        return res.status(200).json({
            success: true,
            data: {
                id,
                pharmacyDoctorId: pdRow?.id || (isClinicScoped ? id : null),
                pharmacyId: pdRow?.pharmacyId || null,
                doctorId: pdRow?.doctorId || null,
                scope: isClinicScoped ? 'CLINIC' : 'GLOBAL',
                status,
                statuses: map,
            },
        });
    } catch (e) { return next(e); }
});

// Single doctor profile update (Admin or linked Pharmacy/Clinic Receptionist)
router.put('/:id', authorizeRoles('SUPER_ADMIN', 'PHARMACY', 'RECEPTIONIST'), validate(updateGlobalDoctorSchema), updateGlobalDoctor);
router.delete('/:id', authorizeRoles('SUPER_ADMIN'), validate(getDoctorByIdSchema), removeGlobalDoctor);

export default router;
