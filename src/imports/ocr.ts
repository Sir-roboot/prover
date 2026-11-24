// OCR local real con tesseract.js (WASM) y datos de idioma empaquetados.
// No se simula OCR: si el motor o los datos no están disponibles se informa y
// la importación queda para captura/revisión manual.
//
// Los idiomas se copian desde @tesseract.js-data a una carpeta temporal para
// que tesseract.js los lea en formato local (`langPath` + `gzip`). No se usa red.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createWorker } from 'tesseract.js';
import { createCanvas } from '@napi-rs/canvas';

export const OCR_LANGUAGES = ['spa', 'eng'] as const;
export type OcrLanguage = (typeof OCR_LANGUAGES)[number];

const DATA_DIR = path.join(os.tmpdir(), 'prover-ocr-data-v1');
const CACHE_DIR = path.join(os.tmpdir(), 'prover-ocr-cache-v1');
const IDLE_TIMEOUT_MS = 30_000;
const RECOGNITION_TIMEOUT_MS = 90_000;

export class OcrError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OcrError';
  }
}

export type OcrInstallation = {
  available: boolean;
  engine: string;
  languages: string[];
  dataDirectory: string;
  reason?: string;
  notes: string[];
};

export type OcrResult = {
  text: string;
  confidence: number;
  languages: string[];
};

type OcrWorker = {
  recognize(image: Buffer): Promise<{ data: { text: string; confidence: number } }>;
  terminate(): Promise<unknown>;
};

let workerPromise: Promise<OcrWorker> | null = null;
let idleTimer: NodeJS.Timeout | null = null;
let queue: Promise<unknown> = Promise.resolve();

function dataFile(language: OcrLanguage): string | null {
  try {
    return require.resolve(`@tesseract.js-data/${language}/4.0.0/${language}.traineddata.gz`);
  } catch {
    return null;
  }
}

/** Comprueba instalación de motor y datos sin ejecutar OCR. */
export function ocrInstallation(): OcrInstallation {
  const missing = OCR_LANGUAGES.filter(language => !dataFile(language));
  return {
    available: missing.length === 0,
    engine: 'tesseract.js 7 (WASM)',
    languages: [...OCR_LANGUAGES],
    dataDirectory: DATA_DIR,
    ...(missing.length > 0 ? { reason: `Faltan datos de idioma: ${missing.join(', ')}` } : {}),
    notes: [
      'El OCR se ejecuta localmente; los datos se cargan desde paquetes npm y se copian a la carpeta temporal.',
      'La precisión depende de la calidad de la imagen; toda extracción requiere revisión y confirmación humana.',
    ],
  };
}

function ensureLanguageData(): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  for (const language of OCR_LANGUAGES) {
    const source = dataFile(language);
    if (!source) throw new OcrError(`No está instalado el idioma OCR ${language}`);
    const target = path.join(DATA_DIR, `${language}.traineddata.gz`);
    const sourceSize = fs.statSync(source).size;
    const targetSize = fs.existsSync(target) ? fs.statSync(target).size : -1;
    if (targetSize !== sourceSize) fs.copyFileSync(source, target);
  }
}

async function terminateWorker(): Promise<void> {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  const current = workerPromise;
  workerPromise = null;
  if (current) await current.then(worker => worker.terminate()).catch(() => undefined);
}

async function getWorker(): Promise<OcrWorker> {
  const installation = ocrInstallation();
  if (!installation.available) throw new OcrError(installation.reason ?? 'OCR no disponible');
  if (!workerPromise) {
    ensureLanguageData();
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    workerPromise = createWorker(OCR_LANGUAGES.join('+'), 1, {
      langPath: DATA_DIR,
      cachePath: CACHE_DIR,
      gzip: true,
      logger: () => undefined,
    }).then(worker => worker as unknown as OcrWorker).catch(error => {
      workerPromise = null;
      throw new OcrError(`No se pudo iniciar OCR: ${error instanceof Error ? error.message : 'error desconocido'}`);
    });
  }
  return workerPromise;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new OcrError('OCR excedió el tiempo máximo de procesamiento')), timeoutMs);
    timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Ejecuta OCR real sobre una imagen PNG o JPEG en memoria. Las llamadas se serializan. */
export function recognizeImage(buffer: Buffer): Promise<OcrResult> {
  const run = queue.then(async () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    const worker = await getWorker();
    try {
      const result = await withTimeout(worker.recognize(buffer), RECOGNITION_TIMEOUT_MS);
      return {
        text: result.data.text ?? '',
        confidence: Number.isFinite(result.data.confidence) ? result.data.confidence : 0,
        languages: [...OCR_LANGUAGES],
      };
    } catch (error) {
      // Un worker que agotó el tiempo puede quedar inconsistente: se descarta.
      if (error instanceof OcrError && /tiempo máximo/.test(error.message)) await terminateWorker();
      if (error instanceof OcrError) throw error;
      throw new OcrError(`OCR falló: ${error instanceof Error ? error.message : 'error desconocido'}`);
    } finally {
      scheduleIdleShutdown();
    }
  });
  queue = run.catch(() => undefined);
  return run;
}

/** Autoprueba real: dibuja una imagen conocida y la reconoce. No simula resultados. */
export async function selfTestOcr(): Promise<{ matched: boolean; text: string; confidence: number; durationMs: number; languages: string[] }> {
  const canvas = createCanvas(640, 140);
  const context = canvas.getContext('2d');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, 640, 140);
  context.fillStyle = '#000000';
  context.font = '48px Arial';
  context.fillText('PROVER OCR 123', 24, 90);
  const png = canvas.toBuffer('image/png');
  const started = Date.now();
  const result = await recognizeImage(png);
  const normalized = result.text.replace(/\s+/g, ' ').trim();
  return {
    matched: /\b123\b/.test(normalized) && /PROVER/i.test(normalized),
    text: normalized,
    confidence: result.confidence,
    durationMs: Date.now() - started,
    languages: result.languages,
  };
}

export async function shutdownOcr(): Promise<void> {
  await terminateWorker();
}


function scheduleIdleShutdown(): void {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    idleTimer = null;
    void terminateWorker();
  }, IDLE_TIMEOUT_MS);
  idleTimer.unref();
}
