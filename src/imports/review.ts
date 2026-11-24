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


export type ConfirmedReview = {
  confirmedByHuman: true;
  confirmedUploadedAt: string;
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
      'Al confirmar se devuelve un plan; este módulo no guarda ofertas ni modifica el catálogo.',
    ],
  };
}


function confirmedDate(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    throw new ImportReviewError('Se requiere confirmedUploadedAt en ISO 8601 con zona horaria, confirmada por una persona');
  }
  const time = Date.parse(value);
  if (!Number.isFinite(time)) throw new ImportReviewError('confirmedUploadedAt no es una fecha válida');
  return new Date(time).toISOString();
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function numberAtLeast(value: unknown, minimum: number): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= minimum ? value : null;
}

/** Convierte decisiones humanas en ofertas planificadas y productos pendientes; no persiste nada. */
export function confirmHumanReview(review: ConfirmedReview): ConfirmedReviewResult {
  if (!review || review.confirmedByHuman !== true) {
    throw new ImportReviewError('La importación requiere confirmación humana explícita');
  }
  const uploadedAt = confirmedDate(review.confirmedUploadedAt);
  const requestId = text(review.requestId);
  if (!requestId) throw new ImportReviewError('Se requiere requestId confirmado');
  if (!Array.isArray(review.rows)) throw new ImportReviewError('Se requieren filas revisadas');

  const pendingProducts: PendingProduct[] = [];
  const omitted: OmittedRow[] = [];
  const warnings: string[] = [];
  const groups = new Map<string, { items: ConfirmedOfferItem[]; extraCharges: number; requiresProductCreation: boolean }>();
  const omit = (row: ReviewRow, reason: string) => omitted.push({ rowNumber: row.rowNumber, reason });

  for (const row of review.rows) {
    if (!row.include) {
      omit(row, 'La persona no confirmó la fila');
      continue;
    }
    const supplierId = text(row.supplierId);
    if (!supplierId) {
      omit(row, 'Falta el proveedor confirmado');
      continue;
    }
    const quantity = numberAtLeast(row.quantity, 0.001);
    const unitCost = numberAtLeast(row.unitCost, 0);
    const deliveryDays = numberAtLeast(row.deliveryDays, 0);
    const extraCharges = row.extraCharges === undefined ? 0 : numberAtLeast(row.extraCharges, 0);
    const paymentTerms = text(row.paymentTerms);
    const sourceChannel = text(row.sourceChannel);
    if (quantity === null || unitCost === null || deliveryDays === null || extraCharges === null || !paymentTerms || !sourceChannel) {
      omit(row, 'Faltan datos válidos de cantidad, costo, entrega, pago o canal');
      continue;
    }

    let item: ConfirmedOfferItem;
    let requiresProductCreation = false;
    if (!row.product) {
      omit(row, 'Falta la decisión de producto');
      continue;
    }
    if (row.product.kind === 'existing') {
      const productId = text(row.product.productId);
      if (!productId) {
        omit(row, 'Falta el producto existente confirmado');
        continue;
      }
      item = { product: { kind: 'existing', productId }, quantity, unitCost };
    } else {
      const name = text(row.product.name);
      const unit = text(row.product.unit);
      const departmentId = text(row.product.departmentId);
      if (!name || !unit || !departmentId) {
        omit(row, 'El producto nuevo propuesto está incompleto');
        continue;
      }
      if (row.product.create !== true) {
        omit(row, 'Producto nuevo sin decisión explícita de creación');
        continue;
      }
      const tempId = `row-${row.rowNumber}`;
      pendingProducts.push({ tempId, rowNumber: row.rowNumber, name, unit, departmentId });
      item = { product: { kind: 'new', tempId, name }, quantity, unitCost };
      requiresProductCreation = true;
    }

    const group = groups.get(supplierId) ?? { items: [], extraCharges: 0, requiresProductCreation: false };
    group.items.push(item);
    group.extraCharges += extraCharges;
    group.requiresProductCreation ||= requiresProductCreation;
    groups.set(supplierId, group);
  }

  const offers: ConfirmedOffer[] = [...groups.entries()].map(([supplierId, group]) => ({
    supplierId,
    requestId,
    uploadedAt,
    items: group.items,
    extraCharges: roundMoney(group.extraCharges),
    total: roundMoney(group.items.reduce((sum, item) => sum + item.quantity * item.unitCost, 0) + group.extraCharges),
    requiresProductCreation: group.requiresProductCreation,
    confirmedByHuman: true,
  }));
  if (pendingProducts.length > 0) {
    warnings.push('Las ofertas con productos nuevos quedan pendientes hasta que una persona cree esos productos explícitamente; este módulo no los crea.');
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
 * La revisión vigente se decide por la fecha de carga confirmada, no por la fecha del documento.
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
    note: 'La comparación usa la fecha de carga confirmada por una persona y conserva todo el historial. Las revisiones anteriores no se borran.',
  };
}


