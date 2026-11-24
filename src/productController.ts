import { Request, Response } from 'express';
import { allowed, asyncRoute, httpError, requireBody, requireId } from './http';
import {
  createProduct,
  deleteProduct,
  findProduct,
  listProducts,
  productFields,
  suggestedPriceFor,
  updateProduct,
} from './productService';

export const createProductHandler = asyncRoute(async (req: Request, res: Response) => {
  requireBody(req.body);
  res.status(201).json(await createProduct(allowed(req.body as Record<string, unknown>, productFields)));
});

export const listProductsHandler = asyncRoute(async (_req: Request, res: Response) => {
  res.json(await listProducts());
});

export const getProductHandler = asyncRoute(async (req: Request, res: Response) => {
  requireId(req.params.id);
  res.json(await findProduct(req.params.id));
});

export const updateProductHandler = asyncRoute(async (req: Request, res: Response) => {
  requireBody(req.body);
  requireId(req.params.id);
  res.json(await updateProduct(req.params.id, allowed(req.body as Record<string, unknown>, productFields)));
});

export const deleteProductHandler = asyncRoute(async (req: Request, res: Response) => {
  requireId(req.params.id);
  await deleteProduct(req.params.id);
  res.status(204).send();
});

export const productPriceHandler = asyncRoute(async (req: Request, res: Response) => {
  requireId(req.params.id);
  const cost = Number(req.query.cost);
  if (req.query.cost === undefined || !Number.isFinite(cost) || cost < 0) throw httpError(400, 'Costo inválido');
  res.json(await suggestedPriceFor(req.params.id, cost));
});
