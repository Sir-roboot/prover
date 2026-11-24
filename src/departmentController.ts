import { Request, Response } from 'express';
import { allowed, asyncRoute, requireBody, requireId } from './http';
import {
  createDepartment,
  departmentFields,
  listDepartments,
  updateDepartment,
} from './departmentService';

export const createDepartmentHandler = asyncRoute(async (req: Request, res: Response) => {
  requireBody(req.body);
  res.status(201).json(await createDepartment(allowed(req.body as Record<string, unknown>, departmentFields)));
});

export const listDepartmentsHandler = asyncRoute(async (_req: Request, res: Response) => {
  res.json(await listDepartments());
});

export const updateDepartmentHandler = asyncRoute(async (req: Request, res: Response) => {
  requireBody(req.body);
  requireId(req.params.id);
  res.json(await updateDepartment(req.params.id, allowed(req.body as Record<string, unknown>, departmentFields)));
});
