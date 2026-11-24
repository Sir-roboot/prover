import mongoose, { ClientSession } from 'mongoose';
import { Department, Product, PurchaseDraft, Quote, QuoteRequest, Supplier } from './models';
import { calculatePrice, PricingRule } from './pricing';
import { LotDiscount, lotDiscountError, priceQuoteItem } from './lotPricing';
import { httpError } from './http';
import {
  buildCurrentOfferIndex,
  quoteLoadDate,
  referenceId,
  TimedQuote,
} from './offerFreshness';

export type QuoteItemInput = {
  productId: string;
  quantity: number;
  unitCost: number;
  discount?: LotDiscount;
  /** Nota de revisión opcional; se conserva con la partida y el historial. */
  note?: string;
};

export type CreateQuoteInput = {
  supplierId: string;
  items: QuoteItemInput[];
  extraCharges: number;
  deliveryDays: number;
  paymentTerms: string;
  sourceChannel: string;
};

/**
 * Metadatos internos para la integración de importación. El controlador HTTP
 * de altas manuales no acepta `priceUploadedAt` del cliente: la fecha de carga
 * debe provenir del servidor que observa el archivo.
 */
export type CreateQuoteOptions = {
  priceUploadedAt?: Date;
  priceSource?: 'manual' | 'import';
  /**
   * Adjunto de evidencia ya almacenado (nombre seguro del directorio de
   * adjuntos). Solo lo aporta la confirmación de importación dentro de su
   * transacción. El alta manual HTTP no acepta este campo del cliente.
   */
  attachment?: string;
};


const transactionOptions = {
  readConcern: { level: 'snapshot' as const },
  writeConcern: { w: 'majority' as const },
};

const runInTransaction = async <T>(work: (session: ClientSession) => Promise<T>): Promise<T> => {
  const session = await mongoose.startSession();
  try {
    // withTransaction reintenta ante errores transitorios (incluye WriteConflict)
    // y confirma con majority. La lógica del callback debe ser idempotente.
    return await session.withTransaction(() => work(session), transactionOptions);
  } finally {
    await session.endSession();
  }
};

const roundMoney = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;

type DraftSelectionLike = {
  productId: unknown;
  quoteId: unknown;
  supplierId: unknown;
  quantity: number;
  unitPrice: number;
};

type QuoteItemLike = {
  productId: unknown;
  quantity: number;
  unitCost: number;
  discount?: LotDiscount;
};

type OfferQuoteLike = TimedQuote & {
  supplierId: unknown;
  items: QuoteItemLike[];
};

type SelectedQuoteLike = {
  _id: unknown;
  requestId?: unknown;
  items?: unknown;
};

/**
 * Cuando se registra una oferta nueva, el borrador de compra se entera de los
 * precios recientes. Solo notifica si la oferta es la vigente para su proveedor
 * y producto (según la fecha real de carga), puede cubrir la cantidad ya elegida
 * y cambia el precio unitario efectivo.
 *
 * - `same-supplier`: el usuario podrá confirmar y la selección se actualizará a
 *   esta oferta nueva, recalculando importes.
 * - `other-supplier`: es informativa. Confirmarla no cambia de proveedor.
 */
const notifyDraftOfOffer = async (
  session: ClientSession,
  requestId: unknown,
  quote: OfferQuoteLike,
  at: Date,
) => {
  const draft = await PurchaseDraft.findOne({ requestId, status: 'draft' }).session(session);
  if (!draft) return;

  const selections = (draft.selections ?? []) as unknown as DraftSelectionLike[];
  if (!selections.length) return;

  // Se comparan todas las ofertas de la solicitud para saber cuál es la
  // vigente. La recién creada puede ser histórica si otra carga posterior ya
  // fue confirmada antes (recargas fuera de orden).
  const relatedQuotes = await Quote.find({
    requestId,
    'items.productId': { $in: selections.map(selection => selection.productId) },
  }).session(session).lean() as unknown as TimedQuote[];
  const index = buildCurrentOfferIndex(relatedQuotes);

  const quoteItems = quote.items as QuoteItemLike[];
  const loadDate = quoteLoadDate(quote) ?? at;
  const notifications = selections.flatMap(selection => {
    const item = quoteItems.find(candidate => String(candidate.productId) === String(selection.productId));
    if (!item || item.quantity + 1e-9 < selection.quantity) return [];
    if (!index.isCurrentItem(quote, selection.productId)) return [];
    let priced;
    try {
      priced = priceQuoteItem(item, selection.quantity);
    } catch {
      return [];
    }
    const sameSupplier = referenceId(quote.supplierId) === referenceId(selection.supplierId);
    // Una oferta del mismo proveedor reemplaza la seleccionada aunque el precio
    // sea igual: el usuario debe confirmar la vigencia para cerrar. Las ofertas
    // de otro proveedor con el mismo precio siguen siendo solo informativas y no
    // se notifican.
    if (!sameSupplier && Math.abs(priced.effectiveUnitPrice - selection.unitPrice) < 0.0001) return [];
    return [{
      id: new mongoose.Types.ObjectId(),
      kind: sameSupplier ? 'same-supplier' as const : 'other-supplier' as const,
      productId: selection.productId,
      selectedQuoteId: selection.quoteId,
      newQuoteId: quote._id ?? quote.id,
      newSupplierId: quote.supplierId,
      quantity: selection.quantity,
      previousUnitPrice: selection.unitPrice,
      newUnitPrice: priced.effectiveUnitPrice,
      createdAt: loadDate,
    }];
  });

  if (!notifications.length) return;

  // Solo la notificación pendiente más reciente por producto, selección y tipo
  // queda accionable. Las anteriores se conservan marcadas como `stale`, con su
  // ID y fechas, para auditar y para responder con claridad si alguien intenta
  // confirmar una notificación que ya fue reemplazada.
  //
  // Las notificaciones anteriores a `kind` se clasifican comparando su proveedor
  // nuevo con la selección; así también se reemplazan correctamente.
  const kindOf = (notification: { kind?: string; newSupplierId?: unknown; productId: unknown; selectedQuoteId: unknown }) => {
    if (notification.kind === 'same-supplier' || notification.kind === 'other-supplier') return notification.kind;
    const selection = selections.find(candidate =>
      String(candidate.productId) === String(notification.productId)
      && String(candidate.quoteId) === String(notification.selectedQuoteId));
    return selection && referenceId(notification.newSupplierId) === referenceId(selection.supplierId)
      ? 'same-supplier'
      : 'other-supplier';
  };
  const replacedKeys = new Set(notifications.map(notification =>
    `${notification.productId}:${notification.selectedQuoteId}:${notification.kind}`));
  const existing = draft.notifications ?? [];
  for (const notification of existing) {
    const key = `${notification.productId}:${notification.selectedQuoteId}:${kindOf(notification)}`;
    if (!notification.acknowledgedAt && replacedKeys.has(key)) {
      notification.acknowledgedAt = at;
      notification.resolvedAt = at;
      notification.resolution = 'stale';
    }
  }

  draft.set('notifications', [...existing, ...notifications]);
  draft.markModified('notifications');
  await draft.save({ session });
};



/**
 * Punto único de serialización con el cierre: actualiza la solicitud solo si
 * sigue abierta e incrementa `offersRevision`. Debe ejecutarse dentro de la
 * transacción que escribirá ofertas o partidas nuevas. Si el cierre ganó,
 * responde 409 y el llamador aborta sin dejar escrituras parciales.
 */
export const lockRequestForOfferWrite = async (session: ClientSession, requestId: string) => {
  const request = await QuoteRequest.findOneAndUpdate(
    { _id: requestId, status: 'open' },
    { $inc: { offersRevision: 1 } },
    { new: true, session, timestamps: false },
  );
  if (!request) {
    const exists = await QuoteRequest.findOne({ _id: requestId }, { _id: 1 }).session(session).lean();
    throw exists ? httpError(409, 'La solicitud está cerrada') : httpError(404, 'Solicitud no encontrada');
  }
  return request;
};

/**
 * Núcleo de alta de oferta que puede participar en una transacción ya abierta.
 * La importación lo reutiliza para guardar varias ofertas y la revisión de
 * forma atómica. No inicia ni termina sesión: el llamador controla la
 * transacción y los reintentos.
 *
 * La escritura condicional de la solicitud ({ status: 'open' } + $inc de
 * `offersRevision`) serializa el alta con el cierre y la reapertura: si el
 * cierre gana, el alta no encuentra la solicitud abierta y aborta con 409 sin
 * insertar la oferta; si el alta gana, la oferta queda confirmada antes de que
 * el cierre pueda continuar. No se usa una comprobación previa fuera de la
 * transacción.
 *
 * - `exactItems`: contrato anterior; la oferta cubre todas las partidas con la
 *   cantidad exacta solicitada.
 * - `exactItems = false`: flujo nuevo; el proveedor puede ofrecer un subconjunto
 *   de productos y cantidades menores o iguales a las solicitadas. La selección
 *   manual posterior decide cuánto comprar a cada proveedor.
 */
export const createQuoteInTransaction = async (
  session: ClientSession,
  requestId: string,
  input: CreateQuoteInput,
  exactItems: boolean,
  options?: CreateQuoteOptions,
) => {
    const invalidDiscount = input.items.find(item => item.discount && lotDiscountError(item.discount));
    if (invalidDiscount) throw httpError(400, lotDiscountError(invalidDiscount.discount) ?? 'Descuento por lote inválido');
    if (input.items.some(item => item.discount && item.discount.normalPrice !== item.unitCost)) {
      throw httpError(400, 'El costo unitario debe coincidir con el precio normal del lote');
    }
    const invalidNote = input.items.find(item => item.note !== undefined
      && (typeof item.note !== 'string' || item.note.trim().length > 500));
    if (invalidNote) throw httpError(400, 'La nota de la partida no es válida');

    const request = await lockRequestForOfferWrite(session, requestId);

    const expected = new Map(request.items.map(item => [String(item.productId).toLowerCase(), item.quantity]));
    const ids = input.items.map(item => item.productId.toLowerCase());
    if (!input.items.length || new Set(ids).size !== ids.length) {
      throw httpError(400, 'Las partidas no corresponden a la solicitud');
    }
    if (exactItems) {
      if (ids.length !== expected.size || input.items.some(item => expected.get(item.productId.toLowerCase()) !== item.quantity)) {
        throw httpError(400, 'Las partidas no corresponden a la solicitud');
      }
    } else {
      if (input.items.some(item => !expected.has(item.productId.toLowerCase()))) {
        throw httpError(400, 'Las partidas no pertenecen a la solicitud');
      }
      if (input.items.some(item => item.quantity > (expected.get(item.productId.toLowerCase()) ?? 0) + 1e-9)) {
        throw httpError(409, 'La cantidad ofrecida excede la cantidad solicitada');
      }
    }

    const supplier = await Supplier.findOne({ _id: input.supplierId }, { _id: 1 }).session(session).lean();
    if (!supplier) throw httpError(404, 'Proveedor no encontrado');

    const products = await Product.find({ _id: { $in: input.items.map(item => item.productId) } }).session(session);
    const departments = await Department.find({ _id: { $in: products.map(product => product.departmentId) } }).session(session);
    const productsById = new Map(products.map(product => [String(product._id), product]));
    const departmentsById = new Map(departments.map(department => [String(department._id), department]));
    const calculatedAt = new Date();
    const itemsWithPrices = input.items.map(item => {
      const product = productsById.get(item.productId.toLowerCase());
      const department = product && departmentsById.get(String(product.departmentId));
      if (!product || !department) throw httpError(409, 'El producto no tiene una regla de precios válida');
      const selected = product.pricing ?? department.pricing;
      const rule: PricingRule = { method: selected.method, rate: selected.rate, taxes: selected.taxes.map(tax => ({ name: tax.name, rate: tax.rate })) };
      try {
        return {
          productId: item.productId,
          quantity: item.quantity,
          unitCost: item.unitCost,
          ...(item.discount ? { discount: { ...item.discount } } : {}),
          ...(item.note && item.note.trim() ? { note: item.note.trim() } : {}),
          suggestedPrice: { source: product.pricing ? 'product' : 'department', ...calculatePrice(item.unitCost, rule), calculatedAt },
        };
      } catch {
        throw httpError(409, 'El producto no tiene una regla de precios válida');
      }
    });

    const linesSubtotal = input.items.reduce((sum, item) =>
      sum + (item.discount ? priceQuoteItem(item, item.quantity).subtotal : item.quantity * item.unitCost), 0);
    const total = roundMoney(linesSubtotal + input.extraCharges);
    const priceUploadedAt = options?.priceUploadedAt ? new Date(options.priceUploadedAt) : undefined;
    if (priceUploadedAt && Number.isNaN(priceUploadedAt.getTime())) {
      throw httpError(400, 'La fecha de carga de la oferta es inválida');
    }
    const priceSource = options?.priceSource ?? (priceUploadedAt ? 'import' : 'manual');
    if (priceSource !== 'manual' && priceSource !== 'import') {
      throw httpError(400, 'El origen del precio debe ser manual o import');
    }
    const attachment = options?.attachment;
    if (attachment !== undefined && (typeof attachment !== 'string' || !attachment.trim())) {
      throw httpError(400, 'El adjunto de la oferta no es válido');
    }
    if (priceSource === 'import' && !priceUploadedAt) {
      // La integración de importación debe aportar la fecha observada por el
      // servidor; nunca se acepta una fecha proporcionada por el cliente HTTP.
      throw httpError(400, 'La importación requiere la fecha real de carga del servidor');
    }
    const [quote] = await Quote.create([{
      supplierId: input.supplierId,
      deliveryDays: input.deliveryDays,
      paymentTerms: input.paymentTerms,
      sourceChannel: input.sourceChannel,
      extraCharges: input.extraCharges,
      items: itemsWithPrices,
      requestId: request.id,
      total,
      priceSource,
      ...(priceUploadedAt ? { priceUploadedAt } : {}),
      ...(attachment ? { attachment } : {}),
    }], { session });

    await notifyDraftOfOffer(session, request._id, quote as unknown as OfferQuoteLike, calculatedAt);
    return quote;
};

/**
 * Ejecuta trabajo en una transacción de MongoDB con las mismas garantías que
 * las altas manuales. Lo usa la importación para envolver varias ofertas.
 */
export const runOfferTransaction = runInTransaction;

const createQuoteWithMode = (
  requestId: string,
  input: CreateQuoteInput,
  exactItems: boolean,
  options?: CreateQuoteOptions,
) => runInTransaction(session => createQuoteInTransaction(session, requestId, input, exactItems, options));

/** Oferta parcial dentro de una sesión compartida; usada por la importación. */
export const createOfferInTransaction = (
  session: ClientSession,
  requestId: string,
  input: CreateQuoteInput,
  options?: CreateQuoteOptions,
) => createQuoteInTransaction(session, requestId, input, false, options);

/** Contrato anterior: la oferta debe cubrir todas las partidas con la cantidad exacta. */
export const createQuote = (requestId: string, input: CreateQuoteInput, options?: CreateQuoteOptions) =>
  createQuoteWithMode(requestId, input, true, options);

/** Flujo nuevo: oferta parcial por producto, con descuentos por lote opcionales. */
export const createOffer = (requestId: string, input: CreateQuoteInput, options?: CreateQuoteOptions) =>
  createQuoteWithMode(requestId, input, false, options);

export const createQuoteRequest = (fields: Record<string, unknown>) => QuoteRequest.create(fields);

export const listQuoteRequests = () => QuoteRequest.find().sort({ createdAt: -1 });

export const findQuoteRequest = (id: string) => QuoteRequest.findById(id);

/**
 * Consulta liviana para compatibilidad: los endpoints anteriores de selección y
 * reapertura no deben usarse cuando existe un borrador de pedidos. Se omite si
 * Mongoose no está conectado para no romper pruebas unitarias con modelos mock.
 */
const findDraftState = async (requestId: unknown) => {
  if (mongoose.connection.readyState !== 1) return null;
  return PurchaseDraft.findOne({ requestId }).select('status').lean();
};

// El usuario elige manualmente entre las ofertas (incluidas las empatadas). No hay elección automática.
export const selectQuote = async (requestId: string, quoteId: string) => {
  let quote: SelectedQuoteLike | null = null;

  // Se reintenta solo si la revisión de ofertas cambió entre la lectura y la
  // escritura. Un cierre o un borrador que ganen se informan de inmediato y
  // nunca se reintentan contra una solicitud ya decidida.
  for (let attempt = 0; attempt < 20; attempt += 1) {
    // `offersRevision` es interno (`select: false`): se incluye para que el
    // cierre anterior detecte si una oferta nueva se confirmó entre la lectura
    // y la escritura. `purchaseMode` también es interno.
    const request = await QuoteRequest.findById(requestId, '+offersRevision +purchaseMode');
    if (!request) throw httpError(404, 'Solicitud no encontrada');
    if (!quote) {
      const found = await Quote.findById(quoteId);
      if (!found) throw httpError(404, 'Cotización no encontrada');
      quote = found as unknown as SelectedQuoteLike;
    }
    if (String(quote.requestId) !== String(request._id)) throw httpError(409, 'La cotización pertenece a otra solicitud');
    if (request.status !== 'open') throw httpError(409, 'La solicitud está cerrada');
    const draft = await findDraftState(request._id);
    if (draft) {
      // Cualquier borrador (abierto o cerrado) manda sobre la vía anterior. Si
      // se ignorara uno cerrado, la solicitud quedaría cerrada por una vía
      // distinta a la que contiene los pedidos y sería imposible reabrirla.
      throw httpError(
        409,
        draft.status === 'draft'
          ? 'La solicitud tiene un borrador de pedidos; usa POST /api/quote-requests/:id/draft/close'
          : 'El borrador de pedidos está cerrado; usa POST /api/quote-requests/:id/draft/reopen',
      );
    }

    // La vía anterior cierra con una sola oferta. No debe aceptar una oferta
    // que no cubra todas las partidas solicitadas ni una que ya haya sido
    // reemplazada por una carga posterior del mismo proveedor y producto.
    const quoteItems = quote.items as unknown as QuoteItemLike[];
    const incomplete = request.items.some(item => {
      const offered = quoteItems.find(candidate => String(candidate.productId) === String(item.productId));
      return !offered || offered.quantity + 1e-9 < item.quantity;
    });
    if (incomplete) {
      throw httpError(409, 'La cotización está incompleta para la solicitud; usa el borrador de pedidos para comprar cantidades o productos parciales');
    }
    const relatedQuotes = await Quote.find({ requestId: request._id }).lean() as unknown as TimedQuote[];
    const currentIndex = buildCurrentOfferIndex(relatedQuotes);
    const obsolete = request.items.some(item => !currentIndex.isCurrentItem(quote as unknown as TimedQuote, item.productId));
    if (obsolete) {
      throw httpError(409, 'La cotización ya no es la vigente para el mismo proveedor y producto; actualiza y confirma el precio actual en el borrador antes de cerrar');
    }

    // Regla equivalente a una transacción: la escritura compara la revisión de
    // ofertas y el modo de compra del mismo documento que escribe `saveDraft`.
    // Si un borrador o una oferta ganan entre la lectura y esta escritura, la
    // condición falla y la selección no cierra nada. Si esta selección gana,
    // `saveDraft` no puede crear el borrador porque verá `purchaseMode: legacy`.
    const revision = (request as unknown as { offersRevision?: number }).offersRevision ?? 0;
    const revisionCondition = revision === 0
      ? { $or: [{ offersRevision: 0 }, { offersRevision: { $exists: false } }] }
      : { offersRevision: revision };
    const updated = await QuoteRequest.findOneAndUpdate(
      {
        _id: request._id,
        status: 'open',
        purchaseMode: { $ne: 'draft' },
        ...revisionCondition,
      },
      {
        $set: { status: 'closed', selectedQuoteId: quote._id, purchaseMode: 'legacy' },
        $push: { decisionHistory: { action: 'selected', quoteId: quote._id, at: new Date() } },
      },
      { new: true, runValidators: true },
    );
    if (updated) return updated;

    // La escritura perdió: se consulta el estado actual antes de reintentar para
    // no insistir contra un cierre o un borrador ya confirmados.
    const latest = await QuoteRequest.findById(request._id, '+offersRevision +purchaseMode');
    if (!latest) throw httpError(404, 'Solicitud no encontrada');
    if (latest.status !== 'open') throw httpError(409, 'La solicitud está cerrada');
    const latestDraft = await findDraftState(request._id);
    if (latestDraft) {
      throw httpError(409, latestDraft.status === 'draft'
        ? 'La solicitud tiene un borrador de pedidos; usa POST /api/quote-requests/:id/draft/close'
        : 'El borrador de pedidos está cerrado; usa POST /api/quote-requests/:id/draft/reopen');
    }
    // Breve espera para no competir en bucle cerrado con una ráfaga de altas.
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw httpError(409, 'La solicitud ya fue cerrada por otra selección');
};

// Reabrir no envía ni cancela pedidos: solo permite corregir la decisión interna.
export const reopenQuoteRequest = async (requestId: string) => {
  const request = await QuoteRequest.findById(requestId);
  if (!request) throw httpError(404, 'Solicitud no encontrada');
  if (request.status !== 'closed') throw httpError(409, 'La solicitud ya está abierta');
  const draft = await findDraftState(request._id);
  if (draft) throw httpError(409, 'La compra se reabre con POST /api/quote-requests/:id/draft/reopen');

  const previousQuote = request.selectedQuoteId;
  const event = {
    action: 'reopened' as const,
    ...(previousQuote ? { quoteId: previousQuote } : {}),
    at: new Date(),
  };
  const updated = await QuoteRequest.findOneAndUpdate(
    {
      _id: request._id,
      status: 'closed',
      selectedQuoteId: previousQuote ?? null,
      // Una solicitud cerrada por el borrador solo se reabre por su endpoint.
      purchaseMode: { $ne: 'draft' },
    },
    {
      $set: { status: 'open' },
      $unset: { selectedQuoteId: 1, purchaseMode: 1 },
      $push: { decisionHistory: event },
    },
    { new: true, runValidators: true },
  );
  if (!updated) throw httpError(409, 'La solicitud cambió; vuelve a consultarla');
  return updated;
};

type ComparableItem = {
  productId?: unknown;
  quantity?: number;
  unitCost?: number;
  discount?: LotDiscount | null;
};

type ComparableQuote = {
  _id?: unknown;
  id?: string;
  supplierId?: unknown;
  createdAt?: Date | string;
  priceUploadedAt?: Date | string;
  priceSource?: string;
  total?: number;
  items?: ComparableItem[];
  toObject?: (options?: Record<string, unknown>) => Record<string, unknown>;
};

type ComparableQuoteView = ComparableQuote & {
  priceLoadDate: string | null;
  priceSource: string;
  isCurrent: boolean;
  currentProducts: string[];
  supersededProducts: string[];
  supersededBy: Record<string, string>;
};

type OfferPriceView = {
  quoteId: string;
  supplierId: string | null;
  supplierName: string | null;
  offeredQuantity: number;
  coversRequestedQuantity: boolean;
  /** Cantidad usada para calcular el precio: la solicitada si la oferta la cubre. */
  quantityPriced: number;
  unitCost: number | null;
  discount: LotDiscount | null;
  unitPrice: number | null;
  subtotal: number | null;
  priceLoadDate: string | null;
  priceSource: string;
};

/** Oferta vigente ordenada por costo unitario anunciado, sin aplicar lotes. */
type OfferUnitCostView = {
  quoteId: string;
  supplierId: string | null;
  supplierName: string | null;
  /** `unitCost` anunciado por el proveedor; no es un precio promocional aplicado. */
  announcedUnitCost: number | null;
  /**
   * Representación de 4 decimales del costo anunciado, solo para mostrar.
   * No se usa para ordenar, agrupar ni decidir empates: `announcedUnitCost`
   * conserva el valor completo aceptado por el contrato.
   */
  displayUnitCost: number | null;
  offeredQuantity: number;
  coversRequestedQuantity: boolean;
  /** Reglas por lote tal como se anunciaron; no incluyen una aplicación concreta. */
  lotConditions: LotDiscount | null;
  priceLoadDate: string | null;
  priceSource: string;
  /** Posición por costo anunciado (1 = menor). Los empates comparten posición. */
  rank: number | null;
  /** `true` si otra oferta vigente anuncia el mismo costo unitario. */
  tied: boolean;
};

type AnnouncedUnitCostTie = {
  rank: number;
  announcedUnitCost: number;
  quoteIds: string[];
};

const comparableQuoteId = (quote: ComparableQuote) => quote.id ?? (quote._id ? String(quote._id) : '');

/** Nombre del proveedor cuando `supplierId` viene popularizado; si no, `null`. */
const supplierNameOf = (reference: unknown) => {
  if (!reference || typeof reference !== 'object') return null;
  const name = (reference as { name?: unknown }).name;
  return typeof name === 'string' ? name : null;
};

const offerPriceView = (quote: ComparableQuoteView, item: ComparableItem, requestedQuantity: number): OfferPriceView => {
  const offeredQuantity = Number(item.quantity ?? 0);
  const coversRequestedQuantity = offeredQuantity + 1e-9 >= requestedQuantity;
  const quantityPriced = coversRequestedQuantity ? requestedQuantity : offeredQuantity;
  let unitPrice: number | null = null;
  let subtotal: number | null = null;
  if (Number.isFinite(item.unitCost) && quantityPriced > 0) {
    try {
      const priced = priceQuoteItem(
        { unitCost: Number(item.unitCost), discount: item.discount ?? undefined },
        quantityPriced,
      );
      unitPrice = priced.effectiveUnitPrice;
      subtotal = priced.subtotal;
    } catch {
      unitPrice = null;
      subtotal = null;
    }
  }
  return {
    quoteId: comparableQuoteId(quote),
    supplierId: quote.supplierId === undefined || quote.supplierId === null ? null : referenceId(quote.supplierId),
    supplierName: supplierNameOf(quote.supplierId),
    offeredQuantity,
    coversRequestedQuantity,
    quantityPriced,
    unitCost: Number.isFinite(item.unitCost) ? Number(item.unitCost) : null,
    discount: item.discount ?? null,
    unitPrice,
    subtotal,
    priceLoadDate: quote.priceLoadDate,
    priceSource: quote.priceSource,
  };
};

/**
 * Representación de 4 decimales para mostrar el costo anunciado. Es solo
 * informativa: NUNCA se usa para ordenar, agrupar ni declarar empates. El
 * contrato guarda `unitCost` como número y acepta más de cuatro decimales; por
 * eso 10.00001 y 10.00002 son importes distintos.
 */
const displayAnnouncedUnitCost = (value: number) =>
  Math.round((value + Number.EPSILON) * 10000) / 10000;

/**
 * Ordena TODAS las ofertas vigentes de un producto por costo unitario anunciado.
 *
 * Criterios deliberados:
 * - Se compara el valor almacenado de `unitCost` sin redondear. El contrato
 *   acepta más de cuatro decimales; 10.00001 y 10.00002 son importes distintos
 *   y no pueden declararse empatados. `displayUnitCost` es solo presentación.
 * - No se comparan subtotales: cada oferta puede tener una cantidad disponible
 *   distinta y un subtotal no es comparable entre cantidades diferentes.
 * - Tampoco se deduce un precio promocional: sin una cantidad elegida no se sabe
 *   cuántos lotes completos aplican. Las reglas se exponen en `lotConditions`.
 * - El orden es solo informativo; nunca elige proveedor ni desempata a favor de
 *   ninguno. Dentro de un empate el orden solo es estable (proveedor y oferta).
 * - Las ofertas sin costo anunciado válido se conservan al final, sin posición.
 */
const rankOffersByAnnouncedUnitCost = (offers: OfferPriceView[]) => {
  const priced = offers
    .filter(offer => offer.unitCost !== null && Number.isFinite(offer.unitCost))
    .sort((left, right) => {
      // Comparación exacta con el número almacenado. El contrato acepta todos
      // los decimales de `unitCost`; redondear aquí ordenaría mal y convertiría
      // importes distintos en un empate falso.
      if (left.unitCost! !== right.unitCost!) return left.unitCost! < right.unitCost! ? -1 : 1;
      // Desempate estable para la salida; no expresa preferencia por proveedor.
      const bySupplier = (left.supplierId ?? '').localeCompare(right.supplierId ?? '');
      return bySupplier !== 0 ? bySupplier : left.quoteId.localeCompare(right.quoteId);
    });

  const groups: { announcedUnitCost: number; offers: OfferPriceView[] }[] = [];
  for (const offer of priced) {
    const announcedUnitCost = offer.unitCost!;
    const current = groups[groups.length - 1];
    // Empate real: mismo valor almacenado. No se agrupa por representación.
    if (current && current.announcedUnitCost === announcedUnitCost) current.offers.push(offer);
    else groups.push({ announcedUnitCost, offers: [offer] });
  }

  const currentOffersByUnitCost: OfferUnitCostView[] = [];
  const announcedUnitCostTies: AnnouncedUnitCostTie[] = [];
  groups.forEach((group, index) => {
    const rank = index + 1;
    const tied = group.offers.length > 1;
    for (const offer of group.offers) {
      currentOffersByUnitCost.push({
        quoteId: offer.quoteId,
        supplierId: offer.supplierId,
        supplierName: offer.supplierName,
        announcedUnitCost: group.announcedUnitCost,
        displayUnitCost: displayAnnouncedUnitCost(group.announcedUnitCost),
        offeredQuantity: offer.offeredQuantity,
        coversRequestedQuantity: offer.coversRequestedQuantity,
        lotConditions: offer.discount,
        priceLoadDate: offer.priceLoadDate,
        priceSource: offer.priceSource,
        rank,
        tied,
      });
    }
    if (tied) {
      announcedUnitCostTies.push({
        rank,
        announcedUnitCost: group.announcedUnitCost,
        quoteIds: group.offers.map(offer => offer.quoteId).sort(),
      });
    }
  });

  // Sin costo anunciado no hay posición comparable; la oferta sigue visible.
  const unpriced = offers
    .filter(offer => offer.unitCost === null || !Number.isFinite(offer.unitCost))
    .sort((left, right) => {
      const bySupplier = (left.supplierId ?? '').localeCompare(right.supplierId ?? '');
      return bySupplier !== 0 ? bySupplier : left.quoteId.localeCompare(right.quoteId);
    });
  for (const offer of unpriced) {
    currentOffersByUnitCost.push({
      quoteId: offer.quoteId,
      supplierId: offer.supplierId,
      supplierName: offer.supplierName,
      announcedUnitCost: null,
      displayUnitCost: null,
      offeredQuantity: offer.offeredQuantity,
      coversRequestedQuantity: offer.coversRequestedQuantity,
      lotConditions: offer.discount,
      priceLoadDate: offer.priceLoadDate,
      priceSource: offer.priceSource,
      rank: null,
      tied: false,
    });
  }

  const lowest = groups[0];
  return {
    currentOffersByUnitCost,
    lowestAnnouncedUnitCost: lowest?.announcedUnitCost ?? null,
    lowestAnnouncedUnitCostQuoteIds: lowest
      ? lowest.offers.map(offer => offer.quoteId).sort()
      : [],
    announcedUnitCostTies,
  };
};

/**
 * Comparación compatible: conserva `quotes` con todas las ofertas, pero añade
 * `isCurrent`, `priceLoadDate` y `supersededProducts` para que nadie confunda
 * una oferta histórica con la vigente. `currentQuotes` y `historicalQuotes`
 * permiten decidir solo con precios vigentes.
 *
 * La vigencia se determina por `priceUploadedAt` (fecha real de carga que
 * suministra el servidor de importación) y usa `createdAt` solo como respaldo
 * para ofertas manuales. El orden de confirmación no influye.
 */
export const compareQuotes = async (requestId: string) => {
  const request = await QuoteRequest.findById(requestId);
  if (!request) throw httpError(404, 'Solicitud no encontrada');
  const quotes = await Quote.find({ requestId: request.id }).populate('supplierId', 'name').sort({ total: 1 });
  const index = buildCurrentOfferIndex(quotes as unknown as TimedQuote[]);

  const annotated: ComparableQuoteView[] = quotes.map(quote => {
    const typed = quote as unknown as ComparableQuote;
    const base = typeof typed.toObject === 'function'
      ? typed.toObject({ virtuals: true })
      : { ...(typed as unknown as Record<string, unknown>) };
    const timed = typed as unknown as TimedQuote;
    const currentProducts = (typed.items ?? [])
      .filter(item => index.isCurrentItem(timed, item.productId))
      .map(item => referenceId(item.productId));
    const supersededBy: Record<string, string> = {};
    for (const item of typed.items ?? []) {
      const superseded = index.supersededByQuoteId(timed, item.productId);
      if (superseded) supersededBy[referenceId(item.productId)] = superseded;
    }
    return {
      ...base,
      priceLoadDate: quoteLoadDate(timed)?.toISOString() ?? null,
      priceSource: typed.priceSource === 'import' || typed.priceUploadedAt ? 'import' : 'manual',
      isCurrent: index.isCurrentQuote(timed),
      currentProducts,
      supersededProducts: index.supersededProducts(timed),
      supersededBy,
    } as ComparableQuoteView;
  });

  const currentQuotes = annotated.filter(quote => quote.isCurrent);
  const historicalQuotes = annotated.filter(quote => !quote.isCurrent);
  const requestItems = (request.items ?? []) as unknown as { productId: unknown; quantity: number }[];

  // El menor precio se informa por producto y cantidad solicitada. Solo pueden
  // competir ofertas vigentes que cubran esa cantidad; se conservan TODOS los
  // empates y las históricas quedan en una lista aparte sin participar.
  const productComparisons = requestItems.map(item => {
    const productId = referenceId(item.productId);
    const requestedQuantity = Number(item.quantity);
    // La vigencia se decide por partida, no por la cotización completa: una
    // oferta puede seguir vigente para A aunque otra carga posterior la haya
    // reemplazado solo para B.
    const currentOffers = annotated.flatMap(quote => {
      if (!index.isCurrentItem(quote as unknown as TimedQuote, item.productId)) return [];
      const offerItem = (quote.items ?? []).find(candidate => referenceId(candidate.productId) === productId);
      return offerItem ? [offerPriceView(quote, offerItem, requestedQuantity)] : [];
    });
    const historicalOffers = annotated.flatMap(quote => {
      if (index.isCurrentItem(quote as unknown as TimedQuote, item.productId)) return [];
      const offerItem = (quote.items ?? []).find(candidate => referenceId(candidate.productId) === productId);
      return offerItem ? [offerPriceView(quote, offerItem, requestedQuantity)] : [];
    });
    const eligible = currentOffers.filter(offer =>
      offer.coversRequestedQuantity && offer.subtotal !== null && offer.unitPrice !== null);
    let lowestSubtotal: number | null = null;
    let lowestUnitPrice: number | null = null;
    let quoteIds: string[] = [];
    if (eligible.length) {
      lowestSubtotal = Math.min(...eligible.map(offer => offer.subtotal!));
      const tied = eligible.filter(offer => Math.abs(offer.subtotal! - lowestSubtotal!) < 0.005);
      quoteIds = tied.map(offer => offer.quoteId).sort();
      lowestUnitPrice = Math.min(...tied.map(offer => offer.unitPrice!));
    }
    // Vista adicional e independiente de la cantidad: TODAS las ofertas vigentes
    // del producto (incluidas parciales) por costo unitario anunciado. No usa
    // subtotales ni aplica lotes sin una cantidad elegida.
    const unitCostRanking = rankOffersByAnnouncedUnitCost(currentOffers);
    return {
      productId,
      requestedQuantity,
      lowestSubtotal,
      lowestUnitPrice,
      quoteIds,
      currentOffers,
      historicalOffers,
      ...unitCostRanking,
      note: eligible.length
        ? '`lowestSubtotal`, `lowestUnitPrice` y `quoteIds` solo consideran ofertas vigentes que cubren la cantidad solicitada y conservan todos los empates de subtotal. `currentOffersByUnitCost` ordena todas las ofertas vigentes del producto, incluidas las parciales, por costo unitario anunciado (`unitCost`) con la precisión guardada, sin redondear para decidir empates; `displayUnitCost` es solo una representación de 4 decimales. Incluye proveedor, cantidad disponible y reglas por lote. No compara subtotales de cantidades distintas, no aplica precios promocionales sin una cantidad elegida y no elige proveedor.'
        : 'Ninguna oferta vigente cubre por sí sola la cantidad solicitada; `lowestSubtotal`, `lowestUnitPrice` y `quoteIds` quedan vacíos. `currentOffersByUnitCost` sigue mostrando todas las ofertas vigentes, incluidas las parciales, por costo unitario anunciado (`unitCost`) con la precisión guardada, sin redondear para decidir empates; `displayUnitCost` es solo una representación de 4 decimales. Incluye proveedor, cantidad disponible y reglas por lote, para que el usuario reparta el producto. No compara subtotales de cantidades distintas, no aplica precios promocionales sin una cantidad elegida y no elige proveedor.',
    };
  });

  // Un total solo es comparable si TODAS las ofertas vigentes cubren el mismo
  // conjunto de productos con exactamente las mismas cantidades. Si alguna es
  // parcial, comparar totales favorecería artificialmente a la oferta pequeña.
  const exactSameScope = (quote: ComparableQuoteView) => {
    const items = quote.items ?? [];
    if (items.length !== requestItems.length) return false;
    return requestItems.every(item => {
      const matches = items.filter(candidate => referenceId(candidate.productId) === referenceId(item.productId));
      return matches.length === 1
        && Number.isFinite(matches[0].quantity)
        && Math.abs(Number(matches[0].quantity) - Number(item.quantity)) <= 1e-9;
    });
  };
  const comparableCurrent = currentQuotes.filter(exactSameScope);
  let totalComparison: { comparable: boolean; reason: string; quoteIds: string[] } = {
    comparable: false,
    reason: 'No hay ofertas vigentes para comparar totales.',
    quoteIds: [],
  };
  if (currentQuotes.length) {
    if (comparableCurrent.length !== currentQuotes.length) {
      totalComparison = {
        comparable: false,
        reason: 'No todas las ofertas vigentes cubren el mismo conjunto de productos y cantidades; compara por producto.',
        quoteIds: [],
      };
    } else if (comparableCurrent.some(quote => typeof quote.total !== 'number' || !Number.isFinite(quote.total))) {
      // Sin un total persistido no se puede afirmar que una oferta sea menor.
      totalComparison = {
        comparable: false,
        reason: 'Hay ofertas vigentes sin un total válido; compara por producto.',
        quoteIds: [],
      };
    } else {
      const totals = comparableCurrent.map(quote => Number(quote.total));
      const minimum = Math.min(...totals);
      totalComparison = {
        comparable: true,
        reason: 'Todas las ofertas vigentes cubren el mismo conjunto y cantidades solicitadas.',
        quoteIds: comparableCurrent
          .filter(quote => Math.abs(Number(quote.total) - minimum) < 0.005)
          .map(quote => comparableQuoteId(quote))
          .sort(),
      };
    }
  }

  return {
    request,
    quotes: annotated,
    currentQuotes,
    historicalQuotes,
    lowestPriceByProduct: productComparisons,
    lowestPriceComparison: totalComparison,
    lowestPriceQuoteIds: totalComparison.quoteIds,
  };
};


