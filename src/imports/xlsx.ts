// Lectura de la primera hoja de un XLSX con ExcelJS (biblioteca mantenida).
// No se evalúan fórmulas: se usa el resultado almacenado en el archivo cuando existe.
// No soporta .xls, .xlsb, archivos cifrados, macros ni estilos.

import ExcelJS from 'exceljs';
import { isZipContainer } from './detect';

export class XlsxFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'XlsxFormatError';
  }
}

export type XlsxSheet = {
  sheetName: string;
  sheetCount: number;
  rows: string[][];
  warnings: string[];
  truncated: boolean;
};

export type ReadXlsxOptions = {
  maxRows?: number;
  maxColumns?: number;
};

const DEFAULT_MAX_ROWS = 5000;
const DEFAULT_MAX_COLUMNS = 200;

function cellText(cell: ExcelJS.Cell): string {
  const value = cell.value as unknown;
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') {
    const candidate = value as { richText?: { text: string }[]; text?: unknown; formula?: string; result?: unknown; error?: unknown };
    if (Array.isArray(candidate.richText)) return candidate.richText.map(part => part.text).join('');
    if (typeof candidate.text === 'string') return candidate.text;
    if (typeof candidate.error === 'string') return candidate.error;
    if (typeof candidate.formula === 'string') {
      return candidate.result === null || candidate.result === undefined ? `=${candidate.formula}` : String(candidate.result);
    }
  }
  return String(value);
}

/** Lee la primera hoja y devuelve filas de texto listas para revisión humana. */
export async function readXlsxSheet(buffer: Buffer, options: ReadXlsxOptions = {}): Promise<XlsxSheet> {
  const maxRows = options.maxRows ?? DEFAULT_MAX_ROWS;
  const maxColumns = options.maxColumns ?? DEFAULT_MAX_COLUMNS;
  if (buffer.length === 0) throw new XlsxFormatError('El archivo está vacío');
  if (!isZipContainer(buffer)) throw new XlsxFormatError('El archivo no tiene la firma ZIP de un .xlsx');

  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(buffer as unknown as ExcelJS.Buffer);
  } catch (error) {
    throw new XlsxFormatError(`No se pudo abrir el libro: ${error instanceof Error ? error.message : 'formato inválido'}`);
  }

  if (workbook.worksheets.length === 0) throw new XlsxFormatError('El libro no contiene hojas de cálculo');
  const sheet = workbook.worksheets[0];
  const warnings: string[] = [
    'Solo se leyó la primera hoja. No se asumió encabezado ni se asignaron columnas.',
    'No se recalculan fórmulas, macros ni formatos; se muestran los valores almacenados en el archivo.',
  ];
  if (workbook.worksheets.length > 1) warnings.push(`El libro contiene ${workbook.worksheets.length} hojas; las demás no se leyeron.`);

  const rows: string[][] = [];
  let truncated = false;
  const totalRows = Math.min(sheet.rowCount, maxRows);
  if (sheet.rowCount > maxRows) truncated = true;
  for (let rowNumber = 1; rowNumber <= totalRows; rowNumber += 1) {
    const row = sheet.getRow(rowNumber);
    const cells: string[] = [];
    let usedColumns = 0;
    row.eachCell({ includeEmpty: true }, (cell, columnNumber) => {
      if (columnNumber > maxColumns) {
        truncated = true;
        return;
      }
      cells[columnNumber - 1] = cellText(cell).trim();
      if (cells[columnNumber - 1]) usedColumns = columnNumber;
    });
    if (usedColumns === 0) continue;
    rows.push(cells.slice(0, usedColumns));
  }

  if (truncated) warnings.push(`Se truncó la lectura a ${maxRows} filas y ${maxColumns} columnas.`);
  if (rows.length === 0) warnings.push('La primera hoja no contiene celdas con texto o números.');
  return { sheetName: sheet.name, sheetCount: workbook.worksheets.length, rows, warnings, truncated };
}

/** Valida que el binario sea un libro XLSX legible. */
export async function validateXlsxContent(buffer: Buffer): Promise<{ sheetName: string; sheetCount: number }> {
  const sheet = await readXlsxSheet(buffer, { maxRows: 5, maxColumns: 20 });
  return { sheetName: sheet.sheetName, sheetCount: sheet.sheetCount };
}
