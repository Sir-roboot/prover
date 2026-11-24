/**
 * Descuento por lotes definido por una oferta de proveedor.
 *
 * Los precios son unitarios: cada `lotQuantity` unidades se cobran a
 * `promotionalPrice` y el resto a `normalPrice`. `maxRepetitions` es un entero
 * positivo que limita cuántos lotes reciben promoción; el valor explícito
 * `null` significa sin límite. No se inventan impuestos de compra.
 */
export type LotDiscount = {
  lotQuantity: number;
  normalPrice: number;
  promotionalPrice: number;
  /** Entero >= 1, o `null` explícito para aplicar todos los lotes completos. */
  maxRepetitions: number | null;
};

export type LotPriceBreakdown = {
  normalPrice: number;
  /** Precio unitario promedio del renglón, redondeado a 4 decimales para mostrar. */
  effectiveUnitPrice: number;
  /** Importe del renglón, redondeado a centavos. */
  subtotal: number;
  discount?: LotDiscount & {
    appliedRepetitions: number;
    promotionalUnits: number;
    normalUnits: number;
  };
};

const round2 = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;
const round4 = (value: number) => Math.round((value + Number.EPSILON) * 10000) / 10000;

const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * Devuelve un mensaje de error legible o `null` si el descuento es válido.
 * Se valida antes de abrir transacciones para responder 400 de formato.
 */
export const lotDiscountError = (input: unknown): string | null => {
  if (!isPlainObject(input)) return 'El descuento por lote debe ser un objeto';
  const { lotQuantity, normalPrice, promotionalPrice, maxRepetitions } = input;
  if (!isFiniteNumber(lotQuantity) || lotQuantity <= 0) return 'La cantidad del lote debe ser mayor que cero';
  if (!isFiniteNumber(normalPrice) || normalPrice < 0) return 'El precio normal debe ser un número no negativo';
  if (!isFiniteNumber(promotionalPrice) || promotionalPrice < 0) return 'El precio promocional debe ser un número no negativo';
  if (promotionalPrice > normalPrice) return 'El precio promocional no puede ser mayor que el normal';
  // Solo el `null` explícito significa ilimitado. Un campo ausente, `Infinity`,
  // NaN, decimales, cadenas o valores <= 0 se rechazan; no se inventa un máximo.
  if (maxRepetitions !== null
    && (!isFiniteNumber(maxRepetitions) || maxRepetitions < 1 || !Number.isInteger(maxRepetitions))) {
    return 'El límite de repeticiones debe ser un entero mayor o igual a 1, o null para ilimitado';
  }
  return null;
};

export const validateLotDiscount = (input: unknown): LotDiscount => {
  const error = lotDiscountError(input);
  if (error) throw new Error(error);
  const { lotQuantity, normalPrice, promotionalPrice, maxRepetitions } = input as {
    lotQuantity: number;
    normalPrice: number;
    promotionalPrice: number;
    maxRepetitions: number | null;
  };
  return { lotQuantity, normalPrice, promotionalPrice, maxRepetitions };
};

/**
 * Calcula el importe de una cantidad con la oferta por lotes.
 * Sin descuento, el costo unitario se usa como precio normal.
 */
export const priceLine = (quantity: number, unitCost: number, discount?: LotDiscount | null): LotPriceBreakdown => {
  if (!isFiniteNumber(quantity) || quantity <= 0) throw new Error('La cantidad debe ser mayor que cero');
  if (!isFiniteNumber(unitCost) || unitCost < 0) throw new Error('El costo unitario debe ser un número no negativo');
  if (!discount) {
    return {
      normalPrice: round2(unitCost),
      effectiveUnitPrice: round4(unitCost),
      subtotal: round2(quantity * unitCost),
    };
  }

  const valid = validateLotDiscount(discount);
  const completeLots = Math.floor(quantity / valid.lotQuantity);
  const appliedRepetitions = valid.maxRepetitions === null
    ? completeLots
    : Math.min(completeLots, valid.maxRepetitions);
  const promotionalUnits = appliedRepetitions * valid.lotQuantity;
  const normalUnits = quantity - promotionalUnits;
  const subtotal = round2(promotionalUnits * valid.promotionalPrice + normalUnits * valid.normalPrice);
  return {
    normalPrice: round2(valid.normalPrice),
    effectiveUnitPrice: round4(subtotal / quantity),
    subtotal,
    discount: { ...valid, appliedRepetitions, promotionalUnits, normalUnits },
  };
};

export type QuoteLinePricingInput = { unitCost: number; discount?: LotDiscount | null };

/** Precio de una partida de cotización para la cantidad solicitada o elegida. */
export const priceQuoteItem = (item: QuoteLinePricingInput, quantity: number) =>
  priceLine(quantity, item.unitCost, item.discount);
