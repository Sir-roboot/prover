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

const lowerId = (value: unknown) => idOf(value).toLowerCase();

type SelectionFreshnessConflict = {
  reason: 'superseded' | 'offer-missing' | 'supplier-changed';
  productId: string;
  selectedQuoteId: string;
  supplierId: string;
  quantity: number;
  selectedLoadDate: string | null;
  currentQuoteId: string | null;
  currentLoadDate: string | null;
  currentCoversQuantity: boolean | null;
};

/**
 * Comprueba que cada línea seleccionada apunte a la última oferta cargada del
 * MISMO proveedor y producto. La comparación usa la fecha confiable de carga
 * (`priceUploadedAt` o, en ofertas manuales, `createdAt`), nunca el momento de
 * la confirmación. No cambia proveedor ni selecciona otra oferta por sí sola.
 *
 * La cantidad ofrecida de la propia oferta se valida aparte: así se conserva el
 * mensaje existente de "excede la cantidad ofrecida" y no se confunde con una
 * oferta histórica.
 */
const assessSelectionFreshness = (selections: SelectionLike[], quotes: QuoteLike[]) => {
  const index = buildCurrentOfferIndex(quotes.map(asTimedQuote));
  const byId = new Map(quotes.map(quote => [lowerId(quote._id), quote]));
  const conflicts: SelectionFreshnessConflict[] = [];
  for (const selection of selections) {
    const productId = idOf(selection.productId);
    const selectedQuoteId = idOf(selection.quoteId);
    const base = {
      productId,
      selectedQuoteId,
      supplierId: idOf(selection.supplierId),
      quantity: selection.quantity,
    };
    const quote = byId.get(lowerId(selection.quoteId));
    if (!quote) {
      conflicts.push({
        ...base,
        reason: 'offer-missing',
        selectedLoadDate: null,
        currentQuoteId: null,
        currentLoadDate: null,
        currentCoversQuantity: null,
      });
      continue;
    }
    const selectedLoadDate = loadDateIso(priceLoadDateOf(quote));
    if (!quoteItemFor(quote, selection.productId)) {
      conflicts.push({
        ...base,
        reason: 'offer-missing',
        selectedLoadDate,
        currentQuoteId: null,
        currentLoadDate: null,
        currentCoversQuantity: null,
      });
      continue;
    }
    if (referenceId(quote.supplierId) !== referenceId(selection.supplierId)) {
      conflicts.push({
        ...base,
        reason: 'supplier-changed',
        selectedLoadDate,
        currentQuoteId: null,
        currentLoadDate: null,
        currentCoversQuantity: null,
      });
      continue;
    }
    const winner = index.winnerFor(quote.supplierId, selection.productId) as unknown as QuoteLike | undefined;
    const currentQuoteId = winner ? idOf(winner._id) : null;
    if (currentQuoteId && currentQuoteId.toLowerCase() !== selectedQuoteId.toLowerCase()) {
      const currentItem = quoteItemFor(winner, selection.productId);
      conflicts.push({
        ...base,
        reason: 'superseded',
        selectedLoadDate,
        currentQuoteId,
        currentLoadDate: loadDateIso(priceLoadDateOf(winner!)),
        currentCoversQuantity: currentItem ? currentItem.quantity + 1e-9 >= selection.quantity : false,
      });
    }
  }
  return { index, byId, conflicts };
};

const freshnessConflictMessage = (conflict: SelectionFreshnessConflict) => {
  switch (conflict.reason) {
    case 'offer-missing':
      return `La oferta seleccionada para el producto ${conflict.productId} ya no existe o no incluye esa partida; vuelve a consultar y selecciona una oferta vigente.`;
    case 'supplier-changed':
      return `La oferta seleccionada para el producto ${conflict.productId} cambió de proveedor; vuelve a seleccionar sin cambio automático.`;
    case 'superseded':
      if (conflict.currentCoversQuantity === false) {
        return `La oferta vigente del producto ${conflict.productId} ya no cubre la cantidad seleccionada; ajusta la cantidad o elige otra oferta y confirma explícitamente antes de cerrar.`;
      }
      return `La selección del producto ${conflict.productId} usa una oferta histórica (${conflict.selectedQuoteId}); la última oferta cargada es ${conflict.currentQuoteId}. Actualiza y confirma el precio vigente antes de cerrar.`;
    default:
      return 'La selección contiene una oferta no vigente; vuelve a consultar el borrador.';
  }
};

type NotificationLike = Record<string, unknown> & {
  id?: unknown;
  kind?: string;
  productId: unknown;
  selectedQuoteId: unknown;
  newQuoteId?: unknown;
  newSupplierId?: unknown;
  quantity?: number;
  previousUnitPrice?: number;
  newUnitPrice?: number;
  createdAt?: Date | null;
  acknowledgedAt?: Date;
};

const notificationKey = (notification: { productId: unknown; selectedQuoteId: unknown }) =>
  `${lowerId(notification.productId)}:${lowerId(notification.selectedQuoteId)}`;

/**
 * Conserva el historial de avisos ya confirmados y mantiene accionables los
 * avisos pendientes de una línea que sigue seleccionada. Si cambió la cantidad,
 * el aviso se actualiza en lugar de desaparecer. Si la oferta que lo originó
 * dejó de ser la vigente, el aviso apunta a la última oferta cargada. Los
 * avisos de otro proveedor se conservan como informativos y nunca sustituyen la
 * selección.
 */
const reconcileNotifications = (
  existing: NotificationLike[],
  selections: SelectionLike[],
  quotes: QuoteLike[],
  conflicts: SelectionFreshnessConflict[],
  now: Date,
) => {
  const conflictByKey = new Map(conflicts.map(conflict => [
    `${lowerId(conflict.productId)}:${lowerId(conflict.selectedQuoteId)}`,
    conflict,
  ]));
  const quotesById = new Map(quotes.map(quote => [lowerId(quote._id), quote]));
  const selectionFor = (notification: NotificationLike) => selections.find(selection =>
    lowerId(selection.productId) === lowerId(notification.productId)
    && lowerId(selection.quoteId) === lowerId(notification.selectedQuoteId));
  const kept: NotificationLike[] = [];
  const pendingKeys = new Set<string>();

  for (const notification of existing) {
    if (notification.acknowledgedAt) {
      kept.push({ ...notification });
      continue;
    }
    const selection = selectionFor(notification);
    if (!selection) continue;
    if (notification.kind !== 'same-supplier') {
      kept.push({ ...notification, quantity: selection.quantity });
      continue;
    }
    const conflict = conflictByKey.get(notificationKey(notification));
    if (!conflict) continue; // La oferta seleccionada ya es la vigente.
    const winner = conflict.currentQuoteId ? quotesById.get(lowerId(conflict.currentQuoteId)) : undefined;
    const winnerItem = winner ? quoteItemFor(winner, selection.productId) : undefined;
    const priced = winnerItem ? priceQuoteItem(winnerItem, selection.quantity) : null;
    kept.push({
      ...notification,
      quantity: selection.quantity,
      previousUnitPrice: selection.unitPrice,
      ...(winner ? { newQuoteId: winner._id, newSupplierId: winner.supplierId } : {}),
      ...(priced ? { newUnitPrice: priced.effectiveUnitPrice } : {}),
      ...(winner && priceLoadDateOf(winner) ? { createdAt: priceLoadDateOf(winner) } : {}),
    });
    pendingKeys.add(notificationKey(notification));
  }

  for (const conflict of conflicts) {
    const key = `${lowerId(conflict.productId)}:${lowerId(conflict.selectedQuoteId)}`;
    if (pendingKeys.has(key) || !conflict.currentQuoteId) continue;
    const selection = selections.find(candidate =>
      lowerId(candidate.productId) === lowerId(conflict.productId)
      && lowerId(candidate.quoteId) === lowerId(conflict.selectedQuoteId));
    const winner = quotesById.get(lowerId(conflict.currentQuoteId));
    const winnerItem = selection && winner ? quoteItemFor(winner, selection.productId) : undefined;
    if (!selection || !winner || !winnerItem) continue;
    const priced = priceQuoteItem(winnerItem, selection.quantity);
    kept.push({
      id: new mongoose.Types.ObjectId(),
      kind: 'same-supplier',
      productId: selection.productId,
      selectedQuoteId: selection.quoteId,
      newQuoteId: winner._id,
      newSupplierId: winner.supplierId,
      quantity: selection.quantity,
      previousUnitPrice: selection.unitPrice,
      newUnitPrice: priced.effectiveUnitPrice,
      createdAt: priceLoadDateOf(winner) ?? now,
    });
    pendingKeys.add(key);
  }

  return kept;
};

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
  const freshness = assessSelectionFreshness(selections, recentQuoteList);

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
  if (freshness.conflicts.length) {
    blockingReasons.push(
      `Hay ${freshness.conflicts.length} selección(es) con una oferta que ya no es la vigente; actualiza y confirma el precio antes de cerrar`,
    );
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
    // Selecciones que ya no apuntan a la última oferta cargada del mismo
    // proveedor y producto. Es informativo para el cliente y bloquea el cierre.
    staleSelections: freshness.conflicts,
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
      // El esquema Mongoose marca `maxRepetitions` como opcional porque su
      // declaración no usa `required` (así admite `null`); la validación de
      // negocio ya garantizó que esté presente al crear la oferta.
      const priced = priceQuoteItem(quoteItem as unknown as QuoteItemLike, item.quantity);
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

    // Se leen todas las ofertas de los productos seleccionados dentro de la
    // misma instantánea. Así el aviso no se puede perder al cambiar la cantidad:
    // si la oferta elegida dejó de ser la vigente, se conserva o se refresca un
    // aviso pendiente y el cierre queda bloqueado hasta una confirmación explícita.
    const allQuotes = await Quote.find({
      requestId: request._id,
      'items.productId': { $in: selections.map(selection => selection.productId) },
    }).session(session).lean() as unknown as QuoteLike[];
    const freshness = assessSelectionFreshness(selections, allQuotes);
    const notifications = reconcileNotifications(
      (existing?.notifications ?? []) as unknown as NotificationLike[],
      selections,
      allQuotes,
      freshness.conflicts,
      now,
    );

    const history = [
      ...(existing ? [] : [{ action: 'draft-created' as const, at: now, detail: 'Borrador de compra creado' }]),
      {
        action: 'selection-updated' as const,
        at: now,
        detail: `${selections.length} partida(s) seleccionada(s)${freshness.conflicts.length
          ? `; ${freshness.conflicts.length} selección(es) usan una oferta no vigente y requieren confirmación`
          : ''}`,
      },
    ];

    // Misma escritura que serializa el alta de ofertas y el cierre: si la
    // solicitud se cerró mientras se preparaba el borrador, se aborta con 409.
    // `purchaseMode` impide que la selección anterior cierre en paralelo y deje
    // este borrador abierto sobre una solicitud ya cerrada.
    const requestWrite = await QuoteRequest.findOneAndUpdate(
      { _id: request._id, status: 'open', purchaseMode: { $ne: 'legacy' } },
      { $inc: { offersRevision: 1 }, $set: { purchaseMode: 'draft' } },
      { session, timestamps: false },
    );
    if (!requestWrite) throw httpError(409, 'La solicitud cambió; vuelve a consultarla');

    try {
      await PurchaseDraft.findOneAndUpdate(
        { requestId: request._id, status: 'draft' },
        {
          $set: { selections, notifications },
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

    // Se cargan todas las ofertas de la solicitud, no solo las seleccionadas:
    // para saber si una línea es la vigente hay que comparar con las cargas
    // posteriores del mismo proveedor y producto.
    const quotes = await Quote.find({ requestId: request._id }).session(session).lean() as unknown as QuoteLike[];
    const quotesById = new Map(quotes.map(quote => [lowerId(quote._id), quote]));
    const missingQuotes = selections.some(selection => !quotesById.has(lowerId(selection.quoteId)));
    if (missingQuotes) throw httpError(409, 'Una cotización del borrador ya no existe');
    const selectedByOffer = new Map<string, number>();
    for (const selection of selections) {
      const quote = quotesById.get(lowerId(selection.quoteId));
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
    // Aunque no quede ningún aviso pendiente, ninguna línea puede cerrarse con
    // una oferta histórica. La verificación se repite aquí dentro de la
    // transacción para que un guardado o una carga concurrente no la evada.
    const freshness = assessSelectionFreshness(selections, quotes);
    if (freshness.conflicts.length) {
      throw httpError(409, freshnessConflictMessage(freshness.conflicts[0]));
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






