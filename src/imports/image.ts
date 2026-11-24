// Verificación estructural de imágenes con image-size (parser puro JS).
// No se decodifican todos los píxeles: se valida firma, tipo, dimensiones y
// límites del encabezado. Esto evita que un archivo corrupto tumbe el proceso;
// el OCR (WASM) reporta un error controlado si los datos están dañados.

import { imageSize } from 'image-size';
import { detectContent } from './detect';

export class ImageFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImageFormatError';
  }
}

export type ImageInspection = {
  format: 'jpeg' | 'png';
  width: number;
  height: number;
};

const MAX_PIXELS = 40_000_000;

export async function inspectImageContent(buffer: Buffer): Promise<ImageInspection> {
  const detected = detectContent(buffer);
  if (detected !== 'jpeg' && detected !== 'png') {
    throw new ImageFormatError('El contenido no corresponde a una imagen JPEG o PNG');
  }
  let dimensions: { width?: number; height?: number; type?: string };
  try {
    dimensions = imageSize(buffer);
  } catch (error) {
    throw new ImageFormatError(`La imagen no se pudo interpretar: ${error instanceof Error ? error.message : 'datos inválidos'}`);
  }
  const width = dimensions.width;
  const height = dimensions.height;
  if (!Number.isFinite(width) || !Number.isFinite(height) || !width || !height || width <= 0 || height <= 0) {
    throw new ImageFormatError('La imagen tiene dimensiones inválidas');
  }
  const expected = detected === 'jpeg' ? 'jpg' : 'png';
  if (dimensions.type && dimensions.type !== expected) {
    throw new ImageFormatError(`La imagen declara un tipo inconsistente (${dimensions.type})`);
  }
  if (width * height > MAX_PIXELS) {
    throw new ImageFormatError('La imagen supera el máximo de 40 megapíxeles');
  }
  return { format: detected, width, height };
}
