import express, { NextFunction, Request, Response } from 'express';
import fs from 'node:fs';
import mongoose from 'mongoose';
import path from 'node:path';
import multer from 'multer';
import { ImportEvidence, Quote } from '../models';
import {
  AttachmentValidationError,
  MAX_ATTACHMENT_BYTES,
  inspectAttachmentContent,
} from './validation';
import {
  AttachmentLogger,
  FileOperations,
  createUpload,
  defaultFileOperations,
  defaultLogger,
  defaultUploadDir,
  discardUploadedFile,
  isEvidenceFileName,
  removeStoredAttachment,
  resolveStoredAttachmentPath,
} from './storage';

export type AttachmentsRouterOptions = {
  uploadDir?: string;
  fileOperations?: FileOperations;
  logger?: AttachmentLogger;
};

const httpError = (status: number, message: string) => Object.assign(new Error(message), { status });
const asyncRoute = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) => Promise.resolve(fn(req, res)).catch(next);
const validId = (id: unknown) => typeof id === 'string' && mongoose.isObjectIdOrHexString(id);

/**
 * Router independiente de adjuntos. Se monta en /api/quotes.
 * No implementa autenticación: el servicio no debe exponerse abierto.
 */
export function createAttachmentsRouter(options: AttachmentsRouterOptions = {}) {
  const uploadDir = defaultUploadDir(options.uploadDir);
  const fileOperations = options.fileOperations ?? defaultFileOperations;
  const logger = options.logger ?? defaultLogger;
  const upload = createUpload(uploadDir);
  const router = express.Router();

  // El ID se valida antes de multer para no escribir archivos de peticiones inválidas.
  const requireId = (req: Request, _res: Response, next: NextFunction) => {
    if (!validId(req.params.id)) next(httpError(400, 'ID inválido'));
    else next();
  };

  router.post('/:id/attachment', requireId, upload.single('file'), asyncRoute(async (req, res) => {
    const file = req.file;
    if (!file) throw httpError(400, 'Archivo requerido: PDF, CSV, XLSX, JPG o PNG (máximo 5 MB)');

    let inspection: Awaited<ReturnType<typeof inspectAttachmentContent>>;
    try {
      const buffer = await fs.promises.readFile(file.path);
      inspection = await inspectAttachmentContent(buffer, file.originalname, file.mimetype);
    } catch (error) {
      await discardUploadedFile(file, fileOperations, logger);
      if (error instanceof AttachmentValidationError) throw error;
      throw httpError(500, 'No se pudo validar el archivo adjunto');
    }

    let quote;
    try {
      quote = await Quote.findById(req.params.id);
    } catch (error) {
      await discardUploadedFile(file, fileOperations, logger);
      throw error;
    }
    if (!quote) {
      await discardUploadedFile(file, fileOperations, logger);
      throw httpError(404, 'Cotización no encontrada');
    }

    const previousAttachment = quote.attachment;
    let updated;
    try {
      // Compare-and-set: solo persiste el reemplazo que leyó el adjunto todavía vigente.
      // Si dos peticiones leen el mismo adjunto anterior, únicamente una condición se cumple;
      // la otra no sobrescribe al ganador. `attachment: null` también cubre el campo ausente.
      updated = await Quote.findOneAndUpdate(
        { _id: quote._id, attachment: previousAttachment ?? null },
        { $set: { attachment: file.filename } },
        { new: true },
      );
    } catch (error) {
      // La limpieza del archivo nuevo es best-effort: jamás debe ocultar el error de MongoDB.
      await discardUploadedFile(file, fileOperations, logger);
      throw error;
    }
    if (!updated) {
      // La actualización condicional no coincidió: la cotización desapareció o, más probable,
      // otro reemplazo ganó la carrera. Este archivo nuevo nunca quedó referenciado, así que
      // se elimina como compensación; el archivo del ganador es un UUID distinto y no se toca.
      // Si la limpieza falla, removeFileSafely registra el warning y no oculta el 409/404.
      const newFileRemoved = await discardUploadedFile(file, fileOperations, logger);
      if (!newFileRemoved) {
        logger.warn('El archivo nuevo perdedor no pudo eliminarse; queda sin referencia y requiere limpieza manual.', {
          file: file.filename,
        });
      }
      let quoteStillExists: boolean;
      try {
        quoteStillExists = Boolean(await Quote.exists({ _id: quote._id }));
      } catch (error) {
        // Si no se puede verificar, se informa el conflicto en lugar de un 500 tardío:
        // el archivo nuevo ya se intentó limpiar y el ganador no se toca.
        logger.warn('No se pudo verificar la cotización tras perder el reemplazo; se informa conflicto.', {
          error: error instanceof Error ? error.message : String(error),
        });
        quoteStillExists = true;
      }
      if (!quoteStillExists) throw httpError(404, 'Cotización no encontrada');
      throw httpError(409, 'El adjunto fue reemplazado por otra operación; se conserva el adjunto ganador');
    }

    // El anterior solo se elimina después de que MongoDB confirmó el reemplazo.
    let previousCleanup: 'none' | 'removed' | 'kept-shared' | 'kept-evidence' | 'cleanup-failed' = 'none';
    if (previousAttachment && previousAttachment !== file.filename) {
      try {
        const sharedByAnotherQuote = await Quote.exists({ attachment: previousAttachment, _id: { $ne: updated._id } });
        // Un archivo `import-*` puede seguir siendo la evidencia registrada de
        // esta o de otras ofertas aunque esta cotización ya no lo referencie.
        // Esa referencia la gobierna la política de retención, no este endpoint.
        const keptByEvidence = !sharedByAnotherQuote
          && isEvidenceFileName(previousAttachment)
          && Boolean(await ImportEvidence.exists({
            fileName: previousAttachment,
            status: { $in: ['stored', 'linking', 'linked', 'purging'] },
          }));
        if (sharedByAnotherQuote) {
          previousCleanup = 'kept-shared';
          logger.warn('El adjunto anterior está referenciado por otra cotización; se conserva.', { file: previousAttachment });
        } else if (keptByEvidence) {
          previousCleanup = 'kept-evidence';
          logger.warn('El adjunto anterior es evidencia de importación retenida; se conserva.', { file: previousAttachment });
        } else {
          previousCleanup = await removeStoredAttachment(uploadDir, previousAttachment, fileOperations, logger) ? 'removed' : 'cleanup-failed';
        }
      } catch (error) {
        // Si no se puede verificar el uso compartido o de evidencia, se conserva el anterior.
        previousCleanup = 'cleanup-failed';
        logger.warn('No se pudo verificar si el adjunto anterior estaba compartido; se conserva.', {
          file: previousAttachment,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    res.json({ quoteId: updated.id, attachment: updated.attachment, type: inspection.type, previousCleanup });
  }));

  router.get('/:id/attachment', requireId, asyncRoute(async (req, res) => {
    const quote = await Quote.findById(req.params.id);
    if (!quote) throw httpError(404, 'Cotización no encontrada');
    if (!quote.attachment) throw httpError(404, 'La cotización no tiene adjunto');
    const filePath = resolveStoredAttachmentPath(uploadDir, quote.attachment);
    if (!filePath) throw httpError(404, 'Adjunto no encontrado');
    try {
      const stat = await fs.promises.stat(filePath);
      if (!stat.isFile()) throw httpError(404, 'Adjunto no encontrado');
    } catch (error) {
      if (error && typeof error === 'object' && 'status' in error) throw error;
      throw httpError(404, 'Adjunto no encontrado');
    }
    // `dotfiles: 'allow'` es seguro aquí: el nombre se validó como basename y la ruta
    // se resolvió dentro de uploadDir. Sin esta opción, send() responde 404 cuando
    // el worktree vive en una carpeta que empieza con punto (p. ej. .prover_...).
    res.download(filePath, path.basename(filePath), { dotfiles: 'allow' });
  }));

  router.use((error: Error & { status?: number; code?: string; name?: string; type?: string }, _req: Request, res: Response, _next: NextFunction) => {
    let status = error.status ?? (error.name === 'MulterError' ? 400 : 500);
    let message = error.message;
    if (error instanceof multer.MulterError) {
      status = 400;
      message = error.code === 'LIMIT_FILE_SIZE'
        ? 'El archivo supera el límite de 5 MB'
        : error.code === 'LIMIT_FILE_COUNT' ? 'Solo se permite un archivo' : 'Error al procesar el archivo';
    } else if (error.name === 'CastError') {
      status = 400;
      message = 'Dato o ID inválido';
    } else if (status === 500) {
      message = 'Error interno del servidor';
    }
    res.status(status).json({ error: message });
  });

  return router;
}

const attachmentsRouter = createAttachmentsRouter();

export default attachmentsRouter;
export { MAX_ATTACHMENT_BYTES, inspectAttachmentContent, resolveStoredAttachmentPath };

