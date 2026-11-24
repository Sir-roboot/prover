import mongoose from 'mongoose';

const defaultBase = 'mongodb://127.0.0.1:27017';

/**
 * Devuelve una URI con el nombre de base de pruebas indicado.
 *
 * - `PROVER_TEST_MONGODB_URI` permite una URI completa (réplica aislada,
 *   autenticación, `directConnection=true`, etc.). La base siempre se reemplaza
 *   por el nombre único de la prueba para no tocar datos ajenos.
 * - `PROVER_TEST_MONGODB` conserva el comportamiento anterior: base sin nombre
 *   de base de datos, al que se le agrega el nombre único.
 *
 * No se registra la URI para no exponer credenciales.
 */
export const testMongoUri = (databaseName: string) => {
  const complete = process.env.PROVER_TEST_MONGODB_URI?.trim();
  const raw = complete || (process.env.PROVER_TEST_MONGODB?.trim() || defaultBase);
  if (!/^mongodb(\+srv)?:\/\//i.test(raw)) {
    throw new Error('La URI de pruebas debe iniciar con mongodb:// o mongodb+srv://');
  }

  const queryIndex = raw.indexOf('?');
  const withoutQuery = queryIndex === -1 ? raw : raw.slice(0, queryIndex);
  const query = queryIndex === -1 ? '' : raw.slice(queryIndex);
  const schemeEnd = withoutQuery.indexOf('://') + 3;
  const pathIndex = withoutQuery.indexOf('/', schemeEnd);
  const hostPart = pathIndex === -1 ? withoutQuery : withoutQuery.slice(0, pathIndex);

  return `${hostPart}/${databaseName}${query}`;
};

/** MongoDB soporta transacciones en replica set (setName) o mongos (isdbgrid). */
export const supportsTransactions = async () => {
  const hello = await mongoose.connection.db?.admin().command({ hello: 1 }) as { setName?: string; msg?: string } | undefined;
  return Boolean(hello?.setName) || hello?.msg === 'isdbgrid';
};
