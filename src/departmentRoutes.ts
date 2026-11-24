import express from 'express';
import { errorHandler } from './http';
import {
  createDepartmentHandler,
  listDepartmentsHandler,
  updateDepartmentHandler,
} from './departmentController';

const router = express.Router();

router.post('/', createDepartmentHandler);
router.get('/', listDepartmentsHandler);
router.patch('/:id', updateDepartmentHandler);

router.use(errorHandler);

export default router;
