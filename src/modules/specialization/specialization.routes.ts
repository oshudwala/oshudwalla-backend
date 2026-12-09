import { Router } from 'express';
import { createSpecialization, getSpecializations } from './specialization.controller';
import { validate } from '../../middlewares/validate.middleware';
import { createSpecializationSchema } from './specialization.validation';
import { authenticate, authorizeRoles } from '../../middlewares/auth.middleware';

const router = Router();

// Dropdown-e dekhanor jonno shobai fetch korte parbe
router.get('/', authenticate, getSpecializations);

// Admin, Pharmacy & Receptionist can add custom specializations if needed
router.post('/', authenticate, authorizeRoles('SUPER_ADMIN', 'PHARMACY', 'RECEPTIONIST'), validate(createSpecializationSchema), createSpecialization);

export default router;