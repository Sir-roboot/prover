import test, { after, before, TestContext } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import { extractOfferFile, ImportFormatError } from '../src/imports/extract';
import { editableDraft, confirmHumanReview, appendOfferHistory, comparisonView, type ConfirmedOffer, type OfferHistoryEntry } from '../src/imports/review';
import { createImportsRouter } from '../src/imports/router';
import { ocrInstallation } from '../src/imports/ocr';
import { buildCsv, buildLatin1Csv, buildPng, buildScannedPdf, buildTablePdf, buildTextPdf, buildXlsx, corruptedPdf, fakeXlsx, oversizePdf } from './helpers/files';
import { supportsTransactions, testMongoUri } from './testMongo';

const dbName = `prover_imports_unit_${process.pid}_${Date.now()}`;
let connected = false;
let transactions = false;

before(async () => {
  try {
    await mongoose.connect(testMongoUri(dbName), { serverSelectionTimeoutMS: 2000 });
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

const skipWithoutDb = (t: TestContext) => {
  if (!connected) {
    t.skip('MongoDB de pruebas no disponible (define PROVER_TEST_MONGODB_URI)');
    return true;
  }
  return false;
};
const skipWithoutTransactions = (t: TestContext) => {
  if (skipWithoutDb(t)) return true;
  if (!transactions) {
    t.skip('La confirmación atómica requiere MongoDB como replica set');
    return true;
  }
  return false;
};

const requestId = '507f1f77bcf86cd799439041';
const supplierId = '507f1f77bcf86cd799439042';
const productId = '507f1f77bcf86cd799439043';
const departmentId = '507f1f77bcf86cd799439044';

function buildImportApp() {
  const app = express();
  app.use('/api/imports', createImportsRouter());
  return app;
}

test('CSV: separa filas sin asumir encabezado y no persiste', async () => {
  const bytes = buildCsv([['producto', 'costo', 'cantidad'], ['Café 1 kg', '120.50', '3']]);
  const extraction = await extractOfferFile({ fileName: 'cotizacion.csv', buffer: bytes });
  assert.equal(extraction.format, 'csv');
  assert.deepEqual(extraction.rows, [['producto', 'costo', 'cantidad'], ['Café 1 kg', '120.50', '3']]);
  assert.equal(extraction.headerAssumption, 'none');
  assert.equal(extraction.persisted, false);
  assert.equal(extraction.catalogModified, false);
  assert.equal(extraction.requiresOcr, false);
  assert.equal(extraction.editableReviewRequired, true);
  assert.equal(extraction.humanConfirmationRequired, true);
});

test('CSV: detecta punto y coma y codificación Windows-1252', async () => {
  const bytes = buildLatin1Csv('producto;costo\r\nCafé;12,50\r\n');
  const extraction = await extractOfferFile({ fileName: 'latino.csv', buffer: bytes });
  assert.equal(extraction.format, 'csv');
  assert.equal(extraction.rows[1][0], 'Café');
  assert.ok(extraction.warnings.some(warning => /windows-1252/.test(warning)));
});

test('CSV: rechaza columnas inconsistentes con mensaje de formato', async () => {
  const bytes = buildCsv([['a', 'b'], ['1']], ',');
  await assert.rejects(() => extractOfferFile({ fileName: 'roto.csv', buffer: bytes }), (error: unknown) =>
    error instanceof ImportFormatError && /CSV inválido/.test(error.message));
});

test('XLSX: usa ExcelJS y devuelve la primera hoja editable', async () => {
  const bytes = await buildXlsx([['producto', 'costo'], ['Café 1 kg', 120.5]]);
  const extraction = await extractOfferFile({ fileName: 'cotizacion.xlsx', buffer: bytes });
  assert.equal(extraction.format, 'xlsx');
  assert.equal(extraction.sheetName, 'Cotización');
  assert.deepEqual(extraction.rows, [['producto', 'costo'], ['Café 1 kg', '120.5']]);
  assert.ok(extraction.warnings.some(warning => /primera hoja/i.test(warning)));
  assert.equal(extraction.persisted, false);
});

test('XLSX: rechaza un libro corrupto', async () => {
  await assert.rejects(() => extractOfferFile({ fileName: 'roto.xlsx', buffer: fakeXlsx() }), (error: unknown) =>
    error instanceof ImportFormatError && /XLSX inválido/.test(error.message));
});

test('PDF de texto: extrae la capa real y detecta una tabla simple', async () => {
  const bytes = await buildTablePdf([
    ['Producto', 'Costo', 'Cantidad'],
    ['Café 1 kg', '120.50', '3'],
    ['Azúcar 1 kg', '35.00', '2'],
  ]);
  const extraction = await extractOfferFile({ fileName: 'cotizacion.pdf', buffer: bytes });
  assert.equal(extraction.format, 'pdf-text');
  assert.equal(extraction.requiresOcr, false);
  assert.equal(extraction.pagesRead, 1);
  assert.match(extraction.text ?? '', /Café 1 kg/);
  assert.ok(extraction.rows.length >= 2, JSON.stringify(extraction.rows));
  assert.ok(extraction.rows.some(row => row.join(' ').includes('120.50')));
  assert.ok(extraction.rows.every(row => row.length === 3), JSON.stringify(extraction.rows));
});

test('PDF de texto sin tabla: conserva el texto para captura manual', async () => {
  const bytes = await buildTextPdf(['Cotización 001', 'Producto  Costo', 'Café 1 kg  120.50']);
  const extraction = await extractOfferFile({ fileName: 'cotizacion.pdf', buffer: bytes });
  assert.equal(extraction.format, 'pdf-text');
  assert.match(extraction.text ?? '', /Cotización 001/);
});

test('PDF dañado: informa formato inválido sin inventar texto', async () => {
  await assert.rejects(() => extractOfferFile({ fileName: 'roto.pdf', buffer: corruptedPdf() }), (error: unknown) =>
    error instanceof ImportFormatError && /PDF inválido/.test(error.message));
});

test('PDF escaneado con OCR desactivado: queda para captura manual', async () => {
  const bytes = await buildScannedPdf(['Cotización escaneada 456', 'Costo 78.90']);
  const extraction = await extractOfferFile({ fileName: 'escaneado.pdf', buffer: bytes }, { ocr: 'off' });
  assert.equal(extraction.format, 'pdf-scanned');
  assert.equal(extraction.requiresOcr, true);
  assert.equal(extraction.ocr.applied, false);
  assert.deepEqual(extraction.rows, []);
  assert.ok(extraction.limitations.some(item => /OCR desactivado/.test(item)));
});

test('imagen con OCR desactivado: no simula lectura', async () => {
  const extraction = await extractOfferFile({ fileName: 'foto.png', buffer: buildPng(['Cotización 789']) }, { ocr: 'off' });
  assert.equal(extraction.format, 'image');
  assert.equal(extraction.requiresOcr, true);
  assert.equal(extraction.ocr.applied, false);
  assert.equal(extraction.text, null);
  assert.ok(extraction.limitations.some(item => /OCR desactivado/.test(item)));
});

test('rechaza .xls/OLE, binarios desconocidos, vacíos y mayores a 5 MB', async () => {
  const ole = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
  await assert.rejects(() => extractOfferFile({ fileName: 'viejo.xls', buffer: ole }), (error: unknown) =>
    error instanceof ImportFormatError && /\.xls/.test(error.message));
  await assert.rejects(() => extractOfferFile({ fileName: 'raro.bin', buffer: Buffer.from([0x00, 0x01, 0x02, 0x03]) }), (error: unknown) =>
    error instanceof ImportFormatError && /Formato no soportado/.test(error.message));
  await assert.rejects(() => extractOfferFile({ fileName: 'vacio.csv', buffer: Buffer.alloc(0) }), /vacío/);
  await assert.rejects(() => extractOfferFile({ fileName: 'grande.pdf', buffer: oversizePdf() }), /5 MB/);
});

test('la vista editable no adivina proveedor, producto ni precios', async () => {
  const extraction = await extractOfferFile({ fileName: 'cotizacion.csv', buffer: buildCsv([['Café', '1', '120.50']]) });
  const draft = editableDraft(extraction);
  assert.equal(draft.editable, true);
  assert.equal(draft.persisted, false);
  assert.equal(draft.rows.length, 1);
  assert.deepEqual(draft.rows[0].cells, ['Café', '1', '120.50']);
  assert.equal(draft.rows[0].include, false);
  assert.equal(draft.rows[0].supplierId, '');
  assert.equal(draft.rows[0].product, null);
  assert.equal(draft.rows[0].quantity, null);
  assert.equal(draft.rows[0].requestedQuantity, null);
  assert.equal(draft.rows[0].unitCost, null);
  assert.ok(draft.instructions.length > 0);
});

const baseRow = (overrides: Record<string, unknown> = {}) => ({
  rowNumber: 1,
  include: true,
  supplierId,
  product: { kind: 'existing' as const, productId },
  quantity: 2,
  requestedQuantity: 2,
  unitCost: 10.25,
  deliveryDays: 3,
  paymentTerms: 'Contado',
  sourceChannel: 'correo',
  extraCharges: 5,
  ...overrides,
});

test('confirmación: exige bandera humana y una fecha de carga válida del servidor', () => {
  assert.throws(() => confirmHumanReview({ requestId, rows: [baseRow()] } as never, new Date()), /confirmación humana/);
  assert.throws(() => confirmHumanReview({ confirmedByHuman: true, requestId, rows: [baseRow()] }, new Date('ayer')), /fecha de carga válida/);
});

test('confirmación: calcula total con la fecha del servidor y producto existente', async () => {
  const serverDate = new Date('2026-11-20T16:00:00.000Z');
  const result = confirmHumanReview({ confirmedByHuman: true, requestId, rows: [baseRow(), baseRow({ rowNumber: 2, product: { kind: 'existing', productId: '507f1f77bcf86cd799439099' }, quantity: 1, unitCost: 4, extraCharges: 0 })] }, serverDate);
  assert.equal(result.offers.length, 1);
  assert.equal(result.offers[0].uploadedAt, '2026-11-20T16:00:00.000Z');
  assert.equal(result.offers[0].total, 29.5);
  assert.equal(result.offers[0].extraCharges, 5);
  assert.equal(result.offers[0].deliveryDays, 3);
  assert.equal(result.offers[0].paymentTerms, 'Contado');
  assert.equal(result.offers[0].sourceChannel, 'correo');
  assert.deepEqual(result.omitted, []);
  assert.deepEqual(result.pendingProducts, []);
  assert.equal(result.offers[0].confirmedByHuman, true);
});

test('confirmación: omite filas no confirmadas y productos nuevos sin decisión explícita', async () => {
  const result = confirmHumanReview({
    confirmedByHuman: true,
    requestId,
    rows: [
      baseRow({ include: false }),
      baseRow({ rowNumber: 2, product: { kind: 'new', name: 'Producto nuevo', unit: 'pieza', departmentId, create: false } }),
    ],
  }, new Date('2026-11-20T10:00:00Z'));
  assert.deepEqual(result.offers, []);
  assert.deepEqual(result.pendingProducts, []);
  assert.equal(result.omitted.length, 2);
  assert.match(result.omitted[0].reason, /no confirmó/);
  assert.match(result.omitted[1].reason, /decisión explícita/);
});

test('confirmación: una fila incluida inválida no se omite en silencio', () => {
  assert.throws(
    () => confirmHumanReview({ confirmedByHuman: true, requestId, rows: [baseRow({ quantity: undefined })] }, new Date()),
    /Fila 1/,
  );
  assert.throws(
    () => confirmHumanReview({ confirmedByHuman: true, requestId, rows: [baseRow({ product: undefined })] }, new Date()),
    /falta la decisión de producto/,
  );
});

test('confirmación: producto nuevo solo se lista como pendiente con create=true', async () => {
  const result = confirmHumanReview({
    confirmedByHuman: true,
    requestId,
    rows: [baseRow({ product: { kind: 'new', name: 'Producto nuevo', unit: 'pieza', departmentId, create: true } })],
  }, new Date('2026-11-20T10:00:00Z'));
  assert.equal(result.offers.length, 1);
  assert.equal(result.offers[0].requiresProductCreation, true);
  assert.equal(result.pendingProducts.length, 1);
  assert.equal(result.pendingProducts[0].tempId, 'row-1');
  assert.deepEqual(result.offers[0].items[0].product, { kind: 'new', tempId: 'row-1', name: 'Producto nuevo' });
});

test('confirmación: requestedQuantity es única por producto y no suma ofertas de dos proveedores', () => {
  const newProduct = { kind: 'new' as const, name: 'Tornillo', unit: 'pieza', departmentId, create: true };
  const result = confirmHumanReview({
    confirmedByHuman: true,
    requestId,
    rows: [
      baseRow({ rowNumber: 1, supplierId, product: newProduct, quantity: 5, requestedQuantity: 6 }),
      baseRow({ rowNumber: 2, supplierId: '507f1f77bcf86cd799439099', product: newProduct, quantity: 3, requestedQuantity: 6 }),
    ],
  }, new Date('2026-11-20T10:00:00Z'));
  assert.equal(result.offers.length, 2);
  assert.equal(result.pendingProducts.length, 1, 'el producto nuevo se crea una sola vez');
  assert.equal(result.requestedProducts.length, 1, 'una sola cantidad solicitada por producto');
  assert.equal(result.requestedProducts[0].requestedQuantity, 6, 'no se suma 5 + 3');
  const offered = result.offers.flatMap(offer => offer.items.map(item => item.quantity)).sort((a, b) => a - b);
  assert.deepEqual(offered, [3, 5], 'las cantidades ofrecidas se conservan independientes');
});

test('confirmación: rechaza requestedQuantity contradictoria o faltante sin inventar cantidades', () => {
  const newProduct = { kind: 'new' as const, name: 'Tornillo', unit: 'pieza', departmentId, create: true };
  assert.throws(
    () => confirmHumanReview({
      confirmedByHuman: true,
      requestId,
      rows: [
        baseRow({ rowNumber: 1, supplierId, product: newProduct, quantity: 5, requestedQuantity: 6 }),
        baseRow({ rowNumber: 2, supplierId: '507f1f77bcf86cd799439099', product: newProduct, quantity: 3, requestedQuantity: 7 }),
      ],
    }, new Date()),
    /única por producto/,
  );
  assert.throws(
    () => confirmHumanReview({ confirmedByHuman: true, requestId, rows: [baseRow({ requestedQuantity: undefined })] }, new Date()),
    /requestedQuantity/,
  );
  assert.throws(
    () => confirmHumanReview({ confirmedByHuman: true, requestId, rows: [baseRow({ requestedQuantity: 0 })] }, new Date()),
    /requestedQuantity/,
  );
});

test('confirmación: conserva la nota con la partida y rechaza notas que no puede guardar', () => {
  const result = confirmHumanReview({
    confirmedByHuman: true,
    requestId,
    rows: [baseRow({ note: '  Revisar empaque contra factura  ' })],
  }, new Date('2026-11-20T10:00:00Z'));
  assert.equal(result.offers[0].items[0].note, 'Revisar empaque contra factura');

  assert.throws(
    () => confirmHumanReview({ confirmedByHuman: true, requestId, rows: [baseRow({ note: 'x'.repeat(501) })] }, new Date()),
    /nota supera 500/,
  );
  assert.throws(
    () => confirmHumanReview({ confirmedByHuman: true, requestId, rows: [baseRow({ note: 42 })] }, new Date()),
    /nota debe ser texto/,
  );

  const omitted = confirmHumanReview({
    confirmedByHuman: true,
    requestId,
    rows: [baseRow({ include: false, note: 'No se cotizó' })],
  }, new Date());
  assert.equal(omitted.omitted[0].note, 'No se cotizó');
});

test('confirmación: marca la asociación explícita de un producto existente fuera de la solicitud', () => {
  const result = confirmHumanReview({
    confirmedByHuman: true,
    requestId,
    rows: [baseRow({
      product: { kind: 'existing', productId, associateToRequest: true },
      requestedQuantity: 4,
    })],
  }, new Date('2026-11-20T10:00:00Z'));
  assert.equal(result.requestedProducts.length, 1);
  assert.equal(result.requestedProducts[0].associateToRequest, true);
  assert.equal(result.requestedProducts[0].requestedQuantity, 4);
});

test('confirmación: rechaza proveedor y producto repetidos en la misma revisión', () => {
  assert.throws(
    () => confirmHumanReview({ confirmedByHuman: true, requestId, rows: [baseRow(), baseRow({ rowNumber: 2 })] }, new Date()),
    /repetidos/,
  );
});

const offer = (uploadedAt: string, total: number, supplier = supplierId): ConfirmedOffer => ({
  supplierId: supplier,
  requestId,
  uploadedAt,
  items: [{ product: { kind: 'existing', productId }, quantity: 1, unitCost: total }],
  extraCharges: 0,
  deliveryDays: 1,
  paymentTerms: 'Contado',
  sourceChannel: 'correo',
  total,
  requiresProductCreation: false,
  confirmedByHuman: true,
});

test('historial: conserva revisiones y compara con la fecha de carga confirmada', async () => {
  const existing: OfferHistoryEntry[] = [];
  const first = appendOfferHistory(existing, [offer('2026-11-18T10:00:00.000Z', 10)]);
  const second = appendOfferHistory(first.history, [offer('2026-11-20T10:00:00.000Z', 12)]);
  assert.equal(second.history.length, 2);
  assert.equal(second.appended[0].revision, 2);
  assert.equal(second.appended[0].supersedesOfferId, first.appended[0].offerId);
  assert.equal(existing.length, 0, 'no muta el historial previo');

  const view = comparisonView(second.history);
  assert.equal(view.offers.length, 1);
  assert.equal(view.offers[0].total, 12);
  assert.equal(view.history.length, 2);
  assert.match(view.note, /fecha real de carga/);
});

test('historial: una revisión con fecha de carga posterior gana aunque llegue antes en el arreglo', async () => {
  const older = offer('2026-11-19T10:00:00.000Z', 20);
  const newer = offer('2026-11-21T10:00:00.000Z', 18);
  const { history } = appendOfferHistory([], [newer, older]);
  const view = comparisonView(history);
  assert.equal(view.offers.length, 1);
  assert.equal(view.offers[0].total, 18);
  assert.deepEqual(view.history.map(entry => entry.total), [20, 18]);
});

test('historial: ordena la comparación por total y conserva un proveedor por revisión vigente', async () => {
  const otherSupplier = '507f1f77bcf86cd799439099';
  const { history } = appendOfferHistory([], [offer('2026-11-20T10:00:00.000Z', 50), offer('2026-11-20T10:00:00.000Z', 30, otherSupplier)]);
  const view = comparisonView(history);
  assert.deepEqual(view.offers.map(entry => entry.total), [30, 50]);
});

test('router: capacidades y disponibilidad real de OCR sin exponer secretos', async () => {
  const app = buildImportApp();
  const response = await request(app).get('/api/imports/capabilities');
  assert.equal(response.status, 200);
  assert.equal(response.body.persistence, true);
  assert.equal(response.body.authentication, false);
  assert.equal(response.body.maxBytes, 5 * 1024 * 1024);
  assert.equal(response.body.formats.length, 5);
  assert.equal(response.body.ocr.available, ocrInstallation().available);
  assert.deepEqual(response.body.ocr.languages, ['spa', 'eng']);
});

test('router: inspecciona un archivo real, registra revisión y devuelve borrador editable', async t => {
  if (skipWithoutDb(t)) return;
  const app = buildImportApp();
  const before = Date.now();
  const response = await request(app)
    .post('/api/imports/inspect')
    .attach('file', buildCsv([['producto', 'costo'], ['Café', '120.50']]), { filename: 'cotizacion.csv', contentType: 'text/csv' });
  assert.equal(response.status, 200);
  assert.equal(response.body.extraction.format, 'csv');
  assert.equal(response.body.extraction.persisted, false);
  assert.equal(response.body.persisted, false);
  assert.equal(response.body.catalogModified, false);
  assert.equal(response.body.revisionStored, true);
  assert.equal(typeof response.body.revisionId, 'string');
  assert.ok(response.body.revisionId.length >= 32);
  const uploadedAt = Date.parse(response.body.uploadedAt);
  assert.ok(uploadedAt >= before && uploadedAt <= Date.now() + 1000, response.body.uploadedAt);
  assert.equal(response.body.draft.rows.length, 2);
  assert.equal(response.body.confirmation.endpoint, 'POST /api/imports/confirm');
  assert.equal(response.body.declaredMime, 'text/csv');
});

test('router: desactiva OCR por consulta y deja la imagen para revisión manual', async t => {
  if (skipWithoutDb(t)) return;
  const app = buildImportApp();
  const response = await request(app)
    .post('/api/imports/inspect?ocr=off')
    .attach('file', buildPng(['Cotización 999']), { filename: 'foto.png', contentType: 'image/png' });
  assert.equal(response.status, 200);
  assert.equal(response.body.extraction.format, 'image');
  assert.equal(response.body.extraction.ocr.applied, false);
  assert.deepEqual(response.body.draft.rows, []);
});

test('router: rechaza archivos ausentes, corruptos o mayores a 5 MB', async t => {
  const app = buildImportApp();
  const missing = await request(app).post('/api/imports/inspect');
  assert.equal(missing.status, 400);
  assert.match(missing.body.error, /Archivo requerido/);

  if (!skipWithoutDb(t)) {
    const corrupt = await request(app)
      .post('/api/imports/inspect')
      .attach('file', corruptedPdf(), { filename: 'roto.pdf', contentType: 'application/pdf' });
    assert.equal(corrupt.status, 400);
    assert.match(corrupt.body.error, /PDF inválido/);
  }

  const oversize = await request(app)
    .post('/api/imports/inspect')
    .attach('file', oversizePdf(), { filename: 'grande.pdf', contentType: 'application/pdf' });
  assert.equal(oversize.status, 400);
  assert.match(oversize.body.error, /5 MB/);
});

test('router: rechaza una fecha de carga enviada por el navegador', async () => {
  const app = buildImportApp();
  const response = await request(app).post('/api/imports/confirm').send({
    confirmedByHuman: true,
    confirmedUploadedAt: '2026-11-20T10:00:00-06:00',
    revisionId: 'a'.repeat(43),
    requestId,
    rows: [baseRow()],
  });
  assert.equal(response.status, 400);
  assert.match(response.body.error, /servidor/);

  const missingFlag = await request(app).post('/api/imports/confirm').send({ revisionId: 'a'.repeat(43), requestId, rows: [baseRow()] });
  assert.equal(missingFlag.status, 400);
  assert.match(missingFlag.body.error, /confirmación humana/);

  const invalidBody = await request(app).post('/api/imports/confirm').send([]);
  assert.equal(invalidBody.status, 400);

  const badRevision = await request(app).post('/api/imports/confirm').send({
    confirmedByHuman: true,
    revisionId: 'no-es-un-token',
    requestId,
    rows: [baseRow()],
  });
  assert.equal(badRevision.status, 400);
});

test('router: una revisión inexistente responde 404 sin escribir ofertas', async t => {
  if (skipWithoutTransactions(t)) return;
  const app = buildImportApp();
  const response = await request(app).post('/api/imports/confirm').send({
    confirmedByHuman: true,
    revisionId: 'A'.repeat(43),
    requestId,
    rows: [baseRow()],
  });
  assert.equal(response.status, 404);
});
