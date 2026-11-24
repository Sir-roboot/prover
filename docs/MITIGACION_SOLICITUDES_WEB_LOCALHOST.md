# Mitigación de solicitudes web ajenas contra localhost

Fecha: 2026-11-24. Trabajo local en `.prover_e2_integracion`; sin autenticación, sin push ni despliegue.

## 1. Contexto y amenaza

La API se pensó para una demostración local sin identidad. Por defecto escucha en `127.0.0.1`, pero un navegador que visita un sitio externo puede intentar hablar con `http://localhost:3000` o `http://127.0.0.1:3000`. Los riesgos considerados son:

- **CSRF-like / peticiones simples:** un formulario o `fetch` del sitio atacante intenta crear proveedores, ofertas o cerrar pedidos.
- **DNS rebinding:** un dominio del atacante resuelve a `127.0.0.1`; el navegador cree que es el mismo origen y permite leer respuestas de la API.
- **Sondeo de puertos locales:** el sitio atacante intenta detectar servicios en loopback.
- **Lectura entre orígenes:** sin CORS, el navegador ya bloquea la lectura de respuestas de otro origen, pero eso no impide que una petición simple llegue al servidor.

No se consideran resueltos los ataques de un proceso local malicioso, de una extensión del navegador ni de una página servida desde un host que la configuración permita. Tampoco hay identidad de usuario: el servidor no puede distinguir quién llama.

## 2. Alternativas evaluadas

- **CORS permisivo:** no sirve como defensa. Añadir `Access-Control-Allow-Origin: *` empeora la situación porque permitiría leer respuestas a cualquier sitio. No se agregaron cabeceras CORS.
- **Tokens CSRF:** requieren sesión/cookie o una identidad, además de cambios en un frontend y en el ciclo de vida del token. Sin identidad no pueden garantizarse y no se inventaron.
- **Cookies `SameSite`:** no aplican porque la API no usa cookies de sesión.
- **Validar `Referer`:** es opcional y puede faltar por políticas de privacidad; no se usa como control principal.
- **Validar `Origin`:** el navegador lo agrega en peticiones CORS y en envíos de formulario, y JavaScript de la página no puede falsificarlo. Es útil, pero puede faltar en otros clientes.
- **`Sec-Fetch-Site` (Fetch Metadata):** los navegadores modernos lo agregan y permite reconocer peticiones entre sitios. No lo envían los clientes API.
- **Allowlist de `Host`:** bloquea DNS rebinding porque el navegador conserva el dominio del atacante en `Host`; el servidor solo acepta loopback o hosts configurados.
- **Escucha solo en loopback:** ya es el valor por defecto (`src/config.ts`, `HOST=127.0.0.1`), pero no impide que el navegador del usuario haga peticiones a loopback.
- **Límite de tasa por IP:** con todas las conexiones locales compartiendo loopback sería débil y no sustituye identidad; no se implementó.

## 3. Política implementada

`src/requestGuard.ts` se ejecuta en `src/app.ts` antes de `express.json()`:

1. Normaliza `Host` y exige que sea `localhost`, `127.0.0.1`, `[::1]` o un host de `HOST`/`PROVER_ALLOWED_HOSTS` (lista separada por comas, sin comodines). Si no, responde 403.
2. Si llega `Origin`, su host debe estar en la misma lista. Se rechaza `Origin: null` y cualquier esquema que no sea HTTP/HTTPS. Si no, responde 403.
3. Si no hay `Origin` y `Sec-Fetch-Site: cross-site`, responde 403. Un `Origin` permitido tiene prioridad para no romper páginas locales que el navegador clasifique como cross-site (por ejemplo `localhost` contra `127.0.0.1`).
4. No se agregan cabeceras CORS ni se abre la API a otros orígenes.
5. Los errores usan la forma JSON existente: `{"error":"Host no permitido"}` u `{"error":"Origen no permitido"}` con estado 403.

La lista de hosts se calcula con `allowedHostnames()` en `src/config.ts`. `PROVER_ALLOWED_HOSTS` está documentada en `.env.example`. Los puertos no forman parte de la comparación: se permite cualquier puerto de un host permitido, porque el servidor no conoce de antemano el puerto de un frontend local.

## 4. Compatibilidad con clientes actuales

- `curl`, scripts de Node/Python y llamadas servidor a servidor no envían `Origin` ni `Sec-Fetch-Site`: siguen funcionando si usan un `Host` permitido (por defecto `127.0.0.1`, `localhost` o `[::1]`).
- Supertest y los clientes de prueba usan `Host: 127.0.0.1:<puerto>`: pasan la política; la suite completa lo verifica.
- Una página servida en otro puerto de loopback (`http://localhost:5173`) puede llamar: su `Origin` es loopback. Sin embargo, para **leer** la respuesta entre orígenes seguiría haciendo falta CORS o un proxy del frontend; este cambio no agrega CORS y no desarrolla frontend.
- Un despliegue explícito con `HOST=0.0.0.0` o un nombre de red debe declarar los hosts que usarán los clientes en `PROVER_ALLOWED_HOSTS`; de lo contrario recibirá 403.

## 5. Garantías y límites reales

- **No es autenticación ni autorización.** No identifica usuarios, no aplica permisos por empresa y no sustituye un login, tokens, TLS ni cuotas.
- Un proceso local o una página local de un host permitido puede llamar a la API. La política reduce ataques de sitios externos contra localhost, no crea un perímetro de confianza dentro de la máquina.
- Fuera del navegador, `Host`, `Origin` y `Sec-Fetch-Site` pueden omitirse o falsificarse. La allowlist de `Host` sí se evalúa en el servidor, pero no demuestra identidad.
- Navegadores antiguos o clientes que no envían `Sec-Fetch-Site` pueden quedar cubiertos solo por `Origin`; una petición sin ambas cabeceras se acepta para no romper clientes API.
- No hay límite de tasa, detección de fuerza bruta, TLS, registro de auditoría por usuario ni separación entre inquilinos.
- Si se configura un host externo en `HOST`/`PROVER_ALLOWED_HOSTS`, se amplía deliberadamente la superficie. Debe hacerse solo en un entorno controlado y con autenticación/TLS.
- La política no protege contra una extensión del navegador, malware local, un proxy comprometido ni una mala configuración del sistema operativo.

## 6. Pruebas

- `tests/requestGuard.test.ts`: normalización de `Host`/`Origin`, rechazo de sufijos, comodines, `Origin: null`, `Sec-Fetch-Site: cross-site` y hosts externos; aceptación de clientes sin cabeceras y de orígenes loopback; ausencia de cabeceras CORS.
- `tests/config.test.ts`: sigue verificando el host de escucha loopback por defecto y la identificación de hosts no loopback.
- Las pruebas de integración existentes usan supertest sin `Origin` y confirman que los flujos actuales no se rompen.
