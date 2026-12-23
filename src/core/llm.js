// System One decision-model client.
//
// CATACODE does not hold conversations: at every junction it sends one state
// and one multiple-choice question to a decision endpoint (Ollama's
// `/v1/systemone`, or anything that speaks the same schema) and receives the
// chosen key plus a probability distribution. That suits "System One" models
// — small, fast, single-pass deciders such as `tev1` — and needs no chat
// template at all.
//
// - API keys live only in page memory; they are never logged or persisted.
// - In dev (and preview) a tiny same-origin relay avoids browser CORS limits;
//   if the relay is unavailable or refuses a host, the call goes direct.
// - Any failure is turned into a short, sanitised Error the simulation can
//   fall back from.

export const PRESETS = [
  { id: 'ollama', label: 'Ollama · System One (local)', baseUrl: 'http://localhost:11434', model: 'tev1:0.8b' },
  { id: 'custom', label: 'Custom System One endpoint…', baseUrl: '', model: '' },
];

export const REQUEST_TIMEOUT_MS = 20000;
export const DECISION_FIELD = 'corridor';

export function normalizeSystemOneUrl(baseUrl) {
  let u = String(baseUrl || '').trim();
  if (!u) throw new Error('Endpoint URL is missing');
  if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
  u = u.replace(/\/+$/, '');
  if (/\/v1\/systemone$/i.test(u)) return u;
  if (/\/v1$/i.test(u)) return u + '/systemone';
  return u + '/v1/systemone';
}

/** Turn the simulation's junction briefing into the decision-API payload. */
export function buildSystemOneRequest(name, brief) {
  const criteria = {};
  for (const ex of brief.exits || []) {
    const parts = [`exit ${ex.n}`, `heading ${ex.heading}`];
    if (ex.turn) parts.push(`turn ${ex.turn}`);
    parts.push(`${ex.length_m} m`);
    parts.push(/invented/i.test(String(ex.terrain)) ? 'invented extension (not on the 1857 map)' : '1857 survey');
    parts.push(/backtrack/i.test(String(ex.walked)) ? 'already walked — backtracking' : 'unwalked');
    if (ex.leads_to) parts.push(ex.leads_to);
    criteria[String(ex.n)] = parts.join(', ');
  }
  // `state` carries the situation; the corridors themselves live in the
  // question's criteria so they are not duplicated in the prompt.
  const state = {
    explorer: name,
    junction: brief.junction,
    arrived_by: brief.arrived_by,
    exit_bearing: brief.exit_bearing,
    exit_distance_m: brief.exit_distance_m,
    walked_m: brief.walked_m,
    junctions_decided: brief.junctions_decided,
    memory: brief.memory,
    last_thoughts: brief.last_thoughts,
  };
  return {
    state,
    questions: {
      [DECISION_FIELD]: {
        type: 'choice',
        instructions:
          'Pick the single corridor that gives the best chance of reaching the exit first. ' +
          'Prefer unwalked corridors that head towards the exit bearing; backtrack when it opens unexplored galleries.',
        criteria,
      },
    },
  };
}

/** Validate a System One reply and map it back to a 1-based exit number. */
export function parseSystemOneAnswer(data, optionCount) {
  const answer = data?.answers?.[DECISION_FIELD];
  if (!answer) throw new Error('The endpoint returned no decision for the corridor question');
  const raw = answer.choice;
  const choice = Number(raw);
  if (!Number.isInteger(choice) || choice < 1 || choice > optionCount) {
    throw new Error(`The model chose exit ${JSON.stringify(raw)}, which does not exist here`);
  }
  const probs = answer.probabilities && typeof answer.probabilities === 'object' ? answer.probabilities : {};
  const p = Number(probs[String(raw)]);
  const probability = Number.isFinite(p) ? Math.min(1, Math.max(0, p)) : null;
  return { choice, probability };
}

function sanitize(message, apiKey) {
  let s = String(message || 'Unknown error');
  if (apiKey && apiKey.length > 5) s = s.split(apiKey).join('•••');
  s = s.replace(/\b(sk|gsk|xai|pplx|AIza)[-_A-Za-z0-9]{8,}\b/g, '•••');
  return s.replace(/\s+/g, ' ').trim().slice(0, 180);
}

// Avoid dumping whole HTML error pages into the UI.
function documentSafeHide(txt) {
  return /^\s*<!doctype|^\s*<html/i.test(txt || '');
}

function upstreamError(status, text) {
  let raw = '';
  try {
    const j = JSON.parse(text);
    raw = j?.error?.message || j?.message || (typeof j?.error === 'string' ? j.error : '') || text;
  } catch {
    raw = documentSafeHide(text) ? '' : text;
  }
  raw = String(raw || '').replace(/<[^>]+>/g, ' ').slice(0, 140);
  return `HTTP ${status}${raw ? `: ${raw}` : ''}`;
}

/**
 * Low level JSON POST. Tries the Vite dev/preview relay first (when present),
 * then falls back to a direct browser request.
 */
async function postJSON(url, headers, body, timeoutMs, fetchImpl) {
  const f = fetchImpl || globalThis.fetch;
  if (typeof f !== 'function') throw new Error('fetch is not available in this environment');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const payload = JSON.stringify(body);
  try {
    // 1) same-origin relay. Only responses that carry its header are trusted;
    // anything else (404, SPA fallback HTML, network error) means "no relay".
    try {
      const r = await f('/__relay', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url, headers, body: payload }),
        signal: ctrl.signal,
      });
      if (r.headers && r.headers.get('x-catacode-relay') === '1' && r.status !== 421) {
        return { ok: r.ok, status: r.status, text: await r.text() };
      }
    } catch (e) {
      if (e && e.name === 'AbortError') throw e;
      // relay unreachable (static hosting, file://) -> try direct
    }
    // 2) direct request from the browser
    const r = await f(url, { method: 'POST', headers, body: payload, signal: ctrl.signal });
    return { ok: r.ok, status: r.status, text: await r.text() };
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error(`No reply within ${Math.round(timeoutMs / 1000)} s`);
    throw new Error(
      'Network or CORS error while contacting the decision endpoint. Check the URL, or run `npm run dev` so the local relay can forward the call.'
    );
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Ask a System One decision endpoint to choose one of the junction's exits.
 * @returns {Promise<{choice:number, probability:number|null}>}
 */
export async function systemOneDecision(opts, fetchImpl) {
  const { baseUrl, model, apiKey, name, brief, timeoutMs = REQUEST_TIMEOUT_MS } = opts;
  const url = normalizeSystemOneUrl(baseUrl);
  if (!model || !String(model).trim()) throw new Error('Model name is missing');
  const headers = { 'content-type': 'application/json' };
  if (apiKey && String(apiKey).trim()) headers.authorization = 'Bearer ' + String(apiKey).trim();
  const { state, questions } = buildSystemOneRequest(name, brief);
  const body = { model: String(model).trim(), state, questions };
  let res;
  try {
    res = await postJSON(url, headers, body, timeoutMs, fetchImpl);
  } catch (e) {
    throw new Error(sanitize(e.message, apiKey));
  }
  if (!res.ok) throw new Error(sanitize(upstreamError(res.status, res.text), apiKey));
  let data;
  try {
    data = JSON.parse(res.text);
  } catch {
    throw new Error('The endpoint returned a non-JSON response');
  }
  return parseSystemOneAnswer(data, (brief.exits || []).length);
}

/**
 * Ask for a structured junction decision and attach a short, factual thought
 * (decision models return probabilities, not prose, so we describe the pick).
 */
export async function requestDecision(cfg, name, brief, fetchImpl) {
  const { choice, probability } = await systemOneDecision(
    { baseUrl: cfg.baseUrl, model: cfg.model, apiKey: cfg.apiKey, name, brief },
    fetchImpl
  );
  const ex = (brief.exits || [])[choice - 1] || {};
  const pct = probability == null ? '' : ` · ${Math.round(probability * 100)}% sure`;
  const turn = ex.turn ? `, ${ex.turn}` : '';
  const thought = `Exit ${choice} — ${ex.heading || '?'}${turn}, ${ex.length_m || '?'} m${pct}`;
  return { choice, thought, note: '' };
}

/** Lightweight connectivity probe for the "Test" button. */
export async function testEndpoint(cfg) {
  const t0 = Date.now();
  try {
    const brief = {
      junction: 'J0',
      arrived_by: null,
      exits: [
        { n: 1, heading: 'N', length_m: 20, terrain: '1857 survey', walked: 'no' },
        { n: 2, heading: 'S', length_m: 20, terrain: '1857 survey', walked: 'no' },
      ],
      exit_bearing: 'N',
      exit_distance_m: 100,
      walked_m: 0,
      junctions_decided: 0,
      memory: [],
      last_thoughts: [],
    };
    const res = await systemOneDecision(
      { baseUrl: cfg.baseUrl, model: cfg.model, apiKey: cfg.apiKey, name: 'Probe', brief, timeoutMs: 15000 }
    );
    const pct = res.probability == null ? '' : ` · ${Math.round(res.probability * 100)}%`;
    return { ok: true, ms: Date.now() - t0, text: `exit ${res.choice}${pct}` };
  } catch (e) {
    return { ok: false, ms: Date.now() - t0, error: sanitize(e.message, cfg.apiKey) };
  }
}
