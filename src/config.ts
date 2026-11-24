/**
 * Mientras no exista autenticación, la API escucha solo en loopback por
 * defecto. Un despliegue expuesto debe definir HOST explícitamente y añadir
 * autenticación y TLS; esta entrega no las implementa.
 */
export const listenHost = (rawHost: string | undefined = process.env.HOST) => {
  const value = rawHost?.trim();
  return value ? value : '127.0.0.1';
};

export const isLoopbackHost = (host: string) =>
  ['127.0.0.1', '::1', 'localhost'].includes(host.trim().toLowerCase());
