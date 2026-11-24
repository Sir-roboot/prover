import mongoose, { Schema } from 'mongoose';

const rule = new Schema({
  method: { type: String, enum: ['markup', 'margin'], required: true },
  rate: { type: Number, required: true, min: 0, max: 0.99 },
  taxes: [{ name: { type: String, required: true }, rate: { type: Number, required: true, min: 0, max: 1 } }],
}, { _id: false });

export const Supplier = mongoose.model('Supplier', new Schema({
  name: { type: String, required: true, trim: true },
  contact: { type: String, required: true, trim: true },
  channel: { type: String, required: true, trim: true },
}, { timestamps: true }));

export const Department = mongoose.model('Department', new Schema({
  name: { type: String, required: true, unique: true, trim: true },
  pricing: { type: rule, required: true },
}, { timestamps: true }));

export const Product = mongoose.model('Product', new Schema({
  name: { type: String, required: true, trim: true },
  unit: { type: String, required: true, trim: true },
  departmentId: { type: Schema.Types.ObjectId, ref: 'Department', required: true },
  pricing: { type: rule, default: undefined },
}, { timestamps: true }));

const requestItem = new Schema({
  productId: { type: Schema.Types.ObjectId, ref: 'Product', required: true },
  quantity: { type: Number, required: true, min: 0.001 },
}, { _id: false });

const decisionEvent = new Schema({
  action: { type: String, enum: ['selected', 'reopened'], required: true },
  quoteId: { type: Schema.Types.ObjectId, ref: 'Quote', default: undefined },
  at: { type: Date, required: true },
}, { _id: false });

export const QuoteRequest = mongoose.model('QuoteRequest', new Schema({
  title: { type: String, required: true, trim: true },
  items: { type: [requestItem], required: true, validate: [(v: unknown[]) => v.length > 0, 'Se requiere al menos un producto'] },
  status: { type: String, enum: ['open', 'closed'], default: 'open' },
  selectedQuoteId: { type: Schema.Types.ObjectId, ref: 'Quote', default: undefined },
  decisionHistory: { type: [decisionEvent], default: [] },
  // Interno: toda alta de oferta lo incrementa dentro de su transacción. Así el
  // cierre y el registro compiten por el mismo documento y quedan serializados.
  // No se expone en las respuestas (select: false) y no altera updatedAt.
  offersRevision: { type: Number, default: 0, select: false },
  // Interno: marca la vía de cierre. `draft` la establece el borrador de
  // pedidos y `legacy` la selección anterior. Ambas escrituras son
  // condicionales sobre este campo para que no puedan ganar a la vez y dejar
  // una solicitud cerrada con un borrador abierto (o al revés).
  purchaseMode: { type: String, enum: ['draft', 'legacy'], select: false },
}, { timestamps: true }));

/**
 * Límite de repeticiones de un lote.
 *
 * `null` es un valor deliberado: significa sin límite y debe conservarse tal
 * cual en ofertas y snapshots. Un campo ausente no se interpreta como
 * ilimitado: el requerimiento condicional lo rechaza y la validación de
 * negocio (`lotDiscountError`) también lo detecta antes de guardar.
 */
const maxRepetitionsField = () => ({
  type: Number,
  default: undefined,
  required: function (this: { maxRepetitions?: number | null }) {
    // `null` es un valor válido; `undefined` (campo ausente) no lo es.
    return this.maxRepetitions !== null;
  },
  validate: {
    validator(value: number | null) {
      return value === null || (Number.isInteger(value) && value >= 1);
    },
    message: 'El límite de repeticiones debe ser un entero mayor o igual a 1 o null para ilimitado',
  },
});

const lotDiscount = new Schema({
  lotQuantity: { type: Number, required: true, min: 0.001 },
  normalPrice: { type: Number, required: true, min: 0 },
  promotionalPrice: {
    type: Number,
    required: true,
    min: 0,
    validate: {
      validator(this: { normalPrice?: number }, value: number) {
        return typeof this.normalPrice !== 'number' || value <= this.normalPrice;
      },
      message: 'El precio promocional no puede ser mayor que el normal',
    },
  },
  maxRepetitions: maxRepetitionsField(),
}, { _id: false });

const suggestedPriceSnapshot = new Schema({
  source: { type: String, enum: ['product', 'department'], required: true },
  cost: { type: Number, required: true },
  method: { type: String, enum: ['markup', 'margin'], required: true },
  rate: { type: Number, required: true },
  profit: { type: Number, required: true },
  subtotal: { type: Number, required: true },
  taxes: [{ _id: false, name: { type: String, required: true }, rate: { type: Number, required: true }, amount: { type: Number, required: true } }],
  finalPrice: { type: Number, required: true },
  calculatedAt: { type: Date, required: true },
}, { _id: false });

const quoteItem = new Schema({
  productId: { type: Schema.Types.ObjectId, ref: 'Product', required: true },
  quantity: { type: Number, required: true, min: 0.001 },
  unitCost: { type: Number, required: true, min: 0 },
  discount: { type: lotDiscount, default: undefined },
  suggestedPrice: { type: suggestedPriceSnapshot, default: undefined },
  // Nota de revisión capturada junto a la partida. Es opcional y aditiva: las
  // cotizaciones anteriores no la tienen y ningún contrato existente la exige.
  note: { type: String, trim: true, maxlength: 500 },
}, { _id: false });

const quoteSchema = new Schema({
  requestId: { type: Schema.Types.ObjectId, ref: 'QuoteRequest', required: true },
  supplierId: { type: Schema.Types.ObjectId, ref: 'Supplier', required: true },
  items: { type: [quoteItem], required: true, validate: [(v: unknown[]) => v.length > 0, 'Se requiere al menos una partida'] },
  extraCharges: { type: Number, min: 0, default: 0 },
  deliveryDays: { type: Number, min: 0, required: true },
  paymentTerms: { type: String, required: true, trim: true },
  sourceChannel: { type: String, required: true, trim: true },
  attachment: { type: String },
  total: { type: Number, required: true, min: 0 },
  // Fecha real de carga del archivo, suministrada por el servidor al integrar
  // una importación. Las ofertas manuales no la definen y usan createdAt.
  priceUploadedAt: { type: Date },
  priceSource: { type: String, enum: ['manual', 'import'], default: 'manual' },
}, { timestamps: true });

// La comparación de ofertas vigentes busca por solicitud, proveedor, producto y
// fecha de carga. Es un índice multikey válido porque solo `items.productId` es
// un arreglo.
quoteSchema.index({ requestId: 1, supplierId: 1, 'items.productId': 1, priceUploadedAt: -1 });

export const Quote = mongoose.model('Quote', quoteSchema);


const lotPriceSnapshot = new Schema({
  lotQuantity: { type: Number, required: true, min: 0.001 },
  normalPrice: { type: Number, required: true, min: 0 },
  promotionalPrice: { type: Number, required: true, min: 0 },
  maxRepetitions: maxRepetitionsField(),
  appliedRepetitions: { type: Number, required: true, min: 0 },
  promotionalUnits: { type: Number, required: true, min: 0 },
  normalUnits: { type: Number, required: true, min: 0 },
}, { _id: false });

const draftSelection = new Schema({
  productId: { type: Schema.Types.ObjectId, ref: 'Product', required: true },
  quoteId: { type: Schema.Types.ObjectId, ref: 'Quote', required: true },
  supplierId: { type: Schema.Types.ObjectId, ref: 'Supplier', required: true },
  quantity: { type: Number, required: true, min: 0.001 },
  unitCost: { type: Number, required: true, min: 0 },
  unitPrice: { type: Number, required: true, min: 0 },
  subtotal: { type: Number, required: true, min: 0 },
  discount: { type: lotPriceSnapshot, default: undefined },
  priceCapturedAt: { type: Date, required: true },
}, { _id: false });

const priceNotification = new Schema({
  // Identificador estable para confirmar una notificación concreta sin afectar
  // las demás. Las notificaciones anteriores pueden carecer de él.
  id: { type: Schema.Types.ObjectId, default: () => new mongoose.Types.ObjectId() },
  kind: { type: String, enum: ['same-supplier', 'other-supplier'], default: 'other-supplier' },
  productId: { type: Schema.Types.ObjectId, ref: 'Product', required: true },
  selectedQuoteId: { type: Schema.Types.ObjectId, ref: 'Quote', required: true },
  newQuoteId: { type: Schema.Types.ObjectId, ref: 'Quote', required: true },
  newSupplierId: { type: Schema.Types.ObjectId, ref: 'Supplier' },
  quantity: { type: Number, required: true, min: 0.001 },
  previousUnitPrice: { type: Number, required: true, min: 0 },
  newUnitPrice: { type: Number, required: true, min: 0 },
  // Momento real de carga de la oferta nueva; no el momento de la confirmación.
  createdAt: { type: Date, required: true },
  acknowledgedAt: { type: Date },
  // Resultado de la confirmación explícita. `selection-updated` indica que la
  // línea se movió a la oferta nueva del mismo proveedor; `informational` que
  // era de otro proveedor y no se cambió la selección; `stale` que la oferta
  // ya no era la vigente o no cubría la cantidad y se conservó la selección.
  resolution: { type: String, enum: ['selection-updated', 'informational', 'stale'] },
  resolvedAt: { type: Date },
}, { _id: false });


const draftHistoryEvent = new Schema({
  action: {
    type: String,
    enum: ['draft-created', 'selection-updated', 'price-confirmed', 'orders-prepared', 'closed', 'reopened'],
    required: true,
  },
  at: { type: Date, required: true },
  detail: { type: String },
  // Datos estructurados para auditar una actualización de precio sin depender
  // del texto libre. Son opcionales para conservar eventos anteriores.
  productId: { type: Schema.Types.ObjectId, ref: 'Product' },
  quoteId: { type: Schema.Types.ObjectId, ref: 'Quote' },
  previousQuoteId: { type: Schema.Types.ObjectId, ref: 'Quote' },
  unitPrice: { type: Number, min: 0 },
  previousUnitPrice: { type: Number, min: 0 },
  priceLoadDate: { type: Date },
}, { _id: false });

/**
 * Borrador de compra manual: una línea por oferta/producto elegida y cantidad.
 * No cierra la solicitud ni elige automáticamente; el cierre es explícito.
 */
export const PurchaseDraft = mongoose.model('PurchaseDraft', new Schema({
  requestId: { type: Schema.Types.ObjectId, ref: 'QuoteRequest', required: true, unique: true },
  status: { type: String, enum: ['draft', 'closed'], default: 'draft' },
  selections: { type: [draftSelection], default: [] },
  notifications: { type: [priceNotification], default: [] },
  history: { type: [draftHistoryEvent], default: [] },
  closedAt: { type: Date },
}, { timestamps: true }));

const purchaseOrderItem = new Schema({
  productId: { type: Schema.Types.ObjectId, ref: 'Product', required: true },
  quoteId: { type: Schema.Types.ObjectId, ref: 'Quote', required: true },
  quantity: { type: Number, required: true, min: 0.001 },
  unitCost: { type: Number, required: true, min: 0 },
  unitPrice: { type: Number, required: true, min: 0 },
  subtotal: { type: Number, required: true, min: 0 },
  discount: { type: lotPriceSnapshot, default: undefined },
}, { _id: false });

const purchaseOrderCharge = new Schema({
  quoteId: { type: Schema.Types.ObjectId, ref: 'Quote', required: true },
  amount: { type: Number, required: true, min: 0 },
}, { _id: false });

/**
 * Pedido preparado y agrupado por proveedor. No incluye envío ni impuestos de
 * compra: los cargos adicionales de cada oferta se guardan aparte del subtotal.
 */
export const PurchaseOrder = mongoose.model('PurchaseOrder', new Schema({
  requestId: { type: Schema.Types.ObjectId, ref: 'QuoteRequest', required: true, index: true },
  draftId: { type: Schema.Types.ObjectId, ref: 'PurchaseDraft', required: true },
  supplierId: { type: Schema.Types.ObjectId, ref: 'Supplier', required: true },
  status: { type: String, enum: ['prepared', 'superseded'], default: 'prepared' },
  items: { type: [purchaseOrderItem], required: true },
  charges: { type: [purchaseOrderCharge], default: [] },
  subtotal: { type: Number, required: true, min: 0 },
  extraCharges: { type: Number, required: true, min: 0 },
  total: { type: Number, required: true, min: 0 },
  preparedAt: { type: Date, required: true },
  supersededAt: { type: Date },
}, { timestamps: true }));
/**
 * Revisión de una carga de archivo para importación.
 *
 * El servidor genera un token aleatorio y guarda solo su hash; el cliente lo
 * recibe una vez y lo devuelve al confirmar. `uploadedAt` se captura con el
 * reloj del servidor antes de procesar el archivo y es la única fecha que se
 * usa para la oferta, incluso si la confirmación ocurre más tarde o fuera de
 * orden. Los borradores guardados aquí no modifican catálogo ni ofertas.
 */
const importRevision = new Schema({
  tokenHash: { type: String, required: true, unique: true },
  fileName: { type: String, required: true },
  declaredMime: { type: String },
  format: { type: String },
  uploadedAt: { type: Date, required: true },
  status: { type: String, enum: ['processing', 'pending', 'confirming', 'confirmed', 'failed'], default: 'processing' },
  extraction: { type: Schema.Types.Mixed },
  draft: { type: Schema.Types.Mixed },
  requestId: { type: Schema.Types.ObjectId, ref: 'QuoteRequest' },
  offerIds: [{ type: Schema.Types.ObjectId, ref: 'Quote' }],
  createdProductIds: [{ type: Schema.Types.ObjectId, ref: 'Product' }],
  confirmation: { type: Schema.Types.Mixed },
  failure: { type: String },
  confirmedAt: { type: Date },
  expiresAt: { type: Date },
  // Archivo original conservado como evidencia. La revisión guarda la referencia;
  // el documento ImportEvidence conserva hash, tamaño, estado y ofertas asociadas.
  evidenceId: { type: Schema.Types.ObjectId, ref: 'ImportEvidence' },
}, { timestamps: true });
importRevision.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const ImportRevision = mongoose.model('ImportRevision', importRevision);

/**
 * Evidencia del archivo original de una importación.
 *
 * El archivo se escribe en el directorio de adjuntos con nombre aleatorio
 * (`import-<uuid>.<ext>`), nunca con el nombre del usuario. Este documento es la
 * fuente de verdad para retención y limpieza: un archivo con evidencia
 * `stored`/`linking`/`linked` está protegido; solo se purga cuando la política
 * explícita lo autoriza y ninguna oferta lo referencia.
 *
 * `confirmStartedAt` protege una confirmación en curso frente a la limpieza: la
 * limpieza no purga evidencia `stored` mientras ese instante sea reciente.
 */
const importEvidence = new Schema({
  revisionId: { type: Schema.Types.ObjectId, ref: 'ImportRevision', required: true, unique: true },
  fileName: { type: String, required: true, trim: true },
  originalName: { type: String, required: true, trim: true, maxlength: 255 },
  mime: { type: String, required: true },
  type: { type: String, enum: ['pdf', 'csv', 'xlsx', 'jpeg', 'png'], required: true },
  size: { type: Number, required: true, min: 1 },
  sha256: { type: String, required: true, match: /^[a-f0-9]{64}$/ },
  status: { type: String, enum: ['stored', 'linking', 'linked', 'purging', 'purged'], default: 'stored' },
  scope: { type: String, enum: ['unassociated', 'single-supplier', 'multi-supplier'], default: 'unassociated' },
  supplierIds: [{ type: Schema.Types.ObjectId, ref: 'Supplier' }],
  quoteIds: [{ type: Schema.Types.ObjectId, ref: 'Quote' }],
  linkedAt: { type: Date },
  linkClaimedAt: { type: Date },
  confirmStartedAt: { type: Date },
  purgeClaimedAt: { type: Date },
  purgedAt: { type: Date },
}, { timestamps: true });
importEvidence.index({ fileName: 1 });
importEvidence.index({ status: 1, createdAt: 1 });

export const ImportEvidence = mongoose.model('ImportEvidence', importEvidence);

/**
 * Coordinación aditiva para altas concurrentes de productos de catálogo.
 *
 * No es una migración ni un índice sobre datos existentes. El `_id` es un hash
 * determinista de nombre|unidad|departamento y su índice único es el automático
 * de `_id`. Dos importaciones simultáneas que intenten crear el mismo producto
 * chocan en este documento; una confirma y la otra recibe 409 en lugar de
 * duplicar el catálogo. La colección se crea sola la primera vez y solo contiene
 * una fila pequeña por especificación de producto creada por importación.
 */
const catalogCreationLock = new Schema({
  _id: { type: String, required: true },
  productId: { type: Schema.Types.ObjectId, ref: 'Product' },
  createdAt: { type: Date, default: () => new Date() },
}, { versionKey: false, collection: 'catalog_creation_locks' });

export const CatalogCreationLock = mongoose.model('CatalogCreationLock', catalogCreationLock);
