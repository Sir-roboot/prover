// Parser CSV local y acotado. No interpreta el contenido como cotización:
// solo separa filas y columnas para que una persona las revise.

import { isProbablyText } from './detect';

export class CsvFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CsvFormatError';
  }
}

export type CsvEncoding = 'utf-8' | 'windows-1252' | 'utf-16le' | 'utf-16be';

export type ParsedCsv = {
  rows: string[][];
  delimiter: string;
  encoding: CsvEncoding;
  rowCount: number;
  columnCount: number;
};

export type ParseCsvOptions = {
  delimiters?: string[];
  requireConsistentColumns?: boolean;
  maxRows?: number;
  maxColumns?: number;
};

const DEFAULT_DELIMITERS = [',', ';', '\t'];
const DEFAULT_MAX_ROWS = 5000;
const DEFAULT_MAX_COLUMNS = 200;
const MAX_FIELD_LENGTH = 100_000;

function decodeCsvBuffer(buffer: Buffer): { text: string; encoding: CsvEncoding } {
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return { text: new TextDecoder('utf-16le').decode(buffer.subarray(2)), encoding: 'utf-16le' };
  }
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    return { text: new TextDecoder('utf-16be').decode(buffer.subarray(2)), encoding: 'utf-16be' };
  }
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(buffer), encoding: 'utf-8' };
  } catch {
    if (!isProbablyText(buffer)) throw new CsvFormatError('El archivo no parece ser texto CSV');
    return { text: new TextDecoder('windows-1252').decode(buffer), encoding: 'windows-1252' };
  }
}

function parseWithDelimiter(text: string, delimiter: string, maxRows: number, maxColumns: number): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  const finishField = () => {
    if (field.length > MAX_FIELD_LENGTH) throw new CsvFormatError('Una celda del CSV es demasiado grande');
    row.push(field);
    field = '';
    if (row.length > maxColumns) throw new CsvFormatError(`El CSV supera el máximo de ${maxColumns} columnas`);
  };
  const finishRow = () => {
    finishField();
    if (row.some(cell => cell.length > 0)) rows.push(row);
    row = [];
    if (rows.length > maxRows) throw new CsvFormatError(`El CSV supera el máximo de ${maxRows} filas`);
  };

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (inQuotes) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"' && field.length === 0) {
      inQuotes = true;
    } else if (char === delimiter) {
      finishField();
    } else if (char === '\r') {
      if (text[index + 1] === '\n') index += 1;
      finishRow();
    } else if (char === '\n') {
      finishRow();
    } else {
      field += char;
    }
  }
  if (inQuotes) throw new CsvFormatError('El CSV tiene una comilla sin cerrar');
  if (field.length > 0 || row.length > 0) finishRow();
  return rows;
}

function scoreRows(rows: string[][]) {
  const columnCount = rows.reduce((max, row) => Math.max(max, row.length), 0);
  const consistent = rows.every(row => row.length === columnCount);
  return { columnCount, consistent };
}

/** Separa texto delimitado. Detecta coma, punto y coma o tabulador. */
export function parseCsvText(text: string, options: ParseCsvOptions = {}): ParsedCsv {
  const delimiters = options.delimiters ?? DEFAULT_DELIMITERS;
  const maxRows = options.maxRows ?? DEFAULT_MAX_ROWS;
  const maxColumns = options.maxColumns ?? DEFAULT_MAX_COLUMNS;
  const requireConsistentColumns = options.requireConsistentColumns ?? true;
  const matches: { rows: string[][]; delimiter: string; columnCount: number; consistent: boolean }[] = [];
  let firstError: unknown;

  for (const delimiter of delimiters) {
    try {
      const rows = parseWithDelimiter(text, delimiter, maxRows, maxColumns);
      if (rows.length === 0) continue;
      matches.push({ rows, delimiter, ...scoreRows(rows) });
    } catch (error) {
      firstError ??= error;
    }
  }
  if (matches.length === 0) {
    if (firstError instanceof Error) throw firstError;
    throw new CsvFormatError('El CSV no contiene filas con datos');
  }

  // Se prefiere el delimitador que produce más columnas; la consistencia desempata.
  // El orden de DEFAULT_DELIMITERS desempata a favor de la coma.
  matches.sort((left, right) =>
    right.columnCount - left.columnCount ||
    Number(right.consistent) - Number(left.consistent) ||
    delimiters.indexOf(left.delimiter) - delimiters.indexOf(right.delimiter));
  const best = matches[0];
  if (requireConsistentColumns && !best.consistent) {
    const expected = best.columnCount;
    const rowIndex = best.rows.findIndex(row => row.length !== expected);
    throw new CsvFormatError(`El CSV tiene un número de columnas inconsistente en la fila ${rowIndex + 1}`);
  }
  if (best.columnCount === 0) throw new CsvFormatError('El CSV no contiene columnas');
  return {
    rows: best.rows,
    delimiter: best.delimiter,
    encoding: 'utf-8',
    rowCount: best.rows.length,
    columnCount: best.columnCount,
  };
}

export function parseCsvBuffer(buffer: Buffer, options: ParseCsvOptions = {}): ParsedCsv {
  const decoded = decodeCsvBuffer(buffer);
  const parsed = parseCsvText(decoded.text, options);
  return { ...parsed, encoding: decoded.encoding };
}
