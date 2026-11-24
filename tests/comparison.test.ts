import test, { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import app from '../src/app';
import { Quote, QuoteRequest } from '../src/models';

const requestId = '507f1f77bcf86cd799439011';
const productA = '507f1f77bcf86cd799439031';
const productB = '507f1f77bcf86cd799439032';
const supplierOne = '507f1f77bcf86cd799439041';
const supplierTwo = '507f1f77bcf86cd799439042';
const supplierThree = '507f1f77bcf86cd799439043';

const quote = (
  id: string,
  supplierId: string | { _id: string; name: string },
  createdAt: string,
  items: { productId: string; quantity: number; unitCost: number; discount?: unknown }[],
  total: number,
) => ({ _id: id, supplierId, createdAt, items, total });

const requestItems = [
  { productId: productA, quantity: 10 },
  { productId: productB, quantity: 5 },
];

const mockComparison = (
  t: TestContext,
  offers: unknown[],
  items: { productId: string; quantity: number }[] = requestItems,
) => {
  t.mock.method(QuoteRequest, 'findById', (() => Promise.resolve({
    id: requestId,
    title: 'Compra',
    items,
  })) as never);
  t.mock.method(Quote, 'find', (() => ({
    populate: () => ({
      sort: () => Promise.resolve(offers),
    }),
  })) as never);
};

test('no declara un total menor cuando las ofertas vigentes no cubren el mismo conjunto y cantidad', async t => {
  const fullOne = quote('507f1f77bcf86cd799439051', supplierOne, '2026-01-01T00:00:00.000Z', [
    { productId: productA, quantity: 10, unitCost: 100 },
    { productId: productB, quantity: 5, unitCost: 20 },
  ], 1100);
  const fullTwo = quote('507f1f77bcf86cd799439052', supplierTwo, '2026-01-02T00:00:00.000Z', [
    { productId: productA, quantity: 10, unitCost: 100 },
    { productId: productB, quantity: 5, unitCost: 20 },
  ], 1100);
  // Oferta parcial: solo A. Su total de 900 no debe declararse menor global.
  const partial = quote('507f1f77bcf86cd799439053', supplierThree, '2026-01-03T00:00:00.000Z', [
    { productId: productA, quantity: 10, unitCost: 90 },
  ], 900);
  // Histórica de A del mismo proveedor uno; no participa en la comparación vigente.
  const historical = quote('507f1f77bcf86cd799439054', supplierOne, '2025-12-01T00:00:00.000Z', [
    { productId: productA, quantity: 10, unitCost: 50 },
  ], 500);
  mockComparison(t, [fullOne, fullTwo, partial, historical]);

  const response = await request(app).get(`/api/quote-requests/${requestId}/comparison`);
  assert.equal(response.status, 200, response.text);
  assert.deepEqual(response.body.lowestPriceQuoteIds, []);
  assert.equal(response.body.lowestPriceComparison.comparable, false);
  assert.match(response.body.lowestPriceComparison.reason, /mismo conjunto/);

  const byProduct = new Map(response.body.lowestPriceByProduct.map((entry: { productId: string }) => [entry.productId, entry]));
  const a = byProduct.get(productA) as { lowestUnitPrice: number; quoteIds: string[]; historicalOffers: { quoteId: string }[] };
  const b = byProduct.get(productB) as { lowestUnitPrice: number; quoteIds: string[] };
  // A: la oferta parcial sí cubre A y es la más barata; A incluye todas las vigentes.
  assert.equal(a.lowestUnitPrice, 90);
  assert.deepEqual(a.quoteIds, [partial._id]);
  // B: empate completo entre las dos ofertas vigentes que cubren B.
  assert.equal(b.lowestUnitPrice, 20);
  assert.deepEqual(b.quoteIds.sort(), [fullOne._id, fullTwo._id].sort());
  // Histórico separado: el precio 50 no participa ni se declara menor.
  assert.deepEqual(a.historicalOffers.map((offer: { quoteId: string }) => offer.quoteId), [historical._id]);
  assert.equal(response.body.historicalQuotes.some((entry: { _id: string }) => entry._id === historical._id), true);
  assert.equal(response.body.lowestPriceQuoteIds.includes(partial._id), false);
});

test('incluye todos los empates vigentes cuando las ofertas sí son comparables', async t => {
  const first = quote('507f1f77bcf86cd799439061', supplierOne, '2026-02-01T00:00:00.000Z', [
    { productId: productA, quantity: 10, unitCost: 100 },
    { productId: productB, quantity: 5, unitCost: 20 },
  ], 1100);
  const second = quote('507f1f77bcf86cd799439062', supplierTwo, '2026-02-02T00:00:00.000Z', [
    { productId: productA, quantity: 10, unitCost: 100 },
    { productId: productB, quantity: 5, unitCost: 20 },
  ], 1100);
  const historical = quote('507f1f77bcf86cd799439063', supplierOne, '2025-11-01T00:00:00.000Z', [
    { productId: productA, quantity: 10, unitCost: 10 },
    { productId: productB, quantity: 5, unitCost: 1 },
  ], 105);
  mockComparison(t, [first, second, historical]);

  const response = await request(app).get(`/api/quote-requests/${requestId}/comparison`);
  assert.equal(response.status, 200, response.text);
  assert.equal(response.body.lowestPriceComparison.comparable, true);
  assert.deepEqual(response.body.lowestPriceQuoteIds.sort(), [first._id, second._id].sort());
  for (const entry of response.body.lowestPriceByProduct) {
    assert.deepEqual(entry.quoteIds.sort(), [first._id, second._id].sort());
    assert.equal(entry.historicalOffers.length, 1);
  }
  // El histórico de 105 no puede ganar ni inducir una selección automática.
  assert.equal(response.body.lowestPriceQuoteIds.includes(historical._id), false);
  assert.equal(response.body.selectedQuoteId, undefined);
});

test('una oferta reemplazada solo para un producto conserva su vigencia para el otro', async t => {
  // fullOne es más barata en A, pero otra carga posterior del mismo proveedor la
  // reemplaza solo en B. Debe seguir compitiendo por A y quedar fuera de B.
  const fullOne = quote('507f1f77bcf86cd799439071', supplierOne, '2026-03-01T00:00:00.000Z', [
    { productId: productA, quantity: 10, unitCost: 80 },
    { productId: productB, quantity: 5, unitCost: 20 },
  ], 900);
  const fullTwo = quote('507f1f77bcf86cd799439072', supplierTwo, '2026-03-02T00:00:00.000Z', [
    { productId: productA, quantity: 10, unitCost: 90 },
    { productId: productB, quantity: 5, unitCost: 20 },
  ], 1000);
  const newerB = quote('507f1f77bcf86cd799439073', supplierOne, '2026-03-03T00:00:00.000Z', [
    { productId: productB, quantity: 5, unitCost: 10 },
  ], 50);
  mockComparison(t, [fullOne, fullTwo, newerB]);

  const response = await request(app).get(`/api/quote-requests/${requestId}/comparison`);
  assert.equal(response.status, 200, response.text);
  const byProduct = new Map(response.body.lowestPriceByProduct.map((entry: { productId: string }) => [entry.productId, entry]));
  const a = byProduct.get(productA) as { lowestUnitPrice: number; quoteIds: string[] };
  const b = byProduct.get(productB) as { lowestUnitPrice: number; quoteIds: string[] };
  assert.equal(a.lowestUnitPrice, 80);
  assert.deepEqual(a.quoteIds, [fullOne._id]);
  assert.equal(b.lowestUnitPrice, 10);
  assert.deepEqual(b.quoteIds, [newerB._id]);
  // La oferta mixta no es "vigente completa", pero sí aporta su precio de A.
  assert.equal(response.body.currentQuotes.some((entry: { _id: string }) => entry._id === fullOne._id), false);
});

test('ordena todas las ofertas parciales vigentes por costo anunciado, con empate, lotes y reemplazo', async t => {
  const onlyProductA = [{ productId: productA, quantity: 10 }];
  const supplierOneRef = { _id: supplierOne, name: 'Proveedor Uno' };
  const supplierTwoRef = { _id: supplierTwo, name: 'Proveedor Dos' };
  const supplierThreeRef = { _id: supplierThree, name: 'Proveedor Tres' };
  // Oferta anterior del proveedor uno: 20 es más barata, pero fue reemplazada
  // para el mismo proveedor y producto. Solo la nueva (30) puede competir.
  const older = quote('507f1f77bcf86cd799439081', supplierOneRef, '2026-04-01T00:00:00.000Z', [
    { productId: productA, quantity: 3, unitCost: 20 },
  ], 60);
  const newer = quote('507f1f77bcf86cd799439082', supplierOneRef, '2026-04-05T00:00:00.000Z', [
    {
      productId: productA,
      quantity: 6,
      unitCost: 30,
      discount: { lotQuantity: 2, normalPrice: 30, promotionalPrice: 24, maxRepetitions: null },
    },
  ], 144);
  const tiedPartial = quote('507f1f77bcf86cd799439083', supplierTwoRef, '2026-04-03T00:00:00.000Z', [
    {
      productId: productA,
      quantity: 5,
      unitCost: 30,
      discount: { lotQuantity: 5, normalPrice: 30, promotionalPrice: 27, maxRepetitions: 1 },
    },
  ], 135);
  const otherPartial = quote('507f1f77bcf86cd799439084', supplierThreeRef, '2026-04-04T00:00:00.000Z', [
    { productId: productA, quantity: 3, unitCost: 35 },
  ], 105);
  mockComparison(t, [older, newer, tiedPartial, otherPartial], onlyProductA);

  const response = await request(app).get(`/api/quote-requests/${requestId}/comparison`);
  assert.equal(response.status, 200, response.text);
  const entry = response.body.lowestPriceByProduct.find((candidate: { productId: string }) => candidate.productId === productA) as {
    requestedQuantity: number;
    lowestSubtotal: number | null;
    lowestUnitPrice: number | null;
    quoteIds: string[];
    currentOffers: { quoteId: string }[];
    historicalOffers: { quoteId: string; unitCost: number }[];
    currentOffersByUnitCost: {
      quoteId: string;
      supplierId: string;
      supplierName: string | null;
      announcedUnitCost: number | null;
      offeredQuantity: number;
      coversRequestedQuantity: boolean;
      lotConditions: unknown;
      rank: number | null;
      tied: boolean;
    }[];
    lowestAnnouncedUnitCost: number | null;
    lowestAnnouncedUnitCostQuoteIds: string[];
    announcedUnitCostTies: { rank: number; announcedUnitCost: number; quoteIds: string[] }[];
  };

  // Contrato anterior intacto: nadie cubre las 10 solicitadas, así que no se
  // declara un subtotal ni un precio unitario "menor" que dependa de cobertura.
  assert.equal(entry.requestedQuantity, 10);
  assert.equal(entry.lowestSubtotal, null);
  assert.equal(entry.lowestUnitPrice, null);
  assert.deepEqual(entry.quoteIds, []);

  // La vista nueva sí incluye las tres ofertas parciales, ordenadas por costo
  // unitario anunciado y conservando ambos empates en el primer lugar.
  assert.deepEqual(
    entry.currentOffersByUnitCost.map(offer => [offer.quoteId, offer.announcedUnitCost, offer.rank, offer.tied]),
    [
      [newer._id, 30, 1, true],
      [tiedPartial._id, 30, 1, true],
      [otherPartial._id, 35, 2, false],
    ],
  );
  assert.deepEqual(entry.currentOffersByUnitCost.map(offer => offer.supplierName), [
    'Proveedor Uno',
    'Proveedor Dos',
    'Proveedor Tres',
  ]);
  assert.deepEqual(entry.currentOffersByUnitCost.map(offer => offer.offeredQuantity), [6, 5, 3]);
  assert.equal(entry.currentOffersByUnitCost.every(offer => offer.coversRequestedQuantity === false), true);

  // Los lotes se exponen como reglas, sin deducir un precio aplicable.
  assert.deepEqual(entry.currentOffersByUnitCost[0].lotConditions, {
    lotQuantity: 2,
    normalPrice: 30,
    promotionalPrice: 24,
    maxRepetitions: null,
  });
  assert.deepEqual(entry.currentOffersByUnitCost[1].lotConditions, {
    lotQuantity: 5,
    normalPrice: 30,
    promotionalPrice: 27,
    maxRepetitions: 1,
  });
  assert.equal(entry.currentOffersByUnitCost[2].lotConditions, null);
  for (const offer of entry.currentOffersByUnitCost) {
    assert.equal('unitPrice' in offer, false);
    assert.equal('subtotal' in offer, false);
  }

  assert.equal(entry.lowestAnnouncedUnitCost, 30);
  assert.deepEqual(entry.lowestAnnouncedUnitCostQuoteIds, [newer._id, tiedPartial._id].sort());
  assert.deepEqual(entry.announcedUnitCostTies, [{
    rank: 1,
    announcedUnitCost: 30,
    quoteIds: [newer._id, tiedPartial._id].sort(),
  }]);

  // La oferta reemplazada del proveedor uno no compite ni se declara menor.
  assert.deepEqual(entry.currentOffers.map(offer => offer.quoteId).sort(), [newer._id, tiedPartial._id, otherPartial._id].sort());
  assert.deepEqual(entry.historicalOffers.map(offer => offer.quoteId), [older._id]);
  assert.equal(entry.historicalOffers[0].unitCost, 20);
  assert.equal(entry.currentOffersByUnitCost.some(offer => offer.quoteId === older._id), false);
  assert.equal(entry.lowestAnnouncedUnitCostQuoteIds.includes(older._id), false);
  assert.equal(response.body.lowestPriceQuoteIds.includes(older._id), false);
  assert.equal(response.body.selectedQuoteId, undefined);
});

test('una oferta parcial más barata por unidad no altera el menor subtotal que cubre la cantidad', async t => {
  const onlyProductA = [{ productId: productA, quantity: 10 }];
  const partial = quote('507f1f77bcf86cd799439091', { _id: supplierOne, name: 'Proveedor Uno' }, '2026-05-01T00:00:00.000Z', [
    {
      productId: productA,
      quantity: 6,
      unitCost: 30,
      discount: { lotQuantity: 3, normalPrice: 30, promotionalPrice: 24, maxRepetitions: null },
    },
  ], 144);
  const full = quote('507f1f77bcf86cd799439092', { _id: supplierTwo, name: 'Proveedor Dos' }, '2026-05-02T00:00:00.000Z', [
    { productId: productA, quantity: 10, unitCost: 40 },
  ], 400);
  mockComparison(t, [partial, full], onlyProductA);

  const response = await request(app).get(`/api/quote-requests/${requestId}/comparison`);
  assert.equal(response.status, 200, response.text);
  const entry = response.body.lowestPriceByProduct[0];

  // El contrato anterior sigue midiendo cobertura de la cantidad solicitada:
  // 400 es el subtotal de las 10 unidades de la oferta completa.
  assert.equal(entry.lowestSubtotal, 400);
  assert.equal(entry.lowestUnitPrice, 40);
  assert.deepEqual(entry.quoteIds, [full._id]);

  // La vista nueva no compara los 144 de 6 unidades contra los 400 de 10: solo
  // ordena por costo unitario anunciado.
  assert.deepEqual(
    entry.currentOffersByUnitCost.map((offer: {
      quoteId: string;
      announcedUnitCost: number;
      rank: number;
      coversRequestedQuantity: boolean;
    }) => [offer.quoteId, offer.announcedUnitCost, offer.rank, offer.coversRequestedQuantity]),
    [
      [partial._id, 30, 1, false],
      [full._id, 40, 2, true],
    ],
  );
  assert.equal(entry.lowestAnnouncedUnitCost, 30);
  assert.deepEqual(entry.lowestAnnouncedUnitCostQuoteIds, [partial._id]);
  assert.deepEqual(entry.announcedUnitCostTies, []);
  assert.equal('unitPrice' in entry.currentOffersByUnitCost[0], false);
  assert.equal('subtotal' in entry.currentOffersByUnitCost[0], false);
  assert.equal(response.body.selectedQuoteId, undefined);
});
test('no redondea el costo anunciado: 10.00001 y 10.00002 no empatan ni se reordenan', async t => {
  const onlyProductA = [{ productId: productA, quantity: 10 }];
  // IDs y costos deliberadamente en orden inverso: con un redondeo a 4
  // decimales ambos costos serían 10 y el desempate estable pondría primero a
  // supplierOne, declarando un empate falso. El contrato acepta los valores
  // completos, así que supplierTwo debe ganar por 0.00001.
  const dearerForFirstSupplier = quote('507f1f77bcf86cd7994390a1', supplierOne, '2026-06-01T00:00:00.000Z', [
    { productId: productA, quantity: 6, unitCost: 10.00002 },
  ], 60.00012);
  const cheaperForSecondSupplier = quote('507f1f77bcf86cd7994390a2', supplierTwo, '2026-06-02T00:00:00.000Z', [
    { productId: productA, quantity: 4, unitCost: 10.00001 },
  ], 40.00004);
  mockComparison(t, [dearerForFirstSupplier, cheaperForSecondSupplier], onlyProductA);

  const response = await request(app).get(`/api/quote-requests/${requestId}/comparison`);
  assert.equal(response.status, 200, response.text);
  const entry = response.body.lowestPriceByProduct[0];

  // Ambas son parciales: el contrato anterior no declara subtotal comparable.
  assert.equal(entry.lowestSubtotal, null);
  assert.equal(entry.lowestUnitPrice, null);
  assert.deepEqual(entry.quoteIds, []);

  assert.deepEqual(
    entry.currentOffersByUnitCost.map((offer: {
      quoteId: string;
      announcedUnitCost: number;
      displayUnitCost: number | null;
      rank: number | null;
      tied: boolean;
    }) => [offer.quoteId, offer.announcedUnitCost, offer.displayUnitCost, offer.rank, offer.tied]),
    [
      [cheaperForSecondSupplier._id, 10.00001, 10, 1, false],
      [dearerForFirstSupplier._id, 10.00002, 10, 2, false],
    ],
  );
  assert.equal(entry.lowestAnnouncedUnitCost, 10.00001);
  assert.deepEqual(entry.lowestAnnouncedUnitCostQuoteIds, [cheaperForSecondSupplier._id]);
  assert.deepEqual(entry.announcedUnitCostTies, []);
});

test('conserva empates reales de costo anunciado con precisión de cinco decimales', async t => {
  const onlyProductA = [{ productId: productA, quantity: 10 }];
  const first = quote('507f1f77bcf86cd7994390b1', supplierOne, '2026-06-03T00:00:00.000Z', [
    { productId: productA, quantity: 4, unitCost: 10.00001 },
  ], 40.00004);
  const second = quote('507f1f77bcf86cd7994390b2', supplierTwo, '2026-06-04T00:00:00.000Z', [
    { productId: productA, quantity: 6, unitCost: 10.00001 },
  ], 60.00006);
  const distinct = quote('507f1f77bcf86cd7994390b3', supplierThree, '2026-06-05T00:00:00.000Z', [
    { productId: productA, quantity: 5, unitCost: 10.00002 },
  ], 50.0001);
  mockComparison(t, [first, second, distinct], onlyProductA);

  const response = await request(app).get(`/api/quote-requests/${requestId}/comparison`);
  assert.equal(response.status, 200, response.text);
  const entry = response.body.lowestPriceByProduct[0];

  assert.deepEqual(
    entry.currentOffersByUnitCost.map((offer: {
      quoteId: string;
      announcedUnitCost: number;
      rank: number | null;
      tied: boolean;
      offeredQuantity: number;
    }) => [offer.quoteId, offer.announcedUnitCost, offer.rank, offer.tied, offer.offeredQuantity]),
    [
      [first._id, 10.00001, 1, true, 4],
      [second._id, 10.00001, 1, true, 6],
      [distinct._id, 10.00002, 2, false, 5],
    ],
  );
  assert.equal(entry.lowestAnnouncedUnitCost, 10.00001);
  assert.deepEqual(entry.lowestAnnouncedUnitCostQuoteIds, [first._id, second._id].sort());
  assert.deepEqual(entry.announcedUnitCostTies, [{
    rank: 1,
    announcedUnitCost: 10.00001,
    quoteIds: [first._id, second._id].sort(),
  }]);
  // La representación de 4 decimales no decide: los tres muestran 10, pero
  // solo los dos valores exactamente iguales comparten el rango 1.
  assert.deepEqual(entry.currentOffersByUnitCost.map((offer: { displayUnitCost: number | null }) => offer.displayUnitCost), [10, 10, 10]);
  for (const offer of entry.currentOffersByUnitCost) {
    assert.equal('unitPrice' in offer, false);
    assert.equal('subtotal' in offer, false);
  }
});

test('las condiciones por lote no alteran el orden ni crean empates por costo anunciado', async t => {
  const onlyProductA = [{ productId: productA, quantity: 10 }];
  // El costo anunciado más bajo no tiene promoción; las dos ofertas con lote
  // anuncian exactamente el mismo costo aunque sus reglas y cantidades difieren.
  // Se ordena solo por el costo almacenado, sin aplicar el precio promocional.
  const plainCheapest = quote('507f1f77bcf86cd7994390c1', supplierTwo, '2026-06-06T00:00:00.000Z', [
    { productId: productA, quantity: 3, unitCost: 10.00001 },
  ], 30.00003);
  const aggressiveLot = quote('507f1f77bcf86cd7994390c2', supplierThree, '2026-06-07T00:00:00.000Z', [
    {
      productId: productA,
      quantity: 4,
      unitCost: 10.00002,
      discount: { lotQuantity: 2, normalPrice: 10.00002, promotionalPrice: 1, maxRepetitions: null },
    },
  ], 40.00008);
  const limitedLot = quote('507f1f77bcf86cd7994390c3', supplierOne, '2026-06-08T00:00:00.000Z', [
    {
      productId: productA,
      quantity: 6,
      unitCost: 10.00002,
      discount: { lotQuantity: 5, normalPrice: 10.00002, promotionalPrice: 9.5, maxRepetitions: 1 },
    },
  ], 60.00012);
  mockComparison(t, [aggressiveLot, plainCheapest, limitedLot], onlyProductA);

  const response = await request(app).get(`/api/quote-requests/${requestId}/comparison`);
  assert.equal(response.status, 200, response.text);
  const entry = response.body.lowestPriceByProduct[0];

  assert.deepEqual(
    entry.currentOffersByUnitCost.map((offer: {
      quoteId: string;
      announcedUnitCost: number;
      offeredQuantity: number;
      coversRequestedQuantity: boolean;
      rank: number | null;
      tied: boolean;
    }) => [offer.quoteId, offer.announcedUnitCost, offer.offeredQuantity, offer.coversRequestedQuantity, offer.rank, offer.tied]),
    [
      [plainCheapest._id, 10.00001, 3, false, 1, false],
      // Dentro del empate el orden es estable por proveedor (supplierOne antes
      // que supplierThree); no expresa preferencia ni usa el lote.
      [limitedLot._id, 10.00002, 6, false, 2, true],
      [aggressiveLot._id, 10.00002, 4, false, 2, true],
    ],
  );
  assert.deepEqual(entry.currentOffersByUnitCost[0].lotConditions, null);
  assert.deepEqual(entry.currentOffersByUnitCost[1].lotConditions, {
    lotQuantity: 5,
    normalPrice: 10.00002,
    promotionalPrice: 9.5,
    maxRepetitions: 1,
  });
  assert.deepEqual(entry.currentOffersByUnitCost[2].lotConditions, {
    lotQuantity: 2,
    normalPrice: 10.00002,
    promotionalPrice: 1,
    maxRepetitions: null,
  });
  // El precio promocional de 1 no se aplica sin cantidad elegida: el orden usa
  // el costo anunciado 10.00002 y el empate se declara con ese valor exacto.
  assert.deepEqual(entry.announcedUnitCostTies, [{
    rank: 2,
    announcedUnitCost: 10.00002,
    quoteIds: [aggressiveLot._id, limitedLot._id].sort(),
  }]);
  assert.equal(entry.lowestAnnouncedUnitCost, 10.00001);
  assert.deepEqual(entry.lowestAnnouncedUnitCostQuoteIds, [plainCheapest._id]);
  for (const offer of entry.currentOffersByUnitCost) {
    assert.equal(offer.coversRequestedQuantity, false);
    assert.equal('unitPrice' in offer, false);
    assert.equal('subtotal' in offer, false);
  }
});
