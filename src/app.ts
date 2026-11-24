import express from 'express';
import { errorHandler } from './http';
import { requestGuard } from './requestGuard';
import supplierRoutes from './supplierRoutes';
import departmentRoutes from './departmentRoutes';
import productRoutes from './productRoutes';
import priceHistoryRouter from './priceHistory';
import quoteRequestRoutes from './quoteRequestRoutes';
import purchaseFlowRoutes from './purchaseFlowRoutes';
// Rutas propias de esta rama (adjuntos e importación). Se conservan junto con
// la modularización de proveedores, departamentos, productos y solicitudes.
import attachmentsRouter from './attachments';
import importsRouter from './imports/router';

const app = express();
// Antes de parsear cuerpos: solo acepta Host loopback/configurado y rechaza
// orígenes web ajenos. No sustituye autenticación; ver docs de mitigación.
app.use(requestGuard());
// Las revisiones de importación pueden incluir varias filas; 1 MB es suficiente
// para el JSON revisado y evita el límite por defecto de 100 KB.
app.use(express.json({ limit: '1mb' }));

app.get('/api/health', (_req, res) => res.json({ status: 'ok' }));

// Rutas y controladores separados por recurso; los servicios de negocio se
// reutilizan desde cada controlador y conservan los contratos HTTP anteriores.
app.use('/api/suppliers', supplierRoutes);
app.use('/api/departments', departmentRoutes);
app.use('/api/products', productRoutes);

app.use('/api/quotes', attachmentsRouter);
app.use('/api/imports', importsRouter);
app.use('/api/products', priceHistoryRouter);
app.use('/api/quote-requests', purchaseFlowRoutes);
app.use('/api/quote-requests', quoteRequestRoutes);

app.use(errorHandler);

export default app;
