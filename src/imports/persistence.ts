// Persistencia transaccional de una revisión de importación.
//
// El servidor registra la fecha real de carga al recibir el archivo y la guarda
// asociada a un token aleatorio (solo se almacena su hash). La confirmación
// recupera esa fecha; no acepta una fecha enviada por el navegador. Todas las
// ofertas de una misma revisión se escriben en una sola transacción de MongoDB
// junto con la transición de estado de la revisión.

import crypto from 'node:crypto';
import mongoose, { ClientSession } from 'mongoose';
import { Department, ImportRevision, Product, Quote, QuoteRequest, Supplier } from '../models';
import { httpError } from '../http';
import { ImportReviewError, ReviewRow, confirmHumanReview, type ConfirmedReviewResult } from './review';
import { createOfferInTransaction, runOfferTransaction } from '../quoteRequestService';

const PENDING_TTL_MS = 24 * 60 * 60 * 1000;
const CONFIRMED_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const tokenPattern = /^[A-Za-z0-9_-]{32,128}$/;
const roundMoney = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;

export type ImportConfirmationHooks = {
  /** Punto de control para pruebas de carrera; no se expone por HTTP. */
  beforeConfirmWrite?: () => Promise<void> | void;
};

export type StartRevisionInput = {
  fileName: string;
  declaredMime?: string;
  uploadedAt: Date;
};

export type CompleteRevisionInput = {
  revisionId: string;
  extraction: unknown;
  draft: unknown;
  format: string;
};

export type ConfirmImportInput = {
  revisionId: string;
  requestId: string;
  confirmedByHuman: true;
  rows: ReviewRow[];
};

export type ConfirmedImportResult = {
  persisted: true;
  atomic: true;
  revisionId: string;
  uploadedAt: string;
  requestId: string;
  offers: {
    id: string;
    supplierId: string;
    total: number;
    extraCharges: number;
    deliveryDays: number;
    paymentTerms: string;
    sourceChannel: string;
    priceUploadedAt: string;
    priceSource: 'import';
    items: { productId: string; quantity: number; unitCost: number }[];
  }[];
  createdProducts: { id: string; name: string; unit: string; departmentId: string }[];
  omitted: ConfirmedReviewResult['omitted'];
  warnings: string[];
  note: string;
};

const hashToken = (token: string) => crypto.createHash('sha256').update(token).digest('hex');

const isUsableToken = (token: unknown): token is string =>
  typeof token === 'string' && tokenPattern.test(token);

const stateMessage = (status: string) => {
  if (status === 'confirmed') return 'La revisión ya fue confirmada';
  if (status === 'confirming') return 'La revisión se está confirmando en otra operación';
  if (status === 'failed') return 'La revisión falló al procesar el archivo; vuelva a cargarlo';
  if (status === 'processing') return 'La revisión todavía se está procesando';
  return 'La revisión no está disponible para confirmar';
};

/** Registra la carga antes de procesarla y devuelve el token de un solo uso. */
export const startImportRevision = async (input: StartRevisionInput) => {
  const fileName = typeof input.fileName === 'string' ? input.fileName.trim() : '';
  if (!fileName) throw httpError(400, 'El nombre del archivo es obligatorio');
  if (!(input.uploadedAt instanceof Date) || Number.isNaN(input.uploadedAt.getTime())) {
    throw httpError(400, 'La fecha de carga del servidor es inválida');
  }
  const token = crypto.randomBytes(32).toString('base64url');
  const revision = await ImportRevision.create({
    tokenHash: hashToken(token),
    fileName,
    declaredMime: typeof input.declaredMime === 'string' ? input.declaredMime : undefined,
    uploadedAt: input.uploadedAt,
    status: 'processing',
    expiresAt: new Date(Date.now() + PENDING_TTL_MS),
  });
  return { revisionId: token, id: String(revision._id) };
};

export const completeImportRevision = async (input: CompleteRevisionInput) => {
  const updated = await ImportRevision.findByIdAndUpdate(
    input.revisionId,
    { $set: { status: 'pending', format: input.format, extraction: input.extraction, draft: input.draft } },
    { new: true, runValidators: true },
  );
  if (!updated) throw httpError(500, 'No se pudo guardar la revisión de importación');
  return updated;
};

export const failImportRevision = async (revisionId: string, message: string) => {
  await ImportRevision.findByIdAndUpdate(
    revisionId,
    { $set: { status: 'failed', failure: message.slice(0, 500), expiresAt: new Date(Date.now() + PENDING_TTL_MS) } },
    { runValidators: true },
  );
};

/** Recupera una revisión pendiente por su token; nunca por una fecha del cliente. */
const loadPendingRevision = async (token: unknown) => {
  if (!isUsableToken(token)) throw httpError(400, 'El identificador de revisión es inválido');
  const revision = await ImportRevision.findOne({ tokenHash: hashToken(token) });
  if (!revision) throw httpError(404, 'Revisión de importación no encontrada');
  if (revision.status !== 'pending') throw httpError(409, stateMessage(revision.status));
  if (revision.expiresAt && revision.expiresAt.getTime() < Date.now()) {
    throw httpError(409, 'La revisión de importación expiró; vuelva a cargar el archivo');
  }
  return revision;
};

const validateConfirmBody = (input: unknown): ConfirmImportInput => {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw httpError(400, 'Se requiere un objeto JSON de confirmación');
  }
  const body = input as Record<string, unknown>;
  // Se rechaza explícitamente para que ningún cliente crea que su fecha se usa.
  if ('confirmedUploadedAt' in body || 'uploadedAt' in body) {
    throw httpError(400, 'La fecha de carga la registra el servidor; no envíe confirmedUploadedAt ni uploadedAt');
  }
  if (body.confirmedByHuman !== true) throw httpError(400, 'La importación requiere confirmación humana explícita');
  if (typeof body.revisionId !== 'string' || !isUsableToken(body.revisionId)) {
    throw httpError(400, 'Se requiere revisionId válido devuelto al inspeccionar el archivo');
  }
  if (typeof body.requestId !== 'string' || !mongoose.isObjectIdOrHexString(body.requestId)) {
    throw httpError(400, 'requestId inválido');
  }
  if (!Array.isArray(body.rows)) throw httpError(400, 'Se requieren filas revisadas');
  return {
    revisionId: body.revisionId,
    requestId: body.requestId,
    confirmedByHuman: true,
    rows: body.rows as ReviewRow[],
  };
};

const assertRequestOpen = async (requestId: string) => {
  const request = await QuoteRequest.findById(requestId, 'status title').lean();
  if (!request) throw httpError(404, 'Solicitud no encontrada');
  if (request.status !== 'open') throw httpError(409, 'La solicitud está cerrada');
  return request;
};

type CreatedProduct = { id: string; name: string; unit: string; departmentId: string };

const createNewProducts = async (
  session: ClientSession,
  pendingProducts: ConfirmedReviewResult['pendingProducts'],
  productIdByTemp: Map<string, string>,
) => {
  const created: CreatedProduct[] = [];
  const idBySpec = new Map<string, string>();
  for (const pending of pendingProducts) {
    if (!mongoose.isObjectIdOrHexString(pending.departmentId)) {
      throw httpError(400, `Fila ${pending.rowNumber}: el ID de departamento del producto nuevo es inválido`);
    }
    const department = await Department.findById(pending.departmentId, '_id').session(session).lean();
    if (!department) throw httpError(404, `Fila ${pending.rowNumber}: departamento no encontrado`);

    const spec = `${pending.name.trim().toLowerCase()}|${pending.unit.trim().toLowerCase()}|${pending.departmentId}`;
    const alreadyCreated = idBySpec.get(spec);
    if (alreadyCreated) {
      productIdByTemp.set(pending.tempId, alreadyCreated);
      continue;
    }

    // No se crea un duplicado de catálogo: si ya existe un producto con los
    // mismos datos, la persona debe asociarlo como producto existente.
    const duplicate = await Product.findOne({
      name: pending.name.trim(),
      unit: pending.unit.trim(),
      departmentId: pending.departmentId,
    }, '_id').session(session).lean();
    if (duplicate) {
      throw httpError(409, `Fila ${pending.rowNumber}: ya existe un producto con ese nombre, unidad y departamento; selecciónelo como existente`);
    }

    const [product] = await Product.create([{
      name: pending.name.trim(),
      unit: pending.unit.trim(),
      departmentId: pending.departmentId,
      // No se inventa una regla de precios: se usa la del departamento.
    }], { session });
    const id = String(product._id);
    idBySpec.set(spec, id);
    productIdByTemp.set(pending.tempId, id);
    created.push({ id, name: product.name, unit: product.unit, departmentId: String(product.departmentId) });
  }
  return created;
};

/**
 * Valida referencias existentes antes de escribir ofertas. Los IDs con formato
 * inválido responden 400 y las referencias válidas inexistentes, 404.
 */
const assertOfferReferences = async (
  session: ClientSession,
  offers: ConfirmedReviewResult['offers'],
) => {
  const supplierIds = [...new Set(offers.map(offer => offer.supplierId))];
  if (supplierIds.some(id => !mongoose.isObjectIdOrHexString(id))) {
    throw httpError(400, 'El ID de proveedor no es válido');
  }
  const suppliers = await Supplier.find({ _id: { $in: supplierIds } }, '_id').session(session).lean();
  if (suppliers.length !== supplierIds.length) throw httpError(404, 'Proveedor no encontrado');

  const productIds = [...new Set(offers.flatMap(offer => offer.items
    .filter(item => item.product.kind === 'existing')
    .map(item => item.product.kind === 'existing' ? item.product.productId : '')))];
  if (productIds.some(id => !mongoose.isObjectIdOrHexString(id))) {
    throw httpError(400, 'El ID de producto no es válido');
  }
  const products = await Product.find({ _id: { $in: productIds } }, '_id').session(session).lean();
  if (products.length !== productIds.length) throw httpError(404, 'Producto no encontrado');
};

type QuoteWithId = {
  _id: unknown;
  supplierId: unknown;
  total: number;
  extraCharges?: number;
  deliveryDays: number;
  paymentTerms: string;
  sourceChannel: string;
  items: { productId: unknown; quantity: number; unitCost: number }[];
};

const confirmOffersInTransaction = async (
  session: ClientSession,
  revision: { _id: unknown; uploadedAt: Date },
  input: ConfirmImportInput,
  plan: ConfirmedReviewResult,
) => {
  // Compare-and-set sobre la revisión: una sola confirmación puede continuar.
  const claimed = await ImportRevision.findOneAndUpdate(
    { _id: revision._id, status: 'pending' },
    { $set: { status: 'confirming' } },
    { new: true, session },
  );
  if (!claimed) throw httpError(409, 'La revisión ya fue confirmada o está en proceso');

  await assertOfferReferences(session, plan.offers);

  const productIdByTemp = new Map<string, string>();
  const createdProducts = await createNewProducts(session, plan.pendingProducts, productIdByTemp);

  // Un producto creado explícitamente debe pertenecer a la solicitud para que
  // el servicio transaccional de ofertas lo acepte. La cantidad solicitada se
  // calcula con las cantidades confirmadas del mismo producto nuevo; se hace
  // dentro de la misma transacción para no dejar la solicitud a medias.
  const requestedByNewProduct = new Map<string, number>();
  for (const offer of plan.offers) {
    for (const item of offer.items) {
      if (item.product.kind !== 'new') continue;
      const productId = productIdByTemp.get(item.product.tempId);
      if (!productId) throw httpError(400, 'No se pudo resolver un producto nuevo de la revisión');
      requestedByNewProduct.set(productId, (requestedByNewProduct.get(productId) ?? 0) + item.quantity);
    }
  }
  for (const [productId, quantity] of requestedByNewProduct) {
    const updated = await QuoteRequest.findByIdAndUpdate(
      input.requestId,
      { $push: { items: { productId, quantity } } },
      { new: true, session, runValidators: true },
    );
    if (!updated) throw httpError(404, 'Solicitud no encontrada');
  }

  const offers: QuoteWithId[] = [];
  for (const offer of plan.offers) {
    const duplicate = await Quote.findOne({
      requestId: input.requestId,
      supplierId: offer.supplierId,
      priceUploadedAt: revision.uploadedAt,
    }, '_id').session(session).lean();
    if (duplicate) throw httpError(409, 'Ya existe una oferta de este proveedor con la misma fecha de carga');

    const items = offer.items.map(item => {
      const productId = item.product.kind === 'existing'
        ? item.product.productId
        : productIdByTemp.get(item.product.tempId);
      if (!productId) throw httpError(400, 'No se pudo resolver un producto nuevo de la revisión');
      return { productId, quantity: item.quantity, unitCost: item.unitCost };
    });

    const quote = await createOfferInTransaction(session, input.requestId, {
      supplierId: offer.supplierId,
      items,
      extraCharges: offer.extraCharges,
      deliveryDays: offer.deliveryDays,
      paymentTerms: offer.paymentTerms,
      sourceChannel: offer.sourceChannel,
    }, {
      priceUploadedAt: revision.uploadedAt,
      priceSource: 'import',
    });
    offers.push(quote as unknown as QuoteWithId);
  }

  const confirmation = {
    confirmedByHuman: true,
    at: new Date(),
    uploadedAt: revision.uploadedAt,
    offerIds: offers.map(quote => String(quote._id)),
    createdProductIds: createdProducts.map(product => product.id),
    omitted: plan.omitted,
    warnings: plan.warnings,
  };
  const updated = await ImportRevision.findOneAndUpdate(
    { _id: revision._id, status: 'confirming' },
    {
      $set: {
        status: 'confirmed',
        requestId: input.requestId,
        offerIds: offers.map(quote => quote._id),
        createdProductIds: createdProducts.map(product => product.id),
        confirmedAt: new Date(),
        confirmation,
        expiresAt: new Date(Date.now() + CONFIRMED_TTL_MS),
      },
    },
    { new: true, session, runValidators: true },
  );
  if (!updated) throw httpError(409, 'La revisión cambió durante la confirmación');
  return { offers, createdProducts };
};

/**
 * Confirma una revisión y guarda todas sus ofertas de forma atómica.
 * La fecha usada es la almacenada al inspeccionar, nunca la del cuerpo.
 */
export const confirmImportRevision = async (
  rawInput: unknown,
  hooks: ImportConfirmationHooks = {},
): Promise<ConfirmedImportResult> => {
  const input = validateConfirmBody(rawInput);
  const revision = await loadPendingRevision(input.revisionId);
  const plan = confirmHumanReview(
    { confirmedByHuman: true, requestId: input.requestId, rows: input.rows },
    revision.uploadedAt,
  );
  if (!plan.offers.length) {
    throw httpError(400, 'No hay ofertas incluidas para confirmar; revise las filas omitidas');
  }

  await assertRequestOpen(input.requestId);
  await hooks.beforeConfirmWrite?.();

  const { offers, createdProducts } = await runOfferTransaction(session =>
    confirmOffersInTransaction(session, revision, input, plan),
  );

  return {
    persisted: true,
    atomic: true,
    revisionId: input.revisionId,
    uploadedAt: revision.uploadedAt.toISOString(),
    requestId: input.requestId,
    offers: offers.map(quote => ({
      id: String(quote._id),
      supplierId: String(quote.supplierId),
      total: roundMoney(Number(quote.total)),
      extraCharges: Number(quote.extraCharges ?? 0),
      deliveryDays: Number(quote.deliveryDays),
      paymentTerms: quote.paymentTerms,
      sourceChannel: quote.sourceChannel,
      priceUploadedAt: revision.uploadedAt.toISOString(),
      priceSource: 'import',
      items: (quote.items ?? []).map(item => ({
        productId: String(item.productId),
        quantity: item.quantity,
        unitCost: item.unitCost,
      })),
    })),
    createdProducts,
    omitted: plan.omitted,
    warnings: plan.warnings,
    note: 'Las ofertas se guardaron en una sola transacción con la fecha real de carga registrada por el servidor. No se cerró la solicitud ni se modificó una orden en borrador; esas decisiones son explícitas del usuario.',
  };
};

/** Normaliza errores de Mongoose que llegan desde el servicio. */
export const mapImportPersistenceError = (error: Error & { status?: number; name?: string; code?: number }) => {
  if (error.status) return error;
  if (error instanceof ImportReviewError) return httpError(400, error.message);
  if (error.name === 'ValidationError' || error.name === 'CastError') return httpError(400, 'Datos de importación inválidos');
  if (error.code === 11000) return httpError(409, 'Registro duplicado en la importación');
  return error;
};
