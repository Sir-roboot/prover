import test, { after, before, TestContext } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import request from 'supertest';
import app from '../src/app';
import { Department, Product, PurchaseDraft, Quote, QuoteRequest, Supplier } from '../src/models';
import { supportsTransactions, testMongoUri } from './testMongo';

const dbName = `prover_legacy_draft_race_${process.pid}_${Date.now()}`;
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
  if (connected && mongoose.connection.name === dbName) await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

const skipWithoutReplica = (t: TestContext) => {
  if (!connected) {
    t.skip('MongoDB de pruebas no disponible (define PROVER_TEST_MONGODB_URI)');
    return true;
  }
  if (!transactions) {
    t.skip('La carrera entre selección anterior y borrador requiere transacciones');
    return true;
  }
  return false;
};

const seed = async (quantities: number[] = [10]) => {
  const token = new mongoose.Types.ObjectId().toHexString();
  const department = await Department.create({
    name: `Carrera ${token}`,
    pricing: { method: 'markup', rate: 0.1, taxes: [] },
  });
  const products = await Product.create(quantities.map((_, index) => ({
    name: `Producto ${index} ${token}`,
    unit: 'pieza',
    departmentId: department._id,
  })));
  const quoteRequest = await QuoteRequest.create({
    title: `Solicitud carrera ${token}`,
    items: products.map((product, index) => ({ productId: product._id, quantity: quantities[index] })),
  });
  const supplier = await Supplier.create({ name: `Proveedor ${token}`, contact: 'proveedor@example.com', channel: 'correo' });
  return { quoteRequest, products, supplier, department };
};

const quoteBody = (supplierId: string, items: Record<string, unknown>[]) => ({
  supplierId,
  items,
  extraCharges: 0,
  deliveryDays: 1,
  paymentTerms: 'Contado',
  sourceChannel: 'correo',
});

const createLegacyQuote = (requestId: string, supplierId: string, productId: string, quantity: number, unitCost: number) =>
  request(app).post(`/api/quote-requests/${requestId}/quotes`).send(quoteBody(supplierId, [{
    productId, quantity, unitCost,
  }]));

const createOffer = (requestId: string, supplierId: string, items: Record<string, unknown>[]) =>
  request(app).post(`/api/quote-requests/${requestId}/offers`).send(quoteBody(supplierId, items));

const saveDraft = (requestId: string, selections: Record<string, unknown>[]) =>
  request(app).put(`/api/quote-requests/${requestId}/draft`).send({ selections });

test('la selección anterior y saveDraft no pueden dejar una solicitud cerrada con un borrador abierto', async t => {
  if (skipWithoutReplica(t)) return;

  for (let round = 0; round < 5; round += 1) {
    const { quoteRequest, products, supplier } = await seed([10]);
    const quote = await createLegacyQuote(quoteRequest.id, supplier.id, products[0].id, 10, 100);
    assert.equal(quote.status, 201, quote.text);
    const selections = [{ productId: products[0].id, quoteId: quote.body._id, quantity: 10 }];

    const [selected, saved] = await Promise.all([
      request(app).post(`/api/quote-requests/${quoteRequest.id}/selection`).send({ quoteId: quote.body._id }),
      saveDraft(quoteRequest.id, selections),
    ]);

    assert.ok([200, 409].includes(selected.status), `ronda ${round} selección: ${selected.status} ${selected.text}`);
    assert.ok([200, 409].includes(saved.status), `ronda ${round} borrador: ${saved.status} ${saved.text}`);
    assert.equal([selected.status, saved.status].filter(status => status === 200).length, 1,
      `ronda ${round}: exactamente una vía debe ganar (${selected.status}/${saved.status})`);

    const storedRequest = await QuoteRequest.findById(quoteRequest.id).lean();
    const storedDraft = await PurchaseDraft.findOne({ requestId: quoteRequest.id }).lean();

    if (selected.status === 200) {
      assert.equal(storedRequest?.status, 'closed');
      // Invariante: un cierre anterior no deja un borrador abierto imposible de reabrir.
      assert.equal(storedDraft, null);
      assert.equal(saved.status, 409);
      const reopened = await request(app).post(`/api/quote-requests/${quoteRequest.id}/reopen`);
      assert.equal(reopened.status, 200, reopened.text);
      assert.equal((await QuoteRequest.findById(quoteRequest.id).lean())?.status, 'open');
    } else {
      assert.equal(saved.status, 200);
      assert.equal(storedRequest?.status, 'open');
      assert.equal(storedDraft?.status, 'draft');
      const legacyReopen = await request(app).post(`/api/quote-requests/${quoteRequest.id}/reopen`);
      assert.equal(legacyReopen.status, 409);
      const closed = await request(app).post(`/api/quote-requests/${quoteRequest.id}/draft/close`);
      assert.equal(closed.status, 200, closed.text);
      const finalRequest = await QuoteRequest.findById(quoteRequest.id).lean();
      const finalDraft = await PurchaseDraft.findOne({ requestId: quoteRequest.id }).lean();
      assert.equal(finalRequest?.status, 'closed');
      assert.equal(finalDraft?.status, 'closed');
    }
  }
});

test('la selección anterior rechaza ofertas incompletas u obsoletas', async t => {
  if (skipWithoutReplica(t)) return;

  const partial = await seed([10]);
  const partialOffer = await createOffer(partial.quoteRequest.id, partial.supplier.id, [{
    productId: partial.products[0].id,
    quantity: 5,
    unitCost: 100,
  }]);
  assert.equal(partialOffer.status, 201, partialOffer.text);
  const incompleteSelection = await request(app)
    .post(`/api/quote-requests/${partial.quoteRequest.id}/selection`)
    .send({ quoteId: partialOffer.body._id });
  assert.equal(incompleteSelection.status, 409, incompleteSelection.text);
  assert.match(incompleteSelection.body.error, /incompleta/);
  assert.equal((await QuoteRequest.findById(partial.quoteRequest.id).lean())?.status, 'open');
  assert.equal(await PurchaseDraft.countDocuments({ requestId: partial.quoteRequest._id }), 0);

  const obsolete = await seed([10]);
  const older = await createLegacyQuote(obsolete.quoteRequest.id, obsolete.supplier.id, obsolete.products[0].id, 10, 100);
  assert.equal(older.status, 201, older.text);
  const newer = await createOffer(obsolete.quoteRequest.id, obsolete.supplier.id, [{
    productId: obsolete.products[0].id,
    quantity: 10,
    unitCost: 90,
  }]);
  assert.equal(newer.status, 201, newer.text);
  const obsoleteSelection = await request(app)
    .post(`/api/quote-requests/${obsolete.quoteRequest.id}/selection`)
    .send({ quoteId: older.body._id });
  assert.equal(obsoleteSelection.status, 409, obsoleteSelection.text);
  assert.match(obsoleteSelection.body.error, /ya no es la vigente/);
  assert.equal((await QuoteRequest.findById(obsolete.quoteRequest.id).lean())?.status, 'open');
  assert.equal(await Quote.countDocuments({ requestId: obsolete.quoteRequest._id }), 2);
});
