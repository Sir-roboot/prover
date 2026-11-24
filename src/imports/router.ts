// Rutas independientes de importación. Montar en /api/imports.
// No implementa autenticación ni persiste ofertas, productos o adjuntos.

import express, { NextFunction, Request, Response } from 'express';
import multer from 'multer';
import { extractOfferFile, MAX_IMPORT_BYTES } from './extract';
import { editableDraft, ImportReviewError } from './review';
import { ocrInstallation, selfTestOcr, OcrError } from './ocr';
import { reviewPageHtml } from './reviewPage';
import {
  completeImportRevision,
  confirmImportRevision,
  failImportRevision,
  mapImportPersistenceError,
  startImportRevision,
  type ImportConfirmationHooks,
} from './persistence';

export type ImportsRouterOptions = {
  maxBytes?: number;
  ocr?: 'auto' | 'off';
  includeReviewPage?: boolean;
  /** Solo para pruebas: permite pausar la confirmación y simular una carrera. */
  confirmationHooks?: ImportConfirmationHooks;
};

const asyncRoute = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) => Promise.resolve(fn(req, res)).catch(next);

/** Router de importación con revisión editable y confirmación humana. */
export function createImportsRouter(options: ImportsRouterOptions = {}) {
  const maxBytes = options.maxBytes ?? MAX_IMPORT_BYTES;
  const defaultOcr = options.ocr ?? 'auto';
  const router = express.Router();
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: maxBytes, files: 1 } });

  router.use(express.json({ limit: '1mb' }));

  router.get('/capabilities', (_req, res) => {
    const ocr = ocrInstallation();
    res.json({
      service: 'imports',
      maxBytes,
      persistence: true,
      authentication: false,
      warning: 'Sin autenticación: no exponga este servicio abierto. La inspección no modifica el catálogo; solo la confirmación humana guarda ofertas y productos creados explícitamente.',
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
        'La confirmación humana escribe todas las ofertas y productos nuevos en una sola transacción de MongoDB.',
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
    if (!req.file) throw Object.assign(new Error(`Archivo requerido: CSV, XLSX, PDF, JPG o PNG (máximo ${Math.round(maxBytes / (1024 * 1024))} MB)`), { status: 400 });
    // La fecha se captura con el reloj del servidor ANTES de procesar el
    // archivo y se persiste junto con el token de revisión. La confirmación
    // posterior recupera este valor; no se usa ninguna fecha del navegador.
    const uploadedAt = new Date();
    const revision = await startImportRevision({
      fileName: req.file.originalname,
      declaredMime: req.file.mimetype,
      uploadedAt,
    });
    const requestedOcr = typeof req.query.ocr === 'string' ? req.query.ocr : undefined;
    const ocrMode = requestedOcr === 'off' ? 'off' : defaultOcr;
    let extraction;
    try {
      extraction = await extractOfferFile(
        { fileName: req.file.originalname, buffer: req.file.buffer },
        { ocr: ocrMode },
      );
    } catch (error) {
      await failImportRevision(revision.id, error instanceof Error ? error.message : String(error));
      throw error;
    }
    const draft = editableDraft(extraction);
    await completeImportRevision({
      revisionId: revision.id,
      extraction,
      draft,
      format: extraction.format,
    });
    res.json({
      revisionId: revision.revisionId,
      uploadedAt: uploadedAt.toISOString(),
      fileName: extraction.fileName,
      declaredMime: req.file.mimetype,
      extraction,
      draft,
      persisted: false,
      offersPersisted: false,
      revisionStored: true,
      catalogModified: false,
      confirmation: {
        endpoint: 'POST /api/imports/confirm',
        body: {
          revisionId: 'token devuelto en esta respuesta',
          requestId: 'solicitud de compra existente',
          confirmedByHuman: true,
          rows: 'filas editadas por una persona',
        },
        note: 'La confirmación usa la fecha registrada por el servidor y guarda las ofertas en una transacción. No se acepta confirmedUploadedAt.',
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

  if (options.includeReviewPage !== false) {
    router.get('/review', (_req, res) => {
      res.type('html').send(reviewPageHtml());
    });
  }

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
