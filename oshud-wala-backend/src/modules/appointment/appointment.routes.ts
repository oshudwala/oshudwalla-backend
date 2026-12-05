import { Router } from 'express';
import { authenticate, authorizeRoles } from '../../middlewares/auth.middleware';
import { validate } from '../../middlewares/validate.middleware';
import * as c from './appointment.controller';
import {
    bookAppointmentSchema,
    cancelAppointmentSchema,
    updateAppointmentStatusSchema,
    listPharmacyDoctorAppointmentsSchema,
    getQueueSchema,
    updateQueueStatusSchema,
} from './appointment.validation';

const router = Router();

router.use(authenticate);

// Real consultation sessions for one doctor at one clinic (pharmacyDoctorId)
router.get('/sessions/:pharmacyDoctorId', async (req, res, next) => {
    try {
        const { pharmacyDoctorId } = req.params;
        const from = String(req.query.from || '').slice(0, 10);
        const to = String(req.query.to || '').slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
            return res.status(400).json({ success: false, message: 'from and to must be YYYY-MM-DD' });
        }
        const { getConsultationSessions } = await import('../schedule/schedule.service');
        return res.json({ success: true, data: await getConsultationSessions(pharmacyDoctorId, from, to) });
    } catch (e) {
        return next(e);
    }
});

// Patient booking & own list
router.post('/', authorizeRoles('PATIENT'), validate(bookAppointmentSchema), c.bookAppointment);
router.get('/walk-in/lookup', authorizeRoles('SUPER_ADMIN', 'PHARMACY', 'RECEPTIONIST'), c.walkInLookup);
router.post('/walk-in/book', authorizeRoles('SUPER_ADMIN', 'PHARMACY', 'RECEPTIONIST'), c.walkInBook);
router.get('/my', authorizeRoles('PATIENT'), c.getMyAppointments);

// Live queue (all authenticated users can view; clinic staff/doctor/admin can pause/close)
router.get('/queue/:pharmacyDoctorId', validate(getQueueSchema), c.getLiveQueue);
router.patch('/queue/:pharmacyDoctorId/status', authorizeRoles('SUPER_ADMIN', 'PHARMACY', 'RECEPTIONIST', 'DOCTOR'), validate(updateQueueStatusSchema), c.updateQueueStatus);
router.post('/queue/:pharmacyDoctorId/start', authorizeRoles('SUPER_ADMIN', 'PHARMACY', 'RECEPTIONIST', 'DOCTOR'), c.startChamber);

// Unified All Appointments (filtered, paginated) & CSV Export
router.get("/", authorizeRoles("SUPER_ADMIN", "PHARMACY", "RECEPTIONIST", "DOCTOR"), c.listAllAppointments);
router.get("/export", authorizeRoles("SUPER_ADMIN", "PHARMACY", "RECEPTIONIST", "DOCTOR"), c.exportAppointmentsCsv);

// Clinic/Doctor appointment list
router.get('/pharmacy-doctor/:pharmacyDoctorId', authorizeRoles('SUPER_ADMIN', 'PHARMACY', 'RECEPTIONIST', 'DOCTOR'), validate(listPharmacyDoctorAppointmentsSchema), c.getPharmacyDoctorAppointments);

// Cancel & Status transitions
router.patch('/:id/cancel', authorizeRoles('PATIENT', 'SUPER_ADMIN', 'PHARMACY', 'RECEPTIONIST'), validate(cancelAppointmentSchema), c.cancelAppointment);
router.patch('/:id/status', authorizeRoles('SUPER_ADMIN', 'PHARMACY', 'RECEPTIONIST', 'DOCTOR'), validate(updateAppointmentStatusSchema), c.updateAppointmentStatus);

export default router;
