import { listVisits, addVisit } from './clinicalVisits';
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
import { clearPharmacyPublicCache } from '../pharmacy/pharmacy.routes';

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

router.get('/records/visits', authorizeRoles('DOCTOR', 'SUPER_ADMIN'), listVisits);
router.post('/records/visits', authorizeRoles('DOCTOR', 'SUPER_ADMIN'), addVisit);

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
        const doctorId = req.body?.doctorId ? String(req.body.doctorId).trim() : null;
        const allowed = new Set(['AVAILABLE', 'OFFLINE', 'IN_CONSULTATION']);
        if (!id || !allowed.has(status)) {
            return res.status(400).json({ success: false, message: 'Valid id and status (AVAILABLE, OFFLINE, IN_CONSULTATION) are required' });
        }
        const { prisma } = await import('../../config/prisma');
        const actor = (req as any).user;
        const keys = new Set([id]);
        if (actor.role === 'DOCTOR') {
            const own = await prisma.doctor.findUnique({
                where: { userId: actor.userId },
                include: { pharmacies: { where: { isActive: true } } },
            });
            keys.clear();
            keys.add(actor.userId);
            if (own) {
                keys.add(own.id);
                own.pharmacies.forEach(link => keys.add(link.id));
            }
            if (!keys.has(id) || (doctorId && !keys.has(doctorId))) return res.sendStatus(403);
        } else if (actor.role !== 'SUPER_ADMIN') {
            const link = await prisma.pharmacyDoctor.findFirst({
                where: {
                    AND: [
                        { OR: [{ id }, { doctorId: id }] },
                        { OR: [
                            { pharmacy: { staff: { some: { userId: actor.userId, isActive: true } } } },
                            { receptionists: { some: { receptionistUserId: actor.userId, isActive: true } } },
                        ] },
                    ],
                    isActive: true,
                },
                include: { doctor: true },
            });
            if (!link || (doctorId && doctorId !== id && doctorId !== link.doctorId)) return res.sendStatus(403);
            keys.add(link.doctorId);
            if (link.doctor.userId) keys.add(link.doctor.userId);
        } else if (doctorId) keys.add(doctorId);
        const existing = await prisma.platformSetting.findUnique({ where: { key: 'doctor_duty_statuses' } });
        const map: Record<string, any> =
            existing?.value && typeof existing.value === 'object' && !Array.isArray(existing.value)
                ? { ...(existing.value as Record<string, any>) }
                : {};
        const entry = { status, updatedAt: new Date().toISOString(), updatedBy: (req as any).user?.userId || null };
        keys.forEach(key => { map[key] = entry; });
        await prisma.platformSetting.upsert({
            where: { key: 'doctor_duty_statuses' },
            update: { value: map as any, updatedBy: (req as any).user?.userId || null },
            create: { key: 'doctor_duty_statuses', value: map as any, updatedBy: (req as any).user?.userId || null },
        });
        doctorPublicCache.clear();
        clearPharmacyPublicCache();
        try {
            const { getIO } = await import('../../config/socket');
            getIO()?.emit('doctor-availability:changed', { id, doctorId, status });
        } catch {}
        return res.status(200).json({ success: true, data: { id, doctorId, status, statuses: map } });
    } catch (e) { return next(e); }
});

// Single doctor profile update (Admin or linked Pharmacy/Clinic Receptionist)
router.put('/:id', authorizeRoles('SUPER_ADMIN', 'PHARMACY', 'RECEPTIONIST'), validate(updateGlobalDoctorSchema), updateGlobalDoctor);

export default router;
