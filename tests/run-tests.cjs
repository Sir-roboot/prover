// Expande los archivos de prueba sin depender de la expansión de comodines del shell.
const { readdirSync } = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const tests = readdirSync(__dirname)
  .filter(name => name.endsWith('.test.ts'))
  .sort()
  .map(name => path.join(__dirname, name));
if (tests.length === 0) throw new Error('No se encontraron archivos de prueba');
const result = spawnSync(process.execPath, ['--import', 'tsx', '--test', ...tests], { stdio: 'inherit' });
if (result.error) throw result.error;
process.exit(result.status ?? 1);
