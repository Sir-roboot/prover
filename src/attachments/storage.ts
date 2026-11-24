// Operaciones de archivo aisladas y seguras. La limpieza nunca lanza:
// informa el fallo y deja que el error original siga su curso.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import multer from 'multer';
import { MAX_ATTACHMENT_BYTES, isAllowedAttachmentMime } from './validation';

export type FileOperations = {
  unlink(filePath: string): Promise<void>;
};

export type AttachmentLogger = {
  warn(message: string, details?: unknown): void;
};

export const defaultFileOperations: FileOperations = {
  unlink: filePath => fs.promises.unlink(filePath),
};

export const defaultLogger: AttachmentLogger = {
  warn: (message, details) => console.warn(message, details ?? ''),
};

const SAFE_EXTENSIONS = new Set(['.pdf', '.csv', '.xlsx', '.jpg', '.jpeg', '.png']);

/**
 * Prefijo exclusivo de los archivos que conserva la importación. Permite que la
 * limpieza de huérfanos reconozca sus propios archivos sin tocar adjuntos que el
 * usuario ya tenía en el directorio.
 */
export const EVIDENCE_FILE_PREFIX = 'import-';

const EVIDENCE_FILE_PATTERN = /^import-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(pdf|csv|xlsx|jpg|jpeg|png)$/i;

function safeExtension(originalName: string): string {
  const extension = path.extname(path.basename(originalName)).toLowerCase();
  return SAFE_EXTENSIONS.has(extension) ? extension : '';
}

function resolveUploadDir(uploadDir: string): string {
  return path.resolve(uploadDir);
}

/**
 * Directorio de adjuntos compartido por cotizaciones e importaciones. Se puede
 * aislar con `PROVER_UPLOAD_DIR` (las pruebas lo apuntan a un directorio temporal).
 */
export function defaultUploadDir(rawDir: string | undefined = process.env.PROVER_UPLOAD_DIR): string {
  const value = rawDir?.trim();
  return path.resolve(value || path.join(process.cwd(), 'uploads'));
}

/** Solo los nombres creados por `writeEvidenceFile` se consideran evidencia. */
export function isEvidenceFileName(filename: string | undefined): boolean {
  return typeof filename === 'string' && EVIDENCE_FILE_PATTERN.test(filename);
}

export function createEvidenceFileName(originalName: string): string {
  return `${EVIDENCE_FILE_PREFIX}${crypto.randomUUID()}${safeExtension(originalName)}`;
}

export type WrittenEvidenceFile = {
  fileName: string;
  size: number;
  sha256: string;
};

/**
 * Escribe el archivo original con nombre aleatorio y bandera exclusiva (`wx`):
 * nunca sobrescribe un archivo existente. Verifica tamaño y hash leyendo de
 * vuelta; si algo falla, elimina su propio archivo antes de propagar el error.
 */
export async function writeEvidenceFile(
  uploadDir: string,
  buffer: Buffer,
  originalName: string,
  fileOperations: FileOperations = defaultFileOperations,
  logger: AttachmentLogger = defaultLogger,
): Promise<WrittenEvidenceFile> {
  if (buffer.length === 0) throw new Error('No se puede conservar un archivo vacío como evidencia');
  const root = resolveUploadDir(uploadDir);
  await fs.promises.mkdir(root, { recursive: true });

  let fileName = createEvidenceFileName(originalName);
  let filePath = path.join(root, fileName);
  for (let attempt = 1; ; attempt += 1) {
    try {
      await fs.promises.writeFile(filePath, buffer, { flag: 'wx', mode: 0o600 });
      break;
    } catch (error) {
      // Colisión de UUID: se reintenta con otro nombre; cualquier otro error se propaga.
      if ((error as NodeJS.ErrnoException).code === 'EEXIST' && attempt < 3) {
        fileName = createEvidenceFileName(originalName);
        filePath = path.join(root, fileName);
        continue;
      }
      throw error;
    }
  }

  try {
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile() || stat.size !== buffer.length) {
      throw new Error('El archivo de evidencia no se escribió completo');
    }
    const onDisk = await fs.promises.readFile(filePath);
    const sha256 = crypto.createHash('sha256').update(onDisk).digest('hex');
    if (sha256 !== crypto.createHash('sha256').update(buffer).digest('hex')) {
      throw new Error('El archivo de evidencia no coincide con el contenido recibido');
    }
    return { fileName, size: stat.size, sha256 };
  } catch (error) {
    await removeFileSafely(filePath, fileOperations, logger, 'evidencia incompleta de importación');
    throw error;
  }
}

export function createUpload(uploadDir: string) {
  const root = resolveUploadDir(uploadDir);
  return multer({
    storage: multer.diskStorage({
      destination: (_req, _file, callback) => {
        try {
          fs.mkdirSync(root, { recursive: true });
          callback(null, root);
        } catch (error) {
          callback(error as Error, root);
        }
      },
      filename: (_req, file, callback) => callback(null, `${crypto.randomUUID()}${safeExtension(file.originalname)}`),
    }),
    limits: { fileSize: MAX_ATTACHMENT_BYTES, files: 1 },
    fileFilter: (_req, file, callback) => callback(null, isAllowedAttachmentMime(file.mimetype)),
  });
}

/** Solo acepta nombres simples dentro del directorio configurado; rechaza rutas y traversal. */
export function resolveStoredAttachmentPath(uploadDir: string, filename: string | undefined): string | null {
  if (!filename || filename !== path.basename(filename)) return null;
  const root = resolveUploadDir(uploadDir);
  const resolved = path.resolve(root, filename);
  const relative = path.relative(root, resolved);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null;
  return resolved;
}

export async function removeFileSafely(
  filePath: string,
  fileOperations: FileOperations = defaultFileOperations,
  logger: AttachmentLogger = defaultLogger,
  label = 'archivo',
): Promise<boolean> {
  try {
    await fileOperations.unlink(filePath);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return true;
    logger.warn(`No se pudo eliminar el ${label}; no se ocultó el resultado principal.`, {
      file: path.basename(filePath),
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

export async function removeStoredAttachment(
  uploadDir: string,
  filename: string | undefined,
  fileOperations: FileOperations = defaultFileOperations,
  logger: AttachmentLogger = defaultLogger,
): Promise<boolean> {
  const filePath = resolveStoredAttachmentPath(uploadDir, filename);
  if (!filePath) {
    logger.warn('Se omitió la limpieza de un adjunto con nombre no seguro.', { file: filename ?? '' });
    return false;
  }
  return removeFileSafely(filePath, fileOperations, logger, 'adjunto anterior');
}

export function discardUploadedFile(
  file: Express.Multer.File | undefined,
  fileOperations: FileOperations = defaultFileOperations,
  logger: AttachmentLogger = defaultLogger,
): Promise<boolean> {
  if (!file?.path) return Promise.resolve(true);
  return removeFileSafely(file.path, fileOperations, logger, 'archivo recién subido');
}
