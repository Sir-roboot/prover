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

test('rechaza descuentos inválidos antes de calcular', () => {
  assert.match(lotDiscountError({ lotQuantity: 0, normalPrice: 100, promotionalPrice: 80, maxRepetitions: 1 }) ?? '', /cantidad del lote/i);
  assert.match(lotDiscountError({ lotQuantity: 5, normalPrice: 100, promotionalPrice: 101, maxRepetitions: 1 }) ?? '', /promocional/i);
  assert.match(lotDiscountError({ lotQuantity: 5, normalPrice: 100, promotionalPrice: 80, maxRepetitions: 1.5 }) ?? '', /entero/i);
  assert.match(lotDiscountError({ lotQuantity: 5, normalPrice: 100, promotionalPrice: 80, maxRepetitions: 0 }) ?? '', /repeticiones/i);
  assert.equal(lotDiscountError({ lotQuantity: 5, normalPrice: 100, promotionalPrice: 80, maxRepetitions: 1 }), null);
  assert.throws(() => validateLotDiscount(null));
  assert.throws(() => priceLine(1, 10, { lotQuantity: 0, normalPrice: 10, promotionalPrice: 5, maxRepetitions: 1 }));
});
