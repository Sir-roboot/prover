// Página autocontenida de revisión. El HTML es estático; los datos se insertan con DOM/textContent.

import { REVIEW_STYLES } from './reviewStyles';
import { REVIEW_SCRIPT } from './reviewScript';

const REVIEW_LAYOUT = `
  <header>
    <h1>Importar cotización con revisión editable</h1>
    <p>El archivo se procesa localmente. Al analizarlo, el <strong>servidor registra la fecha real de carga</strong> y la asocia a un identificador de revisión.
    La extracción es un borrador: no se guardan ofertas ni se crean productos hasta que una persona confirme.</p>
    <p>Revise y edite cada fila, asocie proveedor y producto existentes, capture cantidades, costos y condiciones. Las filas no confirmadas se omiten y se reportan.
    Un producto nuevo solo se crea si marca explícitamente su casilla; si no, la fila se omite sin inventar departamento ni precio.</p>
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
    <h2>2. Extracción y revisión registrada</h2>
    <div id="summaryBody"></div>
  </section>

  <section id="rowsSection" hidden>
    <h2>3. Revisión editable</h2>
    <p class="muted">Las celdas extraídas son referencia. Los campos mapeados son los que se confirman. Para omitir un producto nuevo que no quiera incorporar,
    deje la fila incluida con <em>Crear producto</em> desmarcado: se reportará como omitida. El servidor no infiere precios ni departamentos.</p>
    <div class="table-wrap">
      <table id="rowsTable">
        <thead>
          <tr>
            <th>Incluir</th><th>Celdas extraídas</th><th>Proveedor existente</th><th>Producto existente o nuevo</th>
            <th>Nombre producto nuevo</th><th>Unidad</th><th>Departamento</th><th>Crear producto</th>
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
      <label>Solicitud de compra
        <input type="text" id="requestId" list="requestOptions" placeholder="Seleccione o pegue el ID de la solicitud" size="34">
        <datalist id="requestOptions"></datalist>
      </label>
      <span class="pill">Fecha real de carga registrada por el servidor: <strong id="uploadedAtLabel">—</strong></span>
      <span class="pill">Revisión: <strong id="revisionLabel">—</strong></span>
      <button id="confirmBtn" type="button">Confirmar y guardar ofertas</button>
    </div>
    <p class="muted">La confirmación guarda todas las ofertas de la revisión en una sola transacción. No cierra la solicitud ni cambia una orden en borrador.</p>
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
