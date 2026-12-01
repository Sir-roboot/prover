const crypto = require('node:crypto');
const mongoose = require('mongoose');
const request = require('supertest');
const app = require('../dist/app').default;
const { Department, Product, Quote, QuoteRequest, Supplier } = require('../dist/models');

// Cada ejecución usa una base propia, incluso si se proporciona una URI alternativa.
const databaseName = `prover_test_jest_${crypto.randomBytes(8).toString('hex')}`;
function testUri() {
  const raw = process.env.PROVER_TEST_MONGODB_URI?.trim()
    || process.env.PROVER_TEST_MONGODB?.trim()
    || 'mongodb://127.0.0.1:27017';
  if (!/^mongodb(\+srv)?:\/\//i.test(raw)) throw new Error('URI de MongoDB de pruebas inválida');
  const queryIndex = raw.indexOf('?');
  const base = queryIndex < 0 ? raw : raw.slice(0, queryIndex);
  const query = queryIndex < 0 ? '' : raw.slice(queryIndex);
  const pathIndex = base.indexOf('/', base.indexOf('://') + 3);
  return `${pathIndex < 0 ? base : base.slice(0, pathIndex)}/${databaseName}${query}`;
}

beforeAll(async () => {
  await mongoose.connect(testUri(), { serverSelectionTimeoutMS: 5000 });
  const hello = await mongoose.connection.db.admin().command({ hello: 1 });
  if (!hello.setName && hello.msg !== 'isdbgrid') {
    throw new Error('Las pruebas requieren MongoDB con replica set o mongos');
  }
});

afterAll(async () => {
  if (mongoose.connection.readyState === 1 && mongoose.connection.name === databaseName
    && /^prover_test_jest_[a-f0-9]{16}$/.test(databaseName)) {
    await mongoose.connection.dropDatabase();
  }
  await mongoose.disconnect();
});

async function seedScenario(prices = [10, 10]) {
  const token = crypto.randomBytes(6).toString('hex');
  const department = await Department.create({
    name: `Departamento ${token}`, pricing: { method: 'markup', rate: 0.1, taxes: [] },
  });
  const product = await Product.create({ name: `Producto ${token}`, unit: 'pieza', departmentId: department._id });
  const quoteRequest = await QuoteRequest.create({
    title: `Solicitud ${token}`, items: [{ productId: product._id, quantity: 10 }],
  });
  const quotes = [];
  for (const [index, unitCost] of prices.entries()) {
    const supplier = await Supplier.create({ name: `Proveedor ${index} ${token}`, contact: `p${index}@example.com`, channel: 'correo' });
    const quote = await Quote.create({
      requestId: quoteRequest._id, supplierId: supplier._id,
      items: [{ productId: product._id, quantity: 10, unitCost }],
      extraCharges: 0, deliveryDays: 1, paymentTerms: 'Contado', sourceChannel: 'correo', total: unitCost * 10,
    });
    quotes.push({ id: quote.id, supplierId: supplier.id });
  }
  return { quoteRequest, product, quotes };
}

const selectQuote = (requestId, quoteId) => request(app)
  .post(`/api/quote-requests/${requestId}/selection`).send({ quoteId });

test('selección manual de una oferta empatada cierra y persiste la elección', async () => {
  const { quoteRequest, quotes } = await seedScenario();
  const response = await selectQuote(quoteRequest.id, quotes[1].id);
  expect(response.status).toBe(200);
  expect(response.body).toMatchObject({ status: 'closed', selectedQuoteId: quotes[1].id });
  const stored = await QuoteRequest.findById(quoteRequest.id).lean();
  expect(stored.status).toBe('closed');
  expect(String(stored.selectedQuoteId)).toBe(quotes[1].id);
});

test('un ID inválido devuelve 400 y una solicitud inexistente devuelve 404', async () => {
  const { quotes } = await seedScenario();
  expect((await selectQuote('id-invalido', quotes[0].id)).status).toBe(400);
  expect((await selectQuote(new mongoose.Types.ObjectId().toHexString(), quotes[0].id)).status).toBe(404);
});

test('una oferta ajena devuelve 409 y conserva la solicitud abierta', async () => {
  const first = await seedScenario();
  const other = await seedScenario();
  const response = await selectQuote(first.quoteRequest.id, other.quotes[0].id);
  expect(response.status).toBe(409);
  const stored = await QuoteRequest.findById(first.quoteRequest.id).lean();
  expect(stored.status).toBe('open');
  expect(stored.selectedQuoteId).toBeUndefined();
});

test('dos elecciones simultáneas producen un solo cierre persistido', async () => {
  const { quoteRequest, quotes } = await seedScenario();
  const responses = await Promise.all(quotes.map(quote => selectQuote(quoteRequest.id, quote.id)));
  expect(responses.map(response => response.status).sort()).toEqual([200, 409]);
  const stored = await QuoteRequest.findById(quoteRequest.id).lean();
  expect(stored.status).toBe('closed');
  expect(quotes.map(quote => quote.id)).toContain(String(stored.selectedQuoteId));
});

test('después del cierre no se guarda una oferta nueva', async () => {
  const { quoteRequest, product, quotes } = await seedScenario();
  expect((await selectQuote(quoteRequest.id, quotes[0].id)).status).toBe(200);
  const countBefore = await Quote.countDocuments({ requestId: quoteRequest._id });
  const response = await request(app).post(`/api/quote-requests/${quoteRequest.id}/quotes`).send({
    supplierId: quotes[0].supplierId, items: [{ productId: product.id, quantity: 10, unitCost: 8 }],
    extraCharges: 0, deliveryDays: 1, paymentTerms: 'Contado', sourceChannel: 'correo',
  });
  expect(response.status).toBe(409);
  expect(await Quote.countDocuments({ requestId: quoteRequest._id })).toBe(countBefore);
});

test('reabrir y cambiar la elección conserva el historial', async () => {
  const { quoteRequest, quotes } = await seedScenario();
  expect((await selectQuote(quoteRequest.id, quotes[0].id)).status).toBe(200);
  expect((await request(app).post(`/api/quote-requests/${quoteRequest.id}/reopen`)).status).toBe(200);
  expect((await selectQuote(quoteRequest.id, quotes[1].id)).status).toBe(200);
  const stored = await QuoteRequest.findById(quoteRequest.id).lean();
  expect(String(stored.selectedQuoteId)).toBe(quotes[1].id);
  expect(stored.decisionHistory.map(event => event.action)).toEqual(['selected', 'reopened', 'selected']);
});
