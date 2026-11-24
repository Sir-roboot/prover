import test, { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import app from '../src/app';
import { Quote, QuoteRequest } from '../src/models';

const requestId = '507f1f77bcf86cd799439011';
const productA = '507f1f77bcf86cd799439031';
const productB = '507f1f77bcf86cd799439032';
const supplierOne = '507f1f77bcf86cd799439041';
const supplierTwo = '507f1f77bcf86cd799439042';
const supplierThree = '507f1f77bcf86cd799439043';

const quote = (
  id: string,
  supplierId: string,
  createdAt: string,
  items: { productId: string; quantity: number; unitCost: number }[],
  total: number,
) => ({ _id: id, supplierId, createdAt, items, total });

const mockComparison = (t: TestContext, offers: unknown[]) => {
  t.mock.method(QuoteRequest, 'findById', (() => Promise.resolve({
    id: requestId,
    title: 'Compra',
    items: [{ productId: productA, quantity: 10 }, { productId: productB, quantity: 5 }],
  })) as never);
  t.mock.method(Quote, 'find', (() => ({
    populate: () => ({
      sort: () => Promise.resolve(offers),
    }),
  })) as never);
};

test('no declara un total menor cuando las ofertas vigentes no cubren el mismo conjunto y cantidad', async t => {
  const fullOne = quote('507f1f77bcf86cd799439051', supplierOne, '2026-01-01T00:00:00.000Z', [
    { productId: productA, quantity: 10, unitCost: 100 },
    { productId: productB, quantity: 5, unitCost: 20 },
  ], 1100);
  const fullTwo = quote('507f1f77bcf86cd799439052', supplierTwo, '2026-01-02T00:00:00.000Z', [
    { productId: productA, quantity: 10, unitCost: 100 },
    { productId: productB, quantity: 5, unitCost: 20 },
  ], 1100);
  // Oferta parcial: solo A. Su total de 900 no debe declararse menor global.
  const partial = quote('507f1f77bcf86cd799439053', supplierThree, '2026-01-03T00:00:00.000Z', [
    { productId: productA, quantity: 10, unitCost: 90 },
  ], 900);
  // Histórica de A del mismo proveedor uno; no participa en la comparación vigente.
  const historical = quote('507f1f77bcf86cd799439054', supplierOne, '2025-12-01T00:00:00.000Z', [
    { productId: productA, quantity: 10, unitCost: 50 },
  ], 500);
  mockComparison(t, [fullOne, fullTwo, partial, historical]);

  const response = await request(app).get(`/api/quote-requests/${requestId}/comparison`);
  assert.equal(response.status, 200, response.text);
  assert.deepEqual(response.body.lowestPriceQuoteIds, []);
  assert.equal(response.body.lowestPriceComparison.comparable, false);
  assert.match(response.body.lowestPriceComparison.reason, /mismo conjunto/);

  const byProduct = new Map(response.body.lowestPriceByProduct.map((entry: { productId: string }) => [entry.productId, entry]));
  const a = byProduct.get(productA) as { lowestUnitPrice: number; quoteIds: string[]; historicalOffers: { quoteId: string }[] };
  const b = byProduct.get(productB) as { lowestUnitPrice: number; quoteIds: string[] };
  // A: la oferta parcial sí cubre A y es la más barata; A incluye todas las vigentes.
  assert.equal(a.lowestUnitPrice, 90);
  assert.deepEqual(a.quoteIds, [partial._id]);
  // B: empate completo entre las dos ofertas vigentes que cubren B.
  assert.equal(b.lowestUnitPrice, 20);
  assert.deepEqual(b.quoteIds.sort(), [fullOne._id, fullTwo._id].sort());
  // Histórico separado: el precio 50 no participa ni se declara menor.
  assert.deepEqual(a.historicalOffers.map((offer: { quoteId: string }) => offer.quoteId), [historical._id]);
  assert.equal(response.body.historicalQuotes.some((entry: { _id: string }) => entry._id === historical._id), true);
  assert.equal(response.body.lowestPriceQuoteIds.includes(partial._id), false);
});

test('incluye todos los empates vigentes cuando las ofertas sí son comparables', async t => {
  const first = quote('507f1f77bcf86cd799439061', supplierOne, '2026-02-01T00:00:00.000Z', [
    { productId: productA, quantity: 10, unitCost: 100 },
    { productId: productB, quantity: 5, unitCost: 20 },
  ], 1100);
  const second = quote('507f1f77bcf86cd799439062', supplierTwo, '2026-02-02T00:00:00.000Z', [
    { productId: productA, quantity: 10, unitCost: 100 },
    { productId: productB, quantity: 5, unitCost: 20 },
  ], 1100);
  const historical = quote('507f1f77bcf86cd799439063', supplierOne, '2025-11-01T00:00:00.000Z', [
    { productId: productA, quantity: 10, unitCost: 10 },
    { productId: productB, quantity: 5, unitCost: 1 },
  ], 105);
  mockComparison(t, [first, second, historical]);

  const response = await request(app).get(`/api/quote-requests/${requestId}/comparison`);
  assert.equal(response.status, 200, response.text);
  assert.equal(response.body.lowestPriceComparison.comparable, true);
  assert.deepEqual(response.body.lowestPriceQuoteIds.sort(), [first._id, second._id].sort());
  for (const entry of response.body.lowestPriceByProduct) {
    assert.deepEqual(entry.quoteIds.sort(), [first._id, second._id].sort());
    assert.equal(entry.historicalOffers.length, 1);
  }
  // El histórico de 105 no puede ganar ni inducir una selección automática.
  assert.equal(response.body.lowestPriceQuoteIds.includes(historical._id), false);
  assert.equal(response.body.selectedQuoteId, undefined);
});

test('una oferta reemplazada solo para un producto conserva su vigencia para el otro', async t => {
  // fullOne es más barata en A, pero otra carga posterior del mismo proveedor la
  // reemplaza solo en B. Debe seguir compitiendo por A y quedar fuera de B.
  const fullOne = quote('507f1f77bcf86cd799439071', supplierOne, '2026-03-01T00:00:00.000Z', [
    { productId: productA, quantity: 10, unitCost: 80 },
    { productId: productB, quantity: 5, unitCost: 20 },
  ], 900);
  const fullTwo = quote('507f1f77bcf86cd799439072', supplierTwo, '2026-03-02T00:00:00.000Z', [
    { productId: productA, quantity: 10, unitCost: 90 },
    { productId: productB, quantity: 5, unitCost: 20 },
  ], 1000);
  const newerB = quote('507f1f77bcf86cd799439073', supplierOne, '2026-03-03T00:00:00.000Z', [
    { productId: productB, quantity: 5, unitCost: 10 },
  ], 50);
  mockComparison(t, [fullOne, fullTwo, newerB]);

  const response = await request(app).get(`/api/quote-requests/${requestId}/comparison`);
  assert.equal(response.status, 200, response.text);
  const byProduct = new Map(response.body.lowestPriceByProduct.map((entry: { productId: string }) => [entry.productId, entry]));
  const a = byProduct.get(productA) as { lowestUnitPrice: number; quoteIds: string[] };
  const b = byProduct.get(productB) as { lowestUnitPrice: number; quoteIds: string[] };
  assert.equal(a.lowestUnitPrice, 80);
  assert.deepEqual(a.quoteIds, [fullOne._id]);
  assert.equal(b.lowestUnitPrice, 10);
  assert.deepEqual(b.quoteIds, [newerB._id]);
  // La oferta mixta no es "vigente completa", pero sí aporta su precio de A.
  assert.equal(response.body.currentQuotes.some((entry: { _id: string }) => entry._id === fullOne._id), false);
});
