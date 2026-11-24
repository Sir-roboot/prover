import test, { afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import request from 'supertest';
import { ImportEvidence, Quote } from '../src/models';
import { createAttachmentsRouter, type AttachmentsRouterOptions } from '../src/attachments';
import { buildCsv, buildJpeg, buildPng, buildTextPdf, buildXlsx, corruptedPdf, fakeJpeg, fakePng, fakeXlsx, listFiles, makeTempDir, oversizePdf } from './helpers/files';

const quoteId = '507f1f77bcf86cd799439031';

function buildApp(uploadDir: string, options: Omit<AttachmentsRouterOptions, 'uploadDir'> = {}) {
  const app = express();
  app.use('/api/quotes', createAttachmentsRouter({ uploadDir, ...options }));
  return app;
}

function upload(app: express.Express, buffer: Buffer, filename: string, contentType: string, id = quoteId) {
  return request(app).post(`/api/quotes/${id}/attachment`).attach('file', buffer, { filename, contentType });
}

function mockQuote(attachment: string | undefined, update?: (change: { attachment: string }) => unknown) {
  mock.method(Quote, 'findById', (() => Promise.resolve({ _id: quoteId, id: quoteId, attachment })) as never);
  mock.method(Quote, 'findOneAndUpdate', ((_filter: unknown, change: { $set: { attachment: string } }) => Promise.resolve(
    update ? update(change.$set) : { _id: quoteId, id: quoteId, attachment: change.$set.attachment },
  )) as never);
}

const silentLogger = { warn: () => undefined };

afterEach(() => mock.restoreAll());

test('valida el ID antes de escribir el archivo', async () => {
  const uploadDir = makeTempDir();
  const app = buildApp(uploadDir, { logger: silentLogger });
  const pdf = await buildTextPdf(['Cotización 1']);
  const response = await upload(app, pdf, 'cotizacion.pdf', 'application/pdf', 'no-es-id');
  assert.equal(response.status, 400);
  assert.deepEqual(response.body, { error: 'ID inválido' });
  assert.deepEqual(listFiles(uploadDir), []);
});

test('acepta PDF, CSV, XLSX, JPG y PNG con contenido real', async () => {
  const cases = [
    { buffer: await buildTextPdf(['Producto  Costo']), filename: 'cotizacion.pdf', contentType: 'application/pdf', type: 'pdf' },
    { buffer: buildCsv([['producto', 'costo'], ['Café', '12.50']]), filename: 'cotizacion.csv', contentType: 'text/csv', type: 'csv' },
    { buffer: await buildXlsx([['producto', 'costo'], ['Café', 12.5]]), filename: 'cotizacion.xlsx', contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', type: 'xlsx' },
    { buffer: buildJpeg(['Cotización 2']), filename: 'cotizacion.jpg', contentType: 'image/jpeg', type: 'jpeg' },
    { buffer: buildPng(['Cotización 3']), filename: 'cotizacion.png', contentType: 'image/png', type: 'png' },
  ];
  for (const item of cases) {
    mock.restoreAll();
    const uploadDir = makeTempDir();
    const app = buildApp(uploadDir, { logger: silentLogger });
    mockQuote(undefined);
    const response = await upload(app, item.buffer, item.filename, item.contentType);
    assert.equal(response.status, 200, `${item.type}: ${JSON.stringify(response.body)}`);
    assert.equal(response.body.type, item.type);
    assert.equal(response.body.previousCleanup, 'none');
    assert.equal(listFiles(uploadDir).length, 1, `${item.type}: debe quedar un archivo`);
  }
});

test('rechaza contenido que no coincide con el MIME declarado y limpia el archivo nuevo', async () => {
  const uploadDir = makeTempDir();
  const app = buildApp(uploadDir, { logger: silentLogger });
  const response = await upload(app, buildCsv([['a', 'b'], ['1', '2']]), 'falsa.pdf', 'application/pdf');
  assert.equal(response.status, 400);
  assert.match(response.body.error, /no corresponde al tipo declarado/);
  assert.deepEqual(listFiles(uploadDir), []);
});

test('rechaza archivos corruptos con firma válida y no deja residuos', async () => {
  const cases = [
    { buffer: corruptedPdf(), filename: 'roto.pdf', contentType: 'application/pdf' },
    { buffer: fakeXlsx(), filename: 'roto.xlsx', contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
    { buffer: fakePng(), filename: 'roto.png', contentType: 'image/png' },
    { buffer: fakeJpeg(), filename: 'roto.jpg', contentType: 'image/jpeg' },
  ];
  for (const item of cases) {
    const uploadDir = makeTempDir();
    const app = buildApp(uploadDir, { logger: silentLogger });
    const response = await upload(app, item.buffer, item.filename, item.contentType);
    assert.equal(response.status, 400, `${item.filename}: ${JSON.stringify(response.body)}`);
    assert.deepEqual(listFiles(uploadDir), [], `${item.filename}: no debe quedar archivo`);
  }
});

test('rechaza más de 5 MB y archivos con extensión inconsistente', async () => {
  const uploadDir = makeTempDir();
  const app = buildApp(uploadDir, { logger: silentLogger });
  const oversize = await upload(app, oversizePdf(), 'grande.pdf', 'application/pdf');
  assert.equal(oversize.status, 400);
  assert.match(oversize.body.error, /5 MB/);
  assert.deepEqual(listFiles(uploadDir), []);

  const png = buildPng(['PNG real']);
  const mismatch = await upload(app, png, 'imagen.jpg', 'image/png');
  assert.equal(mismatch.status, 400);
  assert.match(mismatch.body.error, /extensión/);
  assert.deepEqual(listFiles(uploadDir), []);
});

test('si MongoDB falla al reemplazar, elimina el archivo nuevo y conserva el anterior', async () => {
  const uploadDir = makeTempDir();
  const previous = 'anterior.pdf';
  const previousBytes = await buildTextPdf(['Adjunto anterior']);
  fs.writeFileSync(path.join(uploadDir, previous), previousBytes);
  mock.method(Quote, 'findById', (() => Promise.resolve({ _id: quoteId, id: quoteId, attachment: previous })) as never);
  mock.method(Quote, 'findOneAndUpdate', (() => Promise.reject(new Error('mongo caído'))) as never);
  const app = buildApp(uploadDir, { logger: silentLogger });

  const response = await upload(app, await buildTextPdf(['Adjunto nuevo']), 'nuevo.pdf', 'application/pdf');
  assert.equal(response.status, 500);
  assert.deepEqual(response.body, { error: 'Error interno del servidor' });
  assert.deepEqual(listFiles(uploadDir), [previous]);
  assert.deepEqual(fs.readFileSync(path.join(uploadDir, previous)), previousBytes);
});

test('un fallo al limpiar el archivo nuevo no oculta el error de MongoDB', async () => {
  const uploadDir = makeTempDir();
  const previous = 'anterior.pdf';
  fs.writeFileSync(path.join(uploadDir, previous), await buildTextPdf(['Adjunto anterior']));
  mock.method(Quote, 'findById', (() => Promise.resolve({ _id: quoteId, id: quoteId, attachment: previous })) as never);
  mock.method(Quote, 'findOneAndUpdate', (() => Promise.reject(new Error('mongo caído'))) as never);
  const warnings: string[] = [];
  const app = buildApp(uploadDir, {
    logger: { warn: message => warnings.push(message) },
    fileOperations: { unlink: () => Promise.reject(Object.assign(new Error('EACCES'), { code: 'EACCES' })) },
  });

  const response = await upload(app, await buildTextPdf(['Adjunto nuevo']), 'nuevo.pdf', 'application/pdf');
  assert.equal(response.status, 500);
  assert.deepEqual(response.body, { error: 'Error interno del servidor' });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /No se pudo eliminar el archivo recién subido/);
  const remaining = listFiles(uploadDir);
  assert.equal(remaining.length, 2, 'el anterior se conserva y el nuevo no pudo limpiarse');
  assert.ok(remaining.includes(previous));
});

test('reemplaza el adjunto y elimina el anterior solo después de persistir', async () => {
  const uploadDir = makeTempDir();
  const previous = 'anterior.pdf';
  fs.writeFileSync(path.join(uploadDir, previous), await buildTextPdf(['Adjunto anterior']));
  mockQuote(previous);
  mock.method(Quote, 'exists', (() => Promise.resolve(false)) as never);
  const app = buildApp(uploadDir, { logger: silentLogger });

  const response = await upload(app, await buildTextPdf(['Adjunto nuevo']), 'nuevo.pdf', 'application/pdf');
  assert.equal(response.status, 200);
  assert.equal(response.body.previousCleanup, 'removed');
  assert.notEqual(response.body.attachment, previous);
  assert.ok(!fs.existsSync(path.join(uploadDir, previous)), 'el anterior debe eliminarse');
  assert.ok(fs.existsSync(path.join(uploadDir, response.body.attachment)), 'el nuevo debe permanecer');
});

test('un nombre import-* sin registro de evidencia se limpia como adjunto manual', async () => {
  const uploadDir = makeTempDir();
  const previous = `import-${crypto.randomUUID()}.pdf`;
  fs.writeFileSync(path.join(uploadDir, previous), await buildTextPdf(['Adjunto manual con prefijo']));
  mockQuote(previous);
  mock.method(Quote, 'exists', (() => Promise.resolve(false)) as never);
  // El nombre parece evidencia, pero no existe un registro vigente: no debe
  // confundirse con un documento retenido.
  mock.method(ImportEvidence, 'exists', (() => Promise.resolve(null)) as never);
  const app = buildApp(uploadDir, { logger: silentLogger });

  const response = await upload(app, await buildTextPdf(['Adjunto nuevo']), 'nuevo.pdf', 'application/pdf');
  assert.equal(response.status, 200);
  assert.equal(response.body.previousCleanup, 'removed');
  assert.ok(!fs.existsSync(path.join(uploadDir, previous)), 'un nombre import-* sin ImportEvidence no se protege');
  assert.ok(fs.existsSync(path.join(uploadDir, response.body.attachment)));
});

test('dos reemplazos simultáneos: solo uno persiste y el perdedor elimina su archivo', async () => {
  const uploadDir = makeTempDir();
  const previous = 'anterior.pdf';
  fs.writeFileSync(path.join(uploadDir, previous), await buildTextPdf(['Adjunto anterior']));

  let currentAttachment: string | undefined = previous;
  let reads = 0;
  let releaseReads: () => void = () => undefined;
  const bothRead = new Promise<void>(resolve => { releaseReads = resolve; });
  mock.method(Quote, 'findById', (() => {
    // Ambas peticiones capturan el mismo adjunto anterior antes de intentar escribir.
    const snapshot = { _id: quoteId, id: quoteId, attachment: currentAttachment };
    reads += 1;
    if (reads === 2) releaseReads();
    return bothRead.then(() => snapshot);
  }) as never);
  mock.method(Quote, 'findOneAndUpdate', ((filter: { attachment: string | null }, change: { $set: { attachment: string } }) => {
    // Emula el compare-and-set atómico de MongoDB: comparar y escribir sin intercalado.
    if ((currentAttachment ?? null) !== filter.attachment) return Promise.resolve(null);
    currentAttachment = change.$set.attachment;
    return Promise.resolve({ _id: quoteId, id: quoteId, attachment: currentAttachment });
  }) as never);
  mock.method(Quote, 'exists', ((filter: { _id?: unknown }) => Promise.resolve(
    filter._id === quoteId ? { _id: quoteId } : null,
  )) as never);

  const app = buildApp(uploadDir, { logger: silentLogger });
  const [first, second] = await Promise.all([
    upload(app, await buildTextPdf(['Reemplazo A']), 'a.pdf', 'application/pdf'),
    upload(app, await buildTextPdf(['Reemplazo B']), 'b.pdf', 'application/pdf'),
  ]);

  assert.deepEqual([first.status, second.status].sort(), [200, 409]);
  const winner = first.status === 200 ? first : second;
  const loser = first.status === 409 ? first : second;
  assert.match(loser.body.error, /adjunto ganador/);
  assert.equal(currentAttachment, winner.body.attachment, 'la base debe conservar el archivo ganador');
  assert.equal(winner.body.previousCleanup, 'removed');
  assert.deepEqual(listFiles(uploadDir), [winner.body.attachment], 'solo debe quedar el adjunto ganador');
});

test('limpieza compensatoria: al perder la carrera elimina el nuevo y conserva el anterior', async () => {
  const uploadDir = makeTempDir();
  const previous = 'anterior.pdf';
  const previousBytes = await buildTextPdf(['Adjunto anterior']);
  fs.writeFileSync(path.join(uploadDir, previous), previousBytes);
  mock.method(Quote, 'findById', (() => Promise.resolve({ _id: quoteId, id: quoteId, attachment: previous })) as never);
  mock.method(Quote, 'findOneAndUpdate', (() => Promise.resolve(null)) as never);
  mock.method(Quote, 'exists', (() => Promise.resolve({ _id: quoteId })) as never);
  const warnings: string[] = [];
  const app = buildApp(uploadDir, { logger: { warn: message => warnings.push(message) } });

  const response = await upload(app, await buildTextPdf(['Reemplazo perdedor']), 'perdedor.pdf', 'application/pdf');
  assert.equal(response.status, 409);
  assert.match(response.body.error, /adjunto ganador/);
  assert.deepEqual(listFiles(uploadDir), [previous], 'el perdedor no deja archivo nuevo y el anterior sigue para el ganador');
  assert.deepEqual(fs.readFileSync(path.join(uploadDir, previous)), previousBytes);
  assert.deepEqual(warnings, []);
});

test('si falla la limpieza compensatoria, responde 409 y reporta el archivo sin referencia', async () => {
  const uploadDir = makeTempDir();
  const previous = 'anterior.pdf';
  fs.writeFileSync(path.join(uploadDir, previous), await buildTextPdf(['Adjunto anterior']));
  mock.method(Quote, 'findById', (() => Promise.resolve({ _id: quoteId, id: quoteId, attachment: previous })) as never);
  mock.method(Quote, 'findOneAndUpdate', (() => Promise.resolve(null)) as never);
  mock.method(Quote, 'exists', (() => Promise.resolve({ _id: quoteId })) as never);
  const warnings: string[] = [];
  const app = buildApp(uploadDir, {
    logger: { warn: message => warnings.push(message) },
    fileOperations: { unlink: () => Promise.reject(Object.assign(new Error('EACCES'), { code: 'EACCES' })) },
  });

  const response = await upload(app, await buildTextPdf(['Reemplazo perdedor']), 'perdedor.pdf', 'application/pdf');
  assert.equal(response.status, 409, 'el fallo de limpieza no debe ocultar el conflicto');
  assert.match(response.body.error, /adjunto ganador/);
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /No se pudo eliminar el archivo recién subido/);
  assert.match(warnings[1], /limpieza manual/);
  const remaining = listFiles(uploadDir);
  assert.equal(remaining.length, 2, 'el anterior se conserva y el nuevo queda reportado para limpieza manual');
  assert.ok(remaining.includes(previous));
});

test('si no se puede limpiar el anterior, el reemplazo se informa y el previo se conserva', async () => {
  const uploadDir = makeTempDir();
  const previous = 'anterior.pdf';
  fs.writeFileSync(path.join(uploadDir, previous), await buildTextPdf(['Adjunto anterior']));
  mockQuote(previous);
  mock.method(Quote, 'exists', (() => Promise.resolve(false)) as never);
  const warnings: string[] = [];
  const app = buildApp(uploadDir, {
    logger: { warn: message => warnings.push(message) },
    fileOperations: { unlink: () => Promise.reject(Object.assign(new Error('EACCES'), { code: 'EACCES' })) },
  });

  const response = await upload(app, await buildTextPdf(['Adjunto nuevo']), 'nuevo.pdf', 'application/pdf');
  assert.equal(response.status, 200);
  assert.equal(response.body.previousCleanup, 'cleanup-failed');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /No se pudo eliminar el adjunto anterior/);
  const remaining = listFiles(uploadDir);
  assert.ok(remaining.includes(previous));
  assert.ok(remaining.includes(response.body.attachment));
});

test('conserva el anterior cuando otra cotización lo referencia', async () => {
  const uploadDir = makeTempDir();
  const previous = 'compartido.pdf';
  fs.writeFileSync(path.join(uploadDir, previous), await buildTextPdf(['Compartido']));
  mockQuote(previous);
  mock.method(Quote, 'exists', (() => Promise.resolve({ _id: 'otra' })) as never);
  const app = buildApp(uploadDir, { logger: silentLogger });

  const response = await upload(app, await buildTextPdf(['Nuevo']), 'nuevo.pdf', 'application/pdf');
  assert.equal(response.status, 200);
  assert.equal(response.body.previousCleanup, 'kept-shared');
  assert.ok(listFiles(uploadDir).includes(previous));
});

test('responde 404 y limpia el nuevo si la cotización desaparece al actualizar', async () => {
  const uploadDir = makeTempDir();
  mockQuote(undefined, () => null);
  mock.method(Quote, 'exists', (() => Promise.resolve(null)) as never);
  const app = buildApp(uploadDir, { logger: silentLogger });
  const response = await upload(app, await buildTextPdf(['Nuevo']), 'nuevo.pdf', 'application/pdf');
  assert.equal(response.status, 404);
  assert.deepEqual(listFiles(uploadDir), []);
});

test('rechaza MIME no permitido sin escribir archivos', async () => {
  const uploadDir = makeTempDir();
  const app = buildApp(uploadDir, { logger: silentLogger });
  const response = await upload(app, Buffer.from('PK'), 'archivo.zip', 'application/zip');
  assert.equal(response.status, 400);
  assert.deepEqual(listFiles(uploadDir), []);
});

test('responde 404 y limpia el archivo cuando la cotización no existe', async () => {
  const uploadDir = makeTempDir();
  const app = buildApp(uploadDir, { logger: silentLogger });
  mock.method(Quote, 'findById', (() => Promise.resolve(null)) as never);
  const response = await upload(app, await buildTextPdf(['X']), 'cotizacion.pdf', 'application/pdf');
  assert.equal(response.status, 404);
  assert.deepEqual(response.body, { error: 'Cotización no encontrada' });
  assert.deepEqual(listFiles(uploadDir), []);
});

test('descarga el adjunto existente sin exponer rutas fuera del directorio', async () => {
  // El archivo secreto y el directorio de adjuntos son hermanos dentro de una
  // carpeta temporal exclusiva. No se usa el directorio temporal compartido ni
  // se sobrescribe un nombre fijo de otra prueba.
  const base = fs.realpathSync(makeTempDir('prover-attachment-download-'));
  const uploadDir = path.join(base, 'upload');
  fs.mkdirSync(uploadDir);
  const stored = 'adjunto.pdf';
  const bytes = await buildTextPdf(['Contenido descargable']);
  fs.writeFileSync(path.join(uploadDir, stored), bytes);
  mock.method(Quote, 'findById', (() => Promise.resolve({ _id: quoteId, id: quoteId, attachment: stored })) as never);
  const app = buildApp(uploadDir, { logger: silentLogger });

  const response = await request(app).get(`/api/quotes/${quoteId}/attachment`);
  assert.equal(response.status, 200);
  assert.match(response.headers['content-disposition'] ?? '', /attachment/);
  assert.deepEqual(response.body, bytes);

  const secretPath = path.join(base, 'secreto-prover.pdf');
  fs.writeFileSync(secretPath, bytes);
  try {
    mock.restoreAll();
    mock.method(Quote, 'findById', (() => Promise.resolve({ _id: quoteId, id: quoteId, attachment: '../secreto-prover.pdf' })) as never);
    const traversal = await request(app).get(`/api/quotes/${quoteId}/attachment`);
    assert.equal(traversal.status, 404);
    assert.deepEqual(traversal.body, { error: 'Adjunto no encontrado' });
    assert.deepEqual(fs.readFileSync(secretPath), bytes, 'el archivo hermano no se modifica');
  } finally {
    // Solo se elimina la carpeta creada por esta prueba, tras verificar su ruta.
    const ownRoot = path.resolve(base);
    if (path.basename(ownRoot).startsWith('prover-attachment-download-')
      && path.dirname(ownRoot) === path.resolve(os.tmpdir())) {
      fs.rmSync(ownRoot, { recursive: true, force: true });
    }
  }
});

test('descarga desde un directorio con punto en la ruta', async () => {
  const base = makeTempDir();
  const uploadDir = path.join(base, '.privado');
  fs.mkdirSync(uploadDir);
  const stored = 'adjunto.pdf';
  const bytes = await buildTextPdf(['Contenido en carpeta oculta']);
  fs.writeFileSync(path.join(uploadDir, stored), bytes);
  mock.method(Quote, 'findById', (() => Promise.resolve({ _id: quoteId, id: quoteId, attachment: stored })) as never);
  const app = buildApp(uploadDir, { logger: silentLogger });
  const response = await request(app).get(`/api/quotes/${quoteId}/attachment`);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.deepEqual(response.body, bytes);
});

test('responde 404 para adjunto ausente, archivo inexistente o cotización inexistente', async () => {
  const uploadDir = makeTempDir();
  const app = buildApp(uploadDir, { logger: silentLogger });

  mock.method(Quote, 'findById', (() => Promise.resolve({ _id: quoteId, id: quoteId })) as never);
  const noAttachment = await request(app).get(`/api/quotes/${quoteId}/attachment`);
  assert.equal(noAttachment.status, 404);
  assert.deepEqual(noAttachment.body, { error: 'La cotización no tiene adjunto' });

  mock.restoreAll();
  mock.method(Quote, 'findById', (() => Promise.resolve({ _id: quoteId, id: quoteId, attachment: 'no-existe.pdf' })) as never);
  const missing = await request(app).get(`/api/quotes/${quoteId}/attachment`);
  assert.equal(missing.status, 404);
  assert.deepEqual(missing.body, { error: 'Adjunto no encontrado' });

  mock.restoreAll();
  mock.method(Quote, 'findById', (() => Promise.resolve(null)) as never);
  const noQuote = await request(app).get(`/api/quotes/${quoteId}/attachment`);
  assert.equal(noQuote.status, 404);
  assert.deepEqual(noQuote.body, { error: 'Cotización no encontrada' });
});


