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

function safeExtension(originalName: string): string {
  const extension = path.extname(path.basename(originalName)).toLowerCase();
  return SAFE_EXTENSIONS.has(extension) ? extension : '';
}

function resolveUploadDir(uploadDir: string): string {
  return path.resolve(uploadDir);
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
