// Captura un flujo real y reproducible con datos ficticios en MongoDB local.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const request = require('supertest');
const app = require('../dist/app').default;
const { QuoteRequest } = require('../dist/models');

async function main() {
  const output = process.argv[2];
  if (!output) throw new Error('Uso: node examples/capture-e2.cjs <archivo de salida JSON>');
  const database = `prover_e2_evidencia_${crypto.randomBytes(6).toString('hex')}`;
  await mongoose.connect(`mongodb://127.0.0.1:27017/${database}`, { serverSelectionTimeoutMS: 5000 });
  const records = [];
  try {
    async function call(label, method, endpoint, body, expected) {
      let outgoing = request(app)[method.toLowerCase()](endpoint);
      if (body !== undefined) outgoing = outgoing.send(body);
      const response = await outgoing;
      assert.equal(response.status, expected, `${label}: HTTP ${response.status}: ${response.text}`);
      records.push({
        label,
        request: { method, endpoint, body: body === undefined ? null : body },
        response: { status: response.status, body: response.text ? JSON.parse(response.text) : null },
      });
      return response.body;
    }
    const supplierA = await call('Crear proveedor A', 'POST', '/api/suppliers', { name: 'Distribuidora Centro', contact: 'centro@ejemplo.mx', channel: 'correo' }, 201);
    const supplierB = await call('Crear proveedor B', 'POST', '/api/suppliers', { name: 'Distribuidora Norte', contact: 'norte@ejemplo.mx', channel: 'teléfono' }, 201);
    const department = await call('Crear departamento', 'POST', '/api/departments', { name: 'Bebidas', pricing: { method: 'markup', rate: 0.3, taxes: [] } }, 201);
    const product = await call('Crear producto', 'POST', '/api/products', { name: 'Bebida 1 L', unit: 'pieza', departmentId: department._id }, 201);
    await call('Rechazar partida vacía', 'POST', '/api/quote-requests', { items: [null] }, 400);
    const items = [{ productId: product._id, quantity: 10 }];
    const purchase = await call('Crear solicitud', 'POST', '/api/quote-requests', { title: 'Compra semanal', items }, 201);
    const other = await call('Crear otra solicitud', 'POST', '/api/quote-requests', { title: 'Otra compra', items }, 201);
    const quotedItems = [{ productId: product._id, quantity: 10, unitCost: 100 }];
    const offerA = await call('Registrar cotización A', 'POST', `/api/quote-requests/${purchase._id}/quotes`, { supplierId: supplierA._id, items: quotedItems, extraCharges: 0, deliveryDays: 1, paymentTerms: '7 días', sourceChannel: 'correo' }, 201);
    assert.equal(offerA.items[0].suggestedPrice.finalPrice, 130);
    await call('Actualizar regla de precios', 'PATCH', `/api/departments/${department._id}`, { pricing: { method: 'markup', rate: 0.5, taxes: [] } }, 200);
    const offerB = await call('Registrar cotización B', 'POST', `/api/quote-requests/${purchase._id}/quotes`, { supplierId: supplierB._id, items: quotedItems, extraCharges: 0, deliveryDays: 2, paymentTerms: 'contado', sourceChannel: 'teléfono' }, 201);
    assert.equal(offerB.items[0].suggestedPrice.finalPrice, 150);
    const comparison = await call('Comparar ofertas empatadas', 'GET', `/api/quote-requests/${purchase._id}/comparison`, undefined, 200);
    assert.deepEqual(new Set(comparison.lowestPriceQuoteIds), new Set([offerA._id, offerB._id]));
    const history = await call('Consultar historial de costos', 'GET', `/api/products/${product._id}/quote-history`, undefined, 200);
    assert.equal(history.history.length, 2);
    assert.ok(history.history.every(entry => entry.unitCost === 100));
    assert.deepEqual(new Set(history.history.map(entry => entry.quoteId)), new Set([offerA._id, offerB._id]));
    assert.equal(history.history.find(entry => entry.quoteId === offerA._id).suggestedPrice.finalPrice, 130);
    assert.equal(history.history.find(entry => entry.quoteId === offerB._id).suggestedPrice.finalPrice, 150);
    await call('Rechazar cotización de otra solicitud', 'POST', `/api/quote-requests/${other._id}/selection`, { quoteId: offerA._id }, 409);
    await call('Seleccionar manualmente la oferta B', 'POST', `/api/quote-requests/${purchase._id}/selection`, { quoteId: offerB._id }, 200);
    await call('Rechazar segunda selección', 'POST', `/api/quote-requests/${purchase._id}/selection`, { quoteId: offerA._id }, 409);
    await call('Rechazar oferta tras el cierre', 'POST', `/api/quote-requests/${purchase._id}/quotes`, { supplierId: supplierA._id, items: quotedItems, extraCharges: 0, deliveryDays: 1, paymentTerms: 'contado', sourceChannel: 'correo' }, 409);
    const reopened = await call('Reabrir solicitud', 'POST', `/api/quote-requests/${purchase._id}/reopen`, undefined, 200);
    assert.equal(reopened.status, 'open');
    assert.equal(reopened.selectedQuoteId, undefined);
    await call('Cambiar selección a la oferta A', 'POST', `/api/quote-requests/${purchase._id}/selection`, { quoteId: offerA._id }, 200);
    const persisted = await call('Consultar decisión persistida', 'GET', `/api/quote-requests/${purchase._id}`, undefined, 200);
    assert.equal(persisted.status, 'closed');
    assert.equal(String(persisted.selectedQuoteId), offerA._id);
    assert.deepEqual(persisted.decisionHistory.map(entry => entry.action), ['selected', 'reopened', 'selected']);
    const databaseDocument = await QuoteRequest.findById(purchase._id).lean();
    assert.equal(databaseDocument.status, 'closed');
    assert.equal(String(databaseDocument.selectedQuoteId), offerA._id);
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output, JSON.stringify({ database, capturedAt: new Date().toISOString(), records, persisted: { status: databaseDocument.status, selectedQuoteId: String(databaseDocument.selectedQuoteId) } }, null, 2) + '\n', 'utf8');
    console.log(`Evidencia: ${records.length} intercambios; base de ejemplo: ${database}`);
  } finally {
    await mongoose.disconnect();
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
