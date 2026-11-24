// Rutas independientes de importación. Montar en /api/imports.
// Solo backend: entrega el borrador editable como JSON y no sirve interfaz web.
// No implementa autenticación. La inspección conserva el archivo original como
// evidencia, pero no escribe ofertas ni catálogo; solo la confirmación humana
// asocia la evidencia y guarda las ofertas en una transacción.

import express, { NextFunction, Request, Response } from 'express';
import multer from 'multer';
import { extractOfferFile, MAX_IMPORT_BYTES } from './extract';
import { editableDraft } from './review';
import { ocrInstallation, selfTestOcr, OcrError } from './ocr';
import {
  completeImportRevision,
  confirmImportRevision,
  failImportRevision,
  mapImportPersistenceError,
  startImportRevision,
  type ImportConfirmationHooks,
} from './persistence';
import {
  AttachmentValidationError,
  inspectAttachmentContent,
} from '../attachments/validation';
import {
  AttachmentLogger,
  FileOperations,
  defaultFileOperations,
  defaultLogger,
  defaultUploadDir,
  writeEvidenceFile,
} from '../attachments/storage';
import {
  attachEvidenceToRevision,
  discardEvidenceFile,
  evidenceRetentionDescription,
  purgeUnlinkedEvidence,
  registerImportEvidence,
  sanitizeEvidenceOriginalName,
} from './evidence';

export type ImportsRouterOptions = {
  maxBytes?: number;
  ocr?: 'auto' | 'off';
  /** Directorio compartido con los adjuntos de cotizaciones. */
  uploadDir?: string;
  fileOperations?: FileOperations;
  logger?: AttachmentLogger;
  /** Solo para pruebas: permite pausar la confirmación y simular una carrera. */
  confirmationHooks?: ImportConfirmationHooks;
};

const asyncRoute = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) => Promise.resolve(fn(req, res)).catch(next);

/** Router de importación con revisión editable y confirmación humana. */
export function createImportsRouter(options: ImportsRouterOptions = {}) {
  const maxBytes = options.maxBytes ?? MAX_IMPORT_BYTES;
  const defaultOcr = options.ocr ?? 'auto';
  const uploadDir = defaultUploadDir(options.uploadDir);
  const fileOperations = options.fileOperations ?? defaultFileOperations;
  const logger = options.logger ?? defaultLogger;
  const router = express.Router();
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: maxBytes, files: 1 } });

  router.use(express.json({ limit: '1mb' }));

  router.get('/capabilities', (_req, res) => {
    const ocr = ocrInstallation();
    res.json({
      service: 'imports',
      maxBytes,
      persistence: true,
      evidenceRetention: true,
      authentication: false,
      warning: 'Sin autenticación: no exponga este servicio abierto. La inspección conserva el archivo original y no modifica el catálogo; solo la confirmación humana guarda ofertas y productos creados explícitamente.',
      formats: [
        { format: 'csv', parser: 'parser CSV local (delimitadores , ; tab)', ocr: false },
        { format: 'xlsx', parser: 'exceljs 4 (primera hoja)', ocr: false },
        { format: 'pdf-text', parser: 'pdfjs-dist 5 (capa de texto)', ocr: false },
        { format: 'pdf-scanned', parser: 'pdfjs-dist + tesseract.js', ocr: true },
        { format: 'image', parser: 'tesseract.js', ocr: true, types: ['jpeg', 'png'] },
      ],
      ocr,
      notes: [
        'El servidor captura la fecha real de carga antes de procesar el archivo y la asocia a un revisionId aleatorio; la confirmación no acepta fechas del navegador.',
        'El archivo original se valida por contenido, se guarda con nombre aleatorio y se registra con sha256 y tamaño. La confirmación lo asocia a las ofertas en la misma transacción.',
        'Con varios proveedores el modo auto no asocia el archivo; se exige evidence.mode shared o single-supplier para evitar atribuirlo al proveedor equivocado.',
        'La confirmación humana escribe todas las ofertas y productos nuevos en una sola transacción de MongoDB.',
        'Cada producto requiere requestedQuantity explícita y única; las cantidades ofrecidas por distintos proveedores no se suman.',
        'No se cierra la solicitud ni se modifica una orden en borrador durante la importación; el cliente decide después.',
      ],
    });
  });

  router.post('/ocr-check', asyncRoute(async (_req, res) => {
    if (!ocrInstallation().available) throw Object.assign(new OcrError(ocrInstallation().reason ?? 'OCR no disponible'), { status: 503 });
    const result = await selfTestOcr();
    res.json({ ...result, note: 'Autoprueba de OCR real sobre una imagen generada localmente; no es una simulación.' });
  }));

  router.post('/inspect', upload.single('file'), asyncRoute(async (req, res) => {
    const file = req.file;
    if (!file) throw Object.assign(new Error(`Archivo requerido: CSV, XLSX, PDF, JPG o PNG (máximo ${Math.round(maxBytes / (1024 * 1024))} MB)`), { status: 400 });

    // La fecha se captura con el reloj del servidor ANTES de procesar el
    // archivo y se persiste junto con el token de revisión. La confirmación
    // posterior recupera este valor; no se usa ninguna fecha del navegador.
    const uploadedAt = new Date();
    const originalName = file.originalname;

    // 1. Validación de contenido real con la infraestructura de adjuntos. Aún no
    // se escribe nada: un archivo inválido no deja residuos.
    let inspection: Awaited<ReturnType<typeof inspectAttachmentContent>>;
    try {
      inspection = await inspectAttachmentContent(file.buffer, originalName, file.mimetype);
    } catch (error) {
      if (error instanceof AttachmentValidationError) throw error;
      throw Object.assign(new Error('No se pudo validar el contenido del archivo de importación'), { status: 500 });
    }

    // 2. Revisión con token de un solo uso, antes de escribir el archivo.
    const revision = await startImportRevision({
      fileName: originalName,
      declaredMime: file.mimetype,
      uploadedAt,
    });

    // 3. Escritura exclusiva con nombre aleatorio, tamaño y hash verificados.
    let written: Awaited<ReturnType<typeof writeEvidenceFile>>;
    try {
      written = await writeEvidenceFile(uploadDir, file.buffer, originalName, fileOperations, logger);
    } catch (error) {
      await failImportRevision(revision.id, 'No se pudo conservar el archivo original').catch(() => undefined);
      logger.warn('No se pudo conservar el archivo original de la importación.', {
        error: error instanceof Error ? error.message : String(error),
      });
      throw Object.assign(new Error('No se pudo conservar el archivo original de la importación'), { status: 500 });
    }

    // 4. Registro de evidencia y vínculo a la revisión. Si falla, se elimina el
    // archivo recién escrito (limpieza compensatoria).
    let evidenceId: string | null = null;
    try {
      const evidence = await registerImportEvidence({
        revisionId: revision.id,
        fileName: written.fileName,
        originalName,
        mime: inspection.mime,
        type: inspection.type,
        size: written.size,
        sha256: written.sha256,
      });
      evidenceId = String(evidence._id);
      await attachEvidenceToRevision(revision.id, evidence._id);
    } catch (error) {
      if (evidenceId) {
        await purgeUnlinkedEvidence(evidenceId, { uploadDir, fileOperations, logger }).catch(() => undefined);
      } else {
        await discardEvidenceFile(uploadDir, written.fileName, fileOperations, logger).catch(() => undefined);
      }
      await failImportRevision(revision.id, 'No se pudo registrar la evidencia del archivo').catch(() => undefined);
      logger.warn('No se pudo registrar la evidencia del archivo importado.', {
        error: error instanceof Error ? error.message : String(error),
      });
      throw Object.assign(new Error('No se pudo registrar la evidencia del archivo de importación'), { status: 500 });
    }

    const requestedOcr = typeof req.query.ocr === 'string' ? req.query.ocr : undefined;
    const ocrMode = requestedOcr === 'off' ? 'off' : defaultOcr;
    let extraction;
    try {
      extraction = await extractOfferFile(
        { fileName: originalName, buffer: file.buffer },
        { ocr: ocrMode },
      );
    } catch (error) {
      await failImportRevision(revision.id, error instanceof Error ? error.message : String(error)).catch(() => undefined);
      // La revisión falló: el archivo no llegará a asociarse. No se conserva un
      // huérfano; el registro queda como auditoría con estado `purged`.
      await purgeUnlinkedEvidence(evidenceId, { uploadDir, fileOperations, logger }).catch(() => undefined);
      throw error;
    }

    const draft = editableDraft(extraction);
    try {
      await completeImportRevision({
        revisionId: revision.id,
        extraction,
        draft,
        format: extraction.format,
      });
    } catch (error) {
      await failImportRevision(revision.id, 'No se pudo guardar el borrador de revisión').catch(() => undefined);
      await purgeUnlinkedEvidence(evidenceId, { uploadDir, fileOperations, logger }).catch(() => undefined);
      throw error;
    }

    res.json({
      revisionId: revision.revisionId,
      uploadedAt: uploadedAt.toISOString(),
      fileName: extraction.fileName,
      declaredMime: file.mimetype,
      extraction,
      draft,
      persisted: false,
      offersPersisted: false,
      revisionStored: true,
      catalogModified: false,
      evidence: {
        id: evidenceId,
        fileName: written.fileName,
        originalName: sanitizeEvidenceOriginalName(originalName),
        sha256: written.sha256,
        size: written.size,
        type: inspection.type,
        status: 'stored',
        retained: true,
        retention: evidenceRetentionDescription,
        download: 'La evidencia asociada se descarga con GET /api/quotes/:id/attachment',
        association: 'Al confirmar se asocia solo si todas las ofertas son de un proveedor; con varios proveedores debe declararse evidence en el cuerpo.',
      },
      confirmation: {
        endpoint: 'POST /api/imports/confirm',
        body: {
          revisionId: 'token devuelto en esta respuesta',
          requestId: 'solicitud de compra existente',
          confirmedByHuman: true,
          rows: 'filas editadas por una persona',
          evidence: 'opcional: { mode: "auto" | "single-supplier" | "shared" | "none", supplierId?, confirmSharedDocument? }',
        },
        note: 'La confirmación usa la fecha registrada por el servidor y guarda las ofertas y el vínculo de evidencia en una transacción. No se acepta confirmedUploadedAt.',
      },
    });
  }));

  router.post('/confirm', asyncRoute(async (req, res) => {
    try {
      const result = await confirmImportRevision(req.body, options.confirmationHooks);
      res.json(result);
    } catch (error) {
      throw mapImportPersistenceError(error as Error & { status?: number; name?: string; code?: number });
    }
  }));

  router.use((error: Error & { status?: number; name?: string; code?: string | number; type?: string }, _req: Request, res: Response, _next: NextFunction) => {
    let status = error.status ?? (error.name === 'MulterError' || error.name === 'ValidationError' || error.name === 'CastError'
      ? 400
      : error.code === 11000 ? 409 : 500);
    let message = error.message;
    if (error instanceof multer.MulterError) {
      status = 400;
      message = error.code === 'LIMIT_FILE_SIZE'
        ? `El archivo supera el límite de ${Math.round(maxBytes / (1024 * 1024))} MB`
        : 'Error al procesar el archivo';
    } else if (error.name === 'ImportFormatError' || error.name === 'ImportReviewError' || error.name === 'OcrError') {
      status = error.status ?? 400;
    } else if (error.name === 'ValidationError' || error.name === 'CastError') {
      status = 400;
      message = 'Datos de importación inválidos';
    } else if (error.code === 11000) {
      status = 409;
      message = 'Registro duplicado en la importación';
    } else if (status === 500) {
      message = 'Error interno del servidor';
    }
    res.status(status).json({ error: message });
  });

  return router;
}

const importsRouter = createImportsRouter();

export default importsRouter;
export { MAX_IMPORT_BYTES };
