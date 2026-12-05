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
router.post('/admin-create', authorizeRoles('SUPER_ADMIN'), autoUpload({ folder: 'pharmacies', targetBodyKey: 'logoUrl', nameFromBody: 'name' }), validate(createPharmacySchema), createNewPharmacy);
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
router.patch('/:id/receptionists/:staffId/status', authorizeRoles('SUPER_ADMIN', 'PHARMACY', 'RECEPTIONIST'), validate(updateReceptionistStatusSchema), updateReceptionistStatus);
router.patch('/:id/receptionists/:staffId/assign-doctor', authorizeRoles('SUPER_ADMIN', 'PHARMACY', 'RECEPTIONIST'), assignReceptionistDoctor);
router.patch('/:id/receptionists/:staffId/password', authorizeRoles('SUPER_ADMIN', 'PHARMACY', 'RECEPTIONIST'), changeReceptionistPassword);
router.delete('/:id/receptionists/:staffId', authorizeRoles('SUPER_ADMIN', 'PHARMACY', 'RECEPTIONIST'), deleteReceptionist);
router.put('/:id', authorizeRoles('SUPER_ADMIN', 'PHARMACY'), autoUpload({ folder: 'pharmacies', targetBodyKey: 'logoUrl', nameFromBody: 'name' }), validate(updatePharmacySchema), updatePharmacyProfile);

export default router;