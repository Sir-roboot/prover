import test from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import app from '../src/app';
import {
  allowedHostnames,
  hostnameFromHostHeader,
  hostnameFromOrigin,
  isAllowedHostHeader,
  isAllowedOrigin,
} from '../src/config';

// Se fija la configuración para que la prueba no dependa de HOST del entorno.
const allowed = allowedHostnames('127.0.0.1', 'mi-equipo.local');

test('normaliza Host y rechaza nombres ajenos o mal formados', () => {
  assert.equal(hostnameFromHostHeader('localhost:3000'), 'localhost');
  assert.equal(hostnameFromHostHeader('127.0.0.1:3000'), '127.0.0.1');
  assert.equal(hostnameFromHostHeader('[::1]:3000'), '::1');
  assert.equal(hostnameFromHostHeader('LOCALHOST.'), 'localhost');
  assert.equal(hostnameFromHostHeader('evil.example'), 'evil.example');
  assert.equal(hostnameFromHostHeader(''), null);
  assert.equal(hostnameFromHostHeader(undefined), null);
  assert.equal(hostnameFromHostHeader('bad host'), null);

  assert.equal(isAllowedHostHeader('localhost:3000', allowed), true);
  assert.equal(isAllowedHostHeader('127.0.0.1:3000', allowed), true);
  assert.equal(isAllowedHostHeader('[::1]:3000', allowed), true);
  assert.equal(isAllowedHostHeader('mi-equipo.local:3000', allowed), true);
  // Sufijos y comodines no se aceptan como loopback.
  assert.equal(isAllowedHostHeader('localhost.evil.com', allowed), false);
  assert.equal(isAllowedHostHeader('evil.example', allowed), false);
  assert.equal(isAllowedHostHeader('*.mi-equipo.local', allowed), false);
});

test('Origin acepta loopback configurado y rechaza sitios externos o null', () => {
  assert.equal(hostnameFromOrigin('http://localhost:5173'), 'localhost');
  assert.equal(hostnameFromOrigin('http://127.0.0.1:5173'), '127.0.0.1');
  assert.equal(hostnameFromOrigin('http://[::1]:5173'), '::1');
  assert.equal(hostnameFromOrigin('https://evil.example'), 'evil.example');
  assert.equal(hostnameFromOrigin('null'), null);
  assert.equal(hostnameFromOrigin('file:///tmp/pagina.html'), null);
  assert.equal(hostnameFromOrigin(undefined), null);

  assert.equal(isAllowedOrigin('http://localhost:5173', allowed), true);
  assert.equal(isAllowedOrigin('http://127.0.0.1:5173', allowed), true);
  assert.equal(isAllowedOrigin('http://[::1]:5173', allowed), true);
  assert.equal(isAllowedOrigin('http://mi-equipo.local:8080', allowed), true);
  assert.equal(isAllowedOrigin('https://evil.example', allowed), false);
  assert.equal(isAllowedOrigin('http://localhost.evil.com', allowed), false);
  assert.equal(isAllowedOrigin('null', allowed), false);
  assert.equal(isAllowedOrigin(undefined, allowed), false);
});

test('la lista de hosts no admite comodines y conserva loopback', () => {
  const configured = allowedHostnames('127.0.0.1', '*.example.com, mi-equipo.local');
  assert.equal(configured.has('localhost'), true);
  assert.equal(configured.has('127.0.0.1'), true);
  assert.equal(configured.has('mi-equipo.local'), true);
  assert.equal(configured.has('*.example.com'), false);
});

test('los clientes API actuales sin Origin siguen funcionando', async () => {
  const response = await request(app).get('/api/health');
  assert.equal(response.status, 200, response.text);
  assert.deepEqual(response.body, { status: 'ok' });
});

test('bloquea Host de rebinding y orígenes web ajenos', async () => {
  const foreignHost = await request(app).get('/api/health').set('Host', 'evil.example');
  assert.equal(foreignHost.status, 403);
  assert.match(foreignHost.body.error, /Host no permitido/);

  const foreignOrigin = await request(app).get('/api/health').set('Origin', 'https://evil.example');
  assert.equal(foreignOrigin.status, 403);
  assert.match(foreignOrigin.body.error, /Origen no permitido/);
  // No se agregan cabeceras CORS que permitan leer respuestas entre sitios.
  assert.equal(foreignOrigin.headers['access-control-allow-origin'], undefined);

  const nullOrigin = await request(app).get('/api/health').set('Origin', 'null');
  assert.equal(nullOrigin.status, 403);

  const crossSiteFetch = await request(app).get('/api/health').set('Sec-Fetch-Site', 'cross-site');
  assert.equal(crossSiteFetch.status, 403);
  assert.match(crossSiteFetch.body.error, /Origen no permitido/);
});

test('acepta clientes y páginas servidas desde hosts locales', async () => {
  const localOrigin = await request(app).get('/api/health').set('Origin', 'http://localhost:5173');
  assert.equal(localOrigin.status, 200, localOrigin.text);

  const localIpv6 = await request(app).get('/api/health').set('Origin', 'http://[::1]:5173');
  assert.equal(localIpv6.status, 200, localIpv6.text);

  // Un navegador puede marcar cross-site entre localhost y 127.0.0.1; el
  // Origin permitido sigue mandando y el cliente local no se rompe.
  const crossSiteLoopback = await request(app)
    .get('/api/health')
    .set('Origin', 'http://localhost:5173')
    .set('Sec-Fetch-Site', 'cross-site');
  assert.equal(crossSiteLoopback.status, 200, crossSiteLoopback.text);
});
