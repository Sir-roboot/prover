import test, { after, before, TestContext } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import request from 'supertest';
import app from '../src/app';
import { Department, Product, Quote, QuoteRequest, Supplier } from '../src/models';
import { supportsTransactions, testMongoUri } from './testMongo';

const dbName = `prover_test_quote_concurrency_${process.pid}_${Date.now()}`;
const uri = testMongoUri(dbName);
let connected = false;
let transactions = false;

before(async () => {
  try {
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 2000 });
    connected = true;
    transactions = await supportsTransactions();
  } catch {
    connected = false;
  }
});

after(async () => {
  if (mongoose.connection.readyState === 0) return;
  if (connected && mongoose.connection.name === dbName) await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

const skipWithoutTransactions = (t: TestContext) => {
  if (!connected) {
    t.skip('MongoDB de pruebas no disponible (define PROVER_TEST_MONGODB_URI)');
    return true;
  }
  if (!transactions) {
    t.skip('Se requiere MongoDB como replica set (transacciones)');
    return true;
  }
  return false;
};

const seedScenario = async (supplierCount = 6) => {
  const token = new mongoose.Types.ObjectId().toHexString();
  const department = await Department.create({ name: `Concurrencia ${token}`, pricing: { method: 'markup', rate: 0.1, taxes: [] } });
  const product = await Product.create({ name: `Producto ${token}`, unit: 'pieza', departmentId: department._id });
  const quoteRequest = await QuoteRequest.create({ title: `Solicitud ${token}`, items: [{ productId: product._id, quantity: 5 }] });
  const suppliers = await Supplier.create(Array.from({ length: supplierCount }, (_, index) => ({
    name: `Proveedor ${index} ${token}`, contact: `proveedor${index}@example.com`, channel: 'correo',
  })));
  return { quoteRequest, product, suppliers, department };
};

const offerBody = (supplierId: string, productId: string, unitCost = 10) => ({
  supplierId,
  items: [{ productId, quantity: 5, unitCost }],
  extraCharges: 0,
  deliveryDays: 1,
  paymentTerms: 'Contado',
  sourceChannel: 'correo',
});

const createOffer = (requestId: string, body: Record<string, unknown>) =>
  request(app).post(`/api/quote-requests/${requestId}/quotes`).send(body);

const closeRequest = (requestId: string, quoteId: string) =>
  request(app).post(`/api/quote-requests/${requestId}/selection`).send({ quoteId });


test('coordina altas concurrentes con el cierre: gana la operación que escribe primero la solicitud', async t => {
  if (skipWithoutTransactions(t)) return;

  for (let round = 0; round < 3; round += 1) {
    const { quoteRequest, product, suppliers } = await seedScenario(7);
    const baseline = await createOffer(quoteRequest.id, offerBody(suppliers[0].id, product.id));
    assert.equal(baseline.status, 201, baseline.text);

    // El cierre y seis altas parten juntos. No hay orden forzado entre ellos.
    const responses = await Promise.all([
      closeRequest(quoteRequest.id, baseline.body._id),
      ...suppliers.slice(1).map(supplier => createOffer(quoteRequest.id, offerBody(supplier.id, product.id))),
    ]);
    const closed = responses[0];
    const creations = responses.slice(1);

    assert.equal(closed.status, 200, closed.text);
    creations.forEach((response, index) => {
      assert.ok([201, 409].includes(response.status), `ronda ${round}, oferta ${index}: ${response.status} ${response.text}`);
    });
    creations.filter(response => response.status === 409).forEach(response => {
      assert.match(response.body.error, /cerrada/);
    });

    const stored = await QuoteRequest.findById(quoteRequest.id).select('+offersRevision').lean();
    assert.equal(stored?.status, 'closed');
    const storedQuotes = await Quote.find({ requestId: quoteRequest._id }).lean();
    const accepted = 1 + creations.filter(response => response.status === 201).length;
    assert.equal(storedQuotes.length, accepted);
    assert.equal(stored?.offersRevision, accepted);

    const storedSuppliers = new Set(storedQuotes.map(quote => String(quote.supplierId)));
    assert.ok(storedSuppliers.has(String(suppliers[0]._id)));
    creations.forEach((response, index) => {
      const supplierId = String(suppliers[index + 1]._id);
      if (response.status === 201) assert.ok(storedSuppliers.has(supplierId));
      else assert.equal(storedSuppliers.has(supplierId), false);
    });
  }
});

test('después del cierre no se aceptan ofertas y la reapertura conserva el historial', async t => {
  if (skipWithoutTransactions(t)) return;
  const { quoteRequest, product, suppliers } = await seedScenario(2);

  const first = await createOffer(quoteRequest.id, offerBody(suppliers[0].id, product.id));
  assert.equal(first.status, 201, first.text);



  assert.equal((await closeRequest(quoteRequest.id, first.body._id)).status, 200);

  const late = await createOffer(quoteRequest.id, offerBody(suppliers[1].id, product.id));
  assert.equal(late.status, 409);
  assert.equal(late.body.error, 'La solicitud está cerrada');
  assert.equal(await Quote.countDocuments({ requestId: quoteRequest._id }), 1);

  const reopened = await request(app).post(`/api/quote-requests/${quoteRequest.id}/reopen`);
  assert.equal(reopened.status, 200, reopened.text);
  assert.equal(reopened.body.status, 'open');
  assert.equal(reopened.body.selectedQuoteId, undefined);

  const afterReopen = await createOffer(quoteRequest.id, offerBody(suppliers[1].id, product.id));
  assert.equal(afterReopen.status, 201, afterReopen.text);
  assert.equal((await closeRequest(quoteRequest.id, afterReopen.body._id)).status, 200);

  const stored = await QuoteRequest.findById(quoteRequest.id).lean();
  assert.deepEqual(stored?.decisionHistory.map(event => event.action), ['selected', 'reopened', 'selected']);
  assert.equal(String(stored?.decisionHistory[0].quoteId), first.body._id);
  assert.equal(String(stored?.decisionHistory[2].quoteId), afterReopen.body._id);
  assert.equal(String(stored?.selectedQuoteId), afterReopen.body._id);
});


test('separa 400 de formato, 404 de referencia válida inexistente y 409 de estado', async t => {
  if (skipWithoutTransactions(t)) return;
  const { quoteRequest, product, suppliers } = await seedScenario(2);
  const valid = offerBody(suppliers[0].id, product.id);

  const badRequestId = await request(app).post('/api/quote-requests/no-es-un-id/quotes').send(valid);
  assert.equal(badRequestId.status, 400);
  assert.equal(badRequestId.body.error, 'ID inválido');

  const absentRequestId = new mongoose.Types.ObjectId().toHexString();
  const absentRequest = await request(app).post(`/api/quote-requests/${absentRequestId}/quotes`).send(valid);
  assert.equal(absentRequest.status, 404);
  assert.equal(absentRequest.body.error, 'Solicitud no encontrada');

  const badSupplier = await createOffer(quoteRequest.id, { ...valid, supplierId: 'no-es-un-id' });
  assert.equal(badSupplier.status, 400);
  assert.equal(badSupplier.body.error, 'ID de proveedor inválido');

  const absentSupplier = await createOffer(quoteRequest.id, { ...valid, supplierId: new mongoose.Types.ObjectId().toHexString() });
  assert.equal(absentSupplier.status, 404);
  assert.equal(absentSupplier.body.error, 'Proveedor no encontrado');

  const wrongQuantity = await createOffer(quoteRequest.id, { ...valid, items: [{ ...valid.items[0], quantity: 4 }] });
  assert.equal(wrongQuantity.status, 400);
  assert.equal(wrongQuantity.body.error, 'Las partidas no corresponden a la solicitud');

  assert.equal(await Quote.countDocuments({ requestId: quoteRequest._id }), 0);
  let stored = await QuoteRequest.findById(quoteRequest.id).select('+offersRevision').lean();
  assert.equal(stored?.status, 'open');
  assert.equal(stored?.offersRevision ?? 0, 0);

  const accepted = await createOffer(quoteRequest.id, valid);
  assert.equal(accepted.status, 201, accepted.text);
  assert.equal((await closeRequest(quoteRequest.id, accepted.body._id)).status, 200);
  const late = await createOffer(quoteRequest.id, valid);
  assert.equal(late.status, 409);
  assert.equal(late.body.error, 'La solicitud está cerrada');
  stored = await QuoteRequest.findById(quoteRequest.id).select('+offersRevision').lean();
  assert.equal(stored?.offersRevision, 1);
});

test('una falla de regla de precios revierte la transacción sin dejar oferta ni revisión', async t => {
  if (skipWithoutTransactions(t)) return;
  const { quoteRequest, product, department, suppliers } = await seedScenario(1);
  // Se corrompe la regla directamente en la colección para forzar una falla ya dentro de la transacción.
  await Department.collection.updateOne({ _id: department._id }, { $set: { 'pricing.rate': 1 } });

  const response = await createOffer(quoteRequest.id, offerBody(suppliers[0].id, product.id));

  assert.equal(response.status, 409);
  assert.equal(response.body.error, 'El producto no tiene una regla de precios válida');
  assert.equal(await Quote.countDocuments({ requestId: quoteRequest._id }), 0);
  const stored = await QuoteRequest.findById(quoteRequest.id).select('+offersRevision').lean();
  assert.equal(stored?.status, 'open');
  assert.equal(stored?.offersRevision ?? 0, 0);
});
