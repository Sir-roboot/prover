import 'dotenv/config';
import mongoose from 'mongoose';
import app from './app';
import { isLoopbackHost, listenHost } from './config';

const port = Number(process.env.PORT ?? 3000);
const uri = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017/prover';
const host = listenHost();

const supportsTransactions = async () => {
  const hello = await mongoose.connection.db?.admin().command({ hello: 1 }) as { setName?: string; msg?: string } | undefined;
  return Boolean(hello?.setName) || hello?.msg === 'isdbgrid';
};

mongoose.connect(uri).then(async () => {
  // El alta de ofertas usa transacciones para coordinarse con el cierre.
  // Falla rápido si MongoDB es standalone, en lugar de aceptar ofertas sin garantías.
  if (!await supportsTransactions()) {
    console.error('MongoDB debe ejecutarse como replica set (o mongos) para soportar transacciones. Revisa README y docker-compose.');
    await mongoose.disconnect();
    process.exitCode = 1;
    return;
  }
  // Sin autenticación no se debe escuchar en todas las interfaces. `listenHost`
  // usa 127.0.0.1 por defecto; un HOST no loopback se advierte explícitamente.
  if (!isLoopbackHost(host)) {
    console.warn(`PROVEr: escuchando en ${host}. Sin autenticación la API no debe exponerse fuera de localhost; define HOST solo en un entorno controlado.`);
  }
  app.listen(port, host, () => console.log(`PROVEr: http://${host}:${port}`));
}).catch(error => {
  console.error('No se pudo conectar a MongoDB:', error);
  process.exitCode = 1;
});
