// Prueba de integración de extremo a extremo, solo backend.
//
// Recorre el contrato real montado en `src/app.ts` contra MongoDB réplica
// aislado: importación (CSV/XLSX/PDF/OCR) -> edición JSON -> confirmación
// transaccional -> precios vigentes -> selección parcial entre proveedores ->
// confirmación de cambio de precio -> cierre -> pedidos -> reapertura, además
// de errores 400/404/409, empates, omisiones y carreras.
//
// No hay interfaz web: todo se ejerce por HTTP/JSON con supertest.

import test, { after, before, TestContext } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { Express } from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import mongoose from 'mongoose';
import request from 'supertest';
import { Department, ImportEvidence, ImportRevision, Product, PurchaseOrder, Quote, QuoteRequest, Supplier } from '../src/models';
import { supportsTransactions, testMongoUri } from './testMongo';
import { buildCsv, buildPng, buildTablePdf, buildTextPdf, buildXlsx } from './helpers/files';

// TODO el test usa un directorio temporal exclusivo, creado antes de importar
// `app`. Así una ejecución directa de este archivo nunca lee ni borra el
// `uploads/` del repositorio ni archivos de otras pruebas.
const baseDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'prover-backend-e2e-')));
const uploadDir = path.join(baseDir, 'uploads');
const sentinelName = `centinela-${crypto.randomUUID()}.txt`;
const sentinelBytes = Buffer.from('archivo preexistente que la prueba no debe borrar', 'utf8');
process.env.PROVER_UPLOAD_DIR = uploadDir;
fs.mkdirSync(uploadDir, { recursive: true });
fs.writeFileSync(path.join(uploadDir, sentinelName), sentinelBytes);

const dbName = `prover_backend_e2e_${process.pid}_${Date.now()}`;
let app: Express;
let connected = false;
let transactions = false;

before(async () => {
  // La importación de `app` ocurre aquí, después de fijar PROVER_UPLOAD_DIR.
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
  // Se elimina exclusivamente el directorio creado por esta prueba, después de
  // comprobar que es un hijo directo del directorio temporal del sistema y que
  // `uploads` es su hijo esperado. Nunca se toca `<cwd>/uploads` ni un directorio
  // ajeno aunque el entorno apunte a otra ruta.
  const ownRoot = path.resolve(baseDir);
  const ownUpload = path.resolve(uploadDir);
  const tempRoot = path.resolve(os.tmpdir());
  if (path.dirname(ownRoot) !== tempRoot || !path.basename(ownRoot).startsWith('prover-backend-e2e-')) {
    throw new Error('Se omitió la limpieza: el directorio de la prueba no es el esperado');
  }
  if (ownUpload !== path.join(ownRoot, 'uploads')) {
    throw new Error('Se omitió la limpieza: uploads no pertenece al directorio de la prueba');
  }
  fs.rmSync(ownRoot, { recursive: true, force: true });
});

const skip = (t: TestContext) => {
  if (!connected) {
    t.skip('MongoDB de pruebas no disponible (define PROVER_TEST_MONGODB_URI)');
    return true;
  }
  if (!transactions) {
    t.skip('El flujo de extremo a extremo requiere MongoDB como replica set');
    return true;
  }
  return false;
};

const oid = () => new mongoose.Types.ObjectId().toHexString();
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

type ScenarioOptions = {
  quantities?: number[];
  supplierCount?: number;
};

const seed = async (options: ScenarioOptions = {}) => {
  const token = oid();
  const department = await Department.create({
    name: `E2E ${token}`,
    pricing: { method: 'markup', rate: 0.2, taxes: [{ name: 'IVA', rate: 0.16 }] },
  });
  const quantities = options.quantities ?? [10];
  const products = await Product.create(quantities.map((_, index) => ({
    name: `Producto E2E ${index} ${token}`,
    unit: 'pieza',
    departmentId: department._id,
  })));
  const quoteRequest = await QuoteRequest.create({
    title: `Compra E2E ${token}`,
    items: products.map((product, index) => ({ productId: product._id, quantity: quantities[index] })),
  });
  const suppliers = await Supplier.create(Array.from({ length: options.supplierCount ?? 3 }, (_, index) => ({
    name: `Proveedor E2E ${index} ${token}`,
    contact: `e2e${index}-${token}@example.com`,
    channel: 'correo',
  })));
  return { department, products, requestId: quoteRequest.id, quoteRequest, suppliers };
};

const inspect = (buffer: Buffer, filename: string, contentType: string) =>
  request(app).post('/api/imports/inspect').attach('file', buffer, { filename, contentType });

type ImportRow = {
  rowNumber?: number;
  include?: boolean;
  supplierId: string;
  productId?: string;
  product?: Record<string, unknown>;
  quantity: number;
  /** Cantidad que necesita el comprador; es explícita y única por producto. */
  requestedQuantity: number;
  unitCost: number;
  deliveryDays?: number;
  paymentTerms?: string;
  sourceChannel?: string;
  extraCharges?: number;
};

const importedRow = (input: ImportRow) => ({
  rowNumber: input.rowNumber ?? 1,
  include: input.include ?? true,
  supplierId: input.supplierId,
  product: input.product ?? { kind: 'existing', productId: input.productId },
  quantity: input.quantity,
  requestedQuantity: input.requestedQuantity,
  unitCost: input.unitCost,
  deliveryDays: input.deliveryDays ?? 2,
  paymentTerms: input.paymentTerms ?? 'Contado',
  sourceChannel: input.sourceChannel ?? 'correo',
  extraCharges: input.extraCharges ?? 0,
  note: '',
});

const confirmImport = (body: Record<string, unknown>) =>
  request(app).post('/api/imports/confirm').send(body);

const offerBody = (supplierId: string, items: Record<string, unknown>[], extraCharges = 0, conditions: Record<string, unknown> = {}) => ({
  supplierId,
  items,
  extraCharges,
  deliveryDays: 1,
  paymentTerms: 'Contado',
  sourceChannel: 'correo',
  ...conditions,
});

const createOffer = (requestId: string, body: Record<string, unknown>) =>
  request(app).post(`/api/quote-requests/${requestId}/offers`).send(body);

const saveDraft = (requestId: string, selections: Record<string, unknown>[]) =>
  request(app).put(`/api/quote-requests/${requestId}/draft`).send({ selections });

const offerOf = (body: Record<string, any>, supplierId: string) => {
  const offer = (body.offers as Record<string, any>[]).find(candidate => String(candidate.supplierId) === supplierId);
  if (!offer) throw new Error(`La confirmación no devolvió una oferta del proveedor ${supplierId}`);
  return offer;
};

test('flujo completo: importación real, revisión JSON, precios vigentes, compra parcial, cierre y reapertura', { timeout: 180_000 }, async t => {
  if (skip(t)) return;
  const { products, requestId, suppliers } = await seed({ quantities: [10, 2], supplierCount: 3 });
  const [first, second] = products;
  const [supplierOne, supplierTwo, supplierThree] = suppliers;
  assert.equal(await Quote.countDocuments({ requestId }), 0);

  // --- 1. Inspección real de CSV, XLSX, PDF de texto y OCR (PNG) ---
  const csvInspection = await inspect(
    buildCsv([['producto', 'cantidad', 'costo'], ['Del archivo', '1', '999.99']]),
    `e2e-${oid()}.csv`,
    'text/csv',
  );
  assert.equal(csvInspection.status, 200, csvInspection.text);
  assert.equal(csvInspection.body.extraction.format, 'csv');
  assert.equal(csvInspection.body.revisionStored, true);
  assert.equal(csvInspection.body.persisted, false);
  assert.ok(Array.isArray(csvInspection.body.draft.rows));
  assert.equal(csvInspection.body.draft.rows.every((row: Record<string, any>) => row.include === false), true);
  const csvUploadedAt = csvInspection.body.uploadedAt as string;
  assert.ok(Math.abs(Date.parse(csvUploadedAt) - Date.now()) < 15_000, 'la fecha es del servidor');
  assert.equal(await Quote.countDocuments({ requestId }), 0, 'inspeccionar no escribe ofertas');

  await pause(20);
  const xlsxInspection = await inspect(
    await buildXlsx([['producto', 'cantidad'], ['Del XLSX', 2]]),
    `e2e-${oid()}.xlsx`,
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  );
  assert.equal(xlsxInspection.status, 200, xlsxInspection.text);
  assert.equal(xlsxInspection.body.extraction.format, 'xlsx');
  await pause(20);
  const pdfInspection = await inspect(
    await buildTablePdf([['Producto', 'Costo', 'Cantidad'], ['Del PDF', '9.00', '10']]),
    `e2e-${oid()}.pdf`,
    'application/pdf',
  );
  assert.equal(pdfInspection.status, 200, pdfInspection.text);
  assert.equal(pdfInspection.body.extraction.format, 'pdf-text');
  assert.match(pdfInspection.body.extraction.text ?? '', /Del PDF/);

  const ocrInspection = await inspect(
    buildPng(['Cotizacion 123', 'Costo unitario 45.50']),
    `e2e-${oid()}.png`,
    'image/png',
  );
  assert.equal(ocrInspection.status, 200, ocrInspection.text);
  assert.equal(ocrInspection.body.extraction.format, 'image');
  assert.equal(ocrInspection.body.extraction.ocr.applied, true);
  assert.ok(ocrInspection.body.extraction.ocr.confidence > 0);
  assert.match(ocrInspection.body.extraction.text ?? '', /123|45[.,]50/);

  // Las fechas reales de carga quedan ordenadas por recepción del servidor.
  const uploadDates = [csvInspection, xlsxInspection, pdfInspection, ocrInspection].map(response => Date.parse(response.body.uploadedAt));
  assert.deepEqual([...uploadDates].sort((left, right) => left - right), uploadDates);

  // --- 2. Confirmación transaccional en orden distinto al de carga ---
  // El XLSX (carga posterior) se confirma antes que el CSV para probar que la
  // vigencia usa la fecha real de carga y no el orden de confirmación.
  const xlsxConfirmed = await confirmImport({
    revisionId: xlsxInspection.body.revisionId,
    requestId,
    confirmedByHuman: true,
    rows: [importedRow({ supplierId: supplierOne.id, productId: first.id, quantity: 8, requestedQuantity: 10, unitCost: 11, extraCharges: 5 })],
  });
  assert.equal(xlsxConfirmed.status, 200, xlsxConfirmed.text);
  assert.equal(xlsxConfirmed.body.persisted, true);
  assert.equal(xlsxConfirmed.body.atomic, true);
  assert.equal(xlsxConfirmed.body.requestedProducts.length, 1, 'una sola cantidad solicitada por producto');
  assert.equal(xlsxConfirmed.body.requestedProducts[0].requestedQuantity, 10, 'la cantidad solicitada no depende de lo ofrecido');
  assert.equal(xlsxConfirmed.body.requestedProducts[0].addedToRequest, false, 'el producto ya estaba en la solicitud');
  const quoteFirstNewer = offerOf(xlsxConfirmed.body, supplierOne.id).id as string;

  const csvConfirmed = await confirmImport({
    revisionId: csvInspection.body.revisionId,
    requestId,
    confirmedByHuman: true,
    rows: [
      importedRow({ rowNumber: 1, supplierId: supplierOne.id, productId: first.id, quantity: 6, requestedQuantity: 10, unitCost: 10, extraCharges: 5 }),
      importedRow({
        rowNumber: 2,
        supplierId: supplierTwo.id,
        productId: first.id,
        quantity: 6,
        requestedQuantity: 10,
        unitCost: 9,
        deliveryDays: 3,
        paymentTerms: '30 días',
      }),
    ],
  });
  assert.equal(csvConfirmed.status, 200, csvConfirmed.text);
  assert.equal(csvConfirmed.body.offers.length, 2);
  assert.equal(csvConfirmed.body.requestedProducts.length, 1, 'dos proveedores del mismo producto no crean dos cantidades');
  assert.equal(csvConfirmed.body.requestedProducts[0].requestedQuantity, 10, '6 + 6 no se convierte en cantidad solicitada');
  const quoteFirstOlder = offerOf(csvConfirmed.body, supplierOne.id).id as string;
  const quoteSecond = offerOf(csvConfirmed.body, supplierTwo.id).id as string;

  const pdfConfirmed = await confirmImport({
    revisionId: pdfInspection.body.revisionId,
    requestId,
    confirmedByHuman: true,
    rows: [importedRow({
      supplierId: supplierThree.id,
      productId: first.id,
      quantity: 10,
      requestedQuantity: 10,
      unitCost: 9,
      extraCharges: 2,
      deliveryDays: 1,
      paymentTerms: 'Contado',
    })],
  });
  assert.equal(pdfConfirmed.status, 200, pdfConfirmed.text);
  const quoteThird = offerOf(pdfConfirmed.body, supplierThree.id).id as string;
  assert.equal(offerOf(pdfConfirmed.body, supplierThree.id).total, 92);

  const ocrConfirmed = await confirmImport({
    revisionId: ocrInspection.body.revisionId,
    requestId,
    confirmedByHuman: true,
    rows: [importedRow({
      supplierId: supplierThree.id,
      productId: second.id,
      quantity: 2,
      requestedQuantity: 2,
      unitCost: 5,
      extraCharges: 1,
      deliveryDays: 1,
      paymentTerms: 'Contado',
    })],
  });
  assert.equal(ocrConfirmed.status, 200, ocrConfirmed.text);
  const quoteThirdSecondProduct = offerOf(ocrConfirmed.body, supplierThree.id).id as string;

  const requestAfterImport = await QuoteRequest.findById(requestId).lean();
  assert.equal(requestAfterImport?.status, 'open', 'importar no cierra la solicitud');
  assert.equal(requestAfterImport?.selectedQuoteId, undefined);

  // --- 3. Precios vigentes: gana la carga más reciente ya confirmada ---
  const offersView = await request(app).get(`/api/quote-requests/${requestId}/offers?productId=${first.id}&quantity=10`);
  assert.equal(offersView.status, 200, offersView.text);
  const currentOffers = offersView.body.products[0].currentOffers as Record<string, any>[];
  assert.equal(currentOffers.length, 3, 'una oferta vigente por proveedor y producto');
  const currentFirst = currentOffers.find(offer => offer.supplier.id === supplierOne.id);
  assert.equal(currentFirst?.quoteId, quoteFirstNewer, 'la carga posterior sigue vigente aunque se confirmó primero');
  assert.equal(currentFirst?.unitCost, 11);
  assert.equal(currentFirst?.priceSource, 'import');
  assert.equal(currentFirst?.priceLoadDate, xlsxInspection.body.uploadedAt);
  const currentSecond = currentOffers.find(offer => offer.supplier.id === supplierTwo.id);
  const currentThird = currentOffers.find(offer => offer.supplier.id === supplierThree.id);
  assert.equal(currentSecond?.unitCost, 9);
  assert.equal(currentThird?.unitCost, 9);
  assert.equal(currentThird?.quoteId, quoteThird, 'la oferta del PDF es la vigente de ese proveedor');
  // Empate de precio efectivo entre dos proveedores vigentes: no se elige solo.
  assert.equal(currentSecond?.effectiveUnitPrice, currentThird?.effectiveUnitPrice);
  const historical = offersView.body.products[0].historicalOffers as Record<string, any>[];
  const superseded = historical.find(offer => offer.quoteId === quoteFirstOlder);
  assert.ok(superseded, 'la oferta anterior se conserva en el historial');
  assert.equal(superseded?.supersededByQuoteId, quoteFirstNewer);

  // --- 4. Selección manual parcial entre proveedores (JSON, sin UI) ---
  const saved = await saveDraft(requestId, [
    { productId: first.id, quoteId: quoteFirstNewer, quantity: 4 },
    { productId: first.id, quoteId: quoteSecond, quantity: 6 },
    { productId: second.id, quoteId: quoteThirdSecondProduct, quantity: 1 },
  ]);
  assert.equal(saved.status, 200, saved.text);
  assert.equal(saved.body.partial, true);
  assert.equal(saved.body.canClose, true);
  assert.equal((saved.body.groupedOrders as unknown[]).length, 3, 'un grupo por proveedor');
  const partialWarnings = (saved.body.warnings as string[]).join(' ');
  assert.match(partialWarnings, /Compra parcial/i);
  assert.ok(saved.body.allocations.some((allocation: Record<string, any>) => allocation.partial === true));
  const groupFirst = (saved.body.groupedOrders as Record<string, any>[]).find(group => group.supplier.id === supplierOne.id);
  assert.deepEqual(groupFirst?.charges.map((charge: Record<string, any>) => charge.amount), [5]);
  assert.equal(groupFirst?.extraCharges, 5);
  assert.equal(groupFirst?.total, (groupFirst?.subtotal as number) + 5);
  assert.equal(groupFirst?.taxes, undefined, 'los pedidos no inventan impuestos de compra');

  // --- 5. Cambio de precio: la cantidad no borra el aviso ---
  const newerFirst = await createOffer(requestId, offerBody(supplierOne.id, [
    { productId: first.id, quantity: 10, unitCost: 8 },
  ], 3));
  assert.equal(newerFirst.status, 201, newerFirst.text);
  const quoteFirstManual = newerFirst.body._id as string;

  const draftAfterOffer = await request(app).get(`/api/quote-requests/${requestId}/draft`);
  assert.equal(draftAfterOffer.status, 200, draftAfterOffer.text);
  assert.equal((draftAfterOffer.body.pendingNotifications as unknown[]).length, 2);
  const offerKinds = (draftAfterOffer.body.pendingNotifications as Record<string, any>[]).map(notification => notification.kind);
  assert.equal(offerKinds.filter(kind => kind === 'same-supplier').length, 1, 'aviso accionable del mismo proveedor');
  assert.equal(offerKinds.filter(kind => kind === 'other-supplier').length, 1, 'aviso informativo del otro proveedor');
  assert.equal(draftAfterOffer.body.canClose, false, 'un precio nuevo pendiente bloquea el cierre');

  const resaved = await saveDraft(requestId, [
    { productId: first.id, quoteId: quoteFirstNewer, quantity: 5 },
    { productId: first.id, quoteId: quoteSecond, quantity: 5 },
    { productId: second.id, quoteId: quoteThirdSecondProduct, quantity: 1 },
  ]);
  assert.equal(resaved.status, 200, resaved.text);
  const draftAfterQuantity = await request(app).get(`/api/quote-requests/${requestId}/draft`);
  assert.equal(draftAfterQuantity.body.pendingNotifications.length, 2, 'cambiar la cantidad conserva los avisos');
  const sameSupplierNotice = (draftAfterQuantity.body.pendingNotifications as Record<string, any>[])
    .find(notification => notification.kind === 'same-supplier');
  assert.equal(sameSupplierNotice?.quantity, 5, 'el aviso sigue la cantidad elegida');
  assert.equal(draftAfterQuantity.body.canClose, false);

  // Una oferta de otro proveedor con otro precio informa, pero no cambia la selección.
  const cheaperThird = await createOffer(requestId, offerBody(supplierThree.id, [
    { productId: first.id, quantity: 10, unitCost: 1 },
  ]));
  assert.equal(cheaperThird.status, 201, cheaperThird.text);
  const draftBeforeConfirm = await request(app).get(`/api/quote-requests/${requestId}/draft`);
  const pendingKinds = (draftBeforeConfirm.body.pendingNotifications as Record<string, any>[]).map(notification => notification.kind);
  assert.equal(pendingKinds.filter(kind => kind === 'same-supplier').length, 1);
  assert.equal(pendingKinds.filter(kind => kind === 'other-supplier').length, 2);

  const priceConfirmed = await request(app).post(`/api/quote-requests/${requestId}/draft/confirm`).send({});
  assert.equal(priceConfirmed.status, 200, priceConfirmed.text);
  assert.equal(priceConfirmed.body.updatedSelections, 1);
  assert.equal(priceConfirmed.body.pendingNotifications.length, 0);
  assert.equal(priceConfirmed.body.canClose, true);
  const firstSelection = (priceConfirmed.body.draft.selections as Record<string, any>[])
    .find(selection => selection.product.id === first.id && selection.supplier.id === supplierOne.id);
  assert.equal(firstSelection?.quote.id, quoteFirstManual, 'se actualiza solo a la oferta vigente del mismo proveedor');
  assert.equal(firstSelection?.unitCost, 8);
  assert.equal(firstSelection?.quantity, 5);
  const secondSelection = (priceConfirmed.body.draft.selections as Record<string, any>[])
    .find(selection => selection.product.id === first.id && selection.supplier.id === supplierTwo.id);
  assert.equal(secondSelection?.quote.id, quoteSecond, 'confirmar un aviso de otro proveedor no cambia de proveedor');
  assert.equal(secondSelection?.quantity, 5);

  // --- 6. Cierre explícito con compra parcial y pedidos por proveedor ---
  const closed = await request(app).post(`/api/quote-requests/${requestId}/draft/close`);
  assert.equal(closed.status, 200, closed.text);
  assert.equal(closed.body.closed, true);
  assert.equal(closed.body.request.status, 'closed');
  const ordersAfterClose = closed.body.orders as Record<string, any>[];
  const prepared = ordersAfterClose.filter(order => order.status === 'prepared');
  assert.equal(prepared.length, 3);
  const firstOrder = prepared.find(order => order.supplier.id === supplierOne.id);
  const secondOrder = prepared.find(order => order.supplier.id === supplierTwo.id);
  const thirdOrder = prepared.find(order => order.supplier.id === supplierThree.id);
  assert.equal(firstOrder?.items[0].quantity, 5);
  assert.equal(firstOrder?.items[0].unitCost, 8);
  assert.deepEqual(firstOrder?.charges.map((charge: Record<string, any>) => charge.amount), [3]);
  assert.equal(firstOrder?.subtotal, 40);
  assert.equal(firstOrder?.extraCharges, 3);
  assert.equal(firstOrder?.total, 43);
  assert.equal(secondOrder?.total, 45);
  assert.equal(thirdOrder?.total, 6);
  assert.equal(firstOrder?.taxes, undefined, 'no se añaden impuestos de compra');

  const offerAfterClose = await createOffer(requestId, offerBody(supplierTwo.id, [
    { productId: first.id, quantity: 1, unitCost: 4 },
  ]));
  assert.equal(offerAfterClose.status, 409, 'una solicitud cerrada rechaza nuevas ofertas');

  const ordersList = await request(app).get(`/api/quote-requests/${requestId}/orders`);
  assert.equal(ordersList.status, 200, ordersList.text);
  assert.equal((ordersList.body.orders as Record<string, any>[]).filter(order => order.status === 'prepared').length, 3);

  // --- 7. Reapertura: histórico intacto y corrección de la compra ---
  const reopened = await request(app).post(`/api/quote-requests/${requestId}/draft/reopen`);
  assert.equal(reopened.status, 200, reopened.text);
  assert.equal(reopened.body.reopened, true);
  assert.equal(reopened.body.request.status, 'open');
  assert.equal(reopened.body.draft.status, 'draft');
  const reopenedOrders = reopened.body.orders as Record<string, any>[];
  assert.equal(reopenedOrders.filter(order => order.status === 'superseded').length, 3);
  assert.equal(await PurchaseOrder.countDocuments({ requestId }), 3, 'los pedidos anteriores no se borran');

  const corrected = await saveDraft(requestId, [
    { productId: first.id, quoteId: quoteFirstManual, quantity: 2 },
    { productId: first.id, quoteId: quoteSecond, quantity: 5 },
  ]);
  assert.equal(corrected.status, 200, corrected.text);
  assert.equal(corrected.body.partial, true, 'la segunda partida queda sin seleccionar y la primera es parcial');
  const closedAgain = await request(app).post(`/api/quote-requests/${requestId}/draft/close`);
  assert.equal(closedAgain.status, 200, closedAgain.text);
  assert.equal((closedAgain.body.orders as Record<string, any>[]).filter(order => order.status === 'prepared').length, 2);
  const allOrders = await request(app).get(`/api/quote-requests/${requestId}/orders`);
  assert.equal(allOrders.status, 200, allOrders.text);
  assert.equal((allOrders.body.orders as Record<string, any>[]).length, 5, '3 anteriores reemplazados + 2 vigentes');
  assert.equal((allOrders.body.orders as Record<string, any>[]).filter(order => order.status === 'superseded').length, 3);
});

test('errores 400/404/409, omisiones, empate y confirmación simultánea', { timeout: 120_000 }, async t => {
  if (skip(t)) return;
  const { department, products, requestId, suppliers } = await seed({ quantities: [5], supplierCount: 2 });
  const [product] = products;
  const [supplier, otherSupplier] = suppliers;
  const productCount = await Product.countDocuments();

  // Omisiones explícitas: fila excluida y producto nuevo no autorizado.
  const omittedInspection = await inspect(
    buildCsv([['producto'], ['Omitida'], ['Nuevo sin crear'], ['Válida']]),
    `omit-${oid()}.csv`,
    'text/csv',
  );
  assert.equal(omittedInspection.status, 200, omittedInspection.text);
  const omitted = await confirmImport({
    revisionId: omittedInspection.body.revisionId,
    requestId,
    confirmedByHuman: true,
    rows: [
      importedRow({ rowNumber: 1, supplierId: supplier.id, productId: product.id, quantity: 2, requestedQuantity: 5, unitCost: 10 }),
      importedRow({ rowNumber: 2, include: false, supplierId: supplier.id, productId: product.id, quantity: 1, requestedQuantity: 5, unitCost: 99 }),
      importedRow({
        rowNumber: 3,
        supplierId: supplier.id,
        product: { kind: 'new', name: `No creado ${oid()}`, unit: 'pieza', departmentId: department.id, create: false },
        quantity: 1,
        requestedQuantity: 1,
        unitCost: 3,
      }),
    ],
  });
  assert.equal(omitted.status, 200, omitted.text);
  assert.equal(omitted.body.offers.length, 1);
  assert.equal(omitted.body.omitted.length, 2);
  assert.equal(omitted.body.createdProducts.length, 0);
  assert.equal(await Product.countDocuments(), productCount, 'no se crea un producto no autorizado');
  assert.equal(await Quote.countDocuments({ requestId }), 1);

  // 400: fecha enviada por el navegador o ID inválido.
  const browserDateInspection = await inspect(buildCsv([['producto'], ['Fecha']]), `date-${oid()}.csv`, 'text/csv');
  const browserDate = await confirmImport({
    revisionId: browserDateInspection.body.revisionId,
    requestId,
    confirmedByHuman: true,
    confirmedUploadedAt: '2000-01-01T00:00:00.000Z',
    rows: [importedRow({ supplierId: supplier.id, productId: product.id, quantity: 1, requestedQuantity: 5, unitCost: 10 })],
  });
  assert.equal(browserDate.status, 400, browserDate.text);
  assert.match(browserDate.body.error, /servidor/);

  // 400: la cantidad solicitada es obligatoria y no se inventa sumando ofertas.
  const missingRequestedQuantity = await confirmImport({
    revisionId: browserDateInspection.body.revisionId,
    requestId,
    confirmedByHuman: true,
    rows: [{
      ...importedRow({ supplierId: supplier.id, productId: product.id, quantity: 1, requestedQuantity: 5, unitCost: 10 }),
      requestedQuantity: undefined,
    }],
  });
  assert.equal(missingRequestedQuantity.status, 400, missingRequestedQuantity.text);
  assert.match(missingRequestedQuantity.body.error, /requestedQuantity/);
  assert.equal(await Quote.countDocuments({ requestId }), 1, 'el 400 no deja escrituras');

  const invalidDraftId = await request(app).get('/api/quote-requests/no-es-un-id/draft');
  assert.equal(invalidDraftId.status, 400, invalidDraftId.text);

  // 404: referencias válidas inexistentes.
  const missingRequest = await confirmImport({
    revisionId: browserDateInspection.body.revisionId,
    requestId: oid(),
    confirmedByHuman: true,
    rows: [importedRow({ supplierId: supplier.id, productId: product.id, quantity: 1, requestedQuantity: 5, unitCost: 10 })],
  });
  assert.equal(missingRequest.status, 404, missingRequest.text);
  assert.equal(await Quote.countDocuments({ requestId }), 1, 'el 404 no deja escrituras');
  const missingOrders = await request(app).get(`/api/quote-requests/${oid()}/orders`);
  assert.equal(missingOrders.status, 404, missingOrders.text);

  // 409 + carrera: dos confirmaciones simultáneas de la MISMA revisión.
  const raceRow = importedRow({ supplierId: otherSupplier.id, productId: product.id, quantity: 3, requestedQuantity: 5, unitCost: 7 });
  const [firstAttempt, secondAttempt] = await Promise.all([
    confirmImport({
      revisionId: browserDateInspection.body.revisionId,
      requestId,
      confirmedByHuman: true,
      rows: [raceRow],
    }),
    confirmImport({
      revisionId: browserDateInspection.body.revisionId,
      requestId,
      confirmedByHuman: true,
      rows: [raceRow],
    }),
  ]);
  const raceStatuses = [firstAttempt.status, secondAttempt.status].sort((left, right) => left - right);
  assert.deepEqual(raceStatuses, [200, 409], `${firstAttempt.text} | ${secondAttempt.text}`);
  assert.equal(await Quote.countDocuments({ requestId }), 2, 'solo una confirmación persiste');
  const revision = await ImportRevision.findOne({ fileName: browserDateInspection.body.fileName }).lean();
  assert.equal(revision?.status, 'confirmed');

  const repeated = await confirmImport({
    revisionId: browserDateInspection.body.revisionId,
    requestId,
    confirmedByHuman: true,
    rows: [raceRow],
  });
  assert.equal(repeated.status, 409, 'una revisión confirmada no se reutiliza');

  // Empate: dos ofertas completas con el mismo total se informan como empate.
  const tieSeed = await seed({ quantities: [4], supplierCount: 2 });
  const [tieProduct] = tieSeed.products;
  for (const tieSupplier of tieSeed.suppliers) {
    const response = await request(app).post(`/api/quote-requests/${tieSeed.requestId}/quotes`).send({
      supplierId: tieSupplier.id,
      items: [{ productId: tieProduct.id, quantity: 4, unitCost: 50 }],
      extraCharges: 0,
      deliveryDays: 2,
      paymentTerms: 'Contado',
      sourceChannel: 'correo',
    });
    assert.equal(response.status, 201, response.text);
  }
  const comparison = await request(app).get(`/api/quote-requests/${tieSeed.requestId}/comparison`);
  assert.equal(comparison.status, 200, comparison.text);
  assert.equal((comparison.body.lowestPriceQuoteIds as string[]).length, 2, 'el empate incluye todas las ofertas');
  const tieQuotes = await Quote.find({ requestId: tieSeed.requestId }).lean();
  assert.deepEqual(
    (comparison.body.lowestPriceQuoteIds as string[]).map(id => id.toLowerCase()).sort(),
    tieQuotes.map(quote => String(quote._id).toLowerCase()).sort(),
  );
  // La comparación no cierra ni elige por sí sola.
  const tieRequest = await QuoteRequest.findById(tieSeed.requestId).lean();
  assert.equal(tieRequest?.status, 'open');
  assert.equal(tieRequest?.selectedQuoteId, undefined);
});

test('adjuntos sobre una oferta importada: reemplazos simultáneos con compare-and-set', { timeout: 60_000 }, async t => {
  if (skip(t)) return;
  const { products, requestId, suppliers } = await seed({ quantities: [3], supplierCount: 1 });
  const [product] = products;
  const [supplier] = suppliers;

  const originalBytes = buildCsv([['producto'], ['Adjunto']]);
  const inspection = await inspect(originalBytes, `att-${oid()}.csv`, 'text/csv');
  const confirmed = await confirmImport({
    revisionId: inspection.body.revisionId,
    requestId,
    confirmedByHuman: true,
    rows: [importedRow({ supplierId: supplier.id, productId: product.id, quantity: 3, requestedQuantity: 3, unitCost: 6 })],
  });
  assert.equal(confirmed.status, 200, confirmed.text);
  assert.equal(confirmed.body.requestedProducts[0].requestedQuantity, 3);
  assert.equal(confirmed.body.requestedProducts[0].addedToRequest, false, 'el producto ya estaba en la solicitud');
  assert.equal(confirmed.body.evidence.associated, true, 'la oferta importada conserva su archivo como evidencia');
  const quoteId = confirmed.body.offers[0].id as string;
  const evidenceFile = confirmed.body.evidence.fileName as string;
  const evidencePath = path.join(uploadDir, evidenceFile);
  assert.ok(fs.existsSync(evidencePath), 'la evidencia existe en el directorio exclusivo de la prueba');
  assert.deepEqual(fs.readFileSync(evidencePath), originalBytes);

  const [firstPdf, secondPdf] = await Promise.all([
    buildTextPdf(['Adjunto A', 'Cotizacion uno']),
    buildTextPdf(['Adjunto B', 'Cotizacion dos']),
  ]);
  const [firstUpload, secondUpload] = await Promise.all([
    request(app).post(`/api/quotes/${quoteId}/attachment`).attach('file', firstPdf, { filename: 'uno.pdf', contentType: 'application/pdf' }),
    request(app).post(`/api/quotes/${quoteId}/attachment`).attach('file', secondPdf, { filename: 'dos.pdf', contentType: 'application/pdf' }),
  ]);
  const statuses = [firstUpload.status, secondUpload.status].sort((left, right) => left - right);
  assert.deepEqual(statuses, [200, 409], `${firstUpload.text} | ${secondUpload.text}`);

  const winner = firstUpload.status === 200 ? firstUpload : secondUpload;
  const winnerBytes = firstUpload.status === 200 ? firstPdf : secondPdf;
  assert.equal(winner.body.type, 'pdf');
  // La oferta venía de una importación y su adjunto anterior es la evidencia
  // retenida: el reemplazo manual no debe borrarla.
  assert.equal(winner.body.previousCleanup, 'kept-evidence');
  const download = await request(app).get(`/api/quotes/${quoteId}/attachment`);
  assert.equal(download.status, 200, download.text);
  assert.match(download.headers['content-type'] ?? '', /application\/pdf/);
  assert.ok(Math.abs((download.body as Buffer).length - winnerBytes.length) <= 1);
  const stored = await Quote.findById(quoteId).lean();
  assert.equal(stored?.attachment, winner.body.attachment);
  assert.notEqual(stored?.attachment, evidenceFile);

  // El archivo histórico sigue siendo real y completo aunque la oferta ya no lo
  // referencie como adjunto; `quoteIds` conserva el vínculo para la limpieza.
  assert.ok(fs.existsSync(evidencePath), 'kept-evidence debe dejar el archivo en disco');
  assert.deepEqual(fs.readFileSync(evidencePath), originalBytes);
  assert.equal(await Quote.exists({ attachment: evidenceFile }), null, 'ya no es el adjunto actual');
  const evidenceRecord = await ImportEvidence.findOne({ fileName: evidenceFile }).lean();
  assert.equal(evidenceRecord?.status, 'linked');
  assert.deepEqual((evidenceRecord?.quoteIds ?? []).map(String), [quoteId]);
  const winnerPath = path.join(uploadDir, winner.body.attachment as string);
  assert.ok(fs.existsSync(winnerPath), 'el adjunto manual nuevo también queda en disco');
  assert.deepEqual(fs.readFileSync(winnerPath), winnerBytes);
});

test('el archivo centinela preexistente del directorio de trabajo no se borra', () => {
  const sentinelPath = path.join(uploadDir, sentinelName);
  assert.ok(fs.existsSync(sentinelPath), 'la prueba no debe eliminar el directorio ni sus archivos preexistentes');
  assert.deepEqual(fs.readFileSync(sentinelPath), sentinelBytes);
});
