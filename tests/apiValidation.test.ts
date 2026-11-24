import test, { after, before, TestContext } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import request from 'supertest';
import app from '../src/app';
import { Department, QuoteRequest } from '../src/models';
import { testMongoUri } from './testMongo';

const dbName = `prover_api_validation_${process.pid}_${Date.now()}`;
const uri = testMongoUri(dbName);
let connected = false;

before(async () => {
  try {
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 2000 });
    connected = mongoose.connection.readyState === 1;
    if (connected) await Department.init();
  } catch {
    connected = false;
  }
});

after(async () => {
  if (mongoose.connection.readyState === 0) return;
  if (connected && mongoose.connection.name === dbName) await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

const skipWithoutMongo = (t: TestContext) => {
  if (connected) return false;
  t.skip('MongoDB de pruebas no disponible (define PROVER_TEST_MONGODB_URI)');
  return true;
};

const token = () => new mongoose.Types.ObjectId().toHexString();

const createDepartment = async () => {
  const suffix = token();
  const response = await request(app).post('/api/departments').send({
    name: `Departamento ${suffix}`,
    pricing: { method: 'markup', rate: 0.1, taxes: [] },
  });
  assert.equal(response.status, 201, response.text);
  return response;
};

const createProduct = async (departmentId: string) => {
  const suffix = token();
  const response = await request(app).post('/api/products').send({
    name: `Producto ${suffix}`,
    unit: 'pieza',
    departmentId,
  });
  assert.equal(response.status, 201, response.text);
  return response;
};

test('departmentId separa 400 de formato y 404 de referencia válida inexistente', async t => {
  if (skipWithoutMongo(t)) return;
  const department = await createDepartment();

  const malformed = await request(app).post('/api/products').send({
    name: `Producto malformado ${token()}`,
    unit: 'pieza',
    departmentId: 'no-es-un-id',
  });
  assert.equal(malformed.status, 400, malformed.text);
  assert.deepEqual(malformed.body, { error: 'ID de departamento inválido' });

  const numeric = await request(app).post('/api/products').send({
    name: `Producto numérico ${token()}`,
    unit: 'pieza',
    departmentId: 6,
  });
  assert.equal(numeric.status, 400, numeric.text);
  assert.deepEqual(numeric.body, { error: 'ID de departamento inválido' });

  const absent = await request(app).post('/api/products').send({
    name: `Producto ausente ${token()}`,
    unit: 'pieza',
    departmentId: new mongoose.Types.ObjectId().toHexString(),
  });
  assert.equal(absent.status, 404, absent.text);
  assert.deepEqual(absent.body, { error: 'Departamento no encontrado' });

  const product = await createProduct(department.body._id);

  const invalidPatch = await request(app).patch(`/api/products/${product.body._id}`).send({
    departmentId: 'no-es-un-id',
  });
  assert.equal(invalidPatch.status, 400, invalidPatch.text);
  assert.deepEqual(invalidPatch.body, { error: 'ID de departamento inválido' });

  const absentPatch = await request(app).patch(`/api/products/${product.body._id}`).send({
    departmentId: new mongoose.Types.ObjectId().toHexString(),
  });
  assert.equal(absentPatch.status, 404, absentPatch.text);
  assert.deepEqual(absentPatch.body, { error: 'Departamento no encontrado' });
});

test('los IDs duplicados se detectan sin distinguir mayúsculas y minúsculas', async t => {
  if (skipWithoutMongo(t)) return;
  const department = await createDepartment();
  const product = await createProduct(department.body._id);

  const duplicated = await request(app).post('/api/quote-requests').send({
    title: `Solicitud duplicada ${token()}`,
    items: [
      { productId: product.body._id, quantity: 1 },
      { productId: String(product.body._id).toUpperCase(), quantity: 2 },
    ],
  });
  assert.equal(duplicated.status, 400, duplicated.text);
  assert.deepEqual(duplicated.body, { error: 'Productos duplicados o inválidos' });
  assert.equal(await QuoteRequest.countDocuments({ title: /Solicitud duplicada/ }), 0);

  // El mismo criterio se conserva en las partidas de una oferta.
  const supplier = await request(app).post('/api/suppliers').send({
    name: `Proveedor ${token()}`,
    contact: 'proveedor@example.com',
    channel: 'correo',
  });
  assert.equal(supplier.status, 201, supplier.text);
  const quoteRequest = await request(app).post('/api/quote-requests').send({
    title: `Solicitud oferta ${token()}`,
    items: [{ productId: product.body._id, quantity: 5 }],
  });
  assert.equal(quoteRequest.status, 201, quoteRequest.text);
  const duplicatedOffer = await request(app).post(`/api/quote-requests/${quoteRequest.body._id}/quotes`).send({
    supplierId: supplier.body._id,
    items: [
      { productId: product.body._id, quantity: 1, unitCost: 10 },
      { productId: String(product.body._id).toUpperCase(), quantity: 1, unitCost: 10 },
    ],
    extraCharges: 0,
    deliveryDays: 1,
    paymentTerms: 'Contado',
    sourceChannel: 'correo',
  });
  assert.equal(duplicatedOffer.status, 400, duplicatedOffer.text);
  assert.deepEqual(duplicatedOffer.body, { error: 'Las partidas no corresponden a la solicitud' });
});

test('un índice único se responde como conflicto sin detalles internos', async t => {
  if (skipWithoutMongo(t)) return;
  const first = await request(app).post('/api/departments').send({
    name: `Duplicado ${token()}`,
    pricing: { method: 'markup', rate: 0.1, taxes: [] },
  });
  assert.equal(first.status, 201, first.text);

  const duplicate = await request(app).post('/api/departments').send({
    name: first.body.name,
    pricing: { method: 'markup', rate: 0.1, taxes: [] },
  });
  assert.equal(duplicate.status, 409, duplicate.text);
  assert.deepEqual(duplicate.body, { error: 'Ya existe un departamento con ese nombre' });
  assert.doesNotMatch(duplicate.body.error, /E11000|dup key|index|collection|department_documents/i);
  assert.equal(String((await Department.findOne({ name: first.body.name }))?._id), first.body._id);
});
