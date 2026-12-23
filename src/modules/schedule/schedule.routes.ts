import { Router } from 'express';
import { authenticate, authorizeRoles } from '../../middlewares/auth.middleware';
import { validate } from '../../middlewares/validate.middleware';
import * as c from './schedule.controller';
import { listAllAssignmentsFast, bulkSyncSchedules } from './schedule.bulk';
import {
    createScheduleSchema,
    upsertExceptionSchema,
    generateSlotsSchema,
    getPharmacyDoctorParamSchema,
    listSlotsSchema,
    updateSlotStatusSchema,
} from './schedule.validation';

const router = Router();

// Public: view doctor schedules & available booking slots
router.get('/slots/:pharmacyDoctorId', validate(listSlotsSchema), c.getSlots);
router.get('/pharmacy-doctor/:pharmacyDoctorId', validate(getPharmacyDoctorParamSchema), c.getSchedules);

router.use(authenticate);

// Fast single-query assignments directory & atomic bulk schedule sync
router.get('/assignments/all', authorizeRoles('SUPER_ADMIN', 'PHARMACY', 'RECEPTIONIST'), listAllAssignmentsFast);
router.post('/bulk-sync', authorizeRoles('SUPER_ADMIN', 'PHARMACY', 'RECEPTIONIST', 'DOCTOR'), bulkSyncSchedules);

router.post('/', authorizeRoles('SUPER_ADMIN', 'PHARMACY', 'RECEPTIONIST', 'DOCTOR'), validate(createScheduleSchema), c.createSchedule);
router.post('/exceptions', authorizeRoles('SUPER_ADMIN', 'PHARMACY', 'RECEPTIONIST', 'DOCTOR'), validate(upsertExceptionSchema), c.upsertException);
router.post('/generate-slots', authorizeRoles('SUPER_ADMIN', 'PHARMACY', 'RECEPTIONIST', 'DOCTOR'), validate(generateSlotsSchema), c.generateSlots);
router.patch('/slots/:slotId/status', authorizeRoles('SUPER_ADMIN', 'PHARMACY', 'RECEPTIONIST', 'DOCTOR'), validate(updateSlotStatusSchema), c.updateSlotStatus);

router.delete('/:scheduleId', authorizeRoles('SUPER_ADMIN', 'PHARMACY', 'RECEPTIONIST', 'DOCTOR'), c.deleteSchedule);

export default router;
