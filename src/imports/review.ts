// Revisión editable y confirmación humana de una importación.
// No hay acceso a MongoDB ni al catálogo en este módulo: solo se producen planes.

export class ImportReviewError extends Error {
  status = 400;

  constructor(message: string) {
    super(message);
    this.name = 'ImportReviewError';
  }
}

export type ProductReference =
  | {
    kind: 'existing';
    productId: string;
    /**
     * Decisión explícita para asociar a la solicitud un producto que ya existe
     * en catálogo pero todavía no figura en ella. Sin esta bandera el servidor
     * no agrega la partida; si hace falta y falta, responde 400.
     */
    associateToRequest?: boolean;
  }
  | { kind: 'new'; name: string; unit: string; departmentId: string; create: boolean };

export type ReviewRow = {
  rowNumber: number;
  include: boolean;
  supplierId?: string;
  product?: ProductReference;
  /** Cantidad ofrecida por ese proveedor. Es independiente entre proveedores. */
  quantity?: number;
  /**
   * Cantidad que el comprador necesita del producto. Es obligatoria, positiva
   * y única por producto: si dos filas del mismo producto discrepan, se
   * rechaza la revisión completa. Nunca se calcula sumando ofertas.
   */
  requestedQuantity?: number;
  unitCost?: number;
  deliveryDays?: number;
  paymentTerms?: string;
  sourceChannel?: string;
  extraCharges?: number;
  note?: string;
};

/**
 * Fila de la vista de revisión. Todo es editable y empieza sin asignaciones:
 * la persona elige proveedor/producto y captura los números que confirma.
 */
export type EditableDraftRow = {
  rowNumber: number;
  cells: string[];
  include: boolean;
  supplierId: string;
  product: ProductReference | null;
  quantity: number | null;
  /** Cantidad que necesita el comprador; la confirma una persona por producto. */
  requestedQuantity: number | null;
  unitCost: number | null;
  deliveryDays: number | null;
  paymentTerms: string;
  sourceChannel: string;
  extraCharges: number;
  note: string;
};

export type EditableDraft = {
  editable: true;
  persisted: false;
  catalogModified: false;
  rows: EditableDraftRow[];
  textLines: string[];
  instructions: string[];
};


/**
 * Entrada de confirmación humana. No incluye fecha de carga: el servidor la
 * recupera de la revisión almacenada al inspeccionar el archivo.
 */
export type ConfirmedReview = {
  confirmedByHuman: true;
  requestId: string;
  rows: ReviewRow[];
};


export type PendingProduct = {
  tempId: string;
  rowNumber: number;
  name: string;
  unit: string;
  departmentId: string;
  /** Cantidad solicitada explícita; no se deriva de las ofertas. */
  requestedQuantity: number;
};

export type ConfirmedOfferItem =
  | {
    product: { kind: 'existing'; productId: string };
    quantity: number;
    unitCost: number;
    note?: string;
  }
  | {
    product: { kind: 'new'; tempId: string; name: string };
    quantity: number;
    unitCost: number;
    note?: string;
  };

/**
 * Decisión de cantidad solicitada por producto. El servidor la usa para
 * validar la solicitud y, solo con instrucción explícita, agregar la partida.
 */
export type RequestedProduct = {
  key: string;
  kind: 'existing' | 'new';
  requestedQuantity: number;
  rowNumbers: number[];
  /** true si la persona autorizó asociar un producto existente a la solicitud. */
  associateToRequest: boolean;
  productId?: string;
  tempId?: string;
  name?: string;
  unit?: string;
  departmentId?: string;
};

export type ConfirmedOffer = {
  supplierId: string;
  requestId: string;
  uploadedAt: string;
  items: ConfirmedOfferItem[];
  extraCharges: number;
  deliveryDays: number;
  paymentTerms: string;
  sourceChannel: string;
  total: number;
  requiresProductCreation: boolean;
  confirmedByHuman: true;
  offerId?: string;
};

export type OmittedRow = { rowNumber: number; reason: string; note?: string };

export type ConfirmedReviewResult = {
  offers: ConfirmedOffer[];
  pendingProducts: PendingProduct[];
  requestedProducts: RequestedProduct[];
  omitted: OmittedRow[];
  warnings: string[];
};

const roundMoney = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;

/** Construye la vista editable a partir de la extracción. No adivina campos ni precios. */
export function editableDraft(extraction: { rows: string[][]; text: string | null }): EditableDraft {
  return {
    editable: true,
    persisted: false,
    catalogModified: false,
    rows: extraction.rows.map((cells, index) => ({
      rowNumber: index + 1,
      cells: [...cells],
      include: false,
      supplierId: '',
      product: null,
      quantity: null,
      requestedQuantity: null,
      unitCost: null,
      deliveryDays: null,
      paymentTerms: '',
      sourceChannel: '',
      extraCharges: 0,
      note: '',
    })),
    textLines: (extraction.text ?? '').replace(/\r/g, '').split('\n').map(line => line.trim()).filter(Boolean),
    instructions: [
      'Revise cada celda contra el documento original; el orden de columnas no se asumió.',
      'Seleccione el proveedor y el producto existente, o proponga uno nuevo. Un producto nuevo solo se crea con la decisión explícita `create: true`. Para asociar un producto existente que aún no está en la solicitud use `associateToRequest: true`.',
      'Capture la cantidad ofrecida por el proveedor (`quantity`), la cantidad que necesita el comprador (`requestedQuantity`, única por producto), costo unitario, entrega, pago y canal. Los precios no se infieren del archivo ni las cantidades se suman entre proveedores.',
      'Marque `include` solo en las filas confirmadas; las demás se omiten y se listan con su motivo.',
      'Al confirmar, el servidor usa la fecha real de carga que registró al analizar el archivo; no se acepta una fecha del navegador.',
    ],
  };
}


function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function numberAtLeast(value: unknown, minimum: number): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= minimum ? value : null;
}

const normalized = (value: string) => value.trim().toLowerCase();

const HEX_OBJECT_ID = /^[0-9a-f]{24}$/i;

/**
 * Normaliza únicamente ObjectId hexadecimales (24 caracteres). Un texto que no
 * sea un ObjectId se deja intacto para que la validación de persistencia lo
 * rechace con 400 en lugar de agruparlo silenciosamente con otro distinto.
 */
export const normalizeObjectIdHex = (value: string) => HEX_OBJECT_ID.test(value) ? value.toLowerCase() : value;

type OfferGroup = {
  items: ConfirmedOfferItem[];
  extraCharges: number;
  deliveryDays: number;
  paymentTerms: string;
  sourceChannel: string;
  requiresProductCreation: boolean;
};


/**
 * Convierte decisiones humanas en ofertas planificadas. No persiste nada y no
 * inventa datos: las filas incluidas deben traer referencias y números válidos.
 *
 * La fecha de carga se recibe como argumento y debe provenir del servidor que
 * observó el archivo; nunca del cuerpo enviado por el navegador.
 */
export function confirmHumanReview(review: ConfirmedReview, uploadedAt: Date): ConfirmedReviewResult {
  if (!review || review.confirmedByHuman !== true) {
    throw new ImportReviewError('La importación requiere confirmación humana explícita');
  }
  if (!(uploadedAt instanceof Date) || Number.isNaN(uploadedAt.getTime())) {
    throw new ImportReviewError('El servidor no pudo recuperar una fecha de carga válida');
  }
  const uploadedAtIso = uploadedAt.toISOString();
  const requestId = text(review.requestId);
  if (!requestId) throw new ImportReviewError('Se requiere requestId confirmado');
  if (!Array.isArray(review.rows)) throw new ImportReviewError('Se requieren filas revisadas');

  const pendingProducts: PendingProduct[] = [];
  const requestedByKey = new Map<string, RequestedProduct>();
  const omitted: OmittedRow[] = [];
  const warnings: string[] = [];
  const groups = new Map<string, OfferGroup>();
  const seen = new Set<string>();

  const pushOmitted = (row: ReviewRow, reason: string, note: string | null) =>
    omitted.push({ rowNumber: row.rowNumber, reason, ...(note ? { note } : {}) });
  const noteOf = (row: ReviewRow): string | null => {
    if (row.note === undefined || row.note === null) return null;
    if (typeof row.note !== 'string') {
      throw new ImportReviewError(`Fila ${row.rowNumber}: la nota debe ser texto`);
    }
    const note = row.note.trim();
    if (note.length > 500) {
      throw new ImportReviewError(`Fila ${row.rowNumber}: la nota supera 500 caracteres y no se puede guardar`);
    }
    return note || null;
  };
  const sameTerms = (group: OfferGroup, deliveryDays: number, paymentTerms: string, sourceChannel: string, row: ReviewRow) => {
    if (group.deliveryDays !== deliveryDays || group.paymentTerms !== paymentTerms || group.sourceChannel !== sourceChannel) {
      throw new ImportReviewError(`Fila ${row.rowNumber}: las condiciones de entrega, pago y canal deben ser iguales para todas las filas del mismo proveedor`);
    }
  };
  const sameRequestedQuantity = (state: RequestedProduct, requestedQuantity: number, row: ReviewRow) => {
    if (Math.abs(state.requestedQuantity - requestedQuantity) > 1e-9) {
      throw new ImportReviewError(
        `Fila ${row.rowNumber}: el producto ya tiene requestedQuantity ${state.requestedQuantity} y esta fila envía ${requestedQuantity}; la cantidad solicitada debe ser única por producto`,
      );
    }
    state.rowNumbers.push(row.rowNumber);
  };

  for (const row of review.rows) {
    if (!row || typeof row.rowNumber !== 'number' || !Number.isInteger(row.rowNumber) || row.rowNumber < 1) {
      throw new ImportReviewError('Cada fila revisada requiere un rowNumber entero positivo');
    }
    const note = noteOf(row);
    if (!row.include) {
      pushOmitted(row, 'La persona no confirmó la fila', note);
      continue;
    }
    const requiredText = (value: unknown, message: string) => {
      const result = text(value);
      if (!result) throw new ImportReviewError(`Fila ${row.rowNumber}: ${message}`);
      return result;
    };
    const requiredNumber = (value: unknown, minimum: number, message: string) => {
      const result = numberAtLeast(value, minimum);
      if (result === null) throw new ImportReviewError(`Fila ${row.rowNumber}: ${message}`);
      return result;
    };

    const product = row.product;
    if (!product) throw new ImportReviewError(`Fila ${row.rowNumber}: falta la decisión de producto`);
    if (product.kind === 'new' && product.create !== true) {
      // Omitir un producto nuevo es una decisión explícita y válida: no se
      // crea, no se agrega a la solicitud ni se inventa un departamento/precio.
      pushOmitted(row, 'Producto nuevo sin decisión explícita de creación', note);
      continue;
    }
    if (product.kind !== 'existing' && product.kind !== 'new') {
      throw new ImportReviewError(`Fila ${row.rowNumber}: la decisión de producto no es válida`);
    }

    const supplierId = requiredText(row.supplierId, 'falta el proveedor confirmado');
    const requestedQuantity = requiredNumber(
      row.requestedQuantity,
      0.001,
      'falta requestedQuantity: la cantidad solicitada debe ser un número positivo',
    );
    const quantity = requiredNumber(row.quantity, 0.001, 'la cantidad ofrecida debe ser mayor que cero');
    const unitCost = requiredNumber(row.unitCost, 0, 'el costo unitario no es válido');
    const deliveryDays = requiredNumber(row.deliveryDays, 0, 'los días de entrega no son válidos');
    const extraCharges = row.extraCharges === undefined
      ? 0
      : requiredNumber(row.extraCharges, 0, 'el cargo extra no es válido');
    const paymentTerms = requiredText(row.paymentTerms, 'faltan las condiciones de pago');
    const sourceChannel = requiredText(row.sourceChannel, 'falta el canal de origen');
    let item: ConfirmedOfferItem;
    let requiresProductCreation = false;
    let productKey: string;
    let requested: RequestedProduct;
    if (product.kind === 'existing') {
      const productId = requiredText(product.productId, 'falta el producto existente confirmado');
      if ('associateToRequest' in product && product.associateToRequest !== undefined
        && typeof product.associateToRequest !== 'boolean') {
        throw new ImportReviewError(`Fila ${row.rowNumber}: associateToRequest debe ser booleano`);
      }
      const associateToRequest = product.associateToRequest === true;
      productKey = `existing:${normalized(productId)}`;
      requested = requestedByKey.get(productKey) ?? {
        key: productKey,
        kind: 'existing',
        requestedQuantity,
        rowNumbers: [],
        associateToRequest,
        productId,
      };
      sameRequestedQuantity(requested, requestedQuantity, row);
      requested.associateToRequest ||= associateToRequest;
      requestedByKey.set(productKey, requested);
      item = {
        product: { kind: 'existing', productId },
        quantity,
        unitCost,
        ...(note ? { note } : {}),
      };
    } else {
      const name = requiredText(product.name, 'el producto nuevo requiere nombre');
      const unit = requiredText(product.unit, 'el producto nuevo requiere unidad');
      const departmentId = requiredText(product.departmentId, 'el producto nuevo requiere departamento');
      productKey = `new:${normalized(name)}|${normalized(unit)}|${normalized(departmentId)}`;
      requested = requestedByKey.get(productKey) ?? {
        key: productKey,
        kind: 'new',
        requestedQuantity,
        rowNumbers: [],
        associateToRequest: true,
        name,
        unit,
        departmentId,
        tempId: `row-${row.rowNumber}`,
      };
      sameRequestedQuantity(requested, requestedQuantity, row);
      requested.associateToRequest = true;
      if (!requestedByKey.has(productKey)) {
        requestedByKey.set(productKey, requested);
        pendingProducts.push({
          tempId: requested.tempId!,
          rowNumber: row.rowNumber,
          name: requested.name!,
          unit: requested.unit!,
          departmentId: requested.departmentId!,
          requestedQuantity,
        });
      }
      item = {
        product: { kind: 'new', tempId: requested.tempId!, name: requested.name! },
        quantity,
        unitCost,
        ...(note ? { note } : {}),
      };
      requiresProductCreation = true;
    }

    // El mismo proveedor puede llegar con distinta capitalización hexadecimal.
    // Se agrupa por su forma normalizada para no crear dos ofertas del mismo
    // proveedor ni provocar un 404 falso al validar existencia.
    const supplierKey = normalizeObjectIdHex(supplierId);

    // Evita dos partidas del mismo proveedor para el mismo producto (existente
    // o nuevo equivalente) dentro de una misma revisión.
    const duplicateKey = `${supplierKey}|${productKey}`;
    if (seen.has(duplicateKey)) {
      throw new ImportReviewError(`Fila ${row.rowNumber}: el proveedor y producto están repetidos en esta revisión`);
    }
    seen.add(duplicateKey);

    const group = groups.get(supplierKey) ?? {
      items: [],
      extraCharges: 0,
      deliveryDays,
      paymentTerms,
      sourceChannel,
      requiresProductCreation: false,
    };
    sameTerms(group, deliveryDays, paymentTerms, sourceChannel, row);
    group.items.push(item);
    group.extraCharges += extraCharges;
    group.requiresProductCreation ||= requiresProductCreation;
    groups.set(supplierKey, group);
  }

  const offers: ConfirmedOffer[] = [...groups.entries()].map(([supplierId, group]) => ({
    supplierId,
    requestId,
    uploadedAt: uploadedAtIso,
    items: group.items,
    extraCharges: roundMoney(group.extraCharges),
    deliveryDays: group.deliveryDays,
    paymentTerms: group.paymentTerms,
    sourceChannel: group.sourceChannel,
    total: roundMoney(group.items.reduce((sum, item) => sum + item.quantity * item.unitCost, 0) + group.extraCharges),
    requiresProductCreation: group.requiresProductCreation,
    confirmedByHuman: true,
  }));
  const requestedProducts = [...requestedByKey.values()];
  if (pendingProducts.length > 0) {
    warnings.push('La creación de productos nuevos se ejecutará solo al confirmar, dentro de la misma transacción que las ofertas; no se inventan precios ni departamentos.');
  }
  warnings.push('La cantidad solicitada de cada producto se toma de requestedQuantity; las cantidades ofrecidas por distintos proveedores no se suman.');
  return { offers, pendingProducts, requestedProducts, omitted, warnings };
}

export type OfferHistoryEntry = ConfirmedOffer & {
  offerId: string;
  revision: number;
  supersedesOfferId?: string;
};

export type ComparisonView = {
  offers: OfferHistoryEntry[];
  history: OfferHistoryEntry[];
  note: string;
};

function historyDate(entry: { uploadedAt: string }): number {
  const time = Date.parse(entry.uploadedAt);
  if (!Number.isFinite(time)) throw new ImportReviewError('El historial contiene una fecha de carga inválida');
  return time;
}

function compareRecency(left: OfferHistoryEntry, right: OfferHistoryEntry): number {
  return historyDate(left) - historyDate(right) || left.revision - right.revision;
}

/** Agrega revisiones sin borrar ni sobrescribir las anteriores. */
export function appendOfferHistory(
  existing: readonly OfferHistoryEntry[],
  incoming: readonly ConfirmedOffer[],
): { history: OfferHistoryEntry[]; appended: OfferHistoryEntry[] } {
  const appended: OfferHistoryEntry[] = [];
  const latest = new Map<string, OfferHistoryEntry>();
  const keyOf = (offer: Pick<ConfirmedOffer, 'requestId' | 'supplierId'>) => `${offer.requestId}|${offer.supplierId}`;
  for (const entry of existing) {
    const key = keyOf(entry);
    const current = latest.get(key);
    if (!current || compareRecency(entry, current) > 0) latest.set(key, entry);
  }

  for (const offer of incoming) {
    const key = keyOf(offer);
    const current = latest.get(key);
    const revision = current ? current.revision + 1 : 1;
    const date = new Date(historyDate(offer)).toISOString();
    const entry: OfferHistoryEntry = {
      ...offer,
      uploadedAt: date,
      offerId: offer.offerId ?? `${key}|${date}|${revision}`,
      revision,
      ...(current ? { supersedesOfferId: current.offerId } : {}),
    };
    appended.push(entry);
    latest.set(key, entry);
  }
  return { history: [...existing, ...appended], appended };
}

/**
 * Vista de comparación: una revisión vigente por proveedor y solicitud.
 * La revisión vigente se decide por la fecha real de carga registrada por el
 * servidor, no por la fecha del documento ni por el orden de confirmación.
 */
export function comparisonView(history: readonly OfferHistoryEntry[]): ComparisonView {
  const latest = new Map<string, OfferHistoryEntry>();
  for (const entry of history) {
    const key = `${entry.requestId}|${entry.supplierId}`;
    const current = latest.get(key);
    if (!current || compareRecency(entry, current) > 0) latest.set(key, entry);
  }
  const offers = [...latest.values()].sort((left, right) =>
    left.total - right.total ||
    historyDate(left) - historyDate(right) ||
    left.supplierId.localeCompare(right.supplierId));
  const orderedHistory = [...history].sort(compareRecency);
  return {
    offers,
    history: orderedHistory,
    note: 'La comparación usa la fecha real de carga registrada por el servidor y conserva todo el historial. Las revisiones anteriores no se borran.',
  };
}


