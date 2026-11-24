// Detección de tipo por bytes reales, compartida por adjuntos e importaciones.
// No confía en la extensión ni en el MIME declarado por el cliente.

export type DetectedContent = 'pdf' | 'csv' | 'xlsx' | 'jpeg' | 'png' | 'ole' | null;

const PDF_HEADER = '%PDF-';
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const OLE_SIGNATURE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0]);

export function isPdf(buffer: Buffer): boolean {
  return buffer.subarray(0, Math.min(buffer.length, 1024)).toString('latin1').includes(PDF_HEADER);
}

export function isZipContainer(buffer: Buffer): boolean {
  return buffer.length >= 4 && buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04;
}

/** Descarta archivos claramente binarios antes de intentar interpretarlos como texto. */
export function isProbablyText(buffer: Buffer): boolean {
  if (buffer.length === 0) return false;
  if (buffer.length >= 2 && ((buffer[0] === 0xff && buffer[1] === 0xfe) || (buffer[0] === 0xfe && buffer[1] === 0xff))) return true;
  let suspicious = 0;
  for (const byte of buffer) {
    if (byte === 0) return false;
    if (byte < 7 || (byte > 13 && byte < 32)) suspicious += 1;
  }
  return suspicious / buffer.length < 0.01;
}

export function detectContent(buffer: Buffer): DetectedContent {
  if (buffer.length === 0) return null;
  if (isPdf(buffer)) return 'pdf';
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpeg';
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return 'png';
  if (isZipContainer(buffer)) return 'xlsx';
  if (buffer.length >= 4 && buffer.subarray(0, 4).equals(OLE_SIGNATURE)) return 'ole';
  if (isProbablyText(buffer)) return 'csv';
  return null;
}

export function hasPdfEnd(buffer: Buffer): boolean {
  return buffer.lastIndexOf(Buffer.from('%%EOF')) >= 0;
}

/** Mensaje común para tipos detectados que no se aceptan en un flujo. */
export function describeDetectedContent(type: DetectedContent): string {
  switch (type) {
    case 'pdf': return 'PDF';
    case 'csv': return 'texto/CSV';
    case 'xlsx': return 'XLSX';
    case 'jpeg': return 'JPEG';
    case 'png': return 'PNG';
    case 'ole': return 'Excel .xls u OLE';
    default: return 'contenido desconocido';
  }
}
