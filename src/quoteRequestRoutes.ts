import express from 'express';
import { errorHandler } from './http';
import {
  comparison,
  createQuoteHandler,
  createRequest,
  getRequest,
  listRequests,
  reopen,
  select,
} from './quoteRequestController';

const router = express.Router();

router.post('/', createRequest);
router.get('/', listRequests);
router.get('/:id/comparison', comparison);
router.get('/:id', getRequest);
router.post('/:id/quotes', createQuoteHandler);
router.post('/:id/selection', select);
router.post('/:id/reopen', reopen);

router.use(errorHandler);

export default router;
