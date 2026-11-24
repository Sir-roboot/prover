import express from 'express';
import { errorHandler } from './http';
import {
  createProductHandler,
  deleteProductHandler,
  getProductHandler,
  listProductsHandler,
  productPriceHandler,
  updateProductHandler,
} from './productController';

const router = express.Router();

router.post('/', createProductHandler);
router.get('/', listProductsHandler);
router.get('/:id/price', productPriceHandler);
router.get('/:id', getProductHandler);
router.patch('/:id', updateProductHandler);
router.delete('/:id', deleteProductHandler);

router.use(errorHandler);

export default router;
