require('ts-node/register/transpile-only');

const test = require('node:test');
const assert = require('node:assert/strict');
const { requireApiToken } = require('../src/api/auth');

function invoke(authorization) {
  const response = {
    statusCode: undefined,
    body: undefined,
    status(code) { this.statusCode = code; return this; },
    json(value) { this.body = value; return this; },
  };
  let nextCalled = false;
  requireApiToken({ headers: { authorization } }, response, () => { nextCalled = true; });
  return { response, nextCalled };
}

test('allows a request with the configured bearer token', () => {
  process.env.MARK_API_TOKEN = 'test-api-token';
  const { response, nextCalled } = invoke('Bearer test-api-token');
  assert.equal(nextCalled, true);
  assert.equal(response.statusCode, undefined);
});

test('rejects missing and incorrect bearer tokens', () => {
  process.env.MARK_API_TOKEN = 'test-api-token';
  const missing = invoke(undefined);
  const incorrect = invoke('Bearer wrong-token');
  assert.equal(missing.response.statusCode, 401);
  assert.equal(incorrect.response.statusCode, 401);
  assert.equal(missing.nextCalled || incorrect.nextCalled, false);
});

test('fails closed when no server token is configured', () => {
  delete process.env.MARK_API_TOKEN;
  const { response, nextCalled } = invoke('Bearer any-token');
  assert.equal(response.statusCode, 503);
  assert.equal(nextCalled, false);
});
