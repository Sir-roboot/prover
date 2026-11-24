// Rutas independientes de importación. Montar en /api/imports.
// No implementa autenticación ni persiste ofertas, productos o adjuntos.

import express, { NextFunction, Request, Response } from 'express';
import multer from 'multer';
import { extractOfferFile, MAX_IMPORT_BYTES } from './extract';
import { editableDraft, confirmHumanReview, ImportReviewError } from './review';
import { ocrInstallation, selfTestOcr, OcrError } from './ocr';
import { reviewPageHtml } from './reviewPage';

export type ImportsRouterOptions = {
  maxBytes?: number;
  ocr?: 'auto' | 'off';
  includeReviewPage?: boolean;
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
      persistence: false,
      authentication: false,
      warning: 'Sin autenticación: no exponga este servicio abierto. La importación no modifica el catálogo ni guarda ofertas.',
      formats: [
        { format: 'csv', parser: 'parser CSV local (delimitadores , ; tab)', ocr: false },
        { format: 'xlsx', parser: 'exceljs 4 (primera hoja)', ocr: false },
        { format: 'pdf-text', parser: 'pdfjs-dist 5 (capa de texto)', ocr: false },
        { format: 'pdf-scanned', parser: 'pdfjs-dist + tesseract.js', ocr: true },
        { format: 'image', parser: 'tesseract.js', ocr: true, types: ['jpeg', 'png'] },
      ],
      ocr,
      notes: [
        'Toda extracción se devuelve como borrador editable y exige confirmación humana explícita.',
        'Las ofertas confirmadas son un plan: la integración debe validar IDs y persistir sin crear productos omitidos.',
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
    const requestedOcr = typeof req.query.ocr === 'string' ? req.query.ocr : undefined;
    const ocrMode = requestedOcr === 'off' ? 'off' : defaultOcr;
    const extraction = await extractOfferFile(
      { fileName: req.file.originalname, buffer: req.file.buffer },
      { ocr: ocrMode },
    );
    res.json({
      fileName: extraction.fileName,
      declaredMime: req.file.mimetype,
      extraction,
      draft: editableDraft(extraction),
      persisted: false,
      catalogModified: false,
      confirmation: {
        endpoint: 'POST /api/imports/confirm',
        requires: [
          'confirmedByHuman: true',
          'confirmedUploadedAt: fecha de carga confirmada en ISO 8601 con zona horaria',
          'requestId: solicitud de compra existente',
          'rows: filas editadas por una persona',
        ],
        note: 'La confirmación produce un plan; no crea productos ni guarda ofertas.',
      },
    });
  }));

  router.post('/confirm', asyncRoute(async (req, res) => {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      throw Object.assign(new ImportReviewError('Se requiere un objeto JSON de revisión'), { status: 400 });
    }
    const plan = confirmHumanReview(req.body);
    res.json({
      plan,
      persisted: false,
      catalogModified: false,
      note: 'Plan calculado sin escribir en MongoDB. La persistencia y la creación explícita de productos corresponden a la integración.',
    });
  }));

  if (options.includeReviewPage !== false) {
    router.get('/review', (_req, res) => {
      res.type('html').send(reviewPageHtml());
    });
  }

  router.use((error: Error & { status?: number; name?: string; code?: string; type?: string }, _req: Request, res: Response, _next: NextFunction) => {
    let status = error.status ?? (error.name === 'MulterError' ? 400 : 500);
    let message = error.message;
    if (error instanceof multer.MulterError) {
      status = 400;
      message = error.code === 'LIMIT_FILE_SIZE'
        ? `El archivo supera el límite de ${Math.round(maxBytes / (1024 * 1024))} MB`
        : 'Error al procesar el archivo';
    } else if (error.name === 'ImportFormatError' || error.name === 'ImportReviewError' || error.name === 'OcrError') {
      status = error.status ?? 400;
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
