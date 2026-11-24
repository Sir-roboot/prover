import { Request, Response } from 'express';
import { Product } from './models';
import { allowed, asyncRoute, httpError, requireBody, requireId, validId } from './http';
import {
  compareQuotes,
  createQuote,
  createQuoteRequest,
  CreateQuoteInput,
  findQuoteRequest,
  listQuoteRequests,
  QuoteItemInput,
  reopenQuoteRequest,
  selectQuote,
} from './quoteRequestService';

const requestFields = ['title', 'items'];

/**
 * Valida formato y tipos antes de abrir la transacción.
 * Precedencia deliberada: 400 por formato inválido, luego 404 por referencias
 * válidas inexistentes y 409 por conflictos de estado dentro del servicio.
 */
export const validateQuoteInput = (body: Record<string, unknown>): CreateQuoteInput => {
  const supplierId = body.supplierId;
  if (!validId(supplierId)) throw httpError(400, 'ID de proveedor inválido');

  const items = body.items;
  if (!Array.isArray(items) || items.some(item => !item || typeof item !== 'object' || Array.isArray(item))) {
    throw httpError(400, 'Partidas inválidas');
  }
  if (!items.length) throw httpError(400, 'Las partidas no corresponden a la solicitud');

  const seen = new Set<string>();
  const validated = items.map(item => {
    const entry = item as Record<string, unknown>;
    if (!validId(entry.productId)) throw httpError(400, 'Las partidas no corresponden a la solicitud');
    const productId = entry.productId as string;
    const key = productId.toLowerCase();
    if (seen.has(key)) throw httpError(400, 'Las partidas no corresponden a la solicitud');
    seen.add(key);
    const quantity = entry.quantity;
    const unitCost = entry.unitCost;
    if (typeof quantity !== 'number' || !Number.isFinite(quantity)
      || typeof unitCost !== 'number' || !Number.isFinite(unitCost) || unitCost < 0) {
      throw httpError(400, 'Las partidas no corresponden a la solicitud');
    }
    return { productId, quantity, unitCost } satisfies QuoteItemInput;
  });

  const extraCharges = body.extraCharges === undefined ? 0 : body.extraCharges;
  if (typeof extraCharges !== 'number' || !Number.isFinite(extraCharges) || extraCharges < 0) {
    throw httpError(400, 'Cargos adicionales inválidos');
  }

  return {
    supplierId: supplierId as string,
    items: validated,
    extraCharges,
    deliveryDays: body.deliveryDays as number,
    paymentTerms: body.paymentTerms as string,
    sourceChannel: body.sourceChannel as string,
  };
};

export const createRequest = asyncRoute(async (req: Request, res: Response) => {
  requireBody(req.body);
  if (!Array.isArray(req.body.items) || !req.body.items.length) throw httpError(400, 'Se requieren productos');
  if (req.body.items.some((item: unknown) => !item || typeof item !== 'object' || Array.isArray(item))) throw httpError(400, 'Partidas inválidas');
  const ids = req.body.items.map((item: { productId: string }) => item.productId);
  if (new Set(ids).size !== ids.length || ids.some((id: string) => !validId(id))) throw httpError(400, 'Productos duplicados o inválidos');
  if (await Product.countDocuments({ _id: { $in: ids } }) !== ids.length) throw httpError(404, 'Producto no encontrado');
  const request = await createQuoteRequest(allowed(req.body, requestFields));
  res.status(201).json(request);
});

export const listRequests = asyncRoute(async (_req: Request, res: Response) => {
  res.json(await listQuoteRequests());
});

export const getRequest = asyncRoute(async (req: Request, res: Response) => {
  const requestId = req.params.id;
  requireId(requestId);
  const request = await findQuoteRequest(requestId);
  if (!request) throw httpError(404, 'Solicitud no encontrada');
  res.json(request);
});

export const createQuoteHandler = asyncRoute(async (req: Request, res: Response) => {
  const requestId = req.params.id;
  requireId(requestId);
  requireBody(req.body);
  const input = validateQuoteInput(req.body as Record<string, unknown>);
  const quote = await createQuote(requestId, input);
  res.status(201).json(quote);
});

export const comparison = asyncRoute(async (req: Request, res: Response) => {
  const requestId = req.params.id;
  requireId(requestId);
  const { request, quotes, currentQuotes, historicalQuotes } = await compareQuotes(requestId);
  // El menor precio se calcula solo con ofertas vigentes; las históricas se
  // conservan para auditoría y no deben inducir una decisión con precios viejos.
  const lowestPriceQuoteIds = currentQuotes
    .filter(quote => quote.total === currentQuotes[0]?.total)
    .map(quote => quote.id ?? (quote._id ? String(quote._id) : ''));
  res.json({
    requestId: request.id,
    title: request.title,
    quotes,
    currentQuotes,
    historicalQuotes,
    lowestPriceQuoteIds,
    note: 'La comparación distingue ofertas vigentes (`isCurrent: true`, última cargada por proveedor y producto según `priceLoadDate`) de históricas (`supersededBy`/`supersededProducts`). `lowestPriceQuoteIds` solo considera ofertas vigentes; el usuario decide, incluidas las que empatan, considerando también entrega y pago.',
  });
});

export const select = asyncRoute(async (req: Request, res: Response) => {
  const requestId = req.params.id;
  requireId(requestId);
  requireBody(req.body);
  const quoteId = (req.body as { quoteId?: unknown }).quoteId;
  requireId(quoteId);
  res.json(await selectQuote(requestId, quoteId));
});

export const reopen = asyncRoute(async (req: Request, res: Response) => {
  const requestId = req.params.id;
  requireId(requestId);
  res.json(await reopenQuoteRequest(requestId));
});
