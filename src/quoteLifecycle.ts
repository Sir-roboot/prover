import express, { NextFunction, Request, Response } from 'express';
import mongoose from 'mongoose';
import { Quote, QuoteRequest } from './models';

const httpError = (status: number, message: string) => Object.assign(new Error(message), { status });
const asyncRoute = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) => Promise.resolve(fn(req, res)).catch(next);
const requireId = (id: unknown) => { if (typeof id !== 'string' || !mongoose.isValidObjectId(id)) throw httpError(400, 'ID inválido'); };

const router = express.Router();

// El usuario elige manualmente entre las ofertas (incluidas las empatadas). No hay elección automática.
router.post('/:id/selection', asyncRoute(async (req, res) => {
  const { id } = req.params;
  const quoteId = (req.body as { quoteId?: unknown } | undefined)?.quoteId;
  requireId(id);
  requireId(quoteId);

  const request = await QuoteRequest.findById(id);
  if (!request) throw httpError(404, 'Solicitud no encontrada');
  const quote = await Quote.findById(quoteId as string);
  if (!quote) throw httpError(404, 'Cotización no encontrada');
  if (String(quote.requestId) !== String(request._id)) throw httpError(409, 'La cotización pertenece a otra solicitud');
  if (request.status !== 'open') throw httpError(409, 'La solicitud está cerrada');

  // Actualización condicional atómica: solo una selección puede cerrar la solicitud.
  const updated = await QuoteRequest.findOneAndUpdate(
    { _id: request._id, status: 'open' },
    {
      $set: { status: 'closed', selectedQuoteId: quote._id },
      $push: { decisionHistory: { action: 'selected', quoteId: quote._id, at: new Date() } },
    },
    { new: true, runValidators: true },
  );
  if (!updated) throw httpError(409, 'La solicitud ya fue cerrada por otra selección');
  res.json(updated);
}));

// Reabrir no envía ni cancela pedidos: solo permite corregir la decisión interna.
router.post('/:id/reopen', asyncRoute(async (req, res) => {
  const { id } = req.params;
  requireId(id);
  const request = await QuoteRequest.findById(id);
  if (!request) throw httpError(404, 'Solicitud no encontrada');
  if (request.status !== 'closed') throw httpError(409, 'La solicitud ya está abierta');

  const previousQuote = request.selectedQuoteId;
  const event = {
    action: 'reopened' as const,
    ...(previousQuote ? { quoteId: previousQuote } : {}),
    at: new Date(),
  };
  const updated = await QuoteRequest.findOneAndUpdate(
    { _id: request._id, status: 'closed', selectedQuoteId: previousQuote ?? null },
    { $set: { status: 'open' }, $unset: { selectedQuoteId: 1 }, $push: { decisionHistory: event } },
    { new: true, runValidators: true },
  );
  if (!updated) throw httpError(409, 'La solicitud cambió; vuelve a consultarla');
  res.json(updated);
}));

router.use((error: Error & { status?: number }, _req: Request, res: Response, _next: NextFunction) => {
  const status = error.status ?? 500;
  res.status(status).json({ error: status === 500 ? 'Error interno del servidor' : error.message });
});

export default router;
