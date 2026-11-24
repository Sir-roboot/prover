import test, { after, before, TestContext } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import request from 'supertest';
import app from '../src/app';
import { Department, Product, Quote, QuoteRequest, Supplier } from '../src/models';
import { createOffer as createOfferService } from '../src/quoteRequestService';
import { supportsTransactions, testMongoUri } from './testMongo';

const dbName = `prover_confirmation_freshness_${process.pid}_${Date.now()}`;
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
    t.skip('La confirmación y las ofertas requieren MongoDB como replica set (transacciones)');
    return true;
  }
  return false;
};

const token = () => new mongoose.Types.ObjectId().toHexString();

const seed = async (quantity = 10) => {
  const suffix = token();
  const department = await Department.create({
    name: `Confirmación ${suffix}`,
    pricing: { method: 'markup', rate: 0.1, taxes: [] },
  });
  const product = await Product.create({ name: `Insumo ${suffix}`, unit: 'pieza', departmentId: department._id });
  const quoteRequest = await QuoteRequest.create({
    title: `Compra confirmada ${suffix}`,
    items: [{ productId: product._id, quantity }],
  });
  const [supplierA, supplierB] = await Supplier.create([
    { name: `Proveedor A ${suffix}`, contact: 'a@example.com', channel: 'correo' },
    { name: `Proveedor B ${suffix}`, contact: 'b@example.com', channel: 'correo' },
  ]);
  return { requestId: quoteRequest.id, quoteRequest, product, supplierA, supplierB };
};

const offerBody = (supplierId: string, productId: string, quantity: number, extra: Record<string, unknown> = {}) => ({
  supplierId,
  items: [{ productId, quantity, ...extra }],
  extraCharges: 0,
  deliveryDays: 1,
  paymentTerms: 'Contado',
  sourceChannel: 'correo',
});

const createOffer = (requestId: string, body: Record<string, unknown>) =>
  request(app).post(`/api/quote-requests/${requestId}/offers`).send(body);

const saveDraft = (requestId: string, selections: Record<string, unknown>[]) =>
  request(app).put(`/api/quote-requests/${requestId}/draft`).send({ selections });

const getDraft = (requestId: string) =>
  request(app).get(`/api/quote-requests/${requestId}/draft`);

const confirmPrices = (requestId: string, body: Record<string, unknown> = {}) =>
  request(app).post(`/api/quote-requests/${requestId}/draft/confirm`).send(body);

const closeDraft = (requestId: string) =>
  request(app).post(`/api/quote-requests/${requestId}/draft/close`);

const importOffer = (
  requestId: string,
  supplierId: string,
  productId: string,
  unitCost: number,
  priceUploadedAt: Date,
  quantity = 10,
) => createOfferService(requestId, {
  supplierId,
  items: [{ productId, quantity, unitCost }],
  extraCharges: 0,
  deliveryDays: 1,
  paymentTerms: 'Contado',
  sourceChannel: 'importacion',
}, { priceUploadedAt, priceSource: 'import' });

test('confirmar actualiza la selección del MISMO proveedor con recálculo real e historial', async t => {
  if (skipWithoutReplica(t)) return;
  const { requestId, product, supplierA } = await seed(12);
  const original = await createOffer(requestId, offerBody(supplierA.id, product.id, 12, { unitCost: 100 }));
  assert.equal(original.status, 201, original.text);
  assert.equal((await saveDraft(requestId, [
    { productId: product.id, quoteId: original.body._id, quantity: 12 },
  ])).status, 200);

  const newer = await createOffer(requestId, offerBody(supplierA.id, product.id, 12, {
    discount: { lotQuantity: 5, normalPrice: 90, promotionalPrice: 70, maxRepetitions: 2 },
  }));
  assert.equal(newer.status, 201, newer.text);

  const noticed = await getDraft(requestId);
  assert.equal(noticed.status, 200, noticed.text);
  assert.equal(noticed.body.pendingNotifications.length, 1);
  const notification = noticed.body.pendingNotifications[0];
  assert.equal(notification.kind, 'same-supplier');
  assert.equal(notification.selectedQuoteId, original.body._id);
  assert.equal(notification.newQuoteId, newer.body._id);
  assert.equal(notification.previousUnitPrice, 100);
  assert.equal(notification.newUnitPrice, 73.3333);
  assert.equal(noticed.body.draft.selections[0].quote.id, original.body._id);

  const blocked = await closeDraft(requestId);
  assert.equal(blocked.status, 409);
  assert.match(blocked.body.error, /pendientes de confirmar/);

  const confirmed = await confirmPrices(requestId, { notificationIds: [notification.id] });
  assert.equal(confirmed.status, 200, confirmed.text);
  assert.equal(confirmed.body.confirmed, 1);
  assert.equal(confirmed.body.updatedSelections, 1);
  assert.deepEqual(confirmed.body.conflicts, []);
  assert.equal(confirmed.body.pendingNotifications.length, 0);

  const selection = confirmed.body.draft.selections[0];
  assert.equal(selection.quote.id, newer.body._id);
  assert.equal(selection.supplier.id, supplierA.id);
  assert.equal(selection.quantity, 12);
  assert.equal(selection.unitCost, 90);
  assert.equal(selection.unitPrice, 73.3333);
  assert.equal(selection.subtotal, 880);
  assert.deepEqual(selection.discount, {
    lotQuantity: 5,
    normalPrice: 90,
    promotionalPrice: 70,
    maxRepetitions: 2,
    appliedRepetitions: 2,
    promotionalUnits: 10,
    normalUnits: 2,
  });
  assert.equal(selection.priceLoadDate, newer.body.createdAt);

  const resolved = confirmed.body.draft.notifications.find((entry: { id: string }) => entry.id === notification.id);
  assert.equal(resolved.resolution, 'selection-updated');
  assert.ok(resolved.acknowledgedAt);

  const confirmationEvent = confirmed.body.draft.history.find((event: { action: string; quoteId?: string }) =>
    event.action === 'selection-updated' && event.quoteId);
  assert.equal(confirmationEvent.previousQuoteId, original.body._id);
  assert.equal(confirmationEvent.quoteId, newer.body._id);
  assert.equal(confirmationEvent.previousUnitPrice, 100);
  assert.equal(confirmationEvent.unitPrice, 73.3333);
  assert.ok(confirmationEvent.priceLoadDate);

  const closed = await closeDraft(requestId);
  assert.equal(closed.status, 200, closed.text);
  assert.equal(closed.body.orders.length, 1);
  assert.equal(closed.body.orders[0].supplier.id, supplierA.id);
  assert.equal(closed.body.orders[0].total, 880);
  assert.equal(closed.body.orders[0].items[0].quoteId, newer.body._id);
  assert.equal(closed.body.orders[0].items[0].unitPrice, 73.3333);
});

test('confirmar una oferta de otro proveedor solo informa y nunca cambia la selección', async t => {
  if (skipWithoutReplica(t)) return;
  const { requestId, product, supplierA, supplierB } = await seed(10);
  const original = await createOffer(requestId, offerBody(supplierA.id, product.id, 10, { unitCost: 100 }));
  assert.equal(original.status, 201, original.text);
  assert.equal((await saveDraft(requestId, [
    { productId: product.id, quoteId: original.body._id, quantity: 10 },
  ])).status, 200);

  const cheaperOther = await createOffer(requestId, offerBody(supplierB.id, product.id, 10, { unitCost: 70 }));
  assert.equal(cheaperOther.status, 201, cheaperOther.text);
  const noticed = await getDraft(requestId);
  assert.equal(noticed.body.pendingNotifications.length, 1);
  const notification = noticed.body.pendingNotifications[0];
  assert.equal(notification.kind, 'other-supplier');

  const confirmed = await confirmPrices(requestId, { notificationIds: [notification.id] });
  assert.equal(confirmed.status, 200, confirmed.text);
  assert.equal(confirmed.body.updatedSelections, 0);
  assert.equal(confirmed.body.draft.selections[0].quote.id, original.body._id);
  assert.equal(confirmed.body.draft.selections[0].supplier.id, supplierA.id);
  assert.equal(confirmed.body.draft.selections[0].unitPrice, 100);
  const resolution = confirmed.body.draft.notifications.find((entry: { id: string }) => entry.id === notification.id);
  assert.equal(resolution.resolution, 'informational');

  const closed = await closeDraft(requestId);
  assert.equal(closed.status, 200, closed.text);
  assert.equal(closed.body.orders[0].supplier.id, supplierA.id);
  assert.equal(closed.body.orders[0].total, 1000);
});

test('rechaza confirmar una notificación reemplazada por una oferta más reciente', async t => {
  if (skipWithoutReplica(t)) return;
  const { requestId, product, supplierA } = await seed(10);
  const original = await createOffer(requestId, offerBody(supplierA.id, product.id, 10, { unitCost: 100 }));
  assert.equal(original.status, 201, original.text);
  assert.equal((await saveDraft(requestId, [
    { productId: product.id, quoteId: original.body._id, quantity: 10 },
  ])).status, 200);

  const firstChange = await createOffer(requestId, offerBody(supplierA.id, product.id, 10, { unitCost: 80 }));
  assert.equal(firstChange.status, 201, firstChange.text);
  const firstNotice = (await getDraft(requestId)).body.pendingNotifications[0];
  assert.equal(firstNotice.newQuoteId, firstChange.body._id);

  const secondChange = await createOffer(requestId, offerBody(supplierA.id, product.id, 10, { unitCost: 70 }));
  assert.equal(secondChange.status, 201, secondChange.text);
  const afterReplacement = await getDraft(requestId);
  assert.equal(afterReplacement.body.pendingNotifications.length, 1);
  const currentNotice = afterReplacement.body.pendingNotifications[0];
  assert.equal(currentNotice.newQuoteId, secondChange.body._id);
  const supersededNotice = afterReplacement.body.draft.notifications.find((entry: { id: string }) =>
    entry.id === firstNotice.id);
  assert.equal(supersededNotice.resolution, 'stale');
  assert.ok(supersededNotice.acknowledgedAt);

  const staleConfirmation = await confirmPrices(requestId, { notificationIds: [firstNotice.id] });
  assert.equal(staleConfirmation.status, 409);
  assert.match(staleConfirmation.body.error, /desactualizada/);

  const stillOriginal = await getDraft(requestId);
  assert.equal(stillOriginal.body.draft.selections[0].quote.id, original.body._id);
  assert.equal(stillOriginal.body.draft.selections[0].unitPrice, 100);
  assert.equal(stillOriginal.body.pendingNotifications[0].id, currentNotice.id);

  const confirmed = await confirmPrices(requestId, { notificationIds: [currentNotice.id] });
  assert.equal(confirmed.status, 200, confirmed.text);
  assert.equal(confirmed.body.updatedSelections, 1);
  assert.equal(confirmed.body.draft.selections[0].quote.id, secondChange.body._id);
  assert.equal(confirmed.body.draft.selections[0].unitPrice, 70);
  assert.equal((await closeDraft(requestId)).body.orders[0].total, 700);
});

test('evita actualizar a una oferta que ya no cubre la cantidad y conserva la selección', async t => {
  if (skipWithoutReplica(t)) return;
  const { requestId, product, supplierA } = await seed(10);
  const original = await createOffer(requestId, offerBody(supplierA.id, product.id, 10, { unitCost: 100 }));
  assert.equal(original.status, 201, original.text);
  assert.equal((await saveDraft(requestId, [
    { productId: product.id, quoteId: original.body._id, quantity: 10 },
  ])).status, 200);

  const shorter = await createOffer(requestId, offerBody(supplierA.id, product.id, 10, { unitCost: 85 }));
  assert.equal(shorter.status, 201, shorter.text);
  const notice = (await getDraft(requestId)).body.pendingNotifications[0];
  assert.equal(notice.newQuoteId, shorter.body._id);

  // La oferta cambia después de notificar: ya no alcanza la cantidad elegida.
  await Quote.updateOne({ _id: shorter.body._id }, { $set: { 'items.0.quantity': 5 } });

  const targeted = await confirmPrices(requestId, { notificationIds: [notice.id] });
  assert.equal(targeted.status, 409);
  assert.match(targeted.body.error, /cantidad seleccionada/);

  const confirmed = await confirmPrices(requestId);
  assert.equal(confirmed.status, 200, confirmed.text);
  assert.equal(confirmed.body.updatedSelections, 0);
  assert.equal(confirmed.body.conflicts.length, 1);
  assert.equal(confirmed.body.conflicts[0].reason, 'quantity-unavailable');
  assert.equal(confirmed.body.draft.selections[0].quote.id, original.body._id);
  assert.equal(confirmed.body.draft.selections[0].unitPrice, 100);
  assert.equal(confirmed.body.pendingNotifications.length, 0);
  // Marcar el aviso como obsoleto no autoriza cerrar con la oferta histórica.
  assert.equal(confirmed.body.staleSelections.length, 1);

  const blocked = await closeDraft(requestId);
  assert.equal(blocked.status, 409, blocked.text);
  assert.match(blocked.body.error, /no cubre la cantidad|oferta histórica/);

  // La salida explícita es ajustar la cantidad y elegir la oferta vigente del
  // mismo proveedor; no hay cambio automático de proveedor ni de cantidad.
  const corrected = await saveDraft(requestId, [
    { productId: product.id, quoteId: shorter.body._id, quantity: 5 },
  ]);
  assert.equal(corrected.status, 200, corrected.text);
  assert.equal(corrected.body.canClose, true, JSON.stringify(corrected.body.blockingReasons));

  const closed = await closeDraft(requestId);
  assert.equal(closed.status, 200, closed.text);
  assert.equal(closed.body.orders[0].items[0].quoteId, shorter.body._id);
  assert.equal(closed.body.orders[0].items[0].quantity, 5);
  assert.equal(closed.body.orders[0].total, 425);
});

test('usa la fecha real de carga aunque la confirmación llegue fuera de orden y separa históricas', async t => {
  if (skipWithoutReplica(t)) return;
  const { requestId, product, supplierA, supplierB } = await seed(10);
  const original = await createOffer(requestId, offerBody(supplierA.id, product.id, 10, { unitCost: 100 }));
  assert.equal(original.status, 201, original.text);
  assert.equal((await saveDraft(requestId, [
    { productId: product.id, quoteId: original.body._id, quantity: 10 },
  ])).status, 200);

  const base = Date.now();
  const olderLoad = new Date(base + 60_000);
  const newerLoad = new Date(base + 120_000);
  // Se inserta primero la carga más nueva y después una más vieja: el orden de
  // creación/confirmación no debe decidir la vigencia.
  const newerByLoad = await importOffer(requestId, supplierA.id, product.id, 80, newerLoad);
  const olderByLoad = await importOffer(requestId, supplierA.id, product.id, 70, olderLoad);
  const otherSupplier = await createOffer(requestId, offerBody(supplierB.id, product.id, 10, { unitCost: 90 }));
  assert.equal(otherSupplier.status, 201, otherSupplier.text);

  const listing = await request(app).get(`/api/quote-requests/${requestId}/offers?productId=${product.id}`);
  assert.equal(listing.status, 200, listing.text);
  const productView = listing.body.products.find((entry: { product: { id: string } }) => entry.product.id === product.id);
  const currentA = productView.offers.find((offer: { supplier: { id: string } }) => offer.supplier.id === supplierA.id);
  assert.equal(currentA.quoteId, newerByLoad.id);
  assert.equal(currentA.priceLoadDate, newerLoad.toISOString());
  assert.equal(currentA.priceSource, 'import');
  assert.equal(currentA.isCurrent, true);
  const historicalA = productView.historicalOffers.filter((offer: { supplier: { id: string } }) => offer.supplier.id === supplierA.id);
  assert.equal(historicalA.length, 2);
  const olderHistorical = historicalA.find((offer: { quoteId: string }) => offer.quoteId === olderByLoad.id);
  assert.equal(olderHistorical.isCurrent, false);
  assert.equal(olderHistorical.supersededByQuoteId, newerByLoad.id);
  const originalHistorical = historicalA.find((offer: { quoteId: string }) => offer.quoteId === original.body._id);
  assert.ok(originalHistorical);
  assert.equal(productView.offers.length, 2, 'solo una vigente por proveedor y producto');

  const draftBefore = await getDraft(requestId);
  const priceView = draftBefore.body.recentPrices.find((entry: { product: { id: string } }) => entry.product.id === product.id);
  const currentAPrice = priceView.prices.find((price: { supplier: { id: string } }) => price.supplier.id === supplierA.id);
  assert.equal(currentAPrice.quoteId, newerByLoad.id);
  assert.equal(currentAPrice.priceLoadDate, newerLoad.toISOString());
  assert.equal(priceView.historicalPrices.filter((price: { supplier: { id: string } }) => price.supplier.id === supplierA.id).length, 2);
  assert.equal(draftBefore.body.draft.selections[0].quote.id, original.body._id);

  const confirmed = await confirmPrices(requestId);
  assert.equal(confirmed.status, 200, confirmed.text);
  assert.equal(confirmed.body.updatedSelections, 1);
  const selection = confirmed.body.draft.selections[0];
  assert.equal(selection.quote.id, newerByLoad.id);
  assert.equal(selection.unitPrice, 80);
  assert.equal(selection.priceLoadDate, newerLoad.toISOString());
  assert.equal(selection.priceSource, 'import');

  const comparison = await request(app).get(`/api/quote-requests/${requestId}/comparison`);
  assert.equal(comparison.status, 200, comparison.text);
  const quoteId = (quote: { id?: string; _id?: unknown }) => quote.id ?? String(quote._id);
  const comparedById = new Map(comparison.body.quotes.map((quote: { id?: string; _id?: unknown }) => [quoteId(quote), quote]));
  assert.equal((comparedById.get(newerByLoad.id) as { isCurrent: boolean }).isCurrent, true);
  assert.equal((comparedById.get(olderByLoad.id) as { isCurrent: boolean }).isCurrent, false);
  assert.equal((comparedById.get(olderByLoad.id) as { priceLoadDate: string }).priceLoadDate, olderLoad.toISOString());
  assert.equal((comparedById.get(original.body._id) as { isCurrent: boolean }).isCurrent, false);
  assert.equal((comparedById.get(otherSupplier.body._id) as { isCurrent: boolean }).isCurrent, true);
  assert.deepEqual(
    comparison.body.currentQuotes.map(quoteId).sort(),
    [newerByLoad.id, otherSupplier.body._id].sort(),
  );
  assert.deepEqual(
    comparison.body.historicalQuotes.map(quoteId).sort(),
    [original.body._id, olderByLoad.id].sort(),
  );
  // La oferta histórica de 70 no puede ganar la comparación vigente.
  assert.deepEqual(comparison.body.lowestPriceQuoteIds, [newerByLoad.id]);

  const archive = await request(app).get(`/api/products/${product.id}/quote-history`);
  assert.equal(archive.status, 200, archive.text);
  assert.equal(archive.body.history[0].quoteId, newerByLoad.id);
  assert.equal(archive.body.history[0].date, newerLoad.toISOString());
  assert.equal(archive.body.history[0].priceSource, 'import');
  const olderArchive = archive.body.history.find((entry: { quoteId: string }) => entry.quoteId === olderByLoad.id);
  assert.equal(olderArchive.date, olderLoad.toISOString());

  const closed = await closeDraft(requestId);
  assert.equal(closed.status, 200, closed.text);
  assert.equal(closed.body.orders[0].items[0].quoteId, newerByLoad.id);
  assert.equal(closed.body.orders[0].total, 800);
});

test('el alta manual no acepta una fecha de carga proporcionada por el cliente', async t => {
  if (skipWithoutReplica(t)) return;
  const { requestId, product, supplierA } = await seed(10);
  const spoofed = await createOffer(requestId, {
    ...offerBody(supplierA.id, product.id, 10, { unitCost: 100 }),
    priceUploadedAt: '2020-01-01T00:00:00.000Z',
    priceSource: 'import',
  });
  assert.equal(spoofed.status, 201, spoofed.text);
  assert.equal(spoofed.body.priceSource, 'manual');
  const stored = await Quote.findById(spoofed.body._id).lean() as { priceUploadedAt?: Date; priceSource?: string };
  assert.equal(stored.priceUploadedAt, undefined);
  assert.equal(stored.priceSource, 'manual');
});

test('la confirmación concurrente con una oferta nueva no aplica un precio obsoleto', async t => {
  if (skipWithoutReplica(t)) return;
  const { requestId, product, supplierA } = await seed(10);
  const original = await createOffer(requestId, offerBody(supplierA.id, product.id, 10, { unitCost: 100 }));
  assert.equal(original.status, 201, original.text);
  assert.equal((await saveDraft(requestId, [
    { productId: product.id, quoteId: original.body._id, quantity: 10 },
  ])).status, 200);
  const firstChange = await createOffer(requestId, offerBody(supplierA.id, product.id, 10, { unitCost: 80 }));
  assert.equal(firstChange.status, 201, firstChange.text);

  const [confirmed, lateOffer] = await Promise.all([
    confirmPrices(requestId),
    createOffer(requestId, offerBody(supplierA.id, product.id, 10, { unitCost: 70 })),
  ]);
  assert.equal(confirmed.status, 200, confirmed.text);
  assert.equal(lateOffer.status, 201, lateOffer.text);

  const after = await getDraft(requestId);
  const selection = after.body.draft.selections[0];
  // Si la confirmación ganó, la oferta de 70 queda pendiente; si la oferta ganó,
  // la confirmación debe aplicar 70 y no 80. Nunca se conserva el precio viejo.
  if (after.body.pendingNotifications.length) {
    assert.equal(selection.quote.id, firstChange.body._id);
    assert.equal(after.body.pendingNotifications[0].newQuoteId, lateOffer.body._id);
  } else {
    assert.equal(selection.quote.id, lateOffer.body._id);
    assert.equal(selection.unitPrice, 70);
  }
  assert.notEqual(selection.quote.id, original.body._id);
});

test('una oferta del mismo proveedor con el mismo precio exige confirmar la vigencia', async t => {
  if (skipWithoutReplica(t)) return;
  const { requestId, product, supplierA } = await seed(10);
  const original = await createOffer(requestId, offerBody(supplierA.id, product.id, 10, { unitCost: 100 }));
  assert.equal(original.status, 201, original.text);
  assert.equal((await saveDraft(requestId, [
    { productId: product.id, quoteId: original.body._id, quantity: 10 },
  ])).status, 200);

  const replacement = await createOffer(requestId, offerBody(supplierA.id, product.id, 10, { unitCost: 100 }));
  assert.equal(replacement.status, 201, replacement.text);
  const noticed = await getDraft(requestId);
  assert.equal(noticed.body.pendingNotifications.length, 1);
  assert.equal(noticed.body.pendingNotifications[0].kind, 'same-supplier');
  assert.equal(noticed.body.pendingNotifications[0].newQuoteId, replacement.body._id);
  assert.equal(noticed.body.canClose, false);

  const blocked = await closeDraft(requestId);
  assert.equal(blocked.status, 409, blocked.text);
  const confirmed = await confirmPrices(requestId);
  assert.equal(confirmed.status, 200, confirmed.text);
  assert.equal(confirmed.body.updatedSelections, 1);
  assert.equal(confirmed.body.draft.selections[0].quote.id, replacement.body._id);
  assert.equal(confirmed.body.draft.selections[0].unitPrice, 100);
  assert.equal((await closeDraft(requestId)).status, 200);
});

test('cambiar la cantidad en el borrador conserva el aviso y no permite cerrar con la oferta histórica', async t => {
  if (skipWithoutReplica(t)) return;
  const { requestId, product, supplierA } = await seed(10);
  const original = await createOffer(requestId, offerBody(supplierA.id, product.id, 10, { unitCost: 100 }));
  assert.equal(original.status, 201, original.text);
  assert.equal((await saveDraft(requestId, [
    { productId: product.id, quoteId: original.body._id, quantity: 10 },
  ])).status, 200);

  const newer = await createOffer(requestId, offerBody(supplierA.id, product.id, 10, { unitCost: 90 }));
  assert.equal(newer.status, 201, newer.text);
  const noticed = await getDraft(requestId);
  assert.equal(noticed.body.pendingNotifications.length, 1);

  // Guardar una cantidad parcial no debe descartar el aviso pendiente ni
  // convertir la oferta histórica en una selección cerrable.
  const changed = await saveDraft(requestId, [
    { productId: product.id, quoteId: original.body._id, quantity: 8 },
  ]);
  assert.equal(changed.status, 200, changed.text);
  assert.equal(changed.body.draft.selections[0].quote.id, original.body._id);
  assert.equal(changed.body.draft.selections[0].quantity, 8);
  assert.equal(changed.body.pendingNotifications.length, 1);
  assert.equal(changed.body.pendingNotifications[0].quantity, 8);
  assert.equal(changed.body.pendingNotifications[0].newQuoteId, newer.body._id);
  assert.equal(changed.body.pendingNotifications[0].previousUnitPrice, 100);
  assert.equal(changed.body.pendingNotifications[0].newUnitPrice, 90);
  assert.equal(changed.body.staleSelections.length, 1);
  assert.equal(changed.body.canClose, false);
  assert.match(changed.body.blockingReasons.join(' '), /vigente|pendientes de confirmar/);

  const blocked = await closeDraft(requestId);
  assert.equal(blocked.status, 409, blocked.text);

  const confirmed = await confirmPrices(requestId);
  assert.equal(confirmed.status, 200, confirmed.text);
  assert.equal(confirmed.body.updatedSelections, 1);
  const selection = confirmed.body.draft.selections[0];
  assert.equal(selection.quote.id, newer.body._id);
  assert.equal(selection.quantity, 8);
  assert.equal(selection.unitPrice, 90);
  assert.equal(selection.subtotal, 720);
  // El aviso confirmado conserva el precio anterior como auditoría.
  const acknowledged = confirmed.body.draft.notifications.find((notification: { acknowledgedAt?: string }) => notification.acknowledgedAt);
  assert.equal(acknowledged.previousUnitPrice, 100);
  assert.equal(acknowledged.newUnitPrice, 90);

  const closed = await closeDraft(requestId);
  assert.equal(closed.status, 200, closed.text);
  assert.equal(closed.body.orders[0].items[0].quoteId, newer.body._id);
  assert.equal(closed.body.orders[0].items[0].quantity, 8);
  assert.equal(closed.body.orders[0].total, 720);
});

test('el cambio de cantidad concurrente con una oferta nueva no pierde el aviso ni cierra con precio histórico', async t => {
  if (skipWithoutReplica(t)) return;
  const { requestId, product, supplierA } = await seed(10);
  const original = await createOffer(requestId, offerBody(supplierA.id, product.id, 10, { unitCost: 100 }));
  assert.equal(original.status, 201, original.text);
  assert.equal((await saveDraft(requestId, [
    { productId: product.id, quoteId: original.body._id, quantity: 10 },
  ])).status, 200);

  // Ambas operaciones parten juntas: guardar la nueva cantidad y cargar una
  // oferta más reciente del mismo proveedor y producto.
  const [changed, newer] = await Promise.all([
    saveDraft(requestId, [{ productId: product.id, quoteId: original.body._id, quantity: 8 }]),
    createOffer(requestId, offerBody(supplierA.id, product.id, 10, { unitCost: 90 })),
  ]);
  assert.equal(changed.status, 200, changed.text);
  assert.equal(newer.status, 201, newer.text);

  const after = await getDraft(requestId);
  assert.equal(after.body.draft.selections[0].quote.id, original.body._id);
  assert.equal(after.body.draft.selections[0].quantity, 8);
  assert.equal(after.body.pendingNotifications.length, 1);
  assert.equal(after.body.pendingNotifications[0].newQuoteId, newer.body._id);
  assert.equal(after.body.pendingNotifications[0].quantity, 8);
  assert.equal(after.body.canClose, false);

  const blocked = await closeDraft(requestId);
  assert.equal(blocked.status, 409, blocked.text);

  const confirmed = await confirmPrices(requestId);
  assert.equal(confirmed.status, 200, confirmed.text);
  assert.equal(confirmed.body.updatedSelections, 1);
  assert.equal(confirmed.body.draft.selections[0].quote.id, newer.body._id);
  assert.equal(confirmed.body.draft.selections[0].quantity, 8);
  assert.equal(confirmed.body.draft.selections[0].unitPrice, 90);

  const closed = await closeDraft(requestId);
  assert.equal(closed.status, 200, closed.text);
  assert.equal(closed.body.orders[0].items[0].quoteId, newer.body._id);
  assert.equal(closed.body.orders[0].total, 720);
});
