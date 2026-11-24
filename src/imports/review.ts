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
  | { kind: 'existing'; productId: string }
  | { kind: 'new'; name: string; unit: string; departmentId: string; create: boolean };

export type ReviewRow = {
  rowNumber: number;
  include: boolean;
  supplierId?: string;
  product?: ProductReference;
  quantity?: number;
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
};

export type ConfirmedOfferItem =
  | { product: { kind: 'existing'; productId: string }; quantity: number; unitCost: number }
  | { product: { kind: 'new'; tempId: string; name: string }; quantity: number; unitCost: number };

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

export type OmittedRow = { rowNumber: number; reason: string };

export type ConfirmedReviewResult = {
  offers: ConfirmedOffer[];
  pendingProducts: PendingProduct[];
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
      'Seleccione el proveedor y el producto existente, o proponga uno nuevo. Un producto nuevo solo se crea con la decisión explícita `create: true`.',
      'Capture cantidad, costo unitario, entrega, pago y canal. Los precios no se infieren del archivo.',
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
  const omitted: OmittedRow[] = [];
  const warnings: string[] = [];
  const groups = new Map<string, OfferGroup>();
  const seen = new Set<string>();

  const omit = (row: ReviewRow, reason: string) => omitted.push({ rowNumber: row.rowNumber, reason });
  const sameTerms = (group: OfferGroup, deliveryDays: number, paymentTerms: string, sourceChannel: string, row: ReviewRow) => {
    if (group.deliveryDays !== deliveryDays || group.paymentTerms !== paymentTerms || group.sourceChannel !== sourceChannel) {
      throw new ImportReviewError(`Fila ${row.rowNumber}: las condiciones de entrega, pago y canal deben ser iguales para todas las filas del mismo proveedor`);
    }
  };

  for (const row of review.rows) {
    if (!row || typeof row.rowNumber !== 'number' || !Number.isInteger(row.rowNumber) || row.rowNumber < 1) {
      throw new ImportReviewError('Cada fila revisada requiere un rowNumber entero positivo');
    }
    if (!row.include) {
      omit(row, 'La persona no confirmó la fila');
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
    const supplierId = requiredText(row.supplierId, 'falta el proveedor confirmado');
    const quantity = requiredNumber(row.quantity, 0.001, 'la cantidad debe ser mayor que cero');
    const unitCost = requiredNumber(row.unitCost, 0, 'el costo unitario no es válido');
    const deliveryDays = requiredNumber(row.deliveryDays, 0, 'los días de entrega no son válidos');
    const extraCharges = row.extraCharges === undefined
      ? 0
      : requiredNumber(row.extraCharges, 0, 'el cargo extra no es válido');
    const paymentTerms = requiredText(row.paymentTerms, 'faltan las condiciones de pago');
    const sourceChannel = requiredText(row.sourceChannel, 'falta el canal de origen');

    const product = row.product;
    if (!product) throw new ImportReviewError(`Fila ${row.rowNumber}: falta la decisión de producto`);
    let item: ConfirmedOfferItem;
    let requiresProductCreation = false;
    let productKey: string;
    if (product.kind === 'existing') {
      const productId = requiredText(product.productId, 'falta el producto existente confirmado');
      item = { product: { kind: 'existing', productId }, quantity, unitCost };
      productKey = `existing:${normalized(productId)}`;
    } else if (product.kind === 'new') {
      if (product.create !== true) {
        // Omitir un producto nuevo es una decisión explícita y válida: no se
        // crea nada ni se inventa un departamento o precio.
        omit(row, 'Producto nuevo sin decisión explícita de creación');
        continue;
      }
      const name = requiredText(product.name, 'el producto nuevo requiere nombre');
      const unit = requiredText(product.unit, 'el producto nuevo requiere unidad');
      const departmentId = requiredText(product.departmentId, 'el producto nuevo requiere departamento');
      const tempId = `row-${row.rowNumber}`;
      pendingProducts.push({ tempId, rowNumber: row.rowNumber, name, unit, departmentId });
      item = { product: { kind: 'new', tempId, name }, quantity, unitCost };
      productKey = `new:${normalized(name)}|${normalized(unit)}|${normalized(departmentId)}`;
      requiresProductCreation = true;
    } else {
      throw new ImportReviewError(`Fila ${row.rowNumber}: la decisión de producto no es válida`);
    }

    // Evita dos partidas del mismo proveedor para el mismo producto (existente
    // o nuevo equivalente) dentro de una misma revisión.
    const duplicateKey = `${supplierId.toLowerCase()}|${productKey}`;
    if (seen.has(duplicateKey)) {
      throw new ImportReviewError(`Fila ${row.rowNumber}: el proveedor y producto están repetidos en esta revisión`);
    }
    seen.add(duplicateKey);

    const group = groups.get(supplierId) ?? {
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
    groups.set(supplierId, group);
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
  if (pendingProducts.length > 0) {
    warnings.push('La creación de productos nuevos se ejecutará solo al confirmar, dentro de la misma transacción que las ofertas; no se inventan precios ni departamentos.');
  }
  return { offers, pendingProducts, omitted, warnings };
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


