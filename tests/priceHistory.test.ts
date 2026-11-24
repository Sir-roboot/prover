import test, { after, before, TestContext } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import priceHistoryRouter from '../src/priceHistory';
import apiApp from '../src/app';
import { Department, Product, Quote, QuoteRequest, Supplier } from '../src/models';
import { supportsTransactions, testMongoUri } from './testMongo';

const databaseName = `prover_pricehistory_test_${process.pid}_${Date.now()}`;
const uri = testMongoUri(databaseName);

const app = express();
app.use(express.json());
app.use('/api/products', priceHistoryRouter);

let mongoAvailable = false;
let transactions = false;

before(async () => {
  try {
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 2000 });
    mongoAvailable = true;
    transactions = await supportsTransactions();
  } catch {
    mongoAvailable = false;
  }
});

after(async () => {
  if (!mongoAvailable) return;
  // Solo se elimina la base de pruebas con nombre único creada por este archivo.
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

const skipWithoutMongo = (t: TestContext) => {
  if (mongoAvailable) return false;
  t.skip('MongoDB de pruebas no disponible (define PROVER_TEST_MONGODB_URI)');
  return true;
};

const skipWithoutTransactions = (t: TestContext) => {
  if (skipWithoutMongo(t)) return true;
  if (transactions) return false;
  t.skip('El alta de ofertas requiere MongoDB como replica set');
  return true;
};

const unique = () => new mongoose.Types.ObjectId().toString();

test('responde 400 cuando el ID de producto es inválido', async () => {
  const response = await request(app).get('/api/products/no-es-un-id/quote-history');
  assert.equal(response.status, 400);
  assert.deepEqual(response.body, { error: 'ID inválido' });
});

test('responde 404 cuando el producto no existe', async t => {
  if (skipWithoutMongo(t)) return;
  const id = unique();
  const response = await request(app).get(`/api/products/${id}/quote-history`);
  assert.equal(response.status, 404);
  assert.deepEqual(response.body, { error: 'Producto no encontrado' });
});

test('devuelve historial vacío cuando el producto no tiene cotizaciones', async t => {
  if (skipWithoutMongo(t)) return;
  const suffix = unique();
  const department = await Department.create({ name: `Bebidas ${suffix}`, pricing: { method: 'markup', rate: 0.3, taxes: [] } });
  const product = await Product.create({ name: 'Producto sin historial', unit: 'pieza', departmentId: department._id });

  const response = await request(app).get(`/api/products/${product.id}/quote-history`);

  assert.equal(response.status, 200);
  assert.equal(String(response.body.product._id), product.id);
  assert.equal(response.body.product.name, 'Producto sin historial');
  assert.deepEqual(response.body.history, []);
});

test('devuelve el costo unitario capturado, ordenado por fecha y separado de cargos adicionales', async t => {
  if (skipWithoutMongo(t)) return;
  const suffix = unique();
  const department = await Department.create({ name: `Bebidas ${suffix}`, pricing: { method: 'markup', rate: 0.3, taxes: [{ name: 'IVA', rate: 0.16 }] } });
  const product = await Product.create({ name: 'Bebida 1 L', unit: 'pieza', departmentId: department._id });
  const otherProduct = await Product.create({ name: 'Bebida 2 L', unit: 'pieza', departmentId: department._id });
  const supplier = await Supplier.create({ name: 'Distribuidora Centro', contact: 'compras@ejemplo.mx', channel: 'correo' });
  const quoteRequest = await QuoteRequest.create({
    title: 'Compra semanal',
    items: [{ productId: product._id, quantity: 10 }, { productId: otherProduct._id, quantity: 5 }],
  });

  // La cotización más antigua se inserta primero para comprobar que se ordena por fecha.
  const olderQuote = await Quote.create({
    requestId: quoteRequest._id,
    supplierId: supplier._id,
    items: [{ productId: product._id, quantity: 2, unitCost: 105 }],
    extraCharges: 7,
    deliveryDays: 3,
    paymentTerms: 'Crédito',
    sourceChannel: 'telefono',
    total: 217,
  });
  const newerQuote = await Quote.create({
    requestId: quoteRequest._id,
    supplierId: supplier._id,
    items: [
      { productId: product._id, quantity: 10, unitCost: 90 },
      { productId: otherProduct._id, quantity: 5, unitCost: 20 },
    ],
    extraCharges: 15,
    deliveryDays: 2,
    paymentTerms: 'Contado',
    sourceChannel: 'correo',
    total: 1015,
  });

  const otherRequest = await QuoteRequest.create({
    title: 'Compra de otra bebida',
    items: [{ productId: otherProduct._id, quantity: 5 }],
  });
  await Quote.create({
    requestId: otherRequest._id,
    supplierId: supplier._id,
    items: [{ productId: otherProduct._id, quantity: 5, unitCost: 33 }],
    extraCharges: 0,
    deliveryDays: 1,
    paymentTerms: 'Contado',
    sourceChannel: 'correo',
    total: 165,
  });

  // Se fijan fechas distintas para comprobar que el orden es por fecha y no por inserción.
  await Quote.collection.updateOne({ _id: newerQuote._id }, { $set: { createdAt: new Date('2026-03-05T12:00:00.000Z') } });
  await Quote.collection.updateOne({ _id: olderQuote._id }, { $set: { createdAt: new Date('2026-01-10T09:30:00.000Z') } });

  const response = await request(app).get(`/api/products/${product.id}/quote-history`);

  assert.equal(response.status, 200);
  assert.equal(String(response.body.product._id), product.id);
  assert.equal(response.body.product.name, 'Bebida 1 L');
  assert.equal(response.body.history.length, 2);
  assert.deepEqual(response.body.history.map((entry: { quoteId: string }) => entry.quoteId), [newerQuote.id, olderQuote.id]);

  const [first, second] = response.body.history;
  assert.equal(first.quoteId, newerQuote.id);
  assert.equal(first.date, '2026-03-05T12:00:00.000Z');
  assert.deepEqual(first.supplier, { id: supplier.id, name: 'Distribuidora Centro' });
  assert.deepEqual(first.request, { id: quoteRequest.id, title: 'Compra semanal' });
  assert.equal(first.quantity, 10);
  assert.equal(first.unitCost, 90);
  assert.equal(first.quoteExtraCharges, 15);
  assert.equal(first.quoteTotal, 1015);

  assert.equal(second.quoteId, olderQuote.id);
  assert.equal(second.date, '2026-01-10T09:30:00.000Z');
  assert.equal(second.quantity, 2);
  assert.equal(second.unitCost, 105);
  assert.equal(second.quoteExtraCharges, 7);
  assert.equal(second.quoteTotal, 217);

  // Los costos de cotizaciones de otros productos no se mezclan y no se inventan impuestos por partida.
  assert.equal(response.body.history.some((entry: { unitCost: number }) => entry.unitCost === 20 || entry.unitCost === 33), false);
  assert.equal(first.taxes, undefined);
  assert.equal(first.suggestedPrice, null);
  assert.match(response.body.note, /impuesto/i);
  assert.match(response.body.note, /quoteExtraCharges/);
});

test('conserva el precio sugerido y las reglas vigentes al registrar cada cotización', async t => {
  if (skipWithoutTransactions(t)) return;
  const suffix = unique();
  const department = await Department.create({ name: `Historial ${suffix}`, pricing: { method: 'markup', rate: 0.3, taxes: [] } });
  const product = await Product.create({ name: 'Producto histórico', unit: 'pieza', departmentId: department._id });
  const supplier = await Supplier.create({ name: `Proveedor ${suffix}`, contact: 'ejemplo@ejemplo.mx', channel: 'correo' });
  const quoteRequest = await QuoteRequest.create({ title: 'Compra', items: [{ productId: product._id, quantity: 1 }] });
  const quoteBody = { supplierId: supplier.id, items: [{ productId: product.id, quantity: 1, unitCost: 100 }], extraCharges: 0, deliveryDays: 1, paymentTerms: 'contado', sourceChannel: 'correo' };

  const first = await request(apiApp).post(`/api/quote-requests/${quoteRequest.id}/quotes`).send(quoteBody);
  assert.equal(first.status, 201);
  assert.equal(first.body.items[0].suggestedPrice.finalPrice, 130);
  assert.equal(first.body.items[0].suggestedPrice.rate, 0.3);
  assert.equal(first.body.items[0].suggestedPrice.source, 'department');
  assert.ok(!Number.isNaN(Date.parse(first.body.items[0].suggestedPrice.calculatedAt)));

  const updated = await request(apiApp).patch(`/api/departments/${department.id}`).send({ pricing: { method: 'markup', rate: 0.5, taxes: [{ name: 'Impuesto de ejemplo', rate: 0.16 }] } });
  assert.equal(updated.status, 200);
  const second = await request(apiApp).post(`/api/quote-requests/${quoteRequest.id}/quotes`).send(quoteBody);
  assert.equal(second.status, 201);
  assert.equal(second.body.items[0].suggestedPrice.finalPrice, 174);
  assert.equal(second.body.items[0].suggestedPrice.taxes[0].amount, 24);

  const productRule = await request(apiApp).patch(`/api/products/${product.id}`).send({ pricing: { method: 'markup', rate: 0.2, taxes: [] } });
  assert.equal(productRule.status, 200);
  const third = await request(apiApp).post(`/api/quote-requests/${quoteRequest.id}/quotes`).send({ ...quoteBody, items: [{ ...quoteBody.items[0], productId: product.id.toUpperCase() }] });
  assert.equal(third.status, 201);
  assert.equal(third.body.items[0].suggestedPrice.finalPrice, 120);
  assert.equal(third.body.items[0].suggestedPrice.source, 'product');

  const history = await request(apiApp).get(`/api/products/${product.id}/quote-history`);
  assert.equal(history.status, 200);
  const byQuote = new Map(history.body.history.map((entry: any) => [entry.quoteId, entry.suggestedPrice]));
  assert.equal((byQuote.get(first.body._id) as any).finalPrice, 130);
  assert.equal((byQuote.get(first.body._id) as any).rate, 0.3);
  assert.equal((byQuote.get(second.body._id) as any).finalPrice, 174);
  assert.equal((byQuote.get(third.body._id) as any).finalPrice, 120);
});
