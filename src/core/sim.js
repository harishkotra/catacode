// Race simulation: continuous movement on the tunnel graph, per-agent memory,
// junction decisions (built-in local navigator or a System One decision
// model), encounters, trails and the leaderboard. No DOM dependencies — the
// UI drives step()/applyResolved() from requestAnimationFrame and a Node test
// can drive the exact same simulation headlessly.

import { headingOf, compass8, turnLabel, normAngle, makeRng } from './graph.js';
import { localDecide, personaFor, PERSONA_IDS } from './nav.js';
import { requestDecision } from './llm.js';

// Simulated running pace in metres per simulated second. Faster than a real
// walk so that a full race watched at 16× lasts a minute or two.
export const SPEED_MPS = 4.8;
export const SPEEDS = [1, 2, 4, 8, 16];

// The roster is user-defined: no racer is baked in. At least two are needed
// for a race; the ceiling keeps the leaderboard and the map legible.
export const MIN_AGENTS = 2;
export const MAX_AGENTS = 6;
export const AGENT_COLORS = ['#f5b45c', '#5fc8f2', '#b79bf7', '#7fdc8a', '#f58ab2', '#e6dd6a'];

/** A fresh roster: generic, renameable racers running the built-in navigator. */
export function defaultAgentConfigs(count = MIN_AGENTS) {
  const n = Math.max(MIN_AGENTS, Math.min(MAX_AGENTS, Number(count) || MIN_AGENTS));
  return Array.from({ length: n }, (_, i) => ({
    id: `racer-${i + 1}`,
    name: `Racer ${i + 1}`,
    color: AGENT_COLORS[i % AGENT_COLORS.length],
    persona: PERSONA_IDS[i % PERSONA_IDS.length],
    mode: 'local',
    baseUrl: '',
    model: '',
    apiKey: '',
    provider: 'custom',
  }));
}

export function ordinal(n) {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

function isLlmReady(c) {
  return c.mode === 'llm' && String(c.baseUrl || '').trim() !== '' && String(c.model || '').trim() !== '';
}

export class Simulation {
  /**
   * @param {object} graph   built by buildGraph()
   * @param {Array}  configs agent configurations
   * @param {object} opts    { seed, llmFn, onEvent }
   */
  constructor(graph, configs, opts = {}) {
    this.graph = graph;
    this.llmFn = opts.llmFn || requestDecision;
    this.onEvent = opts.onEvent || null;
    this.baseSeed = opts.seed ?? ((Math.random() * 0x7fffffff) | 0);
    this.gen = 0;
    this.tokenSeq = 0;
    this.reset(configs);
  }

  reset(configs) {
    if (configs) this.configs = configs.map((c) => ({ ...c }));
    this.gen++;
    this.tokenSeq = 0;
    // Fixed when opts.seed is supplied (reproducible tests); otherwise each
    // Reset advances to a fresh-but-derived seed so a re-run differs.
    this.seed = (this.baseSeed + Math.imul(this.gen, 0x9e3779b1)) >>> 0;
    this.t = 0;
    this.running = false;
    this.started = false;
    this.finished = false;
    this.winnerId = null;
    this.winnerT = null;
    this.finishOrder = [];
    this.events = [];
    this._encounters = new Map();
    const g = this.graph;
    const start = g.nodes.get(g.startId);
    this.agents = this.configs.map((c, i) => {
      const persona = personaFor(c.persona);
      const llmActive = isLlmReady(c);
      return {
        id: c.id,
        name: c.name || `Agent ${i + 1}`,
        color: c.color || AGENT_COLORS[i % AGENT_COLORS.length],
        persona: persona.id,
        personaTitle: persona.title,
        personaBlurb: persona.blurb,
        llmRequested: c.mode === 'llm',
        mode: llmActive ? 'llm' : 'local',
        endpoint: { baseUrl: (c.baseUrl || '').trim(), model: (c.model || '').trim(), apiKey: c.apiKey || '' },
        rng: makeRng((this.seed ^ Math.imul(i + 1, 0x9e3779b1)) >>> 0),
        // movement
        nodeId: g.startId,
        fromNode: g.startId,
        toNode: g.startId,
        edgeId: null,
        edgeLen: 0,
        distOnEdge: 0,
        arrivedBy: null,
        pos: { x: start.x, y: start.y },
        heading: 0,
        status: 'ready',
        // progress + telemetry
        elapsed: 0,
        finishT: null,
        rank: null,
        distWalked: 0,
        decisions: 0,
        explored: new Set(),
        visited: new Set(),
        traversals: new Map(),
        seenDeadEnds: new Set(),
        target: null,
        memory: [],
        thoughts: [],
        thought: '',
        trail: [[start.x, start.y]],
        _trailAcc: 0,
        // decision-endpoint state
        pending: null,
        resolved: null,
        token: 0,
        pendingSince: 0,
        llmOk: 0,
        llmFail: 0,
        llmMs: 0,
        error: null,
      };
    });
    this._byId = new Map(this.agents.map((a) => [a.id, a]));
  }

  agent(id) {
    return this._byId.get(id);
  }

  /** True while any racer is waiting for its decision endpoint. The world freezes. */
  hasPendingLLM() {
    return this.agents.some((a) => a.status === 'deciding' && !a.resolved);
  }

  pendingNames() {
    return this.agents.filter((a) => a.status === 'deciding' && !a.resolved).map((a) => a.name);
  }

  _emit(type, agent, text, extra) {
    const ev = { t: this.t, type, agentId: agent ? agent.id : null, text, ...(extra || {}) };
    this.events.push(ev);
    // Keep a generous rolling history (enough for a full multi-racer race in
    // tests and replays); the visible field log is capped separately by the UI.
    if (this.events.length > 6000) this.events.splice(0, this.events.length - 6000);
    if (this.onEvent) {
      try {
        this.onEvent(ev, this);
      } catch {
        /* UI errors must never break the race */
      }
    }
  }

  start() {
    if (this.started || this.finished) return false;
    this.started = true;
    this.running = true;
    this._emit('start', null, 'The race begins — the stairs fall silent behind them.');
    for (const a of this.agents) this._beginAgent(a);
    return true;
  }

  pause() {
    if (!this.started || this.finished) return;
    this.running = false;
  }

  resume() {
    if (!this.started || this.finished) return;
    this.running = true;
  }

  _beginAgent(a) {
    const g = this.graph;
    const options = g.adj.get(g.startId).slice();
    this._decideAt(a, g.startId, null, options);
  }

  // ---------------------------------------------------------------- briefing
  _buildBrief(a, nodeId, fromEdge, options) {
    const g = this.graph;
    const node = g.nodes.get(nodeId);
    const exit = g.nodes.get(g.exitId);
    const bearing = headingOf(exit.x - node.x, exit.y - node.y);
    const distM = Math.max(5, Math.round(Math.hypot(exit.x - node.x, exit.y - node.y) / 5) * 5);
    const arrivalHeading = fromEdge ? g.arrivalHeading(fromEdge, nodeId) : null;
    const exits = options.map((o, i) => {
      const d = {
        n: i + 1,
        heading: compass8(o.heading),
        length_m: Math.max(3, Math.round(o.len)),
      };
      if (arrivalHeading != null) d.turn = turnLabel(normAngle(o.heading - arrivalHeading));
      d.terrain = o.edge.zone === 'fiction' ? 'invented extension (not on the 1857 map)' : '1857 survey';
      d.walked = a.explored.has(o.edgeId) ? 'yes — you would backtrack' : 'no';
      if (a.explored.has(o.edgeId)) {
        d.leads_to = a.visited.has(o.to) ? 'a junction you have visited before' : 'somewhere you have walked through';
      }
      return d;
    });
    const brief = {
      junction: `J${nodeId}`,
      arrived_by: fromEdge
        ? {
            heading: compass8(arrivalHeading),
            length_m: Math.round(fromEdge.len),
            terrain: fromEdge.zone === 'fiction' ? 'invented extension' : '1857 survey',
          }
        : 'the stairs down from the street — this is the race start, the Denfert-Rochereau entrance',
      exits,
      exit_bearing: compass8(bearing),
      exit_distance_m: distM,
      walked_m: Math.round(a.distWalked),
      junctions_decided: a.decisions,
      memory: a.memory.slice(-8),
      last_thoughts: a.thoughts.slice(-4),
    };
    return brief;
  }

  // ---------------------------------------------------------------- deciding
  _decideAt(a, nodeId, fromEdge, options) {
    a.decisions++;
    if (a.mode === 'llm') {
      this._requestLLM(a, nodeId, fromEdge, options);
      return;
    }
    const res = localDecide(this.graph, { explored: a.explored, visited: a.visited, target: a.target }, {
      nodeId,
      fromEdge: fromEdge ? fromEdge.id : null,
      rng: a.rng,
      exitId: this.graph.exitId,
      persona: a.persona,
    });
    a.target = res.target ?? null;
    const edgeId = options.some((o) => o.edgeId === res.edgeId) ? res.edgeId : options[0].edgeId;
    const thought = res.thought || '';
    if (thought) {
      a.thought = thought;
      a.thoughts.push(thought);
      if (a.thoughts.length > 8) a.thoughts.shift();
    }
    this._emit('decision', a, `${a.name} · ${thought || 'takes a corridor'}`, { thought, mode: 'local' });
    this._depart(a, edgeId);
  }

  _requestLLM(a, nodeId, fromEdge, options) {
    const gen = this.gen;
    const token = ++this.tokenSeq;
    a.status = 'deciding';
    a.resolved = null;
    a.token = token;
    a.pendingSince = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const brief = this._buildBrief(a, nodeId, fromEdge, options);
    const cfg = { ...a.endpoint };
    const t0 = a.pendingSince;
    const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

    Promise.resolve()
      .then(() => this.llmFn(cfg, a.name, brief))
      .then((res) => {
        if (gen !== this.gen || a.token !== token) return;
        const opt = options[Number(res.choice) - 1];
        if (!opt) throw new Error('The model picked an exit that does not exist');
        a.resolved = {
          edgeId: opt.edgeId,
          thought: res.thought || `Takes exit ${res.choice}.`,
          note: res.note || '',
          ms: Math.round(now() - t0),
          error: null,
          target: null,
        };
      })
      .catch((err) => {
        if (gen !== this.gen || a.token !== token) return;
        // The endpoint failed: the same local navigator keyless racers use steps in.
        const fb = localDecide(this.graph, { explored: a.explored, visited: a.visited, target: a.target }, {
          nodeId,
          fromEdge: fromEdge ? fromEdge.id : null,
          rng: a.rng,
          exitId: this.graph.exitId,
          persona: a.persona,
        });
        const edgeId = options.some((o) => o.edgeId === fb.edgeId) ? fb.edgeId : options[0].edgeId;
        a.resolved = {
          edgeId,
          thought: fb.thought || 'Falling back on instinct.',
          note: '',
          ms: Math.round(now() - t0),
          error: String((err && err.message) || err || 'Unknown error').slice(0, 180),
          target: fb.target ?? null,
          fallback: true,
        };
      });
  }

  /** Move every resolved endpoint decision into motion. Call before step(). */
  applyResolved() {
    let changed = false;
    for (const a of this.agents) {
      if (a.status !== 'deciding' || !a.resolved) continue;
      const r = a.resolved;
      a.resolved = null;
      changed = true;
      a.llmMs = r.ms;
      if (r.error) {
        a.llmFail++;
        a.error = r.error;
        // One failed call is enough: finish the race on the built-in
        // navigator rather than pausing the clock at every later junction.
        a.mode = 'local';
        this._emit('fallback', a, `${a.name}: decision endpoint unavailable (${r.error}). The built-in navigator takes over.`);
      } else {
        a.llmOk++;
        a.error = null;
      }
      const thought = r.thought || 'Takes a corridor.';
      a.thought = thought;
      a.thoughts.push(thought);
      if (a.thoughts.length > 8) a.thoughts.shift();
      if (r.note) {
        a.memory.push(r.note);
        if (a.memory.length > 10) a.memory.shift();
      }
      a.target = r.target ?? null;
      this._emit('decision', a, `${a.name} · ${thought}`, {
        thought,
        mode: r.error ? 'fallback' : 'llm',
        ms: r.ms,
      });
      this._depart(a, r.edgeId);
    }
    return changed;
  }

  _depart(a, edgeId) {
    const g = this.graph;
    const list = g.adj.get(a.nodeId) || [];
    const inc = list.find((o) => o.edgeId === edgeId);
    if (!inc) {
      // should never happen; stay put safely
      a.status = 'deciding';
      a.resolved = { edgeId: list[0].edgeId, thought: 'Reconsidering…', note: '', ms: 0, error: null, target: null };
      return;
    }
    a.fromNode = a.nodeId;
    a.toNode = inc.to;
    a.edgeId = edgeId;
    a.edgeLen = inc.len;
    a.distOnEdge = 0;
    a.status = 'moving';
    a._trailAcc = 999; // force a trail vertex at the junction
    this._updatePos(a, 0);
  }

  // ---------------------------------------------------------------- movement
  _pushTrail(a, x, y) {
    const last = a.trail[a.trail.length - 1];
    if (!last || Math.hypot(x - last[0], y - last[1]) > 0.25) {
      a.trail.push([Math.round(x * 100) / 100, Math.round(y * 100) / 100]);
      if (a.trail.length > 3000) a.trail.splice(0, 500);
    }
  }

  _updatePos(a, moved) {
    const g = this.graph;
    if (a.status === 'moving' && a.edgeId) {
      const p = g.pointOnEdge(g.edges.get(a.edgeId), a.fromNode, a.distOnEdge);
      a.pos.x = p.x;
      a.pos.y = p.y;
      a.heading = p.heading;
      a._trailAcc += moved;
      if (a._trailAcc >= 2.5) {
        a._trailAcc = 0;
        this._pushTrail(a, p.x, p.y);
      }
    }
  }

  _arrive(a) {
    const g = this.graph;
    const edge = g.edges.get(a.edgeId);
    const u = a.toNode;
    const node = g.nodes.get(u);
    a.explored.add(edge.id);
    a.traversals.set(edge.id, (a.traversals.get(edge.id) || 0) + 1);
    a.visited.add(u);
    a.arrivedBy = edge.id;
    a.nodeId = u;
    a.fromNode = u;
    a.toNode = u;
    a.pos.x = node.x;
    a.pos.y = node.y;
    a.distOnEdge = 0;
    a.edgeId = null;
    a._trailAcc = 0;
    this._pushTrail(a, node.x, node.y);

    if (u === g.exitId) {
      this._finish(a);
      return;
    }

    const adj = g.adj.get(u);
    const options = adj.filter((o) => o.edgeId !== edge.id);
    if (options.length === 0) {
      // Cul-de-sac: no choice, turn around.
      if (!a.seenDeadEnds.has(u)) {
        a.seenDeadEnds.add(u);
        a.memory.push(`J${u} is a dead end — I had to turn back.`);
        if (a.memory.length > 10) a.memory.shift();
        this._emit('deadend', a, `${a.name} hits a dead end and turns back.`);
      }
      this._depart(a, adj[0].edgeId);
      return;
    }
    if (options.length === 1) {
      this._depart(a, options[0].edgeId);
      return;
    }
    this._decideAt(a, u, edge, options);
  }

  _finish(a) {
    const g = this.graph;
    a.status = 'finished';
    a.finishT = this.t;
    a.edgeId = null;
    a.target = null;
    this.finishOrder.push(a.id);
    a.rank = this.finishOrder.length;
    a.pos.x = g.nodes.get(g.exitId).x;
    a.pos.y = g.nodes.get(g.exitId).y;
    if (!this.winnerId) {
      this.winnerId = a.id;
      this.winnerT = this.t;
      this._emit('winner', a, `${a.name} reaches the exit first — ${ordinal(a.rank)} out.`);
    } else {
      this._emit('finish', a, `${a.name} leaves the catacombs ${ordinal(a.rank)}, later than the winner.`);
    }
  }

  _advanceAgent(a, dt) {
    if (a.status !== 'moving') return;
    let move = SPEED_MPS * dt;
    let guard = 0;
    while (move > 1e-9 && a.status === 'moving' && guard++ < 12) {
      const remain = a.edgeLen - a.distOnEdge;
      if (move < remain) {
        a.distOnEdge += move;
        a.distWalked += move;
        this._updatePos(a, move);
        move = 0;
      } else {
        a.distWalked += remain;
        a.distOnEdge = a.edgeLen;
        move -= remain;
        this._arrive(a);
      }
    }
  }

  _checkEncounters() {
    if (this.t < 8) return;
    const active = this.agents.filter((a) => a.status !== 'finished');
    for (let i = 0; i < active.length; i++) {
      for (let j = i + 1; j < active.length; j++) {
        const A = active[i], B = active[j];
        if (Math.hypot(A.pos.x - B.pos.x, A.pos.y - B.pos.y) < 8) {
          const key = A.id < B.id ? `${A.id}|${B.id}` : `${B.id}|${A.id}`;
          const last = this._encounters.get(key);
          if (last == null || this.t - last > 35) {
            this._encounters.set(key, this.t);
            this._emit('encounter', A, `${A.name} and ${B.name} pass within a few metres of each other — no words exchanged.`, { otherId: B.id });
          }
        }
      }
    }
  }

  /**
   * Advance the race by dt simulated seconds. Call only when running and when
   * applyResolved() reports nothing to apply and hasPendingLLM() is false.
   */
  step(dt) {
    if (this.finished || !this.started || !this.running) return;
    this.t += dt;
    for (const a of this.agents) {
      this._advanceAgent(a, dt);
      if (a.status === 'finished' && a.elapsed < a.finishT) a.elapsed = a.finishT;
      else if (a.status !== 'finished') a.elapsed = this.t;
    }
    this._checkEncounters();
    if (this.agents.every((a) => a.status === 'finished')) {
      this.finished = true;
      this.running = false;
      const w = this.agent(this.winnerId);
      this._emit('raceover', w, `Race over — ${w ? w.name : 'The winner'} is out.`);
    }
  }

  // ---------------------------------------------------------------- rankings
  _remaining(a) {
    const g = this.graph;
    if (a.status === 'finished') return 0;
    if (a.status === 'moving' && a.edgeId) {
      return a.edgeLen - a.distOnEdge + (g.distToExit.get(a.toNode) ?? 0);
    }
    return g.distToExit.get(a.nodeId) ?? 0;
  }

  /** Live standings: finishers first (by finish time), then fewest metres remaining. */
  rankings() {
    return this.agents
      .map((a) => ({ agent: a, remaining: this._remaining(a), finished: a.status === 'finished' }))
      .sort((p, q) => {
        if (p.finished !== q.finished) return p.finished ? -1 : 1;
        if (p.finished) return p.agent.finishT - q.agent.finishT;
        return p.remaining - q.remaining || q.agent.distWalked - p.agent.distWalked;
      });
  }
}
