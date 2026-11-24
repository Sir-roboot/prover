// Página autocontenida de revisión. El HTML es estático; los datos se insertan con DOM/textContent.

import { REVIEW_STYLES } from './reviewStyles';
import { REVIEW_SCRIPT } from './reviewScript';

const REVIEW_LAYOUT = `
  <header>
    <h1>Importar cotización con revisión editable</h1>
    <p>El archivo se procesa localmente. La extracción es un <strong>borrador</strong>: no se guardan ofertas ni se crean productos.
    Revise cada fila, asigne proveedor y producto, capture los datos y confirme. Las filas no confirmadas se omiten y se reportan.</p>
    <p class="muted">Límite: 5 MB. Formatos: CSV, XLSX, PDF (texto o escaneado), JPG y PNG. OCR local para imágenes y PDF escaneado (español e inglés).</p>
  </header>

  <section id="upload">
    <h2>1. Analizar archivo</h2>
    <div class="row-actions">
      <input type="file" id="file" accept=".csv,.xlsx,.pdf,.jpg,.jpeg,.png">
      <label><input type="checkbox" id="noOcr"> Desactivar OCR (captura manual)</label>
      <button id="inspectBtn" type="button">Analizar</button>
    </div>
    <p class="status" id="status" role="status"></p>
  </section>

  <section id="summary" hidden>
    <h2>2. Extracción</h2>
    <div id="summaryBody"></div>
  </section>

  <section id="rowsSection" hidden>
    <h2>3. Revisión editable</h2>
    <p class="muted">Las celdas extraídas son referencia. Los campos mapeados (proveedor, producto, cantidades y costos) son los que se confirman.
    Un producto nuevo solo se crea si marca su casilla; si no, la fila se omite.</p>
    <div class="table-wrap">
      <table id="rowsTable">
        <thead>
          <tr>
            <th>Incluir</th><th>Celdas extraídas</th><th>Proveedor ID</th><th>Producto ID</th>
            <th>Producto nuevo</th><th>Unidad</th><th>Departamento ID</th><th>Crear producto</th>
            <th>Cantidad</th><th>Costo unitario</th><th>Entrega (días)</th><th>Pago</th><th>Canal</th><th>Cargo extra</th><th>Nota</th>
          </tr>
        </thead>
        <tbody></tbody>
      </table>
    </div>
  </section>

  <section id="confirmSection" hidden>
    <h2>4. Confirmación humana</h2>
    <div class="row-actions">
      <label>ID de solicitud <input type="text" id="requestId" placeholder="ObjectId de la solicitud" size="30"></label>
      <label>Fecha de carga confirmada <input type="datetime-local" id="uploadedAt"></label>
      <button id="confirmBtn" type="button">Confirmar revisión</button>
    </div>
    <p class="status" id="confirmStatus" role="status"></p>
    <pre id="result" hidden></pre>
  </section>
`;

export function reviewPageHtml(): string {
  return `<!doctype html>
<html lang="es">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:">
  <title>PROVEr · Importar cotización</title>
  <style>${REVIEW_STYLES}</style>
</head>
<body>
${REVIEW_LAYOUT}
<script>${REVIEW_SCRIPT}</script>
</body>
</html>`;
}
