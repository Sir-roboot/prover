import { Request, Response } from 'express';
import { asyncRoute, httpError, requireBody, requireId, validId } from './http';
import { LotDiscount, lotDiscountError, validateLotDiscount } from './lotPricing';
import { createOffer, CreateQuoteInput, QuoteItemInput } from './quoteRequestService';
import {
  closeDraft,
  confirmDraftPrices,
  DraftSelectionInput,
  getDraftView,
  listOffers,
  listOrders,
  reopenDraft,
  saveDraft,
} from './purchaseFlowService';

const nonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

/** Valida formato de las selecciones manuales antes de abrir la transacción. */
export const validateDraftSelections = (body: Record<string, unknown>): DraftSelectionInput[] => {
  const selections = body.selections;
  if (!Array.isArray(selections)) throw httpError(400, 'Se requiere un arreglo de selecciones');
  const seen = new Set<string>();
  return selections.map(raw => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw httpError(400, 'Selección inválida');
    const entry = raw as Record<string, unknown>;
    if (!validId(entry.productId)) throw httpError(400, 'ID de producto inválido');
    if (!validId(entry.quoteId)) throw httpError(400, 'ID de cotización inválido');
    if (typeof entry.quantity !== 'number' || !Number.isFinite(entry.quantity) || entry.quantity <= 0) {
      throw httpError(400, 'La cantidad seleccionada debe ser mayor que cero');
    }
    const key = `${(entry.productId as string).toLowerCase()}:${(entry.quoteId as string).toLowerCase()}`;
    if (seen.has(key)) throw httpError(400, 'La misma oferta y producto están repetidos');
    seen.add(key);
    return { productId: entry.productId as string, quoteId: entry.quoteId as string, quantity: entry.quantity };
  });
};

/**
 * Valida la oferta del flujo nuevo, que puede cubrir un subconjunto de partidas
 * y definir un descuento por lotes. El descuento es opcional y no crea impuestos.
 */
export const validateOfferInput = (body: Record<string, unknown>): CreateQuoteInput => {
  const supplierId = body.supplierId;
  if (!validId(supplierId)) throw httpError(400, 'ID de proveedor inválido');

  const items = body.items;
  if (!Array.isArray(items) || items.length === 0) throw httpError(400, 'Se requieren partidas');
  const seen = new Set<string>();
  const validated = items.map(raw => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw httpError(400, 'Partidas inválidas');
    const entry = raw as Record<string, unknown>;
    if (!validId(entry.productId)) throw httpError(400, 'ID de producto inválido');
    const productId = entry.productId as string;
    if (seen.has(productId.toLowerCase())) throw httpError(400, 'Producto duplicado en la oferta');
    seen.add(productId.toLowerCase());
    if (typeof entry.quantity !== 'number' || !Number.isFinite(entry.quantity) || entry.quantity <= 0) {
      throw httpError(400, 'La cantidad ofrecida debe ser mayor que cero');
    }

    let discount: LotDiscount | undefined;
    if (entry.discount !== undefined && entry.discount !== null) {
      const error = lotDiscountError(entry.discount);
      if (error) throw httpError(400, error);
      discount = validateLotDiscount(entry.discount);
    }

    const unitCost = discount
      ? (entry.unitCost === undefined ? discount.normalPrice : entry.unitCost)
      : entry.unitCost;
    if (typeof unitCost !== 'number' || !Number.isFinite(unitCost) || unitCost < 0) {
      throw httpError(400, 'Costo unitario inválido');
    }
    if (discount && unitCost !== discount.normalPrice) {
      throw httpError(400, 'El costo unitario debe coincidir con el precio normal del lote');
    }

    return {
      productId,
      quantity: entry.quantity,
      unitCost,
      ...(discount ? { discount } : {}),
    } satisfies QuoteItemInput;
  });

  const extraCharges = body.extraCharges === undefined ? 0 : body.extraCharges;
  if (typeof extraCharges !== 'number' || !Number.isFinite(extraCharges) || extraCharges < 0) {
    throw httpError(400, 'Cargos adicionales inválidos');
  }
  if (typeof body.deliveryDays !== 'number' || !Number.isFinite(body.deliveryDays) || body.deliveryDays < 0) {
    throw httpError(400, 'Días de entrega inválidos');
  }
  if (!nonEmptyString(body.paymentTerms)) throw httpError(400, 'Condiciones de pago inválidas');
  if (!nonEmptyString(body.sourceChannel)) throw httpError(400, 'Canal de origen inválido');

  return {
    supplierId: supplierId as string,
    items: validated,
    extraCharges,
    deliveryDays: body.deliveryDays,
    paymentTerms: body.paymentTerms,
    sourceChannel: body.sourceChannel,
  };
};


export const createOfferHandler = asyncRoute(async (req: Request, res: Response) => {
  const requestId = req.params.id;
  requireId(requestId);
  requireBody(req.body);
  const input = validateOfferInput(req.body as Record<string, unknown>);
  res.status(201).json(await createOffer(requestId, input));
});

export const listOffersHandler = asyncRoute(async (req: Request, res: Response) => {
  const requestId = req.params.id;
  requireId(requestId);
  const rawProductId = req.query.productId;
  if (rawProductId !== undefined && (typeof rawProductId !== 'string' || !validId(rawProductId))) {
    throw httpError(400, 'ID de producto inválido');
  }
  let quantity: number | undefined;
  if (req.query.quantity !== undefined) {
    const rawQuantity = Number(req.query.quantity);
    if (typeof req.query.quantity !== 'string' || !Number.isFinite(rawQuantity) || rawQuantity <= 0) {
      throw httpError(400, 'Cantidad inválida');
    }
    quantity = rawQuantity;
  }
  res.json(await listOffers(requestId, rawProductId as string | undefined, quantity));
});

export const saveDraftHandler = asyncRoute(async (req: Request, res: Response) => {
  const requestId = req.params.id;
  requireId(requestId);
  requireBody(req.body);
  const selections = validateDraftSelections(req.body as Record<string, unknown>);
  res.json(await saveDraft(requestId, selections));
});

export const getDraftHandler = asyncRoute(async (req: Request, res: Response) => {
  const requestId = req.params.id;
  requireId(requestId);
  res.json(await getDraftView(requestId));
});

export const confirmDraftHandler = asyncRoute(async (req: Request, res: Response) => {
  const requestId = req.params.id;
  requireId(requestId);
  const body = req.body as Record<string, unknown> | undefined;
  let notificationIds: string[] | undefined;
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const raw = body.notificationIds ?? (body.notificationId === undefined ? undefined : [body.notificationId]);
    if (raw !== undefined) {
      if (!Array.isArray(raw) || raw.length === 0) throw httpError(400, 'Se requiere al menos una notificación');
      if (raw.some(id => !validId(id))) throw httpError(400, 'ID de notificación inválido');
      notificationIds = raw as string[];
    }
  }
  res.json(await confirmDraftPrices(requestId, notificationIds ? { notificationIds } : {}));
});

export const closeDraftHandler = asyncRoute(async (req: Request, res: Response) => {
  const requestId = req.params.id;
  requireId(requestId);
  res.json(await closeDraft(requestId));
});

export const reopenDraftHandler = asyncRoute(async (req: Request, res: Response) => {
  const requestId = req.params.id;
  requireId(requestId);
  res.json(await reopenDraft(requestId));
});

export const ordersHandler = asyncRoute(async (req: Request, res: Response) => {
  const requestId = req.params.id;
  requireId(requestId);
  res.json(await listOrders(requestId));
});

