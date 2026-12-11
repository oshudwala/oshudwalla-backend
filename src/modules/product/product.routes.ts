import { autoUpload } from '../../middlewares/autoUpload.middleware';
import { Router } from 'express';
import { authenticate, authorizeRoles } from '../../middlewares/auth.middleware';
import { validate } from '../../middlewares/validate.middleware';
import * as c from './product.controller';
import { createProductSchema, updateProductSchema, listProductsSchema, getProductSchema } from './product.validation';

const router = Router();

router.get('/', validate(listProductsSchema), c.listProducts);
router.get('/:id', validate(getProductSchema), c.getProduct);
router.post('/', authenticate, authorizeRoles('SUPER_ADMIN'), autoUpload({ folder: 'product', targetBodyKey: 'imageUrl', nameFromBody: 'name' }), validate(createProductSchema), c.createProduct);
router.put('/:id', authenticate, authorizeRoles('SUPER_ADMIN'), autoUpload({ folder: 'product', targetBodyKey: 'imageUrl', nameFromBody: 'name' }), validate(updateProductSchema), c.updateProduct);

router.delete('/:id', authenticate, authorizeRoles('SUPER_ADMIN'), c.deleteProduct);

export default router;
