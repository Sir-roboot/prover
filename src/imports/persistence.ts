// Persistencia transaccional de una revisión de importación.
//
// El servidor registra la fecha real de carga al recibir el archivo y la guarda
// asociada a un token aleatorio (solo se almacena su hash). La confirmación
// recupera esa fecha; no acepta una fecha enviada por el navegador. Todas las
// ofertas de una misma revisión se escriben en una sola transacción de MongoDB
// junto con la transición de estado de la revisión.

import crypto from 'node:crypto';
import mongoose, { ClientSession } from 'mongoose';
import { CatalogCreationLock, Department, ImportRevision, Product, Quote, QuoteRequest, Supplier } from '../models';
import { httpError } from '../http';
import { ImportReviewError, ReviewRow, confirmHumanReview, normalizeObjectIdHex, type ConfirmedReviewResult } from './review';
import { createOfferInTransaction, lockRequestForOfferWrite, runOfferTransaction } from '../quoteRequestService';
import {
  claimEvidenceForLink,
  evidenceRetentionDescription,
  finalizeEvidenceLink,
  findRevisionEvidence,
  markEvidenceConfirmationStarted,
  resolveEvidenceAssociation,
  type EvidenceAssociation,
  type EvidenceRecord,
  type EvidenceRequest,
  type EvidenceScope,
} from './evidence';

const PENDING_TTL_MS = 24 * 60 * 60 * 1000;
const CONFIRMED_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const tokenPattern = /^[A-Za-z0-9_-]{32,128}$/;
const roundMoney = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;
const EVIDENCE_KEYS = new Set(['mode', 'supplierId', 'confirmSharedDocument']);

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
  evidence?: EvidenceRequest;
};

export type ConfirmedEvidenceResult = {
  associated: boolean;
  scope: EvidenceScope;
  status: 'linked' | 'stored' | 'none';
  evidenceId: string | null;
  fileName: string | null;
  originalName: string | null;
  sha256: string | null;
  size: number | null;
  type: string | null;
  supplierIds: string[];
  quoteIds: string[];
  retention: string;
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
    items: { productId: string; quantity: number; unitCost: number; note: string | null }[];
  }[];
  createdProducts: { id: string; name: string; unit: string; departmentId: string }[];
  requestedProducts: {
    productId: string;
    requestedQuantity: number;
    source: 'existing' | 'new';
    addedToRequest: boolean;
  }[];
  omitted: ConfirmedReviewResult['omitted'];
  warnings: string[];
  evidence: ConfirmedEvidenceResult;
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

/**
 * Contrato explícito de evidencia. Se rechazan claves desconocidas para que un
 * cliente no crea que activó una asociación distinta. Si se omite, el modo es
 * `auto`: solo asocia cuando todas las ofertas son de un único proveedor.
 */
const parseEvidenceRequest = (value: unknown): EvidenceRequest | undefined => {
  if (value === undefined) return undefined;
  if (value === null) return { mode: 'none' };
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw httpError(400, 'evidence debe ser un objeto con mode, supplierId y confirmSharedDocument');
  }
  const body = value as Record<string, unknown>;
  const unknownKey = Object.keys(body).find(key => !EVIDENCE_KEYS.has(key));
  if (unknownKey) throw httpError(400, `Campo de evidencia no reconocido: ${unknownKey}`);
  const mode = body.mode === undefined ? 'auto' : body.mode;
  if (mode !== 'auto' && mode !== 'single-supplier' && mode !== 'shared' && mode !== 'none') {
    throw httpError(400, 'evidence.mode debe ser auto, single-supplier, shared o none');
  }
  if (body.supplierId !== undefined && typeof body.supplierId !== 'string') {
    throw httpError(400, 'evidence.supplierId debe ser un ObjectId');
  }
  if (body.supplierId !== undefined && !mongoose.isObjectIdOrHexString(body.supplierId)) {
    throw httpError(400, 'evidence.supplierId debe ser un ObjectId válido');
  }
  if (body.confirmSharedDocument !== undefined && typeof body.confirmSharedDocument !== 'boolean') {
    throw httpError(400, 'evidence.confirmSharedDocument debe ser booleano');
  }
  if (mode !== 'single-supplier' && body.supplierId !== undefined) {
    throw httpError(400, 'evidence.supplierId solo aplica a evidence.mode "single-supplier"');
  }
  if (mode !== 'shared' && body.confirmSharedDocument !== undefined) {
    throw httpError(400, 'evidence.confirmSharedDocument solo aplica a evidence.mode "shared"');
  }
  return {
    mode,
    ...(typeof body.supplierId === 'string' ? { supplierId: body.supplierId } : {}),
    ...(typeof body.confirmSharedDocument === 'boolean' ? { confirmSharedDocument: body.confirmSharedDocument } : {}),
  };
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
    evidence: parseEvidenceRequest(body.evidence),
  };
};

const assertRequestOpen = async (requestId: string) => {
  const request = await QuoteRequest.findById(requestId, 'status title').lean();
  if (!request) throw httpError(404, 'Solicitud no encontrada');
  if (request.status !== 'open') throw httpError(409, 'La solicitud está cerrada');
  return request;
};

type CreatedProduct = { id: string; name: string; unit: string; departmentId: string };
type RequestedAssignment = {
  productId: string;
  requestedQuantity: number;
  source: 'existing' | 'new';
  addedToRequest: boolean;
};

const catalogLockKey = (name: string, unit: string, departmentId: string) => crypto
  .createHash('sha256')
  .update(`${name.trim().toLowerCase()}\u0000${unit.trim().toLowerCase()}\u0000${departmentId.toLowerCase()}`)
  .digest('hex');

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

    // Candado aditivo por especificación. Su único índice es el automático de
    // `_id`, así que no requiere migración ni toca el catálogo existente.
    const lockKey = catalogLockKey(pending.name, pending.unit, pending.departmentId);
    try {
      await CatalogCreationLock.create([{ _id: lockKey }], { session });
    } catch (error) {
      if ((error as { code?: number }).code === 11000) {
        const raced = await Product.findOne({
          name: pending.name.trim(),
          unit: pending.unit.trim(),
          departmentId: pending.departmentId,
        }, '_id').session(session).lean();
        throw httpError(409, raced
          ? `Fila ${pending.rowNumber}: otra importación creó el mismo producto durante la confirmación; selecciónelo como existente y vuelva a confirmar`
          : `Fila ${pending.rowNumber}: hay una creación concurrente registrada para este producto; vuelva a revisar la solicitud`);
      }
      throw error;
    }

    const [product] = await Product.create([{
      name: pending.name.trim(),
      unit: pending.unit.trim(),
      departmentId: pending.departmentId,
      // No se inventa una regla de precios: se usa la del departamento.
    }], { session });
    const id = String(product._id);
    await CatalogCreationLock.updateOne({ _id: lockKey }, { $set: { productId: product._id } }, { session });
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
  // Los ObjectId hex se comparan en su forma canónica: dos filas que solo
  // difieren en mayúsculas representan el mismo proveedor/producto y no deben
  // contarse dos veces ni producir un 404 falso. Los IDs inválidos conservan su
  // rechazo 400 porque la normalización no los convierte en ObjectId.
  const supplierIds = [...new Set(offers.map(offer => normalizeObjectIdHex(offer.supplierId)))];
  if (supplierIds.some(id => !mongoose.isObjectIdOrHexString(id))) {
    throw httpError(400, 'El ID de proveedor no es válido');
  }
  const suppliers = await Supplier.find({ _id: { $in: supplierIds } }, '_id').session(session).lean();
  if (suppliers.length !== supplierIds.length) throw httpError(404, 'Proveedor no encontrado');

  const productIds = [...new Set(offers.flatMap(offer => offer.items
    .filter(item => item.product.kind === 'existing')
    .map(item => normalizeObjectIdHex(item.product.kind === 'existing' ? item.product.productId : ''))))];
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
  attachment?: string;
  items: { productId: unknown; quantity: number; unitCost: number; note?: string }[];
};

type EvidenceContext = {
  evidence: EvidenceRecord | null;
  association: EvidenceAssociation;
  attach: boolean;
};

const confirmOffersInTransaction = async (
  session: ClientSession,
  revision: { _id: unknown; uploadedAt: Date; evidenceId?: unknown },
  input: ConfirmImportInput,
  plan: ConfirmedReviewResult,
  evidenceContext: EvidenceContext,
) => {
  // Compare-and-set sobre la revisión: una sola confirmación puede continuar.
  const claimed = await ImportRevision.findOneAndUpdate(
    { _id: revision._id, status: 'pending' },
    { $set: { status: 'confirming' } },
    { new: true, session },
  );
  if (!claimed) throw httpError(409, 'La revisión ya fue confirmada o está en proceso');

  // Reclamo de la evidencia dentro de la misma transacción. Si la limpieza la
  // reclamó antes, esta condición no se cumple y toda la confirmación aborta.
  if (evidenceContext.attach) {
    if (!evidenceContext.evidence) throw httpError(409, 'La revisión no tiene evidencia asociada');
    await claimEvidenceForLink(session, evidenceContext.evidence._id, new Date());
  }

  await assertOfferReferences(session, plan.offers);

  // Bloquea la solicitud abierta dentro de esta misma transacción: cualquier
  // cierre o alta competidora se serializa aquí. Si el cierre ganó, aborta con
  // 409 antes de crear productos, agregar partidas o insertar ofertas.
  const lockedRequest = await lockRequestForOfferWrite(session, input.requestId);
  const requestQuantities = new Map<string, number>();
  for (const item of lockedRequest.items) {
    const key = String(item.productId).toLowerCase();
    if (requestQuantities.has(key)) {
      throw httpError(409, 'La solicitud contiene el mismo producto repetido; corríjala antes de importar');
    }
    requestQuantities.set(key, item.quantity);
  }

  const productIdByTemp = new Map<string, string>();
  const createdProducts = await createNewProducts(session, plan.pendingProducts, productIdByTemp);

  // Las cantidades solicitadas son decisiones explícitas por producto. Nunca
  // se obtienen sumando las cantidades ofrecidas por distintos proveedores.
  const additions = new Map<string, number>();
  const requestedByProduct = new Map<string, RequestedAssignment>();
  for (const requested of plan.requestedProducts) {
    let productId: string;
    if (requested.kind === 'existing') {
      if (!requested.productId) throw httpError(400, 'No se pudo resolver un producto existente de la revisión');
      productId = requested.productId;
    } else {
      if (!requested.tempId) throw httpError(400, 'No se pudo resolver un producto nuevo de la revisión');
      productId = productIdByTemp.get(requested.tempId) ?? '';
      if (!productId) throw httpError(400, 'No se pudo resolver un producto nuevo de la revisión');
    }

    const key = productId.toLowerCase();
    const existingQuantity = requestQuantities.get(key);
    if (existingQuantity !== undefined) {
      if (Math.abs(existingQuantity - requested.requestedQuantity) > 1e-9) {
        throw httpError(
          409,
          `El producto ${productId} ya está en la solicitud con cantidad ${existingQuantity}; requestedQuantity ${requested.requestedQuantity} no coincide y la importación no modifica cantidades existentes`,
        );
      }
      requestedByProduct.set(key, {
        productId,
        requestedQuantity: existingQuantity,
        source: requested.kind,
        addedToRequest: false,
      });
      continue;
    }

    if (requested.kind === 'existing' && requested.associateToRequest !== true) {
      throw httpError(
        400,
        `El producto ${productId} existe en catálogo pero no está en la solicitud; envíe associateToRequest: true junto con requestedQuantity para asociarlo explícitamente`,
      );
    }

    additions.set(productId, requested.requestedQuantity);
    requestedByProduct.set(key, {
      productId,
      requestedQuantity: requested.requestedQuantity,
      source: requested.kind,
      addedToRequest: true,
    });
  }

  // Solo se agregan partidas con instrucción explícita (producto nuevo con
  // create:true o existente con associateToRequest:true) y en la misma
  // transacción que las ofertas.
  if (additions.size > 0) {
    const updated = await QuoteRequest.findOneAndUpdate(
      { _id: input.requestId, status: 'open' },
      { $push: { items: { $each: [...additions].map(([productId, quantity]) => ({ productId, quantity })) } } },
      { new: true, session, runValidators: true },
    );
    if (!updated) throw httpError(409, 'La solicitud está cerrada');
  }

  const offers: QuoteWithId[] = [];
  const attachSupplierIds = new Set(evidenceContext.association.attachSupplierIds.map(id => id.toLowerCase()));
  const attachedOffers: QuoteWithId[] = [];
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
      return {
        productId,
        quantity: item.quantity,
        unitCost: item.unitCost,
        ...(item.note ? { note: item.note } : {}),
      };
    });

    const attachToOffer = evidenceContext.attach
      && attachSupplierIds.has(String(offer.supplierId).toLowerCase())
      && Boolean(evidenceContext.evidence);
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
      ...(attachToOffer ? { attachment: evidenceContext.evidence!.fileName } : {}),
    });
    const created = quote as unknown as QuoteWithId;
    offers.push(created);
    if (attachToOffer) attachedOffers.push(created);
  }

  // El enlace de evidencia se confirma en la misma transacción que las ofertas:
  // si algo falla después, MongoDB revierte ambos y la evidencia vuelve a `stored`.
  if (evidenceContext.attach) {
    await finalizeEvidenceLink(session, evidenceContext.evidence!._id, {
      scope: evidenceContext.association.scope,
      supplierIds: [...new Set(attachedOffers.map(quote => String(quote.supplierId).toLowerCase()))],
      quoteIds: attachedOffers.map(quote => String(quote._id)),
      at: new Date(),
    });
  }

  const evidenceSummary = evidenceContext.evidence
    ? {
      evidenceId: String(evidenceContext.evidence._id),
      associated: evidenceContext.attach,
      scope: evidenceContext.association.scope,
      supplierIds: attachedOffers.map(quote => String(quote.supplierId).toLowerCase()),
      quoteIds: attachedOffers.map(quote => String(quote._id)),
      fileName: evidenceContext.attach ? evidenceContext.evidence.fileName : null,
      sha256: evidenceContext.evidence.sha256,
      size: evidenceContext.evidence.size,
      type: evidenceContext.evidence.type,
    }
    : null;

  const confirmation = {
    confirmedByHuman: true,
    at: new Date(),
    uploadedAt: revision.uploadedAt,
    offerIds: offers.map(quote => String(quote._id)),
    createdProductIds: createdProducts.map(product => product.id),
    requestedProducts: [...requestedByProduct.values()],
    omitted: plan.omitted,
    warnings: [...evidenceContext.association.warnings, ...plan.warnings],
    evidence: evidenceSummary,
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
  return {
    offers,
    createdProducts,
    requestedProducts: [...requestedByProduct.values()],
    attachedQuotes: attachedOffers.map(quote => ({
      id: String(quote._id),
      supplierId: String(quote.supplierId).toLowerCase(),
    })),
  };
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

  // La asociación se resuelve antes de escribir. Con varios proveedores el modo
  // `auto` no adivina: no asocia y explica cómo optar explícitamente.
  const evidence = revision.evidenceId ? await findRevisionEvidence(revision.evidenceId) : null;
  if (revision.evidenceId && !evidence) {
    throw httpError(409, 'La evidencia registrada para esta revisión no existe; vuelva a cargar el archivo');
  }
  const association = resolveEvidenceAssociation(
    input.evidence,
    evidence,
    plan.offers.map(offer => offer.supplierId),
  );
  const attach = association.attachSupplierIds.length > 0;

  await assertRequestOpen(input.requestId);
  // Aviso de confirmación en curso: la limpieza no debe purgar esta evidencia
  // mientras la transacción se está ejecutando.
  if (attach) await markEvidenceConfirmationStarted(evidence!._id, new Date());
  await hooks.beforeConfirmWrite?.();

  const { offers, createdProducts, requestedProducts, attachedQuotes } = await runOfferTransaction(session =>
    confirmOffersInTransaction(session, revision, input, plan, { evidence, association, attach }),
  );

  const evidenceResult: ConfirmedEvidenceResult = {
    associated: attach,
    scope: attach ? association.scope : 'unassociated',
    status: evidence ? (attach ? 'linked' : 'stored') : 'none',
    evidenceId: evidence ? String(evidence._id) : null,
    fileName: attach ? evidence!.fileName : null,
    originalName: evidence ? evidence.originalName : null,
    sha256: evidence ? evidence.sha256 : null,
    size: evidence ? evidence.size : null,
    type: evidence ? evidence.type : null,
    supplierIds: attachedQuotes.map(quote => quote.supplierId),
    quoteIds: attachedQuotes.map(quote => quote.id),
    retention: evidenceRetentionDescription,
  };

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
        note: item.note ?? null,
      })),
    })),
    createdProducts,
    requestedProducts: requestedProducts.map(requested => ({
      productId: requested.productId,
      requestedQuantity: requested.requestedQuantity,
      source: requested.source,
      addedToRequest: requested.addedToRequest,
    })),
    omitted: plan.omitted,
    warnings: [...association.warnings, ...plan.warnings],
    evidence: evidenceResult,
    note: 'Las ofertas se guardaron en una sola transacción con la fecha real de carga registrada por el servidor y, cuando se asoció, con el archivo original como evidencia. La cantidad solicitada proviene de requestedQuantity y no se suman cantidades ofrecidas. No se cerró la solicitud ni se modificó una orden en borrador; esas decisiones son explícitas del usuario.',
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
