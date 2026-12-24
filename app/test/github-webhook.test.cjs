require('ts-node/register/transpile-only');

const { createHmac } = require('node:crypto');
const test = require('node:test');
const assert = require('node:assert/strict');
const { GitHubWebhookHandler } = require('../src/webhooks/github');

const SECRET = 'test-only-secret';

function makeRequest(payload, { eventType = 'workflow_run', signature = true, deliveryId = 'test-delivery-1' } = {}) {
  const rawBody = Buffer.from(JSON.stringify(payload));
  const headers = { 'x-github-event': eventType, 'x-github-delivery': deliveryId };
  if (signature) {
    headers['x-hub-signature-256'] = `sha256=${createHmac('sha256', SECRET).update(rawBody).digest('hex')}`;
  }
  return { headers, body: payload, rawBody };
}

function makeResponse() {
  return {
    statusCode: undefined,
    body: undefined,
    status(code) { this.statusCode = code; return this; },
    json(value) { this.body = value; return this; },
    send(value) { this.body = value; return this; },
  };
}

function makePayload() {
  return {
    workflow_run: {
      id: 777003,
      conclusion: 'failure',
      head_sha: 'abc123def456',
      head_branch: 'main',
      jobs_url: 'https://example.test/jobs/777003',
      html_url: 'https://example.test/actions/runs/777003',
    },
    workflow: { name: 'Verification CI' },
    repository: { id: 1001, full_name: 'verification/repo' },
  };
}

async function invoke(bus, req, secret = SECRET) {
  process.env.GITHUB_WEBHOOK_SECRET = secret;
  const response = makeResponse();
  await new GitHubWebhookHandler(bus).handler()(req, response);
  return response;
}

class MemoryDeliveryStore {
  records = new Map();
  async claim(id, eventType) {
    const current = this.records.get(id);
    if (current) return current;
    this.records.set(id, 'processing');
    return 'claimed';
  }
  async markProcessed(id) { this.records.set(id, 'processed'); }
  async release(id) { this.records.delete(id); }
}

async function invokeWithStore(bus, req, store, recordEvent = async () => {}) {
  process.env.GITHUB_WEBHOOK_SECRET = SECRET;
  const response = makeResponse();
  await new GitHubWebhookHandler(bus, store, recordEvent).handler()(req, response);
  return response;
}

test('rejects unsigned webhook requests', async () => {
  let emitted = 0;
  const response = await invokeWithStore({ emit: async () => { emitted++; } }, makeRequest(makePayload(), { signature: false }), new MemoryDeliveryStore());
  assert.equal(response.statusCode, 401);
  assert.equal(emitted, 0);
});

test('rejects a signature that does not match the exact request body', async () => {
  const req = makeRequest(makePayload());
  req.rawBody = Buffer.from(`${req.rawBody.toString()} `);
  let emitted = 0;
  const response = await invokeWithStore({ emit: async () => { emitted++; } }, req, new MemoryDeliveryStore());
  assert.equal(response.statusCode, 401);
  assert.equal(emitted, 0);
});

test('accepts a signed workflow failure and normalizes numeric run ID', async () => {
  const events = [];
  const response = await invokeWithStore({ emit: async () => {} }, makeRequest(makePayload()), new MemoryDeliveryStore(), async event => events.push(event));
  assert.equal(response.statusCode, 202);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'github.workflow.failed');
  assert.equal(events[0].data.runId, '777003');
});

test('accepts and ignores a signed nonterminal workflow run delivery', async () => {
  const payload = makePayload();
  payload.workflow_run.conclusion = null;
  payload.workflow_run.status = 'in_progress';
  let recorded = 0;
  const response = await invokeWithStore(
    { emit: async () => assert.fail('nonterminal runs must not emit an event') },
    makeRequest(payload),
    new MemoryDeliveryStore(),
    async () => { recorded++; },
  );
  assert.equal(response.statusCode, 202);
  assert.deepEqual(response.body, { status: 'accepted', queued: 0 });
  assert.equal(recorded, 0);
});

test('returns 400 for a signed malformed payload', async () => {
  const response = await invokeWithStore({ emit: async () => assert.fail('must not emit') }, makeRequest({ workflow_run: {} }), new MemoryDeliveryStore());
  assert.equal(response.statusCode, 400);
  assert.deepEqual(response.body, { error: 'Invalid payload' });
});

test('returns 503 when durable event processing fails', async () => {
  const store = new MemoryDeliveryStore();
  const req = makeRequest(makePayload());
  const response = await invokeWithStore({ emit: async () => {} }, req, store, async () => { throw new Error('database unavailable'); });
  assert.equal(response.statusCode, 503);
  assert.equal(response.body.error.includes('durably queued'), true);
  assert.equal(store.records.has('test-delivery-1'), false);
});

test('rejects all requests when the webhook secret is missing', async () => {
  const response = await invoke({ emit: async () => assert.fail('must not emit') }, makeRequest(makePayload()), '');
  assert.equal(response.statusCode, 401);
});

test('a replay of a processed delivery does not emit another event', async () => {
  const events = [];
  const store = new MemoryDeliveryStore();
  const bus = { emit: async () => {} };
  const req = makeRequest(makePayload());
  const persist = async event => events.push(event);
  const first = await invokeWithStore(bus, req, store, persist);
  const replay = await invokeWithStore(bus, req, store, persist);
  assert.equal(first.statusCode, 202);
  assert.equal(replay.statusCode, 200);
  assert.deepEqual(replay.body, { status: 'already processed' });
  assert.equal(events.length, 1);
});
