// Evidencia del archivo original de importación: conservación, asociación,
// reemplazo por PDF corregido, ambigüedad multi-proveedor, fallo de MongoDB,
// carrera con la limpieza, retención y barrido de huérfanos.
//
// Usa MongoDB real (replica set) y un directorio temporal exclusivo. Nunca toca
// `uploads/` del repositorio ni una base ajena; todo se elimina al terminar.

import test, { after, before, TestContext } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import mongoose from 'mongoose';
import request from 'supertest';
import { createAttachmentsRouter } from '../src/attachments';
import { createImportsRouter } from '../src/imports/router';
import {
  completeImportRevision,
  confirmImportRevision,
  startImportRevision,
  type ImportConfirmationHooks,
} from '../src/imports/persistence';
import {
  cleanupImportEvidence,
  sweepOrphanEvidenceFiles,
  type EvidenceRetentionPolicy,
} from '../src/imports/evidence';
import { Department, ImportEvidence, ImportRevision, Product, Quote, QuoteRequest, Supplier } from '../src/models';
import { supportsTransactions, testMongoUri } from './testMongo';
import {
  buildCsv,
  buildTablePdf,
  buildTextPdf,
  corruptedPdf,
  listFiles,
  makeTempDir,
  oversizePdf,
} from './helpers/files';

const dbName = `prover_import_evidence_${process.pid}_${Date.now()}`;
const uploadDir = makeTempDir('prover-import-evidence-');
const silentLogger = { warn: () => undefined };
const hooks: ImportConfirmationHooks = {};
let app: express.Express;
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
  app = express();
  app.use('/api/quotes', createAttachmentsRouter({ uploadDir, logger: silentLogger }));
  app.use('/api/imports', createImportsRouter({
    uploadDir,
    logger: silentLogger,
    confirmationHooks: hooks,
  }));
});

after(async () => {
  try {
    const ownDatabase = dbName.startsWith('prover_import_evidence_')
      && mongoose.connection.name === dbName;
    if (connected && mongoose.connection.readyState !== 0 && ownDatabase) {
      await mongoose.connection.dropDatabase();
    }
  } finally {
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
    if (path.basename(uploadDir).startsWith('prover-import-evidence-')) {
      fs.rmSync(uploadDir, { recursive: true, force: true });
    }
  }
});

const skip = (t: TestContext) => {
  if (!connected) {
    t.skip('MongoDB de pruebas no disponible (define PROVER_TEST_MONGODB_URI)');
    return true;
  }
  if (!transactions) {
    t.skip('La asociación atómica de evidencia requiere MongoDB como replica set');
    return true;
  }
  return false;
};

const oid = () => new mongoose.Types.ObjectId().toHexString();
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const sha256 = (buffer: Buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

const seed = async (options: { quantity?: number; productCount?: number; supplierCount?: number } = {}) => {
  const suffix = oid();
  const department = await Department.create({
    name: `Evidencia ${suffix}`,
    pricing: { method: 'markup', rate: 0.2, taxes: [{ name: 'IVA', rate: 0.16 }] },
  });
  const products = await Product.create(Array.from({ length: options.productCount ?? 1 }, (_, index) => ({
    name: `Insumo evidencia ${index} ${suffix}`,
    unit: 'pieza',
    departmentId: department._id,
  })));
  const quoteRequest = await QuoteRequest.create({
    title: `Compra con evidencia ${suffix}`,
    items: products.map(product => ({ productId: product._id, quantity: options.quantity ?? 10 })),
  });
  const suppliers = await Supplier.create(Array.from({ length: options.supplierCount ?? 2 }, (_, index) => ({
    name: `Proveedor evidencia ${index} ${suffix}`,
    contact: `evidencia${index}-${suffix}@example.com`,
    channel: 'correo',
  })));
  return {
    department,
    products,
    product: products[0],
    requestId: quoteRequest.id,
    quoteRequest,
    suppliers,
    supplier: suppliers[0],
  };
};

type RowInput = {
  rowNumber?: number;
  include?: boolean;
  supplierId: string;
  productId?: string;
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
  product: input.productId ? { kind: 'existing', productId: input.productId } : undefined,
  quantity: input.quantity ?? 1,
  requestedQuantity: input.requestedQuantity ?? 10,
  unitCost: input.unitCost ?? 10,
  deliveryDays: input.deliveryDays ?? 2,
  paymentTerms: input.paymentTerms ?? 'Contado',
  sourceChannel: input.sourceChannel ?? 'correo',
  extraCharges: input.extraCharges ?? 0,
  note: input.note ?? '',
});

const inspect = (buffer: Buffer, filename: string, contentType: string) =>
  request(app)
    .post('/api/imports/inspect')
    .attach('file', buffer, { filename, contentType });

const confirm = (body: Record<string, unknown>) => request(app).post('/api/imports/confirm').send(body);

const zeroPolicy: Partial<EvidenceRetentionPolicy> = {
  pendingGraceMs: 0,
  failedGraceMs: 0,
  unlinkedGraceMs: 0,
  linkedOrphanGraceMs: 0,
  purgeLeaseMs: 0,
  orphanFileGraceMs: 0,
};

const fileBytes = (fileName: string) => fs.readFileSync(path.join(uploadDir, fileName));

test('un solo proveedor: conserva el PDF original y lo asocia a la oferta confirmada', async t => {
  if (skip(t)) return;
  const { requestId, product, supplier } = await seed({ quantity: 10 });
  const pdf = await buildTablePdf([
    ['Producto', 'Costo', 'Cantidad'],
    ['Tornillo de evidencia', '12.50', '2'],
  ]);

  const inspected = await inspect(pdf, 'cotizacion-original.pdf', 'application/pdf');
  assert.equal(inspected.status, 200, inspected.text);
  const evidence = inspected.body.evidence;
  assert.equal(evidence.retained, true);
  assert.equal(evidence.status, 'stored');
  assert.match(evidence.fileName, /^import-[0-9a-f-]{36}\.pdf$/);
  assert.notEqual(evidence.fileName, 'cotizacion-original.pdf');
  assert.equal(evidence.originalName, 'cotizacion-original.pdf');
  assert.equal(evidence.sha256, sha256(pdf));
  assert.equal(evidence.size, pdf.length);
  assert.ok(fs.existsSync(path.join(uploadDir, evidence.fileName)));
  assert.deepEqual(fileBytes(evidence.fileName), pdf);

  const confirmed = await confirm({
    revisionId: inspected.body.revisionId,
    confirmedByHuman: true,
    requestId,
    rows: [row({ supplierId: supplier.id, productId: product.id, quantity: 2, unitCost: 12.5 })],
  });
  assert.equal(confirmed.status, 200, confirmed.text);
  assert.equal(confirmed.body.evidence.associated, true);
  assert.equal(confirmed.body.evidence.scope, 'single-supplier');
  assert.equal(confirmed.body.evidence.status, 'linked');
  assert.equal(confirmed.body.evidence.fileName, evidence.fileName);
  assert.match(confirmed.body.evidence.retention, /retenida/i);
  assert.equal(confirmed.body.evidence.quoteIds.length, 1);
  assert.deepEqual(confirmed.body.evidence.supplierIds, [supplier.id.toLowerCase()]);

  const quote = await Quote.findById(confirmed.body.offers[0].id).lean();
  assert.ok(quote);
  assert.equal(quote.attachment, evidence.fileName, 'la oferta queda ligada al archivo original');
  assert.equal(sha256(fileBytes(quote.attachment)), evidence.sha256);

  const stored = await ImportEvidence.findById(evidence.id).lean();
  assert.ok(stored);
  assert.equal(stored.status, 'linked');
  assert.equal(stored.scope, 'single-supplier');
  assert.equal(stored.sha256, sha256(pdf));
  assert.equal(stored.quoteIds.length, 1);
  assert.equal(String(stored.quoteIds[0]), String(quote._id));

  const revision = await ImportRevision.findById(stored.revisionId).lean();
  assert.equal(String(revision?.evidenceId), String(stored._id));

  const download = await request(app).get(`/api/quotes/${String(quote._id)}/attachment`);
  assert.equal(download.status, 200, download.text);
  assert.deepEqual(download.body, pdf, 'la descarga devuelve exactamente el archivo importado');
});

test('un PDF corregido del mismo proveedor crea ofertas nuevas y conserva el anterior', async t => {
  if (skip(t)) return;
  const { requestId, product, supplier } = await seed({ quantity: 10 });
  const original = await buildTablePdf([['Producto', 'Costo'], ['Precio anterior', '10.00']]);
  const corrected = await buildTablePdf([['Producto', 'Costo'], ['Precio corregido', '9.50']]);

  const firstInspection = await inspect(original, 'precio-anterior.pdf', 'application/pdf');
  assert.equal(firstInspection.status, 200, firstInspection.text);
  const first = await confirm({
    revisionId: firstInspection.body.revisionId,
    confirmedByHuman: true,
    requestId,
    rows: [row({ supplierId: supplier.id, productId: product.id, quantity: 2, unitCost: 10 })],
  });
  assert.equal(first.status, 200, first.text);

  // La fecha de carga se captura por petición; se separa para que esta segunda
  // oferta sea posterior y no choque con la restricción de duplicados.
  await delay(10);
  const secondInspection = await inspect(corrected, 'precio-corregido.pdf', 'application/pdf');
  assert.equal(secondInspection.status, 200, secondInspection.text);
  const second = await confirm({
    revisionId: secondInspection.body.revisionId,
    confirmedByHuman: true,
    requestId,
    rows: [row({ supplierId: supplier.id, productId: product.id, quantity: 2, unitCost: 9.5 })],
  });
  assert.equal(second.status, 200, second.text);

  const firstQuote = await Quote.findById(first.body.offers[0].id).lean();
  const secondQuote = await Quote.findById(second.body.offers[0].id).lean();
  assert.ok(firstQuote && secondQuote);
  assert.equal(firstQuote.attachment, first.body.evidence.fileName);
  assert.equal(secondQuote.attachment, second.body.evidence.fileName);
  assert.notEqual(firstQuote.attachment, secondQuote.attachment, 'el PDF corregido es un archivo distinto');
  assert.deepEqual(fileBytes(firstQuote.attachment), original, 'el historial conserva el PDF anterior');
  assert.deepEqual(fileBytes(secondQuote.attachment), corrected);

  const firstDownload = await request(app).get(`/api/quotes/${String(firstQuote._id)}/attachment`);
  const secondDownload = await request(app).get(`/api/quotes/${String(secondQuote._id)}/attachment`);
  assert.deepEqual(firstDownload.body, original);
  assert.deepEqual(secondDownload.body, corrected);

  const firstEvidence = await ImportEvidence.findById(first.body.evidence.evidenceId).lean();
  const secondEvidence = await ImportEvidence.findById(second.body.evidence.evidenceId).lean();
  assert.equal(firstEvidence?.status, 'linked');
  assert.equal(secondEvidence?.status, 'linked');
  assert.notEqual(String(firstEvidence?._id), String(secondEvidence?._id));

  // Aun con una retención agresiva, mientras las ofertas referencien los
  // archivos la limpieza no debe eliminarlos.
  const cleanup = await cleanupImportEvidence({
    uploadDir,
    logger: silentLogger,
    now: new Date(Date.now() + 10 * 365 * 24 * 60 * 60 * 1000),
    policy: zeroPolicy,
  });
  assert.ok(cleanup.keptReferenced >= 2, JSON.stringify(cleanup));
  assert.ok(fs.existsSync(path.join(uploadDir, firstQuote.attachment)));
  assert.ok(fs.existsSync(path.join(uploadDir, secondQuote.attachment)));
});

test('varios proveedores: el modo auto no asocia y los modos explícitos resuelven la ambigüedad', async t => {
  if (skip(t)) return;
  const { requestId, products, suppliers } = await seed({ quantity: 10, productCount: 2, supplierCount: 2 });
  const bytes = await buildTablePdf([['Producto', 'Costo'], ['Documento compartido', '10.00']]);
  const rowsForTwo = () => [
    row({ rowNumber: 1, supplierId: suppliers[0].id, productId: products[0].id, quantity: 2, unitCost: 10 }),
    row({ rowNumber: 2, supplierId: suppliers[1].id, productId: products[1].id, quantity: 3, unitCost: 11 }),
  ];

  const firstInspection = await inspect(bytes, 'ambiguo.pdf', 'application/pdf');
  assert.equal(firstInspection.status, 200, firstInspection.text);
  const auto = await confirm({
    revisionId: firstInspection.body.revisionId,
    confirmedByHuman: true,
    requestId,
    rows: rowsForTwo(),
  });
  assert.equal(auto.status, 200, auto.text);
  assert.equal(auto.body.evidence.associated, false);
  assert.equal(auto.body.evidence.scope, 'unassociated');
  assert.equal(auto.body.evidence.status, 'stored');
  assert.equal(auto.body.evidence.fileName, null);
  assert.match(auto.body.warnings.join(' '), /varios proveedores/i);
  const autoQuotes = await Quote.find({ _id: { $in: auto.body.offers.map((offer: { id: string }) => offer.id) } }).lean();
  assert.equal(autoQuotes.length, 2);
  assert.ok(autoQuotes.every(quote => quote.attachment === undefined), 'ningún proveedor recibe un archivo ajeno');
  assert.ok(fs.existsSync(path.join(uploadDir, firstInspection.body.evidence.fileName)), 'el archivo no se pierde');

  // Documento realmente compartido: se asocia a todos solo con confirmación explícita.
  await delay(10);
  const sharedInspection = await inspect(bytes, 'compartido.pdf', 'application/pdf');
  assert.equal(sharedInspection.status, 200, sharedInspection.text);
  const shared = await confirm({
    revisionId: sharedInspection.body.revisionId,
    confirmedByHuman: true,
    requestId,
    rows: rowsForTwo(),
    evidence: { mode: 'shared', confirmSharedDocument: true },
  });
  assert.equal(shared.status, 200, shared.text);
  assert.equal(shared.body.evidence.associated, true);
  assert.equal(shared.body.evidence.scope, 'multi-supplier');
  assert.equal(shared.body.evidence.supplierIds.length, 2);
  assert.equal(shared.body.evidence.quoteIds.length, 2);
  const sharedQuotes = await Quote.find({ _id: { $in: shared.body.offers.map((offer: { id: string }) => offer.id) } }).lean();
  assert.ok(sharedQuotes.every(quote => quote.attachment === shared.body.evidence.fileName));

  // Documento de un solo proveedor dentro de una carga con dos: solo ese proveedor.
  await delay(10);
  const singleInspection = await inspect(bytes, 'solo-proveedor-a.pdf', 'application/pdf');
  assert.equal(singleInspection.status, 200, singleInspection.text);
  const single = await confirm({
    revisionId: singleInspection.body.revisionId,
    confirmedByHuman: true,
    requestId,
    rows: rowsForTwo(),
    evidence: { mode: 'single-supplier', supplierId: suppliers[0].id },
  });
  assert.equal(single.status, 200, single.text);
  assert.equal(single.body.evidence.scope, 'single-supplier');
  assert.deepEqual(single.body.evidence.supplierIds, [suppliers[0].id.toLowerCase()]);
  assert.equal(single.body.evidence.quoteIds.length, 1);
  assert.match(single.body.warnings.join(' '), new RegExp(suppliers[1].id, 'i'));
  const singleQuotes = await Quote.find({ _id: { $in: single.body.offers.map((offer: { id: string }) => offer.id) } }).lean();
  const attached = singleQuotes.filter(quote => quote.attachment === single.body.evidence.fileName);
  assert.equal(attached.length, 1);
  assert.equal(String(attached[0].supplierId), suppliers[0].id);
  const unattached = singleQuotes.find(quote => String(quote.supplierId) === suppliers[1].id);
  assert.equal(unattached?.attachment, undefined);

  // Contratos ambiguos se rechazan antes de escribir.
  const before = await Quote.countDocuments({ requestId });
  const invalidSharedInspection = await inspect(bytes, 'sin-confirmacion.pdf', 'application/pdf');
  const invalidShared = await confirm({
    revisionId: invalidSharedInspection.body.revisionId,
    confirmedByHuman: true,
    requestId,
    rows: rowsForTwo(),
    evidence: { mode: 'shared' },
  });
  assert.equal(invalidShared.status, 400, invalidShared.text);
  assert.match(invalidShared.body.error, /confirmSharedDocument/);

  const foreignSupplier = await confirm({
    revisionId: invalidSharedInspection.body.revisionId,
    confirmedByHuman: true,
    requestId,
    rows: rowsForTwo(),
    evidence: { mode: 'single-supplier', supplierId: oid() },
  });
  assert.equal(foreignSupplier.status, 400, foreignSupplier.text);
  assert.match(foreignSupplier.body.error, /no está entre las ofertas/i);

  const unknownKey = await confirm({
    revisionId: invalidSharedInspection.body.revisionId,
    confirmedByHuman: true,
    requestId,
    rows: rowsForTwo(),
    evidence: { mode: 'auto', attachToAll: true },
  });
  assert.equal(unknownKey.status, 400, unknownKey.text);
  assert.match(unknownKey.body.error, /no reconocido/);
  assert.equal(await Quote.countDocuments({ requestId }), before, 'ningún contrato inválido escribe ofertas');
  const stillStored = await ImportEvidence.findById(invalidSharedInspection.body.evidence.id).lean();
  assert.equal(stillStored?.status, 'stored');
});

test('fallo de MongoDB durante la confirmación: no deja ofertas ni evidencia enlazada y el archivo sigue disponible', async t => {
  if (skip(t)) return;
  const { requestId, product, supplier } = await seed({ quantity: 10 });
  const pdf = await buildTextPdf(['Producto  Costo', 'Fallo Mongo  10.00']);
  const inspected = await inspect(pdf, 'fallo-mongo.pdf', 'application/pdf');
  assert.equal(inspected.status, 200, inspected.text);

  const model = Quote as unknown as { create: (...args: unknown[]) => unknown };
  const originalCreate = model.create;
  model.create = (() => Promise.reject(new Error('mongo caído durante la transacción'))) as never;
  let failed;
  try {
    failed = await confirm({
      revisionId: inspected.body.revisionId,
      confirmedByHuman: true,
      requestId,
      rows: [row({ supplierId: supplier.id, productId: product.id, quantity: 2, unitCost: 10 })],
    });
  } finally {
    model.create = originalCreate as never;
  }

  assert.equal(failed.status, 500, failed.text);
  assert.equal(await Quote.countDocuments({ requestId }), 0, 'la transacción abortada no deja ofertas');
  const evidence = await ImportEvidence.findById(inspected.body.evidence.id).lean();
  assert.equal(evidence?.status, 'stored', 'el reclamo de enlace se revierte con la transacción');
  assert.equal(evidence?.quoteIds.length, 0);
  assert.ok(fs.existsSync(path.join(uploadDir, inspected.body.evidence.fileName)), 'el archivo no se borra por un fallo de Mongo');
  const revision = await ImportRevision.findById(evidence?.revisionId).lean();
  assert.equal(revision?.status, 'pending', 'la revisión sigue reutilizable');

  const retried = await confirm({
    revisionId: inspected.body.revisionId,
    confirmedByHuman: true,
    requestId,
    rows: [row({ supplierId: supplier.id, productId: product.id, quantity: 2, unitCost: 10 })],
  });
  assert.equal(retried.status, 200, retried.text);
  assert.equal(retried.body.evidence.associated, true);
  assert.equal((await ImportEvidence.findById(inspected.body.evidence.id).lean())?.status, 'linked');
});

test('carrera limpieza/confirmación: una confirmación en curso impide que la limpieza borre el archivo', async t => {
  if (skip(t)) return;
  const { requestId, product, supplier } = await seed({ quantity: 10 });
  const inspected = await inspect(await buildTextPdf(['Producto  Costo', 'Carrera  10.00']), 'carrera.pdf', 'application/pdf');
  assert.equal(inspected.status, 200, inspected.text);
  const revision = await ImportRevision.findOne({ fileName: 'carrera.pdf' }).lean();
  assert.ok(revision);

  let release!: () => void;
  let arrived!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const reached = new Promise<void>(resolve => { arrived = resolve; });
  const safety = setTimeout(release, 10_000);
  hooks.beforeConfirmWrite = async () => {
    arrived();
    await gate;
  };

  const pending = confirmImportRevision({
    revisionId: inspected.body.revisionId,
    confirmedByHuman: true,
    requestId,
    rows: [row({ supplierId: supplier.id, productId: product.id, quantity: 2, unitCost: 10 })],
  }, hooks);

  try {
    await reached;
    // La revisión ya habría expirado por reloj, pero la confirmación está en
    // curso: la política debe conservar el archivo.
    await ImportRevision.findByIdAndUpdate(revision._id, { $set: { expiresAt: new Date(Date.now() - 2 * 60 * 60 * 1000) } });
    const cleanup = await cleanupImportEvidence({
      uploadDir,
      logger: silentLogger,
      now: new Date(),
      policy: { pendingGraceMs: 0 },
    });
    assert.ok(cleanup.keptRetention >= 1, JSON.stringify(cleanup));
    assert.ok((cleanup.reasons['confirmacion-en-curso'] ?? 0) >= 1, JSON.stringify(cleanup));
    assert.ok(fs.existsSync(path.join(uploadDir, inspected.body.evidence.fileName)), 'el archivo debe seguir en disco');
    assert.equal((await ImportEvidence.findById(inspected.body.evidence.id).lean())?.status, 'stored');
  } finally {
    release();
    clearTimeout(safety);
    hooks.beforeConfirmWrite = undefined;
  }

  const confirmed = await pending;
  assert.equal(confirmed.evidence.associated, true);
  const quote = await Quote.findById(confirmed.offers[0].id).lean();
  assert.equal(quote?.attachment, inspected.body.evidence.fileName);
  assert.ok(fs.existsSync(path.join(uploadDir, inspected.body.evidence.fileName)));
});

test('carrera ya resuelta por la limpieza: la confirmación falla cerrada y no deja referencias rotas', async t => {
  if (skip(t)) return;
  const { requestId, product, supplier } = await seed({ quantity: 10 });
  const pdf = await buildTextPdf(['Producto  Costo', 'Abandonada  10.00']);
  const inspected = await inspect(pdf, 'abandonada.pdf', 'application/pdf');
  assert.equal(inspected.status, 200, inspected.text);
  const revision = await ImportRevision.findOne({ fileName: 'abandonada.pdf' }).lean();
  assert.ok(revision);
  // Se simula el reloj de la limpieza en lugar de guardar un `expiresAt` ya
  // vencido: el índice TTL de MongoDB podría borrar la revisión durante la
  // suite completa y convertir el 409 esperado en 404.
  const cleanupNow = new Date(Date.now() + 2 * 60 * 60 * 1000);
  await ImportRevision.findByIdAndUpdate(revision._id, { $set: { expiresAt: new Date(cleanupNow.getTime() - 1000) } });

  const cleanup = await cleanupImportEvidence({
    uploadDir,
    logger: silentLogger,
    now: cleanupNow,
    policy: { pendingGraceMs: 0 },
  });
  assert.ok(cleanup.purged >= 1, JSON.stringify(cleanup));
  assert.equal((await ImportEvidence.findById(inspected.body.evidence.id).lean())?.status, 'purged');
  assert.ok(!fs.existsSync(path.join(uploadDir, inspected.body.evidence.fileName)));

  // La revisión sigue existiendo pero su evidencia ya no está: se rechaza sin escribir.
  await ImportRevision.findByIdAndUpdate(revision._id, { $set: { expiresAt: new Date(Date.now() + 60 * 60 * 1000) } });
  const rejected = await confirm({
    revisionId: inspected.body.revisionId,
    confirmedByHuman: true,
    requestId,
    rows: [row({ supplierId: supplier.id, productId: product.id, quantity: 2, unitCost: 10 })],
  });
  assert.equal(rejected.status, 409, rejected.text);
  assert.match(rejected.body.error, /evidencia/i);
  assert.equal(await Quote.countDocuments({ requestId }), 0);
});

test('retención: purga la evidencia confirmada sin ofertas y conserva la referenciada', async t => {
  if (skip(t)) return;
  const multi = await seed({ quantity: 10, productCount: 2, supplierCount: 2 });
  const unassociatedInspection = await inspect(await buildTextPdf(['Sin asociar']), 'sin-asociar.pdf', 'application/pdf');
  const unassociated = await confirm({
    revisionId: unassociatedInspection.body.revisionId,
    confirmedByHuman: true,
    requestId: multi.requestId,
    rows: [
      row({ rowNumber: 1, supplierId: multi.suppliers[0].id, productId: multi.products[0].id, quantity: 2, unitCost: 10 }),
      row({ rowNumber: 2, supplierId: multi.suppliers[1].id, productId: multi.products[1].id, quantity: 3, unitCost: 11 }),
    ],
  });
  assert.equal(unassociated.status, 200, unassociated.text);
  assert.equal(unassociated.body.evidence.associated, false);
  const unassociatedFile = unassociatedInspection.body.evidence.fileName;
  assert.ok(fs.existsSync(path.join(uploadDir, unassociatedFile)));

  // Evidencia confirmada y asociada que sí debe conservarse.
  const single = await seed({ quantity: 10 });
  const linkedInspection = await inspect(await buildTextPdf(['Asociada']), 'asociada.pdf', 'application/pdf');
  const linked = await confirm({
    revisionId: linkedInspection.body.revisionId,
    confirmedByHuman: true,
    requestId: single.requestId,
    rows: [row({ supplierId: single.supplier.id, productId: single.product.id, quantity: 2, unitCost: 10 })],
  });
  assert.equal(linked.status, 200, linked.text);
  const linkedFile = linkedInspection.body.evidence.fileName;

  const cleanup = await cleanupImportEvidence({
    uploadDir,
    logger: silentLogger,
    now: new Date(Date.now() + 31 * 24 * 60 * 60 * 1000),
    policy: { linkedOrphanGraceMs: 0, pendingGraceMs: 0, failedGraceMs: 0, unlinkedGraceMs: 0 },
  });
  assert.ok(cleanup.purged >= 1, JSON.stringify(cleanup));
  assert.ok(cleanup.keptReferenced >= 1, JSON.stringify(cleanup));
  assert.equal((await ImportEvidence.findById(unassociated.body.evidence.evidenceId).lean())?.status, 'purged');
  assert.ok(!fs.existsSync(path.join(uploadDir, unassociatedFile)), 'la evidencia sin ofertas se purga tras la retención');
  assert.equal((await ImportEvidence.findById(linked.body.evidence.evidenceId).lean())?.status, 'linked');
  assert.ok(fs.existsSync(path.join(uploadDir, linkedFile)), 'la evidencia usada por una oferta no se elimina');
});

test('barrido de huérfanos: solo borra import-* antiguos sin registro y respeta archivos del usuario', async t => {
  if (skip(t)) return;
  const { requestId, product, supplier } = await seed({ quantity: 10 });
  const inspected = await inspect(await buildTextPdf(['Referencia']), 'referencia.pdf', 'application/pdf');
  const confirmed = await confirm({
    revisionId: inspected.body.revisionId,
    confirmedByHuman: true,
    requestId,
    rows: [row({ supplierId: supplier.id, productId: product.id, quantity: 2, unitCost: 10 })],
  });
  assert.equal(confirmed.status, 200, confirmed.text);
  const evidenceFile = inspected.body.evidence.fileName;

  const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  const userFile = path.join(uploadDir, 'documento-del-usuario.pdf');
  fs.writeFileSync(userFile, await buildTextPdf(['Contenido del usuario']));
  fs.utimesSync(userFile, old, old);

  const orphanFile = path.join(uploadDir, `import-${crypto.randomUUID()}.pdf`);
  fs.writeFileSync(orphanFile, await buildTextPdf(['Huérfano sin registro']));
  fs.utimesSync(orphanFile, old, old);

  const quotedName = `import-${crypto.randomUUID()}.csv`;
  fs.writeFileSync(path.join(uploadDir, quotedName), buildCsv([['producto'], ['X']]));
  fs.utimesSync(path.join(uploadDir, quotedName), old, old);
  await Quote.create({
    requestId,
    supplierId: supplier.id,
    items: [{ productId: product.id, quantity: 1, unitCost: 10 }],
    extraCharges: 0,
    deliveryDays: 1,
    paymentTerms: 'Contado',
    sourceChannel: 'correo',
    attachment: quotedName,
    total: 10,
  });

  const sweep = await sweepOrphanEvidenceFiles({ uploadDir, logger: silentLogger, policy: { orphanFileGraceMs: 0 } });
  assert.ok(sweep.removed >= 1, JSON.stringify(sweep));
  assert.ok(!fs.existsSync(orphanFile), 'el huérfano import-* sin registro se elimina');
  assert.ok(fs.existsSync(userFile), 'un archivo preexistente del usuario nunca se toca');
  assert.ok(fs.existsSync(path.join(uploadDir, quotedName)), 'un archivo referenciado por una oferta se conserva');
  assert.ok(fs.existsSync(path.join(uploadDir, evidenceFile)), 'un archivo con ImportEvidence se conserva');

  const dryOrphan = path.join(uploadDir, `import-${crypto.randomUUID()}.png`);
  fs.writeFileSync(dryOrphan, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  fs.utimesSync(dryOrphan, old, old);
  const dryRun = await sweepOrphanEvidenceFiles({
    uploadDir,
    logger: silentLogger,
    dryRun: true,
    policy: { orphanFileGraceMs: 0 },
  });
  assert.ok(dryRun.removed >= 1, JSON.stringify(dryRun));
  assert.ok(fs.existsSync(dryOrphan), 'dry-run no elimina archivos');

  // Un registro `purged` es solo auditoría. Si conserva `quoteIds` de una oferta
  // existente, el barrido no debe borrar el archivo histórico; si no tiene
  // referencias, sí puede barrerlo.
  const historicalName = `import-${crypto.randomUUID()}.pdf`;
  const historicalBytes = await buildTextPdf(['Evidencia histórica purgada']);
  fs.writeFileSync(path.join(uploadDir, historicalName), historicalBytes);
  fs.utimesSync(path.join(uploadDir, historicalName), old, old);
  await ImportEvidence.create({
    revisionId: new mongoose.Types.ObjectId(),
    fileName: historicalName,
    originalName: 'historica.pdf',
    mime: 'application/pdf',
    type: 'pdf',
    size: historicalBytes.length,
    sha256: sha256(historicalBytes),
    status: 'purged',
    purgedAt: old,
    quoteIds: [confirmed.body.offers[0].id],
  });

  const unreferencedPurgedName = `import-${crypto.randomUUID()}.pdf`;
  const unreferencedBytes = await buildTextPdf(['Sin ofertas']);
  fs.writeFileSync(path.join(uploadDir, unreferencedPurgedName), unreferencedBytes);
  fs.utimesSync(path.join(uploadDir, unreferencedPurgedName), old, old);
  await ImportEvidence.create({
    revisionId: new mongoose.Types.ObjectId(),
    fileName: unreferencedPurgedName,
    originalName: 'sin-ofertas.pdf',
    mime: 'application/pdf',
    type: 'pdf',
    size: unreferencedBytes.length,
    sha256: sha256(unreferencedBytes),
    status: 'purged',
    purgedAt: old,
  });

  const secondSweep = await sweepOrphanEvidenceFiles({ uploadDir, logger: silentLogger, policy: { orphanFileGraceMs: 0 } });
  assert.ok(fs.existsSync(path.join(uploadDir, historicalName)), 'quoteIds históricos protegen el archivo aunque el registro esté purged');
  assert.ok(!fs.existsSync(path.join(uploadDir, unreferencedPurgedName)), 'un registro purged sin ofertas no impide la limpieza');
  assert.ok(secondSweep.removed >= 1, JSON.stringify(secondSweep));
});

test('validación, límite y nombres seguros: los rechazos no dejan archivos', async t => {
  if (skip(t)) return;
  const localDir = makeTempDir('prover-import-validation-');
  const localApp = express();
  localApp.use('/api/imports', createImportsRouter({ uploadDir: localDir, logger: silentLogger }));
  const post = (buffer: Buffer, filename: string, contentType: string) =>
    request(localApp).post('/api/imports/inspect').attach('file', buffer, { filename, contentType });

  try {
    const mismatch = await post(buildCsv([['a', 'b'], ['1', '2']]), 'falsa.pdf', 'application/pdf');
    assert.equal(mismatch.status, 400, mismatch.text);
    assert.deepEqual(listFiles(localDir), []);

    const corrupt = await post(corruptedPdf(), 'roto.pdf', 'application/pdf');
    assert.equal(corrupt.status, 400, corrupt.text);
    assert.deepEqual(listFiles(localDir), []);

    const oversize = await post(oversizePdf(), 'grande.pdf', 'application/pdf');
    assert.equal(oversize.status, 400, oversize.text);
    assert.match(oversize.body.error, /5 MB/);
    assert.deepEqual(listFiles(localDir), []);

    const traversalName = `../../evidencia-${crypto.randomUUID()}.pdf`;
    const pdf = await buildTextPdf(['Nombre seguro']);
    const safe = await post(pdf, traversalName, 'application/pdf');
    assert.equal(safe.status, 200, safe.text);
    const storedName = safe.body.evidence.fileName;
    assert.match(storedName, /^import-[0-9a-f-]{36}\.pdf$/);
    assert.equal(path.basename(storedName), storedName);
    assert.ok(!storedName.includes('..'));
    const resolved = path.resolve(localDir, storedName);
    assert.ok(resolved.startsWith(path.resolve(localDir) + path.sep));
    assert.ok(!safe.body.evidence.originalName.includes('..'));
    assert.deepEqual(fs.readFileSync(resolved), pdf);
  } finally {
    if (path.basename(localDir).startsWith('prover-import-validation-')) {
      fs.rmSync(localDir, { recursive: true, force: true });
    }
  }
});

test('revisión anterior sin evidencia: se confirma sin adjunto y se informa explícitamente', async t => {
  if (skip(t)) return;
  const { requestId, product, supplier } = await seed({ quantity: 10 });
  const started = await startImportRevision({
    fileName: 'revision-legacy.csv',
    declaredMime: 'text/csv',
    uploadedAt: new Date(),
  });
  await completeImportRevision({
    revisionId: started.id,
    extraction: { fileName: 'revision-legacy.csv', format: 'csv', rows: [['producto'], ['Legacy']], text: null },
    draft: { rows: [] },
    format: 'csv',
  });

  const confirmed = await confirm({
    revisionId: started.revisionId,
    confirmedByHuman: true,
    requestId,
    rows: [row({ supplierId: supplier.id, productId: product.id, quantity: 2, unitCost: 10 })],
  });
  assert.equal(confirmed.status, 200, confirmed.text);
  assert.equal(confirmed.body.evidence.associated, false);
  assert.equal(confirmed.body.evidence.status, 'none');
  assert.equal(confirmed.body.evidence.evidenceId, null);
  assert.match(confirmed.body.warnings.join(' '), /no conserva un archivo original/i);
  const quote = await Quote.findById(confirmed.body.offers[0].id).lean();
  assert.equal(quote?.attachment, undefined);
});

test('dos confirmaciones simultáneas de la misma evidencia: una gana y la otra recibe 409', async t => {
  if (skip(t)) return;
  const { requestId, product, supplier } = await seed({ quantity: 10 });
  const inspected = await inspect(await buildTextPdf(['Producto  Costo', 'Simultánea  10.00']), 'simultanea.pdf', 'application/pdf');
  assert.equal(inspected.status, 200, inspected.text);
  const body = {
    revisionId: inspected.body.revisionId,
    confirmedByHuman: true,
    requestId,
    rows: [row({ supplierId: supplier.id, productId: product.id, quantity: 2, unitCost: 10 })],
  };
  const [first, second] = await Promise.all([confirm(body), confirm(body)]);
  assert.deepEqual([first.status, second.status].sort((a, b) => a - b), [200, 409]);
  const winner = first.status === 200 ? first : second;
  assert.equal(await Quote.countDocuments({ requestId }), 1);
  const evidence = await ImportEvidence.findById(inspected.body.evidence.id).lean();
  assert.equal(evidence?.status, 'linked');
  assert.equal(evidence?.quoteIds.length, 1);
  const quote = await Quote.findById(winner.body.offers[0].id).lean();
  assert.equal(quote?.attachment, inspected.body.evidence.fileName);
  assert.ok(fs.existsSync(path.join(uploadDir, inspected.body.evidence.fileName)));
});

test('el reemplazo manual de un adjunto no borra un archivo de evidencia referenciado', async t => {
  if (skip(t)) return;
  const { requestId, product, supplier } = await seed({ quantity: 10 });
  const evidencePdf = await buildTextPdf(['Producto  Costo', 'Evidencia  10.00']);
  const inspected = await inspect(evidencePdf, 'manual.pdf', 'application/pdf');
  const confirmed = await confirm({
    revisionId: inspected.body.revisionId,
    confirmedByHuman: true,
    requestId,
    rows: [row({ supplierId: supplier.id, productId: product.id, quantity: 2, unitCost: 10 })],
  });
  assert.equal(confirmed.status, 200, confirmed.text);
  const evidenceFile = inspected.body.evidence.fileName;
  const quoteId = confirmed.body.offers[0].id;

  const replacement = await request(app)
    .post(`/api/quotes/${quoteId}/attachment`)
    .attach('file', await buildTextPdf(['Adjunto manual nuevo']), { filename: 'manual-nuevo.pdf', contentType: 'application/pdf' });
  assert.equal(replacement.status, 200, replacement.text);
  assert.equal(replacement.body.previousCleanup, 'kept-evidence');
  assert.notEqual(replacement.body.attachment, evidenceFile);
  assert.ok(fs.existsSync(path.join(uploadDir, evidenceFile)), 'el archivo de evidencia sigue en disco');
  assert.equal((await ImportEvidence.findById(inspected.body.evidence.id).lean())?.status, 'linked');
  const quote = await Quote.findById(quoteId).lean();
  assert.equal(quote?.attachment, replacement.body.attachment);
  assert.deepEqual(fileBytes(evidenceFile), evidencePdf);
});

test('la evidencia histórica se conserva tras reemplazar el adjunto y solo se purga sin ofertas', async t => {
  if (skip(t)) return;
  const { requestId, product, supplier } = await seed({ quantity: 10 });
  const evidencePdf = await buildTextPdf(['Producto  Costo', 'Histórica  10.00']);
  const inspected = await inspect(evidencePdf, 'historica.pdf', 'application/pdf');
  assert.equal(inspected.status, 200, inspected.text);
  const confirmed = await confirm({
    revisionId: inspected.body.revisionId,
    confirmedByHuman: true,
    requestId,
    rows: [row({ supplierId: supplier.id, productId: product.id, quantity: 2, unitCost: 10 })],
  });
  assert.equal(confirmed.status, 200, confirmed.text);
  const evidenceFile = inspected.body.evidence.fileName;
  const evidenceId = inspected.body.evidence.id;
  const quoteId = confirmed.body.offers[0].id;
  assert.ok(fs.existsSync(path.join(uploadDir, evidenceFile)));

  // Reemplazo manual: el archivo importado deja de ser el adjunto actual, pero
  // la oferta y el registro histórico `quoteIds` siguen existiendo.
  const manualBytes = await buildTextPdf(['Adjunto manual nuevo']);
  const replacement = await request(app)
    .post(`/api/quotes/${quoteId}/attachment`)
    .attach('file', manualBytes, { filename: 'manual-historica.pdf', contentType: 'application/pdf' });
  assert.equal(replacement.status, 200, replacement.text);
  assert.equal(replacement.body.previousCleanup, 'kept-evidence');
  assert.equal(await Quote.exists({ attachment: evidenceFile }), null, 'ya no es el adjunto actual');
  const storedEvidence = await ImportEvidence.findById(evidenceId).lean();
  assert.equal(storedEvidence?.status, 'linked');
  assert.deepEqual((storedEvidence?.quoteIds ?? []).map(String), [quoteId]);
  assert.deepEqual(fileBytes(evidenceFile), evidencePdf, 'el archivo histórico conserva sus bytes');

  // Más de 30 días simulados: aunque el adjunto actual ya no apunta al archivo,
  // el historial de la oferta lo protege. La limpieza no debe borrarlo.
  const later = new Date(Date.now() + 31 * 24 * 60 * 60 * 1000);
  const retained = await cleanupImportEvidence({
    uploadDir,
    logger: silentLogger,
    now: later,
    policy: { ...zeroPolicy, linkedOrphanGraceMs: 0 },
  });
  assert.ok(retained.keptReferenced >= 1, JSON.stringify(retained));
  assert.ok((retained.reasons['referenciada-por-oferta-historica'] ?? 0) >= 1, JSON.stringify(retained));
  assert.equal((await ImportEvidence.findById(evidenceId).lean())?.status, 'linked', 'no se reutiliza ni se marca purged');
  assert.ok(fs.existsSync(path.join(uploadDir, evidenceFile)), 'el documento histórico sigue en disco');
  assert.deepEqual(fileBytes(evidenceFile), evidencePdf);
  const quote = await Quote.findById(quoteId).lean();
  assert.equal(quote?.attachment, replacement.body.attachment);
  assert.ok(fs.existsSync(path.join(uploadDir, quote!.attachment!)), 'la limpieza no toca el adjunto manual');

  // Si la oferta asociada desaparece, el mismo registro deja de tener
  // referencias y la limpieza sí puede purgarlo. Se elimina solo esta oferta de
  // la base temporal y exclusiva de la prueba.
  const deleted = await Quote.deleteOne({ _id: quoteId });
  assert.equal(deleted.deletedCount, 1);
  assert.equal(await Quote.exists({ _id: quoteId }), null);
  const purged = await cleanupImportEvidence({
    uploadDir,
    logger: silentLogger,
    now: later,
    policy: zeroPolicy,
  });
  assert.ok(purged.purged >= 1, JSON.stringify(purged));
  assert.equal((await ImportEvidence.findById(evidenceId).lean())?.status, 'purged');
  assert.ok(!fs.existsSync(path.join(uploadDir, evidenceFile)), 'sin ofertas que lo referencien se purga');
  assert.ok(fs.existsSync(path.join(uploadDir, quote!.attachment!)), 'el adjunto manual no es evidencia y permanece');
});

