import test, { after, before, TestContext } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import request from 'supertest';
import app from '../src/app';
import { Department, Product, PurchaseDraft, PurchaseOrder, Quote, QuoteRequest, Supplier } from '../src/models';
import { supportsTransactions, testMongoUri } from './testMongo';

const dbName = `prover_lot_unlimited_test_${process.pid}_${Date.now()}`;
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
    t.skip('El flujo de pedidos requiere MongoDB como replica set (transacciones)');
    return true;
  }
  return false;
};

const seed = async () => {
  const token = new mongoose.Types.ObjectId().toHexString();
  const department = await Department.create({
    name: `Lotes ilimitados ${token}`,
    pricing: { method: 'markup', rate: 0.1, taxes: [] },
  });
  const product = await Product.create({
    name: `Producto lote ${token}`,
    unit: 'pieza',
    departmentId: department._id,
  });
  const quoteRequest = await QuoteRequest.create({
    title: `Compra lote ilimitado ${token}`,
    items: [{ productId: product._id, quantity: 16 }],
  });
  const [unlimitedSupplier, limitedSupplier] = await Supplier.create([
    { name: `Proveedor sin límite ${token}`, contact: 'ilimitado@example.com', channel: 'correo' },
    { name: `Proveedor con límite ${token}`, contact: 'limitado@example.com', channel: 'correo' },
  ]);
  return { product, quoteRequest, unlimitedSupplier, limitedSupplier };
};

const offerBody = (
  supplierId: string,
  productId: string,
  quantity: number,
  maxRepetitions: number | null,
) => ({
  supplierId,
  items: [{
    productId,
    quantity,
    discount: { lotQuantity: 4, normalPrice: 100, promotionalPrice: 80, maxRepetitions },
  }],
  extraCharges: 0,
  deliveryDays: 1,
  paymentTerms: 'Contado',
  sourceChannel: 'correo',
});

const createOffer = (requestId: string, body: Record<string, unknown>) =>
  request(app).post(`/api/quote-requests/${requestId}/offers`).send(body);

const saveDraft = (requestId: string, selections: Record<string, unknown>[]) =>
  request(app).put(`/api/quote-requests/${requestId}/draft`).send({ selections });

const closeDraft = (requestId: string) =>
  request(app).post(`/api/quote-requests/${requestId}/draft/close`);

type DiscountSnapshot = {
  maxRepetitions?: number | null;
  appliedRepetitions?: number;
  promotionalUnits?: number;
  normalUnits?: number;
};
type RawQuote = {
  total: number;
  items: { discount?: DiscountSnapshot }[];
};
type RawDraft = {
  selections: { subtotal: number; discount?: DiscountSnapshot }[];
};
type RawOrder = {
  supplierId: unknown;
  status: string;
  subtotal: number;
  total: number;
  items: { subtotal: number; discount?: DiscountSnapshot }[];
};

test('el esquema Mongo exige maxRepetitions salvo null explícito', async () => {
  const ids = {
    requestId: new mongoose.Types.ObjectId(),
    supplierId: new mongoose.Types.ObjectId(),
    productId: new mongoose.Types.ObjectId(),
  };
  const quote = (maxRepetitions?: number | null) => new Quote({
    ...ids,
    items: [{
      productId: ids.productId,
      quantity: 4,
      unitCost: 100,
      discount: {
        lotQuantity: 4,
        normalPrice: 100,
        promotionalPrice: 80,
        ...(maxRepetitions === undefined ? {} : { maxRepetitions }),
      },
    }],
    extraCharges: 0,
    deliveryDays: 1,
    paymentTerms: 'Contado',
    sourceChannel: 'correo',
    total: 320,
  });

  // El campo ausente no se interpreta como ilimitado.
  await assert.rejects(quote().validate(), /maxRepetitions/);
  await assert.rejects(quote(Number.POSITIVE_INFINITY).validate(), /maxRepetitions/);
  // null es un valor deliberado y el esquema lo acepta.
  await assert.doesNotReject(quote(null).validate());
});

test('persiste maxRepetitions null, lo expone en historial y calcula 4, 5 y 8', async t => {
  if (skipWithoutReplica(t)) return;
  const { product, quoteRequest, unlimitedSupplier, limitedSupplier } = await seed();

  const unlimited = await createOffer(quoteRequest.id, offerBody(unlimitedSupplier.id, product.id, 16, null));
  assert.equal(unlimited.status, 201, unlimited.text);
  assert.equal(unlimited.body.items[0].discount.maxRepetitions, null);
  // 16 unidades: 4 lotes completos de 4 a 80.
  assert.equal(unlimited.body.total, 1280);

  const limited = await createOffer(quoteRequest.id, offerBody(limitedSupplier.id, product.id, 16, 1));
  assert.equal(limited.status, 201, limited.text);
  assert.equal(limited.body.items[0].discount.maxRepetitions, 1);
  // 1 lote de 4 a 80 + 12 unidades a 100.
  assert.equal(limited.body.total, 1520);

  // MongoDB real conserva null; no lo convierte en 0, ausente ni en un máximo.
  const rawUnlimited = await Quote.findById(unlimited.body._id).lean() as unknown as RawQuote | null;
  assert.equal(rawUnlimited?.total, 1280);
  assert.equal(rawUnlimited?.items[0].discount?.maxRepetitions, null);
  assert.equal(Object.hasOwn(rawUnlimited!.items[0].discount!, 'maxRepetitions'), true);

  const rawLimited = await Quote.findById(limited.body._id).lean() as unknown as RawQuote | null;
  assert.equal(rawLimited?.items[0].discount?.maxRepetitions, 1);

  const expected = [
    { quantity: 4, unlimited: [320, 80], limited: [320, 80] },
    { quantity: 5, unlimited: [420, 84], limited: [420, 84] },
    { quantity: 8, unlimited: [640, 80], limited: [720, 90] },
  ] as const;
  for (const row of expected) {
    const listing = await request(app)
      .get(`/api/quote-requests/${quoteRequest.id}/offers?productId=${product.id}&quantity=${row.quantity}`);
    assert.equal(listing.status, 200, listing.text);
    const offers = listing.body.products[0].offers as { quoteId: string; subtotalForQuantity: number; effectiveUnitPrice: number }[];
    const byQuote = new Map(offers.map(offer => [offer.quoteId, offer]));
    const unlimitedOffer = byQuote.get(unlimited.body._id);
    const limitedOffer = byQuote.get(limited.body._id);
    assert.equal(unlimitedOffer?.subtotalForQuantity, row.unlimited[0], `sin límite q=${row.quantity}`);
    assert.equal(unlimitedOffer?.effectiveUnitPrice, row.unlimited[1], `sin límite q=${row.quantity}`);
    assert.equal(limitedOffer?.subtotalForQuantity, row.limited[0], `con límite q=${row.quantity}`);
    assert.equal(limitedOffer?.effectiveUnitPrice, row.limited[1], `con límite q=${row.quantity}`);
  }

  const history = await request(app).get(`/api/products/${product.id}/quote-history`);
  assert.equal(history.status, 200, history.text);
  const unlimitedEntry = history.body.history.find((entry: { quoteId: string }) => entry.quoteId === unlimited.body._id);
  const limitedEntry = history.body.history.find((entry: { quoteId: string }) => entry.quoteId === limited.body._id);
  assert.equal(unlimitedEntry.discount.maxRepetitions, null);
  assert.equal(limitedEntry.discount.maxRepetitions, 1);
  assert.match(history.body.note, /null.*sin límite/);
});

test('rechaza maxRepetitions ausente, string o infinito y acepta enteros grandes', async t => {
  if (skipWithoutReplica(t)) return;
  const { product, quoteRequest, unlimitedSupplier } = await seed();
  const path = `/api/quote-requests/${quoteRequest.id}/offers`;

  const missing = await request(app).post(path).send({
    ...offerBody(unlimitedSupplier.id, product.id, 4, 1),
    items: [{
      productId: product.id,
      quantity: 4,
      discount: { lotQuantity: 4, normalPrice: 100, promotionalPrice: 80 },
    }],
  });
  assert.equal(missing.status, 400);
  assert.match(missing.body.error, /null para ilimitado/);

  const stringified = await createOffer(quoteRequest.id, {
    ...offerBody(unlimitedSupplier.id, product.id, 4, 1),
    items: [{
      productId: product.id,
      quantity: 4,
      discount: { lotQuantity: 4, normalPrice: 100, promotionalPrice: 80, maxRepetitions: 'null' },
    }],
  });
  assert.equal(stringified.status, 400);
  assert.match(stringified.body.error, /null para ilimitado/);

  // `1e400` es JSON válido y JSON.parse lo convierte en Infinity. Debe rechazarse
  // y nunca guardarse como un límite inventado.
  const rawInfinity = `{"supplierId":"${unlimitedSupplier.id}","items":[{"productId":"${product.id}","quantity":4,` +
    `"discount":{"lotQuantity":4,"normalPrice":100,"promotionalPrice":80,"maxRepetitions":1e400}}],` +
    `"extraCharges":0,"deliveryDays":1,"paymentTerms":"Contado","sourceChannel":"correo"}`;
  // Se envía como cadena cruda: JSON.stringify(Infinity) produciría `null`.
  const infinite = await request(app)
    .post(path)
    .set('Content-Type', 'application/json')
    .send(rawInfinity);
  assert.equal(infinite.status, 400, infinite.text);
  assert.match(infinite.body.error, /null para ilimitado/);

  const huge = await createOffer(quoteRequest.id, offerBody(unlimitedSupplier.id, product.id, 16, 100000));
  assert.equal(huge.status, 201, huge.text);
  assert.equal(huge.body.items[0].discount.maxRepetitions, 100000);
  assert.equal(huge.body.total, 1280);
  const rawHuge = await Quote.findById(huge.body._id).lean() as unknown as RawQuote | null;
  assert.equal(rawHuge?.items[0].discount?.maxRepetitions, 100000);
});

test('guarda snapshots ilimitados en borrador y pedido reales del flujo de compra', async t => {
  if (skipWithoutReplica(t)) return;
  const { product, quoteRequest, unlimitedSupplier, limitedSupplier } = await seed();

  const unlimited = await createOffer(quoteRequest.id, offerBody(unlimitedSupplier.id, product.id, 16, null));
  const limited = await createOffer(quoteRequest.id, offerBody(limitedSupplier.id, product.id, 16, 1));
  assert.equal(unlimited.status, 201, unlimited.text);
  assert.equal(limited.status, 201, limited.text);

  const cases = [
    { quoteId: unlimited.body._id as string, max: null, quantity: 4, subtotal: 320, applied: 1, promotional: 4, normal: 0 },
    { quoteId: unlimited.body._id as string, max: null, quantity: 5, subtotal: 420, applied: 1, promotional: 4, normal: 1 },
    { quoteId: unlimited.body._id as string, max: null, quantity: 8, subtotal: 640, applied: 2, promotional: 8, normal: 0 },
    { quoteId: limited.body._id as string, max: 1, quantity: 4, subtotal: 320, applied: 1, promotional: 4, normal: 0 },
    { quoteId: limited.body._id as string, max: 1, quantity: 5, subtotal: 420, applied: 1, promotional: 4, normal: 1 },
    { quoteId: limited.body._id as string, max: 1, quantity: 8, subtotal: 720, applied: 1, promotional: 4, normal: 4 },
  ];
  for (const row of cases) {
    const saved = await saveDraft(quoteRequest.id, [{ productId: product.id, quoteId: row.quoteId, quantity: row.quantity }]);
    assert.equal(saved.status, 200, saved.text);
    const selection = saved.body.draft.selections[0];
    assert.equal(selection.subtotal, row.subtotal, `subtotal q=${row.quantity} max=${row.max}`);
    assert.equal(selection.discount.maxRepetitions, row.max);
    assert.equal(selection.discount.appliedRepetitions, row.applied);
    assert.equal(selection.discount.promotionalUnits, row.promotional);
    assert.equal(selection.discount.normalUnits, row.normal);

    const rawDraft = await PurchaseDraft.findOne({ requestId: quoteRequest._id }).lean() as unknown as RawDraft | null;
    assert.equal(rawDraft?.selections[0].subtotal, row.subtotal);
    assert.equal(rawDraft?.selections[0].discount?.maxRepetitions, row.max);
    assert.equal(rawDraft?.selections[0].discount?.appliedRepetitions, row.applied);
  }

  // Compra final: 8 unidades de cada proveedor para el mismo producto.
  const draft = await saveDraft(quoteRequest.id, [
    { productId: product.id, quoteId: unlimited.body._id, quantity: 8 },
    { productId: product.id, quoteId: limited.body._id, quantity: 8 },
  ]);
  assert.equal(draft.status, 200, draft.text);
  assert.equal(draft.body.canClose, true, JSON.stringify(draft.body.blockingReasons));
  assert.deepEqual(draft.body.blockingReasons, []);

  const closed = await closeDraft(quoteRequest.id);
  assert.equal(closed.status, 200, closed.text);
  assert.equal(closed.body.closed, true);
  assert.equal(closed.body.orders.length, 2);

  const orders = await PurchaseOrder.find({ requestId: quoteRequest._id }).lean() as unknown as RawOrder[];
  assert.equal(orders.length, 2);
  for (const order of orders) assert.equal(order.status, 'prepared');
  const unlimitedOrder = orders.find(order => String(order.supplierId) === unlimitedSupplier.id)!;
  const limitedOrder = orders.find(order => String(order.supplierId) === limitedSupplier.id)!;

  assert.equal(unlimitedOrder.subtotal, 640);
  assert.equal(unlimitedOrder.total, 640);
  assert.equal(unlimitedOrder.items[0].subtotal, 640);
  assert.equal(unlimitedOrder.items[0].discount?.maxRepetitions, null);
  assert.equal(unlimitedOrder.items[0].discount?.appliedRepetitions, 2);
  assert.equal(unlimitedOrder.items[0].discount?.promotionalUnits, 8);
  assert.equal(unlimitedOrder.items[0].discount?.normalUnits, 0);

  assert.equal(limitedOrder.subtotal, 720);
  assert.equal(limitedOrder.total, 720);
  assert.equal(limitedOrder.items[0].subtotal, 720);
  assert.equal(limitedOrder.items[0].discount?.maxRepetitions, 1);
  assert.equal(limitedOrder.items[0].discount?.appliedRepetitions, 1);
  assert.equal(limitedOrder.items[0].discount?.promotionalUnits, 4);
  assert.equal(limitedOrder.items[0].discount?.normalUnits, 4);

  const listedOrders = await request(app).get(`/api/quote-requests/${quoteRequest.id}/orders`);
  assert.equal(listedOrders.status, 200, listedOrders.text);
  assert.equal(listedOrders.body.orders.length, 2);
  const listedUnlimited = listedOrders.body.orders.find((order: { supplier: { id: string } }) => order.supplier.id === unlimitedSupplier.id);
  assert.equal(listedUnlimited.items[0].discount.maxRepetitions, null);
});
