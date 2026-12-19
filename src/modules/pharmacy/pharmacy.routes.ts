import { Router } from 'express';
import {
    createNewPharmacy,
    makePharmacyPrimary,
    getPharmacies,
    getPrimaryPharmacy,
    getPharmacyById,
    getMyPharmacies,
    updatePharmacyProfile,
    adminUpdatePharmacy,
    updatePharmacyMedia,
    updatePharmacyServices,
    getPharmacyHours,
    updatePharmacyHours,
    addPharmacyHoliday,
    removePharmacyHoliday,
    createReceptionist,
    getReceptionists,
    updateReceptionistStatus,
    assignReceptionistDoctor,
    changeReceptionistPassword,
    deleteReceptionist,
    deletePharmacy,
} from './pharmacy.controller';
import { validate } from '../../middlewares/validate.middleware';
import { autoUpload } from '../../middlewares/autoUpload.middleware';
import {
    createPharmacySchema,
    updatePharmacySchema,
    adminUpdatePharmacySchema,
    updatePharmacyMediaSchema,
    updatePharmacyServicesSchema,
    getPharmacyHoursSchema,
    updatePharmacyHoursSchema,
    addPharmacyHolidaySchema,
    removePharmacyHolidaySchema,
    createReceptionistSchema,
    listReceptionistsSchema,
    updateReceptionistStatusSchema,
} from './pharmacy.validation';
import { authenticate, authorizeRoles } from '../../middlewares/auth.middleware';

const router = Router();

const pharmacyPublicCache = new Map<string, { data: any; expiresAt: number }>();
const PHARMACY_CACHE_TTL_MS = 60_000;

export const clearPharmacyPublicCache = () => {
    pharmacyPublicCache.clear();
};

router.use((req: any, res: any, next: any) => {
    if (req.method !== 'GET') {
        pharmacyPublicCache.clear();
        return next();
    }
    const isPublicListOrDetail =
        req.path === '/' ||
        /^\/[0-9a-fA-F-]{8,}$/.test(req.path);
    const bypassCache = Boolean(
        req.query?._t ||
        req.query?.nocache ||
        String(req.headers['cache-control'] || '').toLowerCase().includes('no-cache')
    );
    if (!isPublicListOrDetail || bypassCache) return next();

    const key = req.originalUrl;
    const hit = pharmacyPublicCache.get(key);
    if (hit && hit.expiresAt > Date.now()) {
        res.setHeader('X-Cache', 'HIT');
        res.setHeader('Cache-Control', 'no-cache');
        return res.status(200).json(hit.data);
    }
    const origJson = res.json.bind(res);
    res.json = (body: any) => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
            pharmacyPublicCache.set(key, { data: body, expiresAt: Date.now() + PHARMACY_CACHE_TTL_MS });
            res.setHeader('Cache-Control', 'no-cache');
        }
        return origJson(body);
    };
    next();
});


// Public routes
router.get('/', getPharmacies);
router.get('/primary', getPrimaryPharmacy);

// Protected /my route MUST be BEFORE '/:id' so Express doesn't treat "my" as a UUID
router.get('/my', authenticate, authorizeRoles('PHARMACY', 'RECEPTIONIST'), getMyPharmacies);

// Public dynamic ID routes
router.get('/:id/hours', validate(getPharmacyHoursSchema), getPharmacyHours);
router.get('/:id', getPharmacyById);

// Protected routes below
router.use(authenticate);

// SUPER_ADMIN ONLY ROUTES
router.post('/admin-create', authorizeRoles('SUPER_ADMIN'), autoUpload({ folder: 'pharmacy', targetBodyKey: 'logoUrl', nameFromBody: 'name' }), validate(createPharmacySchema), createNewPharmacy);
router.put('/admin-primary/:id', authorizeRoles('SUPER_ADMIN'), makePharmacyPrimary);
router.patch('/:id/primary', authorizeRoles('SUPER_ADMIN'), makePharmacyPrimary);
router.put('/admin-update/:id', authorizeRoles('SUPER_ADMIN'), validate(adminUpdatePharmacySchema), adminUpdatePharmacy);
router.delete('/admin-delete/:id', authorizeRoles('SUPER_ADMIN'), deletePharmacy);
router.delete('/:id', authorizeRoles('SUPER_ADMIN'), deletePharmacy);

// SUPER_ADMIN or PHARMACY owner
router.put('/:id/media', authorizeRoles('SUPER_ADMIN', 'PHARMACY'), validate(updatePharmacyMediaSchema), updatePharmacyMedia);
router.put('/:id/services', authorizeRoles('SUPER_ADMIN'), validate(updatePharmacyServicesSchema), updatePharmacyServices);
router.put('/:id/hours', authorizeRoles('SUPER_ADMIN', 'PHARMACY'), validate(updatePharmacyHoursSchema), updatePharmacyHours);
router.post('/:id/holidays', authorizeRoles('SUPER_ADMIN', 'PHARMACY'), validate(addPharmacyHolidaySchema), addPharmacyHoliday);
router.delete('/:id/holidays/:holidayId', authorizeRoles('SUPER_ADMIN', 'PHARMACY'), validate(removePharmacyHolidaySchema), removePharmacyHoliday);
router.post('/:id/receptionists', authorizeRoles('SUPER_ADMIN', 'PHARMACY', 'RECEPTIONIST'), validate(createReceptionistSchema), createReceptionist);
router.get('/:id/receptionists', authorizeRoles('SUPER_ADMIN', 'PHARMACY', 'RECEPTIONIST'), validate(listReceptionistsSchema), getReceptionists);
router.patch('/:id/receptionists/:staffId/status', authorizeRoles('SUPER_ADMIN'), validate(updateReceptionistStatusSchema), updateReceptionistStatus);
router.patch('/:id/receptionists/:staffId/assign-doctor', authorizeRoles('SUPER_ADMIN', 'PHARMACY', 'RECEPTIONIST'), assignReceptionistDoctor);
router.patch('/:id/receptionists/:staffId/password', authorizeRoles('SUPER_ADMIN', 'PHARMACY', 'RECEPTIONIST'), changeReceptionistPassword);
router.delete('/:id/receptionists/:staffId', authorizeRoles('SUPER_ADMIN', 'PHARMACY', 'RECEPTIONIST'), deleteReceptionist);
router.put('/:id', authorizeRoles('SUPER_ADMIN', 'PHARMACY'), autoUpload({ folder: 'pharmacy', targetBodyKey: 'logoUrl', nameFromBody: 'name' }), validate(updatePharmacySchema), updatePharmacyProfile);

export default router;