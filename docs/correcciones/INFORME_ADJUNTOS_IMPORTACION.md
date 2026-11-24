# Informe de corrección: adjuntos e importación asistida

Worktree original: `.prover_correcciones_deepseek2` (rama `correcciones-e2-deepseek2`); esta versión se integra en la rama aislada `integracion-e2-local`. Los cambios se consolidan en commits locales de esa rama; no se hizo push ni despliegue. No se modificaron otros worktrees, configuraciones de Cline ni credenciales. Los datos de prueba se generaron localmente y las bases de prueba se eliminaron al terminar.

> **Actualización de integración:** la versión actual de esta rama ya guarda ofertas reales en MongoDB tras la confirmación humana, con fecha de carga registrada por el servidor, revisión con token seguro y transacción atómica. También conserva el archivo original como evidencia (`ImportEvidence`, archivo `import-*`, SHA-256 y retención explícita), asociado a las ofertas en la misma transacción. Consulta `docs/IMPORTACION_PERSISTENCIA.md` y `docs/EVIDENCIA_IMPORTACION.md`. Las secciones que describen “sin persistencia” o fecha digitada se conservan como historial del avance anterior. Esta entrega es **solo backend**: se retiró la página HTML/CSS/JS de revisión y su ruta `GET /api/imports/review`; el borrador editable se entrega como JSON y se editará en un frontend posterior.

## 1. Alcance entregado

1. **Módulo de adjuntos** (`src/attachments/`): validación del ID antes de escribir, inspección del contenido real, límite de 5 MB, reemplazo con limpieza segura y descarga protegida.
2. **Módulo de importación** (`src/imports/`): lectura local de CSV, XLSX, PDF de texto, PDF escaneado e imágenes; borrador editable; confirmación humana; revisión con fecha real del servidor; persistencia atómica de ofertas y creación explícita de productos.
3. **Revisión editable como JSON** en `POST /api/imports/inspect` y `POST /api/imports/confirm`. Esta entrega es solo de backend: la página HTML/CSS/JS de revisión se retiró junto con su ruta `GET /api/imports/review`; la edición de datos se hará en un frontend posterior.
4. **Pruebas** con archivos reales generados con ExcelJS, pdf-lib, @napi-rs/canvas y Tesseract real, incluida la confirmación contra MongoDB réplica.
5. **Documentación** de integración, dependencias, pruebas, fallos encontrados y limitaciones.

Además se integró el commit estable de A (`0c448a4`) mediante cherry-pick: se conservaron sus rutas/controladores/servicios nuevos y se mantuvieron los routers propios de adjuntos e importación. El servicio transaccional de ofertas se refactorizó para aceptar una sesión compartida sin duplicar la lógica de cierre y notificaciones.


## 2. Integración mínima en `src/app.ts`

El trabajo interrumpido ya había extraído los manejadores de adjuntos dentro de `src/app.ts`; se conservó ese cambio y se añadieron solo dos mounts:

```ts
import attachmentsRouter from './attachments';
import importsRouter from './imports/router';

// ...
app.use('/api/quotes', attachmentsRouter);
app.use('/api/imports', importsRouter);
```

Los routers tienen su propio manejador de errores y no dependen de cambios adicionales en `app.ts`. Si otro agente reescribe `app.ts`, basta con volver a montar ambos routers en ese orden (antes del manejador global de errores). También se amplió el límite global de JSON a `1mb` para que el cuerpo de confirmación de importación no quede limitado a 100 KB; no cambia la lógica de las rutas existentes.

## 3. Módulo de adjuntos

### Contrato HTTP

- `POST /api/quotes/:id/attachment` con `multipart/form-data`, campo `file`.
  - Respuesta 200: `{ quoteId, attachment, type, previousCleanup }`.
  - `type`: `pdf | csv | xlsx | jpeg | png`.
  - `previousCleanup`: `none | removed | kept-shared | cleanup-failed`.
- `GET /api/quotes/:id/attachment` descarga el archivo almacenado.
- El contrato anterior se mantiene; `previousCleanup` es un campo adicional.

### Validación aplicada

| Tipo | MIME aceptado | Extensión | Validación de contenido |
| --- | --- | --- | --- |
| PDF | `application/pdf` | `.pdf` | pdf.js abre el documento y exige páginas legibles; PDF cifrado se acepta como evidencia válida pero no se descifra |
| CSV | `text/csv`, `application/csv`, `text/plain`, `application/vnd.ms-excel` | `.csv` | parser CSV local: comillas, saltos, delimitadores `, ; tab`, codificación UTF-8/UTF-16/Windows-1252, columnas consistentes |
| XLSX | `application/vnd.openxmlformats-officedocument.spreadsheetml.sheet` | `.xlsx` | ExcelJS abre el libro y exige al menos una hoja |
| JPG | `image/jpeg` | `.jpg`, `.jpeg` | firma JPEG + `image-size` valida estructura y dimensiones |
| PNG | `image/png` | `.png` | firma PNG + `image-size` valida estructura y dimensiones |

Reglas adicionales:

- El ID se valida antes de ejecutar multer: una petición con ID inválido no crea archivos ni directorios.
- Se rechaza `.xls`/OLE, ZIP que no sea un XLSX legible, archivos vacíos, contenido que no coincide con MIME/extensión y archivos mayores a 5 MB.
- Imágenes limitadas a 40 megapíxeles. La validación de imágenes es estructural (cabecera/dimensiones), no decodifica todos los píxeles; el OCR usa WASM y falla de forma controlada si el contenido está dañado.
- La extensión guardada se normaliza a una lista segura; el nombre almacenado es un UUID.
- La descarga valida que el nombre sea un basename y que la ruta resuelta permanezca dentro de `uploads/`. Se usa `dotfiles: 'allow'` únicamente después de esa validación, porque `send()` devolvía 404 cuando el worktree vive en una carpeta que empieza con punto (`.prover_...`).

### Orden y semántica de limpieza

1. Si falla la validación, la cotización no existe o MongoDB falla al actualizar: se elimina **el archivo nuevo** y se propaga el error original.
2. Si la limpieza del archivo nuevo falla, se registra un warning y **no** se oculta el error de MongoDB; la respuesta sigue siendo el error original (por ejemplo 500).
3. El reemplazo usa **compare-and-set**: `findOneAndUpdate({ _id, attachment: anterior }, { $set: { attachment: nuevo } })`. Solo persiste la petición que todavía observa el adjunto vigente; si dos peticiones leyeron el mismo anterior, solo una condición se cumple.
4. El perdedor de la carrera aplica **limpieza compensatoria**: elimina su propio archivo nuevo, que nunca quedó referenciado, conserva el anterior y el ganador, y responde **409** con el mensaje de que se conserva el adjunto ganador. Si esa limpieza falla, registra el archivo para limpieza manual y el 409 se mantiene.
5. El archivo anterior se elimina **solo** después de que el compare-and-set confirmó el reemplazo.
6. Antes de eliminar el anterior se comprueba que ninguna otra cotización lo referencie; si está compartido, se conserva (`kept-shared`).
7. Si no se puede verificar el uso compartido o falla el borrado, el anterior se conserva y se informa `cleanup-failed`; el reemplazo ya persistido se devuelve 200.
8. La prueba unitaria de concurrencia fuerza a dos peticiones a leer el mismo adjunto anterior con una barrera y emula el compare-and-set; verifica que una responde 200, la otra 409, que la base conserva el archivo ganador, que el perdedor no deja archivo y que el anterior se elimina tras el reemplazo exitoso. La prueba de integración `tests/attachmentsConcurrency.test.ts` repite la carrera contra MongoDB real en `127.0.0.1:27017`: usa una base con nombre único y un directorio temporal propios, sincroniza únicamente el instante de las dos escrituras y deja que el `findOneAndUpdate` condicional real decida; comprueba un 200, un 409, que la base conserva el archivo ganador, que el perdedor y el anterior se eliminan, y que al final solo se borran esa base y ese directorio. Si MongoDB no está disponible, la prueba se omite. La prueba de limpieza compensatoria verifica la eliminación del nuevo y la conservación del anterior; una tercera cubre el fallo de esa limpieza sin ocultar el 409.
9. Residual: el compare-and-set protege el documento, pero el cliente que recibe 409 debe reintentar si quiere imponer su archivo. La limpieza del anterior es best-effort: `cleanup-failed` puede dejar un archivo sin referencia para revisión manual.

### Seguridad

No hay autenticación ni aislamiento por empresa. `uploads/` es privado y está en `.gitignore`, pero el servicio **no debe exponerse abierto**. La descarga no revisa identidad ni permisos. Para reducir el riesgo, `src/server.ts` escucha únicamente en `127.0.0.1`; aun así se requiere autenticación, autorización por recurso y almacenamiento privado antes de cualquier despliegue.

## 4. Módulo de importación

### Endpoints

| Endpoint | Función |
| --- | --- |
| `POST /api/imports/inspect` | Recibe `file` (multipart, 5 MB), captura la fecha real con el servidor, registra una revisión con token y devuelve `revisionId`, `uploadedAt`, `extraction`, `draft` y `evidence`. Conserva el archivo original con nombre seguro y SHA-256. No crea ofertas ni productos. |
| `POST /api/imports/confirm` | Recibe `revisionId`, `requestId`, `confirmedByHuman`, `rows` y, opcionalmente, `evidence`; cada producto incluido exige `requestedQuantity` explícita y única, y un producto existente fuera de la solicitud exige `associateToRequest: true`. Recupera la fecha almacenada y guarda las ofertas y el vínculo de evidencia en una transacción. Rechaza fechas enviadas por el navegador. |
| `GET /api/imports/capabilities` | Formatos, límites, dependencias de parser, disponibilidad de OCR, retención de evidencia y aviso de que la persistencia es atómica. |
| `POST /api/imports/ocr-check` | Autoprueba de OCR real sobre una imagen generada localmente. |

No existe ruta HTML de revisión en esta rama: el borrador editable viaja como JSON y lo consume un frontend posterior.

`inspect` acepta `?ocr=off` para desactivar OCR y dejar la captura manual. El MIME declarado se informa como `declaredMime`, pero el tipo se decide por bytes reales.

### Formatos y procesamiento

| Formato | Parser | Resultado | OCR |
| --- | --- | --- | --- |
| CSV | Parser local acotado | Filas y columnas, sin asumir encabezado | No |
| XLSX | ExcelJS 4 | Primera hoja como filas de texto; fórmulas con resultado almacenado | No |
| PDF texto | pdf.js 5 | Texto por página y reconstrucción de columnas por coordenadas | No |
| PDF escaneado | pdf.js + `@napi-rs/canvas` + tesseract.js | Rasteriza hasta 3 páginas y aplica OCR real | Sí |
| Imagen JPG/PNG | `image-size` + tesseract.js | Valida estructura y aplica OCR real | Sí |

Límites: 5 MB por archivo; PDF texto hasta 50 páginas y 200 000 caracteres; XLSX hasta 5 000 filas y 200 columnas; OCR hasta 3 páginas de PDF, dimensión máxima de rasterizado 2200 px; imágenes hasta 40 MP; 90 s por reconocimiento.

### OCR real, no simulado

- Motor: `tesseract.js` 7 (WASM) con OEM LSTM.
- Idiomas: `spa+eng`, datos de `@tesseract.js-data/spa` y `@tesseract.js-data/eng`, copiados a `%TEMP%/prover-ocr-data-v1` y caché en `%TEMP%/prover-ocr-cache-v1`.
- No se usa red después de `npm install`; no hay descarga de modelos en tiempo de ejecución.
- El worker se serializa, se cierra tras 30 s de inactividad y se descarta si excede el tiempo máximo.
- `ocr.applied`, `ocr.engine`, `ocr.languages`, `ocr.confidence`, `ocr.pagesOccluded` y `ocr.error` reflejan lo ocurrido. Si el OCR falla, el borrador queda sin filas y con la limitación explícita; nunca se inventan datos.
- `POST /api/imports/ocr-check` dibuja `PROVER OCR 123` y devuelve el texto realmente reconocido, su confianza y duración. En este equipo la autoprueba reconoció el texto y devolvió confianza mayor que cero. En la prueba de PDF escaneado se reconoció `Cotizacion escaneada 456` y `Costo 78.90` desde una imagen sin capa de texto.

Si en otro entorno faltan los paquetes de datos, `ocrInstallation()` informa `available: false` con el motivo; el endpoint de autoprueba responde 503 y las importaciones indican que se requiere captura manual. No se simula OCR.

### Revisión editable y confirmación

`draft.rows` parte con `include: false`, `product: null`, `supplierId: ''` y `quantity/requestedQuantity/unitCost/deliveryDays: null`. No se adivina el significado de las columnas ni se copian precios del archivo a campos confirmados. El contrato JSON permite a un cliente posterior:

1. Analizar el archivo con `POST /api/imports/inspect`.
2. Leer el resumen, OCR aplicado, warnings y limitaciones.
3. Editar cada fila: proveedor, producto existente (con `associateToRequest` si no está en la solicitud) o nuevo (`create: true`), unidad, departamento, `quantity` ofrecida, `requestedQuantity` solicitada, costo, entrega, pago, canal, cargo extra y nota.
4. Marcar las filas confirmadas y enviar `POST /api/imports/confirm`.

La confirmación valida las filas, recupera la fecha de la revisión y guarda `offers` reales y productos nuevos en una sola transacción. La cantidad solicitada de cada producto proviene de `requestedQuantity` y nunca se calcula sumando ofertas. Responde `persisted: true`, `atomic: true`, los IDs de las ofertas, `createdProducts`, `requestedProducts`, `omitted` y `warnings`. No cierra la solicitud ni modifica una orden en borrador.

**Fecha de carga:** `inspect` captura el instante con el reloj del servidor antes de procesar el archivo y lo guarda con un token aleatorio cuyo hash queda en MongoDB. `confirm` recupera esa fecha; `confirmedUploadedAt` y `uploadedAt` del navegador se rechazan con 400. La fecha de carga es la que usan la oferta, la comparación y el historial.

### Reglas de ofertas, productos e historial

- La fecha de carga (`priceUploadedAt`) proviene de la revisión del servidor y se conserva con `priceSource: "import"`. No se usa el momento de confirmación.
- Varias filas del mismo proveedor se agrupan en una oferta; sus cargos extra se suman. Las condiciones de entrega, pago y canal deben coincidir para el mismo proveedor.
- Un producto nuevo se crea **solo** si la fila tiene `product.kind = 'new'` y `create: true`, con nombre, unidad y departamento existente. No se inventan precios ni departamentos.
- Una fila con `include: false` o un producto nuevo con `create: false` se **omite** y se reporta con `rowNumber` y motivo. Una fila incluida con datos inválidos responde 400 en lugar de omitirse en silencio.
- Se rechazan proveedor/producto repetidos en la misma revisión y productos de catálogo duplicados.
- Las ofertas anteriores permanecen en el historial; la vigencia se decide por `priceUploadedAt`. Una carga más reciente sigue vigente aunque se confirme antes que una anterior.


## 5. Dependencias añadidas y límites

| Dependencia | Versión | Uso | Licencia / nota |
| --- | --- | --- | --- |
| `exceljs` | ^4.4.0 | Leer XLSX (primera hoja, valores, fórmulas almacenadas) | MIT. Requiere archivo `.xlsx` legible; no `.xls`, `.xlsb` ni cifrados |
| `pdfjs-dist` | ^5.4.149 | Texto y rasterizado de PDF | Apache-2.0. Requiere Node >= 20.16; se usa el build legacy ESM mediante import dinámico nativo |
| `tesseract.js` | ^7.0.0 | OCR local WASM | Apache-2.0. Solo spa+eng; preciso con escaneos legibles, no con manuscritos |
| `@tesseract.js-data/spa`, `@tesseract.js-data/eng` | ^1.0.0 | Datos de idioma locales | Apache-2.0. Se copian a `%TEMP%` (≈19 MB) al primer OCR |
| `@napi-rs/canvas` | ^0.1.100 | Rasterizar páginas PDF y generar imagen de autoprueba | MIT. Versión unificada con la dependencia opcional de pdfjs para evitar dos binarios nativos |
| `image-size` | ^2.0.2 | Validación estructural de JPG/PNG | MIT. No decodifica píxeles |
| `pdf-lib` (dev) | ^1.17.1 | Generar PDF de texto y PDF escaneado en pruebas | MIT. No se usa en producción |

`package-lock.json` fija el árbol resuelto. No se instalaron tecnologías fuera de estas dependencias. Nota de entorno: el `npm` del PATH no estaba disponible; se usó temporalmente npm 10.9.4 descargado a `%TEMP%` para instalar y generar el lock. No se guardaron credenciales ni secretos.

Sobre el trabajo interrumpido: se conservaron los requisitos y las pruebas previstas, pero los parsers ZIP/PDF artesanales se sustituyeron por bibliotecas mantenidas (ExcelJS para XLSX y pdf.js para PDF). Se retiraron `src/imports/zip.ts` y `tests/helpers/zip.ts` por quedar sin uso; no contenían lógica de negocio adicional. El router de adjuntos, la validación y el borrador de importación se completaron y probaron.

## 6. Pruebas ejecutadas

Comando principal:

```powershell
node tests/run-tests.cjs
```

Resultado final de esta rama integrada: **179 pruebas, 179 aprobadas, 0 fallidas, 0 omitidas** (≈60 s) con `PROVER_TEST_MONGODB_URI=mongodb://127.0.0.1:27018/?directConnection=true`. Incluye precios, historial, ciclo de cotización, validación, adjuntos, importación con `requestedQuantity` y `associateToRequest`, evidencia del archivo original, OCR real, compra parcial, lotes con `maxRepetitions: null`, guardas locales de Host/Origin, cierre/reapertura por borrador y el flujo de extremo a extremo.

- `tests/attachments.test.ts` (19): IDs inválidos, cinco tipos válidos, contenido falso, archivos corruptos, exceso de 5 MB, MIME no permitido, extensión inconsistente, cotización inexistente, fallo de MongoDB, fallo de limpieza nueva, reemplazo exitoso, fallo de limpieza anterior, adjunto compartido, actualización condicional que devuelve null, dos reemplazos simultáneos con compare-and-set, limpieza compensatoria del perdedor, fallo de esa limpieza sin ocultar el 409, descarga, path traversal y respuestas 404.
- `tests/attachmentsConcurrency.test.ts` (1): carrera real contra MongoDB réplica aislada.
- `tests/imports.test.ts` (31): CSV con coma/punto y coma/Windows-1252/columnas inconsistentes; XLSX real y corrupto; PDF de texto con tabla y sin tabla; PDF dañado; PDF escaneado e imagen con OCR desactivado; `.xls`, binario, vacío y >5 MB; borrador editable con `requestedQuantity`; validación de fecha del servidor; agrupación y totales; filas omitidas; fila inválida que no se omite en silencio; duplicados; producto nuevo pendiente solo con `create: true`; `requestedQuantity` única y no sumada; notas y asociación explícita; historial; endpoints de capacidades, inspect, confirm, 400/404 y rechazo de fecha del navegador.
- `tests/importsOcr.test.ts` (6): instalación, autoprueba, PNG, JPEG, PDF escaneado y endpoint `/ocr-check`, todos con OCR real.
- `tests/importsFlow.test.ts` (18): CSV, XLSX, PDF de texto y OCR real de extremo a extremo; revisión editable y omisiones; creación explícita de producto; cargas fuera de orden; duplicados; atomicidad; carrera con el cierre; referencias inexistentes 404; `requestedQuantity` única entre dos proveedores (5 y 3 con 6, sin sumar); `requestedQuantity` contradictoria o faltante; producto existente fuera de la solicitud con `associateToRequest`; rollback; carrera con cierre y producto nuevo; dos importaciones simultáneas del mismo producto; notas y producto existente ya presente en la solicitud.
- `tests/importsEvidence.test.ts` (12): inspección con archivo original, tamaño y SHA-256; asociación automática con un proveedor; modos `shared`/`single-supplier`/`none`; ambigüedad con varios proveedores sin adivinar; PDF corregido que crea ofertas nuevas y conserva el archivo anterior; fallo de MongoDB que revierte ofertas y vínculo; carrera entre limpieza y confirmación; revisión anterior sin evidencia; dos confirmaciones simultáneas; retención y barrido de huérfanos; reemplazo manual que conserva la evidencia referenciada.
- `tests/backendE2E.test.ts` (3): flujo completo por HTTP (CSV/XLSX/PDF/OCR -> edición JSON -> confirmación transaccional -> precios vigentes -> selección parcial entre proveedores -> avisos que sobreviven al cambio de cantidad -> confirmación del precio sin cambiar de proveedor -> cierre con cargos separados -> pedidos -> reapertura); errores 400/404/409, omisiones, empate y dos confirmaciones simultáneas de la misma revisión; reemplazos simultáneos de adjuntos sobre una oferta importada, conservando la evidencia como `kept-evidence`.

Solo archivos/importación/OCR y su integración: **90 pruebas, 90 aprobadas, 0 fallidas, 0 omitidas** (19 + 1 + 31 + 6 + 18 + 12 + 3). El resto de la suite cubre precios, lotes ilimitados, compras parciales, borrador, comparación, guardas locales y validaciones integradas.

También se ejecutó `node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit` sin errores y se compiló con `tsc`. Sobre `dist/` se verificaron `capabilities` (200, 5 formatos, `persistence: true`) y que `GET /api/imports/review` ya no existe (404, sin HTML de revisión). La inspección real por formato y el OCR se ejercitan en `tests/imports.test.ts`, `tests/importsFlow.test.ts`, `tests/importsOcr.test.ts` y `tests/backendE2E.test.ts` sobre `src/`.

### Evidencia de OCR real (capturada de la ejecución original; la suite integrada vuelve a ejecutar OCR real)

```json
{"matched":true,"text":"PROVER OCR 123","confidence":93,"durationMs":1039,"languages":["spa","eng"]}
{"format":"pdf-scanned","applied":true,"confidence":96,"pagesOccluded":1,
 "text":"--- Página 1 ---\nCotizacion escaneada 456\nCosto 78.90"}
```

### Prueba de humo contra MongoDB réplica aislada

Se ejecutó un script temporal (ya eliminado) con:

```text
mongodb://127.0.0.1:27018/prover_smoke_<timestamp>?directConnection=true
```

Resultados: health 200; alta de proveedor, departamento, producto, solicitud y cotización 201; subida de PDF 200 (`type: pdf`, `previousCleanup: none`); descarga 200 (`application/pdf`, 918 bytes); `inspect` CSV 200 con 2 filas; `confirm` 200 con 1 oferta y total 200. La base se eliminó (`dropDatabase`) y los archivos de prueba se borraron. No se detuvieron contenedores ni se tocaron bases ajenas.

### Pruebas con archivos reales

Los fixtures no son cadenas simuladas: XLSX se escribe con ExcelJS; los PDF se generan con pdf-lib (texto y PDF escaneado con imagen PNG embebida); JPG/PNG se generan con `@napi-rs/canvas`; el OCR se ejecuta con Tesseract real sobre esas imágenes. El PDF escaneado no tiene capa de texto: se verificó que pdf.js no extrae texto y que el texto reportado proviene del OCR.

## 7. Fallos encontrados y corregidos durante la validación

1. `standardFontDataUrl` de pdf.js debe terminar en `/` (no en `\` de Windows). Sin esto, la validación de PDF fallaba con “must include trailing slash”. Se normaliza a separadores `/`.
2. El selector de delimitador CSV prefería un delimitador de una sola columna por ser “consistente”, ocultando columnas inconsistentes. Se cambió a priorizar número de columnas y luego consistencia; se añadió prueba.
3. pdf.js colapsaba los espacios de tablas; se implementó reconstrucción por coordenadas (`transform`, `width`) para emitir tabuladores entre columnas. Se añadió prueba con celdas posicionadas.
4. `@napi-rs/canvas.loadImage` sobre PNG/JPEG corruptos provocaba un **crash nativo** (0xC0000005) que no se podía capturar. Se reemplazó la validación de imágenes por `image-size` (puro JS); el proceso ya no se cae con archivos malformados. Se documentó que la validación es estructural.
5. Tener dos versiones de `@napi-rs/canvas` (1.2.0 y la anidada 0.1.100 de pdfjs) provocaba un crash al rasterizar + OCR. Se unificó a 0.1.100.
6. `res.download` respondía 404 con rutas que contienen una carpeta que empieza con punto (el propio worktree `.prover_...`) por la regla `dotfiles: 'ignore'` de `send`. Se usa `dotfiles: 'allow'` después de validar basename y raíz; se añadió prueba.
7. `@types/node` quedó incompleto tras una instalación interrumpida (faltaban `stream.d.ts` y aparecían errores de `Response.end`); se reinstaló la misma versión y `tsc` quedó limpio.

Estos fallos se registran aquí; no se ocultaron ni se marcaron como aprobados sin corregirlos.

## 8. Limitaciones vigentes

- **Persistencia**: `inspect` registra una revisión y su fecha real; `confirm` guarda ofertas y productos nuevos en una sola transacción. La inspección no escribe ofertas ni catálogo.
- **Fecha de carga**: la captura el servidor antes de procesar el archivo y se recupera por token. El navegador no puede enviar `confirmedUploadedAt` ni `uploadedAt`; ambos se rechazan con 400.
- **Revisión**: token aleatorio de 32 bytes con hash SHA-256 en MongoDB, de un solo uso. Las revisiones pendientes expiran en 24 h y las confirmadas se conservan 30 días; el TTL no es exacto al milisegundo.
- **Sin autenticación**: los endpoints y la descarga de adjuntos no verifican identidad. No deben exponerse públicamente. Como mitigación, el proceso escucha solo en `127.0.0.1`; esto no sustituye la autenticación.
- **XLSX**: solo primera hoja; `.xls`, `.xlsb`, cifrados, macros y estilos no soportados; fechas se muestran en ISO; fórmulas no se recalculan.
- **PDF**: hasta 50 páginas de texto; orden de lectura y tablas dependen de la estructura del PDF; CMaps personalizados, RTL y páginas rotadas pueden fallar; PDF con contraseña no se descifra. La rama de PDF cifrado (`PasswordException` → `pdf-encrypted`) está implementada, pero no tiene prueba automatizada porque el entorno no cuenta con un generador local de PDF cifrados (pdf-lib no cifra y no se instaló una herramienta adicional solo para el fixture).
- **OCR**: solo PDF escaneado hasta 3 páginas; español e inglés; manuscritos, sellos, tablas complejas y escaneos de baja calidad pueden producir errores. La confianza se informa, pero no garantiza exactitud; la revisión humana es obligatoria.
- **Imágenes**: validación estructural de cabecera/dimensiones; no se decodifican todos los píxeles.
- **Concurrencia de adjuntos**: el compare-and-set evita que dos reemplazos dejen sin referencia al ganador. El perdedor responde 409 y limpia su archivo. Si el cliente necesita imponer su archivo, debe reintentar. La limpieza del anterior y del nuevo perdedor es best-effort: `cleanup-failed` o un fallo de limpieza compensatoria puede dejar un archivo para revisión manual.
- **Sin interfaz web**: esta rama es solo de backend; no hay página HTML/CSS/JS ni enlaces de navegación. El borrador editable se entrega como JSON para un frontend posterior, que deberá aplicar autenticación e internacionalización.
- **Rendimiento**: el primer OCR inicializa ≈19 MB de datos; el rasterizado y OCR de PDFs grandes pueden tardar. Los límites acotan el costo.

## 9. Integración pendiente recomendada

1. Montar los routers (ya incluido) y proteger todo con autenticación/autorización.
2. Construir el frontend posterior sobre el contrato JSON de `inspect`/`confirm`; no se incluye interfaz en esta rama. El flujo de compra parcial y el cierre por borrador ya están integrados en `src/purchaseFlowService.ts`.
3. Añadir respaldo/limpieza periódica de `uploads/` y servir los adjuntos fuera de estáticos públicos.
4. Monitorear `previousCleanup: cleanup-failed` y los conflictos 409 de importación para detectar fallos operativos.
5. Ampliar la observabilidad de revisiones (métricas de confirmadas, expiradas y fallidas) sin registrar tokens ni credenciales.

## 10. Archivos principales

- `src/attachments/index.ts`, `storage.ts`, `validation.ts`
- `src/imports/detect.ts`, `csv.ts`, `xlsx.ts`, `pdf.ts`, `image.ts`, `ocr.ts`, `extract.ts`, `review.ts`, `persistence.ts`, `router.ts`
- `src/app.ts` (solo imports y dos mounts)
- `src/server.ts` (escucha solo en `127.0.0.1` mientras no haya autenticación)
- `tests/attachments.test.ts`, `tests/attachmentsConcurrency.test.ts`, `tests/imports.test.ts`, `tests/importsOcr.test.ts`, `tests/importsFlow.test.ts`, `tests/backendE2E.test.ts`, `tests/helpers/files.ts`
- `package.json`, `package-lock.json`
- `README.md`, este informe

Los cambios se consolidaron en un commit local de la rama aislada; no se hizo push ni despliegue. Las pruebas y la base de humo quedaron limpias; `uploads/` se eliminó tras las pruebas.



