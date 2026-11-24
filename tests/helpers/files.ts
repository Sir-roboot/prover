// Fixtures reales para las pruebas: XLSX con ExcelJS, PDF con pdf-lib,
// imágenes con @napi-rs/canvas y CSV generado localmente. No hay datos de producción.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { createCanvas } from '@napi-rs/canvas';

export function buildCsv(rows: string[][], delimiter = ','): Buffer {
  const escape = (cell: string) => {
    const needsQuotes = cell.includes(delimiter) || /["\r\n]/.test(cell);
    return needsQuotes ? `"${cell.replace(/"/g, '""')}"` : cell;
  };
  return Buffer.from(`${rows.map(row => row.map(escape).join(delimiter)).join('\r\n')}\r\n`, 'utf8');
}

export function buildLatin1Csv(text: string): Buffer {
  return Buffer.from(text, 'latin1');
}

export async function buildXlsx(rows: (string | number)[][]): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Cotización');
  rows.forEach(row => sheet.addRow(row));
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

export function buildPng(lines: string[], width = 760, height = 220): Buffer {
  const canvas = createCanvas(width, height);
  const context = canvas.getContext('2d');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, width, height);
  context.fillStyle = '#000000';
  context.font = '40px Arial';
  lines.forEach((line, index) => context.fillText(line, 26, 70 + index * 56));
  return canvas.toBuffer('image/png');
}

export function buildJpeg(lines: string[], width = 760, height = 220): Buffer {
  const canvas = createCanvas(width, height);
  const context = canvas.getContext('2d');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, width, height);
  context.fillStyle = '#000000';
  context.font = '40px Arial';
  lines.forEach((line, index) => context.fillText(line, 26, 70 + index * 56));
  return canvas.toBuffer('image/jpeg', 0.92);
}

export async function buildTextPdf(lines: string[]): Promise<Buffer> {
  const document = await PDFDocument.create();
  const page = document.addPage([595, 842]);
  const font = await document.embedFont(StandardFonts.Helvetica);
  lines.forEach((line, index) => {
    page.drawText(line, { x: 50, y: 780 - index * 24, size: 14, font, color: rgb(0, 0, 0) });
  });
  return Buffer.from(await document.save());
}

/** PDF con celdas en columnas posicionadas, similar a una tabla de cotización. */
export async function buildTablePdf(rows: string[][], columnX: number[] = [50, 280, 420]): Promise<Buffer> {
  const document = await PDFDocument.create();
  const page = document.addPage([595, 842]);
  const font = await document.embedFont(StandardFonts.Helvetica);
  rows.forEach((row, rowIndex) => {
    row.forEach((cell, columnIndex) => {
      page.drawText(cell, { x: columnX[columnIndex] ?? 50 + columnIndex * 130, y: 780 - rowIndex * 24, size: 12, font, color: rgb(0, 0, 0) });
    });
  });
  return Buffer.from(await document.save());
}

/** PDF sin capa de texto: una imagen rasterizada, como un escaneo. */
export async function buildScannedPdf(lines: string[]): Promise<Buffer> {
  const document = await PDFDocument.create();
  const page = document.addPage([595, 842]);
  const png = buildPng(lines, 900, 260);
  const image = await document.embedPng(png);
  page.drawImage(image, { x: 40, y: 560, width: 515, height: 149 });
  return Buffer.from(await document.save());
}

export function makeTempDir(prefix = 'prover-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function listFiles(directory: string): string[] {
  return fs.existsSync(directory) ? fs.readdirSync(directory) : [];
}

export function corruptedPdf(): Buffer {
  const header = Buffer.from('%PDF-1.7\n', 'latin1');
  const garbage = Buffer.from('esto no es un PDF válido\n%%EOF', 'latin1');
  return Buffer.concat([header, garbage]);
}

export function fakeXlsx(): Buffer {
  return Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('no es un libro real')]);
}

export function fakePng(): Buffer {
  return Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xff, 0xff, 0xff]);
}

export function fakeJpeg(): Buffer {
  return Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);
}

export function oversizePdf(): Buffer {
  const buffer = Buffer.alloc(5 * 1024 * 1024 + 32, 0x20);
  buffer.write('%PDF-1.7\n', 0, 'latin1');
  buffer.write('%%EOF', 20, 'latin1');
  return buffer;
}
