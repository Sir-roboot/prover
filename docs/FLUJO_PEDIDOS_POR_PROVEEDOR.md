# Flujo de pedidos agrupados por proveedor

Fecha: 2026-11-23. Trabajo local en el worktree `.prover_correcciones_deepseek1`. Sin push ni despliegue.

Este documento complementa `CORRECCIONES_BACKEND_OFERTAS.md`. Describe el flujo nuevo acordado: selección manual por producto y cantidad, descuentos por lotes, pedidos agrupados por proveedor, cierre explícito y reapertura con historial. Los endpoints anteriores se conservan como compatibilidad y no se usan para este flujo.

## 1. Decisiones principales

- **Selección manual, nunca automática.** El usuario elige una oferta y una cantidad por producto. Se puede repartir la misma cantidad entre varias ofertas/proveedores. Guardar una selección **no** cierra la solicitud ni la elige como ganadora.
- **Borrador separado del contrato anterior.** Se agregaron `PurchaseDraft` y `PurchaseOrder`. La decisión anterior (`selectedQuoteId` y `decisionHistory`) no se toca en el flujo nuevo.
- **Cierre explícito, con compra parcial permitida.** `POST /draft/close` es la única operación que cierra y crea los pedidos. No exige cubrir todas las partidas ni todas las cantidades: se puede comprar solo una parte de lo cotizado. Sí exige al menos una partida seleccionada, que no haya precios recientes pendientes de confirmar y que ninguna selección exceda lo solicitado ni lo ofrecido.
- **Pedidos por proveedor, sin envío ni impuestos de compra.** Se agrupan las líneas por proveedor. Los `extraCharges` de cada oferta se guardan aparte del subtotal y se cuentan una vez por oferta/pedido. No se inventan impuestos de compra ni se agrega costo de envío.
- **Históricos conservados.** Reabrir no borra pedidos: los pedidos vigentes pasan a `superseded` y se conservan. Cerrar de nuevo genera pedidos nuevos. El historial del borrador conserva creación, selecciones, confirmaciones, cierre y reapertura.
- **Consistencia con transacciones.** El alta de ofertas, el guardado del borrador, el cierre y la reapertura se serializan con escrituras condicionales sobre `QuoteRequest` dentro de transacciones de MongoDB.

## 2. Modelo de datos

`Quote.items[].discount` (opcional):

```json
{
  "lotQuantity": 5,
  "normalPrice": 100,
  "promotionalPrice": 80,
  "maxRepetitions": 2
}
```

- Los precios son **unitarios**; cada `lotQuantity` unidades se cobran a `promotionalPrice`.
- La promoción se aplica como máximo `maxRepetitions` veces. Las unidades restantes se cobran a `normalPrice`.
- `maxRepetitions` es un entero mayor o igual a 1.
- Sin `discount`, el costo unitario se usa como precio normal.
- `unitCost` debe coincidir con `discount.normalPrice` cuando se usa el endpoint nuevo (si se omite `unitCost`, se toma `normalPrice`).

`PurchaseDraft`:

- `requestId` único, `status: "draft" | "closed"`.
- `selections`: producto, oferta, proveedor, cantidad, `unitCost` normal, `unitPrice` efectivo, subtotal, snapshot del lote aplicado y fecha de captura.
- `notifications`: avisos de precios con `id`, `kind` (`same-supplier`/`other-supplier`), `createdAt` (fecha real de carga de la oferta nueva), `acknowledgedAt`, `resolvedAt` y `resolution` (`selection-updated`, `informational` o `stale`).
- `history`: `draft-created`, `selection-updated`, `price-confirmed`, `orders-prepared`, `closed`, `reopened`.

`PurchaseOrder`:

- `requestId`, `draftId`, `supplierId`, `status: "prepared" | "superseded"`.
- `items` con cantidades, precios, subtotal y snapshot del lote.
- `charges`: cargos adicionales por oferta, separados.
- `subtotal`, `extraCharges`, `total`.
- No tiene campos de envío ni de impuestos de compra.

## 3. Cálculo por lotes

Ejemplo de la oferta A: lote de 5, precio normal 100, promocional 80, máximo 2 repeticiones.

| Cantidad | Lotes aplicados | Unidades promocionales | Unidades normales | Subtotal |
| --- | --- | --- | --- | --- |
| 4 | 0 | 0 | 4 | 400 |
| 12 | 2 | 10 | 2 | 10×80 + 2×100 = 1000 |
| 30 | 2 (límite) | 10 | 20 | 10×80 + 20×100 = 2800 |

El precio unitario efectivo se redondea a 4 decimales para mostrarse; el subtotal y los totales se redondean a centavos. La función pura está en `src/lotPricing.ts` y su prueba unitaria en `tests/lotPricing.test.ts`.

El precio de venta sugerido (`suggestedPrice`) sigue calculándose con el costo normal (`unitCost`), como en el contrato anterior. El descuento por lote se guarda aparte y no se mezcla con impuestos de venta ni de compra. `GET /api/products/:id/quote-history` conserva `unitCost`, `discount` y `suggestedPrice` de cada cotización.

## 4. Endpoints nuevos

Todos cuelgan de `/api/quote-requests/:id`.

| Método | Ruta | Función |
| --- | --- | --- |
| `POST` | `/offers` | Registra una oferta parcial; admite `discount` por lote. |
| `GET` | `/offers?productId=&quantity=` | Lista ofertas por producto, precio efectivo para una cantidad y precios recientes. |
| `PUT` | `/draft` | Reemplaza la selección manual completa. No cierra. |
| `GET` | `/draft` | Vista del borrador, pedidos agrupados, precios recientes y bloqueos. |
| `POST` | `/draft/confirm` | Confirma todas las notificaciones o solo `notificationIds`; actualiza la selección solo si la oferta nueva es del mismo proveedor/producto. |
| `POST` | `/draft/close` | Cierre explícito; crea pedidos por proveedor. |
| `POST` | `/draft/reopen` | Reapertura con historial; marca pedidos vigentes como `superseded`. |
| `GET` | `/orders` | Pedidos preparados y reemplazados (histórico). |

### Oferta nueva

`POST /api/quote-requests/:id/offers`

```json
{
  "supplierId": "<proveedor>",
  "items": [
    {
      "productId": "<producto>",
      "quantity": 12,
      "discount": {
        "lotQuantity": 5,
        "normalPrice": 100,
        "promotionalPrice": 80,
        "maxRepetitions": 2
      }
    }
  ],
  "extraCharges": 10,
  "deliveryDays": 1,
  "paymentTerms": "Contado",
  "sourceChannel": "correo"
}
```

La oferta puede incluir un subconjunto de los productos solicitados y cantidades menores o iguales a las solicitadas. Se crea una `Quote` normal, por lo que el historial y las consultas anteriores siguen funcionando.

### Guardar la selección

`PUT /api/quote-requests/:id/draft`

```json
{
  "selections": [
    { "productId": "<producto A>", "quoteId": "<oferta A>", "quantity": 7 },
    { "productId": "<producto A>", "quoteId": "<oferta B>", "quantity": 5 },
    { "productId": "<producto B>", "quoteId": "<oferta C>", "quantity": 3 },
    { "productId": "<producto B>", "quoteId": "<oferta D>", "quantity": 2 }
  ]
}
```

Reglas:

- Se permite más de una línea para el mismo producto si cambia la oferta.
- No se puede repetir el par producto+oferta.
- La cantidad de una línea no puede exceder lo ofrecido por esa oferta.
- La suma por producto no puede exceder la cantidad solicitada.
- Para cerrar **no** hace falta cubrir todas las partidas ni la cantidad total: se compra solo lo seleccionado. Basta con que exista al menos una selección.
- Reemplazar la selección conserva las notificaciones ya confirmadas y las pendientes de las líneas que no cambiaron. Una línea reemplazada conserva su notificación anterior como `stale` (con `acknowledgedAt`/`resolvedAt`), de modo que ya no bloquea el cierre pero queda auditable; confirmarla de forma dirigida responde 409.

La respuesta de `GET /draft` y `PUT /draft` incluye:

```json
{
  "request": { "id": "...", "title": "...", "status": "open", "items": [] },
  "draft": { "status": "draft", "selections": [], "pendingNotifications": [], "history": [] },
  "groupedOrders": [
    { "supplier": { "id": "...", "name": "..." }, "lines": [], "charges": [], "subtotal": 660, "extraCharges": 15, "total": 675 }
  ],
  "allocations": [],
  "partial": false,
  "warnings": [],
  "recentPrices": [],
  "pendingNotifications": [],
  "canClose": true,
  "blockingReasons": []
}
```

`groupedOrders` es una vista previa. Los pedidos solo se persisten en `draft/close`.

Cada elemento de `allocations` conserva `requestedQuantity`, `selectedQuantity`, `remaining`, `complete`, `partial` y `exceeded`. `partial` (nivel superior) indica que la compra cubre solo una parte de lo solicitado; `warnings` explica las partidas o cantidades que no se comprarán. `blockingReasons` ya no incluye faltantes: solo bloquea una selección vacía, un exceso, precios pendientes o estados cerrados.

## 5. Cierre y reapertura

`POST /draft/close` no recibe partidas: usa la selección ya preparada. El cierre admite **compra parcial**: genera un pedido por proveedor solo con las líneas y cantidades seleccionadas, sin exigir que se cubran todas las partidas ni la cantidad total. Los productos no seleccionados no generan pedido y la solicitud conserva sus partidas y cotizaciones originales. Devuelve `request.status: "closed"`, `draft.status: "closed"`, `closed: true` y `orders` persistidos. Cada pedido incluye `status: "prepared"`. El evento `closed` del historial deja un resumen `seleccionado/solicitado` por producto.

Se rechaza con 409 si:

- la solicitud o el borrador ya están cerrados;
- no hay ninguna partida seleccionada (no se crean pedidos);
- la selección excede la cantidad solicitada de un producto o la cantidad ofrecida por una cotización;
- hay precios recientes sin confirmar;
- una cotización dejó de corresponder a la selección;
- otra operación cerró/cambió la solicitud durante el cierre.

`POST /draft/reopen`:

- exige solicitud y borrador cerrados;
- vuelve ambos a abierto;
- conserva selecciones, notificaciones confirmadas e historial;
- marca los pedidos vigentes como `superseded` con `supersededAt`; no los borra.

`GET /orders` devuelve todos los pedidos, vigentes e históricos. Cerrar de nuevo crea otro juego de pedidos `prepared`; los anteriores siguen visibles como `superseded`.

## 6. Precios vigentes, históricos y confirmación efectiva

- **Vigencia por fecha real de carga.** La oferta vigente de cada proveedor y producto es la de mayor `priceLoadDate`, calculado como `priceUploadedAt` (fecha que suministra el servidor de importación) y, si no existe, `createdAt` (oferta manual). El momento de confirmación del usuario nunca decide la vigencia.
- `GET /offers` devuelve `offers`/`currentOffers` solo con la oferta vigente por proveedor y producto, y `historicalOffers` con las anteriores, cada histórica identificada por `supersededByQuoteId`. `GET /draft` devuelve `prices`/`currentPrices` y `historicalPrices` por producto; `recentPrices` se conserva como alias de las vigentes.
- Cada oferta incluye `priceLoadDate`, `priceSource` (`manual`/`import`), `isCurrent`, `supersededByQuoteId` y `coversQuantity`. La comparación (`GET /comparison`) conserva todas las cotizaciones en `quotes`, pero añade `isCurrent`, `currentProducts`, `supersededProducts`, `supersededBy` y `priceLoadDate`; `currentQuotes`/`historicalQuotes` separan ambas vistas. `lowestPriceQuoteIds` **solo** considera ofertas vigentes.
- Al registrar una oferta nueva se compara, por cada línea del borrador, si puede cubrir la cantidad elegida y si su precio unitario efectivo cambió (diferencia de al menos 0.0001). Solo entonces se agrega un aviso a `pendingNotifications` con `kind`: `same-supplier` si es del proveedor ya elegido, `other-supplier` en caso contrario.
- Con avisos pendientes, `draft/close` responde 409. `POST /draft/confirm` sin cuerpo confirma todas; con `{ "notificationIds": ["..."] }` confirma solo esas. `notificationId` singular también se acepta.
- **Mismo proveedor y producto:** la confirmación mueve la línea a la oferta nueva vigente, recalcula `unitCost`, `unitPrice`, `subtotal`, descuento por lotes y `priceCapturedAt` (fecha de carga) dentro de la misma transacción. Agrega `selection-updated` con `previousQuoteId`, `quoteId`, precios y `priceLoadDate`, más un resumen `price-confirmed`.
- **Otro proveedor:** solo se marca `informational` y se habilita el cierre; **nunca** se cambia de proveedor por confirmar un aviso. Para cambiar de proveedor hay que guardar otra selección.
- **Aviso obsoleto:** si ya existe una oferta más reciente, la oferta desapareció, cambió de proveedor o ya no cubre la cantidad, una confirmación dirigida responde 409 sin cambios. Al confirmar todas, el aviso se marca `stale`, se informa en `conflicts` y se conserva la selección anterior. Los avisos reemplazados también se conservan como `stale`.
- Si el precio nuevo es igual al ya elegido, no se notifica. Si la nueva oferta no cubre la cantidad de la línea, tampoco se notifica; sigue visible como oferta vigente con `coversQuantity: false`.

## 7. Consistencia y concurrencia

- `POST /offers`, `PUT /draft` y `POST /draft/confirm` ejecutan una transacción con `readConcern: snapshot` y `writeConcern: majority`.
- Todos escriben primero `QuoteRequest` de forma condicional (`{status: "open"}` + incremento de `offersRevision`). El cierre y la reapertura escriben el mismo documento. Así una confirmación concurrente con una oferta nueva o con el cierre se serializa: si la oferta gana, la confirmación reintenta y solo aplica la oferta que siga vigente; si el cierre gana, la confirmación responde 409.
- `draft/close` y `draft/reopen` actualizan la solicitud y el borrador de forma condicional dentro de la misma transacción, y crean/marcan pedidos en esa transacción.
- Si dos cierres compiten, solo uno confirma; el otro reintenta y responde 409. Si un alta de oferta compite con el cierre, gana la operación que escribe primero la solicitud:
  - si gana el alta, la oferta queda confirmada y el cierre la conserva;
  - si gana el cierre, el alta no encuentra `{status: "open"}` y responde 409 sin insertar la oferta.
- `offersRevision` es interno (`select: false`), no aparece en la API; se reutiliza como revisión de serialización y no altera `updatedAt` en las escrituras que lo incrementan.
- `PurchaseOrder.create` usa `ordered: true` dentro de la transacción para poder insertar varios pedidos con la misma sesión.
- Si falla cualquier paso del cierre, la transacción revierte solicitud, borrador y pedidos: no queda un estado parcial.

Requisito: MongoDB debe ser replica set o mongos. Un `mongod` standalone no soporta estas transacciones; `src/server.ts` detecta el caso al arrancar y no inicia la API. Para una réplica aislada publicada en otro puerto, la URI de conexión debe incluir `directConnection=true`.

## 8. Validaciones

Precedencia del flujo nuevo:

- **400**: IDs con formato inválido, cantidades no numéricas o ≤ 0, descuento con forma inválida, `promotionalPrice > normalPrice`, `maxRepetitions` no entero, `unitCost` distinto de `normalPrice`, campos de oferta ausentes.
- **404**: solicitud, borrador, cotización o proveedor con ID válido pero inexistente; producto consultado que no pertenece a la solicitud.
- **409**: solicitud/borrador cerrados, cotización de otra solicitud, producto no incluido en la oferta, cantidad que excede lo ofrecido o lo solicitado, falta de cualquier selección al cerrar, precios pendientes de confirmar, conflicto de concurrencia. La compra parcial (menos partidas o menos unidades) no es un error.

Ejemplos verificados:

- `PUT /draft` con `productId` inválido → 400 `ID de producto inválido`.
- `PUT /draft` con cotización inexistente → 404 `Cotización no encontrada`.
- `PUT /draft` con cotización de otra solicitud → 409 `La cotización pertenece a otra solicitud`.
- `POST /draft/close` sin ninguna selección → 409 `No hay partidas seleccionadas; selecciona al menos una oferta y cantidad para cerrar`.
- `POST /draft/close` con exceso de lo solicitado → 409 `La selección de <producto> excede la cantidad solicitada`.
- `POST /draft/close` con exceso de lo ofrecido → 409 `La cantidad seleccionada excede la cantidad ofrecida`.
- `POST /draft/close` con precios pendientes → 409 `Hay N precio(s) reciente(s) pendientes de confirmar`.
- `POST /offers` con cantidad mayor a la solicitada → 409 `La cantidad ofrecida excede la cantidad solicitada`.

## 9. Compatibilidad con los endpoints anteriores

Se conservan sin cambios de contrato:

- `POST /api/quote-requests/:id/quotes` (oferta exacta de todas las partidas).
- `POST /api/quote-requests/:id/selection` (selección única y cierre).
- `POST /api/quote-requests/:id/reopen`.
- `GET /api/quote-requests/:id/comparison`.
- `GET /api/products/:id/quote-history`.
- Adjuntos en `/api/quotes/:id/attachment`.

Reglas de convivencia:

- Mientras existe un borrador en estado `draft`, `selection` responde 409 y remite al cierre de pedidos. Así no se cierra por una vía que ignore los pedidos agrupados.
- Después de un cierre nuevo, la solicitud queda cerrada y los endpoints anteriores rechazan altas/selecciones con 409.
- `reopen` anterior rechaza con 409 si existe un borrador; la reapertura del flujo nuevo es la que conserva el historial y los pedidos.
- Si no se ha creado ningún borrador, el flujo anterior funciona igual que antes (probado con alta exacta, selección y reapertura).

## 10. Pruebas ejecutadas y evidencia

Entorno: Windows, Node.js 20.20.0, MongoDB 7 (7.0.45) en réplica aislada `127.0.0.1:27018` (conexión con `directConnection=true`). La suite final y la evidencia HTTP no usaron la base principal de `27017`; la ejecución inicial heredada, antes de configurar la URI de pruebas, creó dos bases de prueba vacías en `27017` que se eliminaron después (ver `CORRECCIONES_BACKEND_OFERTAS.md`).

TypeScript:

```powershell
node node_modules/typescript/bin/tsc --noEmit
node node_modules/typescript/bin/tsc
```

Ambos terminaron sin errores. `dist/` se generó y se usó para la prueba HTTP real.

Suite completa:

```powershell
$env:PROVER_TEST_MONGODB_URI='mongodb://127.0.0.1:27018/?directConnection=true'
node tests/run-tests.cjs
```

Resultado real: **61 tests, 61 pass, 0 fail, 0 skipped**. Incluye:

- `tests/lotPricing.test.ts`: lotes, resto a precio normal, límite de repeticiones, validaciones.
- `tests/purchaseFlow.test.ts`: ofertas parciales, selección manual sin cierre, agrupación por proveedor, cargos separados, cierre explícito, cierre con compra parcial por producto y por cantidad, selección vacía sin pedidos, rechazo de excesos solicitados u ofrecidos, reapertura con pedidos históricos, precios recientes, notificación/confirmación, validaciones 400/404/409, compatibilidad anterior y concurrencia cierre-oferta / dos cierres.
- `tests/confirmationAndFreshness.test.ts`: confirmación real del mismo proveedor con recálculo e historial; confirmación de otro proveedor que no cambia la selección; aviso reemplazado (409) y cantidad ya no disponible; dos proveedores y versiones históricas; recargas fuera de orden por `priceUploadedAt`; comparación e historial que excluyen la oferta histórica más barata; alta manual que no acepta fecha del cliente; confirmación concurrente con oferta nueva.
- `tests/config.test.ts`: escucha loopback por defecto y host explícito.
- `tests/quoteConcurrency.test.ts`: competencia entre alta de oferta y cierre del contrato anterior.
- Las pruebas heredadas de historial, comparación, precios y ciclo anterior.

El helper `tests/testMongo.ts` acepta `PROVER_TEST_MONGODB_URI` con una URI completa (autenticación, `directConnection`, etc.) y siempre reemplaza la base por un nombre único de prueba. Conserva `PROVER_TEST_MONGODB` como alternativa de base sin nombre.

Evidencia HTTP real (servidor compilado, no solo supertest):

```powershell
$env:MONGODB_URI='mongodb://127.0.0.1:27018/prover_evidence_deepseek1?directConnection=true'
$env:PORT='3100'
node dist/server.js
# en otra terminal:
$env:PROVER_BASE_URL='http://127.0.0.1:3100'
node examples/verify-purchase-flow.cjs
```

Resultado real (resumen; el script vuelve a comprobar cada aserción y termina con código 0):

- `GET /api/health`: `{"status":"ok"}`.
- Solicitud de evidencia: `6b05105e584eda04a38ccbf1`.
- Cuatro ofertas con lotes y precios recientes; la mejor para 7 unidades fue la oferta de 84.2857.
- Borrador manual guardado con `request.status: "open"`; no se cerró automáticamente.
- Pedidos agrupados: Proveedor Uno 675, Proveedor Dos 407, Proveedor Tres 30; sin `shipping` ni `taxes`.
- Oferta más barata posterior: avisos `85.7143 → 82` (otro proveedor) y `80 → 82` (mismo proveedor); el cierre respondió 409 hasta confirmar.
- `POST /draft/confirm` actualizó la línea del mismo proveedor a 82 (subtotal 410, sin cargos adicionales en la oferta nueva) y dejó intacta la del otro proveedor; `POST /draft/close` respondió 200 y persistió 3 pedidos `prepared` con totales 675, 410 y 30.
- `POST /draft/reopen` devolvió la solicitud a `open` y los 3 pedidos quedaron `superseded`.
- Historial: `draft-created`, `selection-updated` (guardado), `selection-updated` (confirmación real), `price-confirmed`, `orders-prepared`, `closed`, `reopened`.

La base de evidencia `prover_evidence_deepseek1` queda en la réplica aislada `27018`. No se tocó la base principal de `27017`; las bases de prueba temporales con nombre único se eliminan al terminar.

Notas de ejecución: la primera corrida del script de evidencia falló por una expectativa errónea del propio script (el borrador tenía dos líneas del mismo producto y por tanto dos notificaciones, no una); se corrigió el script y se repitió con código 0. La suite nueva también detectó que `PurchaseOrder.create` con una sesión y varios documentos requiere `ordered: true`; se corrigió en el servicio antes de la corrida final.

## 11. Limitaciones y decisiones pendientes

- **Sin autenticación ni aislamiento entre empresas.** Sigue siendo una demostración local de una sola empresa; no debe exponerse públicamente. `src/server.ts` escucha en `127.0.0.1` por defecto; `HOST` puede sobrescribirlo, pero un valor no loopback genera una advertencia y no sustituye la falta de identidad/TLS.
- **Compra parcial explícita.** Se puede cerrar con menos partidas o menos unidades de las solicitadas. Los pedidos contienen solo lo seleccionado; lo cotizado permanece en la solicitud, las cotizaciones y el historial. No se permite una selección vacía ni exceder las cantidades solicitadas u ofrecidas.
- **Precios por unidad.** Se interpreta que `normalPrice` y `promotionalPrice` son unitarios. Si el negocio define el precio del lote completo, habría que cambiar la fórmula y documentarlo.
- **Sin envío ni impuestos de compra.** `deliveryDays` es una condición de la oferta, no un costo. `extraCharges` es un cargo de la oferta y se guarda separado; no se añaden impuestos inventados. `suggestedPrice` sigue siendo el precio de venta sugerido configurado por el usuario, no un impuesto de compra.
- **Notificaciones acotadas y confirmación explícita.** Solo se notifica cuando la oferta nueva cubre la cantidad de la línea y cambia el precio unitario efectivo. Confirmar actualiza la selección únicamente si la oferta es del mismo proveedor y producto; una oferta de otro proveedor solo se informa. Para cambiar de proveedor hay que volver a guardar el borrador. Los avisos obsoletos no se aplican y quedan auditables como `stale`.
- **Histórico de pedidos, no edición.** Reabrir no edita los pedidos anteriores: los marca `superseded`. No hay endpoint para borrar pedidos históricos.
- **Sin interfaz de usuario.** Todo el flujo es API JSON; no se implementó pantalla, importación de archivos ni cambios en adjuntos.
- **Requiere réplica.** Las transacciones exigen replica set/mongos; un standalone no permite el flujo. El servidor falla al arrancar si detecta standalone.
- **Dependencia compartida del entorno.** `node_modules` de este worktree es un junction al `node_modules` del worktree `.prover_correcciones_deepseek2`; no se modificó. Los tipos instalados de Node no incluyen `stream.d.ts`, por lo que dos respuestas 204 usan `.send()` en lugar de `.end()`; el comportamiento HTTP es equivalente (204 sin cuerpo).

## 12. Archivos principales del cambio

- `src/lotPricing.ts`: cálculo puro de lotes.
- `src/purchaseFlowService.ts`: borrador, pedidos, notificaciones, cierre y reapertura.
- `src/purchaseFlowController.ts`: validación HTTP y controladores.
- `src/purchaseFlowRoutes.ts`: rutas nuevas.
- `src/models.ts`: descuento en `Quote`, `PurchaseDraft`, `PurchaseOrder`.
- `src/quoteRequestService.ts`: oferta parcial, notificaciones, fecha real de carga y compatibilidad con selección/reapertura anteriores.
- `src/offerFreshness.ts`: comparación de ofertas por fecha real de carga e identificación de vigentes/históricas.
- `src/supplierRoutes.ts`, `src/supplierController.ts`, `src/supplierService.ts`, `src/departmentRoutes.ts`, `src/departmentController.ts`, `src/departmentService.ts`, `src/productRoutes.ts`, `src/productController.ts`, `src/productService.ts`: separación de proveedores, departamentos y productos.
- `src/config.ts`: host de escucha loopback por defecto.
- `src/app.ts`: montaje de routers; conserva sin cambios la implementación de adjuntos de otro modelo.
- `tests/testMongo.ts`, `tests/lotPricing.test.ts`, `tests/purchaseFlow.test.ts`, `tests/confirmationAndFreshness.test.ts`, `tests/config.test.ts` y ajustes a las pruebas heredadas.
- `examples/verify-purchase-flow.cjs`: evidencia HTTP real.
- `README.md`, `.env.example`, `docs/CORRECCIONES_BACKEND_OFERTAS.md` y este documento.



