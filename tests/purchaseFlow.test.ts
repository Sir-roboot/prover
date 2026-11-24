import test, { after, before, TestContext } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import request from 'supertest';
import app from '../src/app';
import { Department, Product, PurchaseDraft, PurchaseOrder, Quote, QuoteRequest, Supplier } from '../src/models';
import { supportsTransactions, testMongoUri } from './testMongo';

const dbName = `prover_purchase_flow_test_${process.pid}_${Date.now()}`;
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

const offerBody = (supplierId: string, items: Record<string, unknown>[], extraCharges = 0) => ({
  supplierId,
  items,
  extraCharges,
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

const seedScenario = async (firstQuantity = 12, secondQuantity = 5) => {
  const token = new mongoose.Types.ObjectId().toHexString();
  const department = await Department.create({
    name: `Compras lote ${token}`,
    pricing: { method: 'markup', rate: 0.1, taxes: [] },
  });
  const first = await Product.create({ name: `Producto A ${token}`, unit: 'pieza', departmentId: department._id });
  const second = await Product.create({ name: `Producto B ${token}`, unit: 'pieza', departmentId: department._id });
  const quoteRequest = await QuoteRequest.create({
    title: `Compra por proveedor ${token}`,
    items: [{ productId: first._id, quantity: firstQuantity }, { productId: second._id, quantity: secondQuantity }],
  });
  const [firstSupplier, secondSupplier, thirdSupplier] = await Supplier.create([
    { name: `Proveedor Uno ${token}`, contact: 'uno@example.com', channel: 'correo' },
    { name: `Proveedor Dos ${token}`, contact: 'dos@example.com', channel: 'correo' },
    { name: `Proveedor Tres ${token}`, contact: 'tres@example.com', channel: 'correo' },
  ]);
  return { quoteRequest, first, second, firstSupplier, secondSupplier, thirdSupplier };
};

const seedDiscountedOffers = async () => {
  const scenario = await seedScenario(12, 5);
  const { quoteRequest, first, second, firstSupplier, secondSupplier, thirdSupplier } = scenario;

  const firstOffer = await createOffer(quoteRequest.id, offerBody(firstSupplier.id, [{
    productId: first.id,
    quantity: 12,
    discount: { lotQuantity: 5, normalPrice: 100, promotionalPrice: 80, maxRepetitions: 2 },
  }], 10));
  const secondOffer = await createOffer(quoteRequest.id, offerBody(secondSupplier.id, [{
    productId: first.id,
    quantity: 7,
    discount: { lotQuantity: 3, normalPrice: 95, promotionalPrice: 70, maxRepetitions: 1 },
  }], 7));
  const thirdOffer = await createOffer(quoteRequest.id, offerBody(firstSupplier.id, [{
    productId: second.id,
    quantity: 5,
    unitCost: 20,
  }], 5));
  const fourthOffer = await createOffer(quoteRequest.id, offerBody(thirdSupplier.id, [{
    productId: second.id,
    quantity: 3,
    discount: { lotQuantity: 2, normalPrice: 18, promotionalPrice: 15, maxRepetitions: 1 },
  }]));

  assert.equal(firstOffer.status, 201, firstOffer.text);
  assert.equal(secondOffer.status, 201, secondOffer.text);
  assert.equal(thirdOffer.status, 201, thirdOffer.text);
  assert.equal(fourthOffer.status, 201, fourthOffer.text);
  return {
    ...scenario,
    quotes: {
      first: firstOffer.body,
      second: secondOffer.body,
      third: thirdOffer.body,
      fourth: fourthOffer.body,
    },
  };
};

const fullSelections = (quotes: Record<string, { _id: string }>, firstId: string, secondId: string) => [
  { productId: firstId, quoteId: quotes.first._id, quantity: 7 },
  { productId: firstId, quoteId: quotes.second._id, quantity: 5 },
  { productId: secondId, quoteId: quotes.third._id, quantity: 3 },
  { productId: secondId, quoteId: quotes.fourth._id, quantity: 2 },
];

test('registra ofertas parciales con precio normal, promocional y límite de repeticiones', async t => {
  if (skipWithoutReplica(t)) return;
  const { quoteRequest, first, second, quotes } = await seedDiscountedOffers();

  assert.equal(quotes.first.total, 1010);
  assert.equal(quotes.second.total, 597);
  assert.equal(quotes.third.total, 105);
  assert.equal(quotes.fourth.total, 48);
  assert.deepEqual(quotes.first.items[0].discount, {
    lotQuantity: 5, normalPrice: 100, promotionalPrice: 80, maxRepetitions: 2,
  });
  assert.equal(quotes.first.items[0].suggestedPrice.finalPrice, 110);

  const listing = await request(app).get(`/api/quote-requests/${quoteRequest.id}/offers?productId=${first.id}&quantity=7`);
  assert.equal(listing.status, 200, listing.text);
  const firstProduct = listing.body.products.find((product: { product: { id: string } }) => product.product.id === first.id);
  assert.equal(firstProduct.offers.length, 2);
  assert.equal(firstProduct.quantityBasis, 7);
  assert.equal(firstProduct.offers[0].quoteId, quotes.second._id);
  assert.equal(firstProduct.offers[0].effectiveUnitPrice, 84.2857);
  assert.equal(firstProduct.offers[1].quoteId, quotes.first._id);
  assert.equal(firstProduct.offers[1].effectiveUnitPrice, 85.7143);
  assert.deepEqual(firstProduct.recentPrices.map((entry: { quoteId: string }) => entry.quoteId), [quotes.second._id, quotes.first._id]);
  assert.ok(firstProduct.offers.every((offer: { coversQuantity: boolean }) => offer.coversQuantity));

  const history = await request(app).get(`/api/products/${first.id}/quote-history`);
  assert.equal(history.status, 200, history.text);
  const historyEntry = history.body.history.find((entry: { quoteId: string }) => entry.quoteId === quotes.first._id);
  assert.equal(historyEntry.quantity, 12);
  assert.equal(historyEntry.unitCost, 100);
  assert.deepEqual(historyEntry.discount, {
    lotQuantity: 5, normalPrice: 100, promotionalPrice: 80, maxRepetitions: 2,
  });

  const secondProduct = listing.body.products.find((product: { product: { id: string } }) => product.product.id === second.id);
  assert.equal(secondProduct, undefined);
  const all = await request(app).get(`/api/quote-requests/${quoteRequest.id}/offers`);
  assert.equal(all.status, 200);
  assert.equal(all.body.products.length, 2);
  assert.equal(all.body.products.find((product: { product: { id: string } }) => product.product.id === second.id).offers.length, 2);

  const badProductId = await request(app).get(`/api/quote-requests/${quoteRequest.id}/offers?productId=no-es-id`);
  assert.equal(badProductId.status, 400);
  const foreignProduct = await request(app).get(`/api/quote-requests/${quoteRequest.id}/offers?productId=${new mongoose.Types.ObjectId()}`);
  assert.equal(foreignProduct.status, 404);
});

test('selecciona manualmente por producto y cantidad sin cerrar la solicitud', async t => {
  if (skipWithoutReplica(t)) return;
  const { quoteRequest, first, second, quotes, firstSupplier, secondSupplier, thirdSupplier } = await seedDiscountedOffers();

  const response = await saveDraft(quoteRequest.id, fullSelections(quotes, first.id, second.id));
  assert.equal(response.status, 200, response.text);
  assert.equal(response.body.request.status, 'open');
  assert.equal(response.body.draft.status, 'draft');
  assert.equal(response.body.draft.selections.length, 4);
  assert.equal(response.body.canClose, true, JSON.stringify(response.body.blockingReasons));
  assert.deepEqual(response.body.blockingReasons, []);
  assert.ok(response.body.allocations.every((allocation: { complete: boolean }) => allocation.complete));

  const groups = response.body.groupedOrders;
  assert.equal(groups.length, 3);
  const bySupplier = new Map(groups.map((group: { supplier: { id: string } }) => [group.supplier.id, group]));
  const firstGroup = bySupplier.get(firstSupplier.id) as { subtotal: number; extraCharges: number; total: number; lines: unknown[]; charges: unknown[] };
  const secondGroup = bySupplier.get(secondSupplier.id) as { subtotal: number; extraCharges: number; total: number; lines: unknown[] };
  const thirdGroup = bySupplier.get(thirdSupplier.id) as { subtotal: number; extraCharges: number; total: number; lines: unknown[] };

  assert.equal(firstGroup.subtotal, 660);
  assert.equal(firstGroup.extraCharges, 15);
  assert.equal(firstGroup.total, 675);
  assert.equal(firstGroup.lines.length, 2);
  assert.equal(firstGroup.charges.length, 2);
  assert.equal(secondGroup.subtotal, 400);
  assert.equal(secondGroup.extraCharges, 7);
  assert.equal(secondGroup.total, 407);
  assert.equal(secondGroup.lines.length, 1);
  assert.equal(thirdGroup.subtotal, 30);
  assert.equal(thirdGroup.extraCharges, 0);
  assert.equal(thirdGroup.total, 30);
  assert.equal(thirdGroup.lines.length, 1);

  for (const group of groups) {
    assert.equal(Object.prototype.hasOwnProperty.call(group, 'shipping'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(group, 'taxes'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(group, 'tax'), false);
  }

  const storedRequest = await QuoteRequest.findById(quoteRequest.id).lean();
  assert.equal(storedRequest?.status, 'open');
  assert.equal(storedRequest?.selectedQuoteId, undefined);
  assert.deepEqual(storedRequest?.decisionHistory, []);
  assert.equal(await PurchaseOrder.countDocuments({ requestId: quoteRequest._id }), 0);

  const draft = await request(app).get(`/api/quote-requests/${quoteRequest.id}/draft`);
  assert.equal(draft.status, 200, draft.text);
  assert.equal(draft.body.draft.status, 'draft');
  assert.equal(draft.body.groupedOrders.length, 3);

  const orders = await request(app).get(`/api/quote-requests/${quoteRequest.id}/orders`);
  assert.equal(orders.status, 200);
  assert.deepEqual(orders.body.orders, []);
});

test('cierra explícitamente después de preparar y conserva los pedidos por proveedor', async t => {
  if (skipWithoutReplica(t)) return;
  const { quoteRequest, first, second, quotes, firstSupplier } = await seedDiscountedOffers();
  assert.equal((await saveDraft(quoteRequest.id, fullSelections(quotes, first.id, second.id))).status, 200);

  const response = await closeDraft(quoteRequest.id);
  assert.equal(response.status, 200, response.text);
  assert.equal(response.body.closed, true);
  assert.equal(response.body.request.status, 'closed');
  assert.equal(response.body.draft.status, 'closed');
  assert.equal(response.body.orders.length, 3);

  const firstOrder = response.body.orders.find((order: { supplier: { id: string } }) => order.supplier.id === firstSupplier.id);
  assert.equal(firstOrder.status, 'prepared');
  assert.equal(firstOrder.subtotal, 660);
  assert.equal(firstOrder.extraCharges, 15);
  assert.equal(firstOrder.total, 675);
  assert.equal(firstOrder.items.length, 2);
  assert.equal(firstOrder.charges.length, 2);
  assert.equal(Object.prototype.hasOwnProperty.call(firstOrder, 'shipping'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(firstOrder, 'taxes'), false);

  assert.equal(await PurchaseOrder.countDocuments({ requestId: quoteRequest._id, status: 'prepared' }), 3);
  const storedRequest = await QuoteRequest.findById(quoteRequest.id).lean();
  assert.equal(storedRequest?.status, 'closed');
  assert.equal(storedRequest?.selectedQuoteId, undefined);

  assert.equal((await closeDraft(quoteRequest.id)).status, 409);
  assert.equal((await saveDraft(quoteRequest.id, [])).status, 409);
  const lateOffer = await createOffer(quoteRequest.id, offerBody(firstSupplier.id, [{ productId: first.id, quantity: 1, unitCost: 90 }]));
  assert.equal(lateOffer.status, 409);
  assert.equal(lateOffer.body.error, 'La solicitud está cerrada');

  const oldSelection = await request(app).post(`/api/quote-requests/${quoteRequest.id}/selection`).send({ quoteId: quotes.first._id });
  assert.equal(oldSelection.status, 409);
  assert.equal((await request(app).post(`/api/quote-requests/${quoteRequest.id}/reopen`)).status, 409);

  const orders = await request(app).get(`/api/quote-requests/${quoteRequest.id}/orders`);
  assert.equal(orders.status, 200);
  assert.deepEqual(orders.body.orders.map((order: { status: string }) => order.status), ['prepared', 'prepared', 'prepared']);
});

test('cierra con compra parcial por producto y conserva lo cotizado', async t => {
  if (skipWithoutReplica(t)) return;
  const { quoteRequest, first, second, firstSupplier } = await seedScenario(10, 5);
  const firstOffer = await createOffer(quoteRequest.id, offerBody(firstSupplier.id, [{ productId: first.id, quantity: 10, unitCost: 100 }]));
  const secondOffer = await createOffer(quoteRequest.id, offerBody(firstSupplier.id, [{ productId: second.id, quantity: 5, unitCost: 20 }]));
  assert.equal(firstOffer.status, 201, firstOffer.text);
  assert.equal(secondOffer.status, 201, secondOffer.text);

  // Solo se selecciona el primer producto; el segundo queda cotizado sin pedido.
  const draft = await saveDraft(quoteRequest.id, [
    { productId: first.id, quoteId: firstOffer.body._id, quantity: 10 },
  ]);
  assert.equal(draft.status, 200, draft.text);
  assert.equal(draft.body.partial, true);
  assert.equal(draft.body.canClose, true, JSON.stringify(draft.body.blockingReasons));
  assert.deepEqual(draft.body.blockingReasons, []);
  assert.match(draft.body.warnings.join(' '), /Sin selección/);
  const secondAllocation = draft.body.allocations.find((allocation: { product: { id: string } }) => allocation.product.id === second.id);
  assert.equal(secondAllocation.selectedQuantity, 0);
  assert.equal(secondAllocation.complete, false);

  const closed = await closeDraft(quoteRequest.id);
  assert.equal(closed.status, 200, closed.text);
  assert.equal(closed.body.orders.length, 1);
  assert.equal(closed.body.orders[0].items.length, 1);
  assert.equal(closed.body.orders[0].items[0].productId, first.id);
  assert.equal(closed.body.orders[0].items[0].quantity, 10);
  assert.equal(await PurchaseOrder.countDocuments({ requestId: quoteRequest._id }), 1);

  // Lo cotizado se conserva: partidas solicitadas, cotizaciones y selección.
  const storedRequest = await QuoteRequest.findById(quoteRequest.id).lean();
  assert.equal(storedRequest?.status, 'closed');
  assert.equal(storedRequest?.items.length, 2);
  assert.equal(storedRequest?.items[0].quantity, 10);
  assert.equal(storedRequest?.items[1].quantity, 5);
  assert.equal(await Quote.countDocuments({ requestId: quoteRequest._id }), 2);
  const storedDraft = await PurchaseDraft.findOne({ requestId: quoteRequest._id }).lean();
  assert.equal(storedDraft?.selections.length, 1);
  const closeEvent = storedDraft?.history?.find(event => event.action === 'closed');
  assert.match(String(closeEvent?.detail), /compra parcial/i);
  assert.match(String(closeEvent?.detail), /10\/10/);
  assert.match(String(closeEvent?.detail), /0\/5/);
});

test('cierra con cantidades parciales y genera pedidos solo de lo seleccionado', async t => {
  if (skipWithoutReplica(t)) return;
  const { quoteRequest, first, second, firstSupplier } = await seedScenario(10, 5);
  const firstOffer = await createOffer(quoteRequest.id, offerBody(firstSupplier.id, [{ productId: first.id, quantity: 10, unitCost: 100 }]));
  const secondOffer = await createOffer(quoteRequest.id, offerBody(firstSupplier.id, [{ productId: second.id, quantity: 5, unitCost: 20 }]));
  assert.equal(firstOffer.status, 201, firstOffer.text);
  assert.equal(secondOffer.status, 201, secondOffer.text);

  const draft = await saveDraft(quoteRequest.id, [
    { productId: first.id, quoteId: firstOffer.body._id, quantity: 7 },
    { productId: second.id, quoteId: secondOffer.body._id, quantity: 2 },
  ]);
  assert.equal(draft.status, 200, draft.text);
  assert.equal(draft.body.partial, true);
  assert.equal(draft.body.canClose, true, JSON.stringify(draft.body.blockingReasons));
  assert.ok(draft.body.allocations.every((allocation: { partial: boolean }) => allocation.partial));
  assert.match(draft.body.warnings.join(' '), /Compra parcial/);

  const closed = await closeDraft(quoteRequest.id);
  assert.equal(closed.status, 200, closed.text);
  assert.equal(closed.body.orders.length, 1);
  const order = closed.body.orders[0];
  assert.equal(order.items.length, 2);
  assert.deepEqual(order.items.map((item: { productId: string; quantity: number }) => [item.productId, item.quantity]).sort(),
    [[first.id, 7], [second.id, 2]].sort());
  assert.equal(order.subtotal, 740);
  assert.equal(order.total, 740);
  assert.equal(await PurchaseOrder.countDocuments({ requestId: quoteRequest._id }), 1);

  const storedRequest = await QuoteRequest.findById(quoteRequest.id).lean();
  assert.equal(storedRequest?.status, 'closed');
  assert.equal(storedRequest?.items[0].quantity, 10);
  assert.equal(storedRequest?.items[1].quantity, 5);
  assert.equal(await Quote.countDocuments({ requestId: quoteRequest._id }), 2);
});

test('no cierra sin selección, responde conflicto claro y no crea pedidos', async t => {
  if (skipWithoutReplica(t)) return;
  const { quoteRequest } = await seedScenario(10, 5);

  const draft = await saveDraft(quoteRequest.id, []);
  assert.equal(draft.status, 200, draft.text);
  assert.equal(draft.body.draft.status, 'draft');
  assert.equal(draft.body.draft.selections.length, 0);
  assert.equal(draft.body.partial, false);
  assert.equal(draft.body.canClose, false);
  assert.match(draft.body.blockingReasons.join(' '), /No hay partidas seleccionadas/);

  const conflict = await closeDraft(quoteRequest.id);
  assert.equal(conflict.status, 409, conflict.text);
  assert.match(conflict.body.error, /No hay partidas seleccionadas/);
  assert.equal(await PurchaseOrder.countDocuments({ requestId: quoteRequest._id }), 0);
  const storedRequest = await QuoteRequest.findById(quoteRequest.id).lean();
  assert.equal(storedRequest?.status, 'open');
  const storedDraft = await PurchaseDraft.findOne({ requestId: quoteRequest._id }).lean();
  assert.equal(storedDraft?.status, 'draft');
  assert.equal(storedDraft?.selections.length, 0);
});

test('rechaza excesos de cantidad solicitada u ofrecida al guardar y cerrar', async t => {
  if (skipWithoutReplica(t)) return;
  const { quoteRequest, first, second, firstSupplier } = await seedScenario(10, 5);
  // La oferta corta se carga primero para que la oferta completa de 10 sea la
  // vigente del mismo proveedor y producto; así las pruebas de exceso no se
  // confunden con el aviso legítimo de una oferta histórica.
  const shortOffer = await createOffer(quoteRequest.id, offerBody(firstSupplier.id, [{ productId: first.id, quantity: 5, unitCost: 95 }]));
  const fullOffer = await createOffer(quoteRequest.id, offerBody(firstSupplier.id, [{ productId: first.id, quantity: 10, unitCost: 100 }]));
  const secondOffer = await createOffer(quoteRequest.id, offerBody(firstSupplier.id, [{ productId: second.id, quantity: 5, unitCost: 20 }]));
  assert.equal(fullOffer.status, 201, fullOffer.text);
  assert.equal(shortOffer.status, 201, shortOffer.text);
  assert.equal(secondOffer.status, 201, secondOffer.text);

  const overOffered = await saveDraft(quoteRequest.id, [{ productId: first.id, quoteId: shortOffer.body._id, quantity: 6 }]);
  assert.equal(overOffered.status, 409, overOffered.text);
  assert.match(overOffered.body.error, /excede la cantidad ofrecida/);

  // La suma de varias ofertas no puede exceder lo solicitado.
  const overRequested = await saveDraft(quoteRequest.id, [
    { productId: first.id, quoteId: fullOffer.body._id, quantity: 10 },
    { productId: first.id, quoteId: shortOffer.body._id, quantity: 1 },
  ]);
  assert.equal(overRequested.status, 409, overRequested.text);
  assert.match(overRequested.body.error, /excede la solicitada/);

  const valid = await saveDraft(quoteRequest.id, [{ productId: first.id, quoteId: fullOffer.body._id, quantity: 10 }]);
  assert.equal(valid.status, 200, valid.text);

  // Aunque el borrador se altere fuera del endpoint, el cierre no permite exceder.
  await PurchaseDraft.updateOne({ requestId: quoteRequest._id }, { $set: { 'selections.0.quantity': 11 } });
  const overRequestedClose = await closeDraft(quoteRequest.id);
  assert.equal(overRequestedClose.status, 409, overRequestedClose.text);
  assert.match(overRequestedClose.body.error, /excede la cantidad solicitada/);
  assert.equal(await PurchaseOrder.countDocuments({ requestId: quoteRequest._id }), 0);
  assert.equal((await QuoteRequest.findById(quoteRequest.id).lean())?.status, 'open');

  await PurchaseDraft.updateOne({ requestId: quoteRequest._id }, {
    $set: { 'selections.0.quoteId': shortOffer.body._id, 'selections.0.quantity': 6 },
  });
  const overOfferedClose = await closeDraft(quoteRequest.id);
  assert.equal(overOfferedClose.status, 409, overOfferedClose.text);
  assert.match(overOfferedClose.body.error, /excede la cantidad ofrecida/);
  assert.equal(await PurchaseOrder.countDocuments({ requestId: quoteRequest._id }), 0);
  assert.equal((await QuoteRequest.findById(quoteRequest.id).lean())?.status, 'open');
});

test('reabre con historial, conserva pedidos anteriores y permite corregir la compra', async t => {
  if (skipWithoutReplica(t)) return;
  const { quoteRequest, first, second, quotes } = await seedDiscountedOffers();
  assert.equal((await saveDraft(quoteRequest.id, fullSelections(quotes, first.id, second.id))).status, 200);
  assert.equal((await closeDraft(quoteRequest.id)).status, 200);

  const reopened = await request(app).post(`/api/quote-requests/${quoteRequest.id}/draft/reopen`);
  assert.equal(reopened.status, 200, reopened.text);
  assert.equal(reopened.body.reopened, true);
  assert.equal(reopened.body.request.status, 'open');
  assert.equal(reopened.body.draft.status, 'draft');
  assert.equal(reopened.body.draft.selections.length, 4);
  assert.deepEqual(reopened.body.draft.history.map((event: { action: string }) => event.action), [
    'draft-created', 'selection-updated', 'orders-prepared', 'closed', 'reopened',
  ]);
  assert.deepEqual(reopened.body.orders.map((order: { status: string }) => order.status), ['superseded', 'superseded', 'superseded']);
  assert.ok(reopened.body.orders.every((order: { supersededAt?: string }) => Boolean(order.supersededAt)));
  assert.equal((await request(app).post(`/api/quote-requests/${quoteRequest.id}/draft/reopen`)).status, 409);

  const corrected = await saveDraft(quoteRequest.id, [
    { productId: first.id, quoteId: quotes.first._id, quantity: 7 },
    { productId: first.id, quoteId: quotes.second._id, quantity: 5 },
    { productId: second.id, quoteId: quotes.third._id, quantity: 2 },
    { productId: second.id, quoteId: quotes.fourth._id, quantity: 3 },
  ]);
  assert.equal(corrected.status, 200, corrected.text);
  const secondClose = await closeDraft(quoteRequest.id);
  assert.equal(secondClose.status, 200, secondClose.text);

  const groups = secondClose.body.groupedOrders;
  const firstGroup = groups.find((group: { supplier: { name: string } }) => group.supplier.name?.includes('Proveedor Uno'));
  assert.equal(firstGroup.subtotal, 640);
  assert.equal(firstGroup.extraCharges, 15);
  assert.equal(firstGroup.total, 655);

  const orders = await request(app).get(`/api/quote-requests/${quoteRequest.id}/orders`);
  assert.equal(orders.status, 200);
  assert.equal(orders.body.orders.length, 6);
  assert.deepEqual(orders.body.orders.map((order: { status: string }) => order.status),
    ['superseded', 'superseded', 'superseded', 'prepared', 'prepared', 'prepared']);
  assert.deepEqual(secondClose.body.draft.history.map((event: { action: string }) => event.action), [
    'draft-created', 'selection-updated', 'orders-prepared', 'closed', 'reopened',
    'selection-updated', 'orders-prepared', 'closed',
  ]);
});

test('muestra precios recientes y exige confirmar cambios antes de cerrar el borrador', async t => {
  if (skipWithoutReplica(t)) return;
  const token = new mongoose.Types.ObjectId().toHexString();
  const department = await Department.create({ name: `Precios ${token}`, pricing: { method: 'markup', rate: 0.1, taxes: [] } });
  const product = await Product.create({ name: `Insumo ${token}`, unit: 'pieza', departmentId: department._id });
  const quoteRequest = await QuoteRequest.create({ title: `Compra notificada ${token}`, items: [{ productId: product._id, quantity: 10 }] });
  const [firstSupplier, secondSupplier, thirdSupplier] = await Supplier.create([
    { name: `Uno ${token}`, contact: 'uno@example.com', channel: 'correo' },
    { name: `Dos ${token}`, contact: 'dos@example.com', channel: 'correo' },
    { name: `Tres ${token}`, contact: 'tres@example.com', channel: 'correo' },
  ]);

  const original = await createOffer(quoteRequest.id, offerBody(firstSupplier.id, [{ productId: product.id, quantity: 10, unitCost: 100 }]));
  assert.equal(original.status, 201, original.text);
  const draft = await saveDraft(quoteRequest.id, [{ productId: product.id, quoteId: original.body._id, quantity: 10 }]);
  assert.equal(draft.status, 200, draft.text);
  assert.equal((await request(app).post(`/api/quote-requests/${quoteRequest.id}/draft/confirm`)).body.confirmed, 0);

  const samePrice = await createOffer(quoteRequest.id, offerBody(thirdSupplier.id, [{ productId: product.id, quantity: 10, unitCost: 100 }]));
  assert.equal(samePrice.status, 201, samePrice.text);
  const withoutChanges = await request(app).get(`/api/quote-requests/${quoteRequest.id}/draft`);
  assert.equal(withoutChanges.status, 200, withoutChanges.text);
  assert.equal(withoutChanges.body.pendingNotifications.length, 0);

  const cheaper = await createOffer(quoteRequest.id, offerBody(secondSupplier.id, [{ productId: product.id, quantity: 10, unitCost: 90 }]));
  assert.equal(cheaper.status, 201, cheaper.text);
  const noticed = await request(app).get(`/api/quote-requests/${quoteRequest.id}/draft`);
  assert.equal(noticed.status, 200, noticed.text);
  assert.equal(noticed.body.pendingNotifications.length, 1);
  assert.equal(noticed.body.pendingNotifications[0].selectedQuoteId, original.body._id);
  assert.equal(noticed.body.pendingNotifications[0].newQuoteId, cheaper.body._id);
  assert.equal(noticed.body.pendingNotifications[0].previousUnitPrice, 100);
  assert.equal(noticed.body.pendingNotifications[0].newUnitPrice, 90);
  assert.equal(noticed.body.draft.selections[0].quote.id, original.body._id);
  assert.equal(noticed.body.recentPrices[0].prices[0].quoteId, cheaper.body._id);
  assert.ok(noticed.body.recentPrices[0].prices.length >= 3);

  const blocked = await closeDraft(quoteRequest.id);
  assert.equal(blocked.status, 409);
  assert.match(blocked.body.error, /pendientes de confirmar/);

  const confirmed = await request(app).post(`/api/quote-requests/${quoteRequest.id}/draft/confirm`);
  assert.equal(confirmed.status, 200, confirmed.text);
  assert.equal(confirmed.body.confirmed, 1);
  assert.equal(confirmed.body.pendingNotifications.length, 0);
  assert.ok(confirmed.body.draft.notifications[0].acknowledgedAt);

  const closed = await closeDraft(quoteRequest.id);
  assert.equal(closed.status, 200, closed.text);
  assert.equal(closed.body.orders.length, 1);
  assert.equal(closed.body.orders[0].supplier.id, firstSupplier.id);
  assert.equal(closed.body.orders[0].total, 1000);
  assert.equal(closed.body.orders[0].items[0].quoteId, original.body._id);

  assert.equal((await request(app).post(`/api/quote-requests/${quoteRequest.id}/draft/reopen`)).status, 200);
  const switched = await saveDraft(quoteRequest.id, [{ productId: product.id, quoteId: cheaper.body._id, quantity: 10 }]);
  assert.equal(switched.status, 200, switched.text);
  const secondClose = await closeDraft(quoteRequest.id);
  assert.equal(secondClose.status, 200, secondClose.text);
  const currentOrders = secondClose.body.orders.filter((order: { status: string }) => order.status === 'prepared');
  assert.equal(currentOrders.length, 1);
  assert.equal(currentOrders[0].items[0].quoteId, cheaper.body._id);
  assert.equal(currentOrders[0].total, 900);
});

test('separa 400 de formato, 404 de referencias ausentes y 409 de estado en el borrador', async t => {
  if (skipWithoutReplica(t)) return;
  const { quoteRequest, first, second, firstSupplier, secondSupplier } = await seedScenario(10, 5);
  const emptyDraft = await request(app).get(`/api/quote-requests/${quoteRequest.id}/draft`);
  assert.equal(emptyDraft.status, 404);

  assert.equal((await request(app).put(`/api/quote-requests/${quoteRequest.id}/draft`).send({})).status, 400);
  assert.equal((await saveDraft('no-es-id', [])).status, 400);
  assert.equal((await saveDraft(quoteRequest.id, [{
    productId: 'no-es-id', quoteId: new mongoose.Types.ObjectId().toHexString(), quantity: 1,
  }])).status, 400);
  assert.equal((await saveDraft(quoteRequest.id, [{
    productId: first.id, quoteId: 'no-es-id', quantity: 1,
  }])).status, 400);
  assert.equal((await saveDraft(quoteRequest.id, [{
    productId: first.id, quoteId: new mongoose.Types.ObjectId().toHexString(), quantity: 0,
  }])).status, 400);
  const repeated = new mongoose.Types.ObjectId().toHexString();
  assert.equal((await saveDraft(quoteRequest.id, [
    { productId: first.id, quoteId: repeated, quantity: 1 },
    { productId: first.id, quoteId: repeated, quantity: 1 },
  ])).status, 400);

  const offerA = await createOffer(quoteRequest.id, offerBody(firstSupplier.id, [{ productId: first.id, quantity: 10, unitCost: 100 }]));
  const offerB = await createOffer(quoteRequest.id, offerBody(secondSupplier.id, [{ productId: first.id, quantity: 10, unitCost: 95 }]));
  const offerC = await createOffer(quoteRequest.id, offerBody(firstSupplier.id, [{ productId: second.id, quantity: 5, unitCost: 20 }]));
  assert.equal(offerA.status, 201, offerA.text);
  assert.equal(offerB.status, 201, offerB.text);
  assert.equal(offerC.status, 201, offerC.text);

  const absentQuote = await saveDraft(quoteRequest.id, [{
    productId: first.id, quoteId: new mongoose.Types.ObjectId().toHexString(), quantity: 1,
  }]);
  assert.equal(absentQuote.status, 404);
  assert.equal(absentQuote.body.error, 'Cotización no encontrada');

  const wrongProduct = await saveDraft(quoteRequest.id, [{
    productId: second.id, quoteId: offerA.body._id, quantity: 1,
  }]);
  assert.equal(wrongProduct.status, 409);

  const tooManyForOffer = await saveDraft(quoteRequest.id, [{
    productId: first.id, quoteId: offerA.body._id, quantity: 11,
  }]);
  assert.equal(tooManyForOffer.status, 409);

  const overAllocation = await saveDraft(quoteRequest.id, [
    { productId: first.id, quoteId: offerA.body._id, quantity: 10 },
    { productId: first.id, quoteId: offerB.body._id, quantity: 1 },
  ]);
  assert.equal(overAllocation.status, 409);

  const partialDraft = await saveDraft(quoteRequest.id, [{ productId: first.id, quoteId: offerA.body._id, quantity: 8 }]);
  assert.equal(partialDraft.status, 200, partialDraft.text);
  assert.equal(partialDraft.body.canClose, true, JSON.stringify(partialDraft.body.blockingReasons));
  assert.equal(partialDraft.body.partial, true);
  assert.deepEqual(partialDraft.body.blockingReasons, []);
  assert.match(partialDraft.body.warnings.join(' '), /Compra parcial/);

  const oldSelection = await request(app).post(`/api/quote-requests/${quoteRequest.id}/selection`).send({ quoteId: offerA.body._id });
  assert.equal(oldSelection.status, 409);
  assert.match(oldSelection.body.error, /borrador de pedidos/);

  const foreign = await seedScenario(10, 5);
  const foreignOffer = await createOffer(foreign.quoteRequest.id, offerBody(foreign.firstSupplier.id, [{
    productId: foreign.first.id, quantity: 10, unitCost: 90,
  }]));
  const foreignSelection = await saveDraft(quoteRequest.id, [{
    productId: first.id, quoteId: foreignOffer.body._id, quantity: 1,
  }]);
  assert.equal(foreignSelection.status, 409);
  assert.match(foreignSelection.body.error, /otra solicitud/);
});

test('valida ofertas nuevas y mantiene el contrato anterior cuando no hay borrador', async t => {
  if (skipWithoutReplica(t)) return;
  const { quoteRequest, first, second, firstSupplier } = await seedScenario(10, 5);

  const badPromotion = await createOffer(quoteRequest.id, offerBody(firstSupplier.id, [{
    productId: first.id, quantity: 10,
    discount: { lotQuantity: 2, normalPrice: 100, promotionalPrice: 120, maxRepetitions: 1 },
  }]));
  assert.equal(badPromotion.status, 400);
  assert.match(badPromotion.body.error, /promocional/);

  const badRepetitions = await createOffer(quoteRequest.id, offerBody(firstSupplier.id, [{
    productId: first.id, quantity: 10,
    discount: { lotQuantity: 2, normalPrice: 100, promotionalPrice: 80, maxRepetitions: 1.5 },
  }]));
  assert.equal(badRepetitions.status, 400);
  assert.match(badRepetitions.body.error, /entero/);

  const mismatchedCost = await createOffer(quoteRequest.id, offerBody(firstSupplier.id, [{
    productId: first.id, quantity: 10, unitCost: 90,
    discount: { lotQuantity: 2, normalPrice: 100, promotionalPrice: 80, maxRepetitions: 1 },
  }]));
  assert.equal(mismatchedCost.status, 400);
  assert.match(mismatchedCost.body.error, /precio normal/);

  const zeroQuantity = await createOffer(quoteRequest.id, offerBody(firstSupplier.id, [{
    productId: first.id, quantity: 0, unitCost: 100,
  }]));
  assert.equal(zeroQuantity.status, 400);

  const excessiveQuantity = await createOffer(quoteRequest.id, offerBody(firstSupplier.id, [{
    productId: first.id, quantity: 11, unitCost: 100,
  }]));
  assert.equal(excessiveQuantity.status, 409);
  assert.match(excessiveQuantity.body.error, /excede la cantidad solicitada/);

  const foreignProduct = await createOffer(quoteRequest.id, offerBody(firstSupplier.id, [{
    productId: new mongoose.Types.ObjectId().toHexString(), quantity: 1, unitCost: 10,
  }]));
  assert.equal(foreignProduct.status, 400);
  assert.match(foreignProduct.body.error, /no pertenecen/);

  const absentSupplier = await createOffer(quoteRequest.id, offerBody(new mongoose.Types.ObjectId().toHexString(), [{
    productId: first.id, quantity: 1, unitCost: 10,
  }]));
  assert.equal(absentSupplier.status, 404);
  assert.equal(absentSupplier.body.error, 'Proveedor no encontrado');

  const absentRequest = await createOffer(new mongoose.Types.ObjectId().toHexString(), offerBody(firstSupplier.id, [{
    productId: first.id, quantity: 1, unitCost: 10,
  }]));
  assert.equal(absentRequest.status, 404);
  assert.equal(absentRequest.body.error, 'Solicitud no encontrada');
  assert.equal((await createOffer('no-es-id', offerBody(firstSupplier.id, []))).status, 400);

  const offerA = await createOffer(quoteRequest.id, offerBody(firstSupplier.id, [{ productId: first.id, quantity: 10, unitCost: 100 }]));
  const offerC = await createOffer(quoteRequest.id, offerBody(firstSupplier.id, [{ productId: second.id, quantity: 5, unitCost: 20 }]));
  assert.equal(offerA.status, 201, offerA.text);
  assert.equal(offerC.status, 201, offerC.text);
  const complete = await saveDraft(quoteRequest.id, [
    { productId: first.id, quoteId: offerA.body._id, quantity: 10 },
    { productId: second.id, quoteId: offerC.body._id, quantity: 5 },
  ]);
  assert.equal(complete.status, 200, complete.text);
  assert.equal((await closeDraft(quoteRequest.id)).status, 200);

  // Contrato anterior intacto cuando no existe borrador: alta exacta, selección y reapertura.
  const token = new mongoose.Types.ObjectId().toHexString();
  const department = await Department.create({ name: `Compat ${token}`, pricing: { method: 'markup', rate: 0.1, taxes: [] } });
  const product = await Product.create({ name: `Compat producto ${token}`, unit: 'pieza', departmentId: department._id });
  const oldRequest = await QuoteRequest.create({ title: `Compat solicitud ${token}`, items: [{ productId: product._id, quantity: 2 }] });
  const oldSupplier = await Supplier.create({ name: `Compat proveedor ${token}`, contact: 'compat@example.com', channel: 'correo' });
  const oldQuote = await request(app).post(`/api/quote-requests/${oldRequest.id}/quotes`).send({
    supplierId: oldSupplier.id,
    items: [{ productId: product.id, quantity: 2, unitCost: 50 }],
    extraCharges: 0,
    deliveryDays: 1,
    paymentTerms: 'Contado',
    sourceChannel: 'correo',
  });
  assert.equal(oldQuote.status, 201, oldQuote.text);
  const oldSelection = await request(app).post(`/api/quote-requests/${oldRequest.id}/selection`).send({ quoteId: oldQuote.body._id });
  assert.equal(oldSelection.status, 200, oldSelection.text);
  assert.equal(oldSelection.body.selectedQuoteId, oldQuote.body._id);
  const oldReopen = await request(app).post(`/api/quote-requests/${oldRequest.id}/reopen`);
  assert.equal(oldReopen.status, 200, oldReopen.text);
  assert.deepEqual(oldReopen.body.decisionHistory.map((event: { action: string }) => event.action), ['selected', 'reopened']);
});

test('coordina el cierre del borrador con el registro concurrente de ofertas', async t => {
  if (skipWithoutReplica(t)) return;
  const { quoteRequest, first, second, firstSupplier, secondSupplier } = await seedScenario(10, 5);
  const original = await createOffer(quoteRequest.id, offerBody(firstSupplier.id, [{ productId: first.id, quantity: 10, unitCost: 100 }]));
  const secondOffer = await createOffer(quoteRequest.id, offerBody(firstSupplier.id, [{ productId: second.id, quantity: 5, unitCost: 20 }]));
  assert.equal(original.status, 201, original.text);
  assert.equal(secondOffer.status, 201, secondOffer.text);
  assert.equal((await saveDraft(quoteRequest.id, [
    { productId: first.id, quoteId: original.body._id, quantity: 10 },
    { productId: second.id, quoteId: secondOffer.body._id, quantity: 5 },
  ])).status, 200);

  const [closed, lateOffer] = await Promise.all([
    closeDraft(quoteRequest.id),
    createOffer(quoteRequest.id, offerBody(secondSupplier.id, [{ productId: first.id, quantity: 10, unitCost: 100 }])),
  ]);

  assert.equal(closed.status, 200, closed.text);
  assert.ok([201, 409].includes(lateOffer.status), lateOffer.text);
  const storedRequest = await QuoteRequest.findById(quoteRequest.id).lean();
  assert.equal(storedRequest?.status, 'closed');
  assert.equal(await PurchaseOrder.countDocuments({ requestId: quoteRequest._id }), 1);
  const expectedQuotes = lateOffer.status === 201 ? 3 : 2;
  assert.equal(await Quote.countDocuments({ requestId: quoteRequest._id }), expectedQuotes);

  const duplicateClose = await closeDraft(quoteRequest.id);
  assert.equal(duplicateClose.status, 409);
  assert.equal(await PurchaseOrder.countDocuments({ requestId: quoteRequest._id }), 1);
});

test('solo un cierre simultáneo prepara los pedidos', async t => {
  if (skipWithoutReplica(t)) return;
  const { quoteRequest, first, second, firstSupplier } = await seedScenario(10, 5);
  const offer = await createOffer(quoteRequest.id, offerBody(firstSupplier.id, [{ productId: first.id, quantity: 10, unitCost: 100 }]));
  const secondOffer = await createOffer(quoteRequest.id, offerBody(firstSupplier.id, [{ productId: second.id, quantity: 5, unitCost: 20 }]));
  assert.equal((await saveDraft(quoteRequest.id, [
    { productId: first.id, quoteId: offer.body._id, quantity: 10 },
    { productId: second.id, quoteId: secondOffer.body._id, quantity: 5 },
  ])).status, 200);

  const responses = await Promise.all([closeDraft(quoteRequest.id), closeDraft(quoteRequest.id)]);
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 409]);
  assert.equal(await PurchaseOrder.countDocuments({ requestId: quoteRequest._id }), 1);
  const storedDraft = await PurchaseDraft.findOne({ requestId: quoteRequest._id }).lean();
  assert.equal(storedDraft?.status, 'closed');
});










