import express from 'express';
import { errorHandler } from './http';
import {
  closeDraftHandler,
  confirmDraftHandler,
  createOfferHandler,
  getDraftHandler,
  listOffersHandler,
  ordersHandler,
  reopenDraftHandler,
  saveDraftHandler,
} from './purchaseFlowController';

const router = express.Router();

// Flujo nuevo de compra por producto. Los endpoints anteriores se conservan en
// quoteRequestRoutes y no se usan aquí.
router.post('/:id/offers', createOfferHandler);
router.get('/:id/offers', listOffersHandler);
router.put('/:id/draft', saveDraftHandler);
router.get('/:id/draft', getDraftHandler);
router.post('/:id/draft/confirm', confirmDraftHandler);
router.post('/:id/draft/close', closeDraftHandler);
router.post('/:id/draft/reopen', reopenDraftHandler);
router.get('/:id/orders', ordersHandler);

router.use(errorHandler);

export default router;
