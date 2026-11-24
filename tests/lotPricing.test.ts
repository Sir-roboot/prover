import test from 'node:test';
import assert from 'node:assert/strict';
import { lotDiscountError, priceLine, priceQuoteItem, validateLotDiscount } from '../src/lotPricing';

test('sin descuento cobra todo al precio normal', () => {
  assert.deepEqual(priceLine(12, 100), {
    normalPrice: 100,
    effectiveUnitPrice: 100,
    subtotal: 1200,
  });
});

test('aplica lotes promocionales y cobra el resto a precio normal', () => {
  const result = priceLine(12, 100, { lotQuantity: 5, normalPrice: 100, promotionalPrice: 80, maxRepetitions: 2 });
  assert.equal(result.subtotal, 1000);
  assert.equal(result.effectiveUnitPrice, 83.3333);
  assert.deepEqual(result.discount, {
    lotQuantity: 5,
    normalPrice: 100,
    promotionalPrice: 80,
    maxRepetitions: 2,
    appliedRepetitions: 2,
    promotionalUnits: 10,
    normalUnits: 2,
  });
});

test('respeta el límite de repeticiones de la oferta', () => {
  const result = priceLine(30, 100, { lotQuantity: 5, normalPrice: 100, promotionalPrice: 80, maxRepetitions: 2 });
  assert.equal(result.discount?.appliedRepetitions, 2);
  assert.equal(result.discount?.promotionalUnits, 10);
  assert.equal(result.discount?.normalUnits, 20);
  assert.equal(result.subtotal, 2800);
});

test('no aplica promoción si la cantidad no alcanza un lote', () => {
  const result = priceLine(4, 100, { lotQuantity: 5, normalPrice: 100, promotionalPrice: 80, maxRepetitions: 1 });
  assert.equal(result.discount?.appliedRepetitions, 0);
  assert.equal(result.discount?.normalUnits, 4);
  assert.equal(result.subtotal, 400);
});

test('calcula el precio de una partida de oferta para una cantidad elegida', () => {
  const item = { unitCost: 95, discount: { lotQuantity: 3, normalPrice: 95, promotionalPrice: 70, maxRepetitions: 1 } };
  const result = priceQuoteItem(item, 7);
  assert.equal(result.subtotal, 590);
  assert.equal(result.discount?.promotionalUnits, 3);
  assert.equal(result.discount?.normalUnits, 4);
});

const lotOfFour = (maxRepetitions: number | null) => ({
  lotQuantity: 4,
  normalPrice: 100,
  promotionalPrice: 80,
  maxRepetitions,
});

test('sin límite aplica todos los lotes de 4 en cantidades 4, 5 y 8', () => {
  const q4 = priceLine(4, 100, lotOfFour(null));
  assert.equal(q4.subtotal, 320);
  assert.equal(q4.effectiveUnitPrice, 80);
  assert.deepEqual(q4.discount, {
    ...lotOfFour(null), appliedRepetitions: 1, promotionalUnits: 4, normalUnits: 0,
  });

  const q5 = priceLine(5, 100, lotOfFour(null));
  assert.equal(q5.subtotal, 420);
  assert.equal(q5.effectiveUnitPrice, 84);
  assert.deepEqual(q5.discount, {
    ...lotOfFour(null), appliedRepetitions: 1, promotionalUnits: 4, normalUnits: 1,
  });

  const q8 = priceLine(8, 100, lotOfFour(null));
  assert.equal(q8.subtotal, 640);
  assert.equal(q8.effectiveUnitPrice, 80);
  assert.deepEqual(q8.discount, {
    ...lotOfFour(null), appliedRepetitions: 2, promotionalUnits: 8, normalUnits: 0,
  });

  // Sigue aplicando lotes completos más allá de la segunda repetición.
  const q9 = priceLine(9, 100, lotOfFour(null));
  assert.equal(q9.subtotal, 740);
  assert.equal(q9.discount?.appliedRepetitions, 2);
  assert.equal(q9.discount?.normalUnits, 1);
});

test('un límite entero conserva su tope en cantidades 4, 5 y 8', () => {
  const q4 = priceLine(4, 100, lotOfFour(1));
  assert.equal(q4.subtotal, 320);
  assert.equal(q4.discount?.appliedRepetitions, 1);

  const q5 = priceLine(5, 100, lotOfFour(1));
  assert.equal(q5.subtotal, 420);
  assert.equal(q5.discount?.normalUnits, 1);

  const q8 = priceLine(8, 100, lotOfFour(1));
  assert.equal(q8.subtotal, 720);
  assert.equal(q8.effectiveUnitPrice, 90);
  assert.deepEqual(q8.discount, {
    ...lotOfFour(1), appliedRepetitions: 1, promotionalUnits: 4, normalUnits: 4,
  });

  // Un entero 2 mantiene exactamente el mismo cálculo que el ilimitado para 8.
  assert.equal(priceLine(8, 100, lotOfFour(2)).subtotal, 640);
});

test('null explícito es ilimitado; ausente, no finito o de otro tipo se rechaza', () => {
  assert.equal(lotDiscountError(lotOfFour(null)), null);

  const { maxRepetitions: _omitted, ...withoutLimitField } = lotOfFour(null);
  assert.match(lotDiscountError(withoutLimitField) ?? '', /null para ilimitado/);
  assert.match(lotDiscountError({ ...lotOfFour(null), maxRepetitions: Infinity }) ?? '', /null para ilimitado/);
  assert.match(lotDiscountError({ ...lotOfFour(null), maxRepetitions: -Infinity }) ?? '', /null para ilimitado/);
  assert.match(lotDiscountError({ ...lotOfFour(null), maxRepetitions: Number.NaN }) ?? '', /null para ilimitado/);
  assert.match(lotDiscountError({ ...lotOfFour(null), maxRepetitions: '4' }) ?? '', /null para ilimitado/);
  assert.match(lotDiscountError({ ...lotOfFour(null), maxRepetitions: 'null' }) ?? '', /null para ilimitado/);

  // No se inventa un máximo artificial: un entero positivo grande es válido.
  assert.equal(lotDiscountError(lotOfFour(100000)), null);
  assert.equal(priceLine(9, 100, lotOfFour(100000)).discount?.appliedRepetitions, 2);
});

test('rechaza descuentos inválidos antes de calcular', () => {
  assert.match(lotDiscountError({ lotQuantity: 0, normalPrice: 100, promotionalPrice: 80, maxRepetitions: 1 }) ?? '', /cantidad del lote/i);
  assert.match(lotDiscountError({ lotQuantity: 5, normalPrice: 100, promotionalPrice: 101, maxRepetitions: 1 }) ?? '', /promocional/i);
  assert.match(lotDiscountError({ lotQuantity: 5, normalPrice: 100, promotionalPrice: 80, maxRepetitions: 1.5 }) ?? '', /entero/i);
  assert.match(lotDiscountError({ lotQuantity: 5, normalPrice: 100, promotionalPrice: 80, maxRepetitions: 0 }) ?? '', /repeticiones/i);
  assert.equal(lotDiscountError({ lotQuantity: 5, normalPrice: 100, promotionalPrice: 80, maxRepetitions: 1 }), null);
  assert.throws(() => validateLotDiscount(null));
  assert.throws(() => priceLine(1, 10, { lotQuantity: 0, normalPrice: 10, promotionalPrice: 5, maxRepetitions: 1 }));
});
