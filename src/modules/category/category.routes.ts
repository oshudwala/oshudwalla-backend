import { autoUpload } from '../../middlewares/autoUpload.middleware';
import { Router } from 'express';
import { authenticate, authorizeRoles } from '../../middlewares/auth.middleware';
import { validate } from '../../middlewares/validate.middleware';
import * as c from './category.controller';
import { createCategorySchema, updateCategorySchema } from './category.validation';

const router = Router();

router.get('/', c.listCategories);
router.get('/items', c.getCategoryItems);
router.post('/items', authenticate, authorizeRoles('SUPER_ADMIN'), c.saveCategoryItems);
router.post('/', authenticate, authorizeRoles('SUPER_ADMIN'), autoUpload({ folder: 'category', targetBodyKey: 'imageUrl', nameFromBody: 'name' }), validate(createCategorySchema), c.createCategory);
router.put('/:id', authenticate, authorizeRoles('SUPER_ADMIN'), autoUpload({ folder: 'category', targetBodyKey: 'imageUrl', nameFromBody: 'name' }), validate(updateCategorySchema), c.updateCategory);
router.delete('/:id', authenticate, authorizeRoles('SUPER_ADMIN'), c.deleteCategory);

export default router;
