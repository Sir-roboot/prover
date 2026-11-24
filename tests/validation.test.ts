import test from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import app from '../src/app';
import { QuoteRequest, Supplier } from '../src/models';

test('los endpoints de creación responden 400 a cuerpos ausentes o inválidos', async () => {
  const missing = await request(app).post('/api/suppliers');
  const array = await request(app).post('/api/products').send([]);
  const nullItem = await request(app).post('/api/quote-requests').send({ items: [null] });
  assert.equal(missing.status, 400);
  assert.equal(array.status, 400);
  assert.equal(nullItem.status, 400);
});

test('una partida vacía de cotización responde 400 sin error interno', async t => {
  const id = '507f1f77bcf86cd799439011';
  t.mock.method(QuoteRequest, 'findById', (() => Promise.resolve({ status: 'open', items: [{ productId: id, quantity: 1 }] })) as never);
  t.mock.method(Supplier, 'exists', (() => Promise.resolve({ _id: id })) as never);
  const response = await request(app).post(`/api/quote-requests/${id}/quotes`).send({ supplierId: id, items: [null] });
  assert.equal(response.status, 400);
});

test('rechaza identificadores numéricos y JSON malformado sin exponer errores internos', async () => {
  const numericId = await request(app).post('/api/products').send({ departmentId: 6 });
  const malformed = await request(app).post('/api/suppliers').set('Content-Type', 'application/json').send('{');
  // Un ID de departamento con formato inválido es 400; solo una referencia
  // válida inexistente es 404.
  assert.equal(numericId.status, 400);
  assert.deepEqual(numericId.body, { error: 'ID de departamento inválido' });
  assert.equal(malformed.status, 400);
  assert.deepEqual(malformed.body, { error: 'JSON inválido' });
});

test('rechaza cargos adicionales nulos', async t => {
  const id = '507f1f77bcf86cd799439011';
  t.mock.method(QuoteRequest, 'findById', (() => Promise.resolve({ status: 'open', items: [{ productId: id, quantity: 1 }] })) as never);
  t.mock.method(Supplier, 'exists', (() => Promise.resolve({ _id: id })) as never);
  const response = await request(app).post(`/api/quote-requests/${id}/quotes`).send({ supplierId: id, items: [{ productId: id, quantity: 1, unitCost: 100 }], extraCharges: null });
  assert.equal(response.status, 400);
  assert.deepEqual(response.body, { error: 'Cargos adicionales inválidos' });
});

test('separa un 400 de formato de proveedor sin consultar la base de datos', async () => {
  const id = '507f1f77bcf86cd799439011';
  const response = await request(app).post(`/api/quote-requests/${id}/quotes`).send({
    supplierId: 'no-es-un-id',
    items: [{ productId: id, quantity: 1, unitCost: 10 }],
    deliveryDays: 1,
    paymentTerms: 'Contado',
    sourceChannel: 'correo',
  });
  assert.equal(response.status, 400);
  assert.deepEqual(response.body, { error: 'ID de proveedor inválido' });
});
