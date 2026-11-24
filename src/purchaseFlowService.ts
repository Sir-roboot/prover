import mongoose, { ClientSession } from 'mongoose';
import { Product, PurchaseDraft, PurchaseOrder, Quote, QuoteRequest, Supplier } from './models';
import { httpError } from './http';
import { LotDiscount, priceQuoteItem } from './lotPricing';
import {
  buildCurrentOfferIndex,
  quoteLoadDate,
  referenceId,
  TimedQuote,
} from './offerFreshness';

export type DraftSelectionInput = { productId: string; quoteId: string; quantity: number };

export type ConfirmDraftPricesInput = {
  /** IDs de notificaciones concretas; si se omite, se confirman todas las pendientes. */
  notificationIds?: string[];
};

const transactionOptions = {
  readConcern: { level: 'snapshot' as const },
  writeConcern: { w: 'majority' as const },
};

const runInTransaction = async <T>(work: (session: ClientSession) => Promise<T>): Promise<T> => {
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(() => work(session), transactionOptions);
  } finally {
    await session.endSession();
  }
};

const round2 = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;
const roundQuantity = (value: number) => Math.round((value + Number.EPSILON) * 1e6) / 1e6;
const sameQuantity = (left: number, right: number) => Math.abs(left - right) <= 1e-9;

type SelectionLike = {
  productId: unknown;
  quoteId: unknown;
  supplierId: unknown;
  quantity: number;
  unitCost: number;
  unitPrice: number;
  subtotal: number;
  discount?: unknown;
  priceCapturedAt: Date;
};

type QuoteItemLike = { productId: unknown; quantity: number; unitCost: number; discount?: LotDiscount | null };

type QuoteLike = {
  _id: unknown;
  requestId?: unknown;
  supplierId: unknown;
  extraCharges?: number;
  deliveryDays?: number;
  paymentTerms?: string;
  sourceChannel?: string;
  createdAt?: Date;
  /** Fecha real de carga suministrada por el servidor para ofertas importadas. */
  priceUploadedAt?: Date;
  priceSource?: string;
  items: QuoteItemLike[];
};

const idOf = (value: unknown) => {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object' && '_id' in value) return String((value as { _id: unknown })._id ?? '');
  return String(value);
};

const nameOf = (value: unknown) => {
  if (value && typeof value === 'object' && 'name' in value) {
    const name = (value as { name?: unknown }).name;
    if (typeof name === 'string') return name;
  }
  return null;
};

const quoteItemFor = (quote: QuoteLike | undefined, productId: unknown) =>
  quote?.items.find(item => String(item.productId) === String(productId));

const asTimedQuote = (quote: QuoteLike) => quote as unknown as TimedQuote;

/** La fecha de carga del archivo manda; `createdAt` solo respalda ofertas manuales. */
const priceLoadDateOf = (quote: QuoteLike) => quoteLoadDate(asTimedQuote(quote));

const priceSourceOf = (quote: QuoteLike): 'manual' | 'import' =>
  quote.priceSource === 'import' || Boolean(quote.priceUploadedAt) ? 'import' : 'manual';

const loadDateIso = (value: Date | null) => value ? value.toISOString() : null;

/**
 * Anotación de una oferta para una partida. `isCurrent` se calcula con la fecha
 * real de carga, no con el orden de confirmación ni con `createdAt` de la
 * importación. Las históricas quedan identificadas con la oferta que las relevó.
 */
const annotateOffer = (
  quote: QuoteLike,
  item: QuoteItemLike,
  productId: string,
  basis: number,
  index: ReturnType<typeof buildCurrentOfferIndex>,
) => {
  const priced = priceQuoteItem(item, basis);
  return {
    quoteId: idOf(quote._id),
    supplier: { id: idOf(quote.supplierId), name: nameOf(quote.supplierId) },
    quantityOffered: item.quantity,
    unitCost: item.unitCost,
    discount: item.discount ?? null,
    suggestedPrice: (item as unknown as { suggestedPrice?: unknown }).suggestedPrice ?? null,
    quoteExtraCharges: Number(quote.extraCharges ?? 0),
    deliveryDays: quote.deliveryDays ?? null,
    paymentTerms: quote.paymentTerms ?? null,
    sourceChannel: quote.sourceChannel ?? null,
    createdAt: quote.createdAt ?? null,
    priceLoadDate: loadDateIso(priceLoadDateOf(quote)),
    priceSource: priceSourceOf(quote),
    isCurrent: index.isCurrentItem(asTimedQuote(quote), productId),
    supersededByQuoteId: index.supersededByQuoteId(asTimedQuote(quote), productId),
    effectiveUnitPrice: priced.effectiveUnitPrice,
    subtotalForQuantity: priced.subtotal,
    coversQuantity: item.quantity >= basis,
  };
};

const byLoadDesc = (left: { priceLoadDate: string | null }, right: { priceLoadDate: string | null }) => {
  const leftTime = left.priceLoadDate ? Date.parse(left.priceLoadDate) : 0;
  const rightTime = right.priceLoadDate ? Date.parse(right.priceLoadDate) : 0;
  return rightTime - leftTime;
};

type OrderLineView = {
  productId: string;
  quoteId: string;
  quantity: number;
  unitCost: number;
  unitPrice: number;
  subtotal: number;
  discount?: unknown;
};

type OrderGroup = {
  supplier: { id: string; name: string | null };
  lines: OrderLineView[];
  charges: { quoteId: string; amount: number }[];
  subtotal: number;
  extraCharges: number;
  total: number;
};

/**
 * Agrupa las líneas elegidas por proveedor. Cada cargo adicional de una oferta
 * se cuenta una sola vez por pedido (aunque la oferta tenga varias partidas) y
 * queda separado del subtotal. No se agrega envío ni impuesto de compra.
 */
const buildOrderGroups = (
  selections: SelectionLike[],
  quotesById: Map<string, QuoteLike>,
  suppliersById: Map<string, { name?: string }>,
): OrderGroup[] => {
  const groups = new Map<string, OrderGroup>();
  for (const selection of selections) {
    const supplierId = idOf(selection.supplierId);
    const quoteId = idOf(selection.quoteId);
    const quote = quotesById.get(quoteId);
    let group = groups.get(supplierId);
    if (!group) {
      group = {
        supplier: { id: supplierId, name: suppliersById.get(supplierId)?.name ?? null },
        lines: [],
        charges: [],
        subtotal: 0,
        extraCharges: 0,
        total: 0,
      };
      groups.set(supplierId, group);
    }
    group.lines.push({
      productId: idOf(selection.productId),
      quoteId,
      quantity: selection.quantity,
      unitCost: selection.unitCost,
      unitPrice: selection.unitPrice,
      subtotal: selection.subtotal,
      ...(selection.discount ? { discount: selection.discount } : {}),
    });
    group.subtotal = round2(group.subtotal + selection.subtotal);
    const amount = Number(quote?.extraCharges ?? 0);
    if (amount > 0 && !group.charges.some(charge => charge.quoteId === quoteId)) {
      group.charges.push({ quoteId, amount: round2(amount) });
      group.extraCharges = round2(group.extraCharges + amount);
    }
  }
  return [...groups.values()]
    .map(group => ({ ...group, total: round2(group.subtotal + group.extraCharges) }))
    .sort((left, right) => left.supplier.id.localeCompare(right.supplier.id));
};

const selectionView = (
  selection: SelectionLike,
  productsById: Map<string, { name?: string; unit?: string }>,
  quotesById: Map<string, QuoteLike>,
  suppliersById: Map<string, { name?: string }>,
) => {
  const productId = idOf(selection.productId);
  const quoteId = idOf(selection.quoteId);
  const quote = quotesById.get(quoteId);
  return {
    product: { id: productId, name: productsById.get(productId)?.name ?? null, unit: productsById.get(productId)?.unit ?? null },
    quote: {
      id: quoteId,
      deliveryDays: quote?.deliveryDays ?? null,
      paymentTerms: quote?.paymentTerms ?? null,
      sourceChannel: quote?.sourceChannel ?? null,
      extraCharges: Number(quote?.extraCharges ?? 0),
    },
    supplier: { id: idOf(selection.supplierId), name: suppliersById.get(idOf(selection.supplierId))?.name ?? null },
    quantity: selection.quantity,
    unitCost: selection.unitCost,
    unitPrice: selection.unitPrice,
    subtotal: selection.subtotal,
    discount: selection.discount ?? null,
    priceCapturedAt: selection.priceCapturedAt,
    priceLoadDate: quote ? loadDateIso(priceLoadDateOf(quote)) : null,
    priceSource: quote ? priceSourceOf(quote) : null,
  };
};

const ordersWithSuppliers = async (requestId: string) => {
  const orders = await PurchaseOrder.find({ requestId }).sort({ preparedAt: 1, _id: 1 }).lean();
  const suppliers = await Supplier.find({ _id: { $in: orders.map(order => order.supplierId) } }, 'name').lean();
  const suppliersById = new Map(suppliers.map(supplier => [String(supplier._id), supplier.name]));
  return orders.map(order => ({
    ...order,
    supplier: { id: idOf(order.supplierId), name: suppliersById.get(idOf(order.supplierId)) ?? null },
  }));
};

/**
 * Vista de lectura del borrador: selección manual, pedidos agrupados por
 * proveedor, precios recientes y motivos por los que aún no se puede cerrar.
 */
export const getDraftView = async (requestId: string) => {
  const request = await QuoteRequest.findById(requestId).lean();
  if (!request) throw httpError(404, 'Solicitud no encontrada');
  const draft = await PurchaseDraft.findOne({ requestId: request._id }).lean();
  if (!draft) throw httpError(404, 'Borrador no encontrado');

  const selections = (draft.selections ?? []) as unknown as SelectionLike[];
  const selectionQuoteIds = [...new Set(selections.map(selection => idOf(selection.quoteId)))];
  const productIds = [...new Set([
    ...request.items.map(item => String(item.productId)),
    ...selections.map(selection => idOf(selection.productId)),
  ])];
  const supplierIds = [...new Set(selections.map(selection => idOf(selection.supplierId)))];

  const [products, suppliers, quotes, recentQuotes] = await Promise.all([
    Product.find({ _id: { $in: productIds } }, 'name unit').lean(),
    Supplier.find({ _id: { $in: supplierIds } }, 'name').lean(),
    Quote.find({ _id: { $in: selectionQuoteIds } }).lean(),
    Quote.find({ requestId: request._id, 'items.productId': { $in: productIds } })
      .populate('supplierId', 'name')
      .sort({ createdAt: -1, _id: -1 })
      .lean(),
  ]);

  const productsById = new Map(products.map(product => [String(product._id), { name: product.name, unit: product.unit }]));
  const suppliersById = new Map(suppliers.map(supplier => [String(supplier._id), { name: supplier.name }]));
  const quotesById = new Map((quotes as unknown as QuoteLike[]).map(quote => [idOf(quote._id), quote]));
  const recentQuoteList = recentQuotes as unknown as QuoteLike[];
  const currentIndex = buildCurrentOfferIndex(recentQuoteList.map(asTimedQuote));

  const selectedByProduct = new Map<string, number>();
  for (const selection of selections) {
    const productId = idOf(selection.productId);
    selectedByProduct.set(productId, roundQuantity((selectedByProduct.get(productId) ?? 0) + selection.quantity));
  }

  const allocations = request.items.map(item => {
    const productId = String(item.productId);
    const selectedQuantity = selectedByProduct.get(productId) ?? 0;
    const remaining = roundQuantity(Math.max(item.quantity - selectedQuantity, 0));
    return {
      product: { id: productId, name: productsById.get(productId)?.name ?? null, unit: productsById.get(productId)?.unit ?? null },
      requestedQuantity: item.quantity,
      selectedQuantity,
      remaining,
      complete: sameQuantity(selectedQuantity, item.quantity),
      // Compra parcial válida: se compra solo lo seleccionado. `complete` se
      // conserva para los clientes anteriores.
      partial: selectedQuantity > 0 && !sameQuantity(selectedQuantity, item.quantity),
      exceeded: selectedQuantity > item.quantity + 1e-9,
    };
  });

  const recentPrices = request.items.map(item => {
    const productId = String(item.productId);
    const allPrices = recentQuoteList.flatMap(quote =>
      quote.items
        .filter(quoteItem => String(quoteItem.productId) === productId)
        .map(quoteItem => {
          const offer = annotateOffer(quote, quoteItem, productId, item.quantity, currentIndex);
          return {
            ...offer,
            // Nombres conservados del contrato anterior para los clientes actuales.
            subtotalForRequestedQuantity: offer.subtotalForQuantity,
            coversRequestedQuantity: offer.coversQuantity,
          };
        }));
    // Solo la última oferta por proveedor y producto es comparable como vigente.
    const prices = allPrices.filter(offer => offer.isCurrent).sort(byLoadDesc).slice(0, 5);
    const historicalPrices = allPrices.filter(offer => !offer.isCurrent).sort(byLoadDesc);
    return {
      product: { id: productId, name: productsById.get(productId)?.name ?? null, unit: productsById.get(productId)?.unit ?? null },
      requestedQuantity: item.quantity,
      prices,
      currentPrices: prices,
      historicalPrices,
    };
  });

  const pendingNotifications = (draft.notifications ?? []).filter(notification => !notification.acknowledgedAt);
  const blockingReasons: string[] = [];
  const warnings: string[] = [];
  if (request.status !== 'open') blockingReasons.push('La solicitud está cerrada');
  if (draft.status !== 'draft') blockingReasons.push('El borrador está cerrado');
  if (!selections.length) blockingReasons.push('No hay partidas seleccionadas');
  if (pendingNotifications.length) {
    blockingReasons.push(`Hay ${pendingNotifications.length} precio(s) reciente(s) pendientes de confirmar`);
  }
  for (const allocation of allocations) {
    const label = allocation.product.name ?? allocation.product.id;
    if (allocation.exceeded) {
      blockingReasons.push(`La selección de ${label} excede la cantidad solicitada`);
    } else if (allocation.selectedQuantity === 0) {
      // Dejar una partida sin seleccionar ya no bloquea el cierre: simplemente
      // no se generará pedido de ella y lo cotizado se conserva en la solicitud.
      if (selections.length) {
        warnings.push(`Sin selección para ${label}: no se generará pedido de ${allocation.requestedQuantity} ${allocation.product.unit ?? 'unidad(es)'}`);
      }
    } else if (!allocation.complete) {
      warnings.push(`Compra parcial de ${label}: se comprarán ${allocation.selectedQuantity} de ${allocation.requestedQuantity} ${allocation.product.unit ?? 'unidad(es)'}`);
    }
  }
  const partial = selections.length > 0 && allocations.some(allocation => allocation.selectedQuantity === 0 || allocation.partial);

  return {
    request: {
      id: String(request._id),
      title: request.title,
      status: request.status,
      items: request.items.map(item => ({ productId: String(item.productId), quantity: item.quantity })),
    },
    draft: {
      id: String(draft._id),
      status: draft.status,
      selections: selections.map(selection => selectionView(selection, productsById, quotesById, suppliersById)),
      notifications: draft.notifications ?? [],
      pendingNotifications,
      history: draft.history ?? [],
      closedAt: draft.closedAt ?? null,
      createdAt: draft.createdAt,
      updatedAt: draft.updatedAt,
    },
    groupedOrders: buildOrderGroups(selections, quotesById, suppliersById),
    allocations,
    partial,
    warnings,
    recentPrices,
    pendingNotifications,
    canClose: blockingReasons.length === 0,
    blockingReasons,
  };
};

/**
 * Reemplaza la selección manual del borrador de forma atómica.
 * No elige automáticamente, no cierra la solicitud y no modifica la decisión
 * anterior (`selectedQuoteId` / `decisionHistory`) del flujo de compatibilidad.
 */
export const saveDraft = async (requestId: string, input: DraftSelectionInput[]) => {
  await runInTransaction(async session => {
    const request = await QuoteRequest.findById(requestId).session(session);
    if (!request) throw httpError(404, 'Solicitud no encontrada');
    if (request.status !== 'open') throw httpError(409, 'La solicitud está cerrada');

    const requested = new Map(request.items.map(item => [String(item.productId).toLowerCase(), item.quantity]));
    const quotes = await Quote.find({ _id: { $in: input.map(item => item.quoteId) } }).session(session);
    const quotesById = new Map(quotes.map(quote => [String(quote._id).toLowerCase(), quote]));
    const now = new Date();

    const selections = input.map(item => {
      const productKey = item.productId.toLowerCase();
      const requestedQuantity = requested.get(productKey);
      if (requestedQuantity === undefined) throw httpError(409, 'El producto no pertenece a la solicitud');
      const quote = quotesById.get(item.quoteId.toLowerCase());
      if (!quote) throw httpError(404, 'Cotización no encontrada');
      if (String(quote.requestId) !== String(request._id)) {
        throw httpError(409, 'La cotización pertenece a otra solicitud');
      }
      const quoteItem = quote.items.find(candidate => String(candidate.productId).toLowerCase() === productKey);
      if (!quoteItem) throw httpError(409, 'La cotización no incluye el producto solicitado');
      if (item.quantity > quoteItem.quantity + 1e-9) {
        throw httpError(409, 'La cantidad seleccionada excede la cantidad ofrecida');
      }
      const priced = priceQuoteItem(quoteItem, item.quantity);
      return {
        productId: item.productId,
        quoteId: quote._id,
        supplierId: quote.supplierId,
        quantity: item.quantity,
        unitCost: quoteItem.unitCost,
        unitPrice: priced.effectiveUnitPrice,
        subtotal: priced.subtotal,
        ...(priced.discount ? { discount: priced.discount } : {}),
        // Se guarda la fecha real de carga de la oferta, no el momento en que el
        // usuario la eligió. Para ofertas manuales coincide con su creación.
        priceCapturedAt: quoteLoadDate(quote as unknown as TimedQuote) ?? now,
      };
    });

    const selectedTotals = new Map<string, number>();
    for (const selection of selections) {
      const productId = String(selection.productId).toLowerCase();
      selectedTotals.set(productId, roundQuantity((selectedTotals.get(productId) ?? 0) + selection.quantity));
    }
    for (const [productId, selectedQuantity] of selectedTotals) {
      const requestedQuantity = requested.get(productId) ?? 0;
      if (selectedQuantity > requestedQuantity + 1e-9) {
        throw httpError(409, `La cantidad seleccionada excede la solicitada para el producto ${productId}`);
      }
    }
    // La suma por oferta y producto tampoco puede exceder lo ofrecido, aunque
    // una misma oferta llegara repetida por una vía distinta al controlador.
    const selectedByOffer = new Map<string, number>();
    for (const selection of selections) {
      const key = `${String(selection.quoteId).toLowerCase()}:${String(selection.productId).toLowerCase()}`;
      selectedByOffer.set(key, roundQuantity((selectedByOffer.get(key) ?? 0) + selection.quantity));
    }
    for (const [key, selectedQuantity] of selectedByOffer) {
      const [quoteId, productId] = key.split(':');
      const offerItem = quotesById.get(quoteId)?.items.find(item => String(item.productId).toLowerCase() === productId);
      if (!offerItem || selectedQuantity > offerItem.quantity + 1e-9) {
        throw httpError(409, 'La cantidad seleccionada excede la cantidad ofrecida');
      }
    }

    const existing = await PurchaseDraft.findOne({ requestId: request._id }).session(session).lean();
    if (existing && existing.status !== 'draft') {
      throw httpError(409, 'El borrador está cerrado; usa POST /api/quote-requests/:id/draft/reopen');
    }
    // Se conservan las notificaciones ya confirmadas (auditoría) y las pendientes
    // cuya línea seleccionada no cambió. Una línea reemplazada deja obsoleta su notificación.
    const keptNotifications = (existing?.notifications ?? []).filter(notification =>
      Boolean(notification.acknowledgedAt) || selections.some(selection =>
        String(selection.productId) === String(notification.productId)
        && String(selection.quoteId) === String(notification.selectedQuoteId)
        && sameQuantity(selection.quantity, notification.quantity)));

    const history = [
      ...(existing ? [] : [{ action: 'draft-created' as const, at: now, detail: 'Borrador de compra creado' }]),
      { action: 'selection-updated' as const, at: now, detail: `${selections.length} partida(s) seleccionada(s)` },
    ];

    // Misma escritura que serializa el alta de ofertas y el cierre: si la
    // solicitud se cerró mientras se preparaba el borrador, se aborta con 409.
    const requestWrite = await QuoteRequest.findOneAndUpdate(
      { _id: request._id, status: 'open' },
      { $inc: { offersRevision: 1 } },
      { session, timestamps: false },
    );
    if (!requestWrite) throw httpError(409, 'La solicitud cambió; vuelve a consultarla');

    try {
      await PurchaseDraft.findOneAndUpdate(
        { requestId: request._id, status: 'draft' },
        {
          $set: { selections, notifications: keptNotifications },
          $unset: { closedAt: 1 },
          $push: { history: { $each: history } },
        },
        { new: true, upsert: true, session, setDefaultsOnInsert: true, runValidators: true },
      );
    } catch (error) {
      if ((error as { code?: number }).code === 11000) {
        throw httpError(409, 'El borrador está cerrado; usa POST /api/quote-requests/:id/draft/reopen');
      }
      throw error;
    }
  });

  return getDraftView(requestId);
};

type ConfirmConflict = {
  notificationId: string;
  reason: 'selection-changed' | 'offer-missing' | 'supplier-changed' | 'newer-offer' | 'quantity-unavailable';
  message: string;
  productId: string;
  newQuoteId: string | null;
};

const conflictMessage = (reason: ConfirmConflict['reason']) => {
  switch (reason) {
    case 'newer-offer':
      return 'La notificación está desactualizada: existe una oferta más reciente para el mismo proveedor y producto. Vuelve a consultar el borrador.';
    case 'quantity-unavailable':
      return 'La nueva oferta ya no cubre la cantidad seleccionada; se conservó la selección anterior.';
    case 'offer-missing':
      return 'La oferta de la notificación ya no existe; vuelve a consultar el borrador.';
    case 'supplier-changed':
      return 'La oferta de la notificación cambió de proveedor; no se actualizó la selección. Vuelve a consultar el borrador.';
    default:
      return 'La selección cambió desde que se generó la notificación; vuelve a consultar el borrador.';
  }
};

/**
 * Confirmación explícita por notificación (o de todas las pendientes).
 *
 * Solo actualiza una línea cuando la oferta nueva pertenece al MISMO proveedor
 * y producto, sigue siendo la vigente según la fecha real de carga y cubre la
 * cantidad elegida. Recalcula importe, descuento y subtotal, conserva el evento
 * en el historial y nunca cambia a otro proveedor por una simple confirmación.
 *
 * Si se confirman notificaciones concretas y alguna ya no es aplicable, responde
 * 409 sin cambios. Al confirmar todas, las obsoletas se marcan como `stale` y se
 * informan en `conflicts`, conservando la selección anterior.
 */
export const confirmDraftPrices = async (requestId: string, input: ConfirmDraftPricesInput = {}) => {
  const result = await runInTransaction(async session => {
    const request = await QuoteRequest.findById(requestId).session(session);
    if (!request) throw httpError(404, 'Solicitud no encontrada');
    if (request.status !== 'open') throw httpError(409, 'La solicitud está cerrada');
    const draft = await PurchaseDraft.findOne({ requestId: request._id }).session(session);
    if (!draft) throw httpError(404, 'Borrador no encontrado');
    if (draft.status !== 'draft') throw httpError(409, 'El borrador está cerrado');

    const targeted = Boolean(input.notificationIds?.length);
    let targets = draft.notifications.filter(notification => !notification.acknowledgedAt);
    if (targeted) {
      const requestedIds = [...new Set(input.notificationIds!.map(id => id.toLowerCase()))];
      const byId = new Map(draft.notifications.map(notification => [String(notification.id).toLowerCase(), notification]));
      for (const id of requestedIds) {
        const notification = byId.get(id);
        if (!notification) throw httpError(404, 'Notificación no encontrada');
        // Se conserva la notificación reemplazada, pero confirmarla ya no puede
        // mover una selección a un precio que dejó de ser el vigente.
        if (notification.acknowledgedAt && notification.resolution === 'stale') {
          throw httpError(409, 'La notificación está desactualizada: fue reemplazada por una oferta más reciente. Vuelve a consultar el borrador.');
        }
      }
      targets = requestedIds
        .map(id => byId.get(id)!)
        .filter(notification => !notification.acknowledgedAt);
    }
    if (!targets.length) {
      return { confirmed: 0, updatedSelections: 0, conflicts: [] as ConfirmConflict[], targeted };
    }

    const quotes = await Quote.find({ requestId: request._id }).session(session).lean() as unknown as QuoteLike[];
    const currentIndex = buildCurrentOfferIndex(quotes.map(asTimedQuote));
    const quotesById = new Map(quotes.map(quote => [idOf(quote._id).toLowerCase(), quote]));
    const selections = draft.selections as unknown as SelectionLike[];
    const conflicts: ConfirmConflict[] = [];
    const now = new Date();
    let confirmed = 0;
    let updatedSelections = 0;

    for (const notification of targets) {
      const notificationId = String(notification.id);
      const notificationProductId = idOf(notification.productId);
      const newQuote = quotesById.get(idOf(notification.newQuoteId).toLowerCase());
      const selectionIndex = selections.findIndex(selection =>
        idOf(selection.productId).toLowerCase() === notificationProductId.toLowerCase()
        && idOf(selection.quoteId).toLowerCase() === idOf(notification.selectedQuoteId).toLowerCase()
        && sameQuantity(selection.quantity, notification.quantity));

      const acknowledge = (resolution: 'selection-updated' | 'informational' | 'stale') => {
        notification.acknowledgedAt = now;
        notification.resolvedAt = now;
        notification.resolution = resolution;
        confirmed += 1;
      };

      if (selectionIndex === -1) {
        // Sin la selección original ya no hay una línea que actualizar.
        if (notification.kind === 'same-supplier') {
          const reason: ConfirmConflict['reason'] = 'selection-changed';
          const message = conflictMessage(reason);
          if (targeted) throw httpError(409, message);
          conflicts.push({ notificationId, reason, message, productId: notificationProductId, newQuoteId: newQuote ? idOf(newQuote._id) : null });
          acknowledge('stale');
        } else {
          acknowledge('informational');
        }
        continue;
      }

      const selection = selections[selectionIndex];
      const sameSupplier = Boolean(newQuote)
        && referenceId(newQuote!.supplierId) === referenceId(selection.supplierId);
      if (!sameSupplier) {
        // Una oferta de otro proveedor se informa, pero nunca sustituye la
        // selección por el solo hecho de confirmar el aviso.
        if (notification.kind === 'same-supplier') {
          const reason: ConfirmConflict['reason'] = newQuote ? 'supplier-changed' : 'offer-missing';
          const message = conflictMessage(reason);
          if (targeted) throw httpError(409, message);
          conflicts.push({ notificationId, reason, message, productId: notificationProductId, newQuoteId: newQuote ? idOf(newQuote._id) : null });
          acknowledge('stale');
        } else {
          acknowledge('informational');
        }
        continue;
      }

      const newItem = quoteItemFor(newQuote, selection.productId);
      let reason: ConfirmConflict['reason'] | null = null;
      if (!newItem) reason = 'offer-missing';
      else if (!currentIndex.isCurrentItem(asTimedQuote(newQuote!), selection.productId)) reason = 'newer-offer';
      else if (newItem.quantity + 1e-9 < selection.quantity) reason = 'quantity-unavailable';

      if (reason) {
        const message = conflictMessage(reason);
        if (targeted) throw httpError(409, message);
        conflicts.push({ notificationId, reason, message, productId: notificationProductId, newQuoteId: idOf(newQuote!._id) });
        acknowledge('stale');
        continue;
      }

      const priced = priceQuoteItem(newItem!, selection.quantity);
      const loadDate = priceLoadDateOf(newQuote!);
      const previousUnitPrice = selection.unitPrice;
      const previousQuoteId = selection.quoteId;
      const nextSelection: Record<string, unknown> = {
        productId: selection.productId,
        quoteId: newQuote!._id,
        supplierId: newQuote!.supplierId,
        quantity: selection.quantity,
        unitCost: newItem!.unitCost,
        unitPrice: priced.effectiveUnitPrice,
        subtotal: priced.subtotal,
        priceCapturedAt: loadDate ?? now,
      };
      if (priced.discount) nextSelection.discount = priced.discount;
      selections[selectionIndex] = nextSelection as unknown as SelectionLike;

      draft.history.push({
        action: 'selection-updated',
        at: now,
        detail: `Precio confirmado para el producto ${notificationProductId}: oferta ${idOf(previousQuoteId)} → ${idOf(newQuote!._id)}; precio unitario ${previousUnitPrice} → ${priced.effectiveUnitPrice}; carga ${loadDate ? loadDate.toISOString() : 'desconocida'}`,
        productId: selection.productId as never,
        quoteId: newQuote!._id as never,
        previousQuoteId: previousQuoteId as never,
        unitPrice: priced.effectiveUnitPrice,
        previousUnitPrice,
        ...(loadDate ? { priceLoadDate: loadDate } : {}),
      });
      acknowledge('selection-updated');
      updatedSelections += 1;
    }

    const summary = [
      `${confirmed} notificación(es) confirmada(s)`,
      ...(updatedSelections ? [`${updatedSelections} selección(es) actualizada(s) al precio vigente del mismo proveedor`] : []),
      ...(conflicts.length ? [`${conflicts.length} notificación(es) obsoleta(s); se conservó la selección`] : []),
    ];
    draft.history.push({ action: 'price-confirmed', at: now, detail: summary.join('; ') });

    // Se serializa con el alta de ofertas, el cierre y el guardado del borrador
    // mediante la misma escritura condicional sobre la solicitud.
    const requestWrite = await QuoteRequest.findOneAndUpdate(
      { _id: request._id, status: 'open' },
      { $inc: { offersRevision: 1 } },
      { session, timestamps: false },
    );
    if (!requestWrite) throw httpError(409, 'La solicitud cambió; vuelve a consultarla');

    const plainSelections = selections.map(selection => ({
      productId: selection.productId,
      quoteId: selection.quoteId,
      supplierId: selection.supplierId,
      quantity: selection.quantity,
      unitCost: selection.unitCost,
      unitPrice: selection.unitPrice,
      subtotal: selection.subtotal,
      ...(selection.discount ? { discount: selection.discount } : {}),
      priceCapturedAt: selection.priceCapturedAt,
    }));
    draft.set('selections', plainSelections);
    draft.markModified('selections');
    draft.markModified('notifications');
    draft.markModified('history');
    await draft.save({ session });

    return { confirmed, updatedSelections, conflicts, targeted };
  });

  return { ...await getDraftView(requestId), ...result };
};

/**
 * Cierre explícito: prepara un pedido por proveedor con lo efectivamente
 * seleccionado. No exige cubrir todas las partidas ni cantidades solicitadas:
 * se admite la compra parcial y lo cotizado se conserva en la solicitud y sus
 * cotizaciones. Genera un pedido persistido por proveedor (sin envío ni
 * impuestos de compra), cierra la solicitud y conserva el historial. Si algo
 * falla, la transacción revierte toda la preparación: no quedan pedidos ni
 * estado parcial.
 */
export const closeDraft = async (requestId: string) => {
  await runInTransaction(async session => {
    const request = await QuoteRequest.findById(requestId).session(session);
    if (!request) throw httpError(404, 'Solicitud no encontrada');
    if (request.status !== 'open') throw httpError(409, 'La solicitud está cerrada');
    const draft = await PurchaseDraft.findOne({ requestId: request._id }).session(session);
    if (!draft) throw httpError(404, 'Borrador no encontrado');
    if (draft.status !== 'draft') throw httpError(409, 'El borrador ya está cerrado');

    const selections = draft.selections as unknown as SelectionLike[];
    if (!selections.length) {
      throw httpError(409, 'No hay partidas seleccionadas; selecciona al menos una oferta y cantidad para cerrar');
    }
    const pending = draft.notifications.filter(notification => !notification.acknowledgedAt);
    if (pending.length) {
      throw httpError(409, `Hay ${pending.length} precio(s) reciente(s) pendientes de confirmar`);
    }

    const products = await Product.find({ _id: { $in: request.items.map(item => item.productId) } }, 'name').session(session).lean();
    const productNames = new Map(products.map(product => [String(product._id), product.name]));
    const requested = new Map(request.items.map(item => [String(item.productId), item.quantity]));
    const selectedTotals = new Map<string, number>();
    for (const selection of selections) {
      const productId = String(selection.productId);
      selectedTotals.set(productId, roundQuantity((selectedTotals.get(productId) ?? 0) + selection.quantity));
    }
    for (const productId of selectedTotals.keys()) {
      if (!requested.has(productId)) {
        throw httpError(409, 'La selección incluye un producto que no pertenece a la solicitud');
      }
    }
    for (const [productId, requestedQuantity] of requested) {
      const selectedQuantity = selectedTotals.get(productId) ?? 0;
      const label = productNames.get(productId) ?? productId;
      if (selectedQuantity > requestedQuantity + 1e-9) {
        throw httpError(409, `La selección de ${label} excede la cantidad solicitada`);
      }
      // Se permite seleccionar menos de lo solicitado: el cierre es parcial.
    }

    const quoteIds = [...new Set(selections.map(selection => idOf(selection.quoteId)))];
    const quotes = await Quote.find({ _id: { $in: quoteIds } }).session(session).lean() as unknown as QuoteLike[];
    if (quotes.length !== quoteIds.length) throw httpError(409, 'Una cotización del borrador ya no existe');
    const quotesById = new Map(quotes.map(quote => [idOf(quote._id), quote]));
    const selectedByOffer = new Map<string, number>();
    for (const selection of selections) {
      const quote = quotesById.get(idOf(selection.quoteId));
      const item = quoteItemFor(quote, selection.productId);
      if (!quote || String(quote.requestId) !== String(request._id) || !item) {
        throw httpError(409, 'Una cotización del borrador ya no corresponde a la selección');
      }
      const key = `${idOf(selection.quoteId)}:${idOf(selection.productId)}`;
      selectedByOffer.set(key, roundQuantity((selectedByOffer.get(key) ?? 0) + selection.quantity));
    }
    // Se valida la suma por oferta y producto, no solo cada línea: ninguna
    // selección puede exceder lo que esa oferta sigue ofreciendo.
    for (const [key, selectedQuantity] of selectedByOffer) {
      const [quoteId, productId] = key.split(':');
      const offeredQuantity = quoteItemFor(quotesById.get(quoteId), productId)?.quantity ?? 0;
      if (selectedQuantity > offeredQuantity + 1e-9) {
        throw httpError(409, 'La cantidad seleccionada excede la cantidad ofrecida');
      }
    }

    const supplierIds = [...new Set(selections.map(selection => idOf(selection.supplierId)))];
    const suppliers = await Supplier.find({ _id: { $in: supplierIds } }, 'name').session(session).lean();
    const suppliersById = new Map(suppliers.map(supplier => [String(supplier._id), { name: supplier.name }]));
    const groups = buildOrderGroups(selections, quotesById, suppliersById);
    const now = new Date();
    // Resumen auditable de lo solicitado frente a lo efectivamente comprado.
    // La solicitud y sus cotizaciones no se modifican: la información de lo
    // cotizado permanece completa aunque el cierre sea parcial.
    const coverage = [...requested.entries()].map(([productId, requestedQuantity]) => {
      const selectedQuantity = selectedTotals.get(productId) ?? 0;
      const label = productNames.get(productId) ?? productId;
      return `${label}: ${selectedQuantity}/${requestedQuantity}`;
    });
    const partial = [...requested.entries()].some(([productId, requestedQuantity]) =>
      !sameQuantity(selectedTotals.get(productId) ?? 0, requestedQuantity));
    const closeDetail = partial
      ? `Cierre explícito con compra parcial (seleccionado/solicitado): ${coverage.join('; ')}`
      : 'Cierre explícito después de preparar los pedidos';

    const requestWrite = await QuoteRequest.findOneAndUpdate(
      { _id: request._id, status: 'open' },
      { $set: { status: 'closed' } },
      { new: true, session, runValidators: true },
    );
    if (!requestWrite) throw httpError(409, 'La solicitud cambió; vuelve a consultarla');

    const draftWrite = await PurchaseDraft.findOneAndUpdate(
      { _id: draft._id, status: 'draft' },
      {
        $set: { status: 'closed', closedAt: now },
        $push: {
          history: {
            $each: [
              { action: 'orders-prepared', at: now, detail: `${groups.length} pedido(s) preparado(s)` },
              { action: 'closed', at: now, detail: closeDetail },
            ],
          },
        },
      },
      { new: true, session, runValidators: true },
    );
    if (!draftWrite) throw httpError(409, 'El borrador cambió; vuelve a consultarla');

    await PurchaseOrder.create(groups.map(group => ({
      requestId: request._id,
      draftId: draft._id,
      supplierId: group.supplier.id,
      status: 'prepared',
      items: group.lines.map(line => ({
        productId: line.productId,
        quoteId: line.quoteId,
        quantity: line.quantity,
        unitCost: line.unitCost,
        unitPrice: line.unitPrice,
        subtotal: line.subtotal,
        ...(line.discount ? { discount: line.discount } : {}),
      })),
      charges: group.charges,
      subtotal: group.subtotal,
      extraCharges: group.extraCharges,
      total: group.total,
      preparedAt: now,
    })), { session, ordered: true });
  });

  return { ...await getDraftView(requestId), closed: true, orders: await ordersWithSuppliers(requestId) };
};

/**
 * Reapertura explícita del borrador cerrado. Los pedidos preparados no se
 * borran: pasan a `superseded` para conservar el histórico. El historial de
 * decisiones y las selecciones se mantienen para corregir la compra.
 */
export const reopenDraft = async (requestId: string) => {
  await runInTransaction(async session => {
    const request = await QuoteRequest.findById(requestId).session(session);
    if (!request) throw httpError(404, 'Solicitud no encontrada');
    if (request.status !== 'closed') throw httpError(409, 'La solicitud ya está abierta');
    const draft = await PurchaseDraft.findOne({ requestId: request._id }).session(session);
    if (!draft) throw httpError(404, 'Borrador no encontrado');
    if (draft.status !== 'closed') throw httpError(409, 'El borrador ya está abierto');

    const now = new Date();
    const requestWrite = await QuoteRequest.findOneAndUpdate(
      { _id: request._id, status: 'closed' },
      { $set: { status: 'open' } },
      { new: true, session, runValidators: true },
    );
    if (!requestWrite) throw httpError(409, 'La solicitud cambió; vuelve a consultarla');

    const draftWrite = await PurchaseDraft.findOneAndUpdate(
      { _id: draft._id, status: 'closed' },
      {
        $set: { status: 'draft' },
        $unset: { closedAt: 1 },
        $push: { history: { action: 'reopened', at: now, detail: 'Reapertura para corregir la compra' } },
      },
      { new: true, session, runValidators: true },
    );
    if (!draftWrite) throw httpError(409, 'El borrador cambió; vuelve a consultarla');

    await PurchaseOrder.updateMany(
      { requestId: request._id, status: 'prepared' },
      { $set: { status: 'superseded', supersededAt: now } },
      { session },
    );
  });

  return { ...await getDraftView(requestId), reopened: true, orders: await ordersWithSuppliers(requestId) };
};

/** Pedidos del flujo nuevo, incluidos los reemplazados por una reapertura. */
export const listOrders = async (requestId: string) => {
  const request = await QuoteRequest.findById(requestId, '_id').lean();
  if (!request) throw httpError(404, 'Solicitud no encontrada');
  return { requestId, orders: await ordersWithSuppliers(requestId) };
};

/**
 * Ofertas registradas para los productos solicitados, con precios recientes.
 * Es una vista de apoyo a la selección manual: no elige ni bloquea nada.
 */
export const listOffers = async (requestId: string, productId?: string, quantity?: number) => {
  const request = await QuoteRequest.findById(requestId).lean();
  if (!request) throw httpError(404, 'Solicitud no encontrada');
  const requestedItems = request.items.filter(item => !productId || String(item.productId) === productId.toLowerCase());
  if (productId && !requestedItems.length) throw httpError(404, 'Producto no encontrado en la solicitud');

  const products = await Product.find({ _id: { $in: requestedItems.map(item => item.productId) } }, 'name unit').lean();
  const productsById = new Map(products.map(product => [String(product._id), product]));
  const quotes = await Quote.find({ requestId: request._id, 'items.productId': { $in: requestedItems.map(item => item.productId) } })
    .populate('supplierId', 'name')
    .sort({ createdAt: -1, _id: -1 })
    .lean() as unknown as QuoteLike[];
  const currentIndex = buildCurrentOfferIndex(quotes.map(asTimedQuote));

  const productViews = requestedItems.map(item => {
    const productKey = String(item.productId);
    const basis = quantity ?? item.quantity;
    const allOffers = quotes.flatMap(quote => quote.items
      .filter(quoteItem => String(quoteItem.productId) === productKey)
      .map(quoteItem => annotateOffer(quote, quoteItem, productKey, basis, currentIndex)));
    // Comparación vigente: una sola oferta (la última cargada) por proveedor y
    // producto. Las anteriores se conservan en `historicalOffers`.
    const offers = allOffers.filter(offer => offer.isCurrent).sort(byLoadDesc);
    const historicalOffers = allOffers.filter(offer => !offer.isCurrent).sort(byLoadDesc);
    return {
      product: {
        id: productKey,
        name: productsById.get(productKey)?.name ?? null,
        unit: productsById.get(productKey)?.unit ?? null,
      },
      requestedQuantity: item.quantity,
      quantityBasis: basis,
      offers,
      currentOffers: offers,
      historicalOffers,
      recentPrices: offers.slice(0, 5),
    };
  });

  return {
    request: { id: String(request._id), title: request.title, status: request.status },
    products: productViews,
    note: 'La lista es informativa y no selecciona automáticamente. `offers`/`currentOffers` solo incluyen la última oferta cargada por proveedor y producto, ordenada por fecha real de carga (`priceLoadDate`); `historicalOffers` conserva las anteriores con `supersededByQuoteId`. El usuario elige manualmente por producto y cantidad.',
  };
};






