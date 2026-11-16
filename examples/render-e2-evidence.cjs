// Renderiza capturas de los intercambios reales generados por capture-e2.cjs.
// Usa la instalación de Playwright ya disponible en el espacio de trabajo.
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('../../.v6_capture_tools/node_modules/playwright-core');

const input = process.argv[2];
if (!input) throw new Error('Uso: node examples/render-e2-evidence.cjs <archivo de evidencia JSON>');
const evidence = JSON.parse(fs.readFileSync(input, 'utf8'));
const outputDir = path.dirname(input);
const wanted = [
  ['Consultar historial de costos', '01_historial.png'],
  ['Rechazar cotización de otra solicitud', '02_error_409.png'],
  ['Seleccionar manualmente la oferta B', '03_seleccion.png'],
  ['Consultar decisión persistida', '04_persistencia.png'],
  ['Reabrir solicitud', '05_reapertura.png'],
  ['Cambiar selección a la oferta A', '06_cambio.png'],
  ['Rechazar partida vacía', '07_error_400.png'],
  ['Comparar ofertas empatadas', '08_comparacion.png'],
];
const escape = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

async function main() {
  const browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true, args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 900 }, deviceScaleFactor: 1 });
    for (const [label, filename] of wanted) {
      const record = evidence.records.find(item => item.label === label);
      if (!record) throw new Error(`Falta el intercambio: ${label}`);
      const requestText = `${record.request.method} ${record.request.endpoint}\n\n${record.request.body === null ? '(sin cuerpo)' : JSON.stringify(record.request.body, null, 2)}`;
      const responseText = `HTTP ${record.response.status}\n\n${JSON.stringify(record.response.body, null, ['Consultar historial de costos', 'Comparar ofertas empatadas'].includes(label) ? 0 : 2)}`;
      const html = `<!doctype html><html lang="es"><meta charset="utf-8"><style>
        * { box-sizing: border-box; } body { margin: 0; padding: 32px; font-family: Arial, sans-serif; color: #18343a; background: #eff6f4; }
        main { max-width: 1120px; margin: auto; background: white; border: 1px solid #cbded9; border-radius: 12px; padding: 28px; }
        h1 { margin: 0 0 10px; font-size: 28px; } p { margin: 0 0 20px; color: #4f6567; font-size: 16px; }
        h2 { margin: 22px 0 10px; font-size: 19px; } pre { white-space: pre-wrap; overflow-wrap: anywhere; margin: 0; padding: 18px; border-radius: 8px; background: #142c32; color: #effaf6; font: 16px/1.4 Consolas, monospace; }
      </style><main><h1>${escape(label)}</h1><p>Intercambio HTTP real capturado con Supertest y MongoDB local · datos de ejemplo · ${escape(evidence.capturedAt)} UTC</p><h2>Petición</h2><pre>${escape(requestText)}</pre><h2>Respuesta</h2><pre>${escape(responseText)}</pre></main></html>`;
      await page.setContent(html, { waitUntil: 'load' });
      await page.screenshot({ path: path.join(outputDir, filename), fullPage: true });
    }
    console.log(`Capturas generadas: ${wanted.length}`);
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
