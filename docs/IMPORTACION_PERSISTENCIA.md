# Importación funcional: revisión, fecha real y ofertas atómicas

Este documento describe la integración de la importación asistida en la rama `correcciones-e2-deepseek2`. Complementa `docs/correcciones/INFORME_ADJUNTOS_IMPORTACION.md`, que conserva el detalle de parsers, adjuntos y OCR.

## 1. Contrato

### `POST /api/imports/inspect`

Recibe `multipart/form-data` con `file` (CSV, XLSX, PDF, JPG o PNG; 5 MB).

1. Express recibe el archivo y, **antes de procesarlo**, el servidor captura `uploadedAt = new Date()` con su propio reloj.
2. Genera un token aleatorio de 32 bytes (`crypto.randomBytes(32).toString('base64url')`). En MongoDB solo se guarda `sha256(token)`; el token se devuelve una vez como `revisionId`.
3. Crea `ImportRevision` con estado `processing` y la fecha capturada.
4. Extrae el contenido localmente (CSV/XLSX/PDF/OCR real) y guarda `extraction` y `draft` en la misma revisión.
5. Responde con `revisionId`, `uploadedAt`, `extraction`, `draft`, `persisted: false`, `offersPersisted: false`, `revisionStored: true`.

La inspección no crea ofertas, productos ni modifica la solicitud. Solo persiste metadatos de la revisión para que la confirmación recupere la fecha aunque el proceso se reinicie.

### `POST /api/imports/confirm`

Cuerpo:

```json
{
  "revisionId": "<token>",
  "requestId": "<ObjectId>",
  "confirmedByHuman": true,
  "rows": [
    {
      "rowNumber": 1,
      "include": true,
      "supplierId": "<ObjectId>",
      "product": { "kind": "existing", "productId": "<ObjectId>" },
      "quantity": 8,
      "unitCost": 12.5,
      "deliveryDays": 2,
      "paymentTerms": "Contado",
      "sourceChannel": "correo",
      "extraCharges": 5,
      "note": ""
    }
  ]
}
```

- `confirmedUploadedAt` y `uploadedAt` se **rechazan con 400**. La fecha sale de la revisión almacenada.
- `revisionId` se busca por hash. Token inválido: 400; inexistente: 404; confirmado, en proceso, fallido o expirado: 409.
- La confirmación ocurre una sola vez por revisión mediante compare-and-set (`pending → confirming → confirmed`).

## 2. Revisión editable (JSON, solo backend)

`POST /api/imports/inspect` devuelve `draft.rows` como JSON. Cada fila parte con `include: false`, `product: null`, `supplierId: ''` y `quantity/unitCost/deliveryDays: null`. El consumidor edita esas filas y las envía a `POST /api/imports/confirm`; esta rama no sirve HTML/CSS/JS ni enlaces de navegación. La revisión y edición de datos se hará en un frontend posterior que use este contrato.

Los campos aceptados por fila son:

- proveedor existente (`supplierId`);
- producto existente (`product: { kind: "existing", productId }`);
- producto nuevo (`product: { kind: "new", name, unit, departmentId, create }`) con departamento existente;
- `create: true` explícito para autorizar la creación del producto nuevo;
- cantidad, costo unitario, días de entrega, pago, canal, cargos y nota.

No se infiere el significado de las columnas ni se copian precios del archivo a la oferta. Si una fila está incluida y le faltan datos, responde 400 (no se omite en silencio). Se omiten explícitamente las filas con `include: false` y los productos nuevos con `create: false`, y se devuelven en `omitted`.

## 3. Persistencia y atomicidad

La confirmación usa una sola transacción de MongoDB (`readConcern: snapshot`, `writeConcern: majority`, reintentos ante conflictos transitorios):

1. Compare-and-set de la revisión `pending → confirming`.
2. Validación de la solicitud abierta y de las referencias.
3. Creación de productos nuevos solo con `create: true`, verificando que el departamento exista y que no haya un producto idéntico ya registrado.
4. Inserción de una oferta por proveedor, reutilizando `createOfferInTransaction` del servicio de ofertas de A. Esto conserva la validación de cantidades, el cálculo de precios sugeridos, las notificaciones al borrador y la serialización con el cierre mediante `offersRevision`.
5. Registro de la oferta y de los productos creados en la revisión; estado `confirmed`.
6. Si algo falla, la transacción se aborta: no queda oferta, producto ni revisión marcada.

Los productos nuevos se agregan a `QuoteRequest.items` dentro de la misma transacción, con la cantidad confirmada, para que el servicio de ofertas los acepte sin inventar cantidades.

La importación **no cierra** la solicitud ni modifica una orden en borrador. Si una oferta importada cambia un precio de una selección existente, el flujo de A deja una notificación pendiente y el usuario decide confirmarla. El cierre concurrente se resuelve porque ambos escriben el mismo `QuoteRequest`: si el cierre gana, la transacción de importación aborta con 409 y no inserta nada.

## 4. Fecha real y cargas fuera de orden

Cada revisión guarda la fecha del servidor al recibir el archivo. La oferta se crea con `priceUploadedAt` y `priceSource: "import"`. La comparación (`GET /api/quote-requests/:id/offers`, `/comparison`) y el historial (`GET /api/products/:id/quote-history`) usan `priceUploadedAt` antes que `createdAt`.

Por eso, si se carga A (10:00), luego B (10:05), y se confirman B y después A, la oferta vigente sigue siendo B. A queda en `historicalOffers`, con `supersededByQuoteId`. No se borra ningún precio anterior.

## 5. Reglas de validación

- 400: cuerpo inválido, JSON inválido, token mal formado, fecha del navegador, IDs con formato inválido, filas incompletas, producto nuevo incompleto, condiciones distintas para el mismo proveedor, proveedor/producto repetidos en la revisión, `requestId` inválido.
- 404: revisión inexistente, solicitud inexistente, proveedor inexistente, producto inexistente, departamento inexistente.
- 409: revisión ya usada/en proceso/expirada, solicitud cerrada, producto de otra solicitud, cantidad que excede la solicitada, producto sin regla de precios, producto duplicado en catálogo, oferta duplicada por proveedor y fecha, conflicto transaccional.

## 6. Límites conocidos

- No hay autenticación ni aislamiento multiempresa. El servidor escucha en `127.0.0.1` por defecto y no debe exponerse abierto.
- Las revisiones pendientes expiran por TTL en 24 h; las confirmadas se conservan 30 días para auditoría. El TTL lo aplica MongoDB en segundo plano, no es una garantía exacta al milisegundo.
- No se sirve interfaz web: esta entrega es solo de backend. El borrador editable se entrega como JSON y un frontend posterior hará la captura y edición. La compra parcial, la última oferta vigente por proveedor/producto, la confirmación del cambio de precio y el cierre/reapertura por borrador viven en el flujo de pedidos (`src/purchaseFlowService.ts`); la importación solo registra ofertas y no cierra ni reabre solicitudes.
- La creación de productos no asigna una regla de precios propia: usa la del departamento elegido. Si el producto ya existe con el mismo nombre, unidad y departamento, responde 409 para evitar duplicados.
- El OCR sigue siendo local y real. No se simula reconocimiento.
- No se probó con archivos de producción ni datos reales.

## 7. Pruebas

Ver `tests/importsFlow.test.ts`. Cubre, contra MongoDB réplica aislado:

1. CSV real: fecha del servidor, rechazo de fecha del navegador, oferta real, confirmación repetida 409, solicitud inexistente 404.
2. XLSX real: edición humana y confirmación con los valores corregidos.
3. PDF de texto real: oferta vinculada a solicitud y proveedor, condiciones conservadas.
4. OCR real sobre PNG: extracción y confirmación de la fila editada.
5. Revisión editable: omisión de filas/productos no deseados y creación explícita.
6. Cargas fuera de orden: vigencia por `priceUploadedAt` e historial.
7. Duplicados por proveedor/producto.
8. Atomicidad: la segunda oferta falla y no queda ninguna escritura.
9. Carrera con el cierre: una importación pausada no se guarda después del cierre.
10. Referencias válidas inexistentes: 404 sin escrituras y revisión reutilizable.

`tests/backendE2E.test.ts` recorre además la integración completa por HTTP: CSV/XLSX/PDF/OCR inspeccionados y confirmados, edición JSON, precios vigentes, selección parcial entre proveedores, avisos que sobreviven al cambio de cantidad, confirmación del precio sin cambiar de proveedor, cierre con cargos separados, pedidos, reapertura, errores 400/404/409, omisiones, empate y reemplazos simultáneos de adjuntos con compare-and-set. Los hashes de los commits, el total de pruebas y el resultado exacto se registran en el mensaje final de la tarea.
