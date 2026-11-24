import express from 'express';
import { errorHandler } from './http';
import {
  createSupplierHandler,
  deleteSupplierHandler,
  getSupplierHandler,
  listSuppliersHandler,
  updateSupplierHandler,
} from './supplierController';

const router = express.Router();

router.post('/', createSupplierHandler);
router.get('/', listSuppliersHandler);
router.get('/:id', getSupplierHandler);
router.patch('/:id', updateSupplierHandler);
router.delete('/:id', deleteSupplierHandler);

router.use(errorHandler);

export default router;
