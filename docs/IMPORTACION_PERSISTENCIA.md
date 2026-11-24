# Importación funcional: revisión, fecha real y ofertas atómicas

Este documento describe la integración de la importación asistida en la API de esta rama de integración. Complementa `docs/correcciones/INFORME_ADJUNTOS_IMPORTACION.md`, que conserva el detalle de parsers, adjuntos y OCR.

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
      "quantity": 5,
      "requestedQuantity": 8,
      "unitCost": 12.5,
      "deliveryDays": 2,
      "paymentTerms": "Contado",
      "sourceChannel": "correo",
      "extraCharges": 5,
      "note": "Revisar empaque contra factura"
    }
  ]
}
```

- `quantity` es la cantidad **ofrecida por ese proveedor**. Es independiente por proveedor.
- `requestedQuantity` es la cantidad que el comprador necesita del producto. Es obligatoria, positiva y **una sola por producto**. No se calcula sumando ofertas. Si dos filas del mismo producto envían cantidades distintas, se rechaza la revisión completa con 400 antes de escribir.
- Para un producto nuevo, `product.create` debe ser exactamente `true`. Sin esa decisión la fila se omite y no se crea ni se agrega a la solicitud.
- Para asociar un producto que ya existe en catálogo pero no está en la solicitud, `product` debe incluir `associateToRequest: true` y la fila debe traer `requestedQuantity`. Sin esa decisión explícita se responde 400 y no se modifica la solicitud.
- `note` es opcional (máximo 500 caracteres). Se guarda con la partida de la oferta y se expone en el historial de precios. Una nota con tipo inválido o demasiado larga se rechaza con 400 en lugar de descartarse.
- `confirmedUploadedAt` y `uploadedAt` se **rechazan con 400**. La fecha sale de la revisión almacenada.
- `revisionId` se busca por hash. Token inválido: 400; inexistente: 404; confirmado, en proceso, fallido o expirado: 409.
- La confirmación ocurre una sola vez por revisión mediante compare-and-set (`pending → confirming → confirmed`).

## 2. Revisión editable (JSON, solo backend)

`POST /api/imports/inspect` devuelve `draft.rows` como JSON. Cada fila parte con `include: false`, `product: null`, `supplierId: ''` y `quantity/requestedQuantity/unitCost/deliveryDays: null`. El consumidor edita esas filas y las envía a `POST /api/imports/confirm`; esta rama no sirve HTML/CSS/JS ni enlaces de navegación. La revisión y edición de datos se hará en un frontend posterior que use este contrato.

Los campos aceptados por fila son:

- proveedor existente (`supplierId`);
- producto existente (`product: { kind: "existing", productId }`), con `associateToRequest: true` cuando el producto ya existe en catálogo pero todavía no figura en la solicitud;
- producto nuevo (`product: { kind: "new", name, unit, departmentId, create }`) con departamento existente;
- `create: true` explícito para autorizar la creación del producto nuevo;
- `quantity` ofrecida por ese proveedor;
- `requestedQuantity` solicitada por el comprador, obligatoria y única por producto;
- costo unitario, días de entrega, pago, canal, cargos y nota opcional.

No se infiere el significado de las columnas. Si una fila incluida está incompleta, responde 400 (no se omite en silencio). Se omiten explícitamente las filas con `include: false` y los productos nuevos con `create: false`; se devuelven en `omitted`, conservando su nota si la había.

**Alcance E2:** esta entrega es solo backend. El contrato HTTP de `/api/imports/inspect` y `/api/imports/confirm` es la fuente de verdad para el cliente: no hay página de revisión ni enlaces de navegación, y el frontend posterior debe implementar `requestedQuantity` y `associateToRequest` tal como se documentan aquí.

## 3. Persistencia y atomicidad

La confirmación usa una sola transacción de MongoDB (`readConcern: snapshot`, `writeConcern: majority`, reintentos ante conflictos transitorios):

1. Compare-and-set de la revisión `pending → confirming`.
2. Validación de proveedores y de productos existentes referenciados.
3. Bloqueo condicional de la solicitud abierta (`{ status: "open" }` + `$inc` de `offersRevision`). Esta escritura serializa la importación con el cierre y la reapertura.
4. Validación de `requestedQuantity` contra las partidas actuales:
   - producto ya presente: debe coincidir exactamente; si no coincide, 409 y **no se modifica** la cantidad existente;
   - producto existente fuera de la solicitud: exige `associateToRequest: true`; sin ello, 400;
   - producto nuevo: se crea solo con `create: true` y se agrega con la `requestedQuantity` explícita.
5. Creación de productos nuevos, verificando departamento y ausencia de un producto idéntico, y coordinando altas concurrentes con el candado aditivo descrito en la sección 8.
6. Inserción de una oferta por proveedor, reutilizando `createOfferInTransaction`. Las cantidades ofrecidas se validan contra la solicitud, pero **nunca se suman** para obtener `requestedQuantity`.
7. Registro de la oferta, los productos creados y las decisiones solicitadas en la revisión; estado `confirmed`.
8. Si algo falla, la transacción se aborta: no queda oferta, producto, partida agregada ni revisión marcada.

La importación **no cierra** la solicitud ni modifica una orden en borrador. Si una oferta importada cambia un precio de una selección existente, el flujo de pedidos deja una notificación pendiente y el usuario decide confirmarla. El cierre concurrente se resuelve porque ambos escriben el mismo `QuoteRequest`: si el cierre gana, la transacción de importación aborta con 409 y no inserta nada.

## 4. Fecha real y cargas fuera de orden

Cada revisión guarda la fecha del servidor al recibir el archivo. La oferta se crea con `priceUploadedAt` y `priceSource: "import"`. La comparación (`GET /api/quote-requests/:id/offers`, `/comparison`) y el historial (`GET /api/products/:id/quote-history`) usan `priceUploadedAt` antes que `createdAt`.

Por eso, si se carga A (10:00), luego B (10:05), y se confirman B y después A, la oferta vigente sigue siendo B. A queda en `historicalOffers`, con `supersededByQuoteId`. No se borra ningún precio anterior.

## 5. Reglas de validación

- 400: cuerpo inválido, JSON inválido, token mal formado, fecha del navegador, IDs con formato inválido, filas incompletas, `requestedQuantity` faltante o no positiva, cantidades solicitadas distintas para el mismo producto, producto nuevo incompleto, producto existente fuera de la solicitud sin `associateToRequest: true`, nota no textual o mayor a 500 caracteres, condiciones distintas para el mismo proveedor, proveedor/producto repetidos en la revisión, `requestId` inválido.
- 404: revisión inexistente, solicitud inexistente, proveedor inexistente, producto inexistente, departamento inexistente.
- 409: revisión ya usada/en proceso/expirada, solicitud cerrada, `requestedQuantity` que no coincide con la cantidad ya registrada en la solicitud, cantidad ofrecida que excede la solicitada, producto sin regla de precios, producto duplicado en catálogo, oferta duplicada por proveedor y fecha, conflicto transaccional, creación concurrente del mismo producto.

La importación no tiene permisos por usuario porque el proyecto todavía no implementa autenticación ni identidad. La validación de "permiso" en este alcance es de estado y pertenencia: la solicitud debe existir, estar abierta y las referencias deben ser reales. Exponer el servicio sin autenticación sigue siendo un límite conocido.

## 6. Límites conocidos

- No hay autenticación ni aislamiento multiempresa. El servidor escucha en `127.0.0.1` por defecto y no debe exponerse abierto.
- Las revisiones pendientes expiran por TTL en 24 h; las confirmadas se conservan 30 días para auditoría. El TTL lo aplica MongoDB en segundo plano, no es una garantía exacta al milisegundo.
- No se sirve interfaz web: esta entrega es solo de backend. El borrador editable se entrega como JSON y un frontend posterior hará la captura y edición. La compra parcial, la última oferta vigente por proveedor/producto, la confirmación del cambio de precio y el cierre/reapertura por borrador viven en el flujo de pedidos (`src/purchaseFlowService.ts`); la importación solo registra ofertas y no cierra ni reabre solicitudes.
- La creación de productos no asigna una regla de precios propia: usa la del departamento elegido. Si el producto ya existe con el mismo nombre, unidad y departamento, responde 409 para evitar duplicados.
- La importación no modifica la cantidad de un producto que ya está en la solicitud. Si `requestedQuantity` no coincide, responde 409; corregir la solicitud requiere un flujo explícito distinto, que no forma parte de esta rama.
- El OCR sigue siendo local y real. No se simula reconocimiento.
- No se probó con archivos de producción ni datos reales.
- Sin página de revisión: el contrato JSON de `/api/imports/inspect` y `/api/imports/confirm` es el único cliente documentado. Una fila incluida sin `requestedQuantity` recibe 400, y un producto existente fuera de la solicitud sin `associateToRequest: true` también; no hay interfaz heredada que sirva de referencia.
- Las notas se limitan a 500 caracteres y se guardan por partida. No se almacenan adjuntos por fila ni se deduplican notas repetidas.
- El candado de creación requiere permiso de escritura en la colección nueva `catalog_creation_locks`. Un despliegue con un rol restringido que no pueda crear/insertar en esa colección fallará con error de servidor; habría que precrearla o conceder el permiso.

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
11. Dos proveedores, misma referencia de producto nuevo y cantidades 5 y 3 con `requestedQuantity: 6`: una sola partida solicitada de 6, dos ofertas independientes, sin suma 8.
12. `requestedQuantity` contradictoria (6 vs 7) o faltante: 400 sin producto, oferta ni partida; la revisión queda reutilizable.
13. Producto existente fuera de la solicitud: 400 sin `associateToRequest`, 409 si la cantidad no coincide con la ya solicitada y éxito con asociación explícita y `requestedQuantity`.
14. Rollback: se crea un producto nuevo y luego falla otra oferta; no queda producto, partida ni oferta.
15. Omisión: `create: false` no crea producto ni agrega partida.
16. Carrera con cierre usando un producto nuevo: no se agrega producto, partida ni oferta después del cierre.
17. Dos importaciones simultáneas del mismo producto nuevo en solicitudes distintas: una gana y la otra recibe 409; el catálogo queda con un solo producto y la solicitud perdedora no se modifica.
18. Nota: se conserva en la partida y en `GET /api/products/:id/quote-history`; notas inválidas se rechazan.
19. Producto existente ya presente en la solicitud: dos proveedores con cantidades 5 y 3 y `requestedQuantity: 6`; no se suma ni se duplica la partida.

Además, `tests/imports.test.ts` prueba las reglas puras de la revisión (cantidad única, notas, asociación explícita) sin escribir en MongoDB.

`tests/backendE2E.test.ts` recorre además la integración completa por HTTP: CSV/XLSX/PDF/OCR inspeccionados y confirmados con `requestedQuantity` y `associateToRequest`, edición JSON, precios vigentes, selección parcial entre proveedores, avisos que sobreviven al cambio de cantidad, confirmación del precio sin cambiar de proveedor, cierre con cargos separados, pedidos, reapertura, errores 400/404/409, omisiones, empate y reemplazos simultáneos de adjuntos con compare-and-set. Los hashes de los commits, el total de pruebas y el resultado exacto se registran en el mensaje final de la tarea.

## 8. Concurrencia de creación de producto y límite honesto

Escenario concreto auditado: dos importaciones simultáneas, en solicitudes distintas, eligen `create: true` para el **mismo** nombre, unidad y departamento. Sin coordinación, ambas podrían consultar "no existe" antes de que la otra confirme y crear dos productos de catálogo.

Solución implementada dentro de este alcance:

- Antes de crear, la transacción inserta un documento en `catalog_creation_locks` con `_id = sha256(nombre|unidad|departamento)`. El índice único es el automático de `_id`; no se creó un índice sobre `Product`, no se migraron datos y no se tocó ningún documento existente.
- Si dos transacciones compiten, MongoDB serializa el `_id`. La ganadora crea el producto y confirma; la perdedora reintenta y recibe 409 al detectar el producto o el candado. Su transacción se aborta completa: no deja producto, partida ni oferta.
- La prueba 17 demuestra el caso con dos solicitudes reales y un solo producto final.

Límite: la perdedora no reutiliza automáticamente el producto creado por la otra; debe reintentar seleccionándolo como existente con `associateToRequest: true`. Se eligió 409 en lugar de reutilización silenciosa para no decidir por el usuario. Tampoco se agregó un índice único `(name, unit, departmentId)` a `Product` porque no se verificó que los datos existentes no tengan duplicados; hacerlo sin auditoría podría fallar el despliegue o bloquear altas legítimas. Esa verificación queda como tarea futura.

Los documentos de `catalog_creation_locks` son pequeños pero no tienen TTL ni se borran automáticamente; se acumulan uno por especificación creada. Si un administrador borra manualmente un producto, el candado anterior puede impedir recrearlo con la misma especificación hasta limpiar esa fila. Es una limitación operativa aceptada y documentada, no un índice sobre el catálogo existente.

## 9. Evidencia de archivos originales: propuesta, no implementada

Hoy `POST /api/imports/inspect` usa `multer.memoryStorage()`: conserva el archivo en memoria durante la extracción y guarda `extraction`/`draft` en `ImportRevision`, pero **no conserva los bytes originales ni un hash**. No se implementó retención de evidencia en esta rama.

Propuesta para una corrección futura de cotizaciones:

1. Calcular `sha256` del buffer y guardar un identificador de evidencia en la revisión (hash, nombre original, MIME, tamaño, fecha, revisión).
2. Escribir el archivo en un directorio dedicado (mismo mecanismo seguro de `src/attachments`) o en GridFS/almacenamiento de objetos, con nombre aleatorio y sin confiar en el nombre del usuario.
3. Registrar la evidencia en MongoDB con estado `pending` y pasar a `stored` solo después de verificar tamaño y hash. Si la transacción de confirmación falla, la evidencia puede quedar huérfana y debe limpiarse por un proceso idempotente.
4. Política de retención alineada con la revisión (por ejemplo, 24 h para pendientes y 30 días para confirmadas), con borrado verificable y auditoría de accesos.

Riesgos de consistencia con el sistema de archivos que deben resolverse antes de implementarlo:

- MongoDB y el sistema de archivos **no comparten transacción**. Un fallo entre la escritura del archivo y el registro en la base deja huérfanos o referencias rotas; se necesita reconciliación y limpieza reintentable.
- Un fallo entre la confirmación de la base y el borrado deja evidencia retenida más tiempo del previsto; el borrado no debe ser la única fuente de verdad.
- Los respaldos de MongoDB y del directorio/objeto pueden desincronizarse; hay que versionar y restaurar ambos de forma coordinada.
- Hay datos personales y comerciales en cotizaciones. Se requiere control de acceso, cifrado en reposo, retención y eliminación; hoy no hay autenticación.
- El mismo archivo puede subirse varias veces. El hash ayuda a deduplicar, pero compartir un archivo entre revisiones complica el borrado; conviene separar metadatos de referencia y conteo de uso.
- El límite de 5 MB y el OCR local no cambian; almacenar evidencia no debe bloquear la inspección si el almacenamiento falla, pero debe reportarse explícitamente en lugar de fingir que se guardó.

Este diseño es una propuesta. Ningún punto de esta sección está implementado todavía.
