import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import { extractOfferFile } from '../src/imports/extract';
import { ocrInstallation, selfTestOcr, shutdownOcr } from '../src/imports/ocr';
import { createImportsRouter } from '../src/imports/router';
import { buildJpeg, buildPng, buildScannedPdf } from './helpers/files';

// El OCR real tarda más que una prueba unitaria normal; el worker se cierra al final.
after(async () => shutdownOcr());

test('OCR: instalación y datos de idioma disponibles localmente', () => {
  const installation = ocrInstallation();
  assert.equal(installation.available, true);
  assert.deepEqual(installation.languages, ['spa', 'eng']);
  assert.match(installation.engine, /tesseract/);
  assert.equal(installation.reason, undefined);
});

test('OCR: autoprueba real reconoce una imagen generada, sin simulación', { timeout: 180_000 }, async () => {
  const result = await selfTestOcr();
  assert.equal(result.matched, true, `texto OCR: ${result.text}`);
  assert.match(result.text, /PROVER/i);
  assert.ok(result.confidence > 0);
  assert.ok(result.durationMs > 0);
});

test('OCR: imagen PNG se procesa localmente y devuelve texto revisable', { timeout: 180_000 }, async () => {
  const extraction = await extractOfferFile({ fileName: 'cotizacion.png', buffer: buildPng(['Cotizacion 123', 'Costo unitario 45.50']) });
  assert.equal(extraction.format, 'image');
  assert.equal(extraction.requiresOcr, true);
  assert.equal(extraction.ocr.applied, true);
  assert.equal(extraction.ocr.engine, ocrInstallation().engine);
  assert.ok(extraction.ocr.confidence !== null && extraction.ocr.confidence > 0);
  assert.match(extraction.text ?? '', /123/);
  assert.match(extraction.text ?? '', /45[.,]50/);
  assert.ok(extraction.limitations.some(item => /OCR local/.test(item)));
  assert.equal(extraction.persisted, false);
});

test('OCR: imagen JPEG se procesa localmente', { timeout: 180_000 }, async () => {
  const extraction = await extractOfferFile({ fileName: 'cotizacion.jpg', buffer: buildJpeg(['Proveedor Central', 'Total 250.00']) });
  assert.equal(extraction.format, 'image');
  assert.equal(extraction.ocr.applied, true);
  assert.match(extraction.text ?? '', /Proveedor|Central/i);
});

test('OCR: PDF escaneado se rasteriza y se reconoce con revisión obligatoria', { timeout: 240_000 }, async () => {
  const bytes = await buildScannedPdf(['Cotizacion escaneada 456', 'Costo 78.90']);
  const extraction = await extractOfferFile({ fileName: 'escaneado.pdf', buffer: bytes });
  assert.equal(extraction.format, 'pdf-scanned');
  assert.equal(extraction.requiresOcr, true);
  assert.equal(extraction.ocr.applied, true);
  assert.equal(extraction.ocr.pagesOccluded, 1);
  assert.ok(extraction.ocr.confidence !== null && extraction.ocr.confidence > 0);
  assert.match(extraction.text ?? '', /456/);
  assert.match(extraction.text ?? '', /78[.,]90/);
  assert.ok(extraction.limitations.some(item => /confirmación humana/i.test(item)));
});

test('OCR: el endpoint de autoprueba valida la instalación ejecutándose', { timeout: 180_000 }, async () => {
  const app = express();
  app.use('/api/imports', createImportsRouter());
  const response = await request(app).post('/api/imports/ocr-check');
  assert.equal(response.status, 200);
  assert.equal(response.body.matched, true, `texto OCR: ${response.body.text}`);
  assert.match(response.body.note, /OCR real/);
});
