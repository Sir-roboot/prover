# PROVEr

Aplicación local para que una PYME registre proveedores, configure precios de venta, compare cotizaciones recibidas por diferentes canales y tome una decisión de compra. Incluye una API y una interfaz web en HTML, CSS, Bootstrap y TypeScript sin frameworks de JavaScript.

El reporte de la entrega 2 conserva la situación de publicación existente al 24 de noviembre de 2026. Para evaluar la versión final, consulta la rama y el commit indicados en el reporte de cierre y verifica que estén disponibles en el repositorio remoto.

## Requisitos

Node.js 20.16+ (probado con 20.20), npm, MongoDB 7 **como replica set** (o Docker). El alta de ofertas usa transacciones para coordinarse con el cierre, por lo que un MongoDB standalone no es suficiente. `docker compose` levanta `rs0` con un miembro y lo inicia automáticamente. Las cotizaciones se capturan manualmente; además, el módulo de importación lee localmente CSV, XLSX, PDF de texto, PDF escaneado e imágenes (JPG/PNG) para devolver un borrador editable que una persona debe revisar y confirmar. El adjunto de evidencia se guarda localmente en `uploads/`.

## Inicio rápido

1. `npm install`
2. Copiar `.env.example` a `.env` y ajustar `MONGODB_URI` si hace falta (por defecto `mongodb://127.0.0.1:27017/prover?replicaSet=rs0`).
3. Iniciar MongoDB como replica set: `docker compose up -d` (el servicio `mongodb-init` ejecuta `rs.initiate` una vez). Verifica con `docker compose logs mongodb-init` y `docker compose exec mongodb mongosh --quiet --eval "rs.status().ok"`. El puerto se publica por defecto solo en `127.0.0.1:27017`; el volumen existente `prover_mongodb` se conserva.
4. `npm run dev`
5. Abrir `http://localhost:3000/` para utilizar la interfaz, o probar `GET http://localhost:3000/api/health`.

La interfaz usa el mismo servidor y origen que la API; Bootstrap se sirve desde la instalación local y no requiere CDN. `npm run build` compila tanto el backend como el TypeScript del navegador. `npm run dev` compila primero la interfaz e inicia el servidor en modo desarrollo. Si cambias archivos de `frontend/` mientras el servidor está activo, ejecuta `npm run build:frontend` para actualizar el JavaScript del navegador y recarga la página. También puedes usar `npm run build` y `npm start`.

Si las dependencias ya están instaladas pero el comando `npm` no está disponible en la terminal, se puede compilar y ejecutar con Node directamente:

```powershell
node node_modules/typescript/bin/tsc
node node_modules/typescript/bin/tsc -p tsconfig.frontend.json
node dist/server.js
```

Para una instalación nueva se requiere npm, que normalmente se instala junto con Node.js.

## Interfaz web

Desde la interfaz se pueden registrar departamentos, productos y proveedores; crear solicitudes con varios productos; registrar ofertas manuales y sus descuentos por lote; comparar ofertas vigentes; repartir un producto entre proveedores; guardar un borrador, confirmar avisos de precio, cerrar y reabrir la solicitud y consultar pedidos e historial. La búsqueda de productos admite texto o una expresión regular opcional. Los pedidos se preparan para que el usuario contacte a los proveedores; no se envían automáticamente.

Para probar el flujo desde cero, abre la aplicación y pulsa **Recorrido guiado** en la parte superior. La guía propone datos ficticios y explica cómo crear catálogos y solicitudes, comparar ofertas, preparar pedidos e importar una lista. La guía no registra datos por sí sola: los ejemplos se guardan en la base configurada únicamente cuando la persona realiza y confirma cada operación.

La pantalla de importación permite subir archivos admitidos, inspeccionar el texto o las filas y confirmar manualmente las ofertas. En esta interfaz las filas se asocian a productos que ya pertenecen a la solicitud; las demás se omiten para capturarlas después. La API conserva sus capacidades adicionales de creación y asociación explícitas. Los archivos adjuntos se pueden subir o reemplazar desde cada oferta y descargar mediante el enlace correspondiente.

Si usas un MongoDB instalado directamente, arráncalo con `--replSet rs0` e inicia el conjunto (`rs.initiate({_id:"rs0",members:[{_id:0,host:"127.0.0.1:27017"}]})`). `src/server.ts` comprueba al arrancar que haya replica set o mongos y falla con un mensaje claro si es standalone.

**Sin autenticación, la API escucha solo en `127.0.0.1` por defecto.** La variable `HOST` puede sobrescribir la interfaz, pero esta entrega no implementa identidad, autorización ni TLS: no debe exponerse fuera de localhost. Si se define un `HOST` no loopback, el servidor lo advierte al arrancar.

Para compilar: `npm run build`; para ejecutar el compilado: `npm start`. `npm test` compila y ejecuta la suite previa con el ejecutor de Node y después las pruebas de integración con Jest. `npm run test:jest` ejecuta solamente las pruebas de Jest sobre la selección, el cierre y la reapertura. Ambas necesitan MongoDB; Jest exige un replica set o mongos y falla si no está disponible. En la suite de Node algunas pruebas se marcan como omitidas si falta la base o si es standalone, por lo que debe revisarse también el número de omisiones. Puedes apuntar las pruebas a otro puerto con `PROVER_TEST_MONGODB=mongodb://127.0.0.1:27020` (sin nombre de base) o, preferentemente, con una URI completa mediante `PROVER_TEST_MONGODB_URI=mongodb://127.0.0.1:27018/?directConnection=true`; en ambos casos cada archivo usa una base de prueba única que elimina al terminar. La réplica aislada publicada en otro puerto requiere `directConnection=true`.

## Flujo mínimo para demostrar las tres features

1. `POST /api/suppliers` con `{"name":"Distribuidora Centro","contact":"compras@ejemplo.mx","channel":"correo"}`.
2. `POST /api/departments` con `{"name":"Bebidas","pricing":{"method":"markup","rate":0.3,"taxes":[]}}`.
3. `POST /api/products` con `{"name":"Bebida 1 L","unit":"pieza","departmentId":"<id departamento>"}`.
4. `GET /api/products/<id producto>/price?cost=100` devuelve subtotal 130 antes de impuestos.
5. `POST /api/quote-requests` con `{"title":"Compra semanal","items":[{"productId":"<id producto>","quantity":10}]}`.
6. Crear dos proveedores y dos cotizaciones con `POST /api/quote-requests/<id solicitud>/quotes`. Cuerpo: `{"supplierId":"<id proveedor>","items":[{"productId":"<id producto>","quantity":10,"unitCost":100}],"extraCharges":0,"deliveryDays":2,"paymentTerms":"Contado","sourceChannel":"correo"}`.
7. `GET /api/quote-requests/<id solicitud>/comparison` ordena ofertas por total y muestra condiciones. El menor precio se informa por producto en `lowestPriceByProduct`: `lowestSubtotal`/`lowestUnitPrice`/`quoteIds` solo compiten entre ofertas vigentes que cubren la cantidad solicitada e incluyen todos los empates. Además, `currentOffersByUnitCost` muestra **todas** las ofertas vigentes del producto, incluidas las parciales, ordenadas por costo unitario anunciado, con proveedor (`supplierId`/`supplierName`), cantidad disponible (`offeredQuantity`), reglas por lote (`lotConditions`), `rank`, `tied`, `lowestAnnouncedUnitCost`, `lowestAnnouncedUnitCostQuoteIds` y `announcedUnitCostTies`; es la vía para repartir un producto entre proveedores. El orden y los empates usan el valor completo de `unitCost` guardado, **sin redondear**: `10.00001` y `10.00002` son importes distintos y no empatan. `displayUnitCost` es solo una representación de 4 decimales para mostrar y nunca decide el orden ni un empate. No compara subtotales de cantidades distintas, no aplica precios promocionales sin una cantidad elegida y no elige proveedor. `lowestPriceQuoteIds` solo declara un total menor cuando **todas** las ofertas vigentes cubren el mismo conjunto de productos y cantidades; si hay ofertas parciales devuelve una lista vacía y `lowestPriceComparison.comparable: false`. Las ofertas históricas quedan en `historicalQuotes` y no participan. No hay autoselección: el usuario decide considerando también entrega y pago.
8. Al registrar cada cotización, PROVEr guarda por partida el precio de venta sugerido y las reglas vigentes en ese momento, incluidos sus impuestos de venta. `GET /api/products/<id producto>/quote-history` devuelve los costos y esas sugerencias, ordenados desde la cotización más reciente, con proveedor, solicitud y cargos adicionales a nivel de cotización. Las cotizaciones anteriores a este cambio muestran `suggestedPrice: null`: no se inventan precios históricos.
9. `POST /api/quote-requests/<id solicitud>/selection` con `{"quoteId":"<id cotización>"}` registra la elección manual y cierra la solicitud. Devuelve la solicitud actualizada con `selectedQuoteId` y `status: "closed"`. Responde 400 por IDs inválidos, 404 si no existe la solicitud o la oferta y 409 si la oferta pertenece a otra solicitud o la solicitud ya estaba cerrada. No selecciona automáticamente la oferta más barata.
10. `POST /api/quote-requests/<id solicitud>/reopen` reabre una solicitud cerrada y retira la selección activa para permitir elegir otra cotización. Devuelve 400 si el ID es inválido, 404 si la solicitud no existe y 409 si ya está abierta o cambió durante la operación.
11. `GET /api/quote-requests/<id solicitud>` permite verificar la decisión actual y `decisionHistory`, con las selecciones y reaperturas y sus fechas. La reapertura no envía ni cancela pedidos a proveedores; aún no hay identidad de usuario para atribuir los eventos. En una solicitud cerrada los intentos posteriores de registrar ofertas se rechazan con 409.

El flujo completo de ejemplo y los resultados reales están en `docs/entregable_2/evidencia/requests.json`; el reporte incremental y las capturas están en `docs/entregable_2/`. Para regenerar las peticiones con MongoDB local, compilar y ejecutar `node examples/capture-e2.cjs docs/entregable_2/evidencia/requests.json`. El comando crea y conserva una base de datos de ejemplo con nombre único; no utiliza datos reales. Regenerar las capturas requiere la instalación de Playwright y Microsoft Edge disponible en el espacio de trabajo original.


La evidencia E2 de integración (35 intercambios HTTP reales, JSON completo y capturas paginadas legibles) está documentada en `docs/entregable_2_integracion/EVIDENCIA_E2_INTEGRACION.md`; el JSON y las páginas están en `docs/entregable_2_integracion/evidencia_2026-11-24_1246/`.



`POST /api/quotes/<id cotización>/attachment` acepta `multipart/form-data` con campo `file` (PDF, CSV, XLSX, JPG o PNG; 5 MB). El ID se valida antes de escribir el archivo y el contenido se inspecciona por bytes reales: PDF con pdf.js, XLSX con ExcelJS, CSV con el parser local y JPG/PNG con `image-size`. `GET /api/quotes/<id cotización>/attachment` lo descarga. El archivo sirve como evidencia; la descarga no activa ninguna lectura automática. `examples/cotizacion-ejemplo.csv` es un archivo de prueba. Al reemplazar un adjunto, la actualización es compare-and-set sobre el valor leído: solo persiste el reemplazo que todavía ve el adjunto vigente. Si dos reemplazos compiten, el perdedor elimina compensatoriamente su propio archivo nuevo y responde 409, sin tocar al ganador; el anterior solo se borra después de un reemplazo persistido y si ninguna otra cotización ni la evidencia de importación lo referencia. La respuesta incluye `previousCleanup` (`none`, `removed`, `kept-shared`, `kept-evidence` o `cleanup-failed`).

## Importación asistida (borrador editable)

`POST /api/imports/inspect` recibe `multipart/form-data` con `file` (5 MB). Antes de procesarlo, el servidor captura la fecha real de carga con su propio reloj, crea una revisión con un token aleatorio y guarda solo el hash del token. La respuesta incluye `revisionId`, `uploadedAt`, `extraction`, `draft` editable como JSON y `evidence` con el archivo original conservado (nombre seguro, tamaño y SHA-256). Inspeccionar no crea ofertas ni productos: registra la revisión y conserva el archivo para auditoría. `POST /api/imports/confirm` recibe `revisionId`, `requestId`, `confirmedByHuman`, las filas revisadas y, opcionalmente, `evidence`; cada producto incluido requiere `requestedQuantity` explícita y única, y las cantidades ofrecidas por distintos proveedores no se suman. Recupera la fecha almacenada, valida todo y guarda las ofertas reales en MongoDB de forma atómica, asociando la evidencia en la misma transacción. Un producto nuevo solo se crea con `create: true`; un producto existente fuera de la solicitud solo se asocia con `associateToRequest: true`. Rechaza `confirmedUploadedAt`/`uploadedAt` enviados por el navegador. `GET /api/imports/capabilities` informa formatos, retención de evidencia y disponibilidad de OCR, y `POST /api/imports/ocr-check` ejecuta una autoprueba real de OCR. La interfaz web permite revisar y confirmar filas de productos ya presentes en la solicitud.

Formatos: CSV, XLSX (primera hoja), PDF con capa de texto, PDF escaneado e imágenes JPG/PNG. El OCR es local con tesseract.js (español e inglés) y solo se aplica a imágenes y PDF sin texto. Toda extracción exige revisión humana. El JSON editable permite asociar proveedores, productos y departamentos existentes; los productos nuevos solo se crean si la fila confirma `create: true` y aporta nombre, unidad y departamento existente. Si no se marca, la fila se omite con su motivo. No se inventan precios ni departamentos.

La fecha de la oferta es la que el servidor registró al inspeccionar el archivo, no la de confirmación. Por eso una carga más reciente sigue siendo la vigente aunque se confirme antes que una carga anterior. Las ofertas anteriores se conservan en el historial. La confirmación no cierra la solicitud ni modifica una orden en borrador: esas decisiones siguen siendo explícitas del usuario. Los detalles, límites y el informe de pruebas están en `docs/correcciones/INFORME_ADJUNTOS_IMPORTACION.md` y `docs/IMPORTACION_PERSISTENCIA.md`.

La inspección conserva el archivo original en el directorio de adjuntos (`PROVER_UPLOAD_DIR`), con nombre aleatorio `import-<uuid>.<ext>`, hash SHA-256 y registro `ImportEvidence`. La confirmación lo asocia a las ofertas en la misma transacción; un PDF corregido crea ofertas nuevas y conserva el archivo anterior mientras esté referenciado. Con varios proveedores, el modo `auto` no asocia nada: se exige `evidence.mode: "shared"` con `confirmSharedDocument: true`, o `"single-supplier"` con `supplierId`. La retención y el comando de limpieza idempotente (`npm run evidence:cleanup -- --dry-run`) se documentan en `docs/EVIDENCIA_IMPORTACION.md`.

La fecha de la sugerencia corresponde al momento en que la cotización se registra en PROVEr, no necesariamente al día en que el proveedor la emitió. La consulta independiente `GET /api/products/:id/price?cost=...` sigue calculando con la regla actual sin crear un registro histórico; la captura histórica sucede al registrar una cotización.

## Arquitectura y alcance

`src/app.ts` solo monta routers: proveedores, departamentos y productos tienen routes/controllers/services separados (`supplier*`, `department*`, `product*`); solicitudes y ofertas usan `quoteRequestRoutes.ts`, `quoteRequestController.ts` y `quoteRequestService.ts`; `src/quoteLifecycle.ts` se conserva como reexportación compatible. El flujo nuevo de pedidos está en `src/purchaseFlowRoutes.ts`, `src/purchaseFlowController.ts` y `src/purchaseFlowService.ts`, con el cálculo de lotes aislado en `src/lotPricing.ts` y las reglas de vigencia en `src/offerFreshness.ts`. `src/models.ts` define los modelos Mongoose (incluidos `PurchaseDraft`, `PurchaseOrder`, `ImportRevision`, `ImportEvidence` y `CatalogCreationLock`); `src/pricing.ts` contiene la regla de negocio de precios de venta; `src/priceHistory.ts` encapsula el historial; `src/http.ts` centraliza errores y validaciones comunes; `src/config.ts` fija el host local por defecto y normaliza hosts/orígenes; `src/requestGuard.ts` aplica la política de Host/Origin; `src/attachments/` contiene el router, la validación y las operaciones de archivo compartidas con la evidencia; `src/imports/` contiene detección de contenido, parsers, OCR, extracción, revisión, persistencia, evidencia, limpieza y su router; `src/server.ts` conecta MongoDB e inicia Express. La API responde JSON y usa 400, 404, 409 y 500 según el error. Los IDs son ObjectId de MongoDB.

En solicitudes y ofertas la precedencia de errores es: **400** para IDs o formato de cuerpo inválido, **404** para una referencia con formato válido que no existe (solicitud, proveedor, cotización) y **409** para conflictos de estado (solicitud cerrada, cotización de otra solicitud, reapertura de una solicitud abierta o regla de precios inválida). Una solicitud cerrada con un cuerpo malformado responde 400 antes de evaluar el estado.

Dependencias añadidas solo para la importación: `exceljs` (XLSX), `pdfjs-dist` (texto y rasterizado de PDF), `tesseract.js` con `@tesseract.js-data/spa` y `@tesseract.js-data/eng` (OCR local), `@napi-rs/canvas` (rasterizado/autoprueba) e `image-size` (validación estructural de imágenes). `pdf-lib` es dependencia de desarrollo para generar fixtures PDF reales en pruebas. Node 20.16+ es requisito de pdfjs-dist 5.

Esta versión está pensada para demostración local de una sola empresa. Aún no hay autenticación ni aislamiento entre empresas: no debe exponerse públicamente como servicio real ni publicarse abierto. Google Auth, API REST externa, sockets, almacenamiento de archivos en la nube, CI/CD y despliegue permanecen pendientes para el proyecto completo. Los impuestos son configurados por el usuario y el cálculo no representa asesoría fiscal.

## Consistencia entre alta de ofertas y cierre

El alta de una oferta (`POST /api/quote-requests/:id/quotes`) y el cierre por selección (`POST /api/quote-requests/:id/selection`) se serializan con el mismo documento `QuoteRequest`. El alta corre en una transacción de MongoDB que primero actualiza la solicitud de forma condicional (`{status: "open"}` e incremento de un campo interno `offersRevision`) y luego inserta la cotización. El cierre y la reapertura también escriben ese documento con actualizaciones condicionales. Gana la operación que consigue escribir primero la solicitud:

- Si el cierre gana, la transacción del alta no encuentra la solicitud abierta, aborta y responde 409; la oferta no se inserta y el incremento de `offersRevision` se revierte.
- Si el alta gana, la cotización queda confirmada antes de que el cierre continúe; el cierre posterior la conserva.
- La reapertura vuelve a habilitar altas y mantiene `decisionHistory`.

No se usa una comprobación doble fuera de la transacción. La transacción confirma con `writeConcern: majority` y lee con `readConcern: snapshot`; los conflictos transitorios se reintentan. `offersRevision` es interno (`select: false`), no se expone en la API y no modifica `updatedAt`. Los detalles, requisitos y límites están en `docs/CORRECCIONES_BACKEND_OFERTAS.md`.

## Flujo de pedidos por proveedor

Además del flujo anterior de una sola cotización ganadora, existe un flujo de compra manual por producto:

1. `POST /api/quote-requests/:id/offers` registra una oferta parcial. Cada partida puede incluir `discount: { lotQuantity, normalPrice, promotionalPrice, maxRepetitions }`. Los precios del lote son unitarios: cada `lotQuantity` unidades se cobran a `promotionalPrice` y el resto a `normalPrice`. `maxRepetitions` entero mayor o igual a 1 limita cuántos lotes reciben promoción. El valor JSON `null` **explícito** significa sin límite: se aplican todos los lotes completos que quepan. Omitir el campo, enviar `"null"`, `"Infinity"`, un decimal, un valor ≤ 0 o un número no finito como `1e400` responde 400; no se define un máximo artificial. Las ofertas, el borrador y los pedidos conservan el valor aplicado, incluido `null`, en sus snapshots.
2. `GET /api/quote-requests/:id/offers?productId=&quantity=` muestra ofertas vigentes y separa las históricas. `offers`/`currentOffers` incluyen solo la última oferta cargada de cada proveedor para cada producto, ordenada por `priceLoadDate`; `historicalOffers` conserva las anteriores con `supersededByQuoteId`. Es informativo: no elige.
3. `PUT /api/quote-requests/:id/draft` con `{ selections: [{ productId, quoteId, quantity }] }` guarda la selección manual. Se puede repartir un producto entre varios proveedores. **Guardar una partida no cierra ni selecciona automáticamente.**
4. `GET /api/quote-requests/:id/draft` devuelve la selección, `groupedOrders` agrupados por proveedor, asignación por producto, precios vigentes (`prices`/`currentPrices`) con `historicalPrices` separadas y bloqueos. Los pedidos todavía no están persistidos.
5. `POST /api/quote-requests/:id/draft/close` es el cierre explícito. Se puede cerrar con **compra parcial**: no exige cubrir todas las partidas ni cantidades, pero sí al menos una selección y que no haya precios recientes pendientes. Además, cada selección debe apuntar a la **última oferta cargada del mismo proveedor y producto**; si quedó histórica, el cierre responde 409 y exige actualizar y confirmar el precio vigente. Genera pedidos solo con lo efectivamente seleccionado; nunca permite exceder lo solicitado ni lo ofrecido y lo cotizado se conserva. Crea un `PurchaseOrder` por proveedor, con `charges` separados del subtotal; no agrega envío ni impuestos de compra.
6. `POST /api/quote-requests/:id/draft/reopen` reabre solicitud y borrador con historial. Los pedidos vigentes se conservan como `superseded`; `GET /api/quote-requests/:id/orders` muestra el histórico completo.
7. Si se registra una oferta nueva que cubre una línea elegida y cambia el precio unitario efectivo, o si es del mismo proveedor y reemplaza la seleccionada aunque el precio sea igual, el borrador recibe una notificación. `PUT /draft` conserva y actualiza esos avisos aunque cambie la cantidad; `GET /draft` expone `staleSelections` y bloquea el cierre mientras una selección use una oferta histórica. `POST /api/quote-requests/:id/draft/confirm` confirma las pendientes o solo las indicadas en `{ "notificationIds": ["..."] }`. Si la oferta nueva es del **mismo proveedor y producto**, la selección se actualiza a esa oferta vigente, recalculando precio, descuento y subtotal dentro de la transacción y dejando `selection-updated` en el historial con precios anteriores. Si es de otro proveedor, solo se informa y **nunca se cambia de proveedor**. Una notificación reemplazada o que ya no cubre la cantidad responde 409 al confirmarse de forma dirigida; al confirmar todas se marca `stale`, se informa en `conflicts` y se conserva la selección, pero eso **no autoriza** cerrar con la oferta histórica: hay que ajustar cantidad o elegir la oferta vigente.

Los endpoints anteriores (`/quotes`, `/selection`, `/reopen`, `/comparison`) siguen disponibles para compatibilidad y no se usan en este flujo. Mientras exista cualquier borrador, `/selection` y `/reopen` responden 409 para no cerrar por una vía que ignore los pedidos. `/selection` además rechaza ofertas incompletas o que ya no sean la última cargada del mismo proveedor y producto. Frente a un `saveDraft` concurrente, la selección anterior y el borrador compiten con condiciones de casado sobre `purchaseMode` y `offersRevision` del mismo `QuoteRequest`: exactamente una vía gana y nunca queda una solicitud cerrada con un borrador abierto imposible de reabrir. Los detalles, ejemplos, pruebas y limitaciones están en `docs/FLUJO_PEDIDOS_POR_PROVEEDOR.md`.

La precedencia de errores del flujo nuevo es la misma: **400** por IDs/formato/cantidades/descuento inválido, **404** por referencias válidas inexistentes y **409** por conflictos de estado, selección vacía, exceso de lo solicitado u ofrecido, precios pendientes o concurrencia.

## Mitigación de solicitudes web ajenas contra localhost

La API aplica `src/requestGuard.ts` antes de parsear cuerpos. Está pensada para reducir peticiones enviadas por páginas de otros sitios contra el servidor local:

- El encabezado `Host` debe ser `localhost`, `127.0.0.1`, `[::1]` o un host incluido explícitamente en `HOST`/`PROVER_ALLOWED_HOSTS` (lista separada por comas, sin comodines). Esto bloquea el uso de un dominio externo que resuelve a loopback (DNS rebinding).
- Si el navegador envía `Origin`, su host también debe estar permitido. Se rechaza `Origin: null`.
- Si no hay `Origin` pero llega `Sec-Fetch-Site: cross-site`, se rechaza.
- Los clientes API actuales que no envían esas cabeceras (curl, scripts, servidor a servidor) siguen funcionando. No se agregan cabeceras CORS.

**Límites reales:** esto **no es autenticación ni autorización** y no sustituye una identidad. Cualquier proceso local, o una página servida desde un host permitido (incluido otro puerto de loopback), puede llamar a la API; fuera del navegador las cabeceras se pueden omitir o falsificar. Tampoco hay TLS, cuotas ni aislamiento entre usuarios, y los hosts permitidos por configuración deben elegirse con cuidado. La política solo dificulta ataques de sitios web contra localhost y no debe presentarse como garantía de seguridad. Detalles y riesgos residuales en `docs/MITIGACION_SOLICITUDES_WEB_LOCALHOST.md`.

## Uso de IA

Se utilizaron Codex (OpenAI) y DeepSeek mediante Cline para apoyar el diseño, la implementación y revisión de código, pruebas y documentación, a partir de la guía TDS y decisiones del estudiante. El estudiante debe revisar, ejecutar y comprender el código antes de entregarlo.
