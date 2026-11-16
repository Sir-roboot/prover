import test from 'node:test';
import assert from 'node:assert/strict';
import { calculatePrice } from '../src/pricing';

test('recargo sobre costo con impuesto configurado', () => {
  assert.deepEqual(calculatePrice(100, { method: 'markup', rate: 0.30, taxes: [{ name: 'Ejemplo', rate: 0.16 }] }), {
    cost: 100, method: 'markup', rate: 0.30, profit: 30, subtotal: 130,
    taxes: [{ name: 'Ejemplo', rate: 0.16, amount: 20.8 }], finalPrice: 150.8,
  });
});

test('margen sobre precio de venta', () => {
  assert.equal(calculatePrice(100, { method: 'margin', rate: 0.30, taxes: [] }).subtotal, 142.86);
});

test('el desglose redondeado conserva la suma del costo y la ganancia', () => {
  const result = calculatePrice(0.335, { method: 'margin', rate: 0.30, taxes: [] });
  assert.equal(result.cost, 0.34);
  assert.equal(result.profit, 0.14);
  assert.equal(result.subtotal, 0.48);
});
