import 'dotenv/config';
import mongoose from 'mongoose';
import app from './app';

const port = Number(process.env.PORT ?? 3000);
const uri = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017/prover';

// Sin autenticación no se debe escuchar en todas las interfaces.
// El servicio queda disponible solo desde la misma máquina.
mongoose.connect(uri).then(() => {
  app.listen(port, '127.0.0.1', () => console.log(`PROVEr (solo local): http://127.0.0.1:${port}`));
}).catch(error => {
  console.error('No se pudo conectar a MongoDB:', error);
  process.exitCode = 1;
});
