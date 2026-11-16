import test from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import app from '../src/app';
import { Quote, QuoteRequest } from '../src/models';

test('la comparación identifica todos los precios mínimos sin decidir el empate', async t => {
  const requestId = '507f1f77bcf86cd799439011';
  const offers = [
    { id: 'primera', total: 100, deliveryDays: 5 },
    { id: 'segunda', total: 100, deliveryDays: 1 },
    { id: 'tercera', total: 120, deliveryDays: 2 },
  ];
  let currentOffers = offers;
  t.mock.method(QuoteRequest, 'findById', (() => Promise.resolve({ id: requestId, title: 'Compra' })) as never);
  t.mock.method(Quote, 'find', (() => ({
    populate: () => ({
      sort: (order: Record<string, number>) => {
        assert.deepEqual(order, { total: 1 });
        return Promise.resolve(currentOffers);
      },
    }),
  })) as never);

  let response = await request(app).get(`/api/quote-requests/${requestId}/comparison`);
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.lowestPriceQuoteIds, ['primera', 'segunda']);
  assert.equal(response.body.lowestPriceQuoteId, undefined);

  currentOffers = [offers[2]];
  response = await request(app).get(`/api/quote-requests/${requestId}/comparison`);
  assert.deepEqual(response.body.lowestPriceQuoteIds, ['tercera']);

  currentOffers = [];
  response = await request(app).get(`/api/quote-requests/${requestId}/comparison`);
  assert.deepEqual(response.body.lowestPriceQuoteIds, []);
});
