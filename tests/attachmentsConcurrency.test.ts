// Prueba de integración con MongoDB real: dos reemplazos simultáneos compiten por el
// mismo adjunto. La base y el directorio temporal son exclusivos de esta prueba y se
// eliminan al final; no se toca ninguna otra base ni archivo.

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import mongoose from 'mongoose';
import request from 'supertest';
import { createAttachmentsRouter } from '../src/attachments';
import { Quote } from '../src/models';
import { buildTextPdf, listFiles, makeTempDir } from './helpers/files';
import { testMongoUri } from './testMongo';

const databaseName = `prover_attach_concurrency_test_${process.pid}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
const uri = testMongoUri(databaseName);
const uploadDir = makeTempDir('prover-attachment-concurrency-');

let mongoAvailable = false;

before(async () => {
  try {
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 2000 });
    mongoAvailable = mongoose.connection.readyState === 1;
  } catch {
    mongoAvailable = false;
  }
});

after(async () => {
  try {
    // Solo se elimina la base única de esta prueba; nunca admin/config/local ni bases ajenas.
    const ownDatabase = databaseName.startsWith('prover_attach_concurrency_test_')
      && mongoose.connection.name === databaseName;
    if (mongoAvailable && mongoose.connection.readyState !== 0 && ownDatabase) {
      await mongoose.connection.dropDatabase();
    }
  } finally {
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
    // Solo se borra el directorio temporal creado con el prefijo propio de esta prueba.
    if (path.basename(uploadDir).startsWith('prover-attachment-concurrency-')) {
      fs.rmSync(uploadDir, { recursive: true, force: true });
    }
  }
});

test('dos reemplazos simultáneos en MongoDB real: gana uno, el otro recibe 409 y se limpia', { timeout: 60_000 }, async t => {
  if (!mongoAvailable) return t.skip('MongoDB local no disponible en 127.0.0.1:27017');
  assert.equal(mongoose.connection.name, databaseName);

  const previous = 'anterior.pdf';
  fs.writeFileSync(path.join(uploadDir, previous), await buildTextPdf(['Adjunto anterior']));

  const quote = await Quote.create({
    requestId: new mongoose.Types.ObjectId(),
    supplierId: new mongoose.Types.ObjectId(),
    items: [{ productId: new mongoose.Types.ObjectId(), quantity: 1, unitCost: 100 }],
    extraCharges: 0,
    deliveryDays: 1,
    paymentTerms: 'Contado',
    sourceChannel: 'correo',
    attachment: previous,
    total: 100,
  });

  const app = express();
  app.use('/api/quotes', createAttachmentsRouter({ uploadDir, logger: { warn: () => undefined } }));
  const upload = (buffer: Buffer, filename: string) => request(app)
    .post(`/api/quotes/${quote.id}/attachment`)
    .attach('file', buffer, { filename, contentType: 'application/pdf' });

  // Barrera de escritura: ambas peticiones ya leyeron el mismo adjunto anterior antes de
  // que cualquiera intente el compare-and-set. Las lecturas y el findOneAndUpdate
  // condicional son reales contra MongoDB; solo se sincroniza el instante de la escritura.
  const originalFindOneAndUpdate = Quote.findOneAndUpdate;
  const model = Quote as unknown as { findOneAndUpdate: (...args: unknown[]) => Promise<unknown> };
  let pendingUpdates = 0;
  let releaseUpdates: () => void = () => undefined;
  const bothUpdatesReady = new Promise<void>(resolve => { releaseUpdates = resolve; });
  const safety = setTimeout(releaseUpdates, 10_000);
  model.findOneAndUpdate = async (...args: unknown[]) => {
    pendingUpdates += 1;
    if (pendingUpdates === 2) releaseUpdates();
    await bothUpdatesReady;
    return (originalFindOneAndUpdate as unknown as (...inner: unknown[]) => mongoose.Query<unknown, unknown>)
      .apply(Quote, args)
      .exec();
  };

  try {
    const [first, second] = await Promise.all([
      upload(await buildTextPdf(['Reemplazo A']), 'a.pdf'),
      upload(await buildTextPdf(['Reemplazo B']), 'b.pdf'),
    ]);

    assert.deepEqual([first.status, second.status].sort((a, b) => a - b), [200, 409]);
    const winner = first.status === 200 ? first : second;
    const loser = first.status === 409 ? first : second;
    assert.match(loser.body.error, /adjunto ganador/);
    assert.equal(winner.body.previousCleanup, 'removed');

    const persisted = await Quote.findById(quote._id).lean();
    assert.ok(persisted);
    assert.equal(persisted.attachment, winner.body.attachment, 'MongoDB debe conservar el archivo ganador');
    assert.equal(await Quote.countDocuments({ attachment: previous }), 0, 'el anterior ya no debe estar referenciado');
    assert.equal(await Quote.countDocuments({ attachment: winner.body.attachment }), 1);

    assert.deepEqual(listFiles(uploadDir), [winner.body.attachment], 'solo queda el archivo ganador');
    assert.ok(!fs.existsSync(path.join(uploadDir, previous)), 'el anterior se elimina tras ganar');
    assert.ok(fs.statSync(path.join(uploadDir, winner.body.attachment)).size > 0);
  } finally {
    clearTimeout(safety);
    model.findOneAndUpdate = originalFindOneAndUpdate as unknown as (...args: unknown[]) => Promise<unknown>;
  }
});
