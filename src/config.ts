/**
 * Mientras no exista autenticación, la API escucha solo en loopback por
 * defecto. Un despliegue expuesto debe definir HOST explícitamente y añadir
 * autenticación y TLS; esta entrega no las implementa.
 */
export const listenHost = (rawHost: string | undefined = process.env.HOST) => {
  const value = rawHost?.trim();
  return value ? value : '127.0.0.1';
};

const LOOPBACK_HOSTNAMES = ['127.0.0.1', '::1', 'localhost'];

export const isLoopbackHost = (host: string) =>
  LOOPBACK_HOSTNAMES.includes(host.trim().toLowerCase());

const stripTrailingDot = (hostname: string) => hostname.endsWith('.') ? hostname.slice(0, -1) : hostname;

/**
 * Nombre de host de un encabezado `Host` o de una entrada de configuración.
 * Acepta `localhost:3000`, `127.0.0.1`, `[::1]:3000` y descarta el puerto.
 */
export const hostnameFromHostHeader = (raw: unknown): string | null => {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().toLowerCase();
  if (!value) return null;
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    return end > 1 ? stripTrailingDot(value.slice(1, end)) : null;
  }
  const colon = value.indexOf(':');
  const hostname = colon === -1 ? value : value.slice(0, colon);
  if (!hostname || !/^[a-z0-9.-]+$/.test(hostname)) return null;
  return stripTrailingDot(hostname);
};

/**
 * Nombre de host de un encabezado `Origin`. Rechaza `Origin: null` y esquemas
 * que no sean HTTP/HTTPS; esos casos no identifican un sitio concreto.
 */
export const hostnameFromOrigin = (raw: unknown): string | null => {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value || value.toLowerCase() === 'null') return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    const hostname = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
    return stripTrailingDot(hostname.toLowerCase()) || null;
  } catch {
    return null;
  }
};

/**
 * Hosts permitidos: loopback siempre; además `HOST` cuando el despliegue se
 * expone de forma explícita y `PROVER_ALLOWED_HOSTS` (lista separada por comas).
 * No se admiten comodines. Esta lista no es autenticación ni autorización.
 */
export const allowedHostnames = (
  rawHost: string | undefined = process.env.HOST,
  rawExtras: string | undefined = process.env.PROVER_ALLOWED_HOSTS,
) => {
  const allowed = new Set(LOOPBACK_HOSTNAMES);
  for (const entry of [listenHost(rawHost), ...(rawExtras ?? '').split(',')]) {
    const hostname = hostnameFromHostHeader(entry);
    if (hostname) allowed.add(hostname);
  }
  return allowed;
};

export const isAllowedHostHeader = (header: unknown, allowed = allowedHostnames()) => {
  const hostname = hostnameFromHostHeader(header);
  return Boolean(hostname && allowed.has(hostname));
};

export const isAllowedOrigin = (origin: unknown, allowed = allowedHostnames()) => {
  const hostname = hostnameFromOrigin(origin);
  return Boolean(hostname && allowed.has(hostname));
};
