import test, { after, afterEach, before, mock } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import apiApp from '../src/app';
import quoteLifecycleRouter from '../src/quoteLifecycle';
import { Department, Product, Quote, QuoteRequest, Supplier } from '../src/models';
import { supportsTransactions, testMongoUri } from './testMongo';

const buildApp = () => {
  const app = express();
  app.use(express.json());
  app.use('/api/quote-requests', quoteLifecycleRouter);
  return app;
};
const lifecycleApp = buildApp();

// Los mocks se restauran explícitamente: las pruebas de integración necesitan los modelos reales.
afterEach(() => mock.restoreAll());

const requestId = '507f1f77bcf86cd799439011';
const otherRequestId = '507f1f77bcf86cd799439012';
const quoteId = '507f1f77bcf86cd799439021';
const otherQuoteId = '507f1f77bcf86cd799439022';
const selectQuote = (id: string, body: unknown = { quoteId }) => request(lifecycleApp).post(`/api/quote-requests/${id}/selection`).send(body as object);

const productId = '507f1f77bcf86cd799439031';
const supplierId = '507f1f77bcf86cd799439041';
const requestDoc = (overrides: Record<string, unknown> = {}) => ({
  _id: requestId,
  id: requestId,
  title: 'Compra',
  status: 'open',
  offersRevision: 0,
  items: [{ productId, quantity: 1 }],
  ...overrides,
});
const quoteDoc = (overrides: Record<string, unknown> = {}) => ({
  _id: quoteId,
  id: quoteId,
  requestId,
  supplierId,
  total: 100,
  items: [{ productId, quantity: 1, unitCost: 10 }],
  ...overrides,
});
const mockQuoteFind = (quotes: unknown[]) => {
  mock.method(Quote, 'find', (() => ({ lean: () => Promise.resolve(quotes) })) as never);
};

// --- Pruebas con mocks: contrato HTTP y forma de la actualización condicional ---

test('selecciona manualmente una cotización y responde la solicitud actualizada', async () => {
  let filter: Record<string, unknown> | undefined;
  let update: Record<string, unknown> | undefined;
  mock.method(QuoteRequest, 'findById', (() => Promise.resolve(requestDoc())) as never);
  mock.method(Quote, 'findById', (() => Promise.resolve(quoteDoc())) as never);
  mockQuoteFind([quoteDoc()]);
  mock.method(QuoteRequest, 'findOneAndUpdate', ((conditions: Record<string, unknown>, changes: Record<string, unknown>) => {
    filter = conditions;
    update = changes;
    return Promise.resolve({ _id: requestId, id: requestId, title: 'Compra', status: 'closed', selectedQuoteId: quoteId });
  }) as never);

  const response = await selectQuote(requestId, { quoteId });

  assert.equal(response.status, 200);
  assert.equal(response.body.status, 'closed');
  assert.equal(response.body.selectedQuoteId, quoteId);
  assert.equal(response.body.title, 'Compra');
  assert.equal(filter?._id, requestId);
  assert.equal(filter?.status, 'open');
  assert.deepEqual(filter?.purchaseMode, { $ne: 'draft' });
  assert.ok(Array.isArray(filter?.$or));
  assert.deepEqual(update?.$set, { status: 'closed', selectedQuoteId: quoteId, purchaseMode: 'legacy' });
  const entry = (update?.$push as { decisionHistory: { action: string; quoteId: string; at: Date } }).decisionHistory;
  assert.equal(entry.action, 'selected');
  assert.equal(entry.quoteId, quoteId);
  assert.ok(entry.at instanceof Date);
});

test('rechaza con 400 identificadores inválidos o ausentes', async () => {
  let lookedUp = false;
  mock.method(QuoteRequest, 'findById', (() => { lookedUp = true; return Promise.resolve(null); }) as never);

  const responses = [
    await selectQuote('no-es-un-id', { quoteId }),
    await selectQuote(requestId, { quoteId: 'no-es-un-id' }),
    await selectQuote(requestId, {}),
    await selectQuote(requestId, { quoteId: 123 }),
  ];

  assert.deepEqual(responses.map(response => response.status), [400, 400, 400, 400]);
  responses.forEach(response => assert.equal(response.body.error, 'ID inválido'));
  assert.equal(lookedUp, false);
});

test('rechaza con 404 cuando la solicitud o la cotización no existen', async () => {
  let requestFound: unknown = null;
  let updated = false;
  mock.method(QuoteRequest, 'findById', (() => Promise.resolve(requestFound)) as never);
  mock.method(Quote, 'findById', (() => Promise.resolve(null)) as never);
  mock.method(QuoteRequest, 'findOneAndUpdate', (() => { updated = true; return Promise.resolve(null); }) as never);

  let response = await selectQuote(requestId, { quoteId });
  assert.equal(response.status, 404);
  assert.equal(response.body.error, 'Solicitud no encontrada');

  requestFound = { _id: requestId, status: 'open' };
  response = await selectQuote(requestId, { quoteId });
  assert.equal(response.status, 404);
  assert.equal(response.body.error, 'Cotización no encontrada');
  assert.equal(updated, false);
});

test('rechaza con 409 una cotización de otra solicitud sin cerrar la solicitud', async () => {
  let updated = false;
  mock.method(QuoteRequest, 'findById', (() => Promise.resolve({ _id: requestId, status: 'open' })) as never);
  mock.method(Quote, 'findById', (() => Promise.resolve({ _id: otherQuoteId, requestId: otherRequestId })) as never);
  mock.method(QuoteRequest, 'findOneAndUpdate', (() => { updated = true; return Promise.resolve(null); }) as never);

  const response = await selectQuote(requestId, { quoteId: otherQuoteId });

  assert.equal(response.status, 409);
  assert.equal(response.body.error, 'La cotización pertenece a otra solicitud');
  assert.equal(updated, false);
});

test('rechaza con 409 una solicitud ya cerrada sin volver a actualizarla', async () => {
  let updated = false;
  mock.method(QuoteRequest, 'findById', (() => Promise.resolve({ _id: requestId, status: 'closed', selectedQuoteId: quoteId })) as never);
  mock.method(Quote, 'findById', (() => Promise.resolve({ _id: otherQuoteId, requestId })) as never);
  mock.method(QuoteRequest, 'findOneAndUpdate', (() => { updated = true; return Promise.resolve(null); }) as never);

  const response = await selectQuote(requestId, { quoteId: otherQuoteId });

  assert.equal(response.status, 409);
  assert.equal(response.body.error, 'La solicitud está cerrada');
  assert.equal(updated, false);
});

test('informa 409 cuando la actualización condicional pierde una selección simultánea', async () => {
  mock.method(QuoteRequest, 'findById', (() => Promise.resolve(requestDoc())) as never);
  mock.method(Quote, 'findById', (() => Promise.resolve(quoteDoc())) as never);
  mockQuoteFind([quoteDoc()]);
  mock.method(QuoteRequest, 'findOneAndUpdate', (() => Promise.resolve(null)) as never);

  const response = await selectQuote(requestId, { quoteId });

  assert.equal(response.status, 409);
  assert.equal(response.body.error, 'La solicitud ya fue cerrada por otra selección');
});

// --- Pruebas de integración: persistencia real en una base de pruebas propia ---

const dbName = `prover_test_quote_lifecycle_${Date.now()}_${process.pid}`;
const uri = testMongoUri(dbName);
let connected = false;
let transactions = false;

before(async () => {
  try {
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 2000 });
    connected = mongoose.connection.readyState === 1;
    if (connected) transactions = await supportsTransactions();
  } catch {
    connected = false;
  }
});

after(async () => {
  if (mongoose.connection.readyState === 0) return;
  if (connected && mongoose.connection.name === dbName && dbName.startsWith('prover_test_quote_lifecycle_')) {
    await mongoose.connection.dropDatabase();
  }
  await mongoose.disconnect();
});

type SeededQuote = { id: string; total: number; supplierId: string };

async function seedScenario(totals: number[]) {
  const token = new mongoose.Types.ObjectId().toHexString();
  const department = await Department.create({ name: `Compras ${token}`, pricing: { method: 'markup', rate: 0.1, taxes: [] } });
  const product = await Product.create({ name: `Tornillo ${token}`, unit: 'pieza', departmentId: department._id });
  const quoteRequest = await QuoteRequest.create({ title: `Compra ${token}`, items: [{ productId: product._id, quantity: 10 }] });
  const quotes: SeededQuote[] = [];
  for (const [index, total] of totals.entries()) {
    const supplier = await Supplier.create({ name: `Proveedor ${index} ${token}`, contact: `proveedor${index}@example.com`, channel: 'correo' });
    const quote = await Quote.create({
      requestId: quoteRequest._id,
      supplierId: supplier._id,
      items: [{ productId: product._id, quantity: 10, unitCost: total / 10 }],
      extraCharges: 0,
      deliveryDays: index + 1,
      paymentTerms: 'Contado',
      sourceChannel: 'correo',
      total,
    });
    quotes.push({ id: quote.id, total, supplierId: supplier.id });
  }
  return { quoteRequest, quotes, product };
}

test('selecciona manualmente una cotización empatada y persiste el cierre', async t => {
  if (!connected) return t.skip('MongoDB no disponible en 127.0.0.1:27017');
  const { quoteRequest, quotes } = await seedScenario([100, 100, 120]);
  const chosen = quotes[1];

  const response = await selectQuote(quoteRequest.id, { quoteId: chosen.id });

  assert.equal(response.status, 200);
  assert.equal(response.body.status, 'closed');
  assert.equal(response.body._id, quoteRequest.id);
  assert.equal(response.body.selectedQuoteId, chosen.id);
  const stored = await QuoteRequest.findById(quoteRequest.id).lean();
  assert.equal(stored?.status, 'closed');
  assert.equal(String(stored?.selectedQuoteId), chosen.id);
});

test('rechaza una cotización de otra solicitud y deja la solicitud abierta', async t => {
  if (!connected) return t.skip('MongoDB no disponible en 127.0.0.1:27017');
  const target = await seedScenario([100]);
  const foreign = await seedScenario([90]);

  const response = await selectQuote(target.quoteRequest.id, { quoteId: foreign.quotes[0].id });

  assert.equal(response.status, 409);
  assert.equal(response.body.error, 'La cotización pertenece a otra solicitud');
  const stored = await QuoteRequest.findById(target.quoteRequest.id).lean();
  assert.equal(stored?.status, 'open');
  assert.equal(stored?.selectedQuoteId, undefined);
  const untouched = await QuoteRequest.findById(foreign.quoteRequest.id).lean();
  assert.equal(untouched?.status, 'open');
});

test('rechaza seleccionar en una solicitud ya cerrada y conserva la selección original', async t => {
  if (!connected) return t.skip('MongoDB no disponible en 127.0.0.1:27017');
  const { quoteRequest, quotes } = await seedScenario([100, 110]);
  const firstResponse = await selectQuote(quoteRequest.id, { quoteId: quotes[0].id });
  assert.equal(firstResponse.status, 200);

  const response = await selectQuote(quoteRequest.id, { quoteId: quotes[1].id });

  assert.equal(response.status, 409);
  assert.equal(response.body.error, 'La solicitud está cerrada');
  const stored = await QuoteRequest.findById(quoteRequest.id).lean();
  assert.equal(stored?.status, 'closed');
  assert.equal(String(stored?.selectedQuoteId), quotes[0].id);
});

test('valida identificadores inválidos y recursos inexistentes contra la base de datos', async t => {
  if (!connected) return t.skip('MongoDB no disponible en 127.0.0.1:27017');
  const { quoteRequest, quotes } = await seedScenario([100]);
  const absentRequestId = new mongoose.Types.ObjectId().toHexString();
  const absentQuoteId = new mongoose.Types.ObjectId().toHexString();

  assert.equal((await selectQuote('no-es-un-id', { quoteId: quotes[0].id })).status, 400);
  assert.equal((await selectQuote(quoteRequest.id, { quoteId: 'no-es-un-id' })).status, 400);
  assert.equal((await selectQuote(absentRequestId, { quoteId: quotes[0].id })).status, 404);
  assert.equal((await selectQuote(quoteRequest.id, { quoteId: absentQuoteId })).status, 404);
  const stored = await QuoteRequest.findById(quoteRequest.id).lean();
  assert.equal(stored?.status, 'open');
});

test('impide dos selecciones simultáneas con la actualización condicional atómica', async t => {
  if (!connected) return t.skip('MongoDB no disponible en 127.0.0.1:27017');
  const { quoteRequest, quotes } = await seedScenario([100, 120]);

  const responses = await Promise.all([
    selectQuote(quoteRequest.id, { quoteId: quotes[0].id }),
    selectQuote(quoteRequest.id, { quoteId: quotes[1].id }),
  ]);

  assert.deepEqual(responses.map(response => response.status).sort(), [200, 409]);
  const stored = await QuoteRequest.findById(quoteRequest.id).lean();
  assert.equal(stored?.status, 'closed');
  assert.ok([quotes[0].id, quotes[1].id].includes(String(stored?.selectedQuoteId)));
});

test('la solicitud cerrada rechaza nuevas cotizaciones con el código existente', async t => {
  if (!connected) return t.skip('MongoDB de pruebas no disponible (define PROVER_TEST_MONGODB_URI)');
  if (!transactions) return t.skip('El alta de ofertas requiere MongoDB como replica set');
  const { quoteRequest, quotes, product } = await seedScenario([100]);
  assert.equal((await selectQuote(quoteRequest.id, { quoteId: quotes[0].id })).status, 200);

  const response = await request(apiApp).post(`/api/quote-requests/${quoteRequest.id}/quotes`).send({
    supplierId: quotes[0].supplierId,
    items: [{ productId: product.id, quantity: 10, unitCost: 10 }],
    extraCharges: 0,
    deliveryDays: 1,
    paymentTerms: 'Contado',
    sourceChannel: 'correo',
  });

  assert.equal(response.status, 409);
  assert.equal(response.body.error, 'La solicitud está cerrada');
});

test('las solicitudes existentes siguen sin el campo opcional de selección', async t => {
  if (!connected) return t.skip('MongoDB no disponible en 127.0.0.1:27017');
  const { quoteRequest } = await seedScenario([100]);

  const stored = await QuoteRequest.findById(quoteRequest.id).lean();

  assert.equal(stored?.status, 'open');
  assert.equal(Object.prototype.hasOwnProperty.call(stored, 'selectedQuoteId'), false);
});

test('reabre una solicitud y conserva el historial al cambiar la cotización elegida', async t => {
  if (!connected) return t.skip('MongoDB no disponible en 127.0.0.1:27017');
  const { quoteRequest, quotes } = await seedScenario([100, 110]);
  assert.equal((await selectQuote(quoteRequest.id, { quoteId: quotes[0].id })).status, 200);

  const reopened = await request(apiApp).post(`/api/quote-requests/${quoteRequest.id}/reopen`);
  assert.equal(reopened.status, 200);
  assert.equal(reopened.body.status, 'open');
  assert.equal(reopened.body.selectedQuoteId, undefined);
  assert.equal((await request(apiApp).post(`/api/quote-requests/${quoteRequest.id}/reopen`)).status, 409);

  const changed = await selectQuote(quoteRequest.id, { quoteId: quotes[1].id });
  assert.equal(changed.status, 200);
  const stored = await QuoteRequest.findById(quoteRequest.id).lean();
  assert.equal(stored?.status, 'closed');
  assert.equal(String(stored?.selectedQuoteId), quotes[1].id);
  assert.deepEqual(stored?.decisionHistory.map(event => event.action), ['selected', 'reopened', 'selected']);
  assert.deepEqual(stored?.decisionHistory.map(event => String(event.quoteId)), [quotes[0].id, quotes[0].id, quotes[1].id]);
  assert.ok(stored?.decisionHistory.every(event => event.at instanceof Date));
});

test('valida errores y conserva la cotización de una solicitud cerrada antes del historial', async t => {
  if (!connected) return t.skip('MongoDB no disponible en 127.0.0.1:27017');
  assert.equal((await request(apiApp).post('/api/quote-requests/invalido/reopen')).status, 400);
  assert.equal((await request(apiApp).post(`/api/quote-requests/${new mongoose.Types.ObjectId()}/reopen`)).status, 404);
  const { quoteRequest, quotes } = await seedScenario([100]);
  await QuoteRequest.collection.updateOne({ _id: quoteRequest._id }, { $set: { status: 'closed', selectedQuoteId: new mongoose.Types.ObjectId(quotes[0].id) }, $unset: { decisionHistory: '' } });
  const response = await request(apiApp).post(`/api/quote-requests/${quoteRequest.id}/reopen`);
  assert.equal(response.status, 200);
  assert.equal(response.body.decisionHistory[0].action, 'reopened');
  assert.equal(response.body.decisionHistory[0].quoteId, quotes[0].id);
});
