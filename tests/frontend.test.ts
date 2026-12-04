import test from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import app from '../src/app';

test('la interfaz, sus estilos locales y el TypeScript compilado se sirven desde el mismo origen', async () => {
  const page = await request(app).get('/');
  assert.equal(page.status, 200);
  assert.match(page.headers['content-type'], /html/);
  assert.match(page.text, /PROVEr/);
  assert.match(page.text, /\/assets\/app\.js/);
  assert.match(page.text, /Recorrido guiado/);
  const script = await request(app).get('/assets/app.js');
  assert.equal(script.status, 200);
  assert.match(script.headers['content-type'], /javascript/);
  const bootstrap = await request(app).get('/vendor/bootstrap/bootstrap.min.css');
  assert.equal(bootstrap.status, 200);
  assert.match(bootstrap.headers['content-type'], /css/);
  assert.equal((await request(app).get('/styles.css')).status, 200);
});

test('la interfaz no expone el código fuente ni la carpeta completa de dependencias', async () => {
  assert.equal((await request(app).get('/frontend/app.ts')).status, 404);
  assert.equal((await request(app).get('/node_modules/bootstrap/package.json')).status, 404);
  assert.equal((await request(app).get('/').set('Host', 'sitio-ajeno.example')).status, 403);
});
