/**
 * Reglas para distinguir la oferta vigente de las históricas.
 *
 * La prioridad es la fecha real de carga del archivo (`priceUploadedAt`), que
 * suministra el servidor al integrar una importación. Para ofertas manuales se
 * conserva `createdAt`, por lo que la comparación usa ese campo como respaldo.
 * Nunca se usa el momento de confirmación del usuario.
 */
export type TimedQuoteItem = { productId?: unknown };

export type TimedQuote = {
  _id?: unknown;
  id?: string;
  supplierId?: unknown;
  createdAt?: Date | string;
  priceUploadedAt?: Date | string;
  items?: TimedQuoteItem[];
};

/** Normaliza una referencia de Mongoose, popular o un ObjectId, a texto. */
export const referenceId = (value: unknown) => {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object' && '_id' in value) {
    const id = (value as { _id?: unknown })._id;
    return id === null || id === undefined ? '' : String(id);
  }
  return String(value);
};

const asDate = (value: Date | string | undefined) => {
  if (value === undefined || value === null) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

/** Fecha de carga efectiva: la del servidor si existe; si no, la de creación manual. */
export const quoteLoadDate = (quote: TimedQuote) =>
  asDate(quote.priceUploadedAt) ?? asDate(quote.createdAt);

export const quoteLoadTime = (quote: TimedQuote) => quoteLoadDate(quote)?.getTime() ?? 0;

const quoteKey = (quote: TimedQuote) => referenceId(quote._id ?? quote.id);

const quoteCreatedTime = (quote: TimedQuote) => asDate(quote.createdAt)?.getTime() ?? 0;

/**
 * Orden de carga ascendente: primero la más antigua. Ante fechas iguales se
 * desempata por creación y luego por identificador para que el resultado sea
 * determinista entre cargas y pruebas.
 */
export const compareQuotesByLoad = (left: TimedQuote, right: TimedQuote) => {
  const byLoad = quoteLoadTime(left) - quoteLoadTime(right);
  if (byLoad !== 0) return byLoad;
  const byCreation = quoteCreatedTime(left) - quoteCreatedTime(right);
  if (byCreation !== 0) return byCreation;
  return quoteKey(left).localeCompare(quoteKey(right));
};

export const isNewerByLoad = (candidate: TimedQuote, reference: TimedQuote) =>
  compareQuotesByLoad(candidate, reference) > 0;

export type CurrentOfferIndex = {
  /** Oferta vigente para un proveedor y producto, según la fecha de carga. */
  winnerFor: (supplierId: unknown, productId: unknown) => TimedQuote | undefined;
  /** La cotización completa está vigente solo si ninguna de sus partidas fue reemplazada. */
  isCurrentQuote: (quote: TimedQuote) => boolean;
  isCurrentItem: (quote: TimedQuote, productId: unknown) => boolean;
  /** Cotización que reemplazó la partida indicada, o null si sigue vigente. */
  supersededByQuoteId: (quote: TimedQuote, productId: unknown) => string | null;
  supersededProducts: (quote: TimedQuote) => string[];
};

const productKey = (item: TimedQuoteItem | undefined) => referenceId(item?.productId);

export const offerKey = (supplierId: unknown, productId: unknown) =>
  `${referenceId(supplierId)}:${referenceId(productId)}`;

/**
 * Construye el índice de ofertas vigentes por proveedor y producto.
 *
 * Las cotizaciones sin partidas o sin proveedor (por ejemplo, respuestas
 * antiguas o dobles de prueba) se consideran vigentes para no romper contratos
 * previos; en cuanto hay datos completos, la última carga gana.
 */
export const buildCurrentOfferIndex = (quotes: TimedQuote[]): CurrentOfferIndex => {
  const winners = new Map<string, TimedQuote>();

  for (const quote of quotes) {
    if (!Array.isArray(quote.items) || !quote.items.length || !referenceId(quote.supplierId)) continue;
    for (const item of quote.items) {
      const key = offerKey(quote.supplierId, item.productId);
      const current = winners.get(key);
      if (!current || isNewerByLoad(quote, current)) winners.set(key, quote);
    }
  }

  const complete = (quote: TimedQuote) => Array.isArray(quote.items)
    && quote.items.length > 0
    && Boolean(referenceId(quote.supplierId));

  const isCurrentItem = (quote: TimedQuote, productId: unknown) => {
    if (!complete(quote)) return true;
    const winner = winners.get(offerKey(quote.supplierId, productId));
    return !winner || quoteKey(winner) === quoteKey(quote);
  };

  return {
    winnerFor: (supplierId, productId) => winners.get(offerKey(supplierId, productId)),
    isCurrentQuote: (quote) => !complete(quote)
      || (quote.items ?? []).every(item => {
        const winner = winners.get(offerKey(quote.supplierId, item.productId));
        return !winner || quoteKey(winner) === quoteKey(quote);
      }),
    isCurrentItem,
    supersededByQuoteId: (quote, productId) => {
      if (!complete(quote)) return null;
      const winner = winners.get(offerKey(quote.supplierId, productId));
      if (!winner || quoteKey(winner) === quoteKey(quote)) return null;
      return quoteKey(winner);
    },
    supersededProducts: (quote) => {
      if (!complete(quote)) return [];
      const products = (quote.items ?? [])
        .filter(item => !isCurrentItem(quote, item.productId))
        .map(item => productKey(item));
      return [...new Set(products)];
    },
  };
};
