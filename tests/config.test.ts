import test from 'node:test';
import assert from 'node:assert/strict';
import { isLoopbackHost, listenHost } from '../src/config';

test('sin identidad la escucha predeterminada es solo loopback', () => {
  assert.equal(listenHost(undefined), '127.0.0.1');
  assert.equal(listenHost(''), '127.0.0.1');
  assert.equal(listenHost('   '), '127.0.0.1');
  assert.equal(listenHost(' 127.0.0.1 '), '127.0.0.1');
});

test('un host explícito se respeta pero se puede identificar como no loopback', () => {
  assert.equal(listenHost('0.0.0.0'), '0.0.0.0');
  assert.equal(isLoopbackHost('127.0.0.1'), true);
  assert.equal(isLoopbackHost('::1'), true);
  assert.equal(isLoopbackHost('localhost'), true);
  assert.equal(isLoopbackHost('0.0.0.0'), false);
  assert.equal(isLoopbackHost('192.168.1.10'), false);
});
