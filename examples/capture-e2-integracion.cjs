#!/usr/bin/env node
/**
 * Captura HTTP real y reproducible para la evidencia E2 de PROVEr.
 *
 * Requisitos:
 * - Servidor PROVEr escuchando en PROVER_BASE_URL y conectado a una réplica
 *   aislada de MongoDB cuyo nombre de base empiece con `prover_e2_evidencia_`.
 * - MongoDB accesible en PROVER_EVIDENCE_MONGODB para verificar y eliminar la
 *   base temporal al terminar.
 * - Playwright Core y Edge ya instalados en el espacio de trabajo.
 *
 * Uso:
 *   node examples/capture-e2-integracion.cjs <ruta/evidencia.json>
 *   node examples/capture-e2-integracion.cjs <ruta/evidencia.json> --render-only
 *
 * Variables:
 *   PROVER_BASE_URL=http://127.0.0.1:3325
 *   PROVER_EVIDENCE_DATABASE=prover_e2_evidencia_20261124_abcdef
 *   PROVER_EVIDENCE_MONGODB=mongodb://127.0.0.1:27018
 *   PROVER_EVIDENCE_UPLOAD_DIR=<directorio temporal usado por el servidor>
 *   PROVER_EVIDENCE_PAGES_DIR=<destino de las capturas paginadas (solo --render-only)>
 *
 * Modo reproducible sin servidor previo (opcional):
 *   PROVER_EVIDENCE_MANAGE_SERVER=1
 *   PROVER_EVIDENCE_PORT=3326
 *   PROVER_EVIDENCE_SERVER_ENTRY=dist/server.js
 *
 * Con `PROVER_EVIDENCE_MANAGE_SERVER=1` el script arranca `node dist/server.js`
 * en 127.0.0.1 con PORT, MONGODB_URI (la base temporal) y PROVER_UPLOAD_DIR
 * dedicados, espera /api/health, y lo detiene al terminar. No escribe `.env`
 * ni toca configuración global. En ese modo PROVER_EVIDENCE_UPLOAD_DIR es
 * obligatorio y debe ser un directorio temporal dedicado (se elimina al final).
 *
 * `--render-only` no ejecuta HTTP, no abre MongoDB y no modifica el JSON de
 * evidencia: lee los registros ya capturados y genera únicamente capturas PNG
 * paginadas y un manifiesto en PROVER_EVIDENCE_PAGES_DIR (por defecto
 * `<directorio del JSON>/paginas`). Cada página mide menos de 8192 px de alto
 * para poder leerse completa, y la suma de sus líneas se verifica contra el
 * texto original para no omitir contenido.
 *
 * El script no usa credenciales ni datos reales. Todos los nombres son
 * ficticios. No modifica el código, los contratos ni configuraciones globales.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const mongoose = require('mongoose');
const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');
const { chromium } = require('../../.v6_capture_tools/node_modules/playwright-core');
const { imageSize } = require('image-size');

const outputJson = process.argv[2];
const renderOnly = process.argv.includes('--render-only');
if (!outputJson) throw new Error('Uso: node examples/capture-e2-integracion.cjs <ruta/evidencia.json> [--render-only]');

const rootDir = path.resolve(__dirname, '..');
const manageServer = process.env.PROVER_EVIDENCE_MANAGE_SERVER === '1';
const serverPort = Number(process.env.PROVER_EVIDENCE_PORT ?? 3326);
const serverEntry = path.resolve(process.env.PROVER_EVIDENCE_SERVER_ENTRY ?? path.join(rootDir, 'dist', 'server.js'));
const sourceEvidence = renderOnly ? JSON.parse(fs.readFileSync(path.resolve(outputJson), 'utf8')) : null;
const baseUrl = (process.env.PROVER_BASE_URL ?? sourceEvidence?.baseUrl ?? `http://127.0.0.1:${manageServer ? serverPort : 3325}`).replace(/\/+$/, '');
const database = process.env.PROVER_EVIDENCE_DATABASE ?? sourceEvidence?.database;
const mongoBase = (process.env.PROVER_EVIDENCE_MONGODB ?? sourceEvidence?.mongoBase ?? 'mongodb://127.0.0.1:27018').replace(/\/+$/, '');
const uploadDir = process.env.PROVER_EVIDENCE_UPLOAD_DIR ? path.resolve(process.env.PROVER_EVIDENCE_UPLOAD_DIR) : null;
const imagesDir = path.dirname(path.resolve(outputJson));
const edgePath = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';

if (!renderOnly) {
  if (!database) throw new Error('Define PROVER_EVIDENCE_DATABASE con el nombre de la base temporal');
  if (!/^prover_e2_evidencia_[a-z0-9_]+$/.test(database)) {
    throw new Error(`Base no permitida: "${database}". Debe empezar con prover_e2_evidencia_`);
  }
  if (manageServer && !uploadDir) {
    throw new Error('Con PROVER_EVIDENCE_MANAGE_SERVER=1 define PROVER_EVIDENCE_UPLOAD_DIR con un directorio temporal dedicado');
  }
}

const sha256 = buffer => crypto.createHash('sha256').update(buffer).digest('hex');
const safeJson = value => JSON.stringify(value, null, 2);
const headerObject = headers => Object.fromEntries(headers.entries());
const nowIso = () => new Date().toISOString();
const records = [];
const images = [];
const startedAt = nowIso();
let sequence = 0;

const metadata = {
  titulo: 'Evidencia E2 - backend PROVEr (copia de integración)',
  proposito: 'Intercambios HTTP reales de comparación con ofertas parciales y empate, borrador de compra dividida/parcial, cierre, rechazo de oferta tras cierre, historial, importación, adjuntos y errores 400/404/409.',
  fecha: startedAt,
  baseUrl,
  database,
  mongoBase,
  datos: 'Ficticios. No contiene credenciales, datos personales ni datos de producción.',
  nota: 'Las capturas PNG se renderizan paginadas a partir de los mismos registros JSON capturados por HTTP; cada página mide menos de 8192 px de alto y la suma de sus líneas se verifica contra el texto original. No son maquetas ni respuestas inventadas.',
  entorno: {
    node: process.version,
    plataforma: `${process.platform} ${process.arch}`,
    script: 'examples/capture-e2-integracion.cjs',
    scriptSha256: sha256(fs.readFileSync(__filename)),
  },
  servidor: manageServer
    ? {
      gestionadoPorScript: true,
      entrada: path.relative(rootDir, serverEntry).split(path.sep).join('/'),
      comando: `node ${path.relative(rootDir, serverEntry).split(path.sep).join('/')}`,
      puerto: serverPort,
      variables: {
        HOST: '127.0.0.1',
        PORT: String(serverPort),
        MONGODB_URI: `${mongoBase}/${database}?directConnection=true`,
        PROVER_UPLOAD_DIR: uploadDir,
      },
      nota: 'Servidor iniciado y detenido por este script con variables de entorno de proceso; no se leyó ni escribió .env.',
    }
    : {
      gestionadoPorScript: false,
      nota: 'Servidor iniciado fuera del script; la evidencia registra la URL real usada y la base temporal declarada.',
    },
};

const renderContext = {
  records,
  database,
  baseUrl,
  evidenceDate: metadata.fecha,
  proposito: metadata.proposito,
  nota: metadata.nota,
  sourceJsonName: path.relative(rootDir, path.resolve(outputJson)).split(path.sep).join('/'),
};


function recordCall(label, description, request, response, durationMs, validation) {
  const entry = {
    sequence: ++sequence,
    label,
    description,
    executedAt: nowIso(),
    durationMs,
    request,
    response,
    validation,
  };
  records.push(entry);
  return entry;
}

async function callJson(label, description, method, endpoint, options = {}) {
  const url = `${baseUrl}${endpoint}`;
  const headers = { accept: 'application/json', ...(options.headers ?? {}) };
  let body;
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  const request = {
    method,
    url,
    path: endpoint,
    headers,
    body: options.body === undefined ? null : options.body,
  };
  const started = performance.now();
  const response = await fetch(url, { method, headers, body });
  const durationMs = Math.round((performance.now() - started) * 100) / 100;
  const text = await response.text();
  let parsed;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = { rawText: text };
  }
  let validation = { passed: true };
  try {
    assert.equal(response.status, options.expected, `${label}: HTTP ${response.status}: ${text}`);
    if (options.validate) options.validate(parsed);
  } catch (error) {
    validation = { passed: false, error: error.message };
  }
  recordCall(label, description, request, {
    status: response.status,
    statusText: response.statusText,
    headers: headerObject(response.headers),
    body: parsed,
  }, durationMs, validation);
  if (!validation.passed) throw new Error(validation.error);
  return parsed;
}

async function callMultipart(label, description, endpoint, fields, file, expected) {
  const url = `${baseUrl}${endpoint}`;
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.append(key, String(value));
  const blob = new Blob([file.buffer], { type: file.mime });
  form.append(file.field ?? 'file', blob, file.filename);
  const request = {
    method: 'POST',
    url,
    path: endpoint,
    headers: { accept: 'application/json', 'content-type': 'multipart/form-data (boundary generado por fetch)' },
    body: {
      multipart: true,
      fields,
      file: {
        field: file.field ?? 'file',
        filename: file.filename,
        mime: file.mime,
        size: file.buffer.length,
        sha256: sha256(file.buffer),
        base64: file.buffer.toString('base64'),
      },
    },
  };
  const started = performance.now();
  const response = await fetch(url, { method: 'POST', headers: { accept: 'application/json' }, body: form });
  const durationMs = Math.round((performance.now() - started) * 100) / 100;
  const text = await response.text();
  let parsed;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = { rawText: text };
  }
  let validation = { passed: true };
  try {
    assert.equal(response.status, expected, `${label}: HTTP ${response.status}: ${text}`);
  } catch (error) {
    validation = { passed: false, error: error.message };
  }
  recordCall(label, description, request, {
    status: response.status,
    statusText: response.statusText,
    headers: headerObject(response.headers),
    body: parsed,
  }, durationMs, validation);
  if (!validation.passed) throw new Error(validation.error);
  return parsed;
}

async function callBinary(label, description, method, endpoint) {
  const url = `${baseUrl}${endpoint}`;
  const request = { method, url, path: endpoint, headers: { accept: '*/*' }, body: null };
  const started = performance.now();
  const response = await fetch(url, { method, headers: { accept: '*/*' } });
  const durationMs = Math.round((performance.now() - started) * 100) / 100;
  const buffer = Buffer.from(await response.arrayBuffer());
  const headers = headerObject(response.headers);
  let validation = { passed: true };
  try {
    assert.equal(response.status, 200, `${label}: HTTP ${response.status}`);
    assert.ok(buffer.length > 0, `${label}: respuesta binaria vacía`);
  } catch (error) {
    validation = { passed: false, error: error.message };
  }
  recordCall(label, description, request, {
    status: response.status,
    statusText: response.statusText,
    headers,
    body: {
      binary: true,
      contentType: headers['content-type'] ?? null,
      contentDisposition: headers['content-disposition'] ?? null,
      size: buffer.length,
      sha256: sha256(buffer),
      base64: buffer.toString('base64'),
    },
  }, durationMs, validation);
  if (!validation.passed) throw new Error(validation.error);
  return { buffer, headers, status: response.status };
}

async function buildPdf() {
  const document = await PDFDocument.create();
  const page = document.addPage([595, 842]);
  const font = await document.embedFont(StandardFonts.Helvetica);
  page.drawText('Cotizacion ficticia de prueba E2', { x: 50, y: 780, size: 16, font, color: rgb(0, 0, 0) });
  page.drawText('Proveedor Gamma (ficticio) - PDF generado localmente', { x: 50, y: 750, size: 12, font, color: rgb(0, 0, 0) });
  return Buffer.from(await document.save());
}


function truncateForImage(value, limit = 20000) {
  return value.length <= limit ? value : `${value.slice(0, limit)}… (${value.length} caracteres; valor completo en el JSON)`;
}

function requestText(record) {
  const request = record.request;
  const headerText = Object.entries(request.headers).map(([key, value]) => `  ${key}: ${value}`).join('\n');
  if (request.body && request.body.multipart) {
    const body = request.body;
    return [
      `${request.method} ${request.url}`,
      'Encabezados enviados:',
      headerText,
      '',
      'Cuerpo multipart (campos):',
      safeJson(body.fields),
      '',
      `Archivo (${body.file.field}): ${body.file.filename} · ${body.file.mime} · ${body.file.size} bytes`,
      `sha256: ${body.file.sha256}`,
      `base64: ${truncateForImage(body.file.base64)}`,
    ].join('\n');
  }
  return [
    `${request.method} ${request.url}`,
    'Encabezados enviados:',
    headerText,
    '',
    'Cuerpo:',
    request.body === null ? '(sin cuerpo)' : safeJson(request.body),
  ].join('\n');
}

function responseText(record) {
  const response = record.response;
  const headerText = Object.entries(response.headers).map(([key, value]) => `  ${key}: ${value}`).join('\n');
  if (response.body && response.body.binary) {
    const body = response.body;
    return [
      `HTTP ${response.status} ${response.statusText}`,
      'Encabezados recibidos:',
      headerText,
      '',
      'Cuerpo binario:',
      `content-type: ${body.contentType}`,
      `content-disposition: ${body.contentDisposition}`,
      `size: ${body.size} bytes`,
      `sha256: ${body.sha256}`,
      `base64: ${truncateForImage(body.base64)}`,
    ].join('\n');
  }
  return [
    `HTTP ${response.status} ${response.statusText}`,
    'Encabezados recibidos:',
    headerText,
    '',
    'Cuerpo:',
    safeJson(response.body),
  ].join('\n');
}

const escapeRegExp = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const escapeHtml = value => String(value)
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;');

// Una imagen de más de 8192 px de alto no se puede revisar visualmente de una
// sola vez. Cada página se mide en el DOM y se parte por bloques completos de
// línea, nunca a mitad de una línea, para conservar todo el contenido.
const PAGE_WIDTH = 1500;
const PAGE_HEIGHT_LIMIT = 8192;
const PAGE_CONTENT_MAX = 2300;
const PAGE_CODE_FONT = 13;
const PAGE_CODE_LINE = 1.35;

function pageShell(bodyHtml) {
  return `<!doctype html><html lang="es"><meta charset="utf-8"><style>
    * { box-sizing: border-box; }
    body { margin: 0; padding: 28px; font-family: Arial, sans-serif; color: #18343a; background: #eff6f4; }
    main { max-width: 1500px; margin: auto; background: #fff; border: 1px solid #cbded9; border-radius: 12px; padding: 26px; }
    h1 { margin: 0 0 8px; font-size: 27px; line-height: 1.2; }
    .meta { margin: 0 0 8px; color: #4f6567; font-size: 15px; line-height: 1.4; }
    .desc { margin: 0 0 14px; color: #24484f; font-size: 16px; line-height: 1.4; font-weight: 600; }
    .section { margin: 0; padding: 16px 0 8px; font-size: 18px; }
    .code { white-space: pre-wrap; overflow-wrap: anywhere; margin: 0; padding: 12px 16px; border-radius: 8px; background: #142c32; color: #effaf6; font: ${PAGE_CODE_FONT}px/${PAGE_CODE_LINE} Consolas, monospace; }
    .ln { min-height: ${(PAGE_CODE_FONT * PAGE_CODE_LINE).toFixed(2)}px; }
    .pager { margin: 0 0 10px; color: #0a6b49; font-weight: 700; font-size: 14px; }
    .foot { margin: 14px 0 0; color: #617074; font-size: 12px; line-height: 1.4; }
    table { width: 100%; border-collapse: collapse; font-size: 14px; }
    th, td { border-bottom: 1px solid #d8e7e3; padding: 8px 6px; text-align: left; vertical-align: top; }
    th { background: #e6f1ee; }
    .ok { color: #0a6b49; font-weight: 700; }
    .bad { color: #9b1c1c; font-weight: 700; }
  </style><main>${bodyHtml}</main></html>`;
}

function pageHeader(record, pageNumber, pageCount, context) {
  return `
    <h1>${escapeHtml(record.label)}</h1>
    <p class="meta">Intercambio HTTP real #${record.sequence} · ejecutado ${escapeHtml(record.executedAt)} · ${record.durationMs} ms · base temporal ${escapeHtml(context.database)} (eliminada al terminar) · datos ficticios</p>
    <p class="desc">${escapeHtml(record.description)}</p>
    <p class="meta">Validación de la captura: <span class="${record.validation.passed ? 'ok' : 'bad'}">${record.validation.passed ? 'PASS' : 'FAIL'}</span>${record.validation.error ? ` · ${escapeHtml(record.validation.error)}` : ''}</p>
    <p class="pager">Página ${pageNumber} de ${pageCount} · todas las líneas se verifican contra el JSON fuente</p>`;
}

function blocksFor(record) {
  const request = requestText(record);
  const response = responseText(record);
  const blocks = [];
  const addSection = title => {
    const index = blocks.length;
    blocks.push({ kind: 'section', index, html: `<h2 class="section" data-block="${index}">${escapeHtml(title)}</h2>` });
  };
  const addLines = text => {
    for (const line of text.split('\n')) {
      const index = blocks.length;
      blocks.push({
        kind: 'line',
        index,
        text: line,
        html: `<div class="ln" data-block="${index}">${line === '' ? '&nbsp;' : escapeHtml(line)}</div>`,
      });
    }
  };
  addSection('Petición HTTP');
  addLines(request);
  addSection('Respuesta HTTP');
  addLines(response);
  return {
    blocks,
    expectedLines: [...request.split('\n'), ...response.split('\n')],
    sourceText: `${request}\n${response}`,
  };
}

function blocksToHtml(blocks) {
  let html = '';
  let codeOpen = false;
  for (const block of blocks) {
    if (block.kind === 'line') {
      if (!codeOpen) {
        html += '<div class="code">';
        codeOpen = true;
      }
      html += block.html;
    } else {
      if (codeOpen) {
        html += '</div>';
        codeOpen = false;
      }
      html += block.html;
    }
  }
  if (codeOpen) html += '</div>';
  return html;
}

function indexHtml(context) {
  const rows = context.records.map(record => `
    <tr>
      <td>${record.sequence}</td>
      <td>${escapeHtml(record.label)}</td>
      <td>${escapeHtml(record.request.method)} ${escapeHtml(record.request.path)}</td>
      <td>${record.response.status}</td>
      <td>${record.durationMs} ms</td>
      <td class="${record.validation.passed ? 'ok' : 'bad'}">${record.validation.passed ? 'PASS' : 'FAIL'}</td>
      <td>${escapeHtml(record.description)}</td>
    </tr>`).join('');
  return pageShell(`
    <h1>Evidencia E2 · índice de intercambios HTTP</h1>
    <p class="meta">${escapeHtml(context.proposito ?? '')}</p>
    <p class="meta">Capturado ${escapeHtml(context.evidenceDate)} · ${escapeHtml(context.baseUrl)} · base temporal ${escapeHtml(context.database)} (eliminada al terminar) · datos ficticios</p>
    <p class="meta">${escapeHtml(context.nota ?? '')}</p>
    <p class="meta">Las capturas de detalle están paginadas: cada PNG mide menos de 8192 px de alto y conserva todas las líneas del intercambio.</p>
    <table><thead><tr><th>#</th><th>Etiqueta</th><th>Solicitud</th><th>HTTP</th><th>Duración</th><th>Validación</th><th>Descripción</th></tr></thead><tbody>${rows}</tbody></table>`);
}


async function measureBlockHeights(page, record, blocks, context) {
  await page.setContent(pageShell(`${pageHeader(record, 1, 1, context)}${blocksToHtml(blocks)}`), { waitUntil: 'load' });
  const heights = await page.$$eval('[data-block]', elements => elements.map(element => {
    const style = getComputedStyle(element);
    return element.getBoundingClientRect().height + parseFloat(style.marginTop) + parseFloat(style.marginBottom);
  }));
  if (heights.length !== blocks.length) {
    throw new Error(`${record.label}: se midieron ${heights.length} bloques de ${blocks.length}`);
  }
  for (const [index, height] of heights.entries()) {
    if (height > PAGE_CONTENT_MAX - 80) {
      throw new Error(`${record.label}: el bloque ${index} mide ${height}px y no cabe en una página; reduce la fuente o divide el bloque`);
    }
  }
  return heights;
}

function packBlocks(blocks, heights) {
  const pages = [];
  let current = [];
  let used = 0;
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index];
    const height = heights[index];
    // Un encabezado de sección no debe quedar solo al final de la página.
    const needed = block.kind === 'section' ? height + 40 : height;
    if (current.length > 0 && used + needed > PAGE_CONTENT_MAX) {
      pages.push(current);
      current = [];
      used = 0;
    }
    current.push(block);
    used += height;
  }
  if (current.length > 0) pages.push(current);
  return pages;
}


async function renderRecordPages(page, record, baseName, outputDir, context) {
  const { blocks, expectedLines, sourceText } = blocksFor(record);
  const heights = await measureBlockHeights(page, record, blocks, context);
  const pages = packBlocks(blocks, heights);
  const renderedLines = [];
  const pageFiles = [];
  for (let pageIndex = 0; pageIndex < pages.length; pageIndex += 1) {
    const pageNumber = pageIndex + 1;
    const footer = `<p class="foot">Evidencia E2 · ${escapeHtml(record.label)} · página ${pageNumber}/${pages.length} · base temporal ${escapeHtml(context.database)} · datos ficticios · fuente: ${escapeHtml(context.sourceJsonName ?? 'JSON de evidencia')}</p>`;
    await page.setContent(pageShell(`${pageHeader(record, pageNumber, pages.length, context)}${blocksToHtml(pages[pageIndex])}${footer}`), { waitUntil: 'load' });
    const file = `${baseName}_p${String(pageNumber).padStart(2, '0')}.png`;
    const filePath = path.join(outputDir, file);
    await page.screenshot({ path: filePath, fullPage: true });
    const buffer = fs.readFileSync(filePath);
    const dimensions = imageSize(buffer);
    if (dimensions.width > PAGE_HEIGHT_LIMIT || dimensions.height > PAGE_HEIGHT_LIMIT) {
      throw new Error(`${file}: ${dimensions.width}x${dimensions.height} supera el límite de ${PAGE_HEIGHT_LIMIT}px`);
    }
    const linesOnPage = await page.$$eval('.ln', elements => elements.map(element => element.textContent === '\u00a0' ? '' : element.textContent));
    renderedLines.push(...linesOnPage);
    pageFiles.push({
      file,
      page: pageNumber,
      pageCount: pages.length,
      width: dimensions.width,
      height: dimensions.height,
      sha256: sha256(buffer),
      size: buffer.length,
    });
  }
  try {
    assert.deepEqual(renderedLines, expectedLines, `${record.label}: las líneas renderizadas no coinciden con el JSON`);
  } catch (error) {
    throw new Error(`${record.label}: contenido incompleto en las páginas (${renderedLines.length} líneas renderizadas, ${expectedLines.length} esperadas): ${error.message}`);
  }
  return {
    images: pageFiles.map(item => ({ ...item, label: record.label, sequence: record.sequence })),
    report: {
      sequence: record.sequence,
      label: record.label,
      description: record.description,
      pages: pageFiles,
      sourceChars: sourceText.length,
      renderedChars: renderedLines.join('\n').length,
      lines: expectedLines.length,
      contenidoCompleto: true,
      binariosCompletos: !sourceText.includes('valor completo en el JSON'),
    },
  };
}

async function renderEvidence(wanted, options = {}) {
  const outputDir = options.outputDir ?? imagesDir;
  const context = options.context ?? renderContext;
  if (!fs.existsSync(edgePath)) throw new Error(`No se encontró Edge en ${edgePath}`);
  fs.mkdirSync(outputDir, { recursive: true });
  const browser = await chromium.launch({ executablePath: edgePath, headless: true, args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: PAGE_WIDTH, height: 1000 }, deviceScaleFactor: 1 });
    await page.setContent(indexHtml(context), { waitUntil: 'load' });
    const indexPath = path.join(outputDir, '00_indice_intercambios.png');
    await page.screenshot({ path: indexPath, fullPage: true });
    const indexBuffer = fs.readFileSync(indexPath);
    const indexDimensions = imageSize(indexBuffer);
    if (indexDimensions.height > PAGE_HEIGHT_LIMIT) {
      throw new Error(`00_indice_intercambios.png mide ${indexDimensions.height}px; divide el índice antes de publicarlo`);
    }
    const renderedImages = [{
      file: path.basename(indexPath),
      label: 'Índice de intercambios',
      width: indexDimensions.width,
      height: indexDimensions.height,
      sha256: sha256(indexBuffer),
      size: indexBuffer.length,
    }];
    const recordReports = [];
    for (const [filename, label] of wanted) {
      const record = context.records.find(item => item.label === label);
      if (!record) throw new Error(`Falta el intercambio requerido para la captura: ${label}`);
      const baseName = filename.replace(/\.png$/i, '');
      const result = await renderRecordPages(page, record, baseName, outputDir, context);
      renderedImages.push(...result.images);
      recordReports.push(result.report);
    }
    return { images: renderedImages, records: recordReports };
  } finally {
    await browser.close();
  }
}


async function inspectAndDropDatabase(captureIds) {
  const uri = `${mongoBase}/${database}?directConnection=true`;
  const connection = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 5000 }).asPromise();
  try {
    const db = connection.db;
    const collections = await db.listCollections().toArray();
    const counts = {};
    for (const collection of collections) counts[collection.name] = await db.collection(collection.name).countDocuments();

    const finalRequests = await db.collection('quoterequests').find({}).toArray();
    const orders = await db.collection('purchaseorders').find({}).toArray();
    const drafts = await db.collection('purchasedrafts').find({}).toArray();
    const evidence = await db.collection('importevidences').find({}).toArray();
    const quotes = await db.collection('quotes').find({}).toArray();

    const persistence = {
      collections: counts,
      requests: finalRequests.map(request => ({
        id: String(request._id),
        title: request.title,
        status: request.status,
        selectedQuoteId: request.selectedQuoteId ? String(request.selectedQuoteId) : null,
        offersRevision: request.offersRevision ?? null,
        purchaseMode: request.purchaseMode ?? null,
      })),
      drafts: drafts.map(draft => ({
        id: String(draft._id),
        requestId: String(draft.requestId),
        status: draft.status,
        selections: (draft.selections ?? []).map(selection => ({
          productId: String(selection.productId),
          quoteId: String(selection.quoteId),
          quantity: selection.quantity,
          unitPrice: selection.unitPrice,
          subtotal: selection.subtotal,
        })),
        history: (draft.history ?? []).map(event => ({ action: event.action, detail: event.detail })),
      })),
      orders: orders.map(order => ({
        id: String(order._id),
        requestId: String(order.requestId),
        supplierId: String(order.supplierId),
        status: order.status,
        subtotal: order.subtotal,
        extraCharges: order.extraCharges,
        total: order.total,
        items: (order.items ?? []).map(line => ({ productId: String(line.productId), quoteId: String(line.quoteId), quantity: line.quantity, unitPrice: line.unitPrice, subtotal: line.subtotal })),
      })),
      evidence: evidence.map(item => ({
        id: String(item._id),
        fileName: item.fileName,
        originalName: item.originalName,
        type: item.type,
        size: item.size,
        sha256: item.sha256,
        status: item.status,
        scope: item.scope,
        supplierIds: (item.supplierIds ?? []).map(String),
        quoteIds: (item.quoteIds ?? []).map(String),
        linkedAt: item.linkedAt ? new Date(item.linkedAt).toISOString() : null,
      })),
      quotes: quotes.map(quote => ({
        id: String(quote._id),
        requestId: String(quote.requestId),
        supplierId: String(quote.supplierId),
        priceSource: quote.priceSource ?? null,
        priceUploadedAt: quote.priceUploadedAt ? new Date(quote.priceUploadedAt).toISOString() : null,
        attachment: quote.attachment ?? null,
        items: (quote.items ?? []).map(item => ({ productId: String(item.productId), quantity: item.quantity, unitCost: item.unitCost, note: item.note ?? null })),
      })),
      expectedCaptureIds: captureIds,
      note: 'Lectura directa de la base temporal con la conexión del script, antes de eliminarla. No se usan credenciales.',
    };

    const dropResult = await db.dropDatabase();
    let remainingMatches = [];
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const list = await db.admin().listDatabases({ nameOnly: true });
      remainingMatches = list.databases.map(item => item.name).filter(name => name === database);
      if (remainingMatches.length === 0) break;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    return {
      checkedAt: nowIso(),
      read: persistence,
      dropCommandResult: dropResult,
      remainingMatches,
      dropped: remainingMatches.length === 0,
    };
  } finally {
    await connection.close();
  }
}

function cleanupUploadDirectory() {
  if (!uploadDir) {
    return { skipped: true, reason: 'PROVER_EVIDENCE_UPLOAD_DIR no definido; no se intentó borrar archivos.' };
  }
  const resolved = path.resolve(uploadDir);
  const tempRoot = path.resolve(require('node:os').tmpdir()).toLowerCase();
  const insideTemp = resolved.toLowerCase().startsWith(tempRoot);
  const dedicatedName = /prover-e2-evidence-/i.test(path.basename(resolved));
  if (!insideTemp && !dedicatedName) {
    return { skipped: true, reason: 'El directorio no está dentro del temporal del sistema ni tiene un nombre dedicado; se conserva por seguridad.', path: resolved };
  }
  const existed = fs.existsSync(resolved);
  const filesBefore = existed ? fs.readdirSync(resolved) : [];
  if (existed) fs.rmSync(resolved, { recursive: true, force: true });
  return {
    path: resolved,
    existed,
    filesBefore,
    removed: !fs.existsSync(resolved),
    note: 'Solo se eliminó el directorio temporal dedicado a esta captura.',
  };
}


let serverProcess = null;
const managedServerLog = [];

const rememberServerLine = chunk => {
  for (const line of String(chunk).split(/\r?\n/)) {
    if (line.trim()) managedServerLog.push(line.trim());
  }
  if (managedServerLog.length > 100) managedServerLog.splice(0, managedServerLog.length - 100);
};

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

const processAlive = pid => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const waitForExit = async (child, timeoutMs) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null || !processAlive(child.pid)) break;
    await delay(100);
  }
  return {
    exitCode: child.exitCode,
    signal: child.signalCode,
    vivo: processAlive(child.pid),
  };
};

/**
 * Arranca el servidor compilado con variables de entorno de proceso cuando
 * PROVER_EVIDENCE_MANAGE_SERVER=1. No escribe `.env` ni toca configuración
 * global; la base y el directorio de adjuntos son los de esta captura.
 */
async function startManagedServer() {
  if (!manageServer) return null;
  if (!fs.existsSync(serverEntry)) {
    throw new Error(`No se encontró el servidor compilado en ${serverEntry}; ejecuta npm run build antes de capturar.`);
  }
  const env = {
    ...process.env,
    HOST: '127.0.0.1',
    PORT: String(serverPort),
    MONGODB_URI: `${mongoBase}/${database}?directConnection=true`,
    PROVER_UPLOAD_DIR: uploadDir,
  };
  serverProcess = spawn(process.execPath, [serverEntry], {
    cwd: rootDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  serverProcess.stdout?.on('data', rememberServerLine);
  serverProcess.stderr?.on('data', rememberServerLine);
  serverProcess.on('error', error => rememberServerLine(`spawn-error: ${error.message}`));

  const deadline = Date.now() + 45000;
  let lastError = null;
  while (Date.now() < deadline) {
    if (serverProcess.exitCode !== null) break;
    try {
      const probe = await fetch(`${baseUrl}/api/health`, { headers: { accept: 'application/json' } });
      if (probe.ok) {
        const body = await probe.json();
        if (body.status === 'ok') return { pid: serverProcess.pid, listoEn: nowIso() };
      }
    } catch (error) {
      lastError = error;
    }
    await delay(500);
  }
  throw new Error(`El servidor gestionado no respondió en ${baseUrl}: ${lastError?.message ?? 'sin detalle'}\n${managedServerLog.join('\n')}`);
}

async function stopManagedServer() {
  if (!serverProcess) return null;
  const child = serverProcess;
  serverProcess = null;
  if (child.exitCode !== null || child.signalCode !== null) {
    return { ...(await waitForExit(child, 0)), metodo: 'ya-detenido', detenidoEn: nowIso() };
  }
  child.kill();
  let result = await waitForExit(child, 5000);
  let metodo = 'SIGTERM';
  if (result.vivo) {
    child.kill('SIGKILL');
    result = await waitForExit(child, 5000);
    metodo = 'SIGKILL';
  }
  return { ...result, metodo, detenidoEn: nowIso() };
}

const captureIds = {};

async function capture() {
  const health = await callJson('Salud del servicio', 'Verificación inicial de que el servidor HTTP real responde y está conectado.', 'GET', '/api/health', {
    expected: 200,
    validate: body => assert.equal(body.status, 'ok'),
  });
  assert.equal(health.status, 'ok');

  await callJson('Base temporal vacía al iniciar', 'Comprueba que la base aislada no contiene solicitudes previas antes de crear los datos ficticios.', 'GET', '/api/quote-requests', {
    expected: 200,
    validate: body => {
      assert.ok(Array.isArray(body));
      assert.equal(body.length, 0);
    },
  });

  const alfa = await callJson('Crear proveedor Alfa ficticio', 'Alta de proveedor ficticio para la oferta parcial y el empate.', 'POST', '/api/suppliers', {
    body: { name: 'Proveedor Alfa (ficticio)', contact: 'alfa@example.test', channel: 'correo' },
    expected: 201,
    validate: body => assert.equal(body.name, 'Proveedor Alfa (ficticio)'),
  });
  const beta = await callJson('Crear proveedor Beta ficticio', 'Alta de proveedor ficticio para la segunda oferta parcial.', 'POST', '/api/suppliers', {
    body: { name: 'Proveedor Beta (ficticio)', contact: 'beta@example.test', channel: 'telefono' },
    expected: 201,
    validate: body => assert.equal(body.name, 'Proveedor Beta (ficticio)'),
  });
  const gamma = await callJson('Crear proveedor Gamma ficticio', 'Alta de proveedor ficticio para una tercera oferta y el adjunto PDF.', 'POST', '/api/suppliers', {
    body: { name: 'Proveedor Gamma (ficticio)', contact: 'gamma@example.test', channel: 'mostrador' },
    expected: 201,
    validate: body => assert.equal(body.name, 'Proveedor Gamma (ficticio)'),
  });

  const department = await callJson('Crear departamento ficticio', 'Departamento con regla de precio de venta ficticia (markup 30 %, sin impuestos).', 'POST', '/api/departments', {
    body: { name: 'Abarrotes de prueba 2026-11-24 (ficticio)', pricing: { method: 'markup', rate: 0.3, taxes: [] } },
    expected: 201,
    validate: body => assert.equal(body.pricing.rate, 0.3),
  });
  const productA = await callJson('Crear producto A ficticio', 'Producto ficticio que se compra dividido entre dos proveedores.', 'POST', '/api/products', {
    body: { name: 'Café molido 500 g (ficticio)', unit: 'pieza', departmentId: department._id },
    expected: 201,
    validate: body => assert.equal(body.unit, 'pieza'),
  });
  const productB = await callJson('Crear producto B ficticio', 'Segundo producto ficticio para demostrar compra parcial de una partida.', 'POST', '/api/products', {
    body: { name: 'Azúcar estándar 1 kg (ficticio)', unit: 'bolsa', departmentId: department._id },
    expected: 201,
    validate: body => assert.equal(body.unit, 'bolsa'),
  });

  const request1 = await callJson('Crear solicitud principal ficticia', 'Solicitud con dos partidas: 10 piezas del producto A y 4 bolsas del producto B.', 'POST', '/api/quote-requests', {
    body: {
      title: 'Compra semanal ficticia 2026-11-24',
      items: [{ productId: productA._id, quantity: 10 }, { productId: productB._id, quantity: 4 }],
    },
    expected: 201,
    validate: body => assert.equal(body.status, 'open'),
  });
  const request2 = await callJson('Crear solicitud para importación ficticia', 'Solicitud separada para confirmar una importación CSV con un proveedor.', 'POST', '/api/quote-requests', {
    body: { title: 'Compra para importación ficticia 2026-11-24', items: [{ productId: productA._id, quantity: 10 }] },
    expected: 201,
    validate: body => assert.equal(body.status, 'open'),
  });
  const request3 = await callJson('Crear solicitud para cierre vacío', 'Solicitud auxiliar para demostrar el rechazo 409 al cerrar un borrador sin partidas.', 'POST', '/api/quote-requests', {
    body: { title: 'Solicitud auxiliar ficticia sin selecciones', items: [{ productId: productA._id, quantity: 1 }] },
    expected: 201,
    validate: body => assert.equal(body.status, 'open'),
  });

  Object.assign(captureIds, {
    suppliers: { alfa: alfa._id, beta: beta._id, gamma: gamma._id },
    departmentId: department._id,
    products: { a: productA._id, b: productB._id },
    requests: { main: request1._id, import: request2._id, emptyDraft: request3._id },
  });

  const offerBody = (supplierId, items, extraCharges = 0) => ({
    supplierId,
    items,
    extraCharges,
    deliveryDays: 1,
    paymentTerms: 'Contado ficticio',
    sourceChannel: 'correo',
  });

  const offerAlfaA = await callJson('Oferta parcial Alfa (A, 6 unidades, lote)', 'Oferta parcial con precio normal 30 y lote de 2 unidades a 24, sin límite de repeticiones; cargo adicional 5.', 'POST', `/api/quote-requests/${request1._id}/offers`, {
    body: offerBody(alfa._id, [{
      productId: productA._id,
      quantity: 6,
      unitCost: 30,
      discount: { lotQuantity: 2, normalPrice: 30, promotionalPrice: 24, maxRepetitions: null },
    }], 5),
    expected: 201,
    validate: body => {
      assert.equal(body.requestId, request1._id);
      assert.equal(body.supplierId, alfa._id);
      assert.equal(body.items[0].quantity, 6);
      assert.equal(body.extraCharges, 5);
    },
  });
  const offerBetaA = await callJson('Oferta parcial Beta (A, 5 unidades, empate)', 'Oferta parcial con el mismo costo anunciado 30 que Alfa, pero cantidad 5; empate real en la comparación.', 'POST', `/api/quote-requests/${request1._id}/offers`, {
    body: offerBody(beta._id, [{
      productId: productA._id,
      quantity: 5,
      unitCost: 30,
      discount: { lotQuantity: 5, normalPrice: 30, promotionalPrice: 27, maxRepetitions: 1 },
    }], 0),
    expected: 201,
    validate: body => {
      assert.equal(body.supplierId, beta._id);
      assert.equal(body.items[0].quantity, 5);
    },
  });
  const offerGammaA = await callJson('Oferta parcial Gamma (A, 3 unidades)', 'Tercera oferta parcial con costo 35; queda en segundo lugar de la comparación por costo anunciado.', 'POST', `/api/quote-requests/${request1._id}/offers`, {
    body: offerBody(gamma._id, [{ productId: productA._id, quantity: 3, unitCost: 35 }], 0),
    expected: 201,
    validate: body => assert.equal(body.items[0].unitCost, 35),
  });
  const offerAlfaB = await callJson('Oferta Alfa (B, 4 unidades)', 'Oferta para la segunda partida; cargo adicional 15 y sin descuento por lote.', 'POST', `/api/quote-requests/${request1._id}/offers`, {
    body: offerBody(alfa._id, [{ productId: productB._id, quantity: 4, unitCost: 50 }], 15),
    expected: 201,
    validate: body => {
      assert.equal(body.items[0].productId, productB._id);
      assert.equal(body.extraCharges, 15);
    },
  });

  Object.assign(captureIds, {
    offers: {
      alfaA: offerAlfaA._id,
      betaA: offerBetaA._id,
      gammaA: offerGammaA._id,
      alfaB: offerAlfaB._id,
    },
  });

  await callJson('Comparación con ofertas parciales y empate', 'Ninguna oferta cubre sola las 10 unidades; se muestran todas las ofertas vigentes por costo anunciado y el empate real 30 entre Alfa y Beta. No se elige proveedor.', 'GET', `/api/quote-requests/${request1._id}/comparison`, {
    expected: 200,
    validate: body => {
      const productView = body.lowestPriceByProduct.find(item => item.productId === productA._id);
      assert.ok(productView, 'Falta la comparación del producto A');
      assert.equal(productView.lowestSubtotal, null, 'Ninguna oferta parcial debe declararse menor por subtotal');
      assert.equal(productView.lowestUnitPrice, null);
      assert.deepEqual(productView.quoteIds, []);
      assert.equal(productView.lowestAnnouncedUnitCost, 30);
      assert.deepEqual(new Set(productView.lowestAnnouncedUnitCostQuoteIds), new Set([offerAlfaA._id, offerBetaA._id]));
      const firstTie = productView.announcedUnitCostTies.find(tie => tie.rank === 1);
      assert.ok(firstTie, 'Falta el empate de primer lugar');
      assert.deepEqual(new Set(firstTie.quoteIds), new Set([offerAlfaA._id, offerBetaA._id]));
      assert.deepEqual(productView.currentOffersByUnitCost.map(offer => offer.rank), [1, 1, 2]);
      assert.ok(productView.currentOffersByUnitCost.slice(0, 2).every(offer => offer.tied === true));
      assert.deepEqual(new Set(productView.currentOffersByUnitCost.slice(0, 2).map(offer => offer.offeredQuantity)), new Set([5, 6]));
      assert.equal(productView.currentOffersByUnitCost[2].offeredQuantity, 3);
      assert.equal(productView.currentOffersByUnitCost[2].quoteId, offerGammaA._id);
      assert.equal(body.lowestPriceComparison.comparable, false);
      assert.deepEqual(body.lowestPriceQuoteIds, []);
    },
  });

  await callJson('Error 400 · cantidad ofrecida inválida', 'El contrato rechaza una oferta con cantidad cero antes de escribir en MongoDB.', 'POST', `/api/quote-requests/${request1._id}/offers`, {
    body: offerBody(alfa._id, [{ productId: productA._id, quantity: 0, unitCost: 30 }], 0),
    expected: 400,
    validate: body => assert.equal(body.error, 'La cantidad ofrecida debe ser mayor que cero'),
  });

  await callJson('Error 404 · solicitud inexistente', 'Un ObjectId válido que no existe responde 404 sin crear datos.', 'GET', '/api/quote-requests/000000000000000000000000', {
    expected: 404,
    validate: body => assert.equal(body.error, 'Solicitud no encontrada'),
  });

  const draft = await callJson('Guardar borrador con compra dividida y parcial', 'Selección manual: 4 unidades del producto A con Alfa, 4 con Beta (8 de 10) y 2 de 4 del producto B con Alfa. No cierra la solicitud.', 'PUT', `/api/quote-requests/${request1._id}/draft`, {
    body: {
      selections: [
        { productId: productA._id, quoteId: offerAlfaA._id, quantity: 4 },
        { productId: productA._id, quoteId: offerBetaA._id, quantity: 4 },
        { productId: productB._id, quoteId: offerAlfaB._id, quantity: 2 },
      ],
    },
    expected: 200,
    validate: body => {
      assert.equal(body.request.status, 'open');
      assert.equal(body.draft.status, 'draft');
      assert.equal(body.draft.selections.length, 3);
      assert.equal(body.partial, true);
      assert.equal(body.pendingNotifications.length, 0);
      assert.equal(body.canClose, true);
      assert.deepEqual(body.blockingReasons, []);
      const allocationA = body.allocations.find(item => item.product.id === productA._id);
      const allocationB = body.allocations.find(item => item.product.id === productB._id);
      assert.equal(allocationA.selectedQuantity, 8);
      assert.equal(allocationA.remaining, 2);
      assert.equal(allocationA.partial, true);
      assert.equal(allocationA.complete, false);
      assert.equal(allocationB.selectedQuantity, 2);
      assert.equal(allocationB.remaining, 2);
      assert.equal(allocationB.partial, true);
      assert.equal(body.groupedOrders.length, 2);
      const groupAlfa = body.groupedOrders.find(group => group.supplier.id === alfa._id);
      const groupBeta = body.groupedOrders.find(group => group.supplier.id === beta._id);
      assert.ok(groupAlfa && groupBeta);
      assert.equal(groupAlfa.subtotal, 196);
      assert.equal(groupAlfa.extraCharges, 20);
      assert.equal(groupAlfa.total, 216);
      assert.equal(groupBeta.subtotal, 120);
      assert.equal(groupBeta.extraCharges, 0);
      assert.equal(groupBeta.total, 120);
      const alfaLineA = groupAlfa.lines.find(line => line.quoteId === offerAlfaA._id);
      assert.equal(alfaLineA.quantity, 4);
      assert.equal(alfaLineA.unitPrice, 24);
      assert.equal(alfaLineA.subtotal, 96);
      assert.equal(alfaLineA.discount.maxRepetitions, null);
      const betaLineA = groupBeta.lines.find(line => line.quoteId === offerBetaA._id);
      assert.equal(betaLineA.unitPrice, 30);
      assert.equal(betaLineA.subtotal, 120);
      const alfaLineB = groupAlfa.lines.find(line => line.quoteId === offerAlfaB._id);
      assert.equal(alfaLineB.unitPrice, 50);
      assert.equal(alfaLineB.subtotal, 100);
      assert.ok(body.warnings.some(warning => warning.includes('Compra parcial')));
    },
  });
  assert.equal(draft.request.status, 'open');

  await callJson('Consultar borrador persistido antes del cierre', 'Lectura del borrador real guardado: selecciones, reparto por proveedor, historial y motivos de bloqueo (ninguno).', 'GET', `/api/quote-requests/${request1._id}/draft`, {
    expected: 200,
    validate: body => {
      assert.equal(body.request.status, 'open');
      assert.equal(body.draft.status, 'draft');
      assert.equal(body.draft.selections.length, 3);
      assert.equal(body.partial, true);
      assert.equal(body.canClose, true);
      assert.deepEqual(body.blockingReasons, []);
      assert.ok(body.draft.history.some(event => event.action === 'draft-created'));
      assert.ok(body.draft.history.some(event => event.action === 'selection-updated'));
    },
  });

  const closed = await callJson('Cerrar compra dividida y parcial', 'Cierre explícito: genera dos pedidos, uno por proveedor, con lo seleccionado; no exige cubrir todas las cantidades.', 'POST', `/api/quote-requests/${request1._id}/draft/close`, {
    expected: 200,
    validate: body => {
      assert.equal(body.request.status, 'closed');
      assert.equal(body.draft.status, 'closed');
      assert.equal(body.closed, true);
      assert.equal(body.orders.length, 2);
      assert.deepEqual(body.orders.map(order => order.status), ['prepared', 'prepared']);
      assert.deepEqual(body.orders.map(order => order.total).sort((left, right) => left - right), [120, 216]);
      assert.equal(body.canClose, false);
      assert.ok(body.blockingReasons.includes('La solicitud está cerrada'));
      assert.ok(body.draft.history.some(event => event.action === 'orders-prepared'));
      assert.ok(body.draft.history.some(event => event.action === 'closed'));
    },
  });
  assert.equal(closed.request.status, 'closed');

  await callJson('Consultar pedidos persistidos', 'Pedidos reales guardados por proveedor, con sus líneas, subtotal, cargos adicionales y total.', 'GET', `/api/quote-requests/${request1._id}/orders`, {
    expected: 200,
    validate: body => {
      assert.equal(body.orders.length, 2);
      assert.deepEqual(body.orders.map(order => order.status), ['prepared', 'prepared']);
      assert.deepEqual(body.orders.map(order => order.total).sort((left, right) => left - right), [120, 216]);
      const alfaOrder = body.orders.find(order => order.supplierId === alfa._id);
      const betaOrder = body.orders.find(order => order.supplierId === beta._id);
      assert.ok(alfaOrder && betaOrder);
      assert.equal(alfaOrder.items.length, 2);
      assert.equal(alfaOrder.extraCharges, 20);
      assert.equal(alfaOrder.total, 216);
      assert.equal(betaOrder.items.length, 1);
      assert.equal(betaOrder.extraCharges, 0);
      assert.equal(betaOrder.total, 120);
    },
  });

  await callJson('Rechazo de oferta tras cierre', 'Corrección principal: con la solicitud ya cerrada, el alta de una nueva oferta responde 409 y no inserta la cotización.', 'POST', `/api/quote-requests/${request1._id}/offers`, {
    body: offerBody(alfa._id, [{ productId: productA._id, quantity: 1, unitCost: 29 }], 0),
    expected: 409,
    validate: body => assert.equal(body.error, 'La solicitud está cerrada'),
  });

  await callJson('Error 409 · segundo cierre de la misma solicitud', 'El cierre es idempotente en el estado: un segundo cierre no crea pedidos duplicados y responde 409.', 'POST', `/api/quote-requests/${request1._id}/draft/close`, {
    expected: 409,
    validate: body => assert.equal(body.error, 'La solicitud está cerrada'),
  });

  const reopened = await callJson('Reabrir solicitud y conservar pedidos históricos', 'La reapertura devuelve la solicitud a abierto y marca los pedidos preparados como superseded; no los borra.', 'POST', `/api/quote-requests/${request1._id}/draft/reopen`, {
    expected: 200,
    validate: body => {
      assert.equal(body.request.status, 'open');
      assert.equal(body.draft.status, 'draft');
      assert.equal(body.reopened, true);
      assert.equal(body.orders.length, 2);
      assert.deepEqual(body.orders.map(order => order.status), ['superseded', 'superseded']);
      assert.ok(body.draft.history.some(event => event.action === 'reopened'));
    },
  });
  assert.equal(reopened.request.status, 'open');

  await callJson('Consulta de pedidos tras reapertura', 'Los pedidos anteriores siguen consultables como históricos, sin edición ni borrado.', 'GET', `/api/quote-requests/${request1._id}/orders`, {
    expected: 200,
    validate: body => {
      assert.equal(body.orders.length, 2);
      assert.deepEqual(body.orders.map(order => order.status), ['superseded', 'superseded']);
      assert.ok(body.orders.every(order => order.supersededAt));
    },
  });

  await callJson('Guardar borrador auxiliar sin selecciones', 'Borrador vacío para probar la precedencia 409 del cierre sin partidas.', 'PUT', `/api/quote-requests/${request3._id}/draft`, {
    body: { selections: [] },
    expected: 200,
    validate: body => {
      assert.equal(body.draft.selections.length, 0);
      assert.equal(body.canClose, false);
      assert.ok(body.blockingReasons.includes('No hay partidas seleccionadas'));
    },
  });

  await callJson('Error 409 · cierre sin partidas seleccionadas', 'El cierre rechaza un borrador vacío con 409 y no genera pedidos.', 'POST', `/api/quote-requests/${request3._id}/draft/close`, {
    expected: 409,
    validate: body => assert.match(body.error, /No hay partidas seleccionadas/),
  });

  const csvBuffer = Buffer.from([
    'producto,cantidad,costo_unitario,proveedor',
    'Café molido 500 g (ficticio),10,28,Proveedor Alfa (ficticio)',
    'Azúcar estándar 1 kg (ficticio),0,0,No incluir',
    '',
  ].join('\r\n'), 'utf8');
  const inspection = await callMultipart(
    'Inspeccionar importación CSV ficticia',
    'El servidor valida el contenido, conserva el archivo original con hash y devuelve un borrador editable; no modifica catálogo ni ofertas.',
    '/api/imports/inspect',
    {},
    { filename: 'cotizacion_alfa_ficticia.csv', mime: 'text/csv', buffer: csvBuffer },
    200,
  );
  assert.equal(inspection.persisted, false);
  assert.equal(inspection.catalogModified, false);
  assert.equal(inspection.offersPersisted, false);
  assert.ok(typeof inspection.revisionId === 'string' && inspection.revisionId.length >= 32);
  assert.equal(inspection.evidence.status, 'stored');
  assert.equal(inspection.evidence.sha256, sha256(csvBuffer));
  assert.equal(inspection.evidence.size, csvBuffer.length);
  assert.ok(inspection.draft.rows.length >= 2);
  assert.equal(inspection.draft.rows[1].cells[0], 'Café molido 500 g (ficticio)');

  const confirmation = await callJson(
    'Confirmar importación con revisión humana',
    'Confirmación explícita de una fila revisada: se guarda una oferta con fecha real de carga del servidor y se asocia la evidencia en la misma transacción.',
    'POST',
    '/api/imports/confirm',
    {
      body: {
        revisionId: inspection.revisionId,
        requestId: request2._id,
        confirmedByHuman: true,
        rows: [
          { rowNumber: 1, include: false, note: 'Encabezado no confirmado por la persona ficticia' },
          {
            rowNumber: 2,
            include: true,
            supplierId: alfa._id,
            product: { kind: 'existing', productId: productA._id },
            quantity: 10,
            requestedQuantity: 10,
            unitCost: 28,
            deliveryDays: 2,
            paymentTerms: 'Transferencia 15 días',
            sourceChannel: 'importacion-csv',
            extraCharges: 0,
            note: 'Fila revisada por una persona ficticia; sin datos reales',
          },
          { rowNumber: 3, include: false, note: 'Fila de control no incluida' },
        ],
        evidence: { mode: 'auto' },
      },
      expected: 200,
      validate: body => {
        assert.equal(body.persisted, true);
        assert.equal(body.atomic, true);
        assert.equal(body.revisionId, inspection.revisionId);
        assert.equal(body.requestId, request2._id);
        assert.equal(body.offers.length, 1);
        assert.equal(body.offers[0].supplierId, alfa._id);
        assert.equal(body.offers[0].priceSource, 'import');
        assert.equal(body.offers[0].items[0].productId, productA._id);
        assert.equal(body.offers[0].items[0].quantity, 10);
        assert.equal(body.offers[0].items[0].unitCost, 28);
        assert.equal(body.evidence.associated, true);
        assert.equal(body.evidence.status, 'linked');
        assert.equal(body.evidence.sha256, sha256(csvBuffer));
        assert.ok(body.evidence.quoteIds.includes(body.offers[0].id));
        assert.equal(body.omitted.length, 2);
      },
    },
  );
  captureIds.importOfferId = confirmation.offers[0].id;

  const importedDownload = await callBinary(
    'Descargar adjunto de importación',
    'El archivo original conservado se descarga desde la oferta; su tamaño y sha256 coinciden con la evidencia registrada.',
    'GET',
    `/api/quotes/${confirmation.offers[0].id}/attachment`,
  );
  assert.equal(importedDownload.buffer.length, csvBuffer.length);
  assert.equal(sha256(importedDownload.buffer), inspection.evidence.sha256);
  assert.match(importedDownload.headers['content-disposition'] ?? '', new RegExp(escapeRegExp(inspection.evidence.fileName)));

  const pdfBuffer = await buildPdf();
  const pdfUpload = await callMultipart(
    'Subir adjunto PDF real a una oferta',
    'Adjunto PDF generado localmente y validado por contenido; se guarda con nombre aleatorio y queda descargable.',
    `/api/quotes/${offerGammaA._id}/attachment`,
    {},
    { filename: 'cotizacion_gamma_ficticia.pdf', mime: 'application/pdf', buffer: pdfBuffer },
    200,
  );
  assert.equal(pdfUpload.quoteId, offerGammaA._id);
  assert.equal(pdfUpload.type, 'pdf');
  assert.equal(pdfUpload.previousCleanup, 'none');

  const pdfDownload = await callBinary(
    'Descargar adjunto PDF subido',
    'La descarga devuelve los mismos bytes del PDF subido; se verifica su sha256.',
    'GET',
    `/api/quotes/${offerGammaA._id}/attachment`,
  );
  assert.equal(sha256(pdfDownload.buffer), sha256(pdfBuffer));
  assert.equal(pdfDownload.headers['content-type'], 'application/pdf');

  await callJson('Error 404 · oferta sin adjunto', 'Una oferta existente sin archivo responde 404 al intentar descargar su adjunto.', 'GET', `/api/quotes/${offerAlfaA._id}/attachment`, {
    expected: 404,
    validate: body => assert.equal(body.error, 'La cotización no tiene adjunto'),
  });

  await callJson('Historial de precios con ofertas manuales e importadas', 'Historial real del producto A: ofertas manuales y la oferta importada, con fuente, fecha de carga, lote, nota y precio sugerido.', 'GET', `/api/products/${productA._id}/quote-history`, {
    expected: 200,
    validate: body => {
      assert.ok(Array.isArray(body.history));
      const quoteIds = new Set(body.history.map(entry => entry.quoteId));
      for (const id of [offerAlfaA._id, offerBetaA._id, offerGammaA._id, confirmation.offers[0].id]) assert.ok(quoteIds.has(id), `Falta ${id} en el historial`);
      const imported = body.history.find(entry => entry.quoteId === confirmation.offers[0].id);
      assert.equal(imported.priceSource, 'import');
      assert.equal(imported.unitCost, 28);
      assert.equal(imported.note, 'Fila revisada por una persona ficticia; sin datos reales');
      assert.ok(imported.priceLoadDate);
      const alfaManual = body.history.find(entry => entry.quoteId === offerAlfaA._id);
      assert.equal(alfaManual.priceSource, 'manual');
      assert.equal(alfaManual.discount.maxRepetitions, null);
      assert.equal(alfaManual.suggestedPrice.finalPrice, 39);
      const betaManual = body.history.find(entry => entry.quoteId === offerBetaA._id);
      assert.equal(betaManual.discount.maxRepetitions, 1);
    },
  });
}



const wantedImages = [
  ['01_comparacion_parciales_empate.png', 'Comparación con ofertas parciales y empate'],
  ['02_borrador_compra_dividida.png', 'Guardar borrador con compra dividida y parcial'],
  ['03_borrador_persistido.png', 'Consultar borrador persistido antes del cierre'],
  ['04_cierre_pedidos.png', 'Cerrar compra dividida y parcial'],
  ['05_pedidos_persistidos.png', 'Consultar pedidos persistidos'],
  ['06_rechazo_oferta_tras_cierre_409.png', 'Rechazo de oferta tras cierre'],
  ['07_historial_precios.png', 'Historial de precios con ofertas manuales e importadas'],
  ['08_importacion_inspeccion.png', 'Inspeccionar importación CSV ficticia'],
  ['09_importacion_confirmacion.png', 'Confirmar importación con revisión humana'],
  ['10_adjunto_importacion.png', 'Descargar adjunto de importación'],
  ['11_adjunto_pdf_subida.png', 'Subir adjunto PDF real a una oferta'],
  ['12_adjunto_pdf_descarga.png', 'Descargar adjunto PDF subido'],
  ['13_error_400.png', 'Error 400 · cantidad ofrecida inválida'],
  ['14_error_404.png', 'Error 404 · solicitud inexistente'],
  ['15_error_409_cierre_vacio.png', 'Error 409 · cierre sin partidas seleccionadas'],
  ['16_reapertura_historial.png', 'Reabrir solicitud y conservar pedidos históricos'],
  ['17_error_404_adjunto.png', 'Error 404 · oferta sin adjunto'],
];

async function renderOnlyMain() {
  if (!sourceEvidence || !Array.isArray(sourceEvidence.records)) {
    throw new Error(`El JSON ${path.resolve(outputJson)} no contiene registros de evidencia`);
  }
  if (sourceEvidence.status !== 'passed') {
    throw new Error(`El JSON ${path.resolve(outputJson)} tiene status "${sourceEvidence.status}"; solo se paginan capturas aprobadas`);
  }
  const sourceJsonPath = path.resolve(outputJson);
  const sourceJsonSha = sha256(fs.readFileSync(sourceJsonPath));
  const pagesDir = process.env.PROVER_EVIDENCE_PAGES_DIR
    ? path.resolve(process.env.PROVER_EVIDENCE_PAGES_DIR)
    : path.join(imagesDir, 'paginas');
  fs.mkdirSync(pagesDir, { recursive: true });
  const context = {
    records: sourceEvidence.records,
    database: sourceEvidence.database,
    baseUrl: sourceEvidence.baseUrl,
    evidenceDate: sourceEvidence.fecha,
    proposito: sourceEvidence.proposito,
    nota: sourceEvidence.nota,
    sourceJsonName: path.relative(rootDir, sourceJsonPath).split(path.sep).join('/'),
  };
  const result = await renderEvidence(wantedImages, { outputDir: pagesDir, context });
  const legacy = fs.readdirSync(imagesDir)
    .filter(name => name.toLowerCase().endsWith('.png'))
    .sort()
    .map(name => {
      const buffer = fs.readFileSync(path.join(imagesDir, name));
      const dimensions = imageSize(buffer);
      return {
        file: name,
        width: dimensions.width,
        height: dimensions.height,
        exceedsVisionLimit: dimensions.height > PAGE_HEIGHT_LIMIT,
      };
    });
  const manifest = {
    titulo: 'Páginas legibles de la evidencia E2 (backend PROVEr)',
    descripcion: 'Capturas PNG paginadas generadas a partir de los intercambios HTTP reales del JSON fuente, sin nueva actividad HTTP y sin modificar el JSON. Cada página mide menos de 8192 px de alto y todas las líneas se verificaron contra el texto original.',
    renderedAt: nowIso(),
    sourceJson: context.sourceJsonName,
    sourceJsonSha256: sourceJsonSha,
    capturedAt: sourceEvidence.fecha,
    baseUrl: sourceEvidence.baseUrl,
    database: sourceEvidence.database,
    renderScript: 'examples/capture-e2-integracion.cjs',
    renderScriptSha256: sha256(fs.readFileSync(__filename)),
    captureScriptSha256RecordedInSource: sourceEvidence.entorno?.scriptSha256 ?? null,
    pageWidth: PAGE_WIDTH,
    heightLimit: PAGE_HEIGHT_LIMIT,
    contentMaxHeight: PAGE_CONTENT_MAX,
    fontPx: PAGE_CODE_FONT,
    datos: 'Ficticios. No contiene credenciales, datos personales ni datos de producción.',
    indice: result.images[0],
    records: result.records,
    images: result.images,
    totalPaginas: result.records.reduce((sum, item) => sum + item.pages.length, 0),
    contenidoCompleto: result.records.every(item => item.contenidoCompleto),
    binariosCompletos: result.records.every(item => item.binariosCompletos),
    legacyFullPageImages: legacy,
    nota: 'Las imágenes de la raíz del directorio de evidencia se conservan sin sobrescribir. Las de este directorio son la versión paginada y legible; el JSON fuente conserva todos los intercambios completos.',
  };
  const manifestPath = path.join(pagesDir, 'manifiesto_paginas.json');
  fs.writeFileSync(manifestPath, `${safeJson(manifest)}\n`, 'utf8');
  console.log(`OK: ${result.records.length} intercambios, ${manifest.totalPaginas} páginas; contenido completo ${manifest.contenidoCompleto}; binarios completos ${manifest.binariosCompletos}.`);
  console.log(`Páginas: ${pagesDir}`);
  console.log(`Manifiesto: ${manifestPath} · sha256 ${sha256(fs.readFileSync(manifestPath))}`);
}

function summarize() {
  const byMethod = {};
  const byStatus = {};
  for (const record of records) {
    const method = record.request.method;
    byMethod[method] = (byMethod[method] ?? 0) + 1;
    const status = String(record.response.status);
    byStatus[status] = (byStatus[status] ?? 0) + 1;
  }
  return {
    totalIntercambios: records.length,
    porMetodo: byMethod,
    porEstadoHttp: byStatus,
    validacionesFallidas: records.filter(record => !record.validation.passed).length,
    cobertura: {
      comparacionEmpatesOfertasParciales: records.some(record => record.label === 'Comparación con ofertas parciales y empate'),
      compraDivididaParcialCierre: records.some(record => record.label === 'Guardar borrador con compra dividida y parcial') && records.some(record => record.label === 'Cerrar compra dividida y parcial'),
      rechazoOfertaTrasCierre: records.some(record => record.label === 'Rechazo de oferta tras cierre'),
      historial: records.some(record => record.label === 'Historial de precios con ofertas manuales e importadas'),
      importacion: records.some(record => record.label === 'Inspeccionar importación CSV ficticia') && records.some(record => record.label === 'Confirmar importación con revisión humana'),
      adjuntos: records.some(record => record.label === 'Subir adjunto PDF real a una oferta') && records.some(record => record.label === 'Descargar adjunto PDF subido'),
      error400: records.some(record => record.response.status === 400),
      error404: records.some(record => record.response.status === 404),
      error409: records.some(record => record.response.status === 409),
    },
  };
}

async function main() {
  const outcome = {
    ...metadata,
    status: 'running',
    records,
    images,
  };
  let persistenceResult = null;
  let uploadCleanup = null;
  let serverStart = null;
  let serverStop = null;

  const ensureCleanup = async () => {
    if (!persistenceResult) {
      try {
        persistenceResult = await inspectAndDropDatabase(captureIds);
      } catch (error) {
        persistenceResult = { error: error instanceof Error ? error.message : String(error), dropped: false };
      }
    }
    if (!uploadCleanup) {
      try {
        uploadCleanup = cleanupUploadDirectory();
      } catch (error) {
        uploadCleanup = { error: error instanceof Error ? error.message : String(error), removed: false };
      }
    }
    outcome.persistence = persistenceResult;
    outcome.cleanup = {
      completedAt: nowIso(),
      database: {
        name: database,
        dropped: persistenceResult.dropped === true,
        remainingMatches: persistenceResult.remainingMatches ?? null,
        error: persistenceResult.error ?? null,
      },
      uploads: uploadCleanup,
    };
  };

  try {
    serverStart = await startManagedServer();
    await capture();
    serverStop = await stopManagedServer();
    await ensureCleanup();
    fs.mkdirSync(imagesDir, { recursive: true });
    const renderResult = await renderEvidence(wantedImages, { outputDir: imagesDir, context: renderContext });
    images.push(...renderResult.images);
    outcome.paginas = {
      directorio: '.',
      totalPaginas: renderResult.records.reduce((sum, item) => sum + item.pages.length, 0),
      contenidoCompleto: renderResult.records.every(item => item.contenidoCompleto),
      binariosCompletos: renderResult.records.every(item => item.binariosCompletos),
      limiteAltoPx: PAGE_HEIGHT_LIMIT,
      registros: renderResult.records.map(item => ({ sequence: item.sequence, label: item.label, paginas: item.pages.length })),
    };
    if (persistenceResult.dropped !== true) {
      throw new Error(`La base temporal ${database} no se pudo eliminar: ${safeJson(persistenceResult)}`);
    }
    outcome.status = 'passed';
  } catch (error) {
    outcome.status = 'failed';
    outcome.error = {
      message: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : null,
    };
    serverStop = serverStop ?? await stopManagedServer();
    await ensureCleanup();
  } finally {
    outcome.servidor = {
      ...metadata.servidor,
      inicio: serverStart,
      detencion: serverStop,
      ...(manageServer ? { salida: managedServerLog } : {}),
    };
    outcome.finishedAt = nowIso();
    outcome.records = records;
    outcome.images = images;
    outcome.summary = summarize();
    fs.mkdirSync(path.dirname(path.resolve(outputJson)), { recursive: true });
    fs.writeFileSync(path.resolve(outputJson), `${safeJson(outcome)}\n`, 'utf8');
    const jsonHash = sha256(fs.readFileSync(path.resolve(outputJson)));
    if (outcome.status !== 'passed') {
      console.error(`FALLÓ: ${outcome.error?.message ?? 'error desconocido'}`);
      console.error(`Evidencia escrita en ${path.resolve(outputJson)} · sha256 ${jsonHash}`);
      process.exitCode = 1;
    } else {
      console.log(`OK: ${records.length} intercambios HTTP reales; ${images.length} imágenes; base ${database} eliminada.`);
      console.log(`Evidencia: ${path.resolve(outputJson)} · sha256 ${jsonHash}`);
    }
  }
}

if (renderOnly) {
  renderOnlyMain().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
} else {
  main().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}

