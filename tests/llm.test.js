import test from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeSystemOneUrl,
  buildSystemOneRequest,
  parseSystemOneAnswer,
  systemOneDecision,
  requestDecision,
  testEndpoint,
} from '../src/core/llm.js';

function jsonResponse(obj, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', ...headers } });
}

const choiceReply = (choice = '2', probabilities = { 1: 0.25, 2: 0.75 }) => ({
  model: 'stub',
  answers: {
    corridor: { type: 'choice', choice, probabilities, confidence: 0.4 },
  },
  usage: { input_tokens: 120, output_tokens: 0 },
});

const brief = {
  junction: 'J30',
  arrived_by: 'the stairs down from the street — this is the race start',
  exits: [
    { n: 1, heading: 'N', length_m: 21, terrain: '1857 survey', walked: 'no' },
    {
      n: 2,
      heading: 'SW',
      turn: 'sharp left',
      length_m: 44,
      terrain: 'invented extension (not on the 1857 map)',
      walked: 'yes — you would backtrack',
      leads_to: 'a junction you have visited before',
    },
  ],
  exit_bearing: 'SW',
  exit_distance_m: 1100,
  walked_m: 0,
  junctions_decided: 0,
  memory: ['J12 is a dead end.'],
  last_thoughts: ['Exit 1 — N, 8 m'],
};

test('normalizeSystemOneUrl appends /v1/systemone exactly once', () => {
  assert.equal(normalizeSystemOneUrl('http://localhost:11434'), 'http://localhost:11434/v1/systemone');
  assert.equal(normalizeSystemOneUrl('http://localhost:11434/'), 'http://localhost:11434/v1/systemone');
  assert.equal(normalizeSystemOneUrl('http://localhost:11434/v1'), 'http://localhost:11434/v1/systemone');
  assert.equal(normalizeSystemOneUrl('http://localhost:11434/v1/'), 'http://localhost:11434/v1/systemone');
  assert.equal(normalizeSystemOneUrl('http://localhost:11434/v1/systemone'), 'http://localhost:11434/v1/systemone');
  assert.equal(normalizeSystemOneUrl('gateway.example.test/v1'), 'https://gateway.example.test/v1/systemone');
  assert.throws(() => normalizeSystemOneUrl('   '), /missing/);
});

test('buildSystemOneRequest is a single choice question, not a chat', () => {
  const req = buildSystemOneRequest('Racer 1', brief);
  assert.equal('model' in req, false, 'model is added by the transport');
  assert.equal('messages' in req, false);
  assert.equal(req.state.explorer, 'Racer 1');
  assert.equal(req.state.junction, 'J30');
  assert.equal(req.state.exit_bearing, 'SW');
  assert.equal('exits' in req.state, false, 'corridors live in the question criteria');
  assert.deepEqual(req.state.memory, ['J12 is a dead end.']);
  const q = req.questions.corridor;
  assert.equal(q.type, 'choice');
  assert.match(q.instructions, /best chance/i);
  assert.deepEqual(Object.keys(q.criteria), ['1', '2']);
  assert.match(q.criteria['1'], /heading N/);
  assert.match(q.criteria['1'], /21 m/);
  assert.match(q.criteria['1'], /1857 survey/);
  assert.match(q.criteria['1'], /unwalked/);
  assert.match(q.criteria['2'], /sharp left/);
  assert.match(q.criteria['2'], /invented extension/);
  assert.match(q.criteria['2'], /backtracking/);
  assert.match(q.criteria['2'], /visited before/);
});

test('parseSystemOneAnswer maps the chosen key back to an exit number', () => {
  const a = parseSystemOneAnswer(choiceReply('2'), 2);
  assert.deepEqual(a, { choice: 2, probability: 0.75 });
  const n = parseSystemOneAnswer(choiceReply(1, { 1: 0.6 }), 2);
  assert.deepEqual(n, { choice: 1, probability: 0.6 });
  // Missing probabilities are tolerated; the choice still counts.
  assert.deepEqual(parseSystemOneAnswer({ answers: { corridor: { type: 'choice', choice: '1' } } }, 2), {
    choice: 1,
    probability: null,
  });
});

test('parseSystemOneAnswer rejects missing, non-numeric and out-of-range keys', () => {
  assert.throws(() => parseSystemOneAnswer({}, 2), /no decision/);
  assert.throws(() => parseSystemOneAnswer({ answers: {} }, 2), /no decision/);
  assert.throws(() => parseSystemOneAnswer(choiceReply('north'), 2), /does not exist/);
  assert.throws(() => parseSystemOneAnswer(choiceReply('0'), 2), /does not exist/);
  assert.throws(() => parseSystemOneAnswer(choiceReply('3'), 2), /does not exist/);
  assert.throws(() => parseSystemOneAnswer(choiceReply('1.5'), 2), /does not exist/);
});

test('systemOneDecision posts state + questions through the same-origin relay', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return jsonResponse(choiceReply(), { headers: { 'x-catacode-relay': '1' } });
  };
  const res = await systemOneDecision(
    {
      baseUrl: 'https://gateway.example.test/v1',
      model: 'tev1:0.8b',
      apiKey: 'sk-test-secret-123456',
      name: 'Racer 1',
      brief,
    },
    fetchImpl
  );
  assert.deepEqual(res, { choice: 2, probability: 0.75 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/__relay');
  const relayed = JSON.parse(calls[0].init.body);
  assert.equal(relayed.url, 'https://gateway.example.test/v1/systemone');
  assert.equal(relayed.headers.authorization, 'Bearer sk-test-secret-123456');
  const sent = JSON.parse(relayed.body);
  assert.equal(sent.model, 'tev1:0.8b');
  assert.equal(sent.state.explorer, 'Racer 1');
  assert.equal(sent.questions.corridor.type, 'choice');
  assert.equal('messages' in sent, false, 'must not send chat messages');
});

test('systemOneDecision falls back to a direct request when the relay is missing or refuses the host', async () => {
  for (const relayReply of [
    () => new Response('Not found', { status: 404 }),
    () => jsonResponse({ error: { message: 'not allowed' } }, { status: 421, headers: { 'x-catacode-relay': '1' } }),
    () => {
      throw new TypeError('fetch failed');
    },
  ]) {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, init });
      if (url === '/__relay') return relayReply();
      return jsonResponse(choiceReply('1', { 1: 0.8, 2: 0.2 }));
    };
    const res = await systemOneDecision(
      { baseUrl: 'https://gateway.example.test', model: 'tev1:0.8b', apiKey: '', name: 'Racer 1', brief },
      fetchImpl
    );
    assert.deepEqual(res, { choice: 1, probability: 0.8 });
    assert.equal(calls.length, 2);
    assert.equal(calls[1].url, 'https://gateway.example.test/v1/systemone');
  }
});

test('systemOneDecision surfaces upstream errors without leaking the API key', async () => {
  const apiKey = 'sk-super-secret-key-987654';
  const fetchImpl = async () =>
    jsonResponse(
      { error: { message: `Incorrect API key provided: ${apiKey}. You can find your API key at ...` } },
      { status: 401, headers: { 'x-catacode-relay': '1' } }
    );
  await assert.rejects(
    () =>
      systemOneDecision(
        { baseUrl: 'https://gateway.example.test', model: 'tev1:0.8b', apiKey, name: 'Racer 1', brief },
        fetchImpl
      ),
    (err) => {
      assert.match(err.message, /^HTTP 401:/);
      assert.ok(!err.message.includes(apiKey), 'API key leaked into error message');
      assert.match(err.message, /•••/);
      return true;
    }
  );
});

test('systemOneDecision rejects HTML error pages, non-JSON bodies and chat-only endpoints', async () => {
  const htmlErr = async () =>
    new Response('<html><body><h1>502 Bad Gateway</h1></body></html>', {
      status: 502,
      headers: { 'x-catacode-relay': '1' },
    });
  await assert.rejects(
    () => systemOneDecision({ baseUrl: 'https://gateway.example.test', model: 'm', name: 'R', brief }, htmlErr),
    /^Error: HTTP 502$/
  );

  const nonJson = async () => new Response('<!doctype html><p>hello</p>', { status: 200, headers: { 'x-catacode-relay': '1' } });
  await assert.rejects(
    () => systemOneDecision({ baseUrl: 'https://gateway.example.test', model: 'm', name: 'R', brief }, nonJson),
    /non-JSON response/
  );

  const chatOnly = async () =>
    jsonResponse(
      { error: { message: 'model "llama3.2" does not support decision questions' } },
      { status: 400, headers: { 'x-catacode-relay': '1' } }
    );
  await assert.rejects(
    () => systemOneDecision({ baseUrl: 'http://localhost:11434', model: 'llama3.2', name: 'R', brief }, chatOnly),
    /does not support decision/
  );
});

test('systemOneDecision maps an aborted request to a readable timeout error', async () => {
  const fetchImpl = async () => {
    throw new DOMException('The operation was aborted.', 'AbortError');
  };
  await assert.rejects(
    () => systemOneDecision({ baseUrl: 'https://gateway.example.test', model: 'm', name: 'R', brief, timeoutMs: 5000 }, fetchImpl),
    /No reply within 5 s/
  );
});

test('requestDecision turns the answer into a short factual thought', async () => {
  const fetchImpl = async () => jsonResponse(choiceReply('2', { 1: 0.26, 2: 0.74 }), { headers: { 'x-catacode-relay': '1' } });
  const res = await requestDecision(
    { baseUrl: 'https://gateway.example.test', model: 'tev1:0.8b', apiKey: '' },
    'Racer 1',
    brief,
    fetchImpl
  );
  assert.equal(res.choice, 2);
  assert.equal(res.note, '');
  assert.match(res.thought, /^Exit 2 — SW, sharp left, 44 m · 74% sure$/);
});

test('testEndpoint reports success and sanitised failure', async () => {
  const orig = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      if (url === '/__relay') throw new TypeError('no relay in tests');
      return jsonResponse(choiceReply('1', { 1: 0.9, 2: 0.1 }));
    };
    const ok = await testEndpoint({ baseUrl: 'http://localhost:11434', model: 'tev1:0.8b', apiKey: '' });
    assert.equal(ok.ok, true);
    assert.equal(ok.text, 'exit 1 · 90%');
    assert.ok(ok.ms >= 0);

    globalThis.fetch = async (url) => {
      if (url === '/__relay') throw new TypeError('no relay in tests');
      return jsonResponse({ error: { message: 'Invalid key sk-leak-me-please-12345' } }, { status: 401 });
    };
    const bad = await testEndpoint({ baseUrl: 'https://gateway.example.test', model: 'm', apiKey: 'sk-leak-me-please-12345' });
    assert.equal(bad.ok, false);
    assert.match(bad.error, /HTTP 401/);
    assert.ok(!bad.error.includes('sk-leak-me-please-12345'));

    const missingModel = await testEndpoint({ baseUrl: 'http://localhost:11434', model: '', apiKey: '' });
    assert.equal(missingModel.ok, false);
    assert.match(missingModel.error, /Model name is missing/);
  } finally {
    globalThis.fetch = orig;
  }
});
