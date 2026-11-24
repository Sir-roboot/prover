// Extracción local de borradores para revisión humana.
// Este módulo nunca guarda ni modifica el catálogo: solo devuelve filas editables.
// CSV, XLSX y PDF usan parsers mantenidos; imágenes y PDF escaneados usan OCR real.

import { parseCsvBuffer, CsvFormatError } from './csv';
import { readXlsxSheet, XlsxFormatError } from './xlsx';
import { extractPdfText, renderPdfPagesToPng, PdfFormatError } from './pdf';
import { inspectImageContent, ImageFormatError } from './image';
import { detectContent, describeDetectedContent } from './detect';
import { ocrInstallation, recognizeImage } from './ocr';

export class ImportFormatError extends Error {
  status = 400;

  constructor(message: string) {
    super(message);
    this.name = 'ImportFormatError';
  }
}

export type ImportFormat = 'csv' | 'xlsx' | 'pdf-text' | 'pdf-scanned' | 'pdf-encrypted' | 'image';

export type ImportOcrInfo = {
  required: boolean;
  applied: boolean;
  engine: string | null;
  languages: string[];
  confidence: number | null;
  pagesOccluded: number;
  error: string | null;
};

export type ImportExtraction = {
  fileName: string;
  format: ImportFormat;
  rows: string[][];
  text: string | null;
  sheetName?: string;
  sheetCount?: number;
  pageCount?: number;
  pagesRead?: number;
  imageSize?: { width: number; height: number };
  requiresOcr: boolean;
  ocr: ImportOcrInfo;
  headerAssumption: 'none';
  editableReviewRequired: true;
  humanConfirmationRequired: true;
  persisted: false;
  catalogModified: false;
  warnings: string[];
  limitations: string[];
};

export type ExtractOfferFileInput = {
  fileName: string;
  buffer: Buffer;
};

export type ExtractOfferFileOptions = {
  /** `auto` ejecuta OCR local cuando el archivo no tiene texto; `off` deja la captura manual. */
  ocr?: 'auto' | 'off';
};

export const MAX_IMPORT_BYTES = 5 * 1024 * 1024;
const MAX_TEXT_ROWS = 2000;

function splitLines(text: string): string[] {
  return text.replace(/\r/g, '').split('\n').map(line => line.trim()).filter(Boolean);
}

/** Detecta tablas sencillas en texto extraído. Si no hay estructura consistente, devuelve []. */
export function rowsFromExtractedText(text: string): string[][] {
  const lines = splitLines(text);
  if (lines.length === 0) return [];
  const candidates: { rows: string[][]; score: number }[] = [];
  const splitters: ((line: string) => string[])[] = [
    line => line.split('\t'),
    line => line.replace(/^\|/, '').replace(/\|$/, '').split('|'),
    line => line.split(';'),
    line => line.split(/\s{2,}/),
  ];
  for (const split of splitters) {
    const rows = lines.map(split).map(cells => cells.map(cell => cell.trim()));
    const columnCount = rows.reduce((max, row) => Math.max(max, row.length), 0);
    if (columnCount < 2) continue;
    const consistent = rows.every(row => row.length === columnCount);
    candidates.push({ rows, score: (consistent ? 1000 : 0) + columnCount * 10 + rows.length });
  }
  candidates.sort((left, right) => right.score - left.score);
  return (candidates[0]?.rows ?? []).slice(0, MAX_TEXT_ROWS);
}

function baseOcr(): ImportOcrInfo {
  return {
    required: false,
    applied: false,
    engine: null,
    languages: [],
    confidence: null,
    pagesOccluded: 0,
    error: null,
  };
}

function ocrUnavailableReason(): string {
  return ocrInstallation().reason ?? 'OCR local no disponible';
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : 'error desconocido';
}

function average(values: number[]): number {
  if (values.length === 0) return 0;
  return Math.round((values.reduce((sum, value) => sum + value, 0) / values.length) * 10) / 10;
}

type CommonExtraction = Pick<ImportExtraction, 'fileName' | 'headerAssumption' | 'editableReviewRequired' | 'humanConfirmationRequired' | 'persisted' | 'catalogModified' | 'limitations'>;

async function extractPdfImport(buffer: Buffer, ocrMode: 'auto' | 'off', common: CommonExtraction): Promise<ImportExtraction> {
  let pdf;
  try {
    pdf = await extractPdfText(buffer);
  } catch (error) {
    if (error instanceof PdfFormatError) throw new ImportFormatError(`PDF inválido: ${error.message}`);
    throw error;
  }

  if (pdf.encrypted) {
    return {
      ...common,
      format: 'pdf-encrypted',
      rows: [],
      text: null,
      pageCount: 0,
      pagesRead: 0,
      requiresOcr: false,
      ocr: { ...baseOcr(), error: 'PDF protegido con contraseña; no se intentó OCR.' },
      warnings: pdf.warnings,
      limitations: [...common.limitations, ...pdf.limitations],
    };
  }

  let rows = pdf.textAvailable ? rowsFromExtractedText(pdf.text) : [];
  let text = pdf.text;
  const warnings = [...pdf.warnings];
  const limitations = [...common.limitations, ...pdf.limitations.filter((item: string) => pdf.textAvailable || !/no tiene capa de texto/.test(item))];
  const ocr = baseOcr();
  ocr.required = pdf.requiresOcr;

  if (!pdf.textAvailable) {
    if (ocrMode === 'auto' && ocrInstallation().available) {
      try {
        const rendered = await renderPdfPagesToPng(buffer, { maxPages: 3 });
        warnings.push(...rendered.warnings);
        const parts: string[] = [];
        const confidences: number[] = [];
        for (const page of rendered.pages) {
          const recognized = await recognizeImage(page.png);
          parts.push(`--- Página ${page.pageNumber} ---\n${recognized.text.trim()}`);
          confidences.push(recognized.confidence);
          ocr.pagesOccluded += 1;
          ocr.languages = recognized.languages;
        }
        text = parts.join('\n\n').trim();
        ocr.applied = true;
        ocr.engine = ocrInstallation().engine;
        ocr.confidence = average(confidences);
        rows = rowsFromExtractedText(text);
        warnings.push('El texto proviene de OCR local. Revise cada celda: el OCR puede confundir números, letras y columnas.');
        if (!text) warnings.push('El OCR no devolvió texto legible.');
        if (ocr.confidence > 0 && ocr.confidence < 60) warnings.push('La confianza del OCR es baja; verifique los datos contra el documento original.');
        limitations.push('Texto obtenido por OCR local; no se garantiza la exactitud ni la estructura de la tabla. La confirmación humana es obligatoria.');
      } catch (error) {
        ocr.error = messageOf(error);
        warnings.push(`No se pudo aplicar OCR: ${ocr.error}`);
        limitations.push('El PDF no tiene capa de texto y el OCR falló; capture los datos manualmente revisando el documento.');
      }
    } else if (ocrMode === 'off') {
      limitations.push('OCR desactivado en esta petición; capture los datos manualmente revisando el documento.');
    } else {
      limitations.push(`OCR local no disponible (${ocrUnavailableReason()}); capture los datos manualmente revisando el documento.`);
    }
  }
  if (pdf.textAvailable && rows.length === 0) {
    warnings.push('Se extrajo texto, pero no se detectó una tabla consistente. La persona debe capturar o mapear los datos manualmente.');
  }

  return {
    ...common,
    format: pdf.textAvailable ? 'pdf-text' : 'pdf-scanned',
    rows,
    text: text || null,
    pageCount: pdf.pageCount,
    pagesRead: pdf.pagesRead,
    requiresOcr: pdf.requiresOcr,
    ocr,
    warnings,
    limitations,
  };
}

async function extractImageImport(buffer: Buffer, ocrMode: 'auto' | 'off', common: CommonExtraction): Promise<ImportExtraction> {
  let image;
  try {
    image = await inspectImageContent(buffer);
  } catch (error) {
    if (error instanceof ImageFormatError) throw new ImportFormatError(`Imagen inválida: ${error.message}`);
    throw error;
  }
  const warnings: string[] = [];
  const limitations = [...common.limitations];
  const ocr = baseOcr();
  ocr.required = true;
  let text = '';

  if (ocrMode === 'auto' && ocrInstallation().available) {
    try {
      const recognized = await recognizeImage(buffer);
      text = recognized.text.trim();
      ocr.applied = true;
      ocr.engine = ocrInstallation().engine;
      ocr.languages = recognized.languages;
      ocr.confidence = recognized.confidence;
      ocr.pagesOccluded = 1;
      warnings.push('El texto proviene de OCR local. Revise cada celda: el OCR puede confundir números, letras y columnas.');
      if (!text) warnings.push('El OCR no devolvió texto legible.');
      if (ocr.confidence > 0 && ocr.confidence < 60) warnings.push('La confianza del OCR es baja; verifique los datos contra el documento original.');
      limitations.push('Texto obtenido por OCR local; no se garantiza la exactitud. La confirmación humana es obligatoria.');
    } catch (error) {
      ocr.error = messageOf(error);
      warnings.push(`No se pudo aplicar OCR: ${ocr.error}`);
      limitations.push('No se extrajeron datos de la imagen; capture los datos manualmente revisando el documento.');
    }
  } else if (ocrMode === 'off') {
    limitations.push('OCR desactivado en esta petición; capture los datos manualmente revisando la imagen.');
  } else {
    limitations.push(`OCR local no disponible (${ocrUnavailableReason()}); capture los datos manualmente revisando la imagen.`);
  }

  const rows = rowsFromExtractedText(text);
  if (ocr.applied && rows.length === 0) {
    warnings.push('El OCR produjo texto sin una tabla consistente; revise el texto completo y capture las filas manualmente.');
  }
  return {
    ...common,
    format: 'image',
    rows,
    text: text || null,
    imageSize: { width: image.width, height: image.height },
    requiresOcr: true,
    ocr,
    warnings,
    limitations,
  };
}

/** Extrae un borrador revisable. Nunca persiste datos ni crea productos. */
export async function extractOfferFile(input: ExtractOfferFileInput, options: ExtractOfferFileOptions = {}): Promise<ImportExtraction> {
  const { fileName, buffer } = input;
  if (buffer.length === 0) throw new ImportFormatError('El archivo está vacío');
  if (buffer.length > MAX_IMPORT_BYTES) throw new ImportFormatError('El archivo supera el límite de 5 MB');
  const type = detectContent(buffer);
  const ocrMode = options.ocr ?? 'auto';
  const common: CommonExtraction = {
    fileName,
    headerAssumption: 'none',
    editableReviewRequired: true,
    humanConfirmationRequired: true,
    persisted: false,
    catalogModified: false,
    limitations: [
      'La extracción es local y requiere revisión editable y confirmación humana. No se modifica el catálogo automáticamente ni se inventan precios.',
    ],
  };

  if (type === 'csv') {
    try {
      const parsed = parseCsvBuffer(buffer, { requireConsistentColumns: true });
      return {
        ...common,
        format: 'csv',
        rows: parsed.rows,
        text: null,
        requiresOcr: false,
        ocr: baseOcr(),
        warnings: [
          'No se asumió que la primera fila sea encabezado ni se asignaron columnas.',
          `Codificación detectada: ${parsed.encoding}; delimitador: ${JSON.stringify(parsed.delimiter)}.`,
        ],
      };
    } catch (error) {
      if (error instanceof CsvFormatError) throw new ImportFormatError(`CSV inválido: ${error.message}`);
      throw error;
    }
  }

  if (type === 'xlsx') {
    try {
      const sheet = await readXlsxSheet(buffer);
      return {
        ...common,
        format: 'xlsx',
        rows: sheet.rows,
        text: null,
        sheetName: sheet.sheetName,
        sheetCount: sheet.sheetCount,
        requiresOcr: false,
        ocr: baseOcr(),
        warnings: [...sheet.warnings, ...(sheet.truncated ? ['Se truncaron filas por el límite de la lectura local.'] : [])],
      };
    } catch (error) {
      if (error instanceof XlsxFormatError) throw new ImportFormatError(`XLSX inválido: ${error.message}`);
      throw error;
    }
  }

  if (type === 'ole') {
    throw new ImportFormatError('Formato Excel .xls o archivo OLE no soportado; guarde el libro como .xlsx sin cifrar');
  }

  if (type === 'pdf') return extractPdfImport(buffer, ocrMode, common);
  if (type === 'jpeg' || type === 'png') return extractImageImport(buffer, ocrMode, common);

  throw new ImportFormatError(`Formato no soportado (${describeDetectedContent(type)}). Use CSV, XLSX, PDF de texto, PDF escaneado, JPG o PNG.`);
}



