# Evidencia E2 de integración — backend PROVEr

## 1. Alcance y fecha

- **Captura HTTP real:** `2026-11-24T18:47:07.371Z` (24/11/2026, 12:47 en horario local).
- **Paginado de las capturas:** `2026-11-24T18:55:24.697Z`.
- **Objetivo:** demostrar con solicitudes y respuestas HTTP realmente ejecutadas las correcciones y flujos principales del backend para el reporte E2: comparación con ofertas parciales y empate, compra dividida/parcial, cierre, rechazo de oferta tras cierre, historial de precios, importación asistida, adjuntos y errores 400/404/409.
- **Alcance:** solo backend. No se agregó ni modificó frontend, no se publicó nada y no se cambió configuración global. El PDF final del reporte se generará en una tarea posterior con su hash definitivo.

## 2. Entorno verificado

| Elemento | Valor |
| --- | --- |
| Servidor | `dist/server.js` iniciado por el script, `HOST=127.0.0.1`, `PORT=3326` |
| URL usada | `http://127.0.0.1:3326` |
| Base temporal | `prover_e2_evidencia_20261124_9d53b6` |
| MongoDB | `mongodb://127.0.0.1:27018/?directConnection=true` (réplica aislada `rsProverE2`) |
| Directorio de adjuntos | `%TEMP%\prover-e2-evidence-9d53b6` (dedicado y eliminado al terminar) |
| Node.js | `v20.20.0` (`win32 x64`) |
| Navegador de capturas | Microsoft Edge + Playwright Core ya instalados en el espacio de trabajo |
| Datos | Ficticios. Sin credenciales, datos personales ni datos de producción |
| Resultado global del JSON | `status: "passed"`, 35 intercambios, 0 validaciones fallidas |
| Limpieza | Base `dropped: true`, `remainingMatches: []`; directorio de adjuntos `removed: true` |

El servidor fue iniciado y detenido por el script con variables de entorno de proceso. No se leyó ni escribió `.env` y no se modificó ninguna configuración global.

## 3. Artefactos y hashes

| Artefacto | Ruta | SHA-256 |
| --- | --- | --- |
| Evidencia JSON completa (35 intercambios) | `docs/entregable_2_integracion/evidencia_2026-11-24_1246/capturas_e2_integracion_2026-11-24.json` | `d8789c6a463e8973a375a63f9139cd08d5c90b34924b71425148d688fef5f376` |
| Manifiesto de páginas | `docs/entregable_2_integracion/evidencia_2026-11-24_1246/paginas/manifiesto_paginas.json` | `78da27480fc8ee7b0d6801d11a6d6d46e2c6419e09a56cf31e4edb03777744cd` |
| Script de captura y paginado | `examples/capture-e2-integracion.cjs` | `ba28cfd2fcb1013526d64e9f3db3f0c48d01cc0b119a9c7d0f32c10b1e0a9243` |
| Índice paginado | `.../paginas/00_indice_intercambios.png` | `41cd09f3bd160f63663cb436c266acfb29297e7f08aeee69a42adb479d2d1ba6` |

- **JSON de evidencia:** 217,004 bytes; contiene los 35 registros completos (petición y respuesta, encabezados y cuerpos), la lectura directa de la base antes de eliminarla (`persistence`) y el registro de limpieza (`cleanup`).
- **Capturas originales de página completa:** 18 PNG en la raíz de `evidencia_2026-11-24_1246/` (índice + 17 intercambios). Se conservan sin sobrescribir. Cinco superan el límite de 8192 px de alto y por eso no deben abrirse con herramientas de visión: `01_comparacion_parciales_empate.png`, `02_borrador_compra_dividida.png`, `03_borrador_persistido.png`, `04_cierre_pedidos.png` y `16_reapertura_historial.png`. El manifiesto las inventaría en `legacyFullPageImages` con `exceedsVisionLimit: true`.
- **Capturas legibles paginadas:** 43 PNG en `paginas/` (42 páginas de detalle + índice), 6.08 MB en total, ancho 1500 px y **alto máximo 2650 px**. Ninguna supera 8192 px. Cada página incluye fecha, etiqueta, descripción, número de página y base temporal; el pie identifica el JSON fuente.
- **Contenido completo:** el paginador reconstruye cada intercambio por bloques de línea medidos en el DOM, nunca corta una línea y compara la concatenación de las líneas renderizadas contra el texto original. El manifiesto registra `contenidoCompleto: true` y `binariosCompletos: true` para los 17 intercambios capturados en imagen.

> **Nota de trazabilidad del script.** El JSON registra el SHA-256 del script en el momento de la captura HTTP: `8a83621c6c94c9eb8eccf24a9cf318429bdd728cffa04aaf1c54ec1866eae911`. Después se añadió al mismo script el render paginado y el modo `--render-only`, sin alterar la captura HTTP ni el JSON. El manifiesto conserva ese valor histórico en `captureScriptSha256RecordedInSource` y registra el SHA-256 actual del script. El JSON no fue reescrito: su fecha de modificación sigue siendo la de la captura.

## 4. Cobertura HTTP realmente ejecutada

| Flujo | Intercambios y resultado |
| --- | --- |
| Comparación con ofertas parciales y empate | `GET /api/quote-requests/:id/comparison` (200). Tres ofertas parciales para el producto A; ninguna cubre sola las 10 unidades. `lowestPriceByProduct` muestra todas las ofertas vigentes por costo anunciado, con **empate real 30 entre Alfa y Beta**; no se declara un ganador por subtotal cuando las coberturas son parciales. Los históricos quedan separados. |
| Compra dividida y parcial | `PUT /api/quote-requests/:id/draft` (200) guarda selecciones de Alfa (2 partidas, 6 + 4 unidades) y Beta (5 unidades), con lote y cargos. `GET .../draft` (200) verifica persistencia, totales y `history`. |
| Cierre de compra | `POST .../draft/close` (200) genera **dos pedidos**, uno por proveedor: Alfa 216 y Beta 120, estados `prepared`, `canClose: false` e historial `orders-prepared`/`closed`. `GET .../orders` (200) confirma pedidos, líneas, subtotal, cargos y total. |
| Rechazo de oferta tras cierre | `POST .../offers` (409, `"La solicitud está cerrada"`) no inserta la cotización. Un segundo `POST .../draft/close` también responde 409 sin duplicar pedidos. |
| Reapertura e historial | `POST .../draft/reopen` (200) devuelve la solicitud a abierto y marca los dos pedidos como `superseded` sin borrarlos; `GET .../orders` (200) los conserva como históricos con `supersededAt`. |
| Historial de precios | `GET /api/products/:id/price-history` (200) incluye ofertas manuales e importadas, con fecha de carga del servidor y origen del precio. |
| Importación asistida | `POST /api/imports/inspect` (multipart CSV, 200) valida contenido, conserva el archivo original con SHA-256 y devuelve borrador editable sin persistir ofertas ni modificar catálogo. `POST /api/imports/confirm` (200) guarda la oferta revisada y asocia la evidencia en la misma transacción. `GET /api/imports/evidence/:id/attachment` (200) descarga el CSV original. |
| Adjuntos de cotización | `POST /api/quotes/:id/attachment` (multipart PDF, 200) valida bytes reales y guarda el archivo; `GET /api/quotes/:id/attachment` (200) lo descarga con su SHA-256. |
| Errores solicitados | 400: cantidad ofrecida inválida (`POST .../offers`). 404: solicitud inexistente (`GET /api/quote-requests/:id/comparison`) y oferta sin adjunto (`GET /api/quotes/:id/attachment`). 409: cierre sin partidas seleccionadas, rechazo de oferta tras cierre y segundo cierre. |

Distribución de estados HTTP del JSON: **200: 16, 201: 13, 400: 1, 404: 2, 409: 3**. Métodos: GET 11, POST 22, PUT 2. Validaciones fallidas: **0**.

## 5. Páginas legibles generadas

| # | Intercambio | Páginas | Archivos |
| --- | --- | --- | --- |
| 16 | Comparación con ofertas parciales y empate | 5 | `01_comparacion_parciales_empate_p01..p05.png` |
| 19 | Guardar borrador con compra dividida y parcial | 5 | `02_borrador_compra_dividida_p01..p05.png` |
| 20 | Consultar borrador persistido antes del cierre | 5 | `03_borrador_persistido_p01..p05.png` |
| 21 | Cerrar compra dividida y parcial | 6 | `04_cierre_pedidos_p01..p06.png` |
| 22 | Consultar pedidos persistidos | 1 | `05_pedidos_persistidos_p01.png` |
| 23 | Rechazo de oferta tras cierre | 1 | `06_rechazo_oferta_tras_cierre_409_p01.png` |
| 35 | Historial de precios con ofertas manuales e importadas | 2 | `07_historial_precios_p01..p02.png` |
| 29 | Inspeccionar importación CSV ficticia | 2 | `08_importacion_inspeccion_p01..p02.png` |
| 30 | Confirmar importación con revisión humana | 2 | `09_importacion_confirmacion_p01..p02.png` |
| 31 | Descargar adjunto de importación | 1 | `10_adjunto_importacion_p01.png` |
| 32 | Subir adjunto PDF real a una oferta | 1 | `11_adjunto_pdf_subida_p01.png` |
| 33 | Descargar adjunto PDF subido | 1 | `12_adjunto_pdf_descarga_p01.png` |
| 17 | Error 400 · cantidad ofrecida inválida | 1 | `13_error_400_p01.png` |
| 18 | Error 404 · solicitud inexistente | 1 | `14_error_404_p01.png` |
| 28 | Error 409 · cierre sin partidas seleccionadas | 1 | `15_error_409_cierre_vacio_p01.png` |
| 25 | Reabrir solicitud y conservar pedidos históricos | 6 | `16_reapertura_historial_p01..p06.png` |
| 34 | Error 404 · oferta sin adjunto | 1 | `17_error_404_adjunto_p01.png` |

El índice de las 35 solicitudes está en `paginas/00_indice_intercambios.png`. Los archivos y sus dimensiones, tamaños y hashes están en `paginas/manifiesto_paginas.json`.

## 6. Reproducción

Requisitos: MongoDB de pruebas aislado en `mongodb://127.0.0.1:27018/?directConnection=true`, Edge y Playwright ya disponibles, y `dist/` compilado.

```powershell
# 1. Compilar el backend
node node_modules/typescript/bin/tsc

# 2. Capturar contra una base temporal nueva (nunca reutilizar una existente)
$sufijo = '20261124_' + ([guid]::NewGuid().ToString('N').Substring(0, 6))
$env:PROVER_EVIDENCE_MANAGE_SERVER = '1'
$env:PROVER_EVIDENCE_PORT = '3326'
$env:PROVER_EVIDENCE_DATABASE = "prover_e2_evidencia_$sufijo"
$env:PROVER_EVIDENCE_MONGODB = 'mongodb://127.0.0.1:27018'
$env:PROVER_EVIDENCE_UPLOAD_DIR = Join-Path $env:TEMP "prover-e2-evidence-$sufijo"
node examples/capture-e2-integracion.cjs "docs/entregable_2_integracion/evidencia_2026-11-24_<nueva>/capturas_e2_integracion_2026-11-24.json"

# 3. Paginar sin nueva actividad HTTP ni tocar el JSON (opcional si el paso 2 ya pagina)
node examples/capture-e2-integracion.cjs "docs/entregable_2_integracion/evidencia_2026-11-24_<nueva>/capturas_e2_integracion_2026-11-24.json" --render-only
```

El script arranca `dist/server.js` en `127.0.0.1:3326`, espera `/api/health`, ejecuta los 35 intercambios, detiene el servidor, lee y elimina la base temporal, elimina el directorio de adjuntos dedicado y escribe el JSON y las imágenes. Si la base no se puede eliminar, termina con error y deja constancia. Para conservar evidencia histórica, usar siempre un directorio de salida nuevo; no sobrescribir carpetas anteriores.

Verificación de que ninguna imagen excede el límite de 8192 px:

```powershell
node -e "const fs=require('fs'),path=require('path');const {imageSize}=require('image-size');const d='docs/entregable_2_integracion/evidencia_2026-11-24_1246/paginas';for(const f of fs.readdirSync(d).filter(x=>x.endsWith('.png'))){const s=imageSize(fs.readFileSync(path.join(d,f)));if(s.height>8192||s.width>8192)throw new Error(f);}console.log('todas las páginas son legibles')"
```

## 7. Pruebas ejecutadas

- `node node_modules/typescript/bin/tsc --noEmit`: **sin errores**.
- Captura real: **35 intercambios HTTP, 0 validaciones fallidas**, base temporal eliminada (`dropped: true`) y adjuntos temporales eliminados.
- Paginado: **42 páginas de detalle + índice**, alto máximo **2650 px**, `contenidoCompleto: true`, `binariosCompletos: true`.
- Suite backend contra MongoDB aislado 27018: **179 tests, 179 pass, 0 fail, 0 skipped, 0 cancelled** (`node tests/run-tests.cjs` con `PROVER_TEST_MONGODB_URI=mongodb://127.0.0.1:27018/?directConnection=true`; duración 61.2 s). MongoDB real y OCR real se ejecutaron; ninguna prueba quedó omitida.

## 8. Limitaciones y notas de honestidad

- El modo `--render-only` **no ejecutó HTTP ni abrió MongoDB**: solo leyó el JSON ya capturado y generó las páginas. El JSON conserva su hash y su fecha original.
- Las cinco capturas originales de más de 8192 px **no se borraron ni se sobrescribieron**; siguen en la raíz de la carpeta de evidencia y el manifiesto las marca como históricas/no legibles de una sola vez.
- No se usaron credenciales, datos personales ni datos de producción. Todos los proveedores, productos, departamentos y solicitudes son ficticios.
- No se publicó nada, no se cambió configuración global y no se agregó frontend. El PDF final y su hash quedan para la tarea posterior.
- Si una validación hubiera fallado, el script habría escrito `status: "failed"` con el error y habría terminado con código distinto de cero; en esta ejecución todas las validaciones pasaron.


