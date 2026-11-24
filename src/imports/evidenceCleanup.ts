// Limpieza manual de evidencia de importación. No se expone por HTTP porque el
// servicio aún no tiene autenticación.
//
// Uso:
//   npx tsx src/imports/evidenceCleanup.ts --dry-run
//   npx tsx src/imports/evidenceCleanup.ts
//
// Requiere MONGODB_URI y, si aplica, PROVER_UPLOAD_DIR. El comando es idempotente:
// se puede ejecutar periódicamente (cron) sin borrar archivos referenciados.

import 'dotenv/config';
import mongoose from 'mongoose';
import { cleanupImportEvidence, sweepOrphanEvidenceFiles } from './evidence';

const main = async () => {
  const uri = process.env.MONGODB_URI?.trim() || 'mongodb://127.0.0.1:27017/prover';
  const dryRun = process.argv.includes('--dry-run');
  await mongoose.connect(uri);
  try {
    const evidence = await cleanupImportEvidence({ dryRun });
    const orphans = await sweepOrphanEvidenceFiles({ dryRun });
    console.log(JSON.stringify({ dryRun, evidence, orphans }, null, 2));
  } finally {
    await mongoose.disconnect();
  }
};

main().catch(error => {
  console.error('La limpieza de evidencia falló:', error);
  process.exitCode = 1;
});
