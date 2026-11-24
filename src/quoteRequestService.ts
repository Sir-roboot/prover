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
    if (Math.abs(priced.effectiveUnitPrice - selection.unitPrice) < 0.0001) return [];
    return [{
      id: new mongoose.Types.ObjectId(),
      kind: referenceId(quote.supplierId) === referenceId(selection.supplierId)
        ? 'same-supplier' as const
        : 'other-supplier' as const,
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

    const request = await QuoteRequest.findOneAndUpdate(
      { _id: requestId, status: 'open' },
      { $inc: { offersRevision: 1 } },
      { new: true, session, timestamps: false },
    );
    if (!request) {
      const exists = await QuoteRequest.findOne({ _id: requestId }, { _id: 1 }).session(session).lean();
      throw exists ? httpError(409, 'La solicitud está cerrada') : httpError(404, 'Solicitud no encontrada');
    }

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
  const request = await QuoteRequest.findById(requestId);
  if (!request) throw httpError(404, 'Solicitud no encontrada');
  const quote = await Quote.findById(quoteId);
  if (!quote) throw httpError(404, 'Cotización no encontrada');
  if (String(quote.requestId) !== String(request._id)) throw httpError(409, 'La cotización pertenece a otra solicitud');
  if (request.status !== 'open') throw httpError(409, 'La solicitud está cerrada');
  const draft = await findDraftState(request._id);
  if (draft?.status === 'draft') {
    throw httpError(409, 'La solicitud tiene un borrador de pedidos; usa POST /api/quote-requests/:id/draft/close');
  }

  // Actualización condicional atómica: solo una selección puede cerrar la solicitud.
  // Esta escritura es el mismo punto de serialización que usa el alta de ofertas.
  const updated = await QuoteRequest.findOneAndUpdate(
    { _id: request._id, status: 'open' },
    {
      $set: { status: 'closed', selectedQuoteId: quote._id },
      $push: { decisionHistory: { action: 'selected', quoteId: quote._id, at: new Date() } },
    },
    { new: true, runValidators: true },
  );
  if (!updated) throw httpError(409, 'La solicitud ya fue cerrada por otra selección');
  return updated;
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
    { _id: request._id, status: 'closed', selectedQuoteId: previousQuote ?? null },
    { $set: { status: 'open' }, $unset: { selectedQuoteId: 1 }, $push: { decisionHistory: event } },
    { new: true, runValidators: true },
  );
  if (!updated) throw httpError(409, 'La solicitud cambió; vuelve a consultarla');
  return updated;
};

type ComparableQuote = {
  _id?: unknown;
  id?: string;
  supplierId?: unknown;
  createdAt?: Date | string;
  priceUploadedAt?: Date | string;
  priceSource?: string;
  total?: number;
  items?: { productId?: unknown }[];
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

  return {
    request,
    quotes: annotated,
    currentQuotes: annotated.filter(quote => quote.isCurrent),
    historicalQuotes: annotated.filter(quote => !quote.isCurrent),
  };
};


