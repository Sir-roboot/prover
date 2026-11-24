# Evidencia del archivo original importado

Este documento describe la conservación del archivo original de una importación,
su asociación con las ofertas confirmadas y la política de retención y limpieza.
Complementa `docs/IMPORTACION_PERSISTENCIA.md` y
`docs/correcciones/INFORME_ADJUNTOS_IMPORTACION.md`.

La implementación es exclusivamente de backend. No se agregó frontend, no se
cambiaron tecnologías y no se modificaron otros worktrees ni configuraciones
globales de Git.

## 1. Qué se conserva

Cada `POST /api/imports/inspect` que termina con `200` deja:

1. El archivo recibido en el directorio de adjuntos (`PROVER_UPLOAD_DIR` o
   `<cwd>/uploads`), con nombre aleatorio `import-<uuid>.<ext>` y modo `0600`.
2. Un documento `ImportEvidence` con:
   - `fileName` (nombre seguro almacenado), `originalName` (solo `basename`),
     MIME, tipo, tamaño y `sha256` calculado sobre los bytes reales;
   - `revisionId`, estado y, cuando se asocie, `scope`, `supplierIds` y
     `quoteIds`.
3. El vínculo `ImportRevision.evidenceId`.

La validación es la de `src/attachments/validation.ts`: MIME permitido,
coincidencia con la extensión y validación del contenido real (PDF, CSV, XLSX,
JPG, PNG). El límite es 5 MB (`MAX_ATTACHMENT_BYTES` / `MAX_IMPORT_BYTES`). El
nombre del usuario nunca se usa para construir la ruta.

Escritura: `writeEvidenceFile` usa bandera exclusiva `wx` (no sobrescribe),
verifica tamaño y vuelve a leer el archivo para comprobar el hash. Si la
verificación falla, elimina su propio archivo.

### Respuesta de inspección

```json
{
  "revisionId": "<token>",
  "uploadedAt": "2026-01-01T00:00:00.000Z",
  "evidence": {
    "id": "<ObjectId>",
    "fileName": "import-<uuid>.pdf",
    "originalName": "cotizacion.pdf",
    "sha256": "<64 hex>",
    "size": 12345,
    "type": "pdf",
    "status": "stored",
    "retained": true,
    "retention": "..."
  }
}
```

## 2. Asociación con las ofertas confirmadas

La evidencia se asocia en `POST /api/imports/confirm`. El cuerpo acepta:

```json
{
  "revisionId": "<token>",
  "requestId": "<ObjectId>",
  "confirmedByHuman": true,
  "rows": [ ... ],
  "evidence": {
    "mode": "auto | single-supplier | shared | none",
    "supplierId": "<ObjectId, solo single-supplier>",
    "confirmSharedDocument": true
  }
}
```

`evidence` es opcional. Se rechazan claves desconocidas con 400 para que un
cliente no crea que activó otra política.

| Modo | Comportamiento |
| --- | --- |
| `auto` (predeterminado) | Si **todas** las ofertas incluidas son de un único proveedor, asocia el archivo a ese proveedor (`scope: single-supplier`). Si hay varios proveedores, **no asocia nada** y devuelve una advertencia explicando cómo optar explícitamente. |
| `single-supplier` | Exige `supplierId` incluido entre las ofertas. Asocia solo a las ofertas de ese proveedor; las de otros proveedores se guardan sin evidencia y se advierte. |
| `shared` | Exige `confirmSharedDocument: true`. El documento ampara a todos los proveedores incluidos (`scope: multi-supplier`). |
| `none` | No asocia; el archivo queda retenido sin vínculo a ofertas. |

Esta regla resuelve la ambigüedad sin adivinar: un PDF de un proveedor no se
atribuye a otro por el hecho de que la importación contenga filas de ambos.
Las ofertas no asociadas conservan los datos confirmados; solo quedan sin
adjunto.

La respuesta incluye `evidence: { associated, scope, status, evidenceId,
fileName, originalName, sha256, size, type, supplierIds, quoteIds, retention }`.
La descarga de la evidencia asociada es la ruta existente
`GET /api/quotes/:id/attachment`, porque la oferta confirmada guarda el nombre
seguro en `Quote.attachment`.

### Transacción

Dentro de la misma transacción de MongoDB que crea ofertas, productos y
partidas:

1. Se reclama la evidencia con compare-and-set `stored → linking`.
2. Se crean las ofertas; solo las del proveedor o proveedores autorizados
   reciben `attachment = evidence.fileName`.
3. Se marca `linking → linked` con `quoteIds` y `supplierIds`.

Si cualquier paso falla, la transacción aborta y el reclamo también se revierte:
la evidencia vuelve a `stored`, la revisión sigue `pending` y no queda ninguna
oferta a medias. Está probado simulando un fallo de escritura de MongoDB.

## 3. Corrección de un PDF para el mismo proveedor

Una importación posterior del PDF corregido crea **ofertas nuevas** con su
propia evidencia y fecha de carga. Las ofertas anteriores conservan su
`attachment` y su archivo; no se sobrescriben ni se eliminan mientras estén
referenciados. Así se preserva el historial de precios y la trazabilidad.

La comparación de ofertas vigentes sigue usando `priceUploadedAt`; el archivo
corregido no altera ese criterio. La restricción de duplicados por
`requestId + supplierId + priceUploadedAt` se mantiene.

## 4. Política de retención y limpieza

La limpieza se ejecuta con `cleanupImportEvidence` o con el comando:

```bash
npx tsx src/imports/evidenceCleanup.ts --dry-run
npx tsx src/imports/evidenceCleanup.ts
```

Valores predeterminados (todos ajustables por entorno):

| Escenario | Retención / gracia | Variable |
| --- | --- | --- |
| Revisión pendiente expirada (24 h) | 1 h adicional | `PROVER_EVIDENCE_PENDING_GRACE_MS` |
| Revisión fallida | 1 h | `PROVER_EVIDENCE_FAILED_GRACE_MS` |
| Evidencia sin revisión (proceso interrumpido) | 24 h | `PROVER_EVIDENCE_UNLINKED_GRACE_MS` |
| Evidencia confirmada que ninguna oferta referencia | 30 días desde su registro o último enlace | `PROVER_EVIDENCE_LINKED_ORPHAN_GRACE_MS` |
| Reclamo de limpieza / confirmación en curso | 15 min | `PROVER_EVIDENCE_PURGE_LEASE_MS` |
| Archivo `import-*` sin registro | 24 h | `PROVER_EVIDENCE_ORPHAN_FILE_GRACE_MS` |

Reglas garantizadas:

- **Nunca** se elimina un archivo referenciado por `Quote.attachment`, aunque
  la retención haya vencido.
- **Nunca** se elimina una evidencia `linked` mientras exista alguna oferta de
  su historial `ImportEvidence.quoteIds`, aunque esa oferta ya tenga otro
  adjunto actual. El reemplazo manual no borra `quoteIds`; la protección dura
  mientras exista al menos una de esas ofertas. Si todas desaparecen, se aplica
  la retención normal y el registro no se reutiliza ni se marca `linked` de
  nuevo.
- **Nunca** se purga una evidencia con confirmación en curso
  (`confirmStartedAt` reciente).
- Antes de borrar, la limpieza reclama la evidencia (`stored|linking|linked →
  purging`) con compare-and-set y **después** vuelve a comprobar las ofertas,
  tanto por `Quote.attachment` como por `quoteIds`.
- Si el borrado falla, el documento queda `purging` y se reintenta tras el
  lease; el archivo no se pierde silenciosamente.
- Solo se borran nombres que cumplen el patrón exacto `import-<uuid>.<ext>`.
  Cualquier archivo preexistente del usuario en el mismo directorio se ignora.
- El barrido de huérfanos (`sweepOrphanEvidenceFiles`) solo elimina archivos
  `import-*` regulares, antiguos, sin `ImportEvidence` vigente y sin `Quote` que
  los referencie. Un registro `purged` es solo auditoría, pero su archivo se
  conserva si `quoteIds` apunta a una oferta existente. No sigue enlaces
  simbólicos ni borra directorios.

### Límites de consistencia

El sistema de archivos y MongoDB no comparten transacción. La protección del
historial se apoya en dos consultas secuenciales después del reclamo
compare-and-set: (1) adjunto actual y (2) `quoteIds` de ofertas existentes. Si
la oferta se elimina entre ambas consultas, el archivo puede quedar como
residuo protegido hasta la siguiente limpieza; no se borra un archivo mientras
la oferta exista al momento de verificar. Si el proceso cae entre el borrado
físico y el cambio a `purged`, el registro queda `purging` y se reintenta; ese
reintento no resucita un registro `purged`. No hay deduplicación por hash ni
garantía distribuida entre nodos.

La limpieza es idempotente y apta para cron. No se expone por HTTP porque el
servicio todavía no tiene autenticación.

## 5. Carreras y fallos

| Situación | Resultado |
| --- | --- |
| Dos confirmaciones de la misma revisión | Una gana; la otra recibe 409. Solo hay una oferta y un vínculo de evidencia. |
| Limpieza y confirmación simultáneas | El compare-and-set de la evidencia decide. Si la limpieza gana, la confirmación aborta con 409 y no crea ofertas que apunten a un archivo borrado. Si la confirmación ya avisó `confirmStartedAt`, la limpieza conserva el archivo. |
| Fallo de MongoDB dentro de la transacción | Se revierten ofertas y vínculo; la evidencia queda `stored`, el archivo sigue y la revisión se puede reintentar. |
| Fallo al escribir el archivo | Se responde 500, se marca la revisión fallida y no se crea evidencia. |
| Fallo de extracción o al guardar el borrador | Se marca la revisión fallida y se purga la evidencia recién creada. |
| Caída entre escribir el archivo y crear el registro | El archivo queda como huérfano `import-*`; el barrido lo elimina tras la gracia. |

## 6. Reemplazo manual del adjunto

`POST /api/quotes/:id/attachment` conserva el contrato anterior. Si el adjunto
anterior es un archivo `import-*` con evidencia retenida, responde
`previousCleanup: "kept-evidence"` y no lo elimina. La cotización pasa a apuntar
al adjunto manual nuevo; la evidencia importada sigue disponible para auditoría
y su purga queda gobernada por la política. El vínculo histórico
`ImportEvidence.quoteIds` no se borra: mientras exista esa oferta, la limpieza
conserva el documento aunque `Quote.attachment` ya apunte al adjunto manual.
Un adjunto manual anterior que no esté registrado como evidencia (`import-*`
sin `ImportEvidence`, o cualquier otro nombre) se elimina con la misma regla de
reemplazo de siempre.

## 7. Limitaciones conocidas

- **Una sola asociación por oferta:** `Quote.attachment` es un único campo. Si
  se reemplaza manualmente, la descarga por cotización devuelve el adjunto
  manual; el registro `ImportEvidence` conserva hash, nombre y metadatos del
  archivo original, pero no se agregó un segundo endpoint de descarga.
- **Sistema de archivos y MongoDB no comparten transacción.** La ventana entre
  escritura y registro se cubre con barrido de huérfanos; la ventana entre
  confirmación y purga se cubre con la política y el compare-and-set. No es una
  garantía distribuida.
- **TTL no exacto:** el índice TTL de `ImportRevision` se ejecuta
  periódicamente (aprox. cada 60 s). La limpieza no depende de que el documento
  ya haya sido borrado.
- **Sin autenticación ni cifrado en reposo:** no exponer el servicio. Los
  archivos quedan en disco local; se recomienda respaldo coordinado y control
  de acceso antes de producción.
- **Sin deduplicación por hash:** dos cargas del mismo archivo producen dos
  nombres y dos evidencias. Se prefirió no compartir archivos entre revisiones
  para simplificar el borrado seguro.
- **`catalog_creation_locks`** sigue acumulando documentos sin TTL, como ya se
  documentó; no forma parte de esta corrección.
- **Limpieza no automática:** se entrega el comando; programarlo (cron, tarea
  del sistema) es una decisión operativa. Si nunca se ejecuta, los archivos
  abandonados permanecen, pero no se borran archivos referenciados.
- **Consultas de referencia:** la limpieza y el barrido comprueban
  `Quote.attachment` y `Quote._id` para `quoteIds` sin índices dedicados. Para
  volúmenes grandes conviene que un administrador evalúe agregar índices no
  únicos sobre `Quote.attachment` (y, si aplica, sobre los IDs históricos); no se
  crearon automáticamente para no imponer una migración sobre datos existentes.
- **Alcance del modo `auto`:** evalúa los proveedores de las **filas incluidas**
  en la confirmación, no todo el contenido del documento. Si un archivo ampara a
  varios proveedores pero la persona solo confirma filas de uno, `auto` lo
  asocia a ese proveedor. Para un documento compartido use `shared`; para
  declarar que corresponde a uno solo use `single-supplier`.

## 8. Verificación integrada

- `tsc --noEmit` y `tsc`: sin errores.
- Suite completa con `PROVER_TEST_MONGODB_URI=mongodb://127.0.0.1:27018/?directConnection=true`:
  **183 tests, 183 pass, 0 fail, 0 skipped**. MongoDB real y OCR real se
  ejecutaron; ninguna prueba quedó omitida.
- Los 13 casos de `tests/importsEvidence.test.ts` cubren conservación,
  asociación transaccional, ambigüedad multi-proveedor, fallo de MongoDB,
  carrera con la limpieza, retención, huérfanos, revisiones anteriores sin
  evidencia, confirmaciones simultáneas, evidencia histórica tras reemplazo y
  reemplazo manual del adjunto.
- La integración conserva el contrato de `requestedQuantity` y
  `associateToRequest`, el ranking de ofertas parciales por costo anunciado
  completo, las promociones por lote sin límite, `requestGuard`, el historial de
  precios, las transacciones y la API de adjuntos. El reemplazo manual de una
  oferta importada responde `previousCleanup: "kept-evidence"` y no borra el
  archivo original.

