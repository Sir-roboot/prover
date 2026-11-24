/**
 * Evidencia HTTP real del flujo nuevo. Requiere un servidor PROVEr conectado a
 * una réplica de MongoDB y la variable PROVER_BASE_URL (por defecto 3100).
 *
 * Uso:
 *   node examples/verify-purchase-flow.cjs
 *
 * Crea datos en una base de evidencia aislada; no usa credenciales ni la base
 * principal. El nombre de la base se define al arrancar el servidor.
 */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const baseUrl = (process.env.PROVER_BASE_URL ?? 'http://127.0.0.1:3100').replace(/\/+$/, '');

const call = async (method, path, body) => {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    throw new Error(`${method} ${path} no respondió JSON: ${text}`);
  }
  return { status: response.status, body: json };
};

const expect = async (method, path, body, status) => {
  const result = await call(method, path, body);
  assert.equal(result.status, status, `${method} ${path}: ${result.status} ${JSON.stringify(result.body)}`);
  return result.body;
};

const offerBody = (supplierId, items, extraCharges = 0) => ({
  supplierId,
  items,
  extraCharges,
  deliveryDays: 1,
  paymentTerms: 'Contado',
  sourceChannel: 'correo',
});

const main = async () => {
  const token = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  const health = await expect('GET', '/api/health', undefined, 200);
  assert.equal(health.status, 'ok');

  const supplierOne = await expect('POST', '/api/suppliers', {
    name: `Proveedor Uno ${token}`, contact: 'uno@example.com', channel: 'correo',
  }, 201);
  const supplierTwo = await expect('POST', '/api/suppliers', {
    name: `Proveedor Dos ${token}`, contact: 'dos@example.com', channel: 'correo',
  }, 201);
  const supplierThree = await expect('POST', '/api/suppliers', {
    name: `Proveedor Tres ${token}`, contact: 'tres@example.com', channel: 'correo',
  }, 201);
  const department = await expect('POST', '/api/departments', {
    name: `Bebidas ${token}`, pricing: { method: 'markup', rate: 0.1, taxes: [] },
  }, 201);
  const first = await expect('POST', '/api/products', {
    name: `Producto A ${token}`, unit: 'pieza', departmentId: department._id,
  }, 201);
  const second = await expect('POST', '/api/products', {
    name: `Producto B ${token}`, unit: 'pieza', departmentId: department._id,
  }, 201);
  const request = await expect('POST', '/api/quote-requests', {
    title: `Compra por proveedor ${token}`,
    items: [{ productId: first._id, quantity: 12 }, { productId: second._id, quantity: 5 }],
  }, 201);

  const offerA = await expect('POST', `/api/quote-requests/${request._id}/offers`, offerBody(supplierOne._id, [{
    productId: first._id,
    quantity: 12,
    discount: { lotQuantity: 5, normalPrice: 100, promotionalPrice: 80, maxRepetitions: 2 },
  }], 10), 201);
  const offerB = await expect('POST', `/api/quote-requests/${request._id}/offers`, offerBody(supplierTwo._id, [{
    productId: first._id,
    quantity: 7,
    discount: { lotQuantity: 3, normalPrice: 95, promotionalPrice: 70, maxRepetitions: 1 },
  }], 7), 201);
  const offerC = await expect('POST', `/api/quote-requests/${request._id}/offers`, offerBody(supplierOne._id, [{
    productId: second._id, quantity: 5, unitCost: 20,
  }], 5), 201);
  const offerD = await expect('POST', `/api/quote-requests/${request._id}/offers`, offerBody(supplierThree._id, [{
    productId: second._id,
    quantity: 3,
    discount: { lotQuantity: 2, normalPrice: 18, promotionalPrice: 15, maxRepetitions: 1 },
  }]), 201);

  const listing = await expect('GET', `/api/quote-requests/${request._id}/offers?productId=${first._id}&quantity=7`, undefined, 200);
  assert.equal(listing.products[0].offers.length, 2);
  assert.equal(listing.products[0].offers[0].quoteId, offerB._id);
  assert.equal(listing.products[0].offers[0].effectiveUnitPrice, 84.2857);

  const draft = await expect('PUT', `/api/quote-requests/${request._id}/draft`, {
    selections: [
      { productId: first._id, quoteId: offerA._id, quantity: 7 },
      { productId: first._id, quoteId: offerB._id, quantity: 5 },
      { productId: second._id, quoteId: offerC._id, quantity: 3 },
      { productId: second._id, quoteId: offerD._id, quantity: 2 },
    ],
  }, 200);
  assert.equal(draft.request.status, 'open');
  assert.equal(draft.canClose, true);
  assert.equal(draft.groupedOrders.length, 3);
  assert.deepEqual(draft.groupedOrders.map(order => order.total).sort((a, b) => a - b), [30, 407, 675]);

  const cheaper = await expect('POST', `/api/quote-requests/${request._id}/offers`, offerBody(supplierTwo._id, [{
    productId: first._id, quantity: 12, unitCost: 82,
  }]), 201);
  const noticed = await expect('GET', `/api/quote-requests/${request._id}/draft`, undefined, 200);
  assert.ok(noticed.pendingNotifications.length >= 1);
  const changeForA = noticed.pendingNotifications.find(notification =>
    notification.selectedQuoteId === offerA._id && notification.newQuoteId === cheaper._id);
  assert.ok(changeForA, JSON.stringify(noticed.pendingNotifications));
  assert.equal(changeForA.kind, 'other-supplier');
  const changeForB = noticed.pendingNotifications.find(notification =>
    notification.selectedQuoteId === offerB._id && notification.newQuoteId === cheaper._id);
  assert.ok(changeForB, JSON.stringify(noticed.pendingNotifications));
  assert.equal(changeForB.kind, 'same-supplier');
  assert.equal(noticed.draft.selections.find(selection => selection.product.id === first._id && selection.quote.id === offerA._id).quantity, 7);

  const blocked = await call('POST', `/api/quote-requests/${request._id}/draft/close`);
  assert.equal(blocked.status, 409, JSON.stringify(blocked.body));
  const confirmation = await expect('POST', `/api/quote-requests/${request._id}/draft/confirm`, {}, 200);
  assert.ok(confirmation.confirmed >= 1);
  assert.equal(confirmation.updatedSelections, 1);
  assert.equal(confirmation.pendingNotifications.length, 0);
  const updatedSameSupplier = confirmation.draft.selections.find(selection =>
    selection.product.id === first._id && selection.supplier.id === supplierTwo._id);
  assert.equal(updatedSameSupplier.quote.id, cheaper._id);
  assert.equal(updatedSameSupplier.unitPrice, 82);
  assert.equal(updatedSameSupplier.subtotal, 410);
  const unchangedOtherSupplier = confirmation.draft.selections.find(selection =>
    selection.product.id === first._id && selection.quote.id === offerA._id);
  assert.equal(unchangedOtherSupplier.supplier.id, supplierOne._id);
  assert.equal(unchangedOtherSupplier.quantity, 7);

  const closed = await expect('POST', `/api/quote-requests/${request._id}/draft/close`, {}, 200);
  assert.equal(closed.request.status, 'closed');
  assert.equal(closed.orders.length, 3);
  // La línea del mismo proveedor se recalcula a 82 y la oferta nueva no trae
  // cargos adicionales: 5 × 82 = 410. La selección del otro proveedor no cambia.
  assert.deepEqual(closed.orders.map(order => order.total).sort((a, b) => a - b), [30, 410, 675]);
  assert.ok(closed.orders.every(order => order.shipping === undefined && order.taxes === undefined));

  const orderList = await expect('GET', `/api/quote-requests/${request._id}/orders`, undefined, 200);
  assert.equal(orderList.orders.length, 3);
  assert.deepEqual(orderList.orders.map(order => order.status), ['prepared', 'prepared', 'prepared']);

  const reopened = await expect('POST', `/api/quote-requests/${request._id}/draft/reopen`, {}, 200);
  assert.equal(reopened.request.status, 'open');
  assert.deepEqual(reopened.orders.map(order => order.status), ['superseded', 'superseded', 'superseded']);
  assert.ok(reopened.draft.history.some(event => event.action === 'reopened'));

  console.log(JSON.stringify({
    evidence: 'flujo de pedidos por proveedor',
    baseUrl,
    requestId: request._id,
    checks: {
      offersWithLotsAndRecentPrices: 4,
      manualDraftDoesNotClose: draft.request.status,
      groupedOrderTotals: draft.groupedOrders.map(order => ({ supplier: order.supplier.name, total: order.total })),
      notificationForCheaperOffer: noticed.pendingNotifications,
      closeBlockedUntilConfirmation: blocked.status,
      persistedOrderStatuses: orderList.orders.map(order => order.status),
      reopenedStatus: reopened.request.status,
      supersededOrders: reopened.orders.length,
      history: reopened.draft.history.map(event => event.action),
    },
  }, null, 2));
};

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});

