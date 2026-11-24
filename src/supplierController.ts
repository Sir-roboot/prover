import { Request, Response } from 'express';
import { allowed, asyncRoute, requireBody, requireId } from './http';
import {
  createSupplier,
  deleteSupplier,
  findSupplier,
  listSuppliers,
  supplierFields,
  updateSupplier,
} from './supplierService';

export const createSupplierHandler = asyncRoute(async (req: Request, res: Response) => {
  requireBody(req.body);
  res.status(201).json(await createSupplier(allowed(req.body as Record<string, unknown>, supplierFields)));
});

export const listSuppliersHandler = asyncRoute(async (_req: Request, res: Response) => {
  res.json(await listSuppliers());
});

export const getSupplierHandler = asyncRoute(async (req: Request, res: Response) => {
  requireId(req.params.id);
  res.json(await findSupplier(req.params.id));
});

export const updateSupplierHandler = asyncRoute(async (req: Request, res: Response) => {
  requireBody(req.body);
  requireId(req.params.id);
  res.json(await updateSupplier(req.params.id, allowed(req.body as Record<string, unknown>, supplierFields)));
});

export const deleteSupplierHandler = asyncRoute(async (req: Request, res: Response) => {
  requireId(req.params.id);
  await deleteSupplier(req.params.id);
  res.status(204).send();
});
