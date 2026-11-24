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
  // Los ObjectId hexadecimales pueden llegar en mayúsculas o minúsculas y
  // representan el mismo producto: la duplicidad se valida sin distinguir caja.
  const normalizedIds = ids.map((id: unknown) => typeof id === 'string' ? id.toLowerCase() : null) as (string | null)[];
  if (normalizedIds.some(id => id === null)
    || new Set(normalizedIds).size !== ids.length
    || ids.some((id: unknown) => !validId(id))) {
    throw httpError(400, 'Productos duplicados o inválidos');
  }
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
  const {
    request,
    quotes,
    currentQuotes,
    historicalQuotes,
    lowestPriceByProduct,
    lowestPriceComparison,
    lowestPriceQuoteIds,
  } = await compareQuotes(requestId);
  res.json({
    requestId: request.id,
    title: request.title,
    quotes,
    currentQuotes,
    historicalQuotes,
    // Comparación por producto: incluye todos los empates vigentes y no usa
    // ofertas históricas. No selecciona ninguna oferta.
    lowestPriceByProduct,
    // Un total solo se declara menor si todas las ofertas vigentes cubren el
    // mismo conjunto y cantidades. En caso contrario, `quoteIds` queda vacío.
    lowestPriceComparison,
    lowestPriceQuoteIds,
    note: 'La comparación distingue ofertas vigentes (`isCurrent: true`, última cargada por proveedor y producto según `priceLoadDate`) de históricas (`supersededBy`/`supersededProducts`). `lowestPriceByProduct` calcula el menor precio por producto solo entre ofertas vigentes que cubren la cantidad solicitada e incluye todos los empates. `lowestPriceByProduct[].currentOffersByUnitCost` ordena TODAS las ofertas vigentes del producto (incluidas las parciales) por costo unitario anunciado, con proveedor, cantidad disponible, reglas por lote, posición y todos los empates; no compara subtotales de cantidades distintas, no aplica precios promocionales sin una cantidad elegida y no elige proveedor. `lowestPriceQuoteIds` solo declara un total menor cuando todas las ofertas vigentes cubren el mismo conjunto y cantidades; si son parciales, queda vacío. El usuario decide considerando también entrega y pago; no hay autoselección.',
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
