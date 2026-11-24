import { NextFunction, Request, Response } from 'express';
import mongoose from 'mongoose';

/** Error con un estado HTTP explícito para los controladores. */
export const httpError = (status: number, message: string) => Object.assign(new Error(message), { status });

export const asyncRoute = (fn: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) => Promise.resolve(fn(req, res)).catch(next);

export const validId = (id: unknown) => typeof id === 'string' && mongoose.isObjectIdOrHexString(id);

export function requireId(id: unknown): asserts id is string {
  if (Array.isArray(id) || !validId(id)) throw httpError(400, 'ID inválido');
}

export const requireBody = (body: unknown) => {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw httpError(400, 'Se requiere un objeto JSON');
};

export const allowed = (body: Record<string, unknown>, keys: string[]) =>
  Object.fromEntries(Object.entries(body).filter(([key]) => keys.includes(key)));

type HandledError = Error & { status?: number; code?: number; name?: string; type?: string };

/**
 * Traduce errores de Mongoose/Express a la misma forma de respuesta en toda la API.
 * Se usa tanto en la aplicación como en los routers que las pruebas montan aislados.
 */
export const errorHandler = (error: HandledError, _req: Request, res: Response, _next: NextFunction) => {
  const status = error.status ?? (error.name === 'ValidationError' || error.name === 'CastError' || error.name === 'MulterError'
    ? 400
    : error.code === 11000 ? 409 : 500);
  const message = status === 500
    ? 'Error interno del servidor'
    : error.name === 'CastError'
      ? 'Dato o ID inválido'
      : error.type === 'entity.parse.failed'
        ? 'JSON inválido'
        : error.message;
  res.status(status).json({ error: message });

};
