// Extracción de texto y rasterización de PDF con pdf.js (pdfjs-dist, Mozilla).
// Procesamiento local: no descarga datos ni ejecuta JavaScript embebido en el PDF.
// Si el PDF está cifrado o no tiene capa de texto, se informa la limitación.

import path from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { isPdf } from './detect';

export class PdfFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PdfFormatError';
  }
}

export type PdfTextExtraction = {
  text: string;
  pageCount: number;
  pagesRead: number;
  textAvailable: boolean;
  scannedLikely: boolean;
  requiresOcr: boolean;
  encrypted: boolean;
  limitations: string[];
  warnings: string[];
};

export type PdfStructure = {
  pageCount: number;
  encrypted: boolean;
};

export type RenderedPdfPage = { pageNumber: number; png: Buffer };

export type RenderPdfOptions = {
  maxPages?: number;
  scale?: number;
  maxDimension?: number;
};

type TextItem = { str?: unknown; hasEOL?: unknown; width?: unknown; transform?: unknown };
type PositionedText = { text: string; x: number; y: number; width: number };
type PdfPage = {
  getViewport(params: { scale: number }): { width: number; height: number };
  getTextContent(params?: Record<string, unknown>): Promise<{ items: unknown[] }>;
  render(params: { canvasContext: unknown; viewport: unknown }): { promise: Promise<void> };
  cleanup(): void;
};
type PdfDocument = {
  numPages: number;
  getPage(pageNumber: number): Promise<PdfPage>;
  destroy(): Promise<void>;
};
type PdfjsModule = {
  getDocument(params: Record<string, unknown>): { promise: Promise<PdfDocument> };
};

const MAX_PAGES_TEXT = 50;
const MAX_TEXT_LENGTH = 200_000;
const MAX_OCR_PAGES = 3;
const MAX_RENDER_DIMENSION = 2200;
const COLUMN_GAP_POINTS = 6;
const WORD_GAP_POINTS = 1;
const LINE_TOLERANCE_POINTS = 2;

let pdfjsModule: Promise<PdfjsModule> | null = null;

/**
 * pdfjs-dist 5 publica ESM. El proyecto compila a CommonJS, donde TypeScript
 * convertiría `import()` en `require()`. Esta indirección conserva el import
 * dinámico nativo de Node y evita duplicar el parser.
 */
const nativeImport = new Function('specifier', 'return import(specifier);') as (specifier: string) => Promise<unknown>;

function loadPdfjs(): Promise<PdfjsModule> {
  pdfjsModule ??= nativeImport('pdfjs-dist/legacy/build/pdf.mjs').then(module => module as PdfjsModule);
  return pdfjsModule;
}

function standardFontDataUrl(): string | undefined {
  try {
    const directory = path.dirname(require.resolve('pdfjs-dist/package.json'));
    return `${path.join(directory, 'standard_fonts').replace(/\\/g, '/')}/`;
  } catch {
    return undefined;
  }
}

function documentParams(buffer: Buffer): Record<string, unknown> {
  const fontData = standardFontDataUrl();
  return {
    data: new Uint8Array(buffer),
    isEvalSupported: false,
    useSystemFonts: true,
    disableAutoFetch: true,
    disableStream: true,
    ...(fontData ? { standardFontDataUrl: fontData } : {}),
  };
}

function isPasswordError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'name' in error && (error as { name?: unknown }).name === 'PasswordException');
}

async function openDocument(buffer: Buffer): Promise<PdfDocument> {
  const pdfjs = await loadPdfjs();
  return pdfjs.getDocument(documentParams(buffer)).promise;
}

function normalizeText(text: string): string {
  return text
    .replace(/\r/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function positionedItems(items: unknown[]): PositionedText[] | null {
  const positioned: PositionedText[] = [];
  for (const raw of items) {
    const item = raw as TextItem;
    if (typeof item.str !== 'string' || item.str.trim().length === 0) continue;
    const transform = item.transform;
    if (!Array.isArray(transform) || transform.length < 6) return null;
    const x = Number(transform[4]);
    const y = Number(transform[5]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    const width = typeof item.width === 'number' && Number.isFinite(item.width) ? item.width : item.str.length * 4;
    positioned.push({ text: item.str, x, y, width });
  }
  return positioned.length > 0 ? positioned : null;
}

/** Reconstruye líneas y columnas usando posiciones, para conservar tablas simples. */
function textFromPositioned(items: PositionedText[]): string {
  const sorted = [...items].sort((left, right) => right.y - left.y || left.x - right.x);
  const lines: { y: number; items: PositionedText[] }[] = [];
  for (const item of sorted) {
    const last = lines[lines.length - 1];
    if (last && Math.abs(last.y - item.y) <= LINE_TOLERANCE_POINTS) last.items.push(item);
    else lines.push({ y: item.y, items: [item] });
  }
  return lines.map(line => {
    let result = '';
    let previousEnd: number | null = null;
    for (const item of line.items.sort((left, right) => left.x - right.x)) {
      if (previousEnd !== null) {
        const gap = item.x - previousEnd;
        if (gap > COLUMN_GAP_POINTS) result += '\t';
        else if (gap > WORD_GAP_POINTS && !/\s$/.test(result) && !/^\s/.test(item.text)) result += ' ';
      }
      result += item.text;
      previousEnd = item.x + item.width;
    }
    return result.replace(/\s+$/, '');
  }).join('\n');
}

function textFromItems(items: unknown[]): string {
  const positioned = positionedItems(items);
  if (positioned) return textFromPositioned(positioned);

  // Respaldo secuencial si pdf.js no entrega transformaciones.
  const parts: string[] = [];
  let previousEndsWithSpace = true;
  for (const raw of items) {
    const item = raw as TextItem;
    if (typeof item.str !== 'string') continue;
    const value = item.str;
    if (value.length > 0) {
      if (parts.length > 0 && !previousEndsWithSpace && !/^\s/.test(value)) parts.push(' ');
      parts.push(value);
      previousEndsWithSpace = /\s$/.test(value);
    }
    if (item.hasEOL === true) {
      parts.push('\n');
      previousEndsWithSpace = true;
    }
  }
  return parts.join('');
}

/** Inspecciona la estructura real del PDF. Un PDF cifrado se reporta como válido pero no legible. */
export async function inspectPdfStructure(buffer: Buffer): Promise<PdfStructure> {
  if (!isPdf(buffer)) throw new PdfFormatError('El archivo no tiene cabecera PDF');
  let document: PdfDocument | null = null;
  try {
    document = await openDocument(buffer);
    if (!Number.isFinite(document.numPages) || document.numPages < 1) {
      throw new PdfFormatError('El PDF no contiene páginas legibles');
    }
    return { pageCount: document.numPages, encrypted: false };
  } catch (error) {
    if (isPasswordError(error)) return { pageCount: 0, encrypted: true };
    if (error instanceof PdfFormatError) throw error;
    throw new PdfFormatError(`No se pudo abrir el PDF: ${error instanceof Error ? error.message : 'formato inválido'}`);
  } finally {
    await document?.destroy().catch(() => undefined);
  }
}

export async function validatePdfContent(buffer: Buffer): Promise<PdfStructure> {
  return inspectPdfStructure(buffer);
}

/** Extrae la capa de texto. No ejecuta OCR; eso lo decide el módulo de importación. */
export async function extractPdfText(buffer: Buffer): Promise<PdfTextExtraction> {
  if (!isPdf(buffer)) throw new PdfFormatError('El archivo no tiene cabecera PDF');
  let document: PdfDocument | null = null;
  try {
    document = await openDocument(buffer);
  } catch (error) {
    if (isPasswordError(error)) {
      return {
        text: '',
        pageCount: 0,
        pagesRead: 0,
        textAvailable: false,
        scannedLikely: false,
        requiresOcr: false,
        encrypted: true,
        limitations: ['PDF protegido con contraseña: no se descifró ni se extrajo texto. Se requiere la contraseña o captura manual.'],
        warnings: [],
      };
    }
    throw new PdfFormatError(`No se pudo abrir el PDF: ${error instanceof Error ? error.message : 'formato inválido'}`);
  }

  const warnings: string[] = [];
  const limitations: string[] = [];
  const pageCount = document.numPages;
  const pagesRead = Math.min(pageCount, MAX_PAGES_TEXT);
  if (pageCount > MAX_PAGES_TEXT) {
    warnings.push(`El PDF tiene ${pageCount} páginas; solo se leyeron las primeras ${MAX_PAGES_TEXT}.`);
  }

  const chunks: string[] = [];
  try {
    for (let pageNumber = 1; pageNumber <= pagesRead; pageNumber += 1) {
      const page = await document.getPage(pageNumber);
      try {
        const content = await page.getTextContent({ includeMarkedContent: false, disableNormalization: true });
        const pageText = textFromItems(content.items);
        if (pageText.trim()) chunks.push(pageText);
      } finally {
        page.cleanup();
      }
    }
  } finally {
    await document.destroy().catch(() => undefined);
  }

  let text = normalizeText(chunks.join('\n'));
  let truncated = false;
  if (text.length > MAX_TEXT_LENGTH) {
    text = text.slice(0, MAX_TEXT_LENGTH);
    truncated = true;
  }
  const textAvailable = text.replace(/\s/g, '').length > 0;
  if (truncated) warnings.push('El texto extraído se truncó por tamaño; revise el PDF original.');
  if (textAvailable) {
    limitations.push('El texto se extrajo de la capa del PDF. El orden de lectura y las tablas pueden diferir del documento; una persona debe revisar y corregir antes de confirmar.');
  } else {
    limitations.push('El PDF no tiene capa de texto legible; parece escaneado o usa una codificación no soportada. Se puede intentar OCR local, siempre con revisión humana.');
  }
  return {
    text,
    pageCount,
    pagesRead,
    textAvailable,
    scannedLikely: !textAvailable,
    requiresOcr: !textAvailable,
    encrypted: false,
    limitations,
    warnings,
  };
}

/** Rasteriza páginas para OCR local. No se usa si el PDF tiene texto. */
export async function renderPdfPagesToPng(buffer: Buffer, options: RenderPdfOptions = {}): Promise<{ pages: RenderedPdfPage[]; warnings: string[] }> {
  const maxPages = options.maxPages ?? MAX_OCR_PAGES;
  const baseScale = options.scale ?? 2;
  const maxDimension = options.maxDimension ?? MAX_RENDER_DIMENSION;
  let document: PdfDocument | null = null;
  try {
    document = await openDocument(buffer);
  } catch (error) {
    if (isPasswordError(error)) throw new PdfFormatError('No se puede rasterizar un PDF protegido con contraseña');
    throw new PdfFormatError(`No se pudo abrir el PDF para rasterizar: ${error instanceof Error ? error.message : 'formato inválido'}`);
  }

  const pages: RenderedPdfPage[] = [];
  const warnings: string[] = [];
  const pagesToRender = Math.min(document.numPages, maxPages);
  if (document.numPages > pagesToRender) {
    warnings.push(`Para OCR solo se rasterizaron las primeras ${pagesToRender} de ${document.numPages} páginas.`);
  }

  try {
    for (let pageNumber = 1; pageNumber <= pagesToRender; pageNumber += 1) {
      const page = await document.getPage(pageNumber);
      try {
        const natural = page.getViewport({ scale: 1 });
        const scale = Math.min(baseScale, maxDimension / Math.max(natural.width, natural.height));
        const viewport = page.getViewport({ scale: Math.max(scale, 0.5) });
        const canvas = createCanvas(Math.max(1, Math.ceil(viewport.width)), Math.max(1, Math.ceil(viewport.height)));
        await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
        pages.push({ pageNumber, png: canvas.toBuffer('image/png') });
      } finally {
        page.cleanup();
      }
    }
  } finally {
    await document.destroy().catch(() => undefined);
  }

  if (pages.length === 0) throw new PdfFormatError('No se pudo rasterizar ninguna página del PDF');
  return { pages, warnings };
}

