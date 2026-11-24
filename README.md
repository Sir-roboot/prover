# PROVEr

Backend para que una PYME registre proveedores, configure precios de venta, compare cotizaciones recibidas por diferentes canales y tome una decisión de compra. Avance local del entregable 2 del proyecto integrador TDS, Otoño 2026.

Al preparar el Entregable 2, el repositorio remoto público contenía el Entregable 1 y los cambios nuevos estaban en commits locales, pendientes de la revisión y autorización del estudiante para subirlos.

## Requisitos

Node.js 20.16+ (probado con 20.20), npm, MongoDB 7 (o Docker). Las cotizaciones se siguen capturando manualmente; además, el módulo de importación lee localmente CSV, XLSX, PDF de texto, PDF escaneado e imágenes (JPG/PNG) para devolver un borrador editable que una persona debe revisar y confirmar. El adjunto de evidencia se guarda localmente en `uploads/`.

## Inicio rápido

1. `npm install`
2. Copiar `.env.example` a `.env` y ajustar `MONGODB_URI` si hace falta.
3. Iniciar MongoDB (`docker compose up -d mongodb` si usas Docker).
4. `npm run dev`
5. Probar `GET http://localhost:3000/api/health`.

Para compilar: `npm run build`; para ejecutar el compilado: `npm start`; para las pruebas: `npm test`. Las pruebas de integración necesitan MongoDB local en `127.0.0.1:27017`; si no está disponible se marcan como omitidas. La suite usa bases de prueba con nombre único, que elimina al terminar.

## Flujo mínimo para demostrar las tres features

1. `POST /api/suppliers` con `{"name":"Distribuidora Centro","contact":"compras@ejemplo.mx","channel":"correo"}`.
2. `POST /api/departments` con `{"name":"Bebidas","pricing":{"method":"markup","rate":0.3,"taxes":[]}}`.
3. `POST /api/products` con `{"name":"Bebida 1 L","unit":"pieza","departmentId":"<id departamento>"}`.
4. `GET /api/products/<id producto>/price?cost=100` devuelve subtotal 130 antes de impuestos.
5. `POST /api/quote-requests` con `{"title":"Compra semanal","items":[{"productId":"<id producto>","quantity":10}]}`.
6. Crear dos proveedores y dos cotizaciones con `POST /api/quote-requests/<id solicitud>/quotes`. Cuerpo: `{"supplierId":"<id proveedor>","items":[{"productId":"<id producto>","quantity":10,"unitCost":100}],"extraCharges":0,"deliveryDays":2,"paymentTerms":"Contado","sourceChannel":"correo"}`.
7. `GET /api/quote-requests/<id solicitud>/comparison` ordena ofertas por total y muestra condiciones. `lowestPriceQuoteIds` contiene los IDs de todas las ofertas con el precio mínimo, o una lista vacía si no hay ofertas. Si hay empate, el usuario decide considerando las condiciones.
8. Al registrar cada cotización, PROVEr guarda por partida el precio de venta sugerido y las reglas vigentes en ese momento, incluidos sus impuestos de venta. `GET /api/products/<id producto>/quote-history` devuelve los costos y esas sugerencias, ordenados desde la cotización más reciente, con proveedor, solicitud y cargos adicionales a nivel de cotización. Las cotizaciones anteriores a este cambio muestran `suggestedPrice: null`: no se inventan precios históricos.
9. `POST /api/quote-requests/<id solicitud>/selection` con `{"quoteId":"<id cotización>"}` registra la elección manual y cierra la solicitud. Devuelve la solicitud actualizada con `selectedQuoteId` y `status: "closed"`. Responde 400 por IDs inválidos, 404 si no existe la solicitud o la oferta y 409 si la oferta pertenece a otra solicitud o la solicitud ya estaba cerrada. No selecciona automáticamente la oferta más barata.
10. `POST /api/quote-requests/<id solicitud>/reopen` reabre una solicitud cerrada y retira la selección activa para permitir elegir otra cotización. Devuelve 400 si el ID es inválido, 404 si la solicitud no existe y 409 si ya está abierta o cambió durante la operación.
11. `GET /api/quote-requests/<id solicitud>` permite verificar la decisión actual y `decisionHistory`, con las selecciones y reaperturas y sus fechas. La reapertura no envía ni cancela pedidos a proveedores; aún no hay identidad de usuario para atribuir los eventos. En una solicitud cerrada los intentos posteriores de registrar ofertas se rechazan con 409.

El flujo completo de ejemplo y los resultados reales están en `docs/entregable_2/evidencia/requests.json`; el reporte incremental y las capturas están en `docs/entregable_2/`. Para regenerar las peticiones con MongoDB local, compilar y ejecutar `node examples/capture-e2.cjs docs/entregable_2/evidencia/requests.json`. El comando crea y conserva una base de datos de ejemplo con nombre único; no utiliza datos reales. Regenerar las capturas requiere la instalación de Playwright y Microsoft Edge disponible en el espacio de trabajo original.

`POST /api/quotes/<id cotización>/attachment` acepta `multipart/form-data` con campo `file` (PDF, CSV, XLSX, JPG o PNG; 5 MB). El ID se valida antes de escribir el archivo y el contenido se inspecciona por bytes reales: PDF con pdf.js, XLSX con ExcelJS, CSV con el parser local y JPG/PNG con `image-size`. `GET /api/quotes/<id cotización>/attachment` lo descarga. El archivo sirve como evidencia; la descarga no activa ninguna lectura automática. `examples/cotizacion-ejemplo.csv` es un archivo de prueba. Al reemplazar un adjunto, la actualización es compare-and-set sobre el valor leído: solo persiste el reemplazo que todavía ve el adjunto vigente. Si dos reemplazos compiten, el perdedor elimina compensatoriamente su propio archivo nuevo y responde 409, sin tocar al ganador; el anterior solo se borra después de un reemplazo persistido y si ninguna otra cotización lo referencia. La respuesta incluye `previousCleanup` (`none`, `removed`, `kept-shared` o `cleanup-failed`).

## Importación asistida (borrador editable)

`POST /api/imports/inspect` recibe `multipart/form-data` con `file` (5 MB) y devuelve `extraction` más `draft`, una vista de filas editable. No persiste nada ni modifica el catálogo. `POST /api/imports/confirm` recibe las filas revisadas por una persona y devuelve un plan de ofertas, productos pendientes y filas omitidas; tampoco guarda. `GET /api/imports/review` sirve una página autocontenida para revisar y confirmar, `GET /api/imports/capabilities` informa formatos y disponibilidad de OCR, y `POST /api/imports/ocr-check` ejecuta una autoprueba real de OCR.

Formatos: CSV, XLSX (primera hoja), PDF con capa de texto, PDF escaneado e imágenes JPG/PNG. El OCR es local con tesseract.js (español e inglés) y solo se aplica a imágenes y PDF sin texto. Toda extracción exige revisión humana; los productos nuevos solo se listan como pendientes con `create: true` y las filas no creadas se omiten con su motivo. La fecha `confirmedUploadedAt` (ISO 8601 con zona horaria) es la fecha de carga que se usa para comparar ofertas y conservar historial. Los detalles, límites y el informe de pruebas están en `docs/correcciones/INFORME_ADJUNTOS_IMPORTACION.md`.

La importación sigue devolviendo `persisted: false`: es un borrador y un plan, no una escritura en MongoDB. La persistencia se integrará en la fase conjunta con el trabajo del otro modelo y no debe presentarse como terminada. **Limitación de fecha:** por ahora `confirmedUploadedAt` lo captura y puede editar una persona en la vista de revisión; el servidor solo valida el formato ISO 8601 y lo normaliza. La integración conjunta debe retirar esa captura manual y fijar el momento real de carga con el reloj del servidor al recibir o confirmar el archivo, usando ese instante para la oferta, la comparación y el historial. Mientras tanto, la fecha digitada no es la fuente definitiva.

La fecha de la sugerencia corresponde al momento en que la cotización se registra en PROVEr, no necesariamente al día en que el proveedor la emitió. La consulta independiente `GET /api/products/:id/price?cost=...` sigue calculando con la regla actual sin crear un registro histórico; la captura histórica sucede al registrar una cotización.

## Arquitectura y alcance

`src/app.ts` contiene rutas y controladores HTTP; `src/models.ts` define los modelos Mongoose; `src/pricing.ts` contiene la regla de negocio de precios; `src/priceHistory.ts` y `src/quoteLifecycle.ts` encapsulan los nuevos flujos; `src/attachments/` contiene el router, la validación y las operaciones de archivo de adjuntos; `src/imports/` contiene detección de contenido, parsers, OCR, extracción, revisión y su router; `src/server.ts` conecta MongoDB e inicia Express. La API responde JSON y usa 400, 404, 409 y 500 según el error. Los IDs son ObjectId de MongoDB.

Dependencias añadidas solo para esta funcionalidad: `exceljs` (XLSX), `pdfjs-dist` (texto y rasterizado de PDF), `tesseract.js` con `@tesseract.js-data/spa` y `@tesseract.js-data/eng` (OCR local), `@napi-rs/canvas` (rasterizado/autoprueba) e `image-size` (validación estructural de imágenes). `pdf-lib` es dependencia de desarrollo para generar fixtures PDF reales en pruebas. Node 20.16+ es requisito de pdfjs-dist 5.

Esta versión está pensada para demostración local de una sola empresa. Aún no hay autenticación ni aislamiento entre empresas: no debe exponerse públicamente como servicio real. Para reducir ese riesgo, `src/server.ts` escucha solo en `127.0.0.1`. Google Auth, API REST externa, sockets, almacenamiento de archivos en la nube, ampliación de pruebas de integración, CI/CD y despliegue permanecen pendientes para el proyecto completo. Los impuestos son configurados por el usuario y el cálculo no representa asesoría fiscal.

La selección se protege contra dos decisiones simultáneas mediante una actualización condicional. El registro de una oferta y el cierre se hacen en operaciones separadas: si ocurren exactamente al mismo tiempo, todavía puede existir una carrera; debe resolverse antes de un uso concurrente real.

## Uso de IA

Se utilizaron Codex (OpenAI) y DeepSeek mediante Cline para apoyar el diseño, la implementación y revisión de código, pruebas y documentación, a partir de la guía TDS y decisiones del estudiante. El estudiante debe revisar, ejecutar y comprender el código antes de entregarlo.
