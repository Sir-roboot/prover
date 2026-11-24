// Validación de contenido real para adjuntos. El MIME y la extensión se comprueban,
// pero la decisión principal se basa en los bytes del archivo. PDF y XLSX se abren
// con bibliotecas mantenidas; las imágenes se decodifican completas.

import path from 'node:path';
import { detectContent, describeDetectedContent, type DetectedContent } from '../imports/detect';
import { parseCsvBuffer, CsvFormatError } from '../imports/csv';
import { validateXlsxContent, XlsxFormatError } from '../imports/xlsx';
import { validatePdfContent, PdfFormatError } from '../imports/pdf';
import { inspectImageContent, ImageFormatError } from '../imports/image';

export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;

export type AttachmentType = 'pdf' | 'csv' | 'xlsx' | 'jpeg' | 'png';

export type AttachmentInspection = {
  type: AttachmentType;
  extension: string;
  mime: string;
  detail?: string;
};

export class AttachmentValidationError extends Error {
  status = 400;

  constructor(message: string) {
    super(message);
    this.name = 'AttachmentValidationError';
  }
}

const RULES: Record<AttachmentType, { mimes: string[]; extensions: string[] }> = {
  pdf: { mimes: ['application/pdf'], extensions: ['.pdf'] },
  csv: { mimes: ['text/csv', 'application/csv', 'text/plain', 'application/vnd.ms-excel'], extensions: ['.csv'] },
  xlsx: { mimes: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'], extensions: ['.xlsx'] },
  jpeg: { mimes: ['image/jpeg'], extensions: ['.jpg', '.jpeg'] },
  png: { mimes: ['image/png'], extensions: ['.png'] },
};

const ALLOWED_MIMES = new Set(Object.values(RULES).flatMap(rule => rule.mimes));

export function isAllowedAttachmentMime(mime: string): boolean {
  return ALLOWED_MIMES.has(mime);
}

function expectedType(declaredMime: string): AttachmentType | null {
  const match = Object.entries(RULES).find(([, rule]) => rule.mimes.includes(declaredMime));
  return match ? (match[0] as AttachmentType) : null;
}

/** Valida el contenido y exige coincidencia con MIME y, si existe, con la extensión. */
export async function inspectAttachmentContent(buffer: Buffer, originalName: string, declaredMime: string): Promise<AttachmentInspection> {
  if (buffer.length === 0) throw new AttachmentValidationError('El archivo está vacío');
  if (buffer.length > MAX_ATTACHMENT_BYTES) throw new AttachmentValidationError('El archivo supera el límite de 5 MB');
  if (!isAllowedAttachmentMime(declaredMime)) {
    throw new AttachmentValidationError('Tipo de archivo no permitido: use PDF, CSV, XLSX, JPG o PNG');
  }

  const detected = detectContent(buffer);
  if (detected === 'ole') {
    throw new AttachmentValidationError('Formato Excel .xls o archivo cifrado no soportado; use .xlsx sin cifrar');
  }
  if (!detected) throw new AttachmentValidationError('El contenido no corresponde a PDF, CSV, XLSX, JPG o PNG');
  const expected = expectedType(declaredMime);
  if (!expected || expected !== detected) {
    throw new AttachmentValidationError(`El contenido del archivo no corresponde al tipo declarado (se detectó ${describeDetectedContent(detected)})`);
  }

  const extension = path.extname(path.basename(originalName)).toLowerCase();
  if (extension && !RULES[expected].extensions.includes(extension)) {
    throw new AttachmentValidationError('La extensión del archivo no corresponde a su contenido');
  }

  try {
    switch (expected) {
      case 'pdf':
        await validatePdfContent(buffer);
        break;
      case 'xlsx':
        await validateXlsxContent(buffer);
        break;
      case 'jpeg':
      case 'png':
        await inspectImageContent(buffer);
        break;
      case 'csv':
        parseCsvBuffer(buffer, { requireConsistentColumns: true });
        break;
    }
  } catch (error) {
    if (error instanceof AttachmentValidationError) throw error;
    if (error instanceof PdfFormatError) throw new AttachmentValidationError(`PDF inválido: ${error.message}`);
    if (error instanceof XlsxFormatError) throw new AttachmentValidationError(`XLSX inválido: ${error.message}`);
    if (error instanceof CsvFormatError) throw new AttachmentValidationError(`CSV inválido: ${error.message}`);
    if (error instanceof ImageFormatError) throw new AttachmentValidationError(`Imagen inválida: ${error.message}`);
    throw error;
  }

  return { type: expected, extension: RULES[expected].extensions[0], mime: declaredMime };
}

/** Clasifica sin lanzar; útil para pruebas y diagnóstico. */
export function classifyContent(buffer: Buffer): DetectedContent {
  return detectContent(buffer);
}
