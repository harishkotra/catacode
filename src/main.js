// CATACODE — page wiring: simulation clock, leaderboard, field log, racer
// configuration (built-in navigators or System One decision models) and
// the canvas map. Keep this file about orchestration; the rules live in core/.

import '@fontsource/cormorant-garamond/600.css';
import '@fontsource/cormorant-garamond/700.css';
import '@fontsource/cormorant-garamond/600-italic.css';
import '@fontsource/ibm-plex-mono/400.css';
import '@fontsource/ibm-plex-mono/500.css';
import '@fontsource/ibm-plex-mono/600.css';
import '@fontsource/ibm-plex-sans/400.css';
import '@fontsource/ibm-plex-sans/500.css';
import '@fontsource/ibm-plex-sans/600.css';
import './styles.css';

import network from './data/network.json';
import { buildGraph } from './core/graph.js';
import { Simulation, MIN_AGENTS, MAX_AGENTS, AGENT_COLORS, defaultAgentConfigs, ordinal } from './core/sim.js';
import { PERSONAS, PERSONA_IDS, personaFor } from './core/nav.js';
import { PRESETS, testEndpoint, normalizeSystemOneUrl } from './core/llm.js';
import { MapView } from './ui/map.js';
import { formatTime, formatClock, formatMetres, escapeHtml } from './core/format.js';

const $ = (id) => document.getElementById(id);

const graph = buildGraph(network);

const el = {
  canvas: $('map'),
  clock: $('race-clock'),
  statusline: $('statusline'),
  statusText: $('status-text'),
  start: $('btn-start'),
  reset: $('btn-reset'),
  speedGroup: $('speed-group'),
  about: $('btn-about'),
  leaderboard: $('leaderboard'),
  feedList: $('feed-list'),
  feedEmpty: $('feed-empty'),
  feedCount: $('feed-count'),
  cards: $('agent-cards'),
  addAgent: $('btn-add-agent'),
  agentLimit: $('agent-limit'),
  pendingNote: $('pending-note'),
  standingsNote: $('standings-note'),
  mapView: document.querySelector('.map-view'),
  mapViewLabel: $('map-view-label'),
  showAll: $('btn-show-all'),
  zoomIn: $('zoom-in'),
  zoomOut: $('zoom-out'),
  zoomFit: $('zoom-fit'),
  winnerBanner: $('winner-banner'),
  winnerText: $('winner-text'),
  mapHint: $('map-hint'),
  srLive: $('sr-live'),
  dialog: $('about-dialog'),
  closeAbout: $('btn-close-about'),
};

const state = {
  configs: defaultAgentConfigs(),
  speed: 16,
  selectedId: null,
  dirty: false,
  racerSeq: MIN_AGENTS,
  feedCount: 0,
};

const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
let sim;
let map;
let lastFrame = performance.now();
let lastUi = 0;
let lastBanner = '';
let announceFlip = false;
const speedButtons = [...el.speedGroup.querySelectorAll('.speed-btn')];

// ---------------------------------------------------------------------------
// Tiny DOM helpers
// ---------------------------------------------------------------------------

function setText(node, text) {
  if (node && node.textContent !== text) node.textContent = text;
}

function initialOf(name) {
  const s = String(name || '').trim();
  return (s ? s[0] : '?').toUpperCase();
}

function announce(message) {
  announceFlip = !announceFlip;
  // The zero-width toggle makes repeated identical messages announce again.
  el.srLive.textContent = message + (announceFlip ? '\u200b' : '');
}

function forceUi() {
  lastUi = 0;
}

function hideHint() {
  el.mapHint.classList.add('is-hidden');
}

// ---------------------------------------------------------------------------
// Leaderboard
// ---------------------------------------------------------------------------

function modeLabel(a) {
  if (a.mode === 'llm') return `System One · ${a.endpoint.model || 'model'}`;
  if (a.llmRequested) return `Fallback · ${a.personaTitle}`;
  return `${a.personaTitle} · built-in`;
}

function stateLabel(a) {
  if (a.status === 'finished') return `${ordinal(a.rank)} out`;
  if (a.status === 'ready') return 'Ready';
  if (a.status === 'deciding') return 'Deciding';
  return 'Moving';
}

function buildLeaderboardRows() {
  el.leaderboard.innerHTML = '';
  for (const a of sim.agents) {
    const li = document.createElement('li');
    li.className = 'racer';
    li.dataset.id = a.id;
    li.style.setProperty('--c', a.color);
    li.dataset.status = 'ready';
    li.innerHTML = `
      <div class="racer-top">
        <span class="racer-rank" aria-hidden="true"></span>
        <button type="button" class="racer-pick" aria-pressed="false">
          <span class="racer-dot" aria-hidden="true"></span>
          <span class="racer-id">
            <span class="racer-name"></span>
            <span class="racer-mode"></span>
          </span>
        </button>
        <span class="racer-state"></span>
      </div>
      <dl class="stats">
        <div><dt>Time</dt><dd data-k="time">00:00.0</dd></div>
        <div><dt>Walked</dt><dd data-k="walked">0 m</dd></div>
        <div><dt>Choices</dt><dd data-k="decisions">0</dd></div>
        <div><dt>To exit</dt><dd data-k="remaining">—</dd></div>
      </dl>
      <p class="racer-thought"></p>
      <p class="racer-error" hidden></p>`;
    li._refs = {
      rank: li.querySelector('.racer-rank'),
      pick: li.querySelector('.racer-pick'),
      dot: li.querySelector('.racer-dot'),
      name: li.querySelector('.racer-name'),
      mode: li.querySelector('.racer-mode'),
      state: li.querySelector('.racer-state'),
      time: li.querySelector('[data-k="time"]'),
      walked: li.querySelector('[data-k="walked"]'),
      decisions: li.querySelector('[data-k="decisions"]'),
      remaining: li.querySelector('[data-k="remaining"]'),
      thought: li.querySelector('.racer-thought'),
      error: li.querySelector('.racer-error'),
    };
    el.leaderboard.appendChild(li);
  }
}

function updateLeaderboard() {
  const rows = new Map();
  for (const li of el.leaderboard.children) rows.set(li.dataset.id, li);
  const ranking = sim.rankings();
  const desired = [];
  let rank = 0;

  for (const { agent: a, remaining, finished } of ranking) {
    const li = rows.get(a.id);
    if (!li) continue;
    rank++;
    desired.push(a.id);
    const r = li._refs;
    const isSel = state.selectedId === a.id;
    const isWin = sim.winnerId === a.id;

    if (li.classList.contains('is-selected') !== isSel) li.classList.toggle('is-selected', isSel);
    if (li.classList.contains('is-winner') !== isWin) li.classList.toggle('is-winner', isWin);
    if (li.dataset.status !== a.status) li.dataset.status = a.status;

    setText(r.rank, String(rank));
    setText(r.dot, initialOf(a.name));
    setText(r.name, a.name);
    setText(r.mode, modeLabel(a));
    setText(r.time, formatTime(finished ? a.finishT : a.elapsed));
    setText(r.walked, formatMetres(a.distWalked));
    setText(r.decisions, String(a.decisions));
    setText(r.remaining, finished ? '0 m' : formatMetres(remaining));
    setText(r.thought, a.thought || '');
    setText(r.state, stateLabel(a));

    const pressed = String(isSel);
    if (r.pick.getAttribute('aria-pressed') !== pressed) r.pick.setAttribute('aria-pressed', pressed);
    const label = isSel
      ? `${a.name} — showing only their walk. Activate to show all racers.`
      : `${a.name} — show only the corridors they have walked.`;
    if (r.pick.getAttribute('aria-label') !== label) r.pick.setAttribute('aria-label', label);

    if (a.error) {
      r.error.hidden = false;
      setText(r.error, `Decision endpoint failed (${a.error}). The built-in navigator has taken over for the rest of this race.`);
    } else {
      r.error.hidden = true;
      setText(r.error, '');
    }
  }

  // Reorder only when the standings really changed, and never yank an element
  // the user is currently focused on (keyboard users keep their place).
  const current = [...el.leaderboard.children].map((li) => li.dataset.id);
  const changed = desired.some((id, i) => current[i] !== id);
  if (changed && !el.leaderboard.contains(document.activeElement)) {
    for (const id of desired) {
      const li = rows.get(id);
      if (li) el.leaderboard.appendChild(li);
    }
  }
}

// ---------------------------------------------------------------------------
// Field log
// ---------------------------------------------------------------------------

const FEED_TAGS = {
  start: 'Start',
  winner: 'Winner',
  finish: 'Exit',
  raceover: 'Race over',
  deadend: 'Dead end',
  encounter: 'Encounter',
  fallback: 'Fallback',
};

function feedTag(ev) {
  if (ev.type === 'decision') return ev.mode === 'llm' ? 'Model choice' : ev.mode === 'fallback' ? 'Fallback choice' : 'Navigator';
  return FEED_TAGS[ev.type] || ev.type;
}

function clearFeed() {
  el.feedList.innerHTML = '';
  state.feedCount = 0;
  el.feedCount.textContent = '';
  el.feedEmpty.hidden = false;
}

/** Called synchronously by the simulation for every event it emits. */
function handleEvent(ev) {
  const a = ev.agentId ? sim.agent(ev.agentId) : null;
  const li = document.createElement('li');
  li.className = 'feed-item';
  li.dataset.type = ev.type;
  li.style.setProperty('--c', a ? a.color : '#d8ccb4');
  li.innerHTML =
    `<span class="feed-time">${formatClock(ev.t)}</span>` +
    `<span class="feed-body"><span class="feed-tag">${escapeHtml(feedTag(ev))}</span>${escapeHtml(ev.text)}</span>`;
  el.feedList.prepend(li);
  while (el.feedList.children.length > 120) el.feedList.lastElementChild.remove();
  state.feedCount++;
  el.feedEmpty.hidden = true;
  el.feedCount.textContent = `${state.feedCount} ${state.feedCount === 1 ? 'entry' : 'entries'}`;

  if (ev.type === 'start') {
    announce(`The race has started. ${sim.agents.length} racers are in the tunnels.`);
  } else if (ev.type === 'winner') {
    announce(`${a ? a.name : 'A racer'} reached the exit first in ${formatTime(sim.winnerT)}.`);
  } else if (ev.type === 'raceover') {
    announce(ev.text);
  } else if (ev.type === 'fallback') {
    announce(`${a ? a.name : 'A racer'}'s decision endpoint failed. The built-in navigator is taking over.`);
  }
  forceUi();
}

// ---------------------------------------------------------------------------
// Controls, clock and status
// ---------------------------------------------------------------------------

function setSpeed(value) {
  state.speed = value;
  for (const b of speedButtons) {
    const on = Number(b.dataset.speed) === value;
    b.setAttribute('aria-checked', String(on));
    b.tabIndex = on ? 0 : -1;
  }
}

function updateChrome() {
  setText(el.clock, formatTime(sim.t));

  // Start / Pause / Resume button
  let label = 'Start the race';
  let ds = 'ready';
  let disabled = false;
  if (!sim.started) {
    label = 'Start the race';
    ds = 'ready';
  } else if (sim.finished) {
    label = 'Race over';
    ds = 'done';
    disabled = true;
  } else if (sim.running) {
    label = 'Pause';
    ds = 'running';
  } else {
    label = 'Resume';
    ds = 'paused';
  }
  setText(el.start, label);
  if (el.start.dataset.state !== ds) el.start.dataset.state = ds;
  if (el.start.disabled !== disabled) el.start.disabled = disabled;
  el.reset.classList.toggle('is-nudged', sim.finished);

  // Status line
  const n = sim.agents.length;
  const doneCount = sim.finishOrder.length;
  let statusState = 'ready';
  let text = '';
  if (!sim.started) {
    statusState = 'ready';
    text = `Ready — ${n} racers at the entrance. Press Start when you are.`;
  } else if (sim.finished) {
    statusState = 'done';
    const w = sim.agent(sim.winnerId);
    text = `Race over — ${w ? w.name : 'The winner'} was out first at ${formatTime(sim.winnerT)}. All ${n} racers are above ground.`;
  } else if (!sim.running) {
    statusState = 'paused';
    text = `Paused at ${formatTime(sim.t)}. Press Resume to keep exploring.`;
  } else {
    const pending = sim.pendingNames();
    if (pending.length) {
      statusState = 'thinking';
      text = `Clock paused — waiting for ${pending.join(' and ')} to choose a corridor.`;
    } else {
      statusState = 'running';
      const w = sim.agent(sim.winnerId);
      const ranking = sim.rankings();
      const leader = ranking.find((r) => !r.finished);
      if (w) {
        text = `Running — ${w.name} is out first at ${formatTime(sim.winnerT)}; ${n - doneCount} still underground.`;
      } else if (leader) {
        text = `Running — ${n} racers underground. ${leader.agent.name} is nearest the exit, ${formatMetres(leader.remaining)} away by the shortest route.`;
      } else {
        text = `Running — ${n} racers underground.`;
      }
    }
  }
  if (el.statusline.dataset.state !== statusState) el.statusline.dataset.state = statusState;
  setText(el.statusText, text);

  // Winner banner
  if (sim.winnerId) {
    const w = sim.agent(sim.winnerId);
    const html =
      `${escapeHtml(w.name)} is out first — <strong>${formatTime(sim.winnerT)}</strong>` +
      ` · ${formatMetres(w.distWalked)} walked · ${w.decisions} choices`;
    if (html !== lastBanner) {
      lastBanner = html;
      el.winnerText.innerHTML = html;
    }
    if (el.winnerBanner.hidden) el.winnerBanner.hidden = false;
  } else if (!el.winnerBanner.hidden) {
    el.winnerBanner.hidden = true;
    lastBanner = '';
  }

  // Map view chrome (who is highlighted)
  const selected = state.selectedId ? sim.agent(state.selectedId) : null;
  const focused = !!selected;
  if (el.mapView.classList.contains('is-focused') !== focused) el.mapView.classList.toggle('is-focused', focused);
  setText(el.mapViewLabel, selected ? `Map · only ${selected.name}'s walk` : 'Map · all racers');
  if (el.showAll.hidden === focused) el.showAll.hidden = !focused;
  if (el.standingsNote.dataset.mode !== (focused ? 'focused' : 'all')) {
    el.standingsNote.dataset.mode = focused ? 'focused' : 'all';
    el.standingsNote.textContent = focused
      ? `Only ${selected.name}'s memories are lit on the map. “Show all” restores every racer's explored corridors. “To exit” is the shortest possible distance left from where each racer is.`
      : 'Pick a racer to light only the corridors they have walked. “To exit” is the shortest possible distance left from where each racer is.';
  }
}

function updateLive(now) {
  updateChrome();
  updateLeaderboard();
  lastUi = now;
}

// ---------------------------------------------------------------------------
// Race configuration: apply, reset, start, pause
// ---------------------------------------------------------------------------

function fallbackName(cfg, i) {
  return `Racer ${i + 1}`;
}

function applyConfigs() {
  state.configs.forEach((c, i) => {
    c.name = String(c.name || '').trim().slice(0, 18) || fallbackName(c, i);
  });
  state.dirty = false;
  el.pendingNote.hidden = true;
  if (state.selectedId && !state.configs.some((c) => c.id === state.selectedId)) state.selectedId = null;
  sim.reset(state.configs);
  resetUiForRace();
  renderConfigCards();
}

function resetUiForRace() {
  if (state.selectedId && !sim.agent(state.selectedId)) state.selectedId = null;
  buildLeaderboardRows();
  clearFeed();
  lastBanner = '';
  forceUi();
}

function updatePendingNote() {
  el.pendingNote.hidden = !state.dirty;
}

function markDirty() {
  if (!state.dirty) {
    state.dirty = true;
    updatePendingNote();
  }
}

function onStartPause() {
  hideHint();
  if (sim.finished) return;
  if (!sim.started) {
    if (state.dirty) applyConfigs();
    sim.start();
  } else if (sim.running) {
    sim.pause();
    announce('Race paused.');
  } else {
    sim.resume();
    announce('Race resumed.');
  }
  forceUi();
}

function onReset() {
  applyConfigs();
  announce('Race reset. The racers are back at the entrance.');
  updateLive(performance.now());
}

// ---------------------------------------------------------------------------
// Racer cards (configuration panel)
// ---------------------------------------------------------------------------

function cfgById(id) {
  return state.configs.find((c) => c.id === id) || null;
}

function normUrl(v) {
  return String(v || '').trim().replace(/\/+$/, '').toLowerCase();
}

function syncProviderFromFields(card, cfg) {
  const p = PRESETS.find(
    (x) => x.id !== 'custom' && normUrl(x.baseUrl) === normUrl(cfg.baseUrl) && String(x.model).trim().toLowerCase() === String(cfg.model || '').trim().toLowerCase()
  );
  cfg.provider = p ? p.id : 'custom';
  if (card._refs.provider.value !== cfg.provider) card._refs.provider.value = cfg.provider;
}

function clearTest(card) {
  card._testSeq = (card._testSeq || 0) + 1;
  const out = card._refs.test;
  out.className = 'test-result';
  out.textContent = '';
  if (card._refs.testBtn) card._refs.testBtn.disabled = false;
}

function syncCard(card, cfg, fill = true) {
  const r = card._refs;
  const persona = personaFor(cfg.persona);
  const isLlm = cfg.mode === 'llm';
  if (fill) {
    r.name.value = cfg.name;
    r.mode.value = cfg.mode;
    if (r.persona) r.persona.value = cfg.persona;
    r.provider.value = cfg.provider || 'custom';
    r.baseUrl.value = cfg.baseUrl || '';
    r.model.value = cfg.model || '';
    r.apiKey.value = cfg.apiKey || '';
  }
  r.swatch.textContent = initialOf(cfg.name);
  r.role.textContent = isLlm
    ? `System One model · fallback: ${persona.title} navigator`
    : `${persona.title} · built-in navigator`;
  r.blurb.textContent = isLlm
    ? `Your endpoint answers one multiple-choice question at each junction. If it fails or stalls, the built-in ${persona.title.toLowerCase()} navigator takes over.`
    : persona.blurb;
  r.llm.hidden = !isLlm;
  const rm = card.querySelector('[data-act="remove"]');
  if (rm) rm.setAttribute('aria-label', `Remove ${cfg.name || 'racer'}`);
}

function createCard(cfg) {
  const card = document.createElement('article');
  card.className = 'agent-card';
  card.dataset.id = cfg.id;
  card.style.setProperty('--c', cfg.color);

  const modeId = `mode-${cfg.id}`;
  const personaId = `persona-${cfg.id}`;
  const provId = `prov-${cfg.id}`;
  const urlId = `url-${cfg.id}`;
  const modelId = `model-${cfg.id}`;
  const keyId = `key-${cfg.id}`;
  const nameId = `name-${cfg.id}`;

  card.innerHTML = `
    <div class="agent-head">
      <span class="agent-swatch" aria-hidden="true"></span>
      <div class="agent-heading">
        <input class="agent-name-input" id="${nameId}" type="text" maxlength="18" data-act="name" autocomplete="off" spellcheck="false" aria-label="Racer name" />
        <span class="agent-role" data-ref="role"></span>
      </div>
      <button type="button" class="icon-btn" data-act="remove" title="Remove this racer"><span aria-hidden="true">×</span></button>
    </div>
    <p class="agent-blurb" data-ref="blurb"></p>
    <div class="field">
      <label for="${modeId}">Mind</label>
      <select id="${modeId}" data-act="mode">
        <option value="local">Built-in navigator — keyless</option>
        <option value="llm">System One model — decision endpoint</option>
      </select>
    </div>
    <div class="field">
      <label for="${personaId}">Temperament</label>
      <select id="${personaId}" data-act="persona">
        ${PERSONA_IDS.map((id) => `<option value="${id}">${PERSONAS[id].title} — ${PERSONAS[id].blurb}</option>`).join('')}
      </select>
    </div>
    <div class="llm-fields" data-ref="llm" hidden>
      <div class="field">
        <label for="${provId}">Endpoint preset</label>
        <select id="${provId}" data-act="provider">
          ${PRESETS.map((p) => `<option value="${p.id}">${escapeHtml(p.label)}</option>`).join('')}
        </select>
      </div>
      <div class="field">
        <label for="${urlId}">Endpoint URL</label>
        <input id="${urlId}" type="url" data-act="baseUrl" inputmode="url" placeholder="https://api.openai.com/v1" autocomplete="off" spellcheck="false" />
      </div>
      <div class="field-row">
        <div class="field">
          <label for="${modelId}">Model</label>
          <input id="${modelId}" type="text" data-act="model" placeholder="gpt-4o-mini" autocomplete="off" spellcheck="false" />
        </div>
        <div class="field">
          <label for="${keyId}">API key (optional)</label>
          <input id="${keyId}" type="password" data-act="apiKey" placeholder="optional for local servers" autocomplete="off" spellcheck="false" />
        </div>
      </div>
      <p class="key-note">Any System One decision endpoint (<code>/v1/systemone</code>, as served by Ollama 0.40+ for models whose capability is <code>decision</code>). No chat template or API key is needed for a local model; if one is set, it stays in this tab's memory — never saved or logged. If the endpoint fails or takes over 20 s, the built-in navigator takes over for the rest of the race.</p>
      <div class="test-row">
        <button type="button" class="btn btn-small" data-act="test">Test connection</button>
        <span class="test-result" data-ref="test" role="status" aria-live="polite"></span>
      </div>
    </div>`;

  const testBtn = card.querySelector('[data-act="test"]');
  card._refs = {
    swatch: card.querySelector('.agent-swatch'),
    name: card.querySelector('[data-act="name"]'),
    role: card.querySelector('[data-ref="role"]'),
    blurb: card.querySelector('[data-ref="blurb"]'),
    mode: card.querySelector('[data-act="mode"]'),
    persona: card.querySelector('[data-act="persona"]'),
    provider: card.querySelector('[data-act="provider"]'),
    baseUrl: card.querySelector('[data-act="baseUrl"]'),
    model: card.querySelector('[data-act="model"]'),
    apiKey: card.querySelector('[data-act="apiKey"]'),
    llm: card.querySelector('[data-ref="llm"]'),
    test: card.querySelector('[data-ref="test"]'),
    testBtn,
  };
  syncCard(card, cfg, true);
  return card;
}

function renderConfigCards() {
  el.cards.innerHTML = '';
  for (const cfg of state.configs) el.cards.appendChild(createCard(cfg));
  updateAgentLimit();
}

function updateAgentLimit() {
  const n = state.configs.length;
  setText(el.agentLimit, `${n} of ${MAX_AGENTS} racers`);
  el.addAgent.disabled = n >= MAX_AGENTS;
  el.addAgent.title = n >= MAX_AGENTS ? `At most ${MAX_AGENTS} racers can race` : '';
  // A race needs at least two minds; lock the remove buttons at the floor.
  const canRemove = n > MIN_AGENTS;
  for (const rm of el.cards.querySelectorAll('[data-act="remove"]')) {
    rm.disabled = !canRemove;
    rm.title = canRemove ? 'Remove this racer' : `Keep at least ${MIN_AGENTS} racers`;
  }
}

function addAgent() {
  if (state.configs.length >= MAX_AGENTS) return;
  const seq = ++state.racerSeq;
  const cfg = {
    id: `racer-${seq}`,
    name: `Racer ${seq}`,
    color: AGENT_COLORS[state.configs.length % AGENT_COLORS.length],
    persona: PERSONA_IDS[state.configs.length % PERSONA_IDS.length],
    mode: 'local',
    baseUrl: '',
    model: '',
    apiKey: '',
    provider: 'custom',
  };
  state.configs.push(cfg);
  markDirty();
  renderConfigCards();
  updatePendingNote();
  const card = el.cards.querySelector(`[data-id="${cfg.id}"]`);
  if (card) {
    card.scrollIntoView({ block: 'nearest' });
    const input = card._refs.name;
    input.focus({ preventScroll: true });
    input.select();
  }
}

function removeAgent(id) {
  const cfg = cfgById(id);
  if (!cfg || state.configs.length <= MIN_AGENTS) return;
  state.configs = state.configs.filter((c) => c.id !== id);
  if (state.selectedId === id) state.selectedId = null;
  markDirty();
  renderConfigCards();
  updatePendingNote();
  forceUi();
}

function onCardInput(e) {
  const t = e.target.closest('[data-act]');
  const card = t && t.closest('.agent-card');
  const cfg = card && cfgById(card.dataset.id);
  if (!t || !cfg) return;
  const act = t.dataset.act;
  if (act === 'name') {
    cfg.name = t.value;
    card._refs.swatch.textContent = initialOf(t.value);
    const rm = card.querySelector('[data-act="remove"]');
    if (rm) rm.setAttribute('aria-label', `Remove ${t.value || 'racer'}`);
    markDirty();
  } else if (act === 'baseUrl' || act === 'model' || act === 'apiKey') {
    cfg[act] = t.value;
    if (act !== 'apiKey') {
      syncProviderFromFields(card, cfg);
      clearTest(card);
    }
    markDirty();
  }
}

function onCardChange(e) {
  const t = e.target.closest('[data-act]');
  const card = t && t.closest('.agent-card');
  const cfg = card && cfgById(card.dataset.id);
  if (!t || !cfg) return;
  const act = t.dataset.act;
  if (act === 'mode') {
    cfg.mode = t.value === 'llm' ? 'llm' : 'local';
    if (cfg.mode === 'llm') {
      if (!String(cfg.baseUrl || '').trim() || !String(cfg.model || '').trim()) {
        const p = PRESETS[0];
        cfg.provider = p.id;
        cfg.baseUrl = p.baseUrl;
        cfg.model = p.model;
      } else {
        syncProviderFromFields(card, cfg);
      }
    }
    clearTest(card);
    syncCard(card, cfg, true);
    markDirty();
  } else if (act === 'persona') {
    if (PERSONAS[t.value]) cfg.persona = t.value;
    syncCard(card, cfg, false);
    markDirty();
  } else if (act === 'provider') {
    cfg.provider = t.value;
    const p = PRESETS.find((x) => x.id === cfg.provider);
    if (p && p.id !== 'custom') {
      cfg.baseUrl = p.baseUrl;
      cfg.model = p.model;
      card._refs.baseUrl.value = p.baseUrl;
      card._refs.model.value = p.model;
      clearTest(card);
    }
    markDirty();
  } else if (act === 'baseUrl' || act === 'model') {
    cfg[act] = String(t.value || '').trim();
    syncProviderFromFields(card, cfg);
    clearTest(card);
    markDirty();
  }
}

async function runEndpointTest(card, cfg) {
  const r = card._refs;
  const seq = (card._testSeq = (card._testSeq || 0) + 1);
  const baseUrl = String(r.baseUrl.value || '').trim();
  const model = String(r.model.value || '').trim();
  const apiKey = String(r.apiKey.value || '').trim();
  if (!baseUrl || !model) {
    r.test.className = 'test-result err';
    r.test.textContent = 'Enter an endpoint URL and a model first.';
    return;
  }
  try {
    normalizeSystemOneUrl(baseUrl);
  } catch (err) {
    r.test.className = 'test-result err';
    r.test.textContent = err.message;
    return;
  }
  r.testBtn.disabled = true;
  r.test.className = 'test-result';
  r.test.textContent = 'Contacting endpoint…';
  const res = await testEndpoint({ baseUrl, model, apiKey });
  if (card._testSeq !== seq || !card.isConnected) return;
  r.testBtn.disabled = false;
  if (res.ok) {
    r.test.className = 'test-result ok';
    r.test.textContent = `Reachable in ${res.ms} ms — chose ${res.text || 'an option'}.`;
  } else {
    r.test.className = 'test-result err';
    r.test.textContent = `Failed after ${res.ms} ms — ${res.error}`;
  }
  void cfg;
}

function onCardClick(e) {
  const t = e.target.closest('button[data-act]');
  const card = t && t.closest('.agent-card');
  const cfg = card && cfgById(card.dataset.id);
  if (!t || !cfg) return;
  if (t.dataset.act === 'remove') removeAgent(cfg.id);
  else if (t.dataset.act === 'test') runEndpointTest(card, cfg);
}

// ---------------------------------------------------------------------------
// Event wiring
// ---------------------------------------------------------------------------

function wireEvents() {
  el.start.addEventListener('click', onStartPause);
  el.reset.addEventListener('click', onReset);

  // Tempo: a radio group with roving tabindex and arrow-key selection.
  el.speedGroup.addEventListener('click', (e) => {
    const b = e.target.closest('.speed-btn');
    if (b) setSpeed(Number(b.dataset.speed));
  });
  el.speedGroup.addEventListener('keydown', (e) => {
    const i = speedButtons.indexOf(document.activeElement);
    if (i === -1) return;
    let j = -1;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') j = (i + 1) % speedButtons.length;
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') j = (i - 1 + speedButtons.length) % speedButtons.length;
    else if (e.key === 'Home') j = 0;
    else if (e.key === 'End') j = speedButtons.length - 1;
    if (j === -1) return;
    e.preventDefault();
    setSpeed(Number(speedButtons[j].dataset.speed));
    speedButtons[j].focus();
  });

  el.leaderboard.addEventListener('click', (e) => {
    const pick = e.target.closest('.racer-pick');
    if (!pick) return;
    const li = pick.closest('.racer');
    const id = li && li.dataset.id;
    if (!id) return;
    state.selectedId = state.selectedId === id ? null : id;
    forceUi();
  });

  el.showAll.addEventListener('click', () => {
    state.selectedId = null;
    forceUi();
  });

  el.zoomIn.addEventListener('click', () => map.zoomBy(1.25));
  el.zoomOut.addEventListener('click', () => map.zoomBy(0.8));
  el.zoomFit.addEventListener('click', () => map.fit());

  for (const evName of ['pointerdown', 'wheel', 'keydown']) {
    el.canvas.addEventListener(evName, hideHint, { passive: true });
  }

  el.addAgent.addEventListener('click', addAgent);
  el.cards.addEventListener('input', onCardInput);
  el.cards.addEventListener('change', onCardChange);
  el.cards.addEventListener('click', onCardClick);

  // Sources & method dialog: native modal (Esc + focus handled by the browser),
  // plus a click on the backdrop to dismiss in engines without `closedby`.
  el.about.addEventListener('click', () => el.dialog.showModal());
  el.closeAbout.addEventListener('click', () => el.dialog.close());
  el.dialog.addEventListener('click', (e) => {
    if (e.target !== el.dialog) return;
    const r = el.dialog.getBoundingClientRect();
    const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
    if (!inside) el.dialog.close();
  });

  if (typeof reducedMotion.addEventListener === 'function') {
    reducedMotion.addEventListener('change', (e) => {
      map.reducedMotion = e.matches;
    });
  }
}

// ---------------------------------------------------------------------------
// Frame loop
// ---------------------------------------------------------------------------

function tick(now) {
  const dtReal = Math.min(0.12, Math.max(0, (now - lastFrame) / 1000));
  lastFrame = now;

  if (sim.started && !sim.finished && sim.running) {
    // Move any decisions that have arrived, then advance the world only when
    // no model is still deciding. The clock therefore never runs while a
    // racer is waiting on its endpoint.
    sim.applyResolved();
    if (!sim.hasPendingLLM()) {
      sim.step(dtReal * state.speed);
    }
  }

  map.render(now);
  if (now - lastUi > 90) updateLive(now);
  requestAnimationFrame(tick);
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

sim = new Simulation(graph, state.configs, { onEvent: handleEvent });
map = new MapView(el.canvas, {
  graph,
  getAgents: () => sim.agents,
  getSelected: () => state.selectedId,
  getWinner: () => sim.winnerId,
  reducedMotion: reducedMotion.matches,
});

resetUiForRace();
renderConfigCards();
updatePendingNote();
setSpeed(state.speed);
wireEvents();

updateLive(performance.now());
lastFrame = performance.now();
requestAnimationFrame(tick);
