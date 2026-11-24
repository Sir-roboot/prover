import { NextFunction, Request, RequestHandler, Response } from 'express';
import { allowedHostnames, isAllowedHostHeader, isAllowedOrigin } from './config';
import { httpError } from './http';

/**
 * Mitigación de solicitudes web originadas por sitios ajenos contra localhost.
 *
 * No sustituye autenticación ni autorización:
 * - Valida `Host` contra loopback y hosts configurados, lo que evita que un
 *   dominio externo que resuelve a 127.0.0.1 (DNS rebinding) use la API.
 * - Si el navegador envía `Origin`, su host debe estar permitido. Se rechaza
 *   `Origin: null`.
 * - Si no hay `Origin` pero `Sec-Fetch-Site: cross-site`, se rechaza. Esto cubre
 *   navegaciones y cargas simples de navegadores modernos.
 *
 * Los clientes API actuales (curl, scripts, servidor a servidor) no envían esas
 * cabeceras y siguen funcionando. Cualquier proceso local o página servida desde
 * un host permitido puede llamar a la API, y fuera del navegador las cabeceras
 * se pueden omitir o falsificar: por eso esto es una barrera adicional y no un
 * mecanismo de identidad. No se agregan cabeceras CORS.
 */
export type RequestGuardOptions = {
  /** Conjunto explícito para pruebas; por defecto se lee la configuración. */
  allowedHosts?: Set<string>;
};

export const requestGuard = (options: RequestGuardOptions = {}): RequestHandler => {
  const allowedHosts = options.allowedHosts ?? allowedHostnames();
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!isAllowedHostHeader(req.headers.host, allowedHosts)) {
      return next(httpError(403, 'Host no permitido'));
    }

    const origin = req.headers.origin;
    if (origin !== undefined) {
      if (!isAllowedOrigin(origin, allowedHosts)) {
        return next(httpError(403, 'Origen no permitido'));
      }
    } else if ((req.headers['sec-fetch-site'] ?? '').trim().toLowerCase() === 'cross-site') {
      // El navegador indica una petición entre sitios sin Origin identificable.
      return next(httpError(403, 'Origen no permitido'));
    }

    next();
  };
};
