# Correcciones backend: coordinación entre registro de ofertas y cierre

Fecha: 2026-11-23. Trabajo local sobre el Entregable 2 de PROVEr. Sin push ni despliegue.

## 1. Problema corregido

Antes, `POST /api/quote-requests/:id/quotes` leía la solicitud, comprobaba `status: "open"` y después insertaba la cotización en otra operación. `POST /api/quote-requests/:id/selection` cerraba la solicitud con una actualización condicional. Entre la comprobación y la inserción del alta, el cierre podía confirmarse; una comprobación doble no elimina esa ventana porque las dos escrituras siguen siendo independientes.

El resultado incorrecto posible era: cierre confirmado y, después, una oferta insertada en una solicitud ya cerrada.

## 2. Estrategia elegida

El alta de ofertas ahora es una **transacción de MongoDB** que:

1. Actualiza primero la solicitud de forma condicional: `{_id, status: "open"}` con `$inc: {offersRevision: 1}`. Si no coincide, distingue 404 (no existe) de 409 (cerrada) y aborta.
2. Valida que las partidas correspondan a la solicitud y que el proveedor exista (404 si el ID es válido pero no existe).
3. Calcula el precio sugerido y el total.
4. Inserta la `Quote` con la misma sesión.
5. Confirma la transacción con `writeConcern: majority` y `readConcern: snapshot`.

El cierre (`selection`) y la reapertura (`reopen`) siguen siendo actualizaciones condicionales atómicas de **un solo documento**, pero escriben el mismo `QuoteRequest`. Por eso el alta y el cierre compiten por el mismo documento:

- **Gana el alta**: su bloqueo/actualización de la solicitud se confirma antes; la `Quote` queda confirmada en la misma transacción. El cierre posterior continúa y conserva la oferta.
- **Gana el cierre**: el alta no encuentra `{status: "open"}`; su transacción aborta, revierte el incremento de `offersRevision`, no inserta la `Quote` y responde 409.
- **Reapertura**: al volver a `open`, las altas posteriores se permiten de nuevo; `decisionHistory` conserva selecciones y reaperturas.
- **Dos selecciones simultáneas**: la actualización condicional `{status: "open"}` permite que solo una cierre; la otra recibe 409.

No se usa una comprobación previa fuera de la transacción como mecanismo de consistencia. La comprobación de estado relevante ocurre dentro de la transacción, en la misma escritura que serializa la operación.

## 3. Campo interno `offersRevision`

Se agregó a `QuoteRequest` como `{ type: Number, default: 0, select: false }`.

- Es la escritura que fuerza el conflicto con el cierre/reapertura.
- `select: false` evita que aparezca en las respuestas HTTP existentes.
- El alta usa `timestamps: false` en esa actualización para no alterar `updatedAt` por una simple oferta.
- Si la transacción aborta, el incremento se revierte con ella. No queda estado parcial.

## 4. Requisitos de MongoDB

- **Replica set o mongos obligatorio**: las transacciones multi-documento no existen en un `mongod` standalone. La referencia del proyecto es MongoDB 7; la sesión de pruebas usó la réplica aislada `mongo:7` (7.0.45).
- `docker-compose.yml` arranca `mongodb` con `--replSet rs0` y un servicio `mongodb-init` que ejecuta `rs.initiate` una vez. El miembro anuncia `127.0.0.1:27017` para que la aplicación del host lo descubra por el puerto publicado.
- `.env.example` usa `mongodb://127.0.0.1:27017/prover?replicaSet=rs0`.
- `src/server.ts` consulta `hello` al conectar. Si no hay `setName` (replica set) ni `msg: "isdbgrid"` (mongos), registra un error claro y no inicia la API, en lugar de aceptar ofertas sin garantías.
- Si se usa `mongod` instalado localmente, debe iniciarse con `--replSet rs0` y ejecutarse `rs.initiate` una vez.
- Para pruebas en otro puerto: `PROVER_TEST_MONGODB=mongodb://127.0.0.1:27020` (sin nombre de base). También se admite una URI completa con `PROVER_TEST_MONGODB_URI=mongodb://127.0.0.1:27018/?directConnection=true`; en ambos casos cada archivo reemplaza la base por un nombre único. El valor por defecto sigue siendo `127.0.0.1:27017`.

## 5. Verificación ejecutada

- `node node_modules/typescript/bin/tsc --noEmit` y `node node_modules/typescript/bin/tsc`: sin errores.
- En la etapa anterior, suite completa contra la réplica aislada `127.0.0.1:27018` con `directConnection=true`: **61 tests, 61 pass, 0 fail, 0 skipped**. Incluye las pruebas de competencia entre cierre y alta (`tests/quoteConcurrency.test.ts`), las validaciones 400/404/409, las pruebas del flujo de pedidos con cierre parcial, selección vacía y excesos (`tests/purchaseFlow.test.ts`, `tests/lotPricing.test.ts`), la confirmación efectiva y vigencia por fecha de carga (`tests/confirmationAndFreshness.test.ts`) y el loopback por defecto (`tests/config.test.ts`).
- Evidencia HTTP real con el servidor compilado y `examples/verify-purchase-flow.cjs`: selección manual, tres pedidos agrupados, bloqueo por precio reciente, confirmación, cierre, reapertura y pedidos `superseded`. Detalle en `docs/FLUJO_PEDIDOS_POR_PROVEEDOR.md`.
- La ejecución inicial de la suite heredada, antes de configurar la URI de pruebas, usó el valor por defecto `127.0.0.1:27017`. Quedaron dos bases de prueba vacías con prefijo `prover_test_quote_concurrency_`, que se eliminaron para dejar el contenedor como estaba. La base `prover` no se modificó.

## 6. Correcciones de la revisión posterior

- **Confirmación efectiva.** `POST /draft/confirm` ya no solo marca avisos: si la oferta nueva es del mismo proveedor y producto, actualiza la selección, recalcula importes/descuento y registra `selection-updated` con la oferta anterior y nueva. Nunca cambia a otro proveedor. Acepta `{ notificationIds }` para confirmar avisos concretos; un aviso reemplazado o sin cantidad suficiente responde 409 al confirmarse de forma dirigida. Al confirmar todas, los obsoletos se marcan `stale` y se informan en `conflicts`.
- **Vigentes vs históricas.** `GET /offers`, `GET /draft` y `GET /comparison` separan la oferta vigente por proveedor/producto de las históricas mediante `priceLoadDate`, `isCurrent`, `supersededByQuoteId`/`supersededBy`, `currentQuotes`/`historicalQuotes` y `historicalPrices`. `lowestPriceQuoteIds` solo usa vigentes; desde la revisión cruzada, además exige que todas cubran el mismo conjunto y cantidades (ver sección 7).
- **Fecha real de carga.** La vigencia usa `Quote.priceUploadedAt` (suministrada por el servidor de importación) y, para ofertas manuales, `createdAt`. El alta HTTP manual ignora `priceUploadedAt`/`priceSource` enviados por el cliente. El historial (`quote-history`) archiva `priceLoadDate` y ordena por esa fecha, no por el momento de confirmación.
- **Módulos separados.** `app.ts` quedó como montaje de routers; proveedores, departamentos y productos tienen routes/controllers/services propios. La implementación de adjuntos se conservó sin cambios.
- **Escucha local.** `src/server.ts` usa `listenHost()` y escucha en `127.0.0.1` por defecto. Un `HOST` no loopback se permite explícitamente pero se advierte: no hay autenticación ni TLS.

## 7. Correcciones de la revisión cruzada (2026-11-23)

- **Precios históricos al guardar/cerrar.** `PUT /draft` ya no descarta un aviso pendiente cuando cambia la cantidad: lo conserva y lo actualiza a la nueva cantidad y a la última oferta del mismo proveedor y producto. Además, `GET /draft` expone `staleSelections` y `draft/close` vuelve a comprobar dentro de su transacción que cada selección apunte a la oferta vigente. Marcar un aviso como `stale` no autoriza cerrar con precio histórico: hay que ajustar la cantidad o elegir la oferta vigente y confirmar. No se cambia de proveedor automáticamente y las cantidades parciales/productos omitidos siguen permitidos.
- **Carrera `/selection` vs `saveDraft`.** Se agregó el campo interno `purchaseMode` (`draft`/`legacy`, `select: false`). `saveDraft` escribe `purchaseMode: "draft"` con `{status: "open", purchaseMode: {$ne: "legacy"}}`; `/selection` escribe `purchaseMode: "legacy"` con `{status: "open", purchaseMode: {$ne: "draft"}}` y la revisión de ofertas leída. Es una regla equivalente a una transacción sobre el mismo documento: exactamente una vía gana y nunca queda una solicitud cerrada con un `PurchaseDraft` abierto. `/selection` reintenta solo conflictos de revisión y rechaza ofertas incompletas u obsoletas.
- **Comparación.** `GET /comparison` agrega `lowestPriceByProduct` (solo ofertas vigentes que cubren la cantidad, con todos los empates) y `lowestPriceComparison`. `lowestPriceQuoteIds` solo declara un total menor si todas las ofertas vigentes cubren el mismo conjunto y cantidades; si hay parciales queda vacío. Los históricos se separan y no participan. No hay autoselección.
- **Validaciones E2.** `departmentId` mal formado responde 400 y una referencia válida inexistente 404. La duplicidad de IDs hexadecimales se evalúa sin distinguir mayúsculas/minúsculas. Los errores `E11000` se traducen a 409 sin exponer colección, índice ni valores duplicados.
- **MongoDB local.** `docker-compose.yml` publica `127.0.0.1:27017:27017` por defecto y conserva el volumen `prover_mongodb`.

Verificación de esta revisión: `tsc --noEmit` sin errores y suite completa contra `PROVER_TEST_MONGODB_URI=mongodb://127.0.0.1:27018/?directConnection=true` con **71 tests, 71 pass, 0 fail, 0 skipped**. Se agregaron pruebas concurrentes reales en `tests/legacyDraftRace.test.ts` y `tests/confirmationAndFreshness.test.ts`, además de `tests/apiValidation.test.ts` y la comparación por producto.

## 8. Actualización 2026-11-24: lotes sin límite y origen local

- **Descuento sin repeticiones máximas.** `maxRepetitions: null` explícito significa ilimitado. Los enteros ≥ 1 conservan el límite anterior; el campo ausente, `"null"`, decimales, ≤ 0, `Infinity`, `1e400` o cadenas se rechazan con 400. No se inventó un máximo. El cálculo aplica todos los lotes completos y los snapshots de `Quote`, `PurchaseDraft` y `PurchaseOrder` conservan `null`. Se actualizaron `src/lotPricing.ts`, `src/models.ts`, `src/priceHistory.ts`, contratos y documentación.
- **Mitigación de solicitudes web ajenas contra localhost.** `src/requestGuard.ts` valida `Host` contra loopback/`HOST`/`PROVER_ALLOWED_HOSTS`, rechaza orígenes externos, `Origin: null` y `Sec-Fetch-Site: cross-site` sin `Origin`, y no agrega CORS. Los clientes API sin esas cabeceras siguen funcionando. **No es autenticación ni autorización**; los límites y riesgos residuales están en `docs/MITIGACION_SOLICITUDES_WEB_LOCALHOST.md`.
- **Verificación de esta copia de integración:** compilación `tsc` sin errores y **149 tests, 149 pass, 0 fail, 0 skipped** contra el replica set de `27018`. Las pruebas nuevas cubren 4/5/8 unidades con lote de 4 con y sin límite, persistencia real, historial, snapshots y flujo de compra (`tests/lotUnlimitedPersistence.test.ts`), además de la política de origen (`tests/requestGuard.test.ts`).
