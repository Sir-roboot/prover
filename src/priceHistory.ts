import express, { NextFunction, Request, Response } from 'express';
import mongoose from 'mongoose';
import { Product, Quote } from './models';
import { quoteLoadDate, TimedQuote } from './offerFreshness';

const asyncRoute = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) => Promise.resolve(fn(req, res)).catch(next);
const httpError = (status: number, message: string) => Object.assign(new Error(message), { status });

type QuoteWithReferences = {
  _id: unknown;
  createdAt?: Date;
  priceUploadedAt?: Date;
  priceSource?: string;
  extraCharges?: number;
  total?: number;
  supplierId?: unknown;
  requestId?: unknown;
  items: { productId: unknown; quantity: number; unitCost: number; discount?: unknown; suggestedPrice?: unknown }[];
};

const referenceId = (reference: unknown) => {
  if (reference === null || reference === undefined) return null;
  if (typeof reference === 'object' && '_id' in reference) {
    const id = (reference as { _id?: unknown })._id;
    return id === null || id === undefined ? null : String(id);
  }
  return mongoose.isObjectIdOrHexString(reference) ? String(reference) : null;
};

const referenceLabel = (reference: unknown, field: 'name' | 'title') => {
  if (!reference || typeof reference !== 'object') return null;
  const value = (reference as Record<string, unknown>)[field];
  return typeof value === 'string' ? value : null;
};

const router = express.Router();

router.get('/:id/quote-history', asyncRoute(async (req, res) => {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) throw httpError(400, 'ID inválido');
  const product = await Product.findById(id);
  if (!product) throw httpError(404, 'Producto no encontrado');

  const quotes = await Quote.find({ 'items.productId': product._id })
    .populate('supplierId', 'name')
    .populate('requestId', 'title')
    .sort({ createdAt: -1, _id: -1 });

  const history = (quotes as unknown as QuoteWithReferences[]).flatMap(quote => {
    // Para importaciones se archiva la fecha real de carga del archivo; usar la
    // fecha de confirmación haría que dos cargas fuera de orden se ordenaran mal.
    const loadDate = quoteLoadDate(quote as unknown as TimedQuote);
    return quote.items
      .filter(item => String(item.productId) === String(product._id))
      .map(item => {
        const supplierId = referenceId(quote.supplierId);
        const requestId = referenceId(quote.requestId);
        return {
          quoteId: String(quote._id),
          date: loadDate ? loadDate.toISOString() : null,
          priceLoadDate: loadDate ? loadDate.toISOString() : null,
          priceSource: quote.priceSource === 'import' || quote.priceUploadedAt ? 'import' : 'manual',
          createdAt: quote.createdAt ? new Date(quote.createdAt).toISOString() : null,
          supplier: supplierId ? { id: supplierId, name: referenceLabel(quote.supplierId, 'name') } : null,
          request: requestId ? { id: requestId, title: referenceLabel(quote.requestId, 'title') } : null,
          quantity: item.quantity,
          unitCost: item.unitCost,
          discount: item.discount ?? null,
          suggestedPrice: item.suggestedPrice ?? null,
          quoteExtraCharges: quote.extraCharges ?? 0,
          quoteTotal: quote.total ?? null,
        };
      });
  }).sort((left, right) => {
    const leftTime = left.date ? Date.parse(left.date) : 0;
    const rightTime = right.date ? Date.parse(right.date) : 0;
    return rightTime - leftTime || left.quoteId.localeCompare(right.quoteId);
  });

  res.json({
    product,
    history,
    note: 'date y priceLoadDate usan la fecha real de carga del archivo (`priceUploadedAt`) y, para ofertas manuales sin ese dato, `createdAt`; no usan el momento de confirmación. createdAt conserva la creación del registro. unitCost es el costo unitario capturado. discount conserva la oferta por lotes (cantidad, precio normal, precio promocional y límite de repeticiones) y no es un impuesto. suggestedPrice conserva la regla, los impuestos de venta y el precio sugerido al registrar la cotización; es null para registros anteriores sin cálculo guardado. quoteExtraCharges es un cargo de toda la cotización y no está incluido en unitCost. Los nombres de proveedor y solicitud reflejan sus datos actuales.',
  });
}));

router.use((error: Error & { status?: number; code?: number; name?: string }, _req: Request, res: Response, _next: NextFunction) => {
  const status = error.status ?? (error.name === 'ValidationError' || error.name === 'CastError' ? 400 : error.code === 11000 ? 409 : 500);
  res.status(status).json({ error: status === 500 ? 'Error interno del servidor' : error.message });
});

export default router;
