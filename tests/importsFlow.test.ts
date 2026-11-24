import test, { after, before, TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { Express } from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import mongoose from 'mongoose';
import request from 'supertest';
import { CatalogCreationLock, Department, ImportRevision, Product, PurchaseDraft, Quote, QuoteRequest, Supplier } from '../src/models';
import { confirmImportRevision } from '../src/imports/persistence';
import { supportsTransactions, testMongoUri } from './testMongo';
import { buildCsv, buildPng, buildTablePdf, buildXlsx } from './helpers/files';

// Ejecutar este archivo directamente no debe escribir en `<cwd>/uploads` ni en
// el directorio temporal compartido. `app` se importa dinámicamente después de
// fijar un directorio exclusivo.
const baseDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'prover-imports-flow-')));
const uploadDir = path.join(baseDir, 'uploads');
process.env.PROVER_UPLOAD_DIR = uploadDir;
fs.mkdirSync(uploadDir, { recursive: true });

// Cada archivo de prueba usa una base única en la réplica aislada indicada por
// PROVER_TEST_MONGODB_URI. Los datos son locales y se eliminan al terminar.
const dbName = `prover_imports_flow_${process.pid}_${Date.now()}`;
let app: Express;
let connected = false;
let transactions = false;

before(async () => {
  app = (await import('../src/app')).default;
  try {
    await mongoose.connect(testMongoUri(dbName), { serverSelectionTimeoutMS: 2000 });
    connected = mongoose.connection.readyState === 1;
    if (connected) transactions = await supportsTransactions();
  } catch {
    connected = false;
  }
});

after(async () => {
  if (mongoose.connection.readyState !== 0) {
    if (connected && mongoose.connection.name === dbName) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
  const ownRoot = path.resolve(baseDir);
  const ownUpload = path.resolve(uploadDir);
  if (path.dirname(ownRoot) === path.resolve(os.tmpdir())
    && path.basename(ownRoot).startsWith('prover-imports-flow-')
    && ownUpload === path.join(ownRoot, 'uploads')) {
    fs.rmSync(ownRoot, { recursive: true, force: true });
  }
});

const skip = (t: TestContext) => {
  if (!connected) {
    t.skip('MongoDB de pruebas no disponible (define PROVER_TEST_MONGODB_URI)');
    return true;
  }
  if (!transactions) {
    t.skip('La importación atómica requiere MongoDB como replica set');
    return true;
  }
  return false;
};

const oid = () => new mongoose.Types.ObjectId().toHexString();

const seed = async (options: { quantity?: number; productCount?: number; supplierCount?: number } = {}) => {
  const suffix = oid();
  const department = await Department.create({
    name: `Importación ${suffix}`,
    pricing: { method: 'markup', rate: 0.2, taxes: [{ name: 'IVA', rate: 0.16 }] },
  });
  const products = await Product.create(Array.from({ length: options.productCount ?? 1 }, (_, index) => ({
    name: `Insumo ${index} ${suffix}`,
    unit: 'pieza',
    departmentId: department._id,
  })));
  const quoteRequest = await QuoteRequest.create({
    title: `Compra importada ${suffix}`,
    items: products.map(product => ({ productId: product._id, quantity: options.quantity ?? 10 })),
  });
  const suppliers = await Supplier.create(Array.from({ length: options.supplierCount ?? 2 }, (_, index) => ({
    name: `Proveedor ${index} ${suffix}`,
    contact: `proveedor${index}-${suffix}@example.com`,
    channel: 'correo',
  })));
  return { department, products, product: products[0], requestId: quoteRequest.id, quoteRequest, suppliers, supplier: suppliers[0] };
};

const inspect = async (buffer: Buffer, filename: string, contentType: string, query = '') =>
  request(app)
    .post(`/api/imports/inspect${query}`)
    .attach('file', buffer, { filename, contentType });

type RowInput = {
  rowNumber?: number;
  include?: boolean;
  supplierId: string;
  productId?: string;
  product?: Record<string, unknown>;
  quantity?: number;
  requestedQuantity?: number;
  unitCost?: number;
  deliveryDays?: number;
  paymentTerms?: string;
  sourceChannel?: string;
  extraCharges?: number;
  note?: string;
};

const row = (input: RowInput) => ({
  rowNumber: input.rowNumber ?? 1,
  include: input.include ?? true,
  supplierId: input.supplierId,
  product: input.product ?? (input.productId ? { kind: 'existing', productId: input.productId } : undefined),
  quantity: input.quantity ?? 1,
  requestedQuantity: input.requestedQuantity ?? 10,
  unitCost: input.unitCost ?? 10,
  deliveryDays: input.deliveryDays ?? 2,
  paymentTerms: input.paymentTerms ?? 'Contado',
  sourceChannel: input.sourceChannel ?? 'correo',
  extraCharges: input.extraCharges ?? 0,
  note: input.note ?? '',
});

const confirm = (body: Record<string, unknown>) => request(app).post('/api/imports/confirm').send(body);

test('CSV: inspección registra la fecha del servidor y la confirmación guarda una oferta real', async t => {
  if (skip(t)) return;
  const { requestId, product, supplier, quoteRequest } = await seed({ quantity: 10 });
  assert.equal(await Quote.countDocuments({ requestId }), 0);

  const inspected = await inspect(
    buildCsv([['producto', 'cantidad', 'costo'], ['Insumo de prueba', '8', '999.99']]),
    `csv-${oid()}.csv`,
    'text/csv',
  );
  assert.equal(inspected.status, 200, inspected.text);
  assert.equal(inspected.body.extraction.format, 'csv');
  assert.equal(inspected.body.revisionStored, true);
  assert.match(inspected.body.revisionId, /^[A-Za-z0-9_-]{32,}$/);
  const serverDate = inspected.body.uploadedAt;
  assert.ok(Math.abs(Date.parse(serverDate) - Date.now()) < 10_000, serverDate);
  assert.equal(await Quote.countDocuments({ requestId }), 0, 'inspeccionar no escribe ofertas');

  // La fila se edita manualmente: el costo confirmado no es el 999.99 del archivo.
  const confirmed = await confirm({
    revisionId: inspected.body.revisionId,
    confirmedByHuman: true,
    requestId,
    rows: [row({ supplierId: supplier.id, productId: product.id, quantity: 8, unitCost: 12.5, extraCharges: 5 })],
  });
  assert.equal(confirmed.status, 200, confirmed.text);
  assert.equal(confirmed.body.persisted, true);
  assert.equal(confirmed.body.atomic, true);
  assert.equal(confirmed.body.offers.length, 1);
  assert.equal(confirmed.body.offers[0].total, 105);
  assert.equal(confirmed.body.uploadedAt, serverDate);
  assert.deepEqual(confirmed.body.omitted, []);

  const quote = await Quote.findById(confirmed.body.offers[0].id).lean();
  assert.ok(quote);
  assert.equal(quote.priceSource, 'import');
  assert.equal(quote.priceUploadedAt.toISOString(), serverDate);
  assert.equal(quote.total, 105);
  assert.equal(quote.deliveryDays, 2);
  assert.equal(quote.paymentTerms, 'Contado');
  assert.equal(quote.sourceChannel, 'correo');
  assert.equal(quote.extraCharges, 5);
  assert.equal(quote.items[0].unitCost, 12.5);
  assert.equal(quote.items[0].quantity, 8);

  const afterRequest = await QuoteRequest.findById(requestId).lean();
  assert.equal(afterRequest?.status, 'open');
  assert.equal(afterRequest?.selectedQuoteId, undefined);
  assert.equal(await PurchaseDraft.countDocuments({ requestId }), 0, 'la importación no crea ni cambia un borrador');

  // Confirmar la misma revisión otra vez no duplica la oferta.
  const repeated = await confirm({
    revisionId: inspected.body.revisionId,
    confirmedByHuman: true,
    requestId,
    rows: [row({ supplierId: supplier.id, productId: product.id, quantity: 8, unitCost: 12.5, extraCharges: 5 })],
  });
  assert.equal(repeated.status, 409, repeated.text);
  assert.equal(await Quote.countDocuments({ requestId }), 1);

  // Una fecha arbitraria del navegador se rechaza y no crea otra oferta.
  const secondInspection = await inspect(
    buildCsv([['producto', 'cantidad'], ['Insumo de prueba', '2']]),
    `csv-${oid()}.csv`,
    'text/csv',
  );
  const arbitraryDate = await confirm({
    revisionId: secondInspection.body.revisionId,
    confirmedByHuman: true,
    requestId,
    confirmedUploadedAt: '2000-01-01T00:00:00.000Z',
    rows: [row({ supplierId: supplier.id, productId: product.id, quantity: 2, unitCost: 9 })],
  });
  assert.equal(arbitraryDate.status, 400, arbitraryDate.text);
  assert.match(arbitraryDate.body.error, /servidor/);
  assert.equal(await Quote.countDocuments({ requestId }), 1);

  // Referencias válidas inexistentes: 404 sin escrituras.
  const missingRequest = await confirm({
    revisionId: secondInspection.body.revisionId,
    confirmedByHuman: true,
    requestId: oid(),
    rows: [row({ supplierId: supplier.id, productId: product.id, quantity: 2, unitCost: 9 })],
  });
  assert.equal(missingRequest.status, 404, missingRequest.text);
  assert.equal(await Quote.countDocuments({ requestId }), 1);
  assert.equal((await QuoteRequest.findById(quoteRequest.id).lean())?.status, 'open');
});

test('el mismo proveedor con distinta capitalización se agrupa y no produce 404 falso', async t => {
  if (skip(t)) return;
  const { requestId, products, supplier } = await seed({ quantity: 10, productCount: 2 });
  const inspected = await inspect(
    buildCsv([['producto', 'cantidad', 'costo'], ['Insumo A', '2', '10'], ['Insumo B', '3', '11']]),
    `csv-${oid()}.csv`,
    'text/csv',
  );
  assert.equal(inspected.status, 200, inspected.text);
  const mixedCase = supplier.id.toUpperCase();

  const confirmed = await confirm({
    revisionId: inspected.body.revisionId,
    confirmedByHuman: true,
    requestId,
    rows: [
      row({ rowNumber: 1, supplierId: supplier.id, productId: products[0].id, quantity: 2, unitCost: 10 }),
      row({ rowNumber: 2, supplierId: mixedCase, productId: products[1].id, quantity: 3, unitCost: 11 }),
    ],
  });
  assert.equal(confirmed.status, 200, confirmed.text);
  assert.equal(confirmed.body.offers.length, 1, 'una sola oferta por proveedor aunque cambie la capitalización');
  assert.equal(confirmed.body.offers[0].supplierId, supplier.id.toLowerCase());
  assert.equal(confirmed.body.offers[0].items.length, 2, 'los productos distintos se conservan en la misma oferta');
  assert.equal(confirmed.body.offers[0].total, 53);
  assert.equal(await Quote.countDocuments({ requestId }), 1);
  const stored = await Quote.findById(confirmed.body.offers[0].id).lean();
  assert.equal(String(stored?.supplierId), supplier.id);
  assert.deepEqual((stored?.items ?? []).map(item => String(item.productId)).sort(), [products[0].id, products[1].id].sort());

  // Un ID con formato inválido sigue rechazándose con 400 y no se normaliza
  // como si fuera un ObjectId.
  const invalidInspection = await inspect(
    buildCsv([['producto'], ['Insumo A']]),
    `csv-${oid()}.csv`,
    'text/csv',
  );
  const invalid = await confirm({
    revisionId: invalidInspection.body.revisionId,
    confirmedByHuman: true,
    requestId,
    rows: [row({ supplierId: 'NO-ES-OBJECT-ID', productId: products[0].id, quantity: 1, unitCost: 10 })],
  });
  assert.equal(invalid.status, 400, invalid.text);
  assert.match(invalid.body.error, /ID de proveedor no es válido/);
  assert.equal(await Quote.countDocuments({ requestId }), 1, 'el rechazo no escribe ofertas');
});

test('XLSX: el borrador editable se confirma con los valores corregidos por la persona', async t => {
  if (skip(t)) return;
  const { requestId, product, supplier } = await seed({ quantity: 5 });
  const bytes = await buildXlsx([
    ['producto', 'cantidad', 'costo'],
    ['Dato del archivo', 1, 777],
  ]);
  const inspected = await inspect(bytes, `xlsx-${oid()}.xlsx`, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  assert.equal(inspected.status, 200, inspected.text);
  assert.equal(inspected.body.extraction.format, 'xlsx');
  assert.equal(inspected.body.extraction.sheetName, 'Cotización');
  assert.equal(inspected.body.extraction.persisted, false);
  assert.ok(inspected.body.draft.rows.length >= 2);

  const confirmed = await confirm({
    revisionId: inspected.body.revisionId,
    confirmedByHuman: true,
    requestId,
    rows: [row({ supplierId: supplier.id, productId: product.id, quantity: 4, requestedQuantity: 5, unitCost: 20, extraCharges: 2.5 })],
  });
  assert.equal(confirmed.status, 200, confirmed.text);
  assert.equal(confirmed.body.offers[0].total, 82.5);
  const quote = await Quote.findById(confirmed.body.offers[0].id).lean();
  assert.equal(quote?.items[0].unitCost, 20, 'se usa el valor editado, no el del XLSX');
  assert.equal(quote?.priceUploadedAt.toISOString(), inspected.body.uploadedAt);
});

test('PDF de texto: la inspección real se confirma como oferta vinculada a la solicitud', async t => {
  if (skip(t)) return;
  const { requestId, product, supplier } = await seed({ quantity: 6 });
  const bytes = await buildTablePdf([
    ['Producto', 'Costo', 'Cantidad'],
    ['Insumo PDF', '45.00', '3'],
  ]);
  const inspected = await inspect(bytes, `pdf-${oid()}.pdf`, 'application/pdf');
  assert.equal(inspected.status, 200, inspected.text);
  assert.equal(inspected.body.extraction.format, 'pdf-text');
  assert.ok(inspected.body.extraction.pagesRead >= 1);
  assert.match(inspected.body.extraction.text ?? '', /Insumo PDF/);

  const confirmed = await confirm({
    revisionId: inspected.body.revisionId,
    confirmedByHuman: true,
    requestId,
    rows: [row({ supplierId: supplier.id, productId: product.id, quantity: 3, requestedQuantity: 6, unitCost: 45, deliveryDays: 4, paymentTerms: '30 días', sourceChannel: 'correo' })],
  });
  assert.equal(confirmed.status, 200, confirmed.text);
  assert.equal(confirmed.body.offers[0].total, 135);
  assert.equal(confirmed.body.offers[0].deliveryDays, 4);
  assert.equal(confirmed.body.offers[0].paymentTerms, '30 días');
  const quote = await Quote.findById(confirmed.body.offers[0].id).lean();
  assert.equal(quote?.requestId.toString(), requestId);
  assert.equal(quote?.supplierId.toString(), supplier.id);
});

test('OCR: imagen PNG se inspecciona con OCR real y se confirma la fila editada', { timeout: 180_000 }, async t => {
  if (skip(t)) return;
  const { requestId, product, supplier } = await seed({ quantity: 4 });
  const inspected = await inspect(
    buildPng(['Cotizacion 123', 'Costo unitario 45.50']),
    `ocr-${oid()}.png`,
    'image/png',
  );
  assert.equal(inspected.status, 200, inspected.text);
  assert.equal(inspected.body.extraction.format, 'image');
  assert.equal(inspected.body.extraction.ocr.applied, true);
  assert.ok(inspected.body.extraction.ocr.confidence > 0);
  assert.match(inspected.body.extraction.text ?? '', /123|45[.,]50/);

  const confirmed = await confirm({
    revisionId: inspected.body.revisionId,
    confirmedByHuman: true,
    requestId,
    rows: [row({ supplierId: supplier.id, productId: product.id, quantity: 2, requestedQuantity: 4, unitCost: 45.5 })],
  });
  assert.equal(confirmed.status, 200, confirmed.text);
  assert.equal(confirmed.body.offers[0].total, 91);
  assert.equal((await Quote.countDocuments({ requestId })), 1);
});

test('revisión editable: omite filas y productos nuevos no deseados, y crea solo con decisión explícita', async t => {
  if (skip(t)) return;
  const { requestId, product, supplier, department } = await seed({ quantity: 10 });
  const existingCount = await Product.countDocuments();

  const first = await inspect(
    buildCsv([
      ['producto', 'cantidad', 'costo', 'depto'],
      ['Fila incluida', '5', '10', ''],
      ['Fila no incluida', '1', '99', ''],
      ['Producto nuevo omitido', '2', '33', department.id],
    ]),
    `omit-${oid()}.csv`,
    'text/csv',
  );
  assert.equal(first.status, 200, first.text);

  const omitted = await confirm({
    revisionId: first.body.revisionId,
    confirmedByHuman: true,
    requestId,
    rows: [
      row({ rowNumber: 1, supplierId: supplier.id, productId: product.id, quantity: 5, unitCost: 10 }),
      row({ rowNumber: 2, include: false, supplierId: supplier.id, productId: product.id, quantity: 1, unitCost: 99 }),
      row({
        rowNumber: 3,
        supplierId: supplier.id,
        product: { kind: 'new', name: 'Producto omitido', unit: 'pieza', departmentId: department.id, create: false },
        quantity: 2,
        unitCost: 33,
      }),
    ],
  });
  assert.equal(omitted.status, 200, omitted.text);
  assert.equal(omitted.body.offers.length, 1);
  assert.equal(omitted.body.omitted.length, 2);
  assert.equal(omitted.body.createdProducts.length, 0);
  assert.equal(await Product.countDocuments(), existingCount, 'no se crea un producto omitido');
  assert.equal(await Quote.countDocuments({ requestId }), 1);

  const second = await inspect(
    buildCsv([['producto', 'cantidad', 'costo'], ['Producto nuevo real', '3', '15.50']]),
    `new-${oid()}.csv`,
    'text/csv',
  );
  const newName = `Producto nuevo ${oid()}`;
  const created = await confirm({
    revisionId: second.body.revisionId,
    confirmedByHuman: true,
    requestId,
    rows: [row({
      supplierId: supplier.id,
      product: { kind: 'new', name: newName, unit: 'caja', departmentId: department.id, create: true },
      quantity: 3,
      requestedQuantity: 3,
      unitCost: 15.5,
    })],
  });
  assert.equal(created.status, 200, created.text);
  assert.equal(created.body.createdProducts.length, 1);
  assert.equal(created.body.createdProducts[0].name, newName);
  assert.equal(await Product.countDocuments(), existingCount + 1);

  const createdProduct = await Product.findById(created.body.createdProducts[0].id).lean();
  assert.ok(createdProduct);
  assert.equal(createdProduct.unit, 'caja');
  assert.equal(createdProduct.departmentId.toString(), department.id);
  assert.equal(createdProduct.pricing, undefined, 'no se inventa una regla de precios');

  const newQuote = await Quote.findOne({ requestId, supplierId: supplier.id, priceUploadedAt: new Date(created.body.uploadedAt) }).lean();
  assert.ok(newQuote);
  assert.equal(newQuote.items[0].productId.toString(), created.body.createdProducts[0].id);
  const requestAfter = await QuoteRequest.findById(requestId).lean();
  assert.ok(requestAfter?.items.some(item => item.productId.toString() === created.body.createdProducts[0].id));
});

test('cargas fuera de orden: la fecha real de carga decide la oferta vigente y conserva el historial', async t => {
  if (skip(t)) return;
  const { requestId, product, supplier } = await seed({ quantity: 10 });
  const older = await inspect(buildCsv([['costo'], ['10']]), `old-${oid()}.csv`, 'text/csv');
  await new Promise(resolve => setTimeout(resolve, 15));
  const newer = await inspect(buildCsv([['costo'], ['20']]), `new-${oid()}.csv`, 'text/csv');
  assert.equal(older.status, 200, older.text);
  assert.equal(newer.status, 200, newer.text);
  assert.ok(Date.parse(newer.body.uploadedAt) > Date.parse(older.body.uploadedAt));

  // Se confirma primero la carga más reciente y después la anterior.
  const newerConfirmed = await confirm({
    revisionId: newer.body.revisionId,
    confirmedByHuman: true,
    requestId,
    rows: [row({ supplierId: supplier.id, productId: product.id, quantity: 5, unitCost: 20 })],
  });
  assert.equal(newerConfirmed.status, 200, newerConfirmed.text);
  const olderConfirmed = await confirm({
    revisionId: older.body.revisionId,
    confirmedByHuman: true,
    requestId,
    rows: [row({ supplierId: supplier.id, productId: product.id, quantity: 5, unitCost: 10 })],
  });
  assert.equal(olderConfirmed.status, 200, olderConfirmed.text);

  const offersView = await request(app).get(`/api/quote-requests/${requestId}/offers`).query({ productId: product.id });
  assert.equal(offersView.status, 200, offersView.text);
  const view = offersView.body.products[0];
  assert.equal(view.offers.length, 1, 'solo hay una oferta vigente por proveedor y producto');
  assert.equal(view.offers[0].quoteId, newerConfirmed.body.offers[0].id);
  assert.equal(view.offers[0].unitCost, 20);
  assert.equal(view.offers[0].priceLoadDate, newer.body.uploadedAt);
  assert.equal(view.historicalOffers.length, 1);
  assert.equal(view.historicalOffers[0].quoteId, olderConfirmed.body.offers[0].id);
  assert.equal(view.historicalOffers[0].unitCost, 10);
  assert.equal(view.historicalOffers[0].priceLoadDate, older.body.uploadedAt);
  assert.equal(view.historicalOffers[0].supersededByQuoteId, newerConfirmed.body.offers[0].id);

  const comparison = await request(app).get(`/api/quote-requests/${requestId}/comparison`);
  assert.equal(comparison.status, 200, comparison.text);
  assert.ok(comparison.body.historicalQuotes.some((quote: { _id: string }) => quote._id === olderConfirmed.body.offers[0].id));
  assert.ok(comparison.body.currentQuotes.some((quote: { _id: string }) => quote._id === newerConfirmed.body.offers[0].id));
});

test('duplicados: la misma revisión no acepta dos partidas del mismo proveedor y producto', async t => {
  if (skip(t)) return;
  const { requestId, product, supplier } = await seed({ quantity: 10 });
  const inspected = await inspect(buildCsv([['producto'], ['Duplicado']]), `dup-${oid()}.csv`, 'text/csv');
  const duplicate = await confirm({
    revisionId: inspected.body.revisionId,
    confirmedByHuman: true,
    requestId,
    rows: [
      row({ rowNumber: 1, supplierId: supplier.id, productId: product.id, quantity: 1, unitCost: 10 }),
      row({ rowNumber: 2, supplierId: supplier.id, productId: product.id, quantity: 2, unitCost: 11 }),
    ],
  });
  assert.equal(duplicate.status, 400, duplicate.text);
  assert.match(duplicate.body.error, /repetidos/);
  assert.equal(await Quote.countDocuments({ requestId }), 0);

  // La revisión sigue pendiente porque no se inició una escritura.
  const corrected = await confirm({
    revisionId: inspected.body.revisionId,
    confirmedByHuman: true,
    requestId,
    rows: [row({ supplierId: supplier.id, productId: product.id, quantity: 3, unitCost: 10 })],
  });
  assert.equal(corrected.status, 200, corrected.text);
  assert.equal(await Quote.countDocuments({ requestId }), 1);
});

test('atomicidad: si una oferta falla, no se guarda ninguna y la revisión queda reutilizable', async t => {
  if (skip(t)) return;
  const { requestId, product, suppliers } = await seed({ quantity: 10, supplierCount: 2 });
  const brokenDepartment = new mongoose.Types.ObjectId();
  const brokenProduct = await Product.create({
    name: `Producto sin departamento ${oid()}`,
    unit: 'pieza',
    departmentId: brokenDepartment,
  });
  await QuoteRequest.findByIdAndUpdate(requestId, {
    $push: { items: { productId: brokenProduct._id, quantity: 5 } },
  });
  const productCount = await Product.countDocuments();
  const filename = `atomic-${oid()}.csv`;

  const inspected = await inspect(buildCsv([['producto'], ['Atomicidad']]), filename, 'text/csv');
  const failed = await confirm({
    revisionId: inspected.body.revisionId,
    confirmedByHuman: true,
    requestId,
    rows: [
      row({ rowNumber: 1, supplierId: suppliers[0].id, productId: product.id, quantity: 2, unitCost: 10 }),
      row({ rowNumber: 2, supplierId: suppliers[1].id, productId: brokenProduct.id, quantity: 2, requestedQuantity: 5, unitCost: 10 }),
    ],
  });
  assert.equal(failed.status, 409, failed.text);
  assert.match(failed.body.error, /regla de precios|producto/i);
  assert.equal(await Quote.countDocuments({ requestId }), 0, 'la primera oferta no queda a medias');
  assert.equal(await Product.countDocuments(), productCount);
  const revision = await ImportRevision.findOne({ fileName: filename });
  assert.equal(revision?.status, 'pending', 'la transacción abortada no marca la revisión como confirmada');

  // Corregida la fila inválida, la misma revisión todavía puede confirmarse.
  const corrected = await confirm({
    revisionId: inspected.body.revisionId,
    confirmedByHuman: true,
    requestId,
    rows: [row({ rowNumber: 1, supplierId: suppliers[0].id, productId: product.id, quantity: 2, unitCost: 10 })],
  });
  assert.equal(corrected.status, 200, corrected.text);
  assert.equal(await Quote.countDocuments({ requestId }), 1);
});

test('carrera con el cierre: una importación pausada no se guarda después de cerrar la solicitud', async t => {
  if (skip(t)) return;
  const { requestId, product, supplier } = await seed({ quantity: 10 });
  // La selección legacy ahora exige que la cotización cubra toda la solicitud;
  // el baseline debe ser completo para que el cierre sea válido por esa vía.
  const baseline = await request(app).post(`/api/quote-requests/${requestId}/offers`).send({
    supplierId: supplier.id,
    items: [{ productId: product.id, quantity: 10, unitCost: 10 }],
    extraCharges: 0,
    deliveryDays: 1,
    paymentTerms: 'Contado',
    sourceChannel: 'correo',
  });
  assert.equal(baseline.status, 201, baseline.text);

  const filename = `race-${oid()}.csv`;
  const inspected = await inspect(buildCsv([['producto'], ['Carrera']]), filename, 'text/csv');
  assert.equal(inspected.status, 200, inspected.text);

  let release!: () => void;
  let arrived!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const reached = new Promise<void>(resolve => { arrived = resolve; });
  const pending = confirmImportRevision({
    revisionId: inspected.body.revisionId,
    confirmedByHuman: true,
    requestId,
    rows: [row({ supplierId: supplier.id, productId: product.id, quantity: 5, unitCost: 5 })],
  }, {
    beforeConfirmWrite: async () => {
      arrived();
      await gate;
    },
  });

  await reached;
  const closed = await request(app).post(`/api/quote-requests/${requestId}/selection`).send({ quoteId: baseline.body._id });
  assert.equal(closed.status, 200, closed.text);
  release();

  await assert.rejects(pending, (error: unknown) => {
    assert.equal((error as { status?: number }).status, 409);
    return true;
  });
  assert.equal(await Quote.countDocuments({ requestId }), 1, 'solo queda la oferta previa al cierre');
  const revision = await ImportRevision.findOne({ fileName: filename });
  assert.equal(revision?.status, 'pending', 'la importación abortada no se marca como confirmada');
  const requestAfter = await QuoteRequest.findById(requestId).lean();
  assert.equal(requestAfter?.status, 'closed');
});

test('referencias válidas inexistentes responden 404 y no dejan escrituras', async t => {
  if (skip(t)) return;
  const { requestId, product, supplier } = await seed({ quantity: 10 });
  const inspected = await inspect(buildCsv([['producto'], ['Referencias']]), `refs-${oid()}.csv`, 'text/csv');
  const missingSupplier = await confirm({
    revisionId: inspected.body.revisionId,
    confirmedByHuman: true,
    requestId,
    rows: [row({ supplierId: oid(), productId: product.id, quantity: 1, unitCost: 10 })],
  });
  assert.equal(missingSupplier.status, 404, missingSupplier.text);
  assert.match(missingSupplier.body.error, /Proveedor/);
  assert.equal(await Quote.countDocuments({ requestId }), 0);

  const missingProduct = await confirm({
    revisionId: inspected.body.revisionId,
    confirmedByHuman: true,
    requestId,
    rows: [row({ supplierId: supplier.id, productId: oid(), quantity: 1, unitCost: 10 })],
  });
  assert.equal(missingProduct.status, 404, missingProduct.text);
  assert.match(missingProduct.body.error, /Producto/);
  assert.equal(await Quote.countDocuments({ requestId }), 0);

  // La revisión sigue pendiente y puede confirmarse con referencias reales.
  const corrected = await confirm({
    revisionId: inspected.body.revisionId,
    confirmedByHuman: true,
    requestId,
    rows: [row({ supplierId: supplier.id, productId: product.id, quantity: 1, unitCost: 10 })],
  });
  assert.equal(corrected.status, 200, corrected.text);
  assert.equal(await Quote.countDocuments({ requestId }), 1);
});

test('dos proveedores ofrecen el mismo producto nuevo: requestedQuantity 6 no se convierte en 5 + 3', async t => {
  if (skip(t)) return;
  const { requestId, department, suppliers } = await seed({ quantity: 10, supplierCount: 2 });
  const inspected = await inspect(buildCsv([['producto'], ['Producto compartido']]), `shared-new-${oid()}.csv`, 'text/csv');
  assert.equal(inspected.status, 200, inspected.text);

  const newName = `Tornillo compartido ${oid()}`;
  const product = { kind: 'new', name: newName, unit: 'pieza', departmentId: department.id, create: true };
  const confirmed = await confirm({
    revisionId: inspected.body.revisionId,
    confirmedByHuman: true,
    requestId,
    rows: [
      row({ rowNumber: 1, supplierId: suppliers[0].id, product, quantity: 5, requestedQuantity: 6, unitCost: 10, note: 'Proveedor A' }),
      row({ rowNumber: 2, supplierId: suppliers[1].id, product, quantity: 3, requestedQuantity: 6, unitCost: 11, note: 'Proveedor B' }),
    ],
  });
  assert.equal(confirmed.status, 200, confirmed.text);
  assert.equal(confirmed.body.offers.length, 2);
  assert.equal(confirmed.body.createdProducts.length, 1, 'el producto nuevo se crea una sola vez');
  assert.equal(confirmed.body.requestedProducts.length, 1);
  assert.equal(confirmed.body.requestedProducts[0].requestedQuantity, 6);
  assert.equal(confirmed.body.requestedProducts[0].addedToRequest, true);

  const createdId = confirmed.body.createdProducts[0].id;
  const requestAfter = await QuoteRequest.findById(requestId).lean();
  const requestedItems = requestAfter?.items.filter(item => String(item.productId) === createdId) ?? [];
  assert.equal(requestedItems.length, 1);
  assert.equal(requestedItems[0].quantity, 6, 'la solicitud usa requestedQuantity, no la suma 5 + 3');

  const quotes = await Quote.find({ requestId, 'items.productId': createdId }).lean();
  assert.equal(quotes.length, 2, 'cada proveedor conserva su oferta independiente');
  const offeredQuantities = quotes.flatMap(quote => quote.items.map(item => item.quantity)).sort((a, b) => a - b);
  assert.deepEqual(offeredQuantities, [3, 5]);
  const notes = quotes.flatMap(quote => quote.items.map(item => item.note)).sort();
  assert.deepEqual(notes, ['Proveedor A', 'Proveedor B'], 'las notas recibidas no se descartan');

  const history = await request(app).get(`/api/products/${createdId}/quote-history`);
  assert.equal(history.status, 200, history.text);
  assert.deepEqual(history.body.history.map((entry: { note: string }) => entry.note).sort(), ['Proveedor A', 'Proveedor B']);
  assert.equal(await CatalogCreationLock.countDocuments({ productId: createdId }), 1, 'el candado aditivo apunta al producto creado');
});


test('requestedQuantity contradictoria o faltante: 400 sin guardar y revisión reutilizable', async t => {
  if (skip(t)) return;
  const { requestId, department, suppliers } = await seed({ quantity: 10, supplierCount: 2 });
  const filename = `requested-${oid()}.csv`;
  const inspected = await inspect(buildCsv([['producto'], ['Contradicción']]), filename, 'text/csv');
  const beforeRequest = await QuoteRequest.findById(requestId).lean();
  const beforeProducts = await Product.countDocuments();
  const newName = `Producto contradictorio ${oid()}`;
  const product = { kind: 'new', name: newName, unit: 'pieza', departmentId: department.id, create: true };

  const contradictory = await confirm({
    revisionId: inspected.body.revisionId,
    confirmedByHuman: true,
    requestId,
    rows: [
      row({ rowNumber: 1, supplierId: suppliers[0].id, product, quantity: 5, requestedQuantity: 6, unitCost: 10 }),
      row({ rowNumber: 2, supplierId: suppliers[1].id, product, quantity: 3, requestedQuantity: 7, unitCost: 10 }),
    ],
  });
  assert.equal(contradictory.status, 400, contradictory.text);
  assert.match(contradictory.body.error, /única por producto/);
  assert.equal(await Product.countDocuments(), beforeProducts);
  assert.equal(await Product.countDocuments({ name: newName }), 0);
  assert.equal(await Quote.countDocuments({ requestId }), 0);
  const afterContradiction = await QuoteRequest.findById(requestId).lean();
  assert.equal(afterContradiction?.items.length, beforeRequest?.items.length);
  assert.equal((await ImportRevision.findOne({ fileName: filename }).lean())?.status, 'pending');

  const missingRow = row({ supplierId: suppliers[0].id, product, quantity: 5, unitCost: 10 });
  delete (missingRow as { requestedQuantity?: number }).requestedQuantity;
  const missing = await confirm({
    revisionId: inspected.body.revisionId,
    confirmedByHuman: true,
    requestId,
    rows: [missingRow],
  });
  assert.equal(missing.status, 400, missing.text);
  assert.match(missing.body.error, /requestedQuantity/);
  assert.equal(await Product.countDocuments({ name: newName }), 0);
  assert.equal(await Quote.countDocuments({ requestId }), 0);
  const afterMissing = await QuoteRequest.findById(requestId).lean();
  assert.equal(afterMissing?.items.length, beforeRequest?.items.length);
});


test('producto existente fuera de la solicitud: exige associateToRequest y requestedQuantity', async t => {
  if (skip(t)) return;
  const { requestId, department, product: inRequest, supplier } = await seed({ quantity: 10 });
  const outside = await Product.create({
    name: `Producto fuera ${oid()}`,
    unit: 'pieza',
    departmentId: department._id,
  });
  const inspected = await inspect(buildCsv([['producto'], ['Fuera de solicitud']]), `outside-${oid()}.csv`, 'text/csv');
  const beforeItems = (await QuoteRequest.findById(requestId).lean())?.items.length ?? 0;

  const withoutDecision = await confirm({
    revisionId: inspected.body.revisionId,
    confirmedByHuman: true,
    requestId,
    rows: [row({ supplierId: supplier.id, productId: outside.id, quantity: 5, requestedQuantity: 7, unitCost: 10 })],
  });
  assert.equal(withoutDecision.status, 400, withoutDecision.text);
  assert.match(withoutDecision.body.error, /associateToRequest/);
  assert.equal(await Quote.countDocuments({ requestId }), 0);
  assert.equal((await QuoteRequest.findById(requestId).lean())?.items.length, beforeItems);

  const mismatch = await confirm({
    revisionId: inspected.body.revisionId,
    confirmedByHuman: true,
    requestId,
    rows: [row({ supplierId: supplier.id, productId: inRequest.id, quantity: 5, requestedQuantity: 9, unitCost: 10 })],
  });
  assert.equal(mismatch.status, 409, mismatch.text);
  assert.match(mismatch.body.error, /no coincide/);
  assert.equal(await Quote.countDocuments({ requestId }), 0);

  const associated = await confirm({
    revisionId: inspected.body.revisionId,
    confirmedByHuman: true,
    requestId,
    rows: [row({
      supplierId: supplier.id,
      product: { kind: 'existing', productId: outside.id, associateToRequest: true },
      quantity: 5,
      requestedQuantity: 7,
      unitCost: 10,
    })],
  });
  assert.equal(associated.status, 200, associated.text);
  assert.equal(associated.body.requestedProducts[0].addedToRequest, true);
  const afterAssociation = await QuoteRequest.findById(requestId).lean();
  const added = afterAssociation?.items.find(item => String(item.productId) === outside.id);
  assert.equal(added?.quantity, 7, 'se agrega la cantidad solicitada explícita, no la ofrecida');
  assert.equal(afterAssociation?.items.length, beforeItems + 1);
  const quote = await Quote.findById(associated.body.offers[0].id).lean();
  assert.equal(quote?.items[0].quantity, 5, 'la oferta conserva su cantidad independiente');
});


test('rollback: un producto nuevo y su partida no quedan si otra oferta falla', async t => {
  if (skip(t)) return;
  const { requestId, department, product, suppliers } = await seed({ quantity: 10, supplierCount: 2 });
  const filename = `rollback-${oid()}.csv`;
  const inspected = await inspect(buildCsv([['producto'], ['Rollback']]), filename, 'text/csv');
  const beforeProducts = await Product.countDocuments();
  const beforeItems = (await QuoteRequest.findById(requestId).lean())?.items.length ?? 0;
  const newName = `Producto rollback ${oid()}`;

  const failed = await confirm({
    revisionId: inspected.body.revisionId,
    confirmedByHuman: true,
    requestId,
    rows: [
      row({
        rowNumber: 1,
        supplierId: suppliers[0].id,
        product: { kind: 'new', name: newName, unit: 'pieza', departmentId: department.id, create: true },
        quantity: 2,
        requestedQuantity: 2,
        unitCost: 10,
      }),
      // La cantidad ofrecida excede la solicitada: aborta toda la transacción.
      row({ rowNumber: 2, supplierId: suppliers[1].id, productId: product.id, quantity: 11, requestedQuantity: 10, unitCost: 10 }),
    ],
  });
  assert.equal(failed.status, 409, failed.text);
  assert.match(failed.body.error, /excede/);
  assert.equal(await Product.countDocuments(), beforeProducts);
  assert.equal(await Product.countDocuments({ name: newName }), 0);
  assert.equal(await Quote.countDocuments({ requestId }), 0);
  assert.equal((await QuoteRequest.findById(requestId).lean())?.items.length, beforeItems);
  assert.equal((await ImportRevision.findOne({ fileName: filename }).lean())?.status, 'pending');
});

test('omisión: un producto nuevo con create:false no se crea ni se agrega a la solicitud', async t => {
  if (skip(t)) return;
  const { requestId, department, supplier } = await seed({ quantity: 10 });
  const filename = `omitted-${oid()}.csv`;
  const inspected = await inspect(buildCsv([['producto'], ['Producto omitido']]), filename, 'text/csv');
  const beforeItems = (await QuoteRequest.findById(requestId).lean())?.items.length ?? 0;
  const beforeProducts = await Product.countDocuments();
  const newName = `Producto omitido ${oid()}`;

  const omitted = await confirm({
    revisionId: inspected.body.revisionId,
    confirmedByHuman: true,
    requestId,
    rows: [row({
      supplierId: supplier.id,
      product: { kind: 'new', name: newName, unit: 'pieza', departmentId: department.id, create: false },
      quantity: 2,
      requestedQuantity: 2,
      unitCost: 10,
    })],
  });
  // No hay ofertas incluidas: se rechaza explícitamente y no se escribe nada.
  assert.equal(omitted.status, 400, omitted.text);
  assert.match(omitted.body.error, /No hay ofertas/);
  assert.equal(await Product.countDocuments({ name: newName }), 0);
  assert.equal(await Product.countDocuments(), beforeProducts);
  assert.equal((await QuoteRequest.findById(requestId).lean())?.items.length, beforeItems);
  assert.equal(await Quote.countDocuments({ requestId }), 0);
  assert.equal((await ImportRevision.findOne({ fileName: filename }).lean())?.status, 'pending');
});


test('carrera con cierre: no se agrega producto nuevo ni oferta a una solicitud cerrada', async t => {
  if (skip(t)) return;
  const { requestId, department, product, supplier } = await seed({ quantity: 10 });
  // La selección legacy exige que la cotización cubra toda la solicitud; la
  // compra parcial se cierra por el borrador. La carrera con el cierre se
  // conserva igual: el cierre debe ganar y la importación abortar.
  const baseline = await request(app).post(`/api/quote-requests/${requestId}/offers`).send({
    supplierId: supplier.id,
    items: [{ productId: product.id, quantity: 10, unitCost: 10 }],
    extraCharges: 0,
    deliveryDays: 1,
    paymentTerms: 'Contado',
    sourceChannel: 'correo',
  });
  assert.equal(baseline.status, 201, baseline.text);
  const beforeItems = (await QuoteRequest.findById(requestId).lean())?.items.length ?? 0;

  const filename = `race-new-${oid()}.csv`;
  const inspected = await inspect(buildCsv([['producto'], ['Carrera producto']]), filename, 'text/csv');
  assert.equal(inspected.status, 200, inspected.text);
  const newName = `Producto carrera ${oid()}`;

  let release!: () => void;
  let arrived!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const reached = new Promise<void>(resolve => { arrived = resolve; });
  const pending = confirmImportRevision({
    revisionId: inspected.body.revisionId,
    confirmedByHuman: true,
    requestId,
    rows: [row({
      supplierId: supplier.id,
      product: { kind: 'new', name: newName, unit: 'pieza', departmentId: department.id, create: true },
      quantity: 3,
      requestedQuantity: 3,
      unitCost: 10,
    })],
  }, {
    beforeConfirmWrite: async () => {
      arrived();
      await gate;
    },
  });

  await reached;
  const closed = await request(app).post(`/api/quote-requests/${requestId}/selection`).send({ quoteId: baseline.body._id });
  assert.equal(closed.status, 200, closed.text);
  release();

  await assert.rejects(pending, (error: unknown) => {
    assert.equal((error as { status?: number }).status, 409);
    return true;
  });
  assert.equal(await Product.countDocuments({ name: newName }), 0, 'no se crea producto tras el cierre');
  assert.equal((await QuoteRequest.findById(requestId).lean())?.items.length, beforeItems, 'no se agrega la partida tras el cierre');
  assert.equal(await Quote.countDocuments({ requestId }), 1, 'solo queda la oferta previa al cierre');
  assert.equal((await ImportRevision.findOne({ fileName: filename }).lean())?.status, 'pending');
});


test('dos importaciones simultáneas del mismo producto nuevo en solicitudes distintas no duplican el catálogo', async t => {
  if (skip(t)) return;
  const first = await seed({ quantity: 10 });
  const secondRequest = await QuoteRequest.create({
    title: `Compra simultánea ${oid()}`,
    items: [{ productId: first.product._id, quantity: 10 }],
  });
  const newName = `Producto concurrente ${oid()}`;
  const productSpec = { kind: 'new', name: newName, unit: 'pieza', departmentId: first.department.id, create: true };
  const firstFile = `concurrent-a-${oid()}.csv`;
  const secondFile = `concurrent-b-${oid()}.csv`;
  const firstInspection = await inspect(buildCsv([['producto'], ['Concurrente A']]), firstFile, 'text/csv');
  const secondInspection = await inspect(buildCsv([['producto'], ['Concurrente B']]), secondFile, 'text/csv');
  assert.equal(firstInspection.status, 200, firstInspection.text);
  assert.equal(secondInspection.status, 200, secondInspection.text);

  let arrived = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const barrier = async () => {
    arrived += 1;
    if (arrived === 2) release();
    await gate;
  };

  const results = await Promise.allSettled([
    confirmImportRevision({
      revisionId: firstInspection.body.revisionId,
      confirmedByHuman: true,
      requestId: first.requestId,
      rows: [row({ supplierId: first.supplier.id, product: productSpec, quantity: 4, requestedQuantity: 4, unitCost: 10 })],
    }, { beforeConfirmWrite: barrier }),
    confirmImportRevision({
      revisionId: secondInspection.body.revisionId,
      confirmedByHuman: true,
      requestId: secondRequest.id,
      rows: [row({ supplierId: first.supplier.id, product: productSpec, quantity: 4, requestedQuantity: 4, unitCost: 10 })],
    }, { beforeConfirmWrite: barrier }),
  ]);

  const fulfilled = results.filter(result => result.status === 'fulfilled');
  const rejected = results.filter(result => result.status === 'rejected');
  assert.equal(fulfilled.length, 1, JSON.stringify(results));
  assert.equal(rejected.length, 1, JSON.stringify(results));
  assert.equal((rejected[0] as PromiseRejectedResult).reason.status, 409);
  assert.match((rejected[0] as PromiseRejectedResult).reason.message, /otra importación|concurrente|existe un producto/i);

  const products = await Product.find({ name: newName }).lean();
  assert.equal(products.length, 1, 'solo existe un producto de catálogo');
  const createdId = String(products[0]._id);
  assert.equal(await CatalogCreationLock.countDocuments({ productId: createdId }), 1);

  const winner = (fulfilled[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof confirmImportRevision>>>).value;
  const losingRequestId = winner.requestId === first.requestId ? secondRequest.id : first.requestId;
  const winnerRequest = await QuoteRequest.findById(winner.requestId).lean();
  const losingRequest = await QuoteRequest.findById(losingRequestId).lean();
  assert.equal(winnerRequest?.items.filter(item => String(item.productId) === createdId).length, 1);
  assert.equal(winnerRequest?.items.find(item => String(item.productId) === createdId)?.quantity, 4);
  assert.equal(losingRequest?.items.filter(item => String(item.productId) === createdId).length, 0);
  assert.equal(await Quote.countDocuments({ 'items.productId': createdId }), 1);

  const losingRevision = winner.requestId === first.requestId
    ? await ImportRevision.findOne({ fileName: secondFile }).lean()
    : await ImportRevision.findOne({ fileName: firstFile }).lean();
  assert.equal(losingRevision?.status, 'pending', 'la importación perdedora no deja escrituras ni se marca confirmada');
});

test('producto existente en la solicitud: dos proveedores con cantidades 5 y 3 mantienen requestedQuantity 6', async t => {
  if (skip(t)) return;
  const { requestId, product, suppliers } = await seed({ quantity: 6, supplierCount: 2 });
  const inspected = await inspect(buildCsv([['producto'], ['Existente compartido']]), `shared-existing-${oid()}.csv`, 'text/csv');
  const beforeItems = await QuoteRequest.findById(requestId).lean();

  const confirmed = await confirm({
    revisionId: inspected.body.revisionId,
    confirmedByHuman: true,
    requestId,
    rows: [
      row({ rowNumber: 1, supplierId: suppliers[0].id, productId: product.id, quantity: 5, requestedQuantity: 6, unitCost: 10 }),
      row({ rowNumber: 2, supplierId: suppliers[1].id, productId: product.id, quantity: 3, requestedQuantity: 6, unitCost: 11 }),
    ],
  });
  assert.equal(confirmed.status, 200, confirmed.text);
  assert.equal(confirmed.body.offers.length, 2);
  assert.equal(confirmed.body.requestedProducts.length, 1);
  assert.equal(confirmed.body.requestedProducts[0].requestedQuantity, 6);
  assert.equal(confirmed.body.requestedProducts[0].addedToRequest, false);

  const requestAfter = await QuoteRequest.findById(requestId).lean();
  assert.equal(requestAfter?.items.length, beforeItems?.items.length, 'un producto ya presente no se agrega otra vez');
  const requested = requestAfter?.items.find(item => String(item.productId) === product.id);
  assert.equal(requested?.quantity, 6, 'no se reemplaza por 5 + 3');
  const quotes = await Quote.find({ requestId, 'items.productId': product.id }).lean();
  assert.equal(quotes.length, 2);
  assert.deepEqual(quotes.flatMap(quote => quote.items.map(item => item.quantity)).sort((a, b) => a - b), [3, 5]);
});
