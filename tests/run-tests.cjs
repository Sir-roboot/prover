// Expande los archivos de prueba sin depender de la expansión de comodines del shell.
const { readdirSync } = require('node:fs');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const tests = readdirSync(__dirname)
  .filter(name => name.endsWith('.test.ts'))
  .sort()
  .map(name => path.join(__dirname, name));
if (tests.length === 0) throw new Error('No se encontraron archivos de prueba');

// La evidencia de importación se escribe en un directorio temporal propio para
// no dejar `uploads/` en el repositorio. Cada prueba que necesita un directorio
// propio lo crea también con mkdtemp.
const uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prover-test-uploads-'));
let result;
try {
  result = spawnSync(process.execPath, ['--import', 'tsx', '--test', ...tests], {
    stdio: 'inherit',
    env: { ...process.env, PROVER_UPLOAD_DIR: uploadDir },
  });
} finally {
  if (path.basename(uploadDir).startsWith('prover-test-uploads-')) {
    fs.rmSync(uploadDir, { recursive: true, force: true });
  }
}
if (result.error) throw result.error;
process.exit(result.status ?? 1);
