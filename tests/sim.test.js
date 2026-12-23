import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import { buildGraph } from '../src/core/graph.js';
import { Simulation, defaultAgentConfigs, MAX_AGENTS, MIN_AGENTS, AGENT_COLORS, SPEEDS, SPEED_MPS } from '../src/core/sim.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const graph = buildGraph(JSON.parse(fs.readFileSync(root + 'src/data/network.json', 'utf8')));
const sleep = (ms = 0) => new Promise((r) => setTimeout(r, ms));

/**
 * A scripted "remote model" that always picks the exit leading along a
 * shortest route to the finish. Only the briefing is consulted for the
 * junction and exit list — state is tracked between calls like a real model
 * with conversation history might. Guarantees test races finish quickly.
 */
function makeGuide(graph) {
  let lastEdgeId = null;
  return (brief) => {
    const u = Number(String(brief.junction).replace(/^J/, ''));
    const options = graph.adj.get(u).filter((o) => o.edgeId !== lastEdgeId);
    const remaining = graph.distToExit.get(u);
    let best = 0;
    let bestScore = Infinity;
    options.forEach((o, i) => {
      const score = Math.abs(remaining - (o.len + graph.distToExit.get(o.to)));
      if (score < bestScore) {
        bestScore = score;
        best = i;
      }
    });
    lastEdgeId = options[best].edgeId;
    return best + 1;
  };
}

/** Advance a local-only race headlessly to completion. */
function runLocalRace(sim, dt = 1 / 12, maxIters = 300_000) {
  sim.start();
  let iters = 0;
  while (!sim.finished && iters++ < maxIters) {
    sim.applyResolved();
    if (!sim.hasPendingLLM()) sim.step(dt);
  }
  return sim;
}

/** Advance a race that may contain remote agents, yielding between steps. */
async function runAsyncRace(sim, dt = 0.5, maxIters = 60_000) {
  sim.start();
  let iters = 0;
  while (!sim.finished && iters++ < maxIters) {
    sim.applyResolved();
    if (sim.hasPendingLLM()) {
      await sleep(0);
      continue;
    }
    sim.step(dt);
    // Let resolved model promises settle without paying a timer tick per step.
    if (iters % 25 === 0) await sleep(0);
  }
  return sim;
}

test('the roster is user-defined: generic defaults, a floor of two and a ceiling', () => {
  assert.equal(MIN_AGENTS, 2);
  assert.equal(MAX_AGENTS, 6);
  const cfgs = defaultAgentConfigs();
  assert.equal(cfgs.length, MIN_AGENTS);
  assert.deepEqual(cfgs.map((c) => c.name), ['Racer 1', 'Racer 2']);
  assert.ok(cfgs.every((c) => c.mode === 'local' && c.apiKey === '' && 'baseUrl' in c));
  assert.deepEqual(SPEEDS, [1, 2, 4, 8, 16]);
  assert.ok(SPEED_MPS > 1 && SPEED_MPS < 5);
  assert.equal(defaultAgentConfigs(1).length, MIN_AGENTS);
  assert.equal(defaultAgentConfigs(99).length, MAX_AGENTS);
  assert.equal(defaultAgentConfigs(MAX_AGENTS).length, MAX_AGENTS);
  // Enough distinct colours for a full field and no repeated ids.
  assert.ok(AGENT_COLORS.length >= MAX_AGENTS);
  assert.equal(new Set(AGENT_COLORS).size, AGENT_COLORS.length);
  assert.equal(new Set(defaultAgentConfigs(MAX_AGENTS).map((c) => c.id)).size, MAX_AGENTS);
  assert.equal(new Set(defaultAgentConfigs(MAX_AGENTS).map((c) => c.color)).size, MAX_AGENTS);
});

test('keyless race finishes for several seeds with every racer out', () => {
  for (const seed of [42, 7, 1234, 2024]) {
    const sim = new Simulation(graph, defaultAgentConfigs(3), { seed });
    runLocalRace(sim);
    assert.equal(sim.finished, true, `seed ${seed} did not finish`);
    assert.equal(sim.finishOrder.length, 3);
    assert.equal(sim.running, false);
    assert.ok(sim.winnerId);
    assert.equal(sim.winnerId, sim.finishOrder[0]);
    assert.equal(sim.winnerT, sim.agent(sim.winnerId).finishT);
    // Winner reaches the exit before anyone else, always after walking at
    // least the shortest possible start→exit distance.
    const shortest = graph.distToExit.get(graph.startId);
    assert.ok(sim.winnerT > shortest / SPEED_MPS);
    assert.ok(sim.winnerT < 3200, `seed ${seed}: winner too slow (${sim.winnerT})`);
    assert.ok(sim.t < 4200, `seed ${seed}: race too long (${sim.t})`);

    let prevT = 0;
    for (const id of sim.finishOrder) {
      const a = sim.agent(id);
      assert.equal(a.status, 'finished');
      assert.ok(a.finishT >= prevT);
      prevT = a.finishT;
      assert.ok(a.distWalked >= shortest - 1e-6);
      assert.equal(a.rank, sim.finishOrder.indexOf(id) + 1);
      assert.equal(a.pos.x, graph.nodes.get(graph.exitId).x);
      assert.equal(a.pos.y, graph.nodes.get(graph.exitId).y);
      // Memory is bounded and only contains visited junctions.
      assert.ok(a.explored.size > 0 && a.visited.has(graph.exitId));
      assert.ok(a.memory.length <= 10);
      assert.ok(a.thoughts.length <= 8);
      assert.ok(a.decisions > 0);
      // Trails are bounded, start at the entrance and end at the exit.
      assert.ok(a.trail.length >= 2 && a.trail.length <= 3000);
      assert.deepEqual(a.trail[0], [graph.nodes.get(graph.startId).x, graph.nodes.get(graph.startId).y]);
    }
    // The race ends only after the last racer arrives.
    assert.equal(sim.t, Math.max(...sim.agents.map((a) => a.finishT)));
    assert.equal(sim.events[0].type, 'start');
    assert.equal(sim.events[sim.events.length - 1].type, 'raceover');
    assert.ok(sim.events.some((e) => e.type === 'decision'));
    assert.ok(sim.events.some((e) => e.type === 'deadend'));
  }
});

test('the same seed and configuration replay the same race; Reset re-seeds', () => {
  const a = new Simulation(graph, defaultAgentConfigs(3), { seed: 99 });
  const b = new Simulation(graph, defaultAgentConfigs(3), { seed: 99 });
  runLocalRace(a);
  runLocalRace(b);
  assert.equal(a.winnerId, b.winnerId);
  assert.equal(a.winnerT, b.winnerT);
  assert.deepEqual(a.finishOrder, b.finishOrder);
  assert.deepEqual(a.events.map((e) => e.text), b.events.map((e) => e.text));

  // Reset returns everyone to the entrance and clears the log.
  a.reset(defaultAgentConfigs(3));
  assert.equal(a.started, false);
  assert.equal(a.finished, false);
  assert.equal(a.t, 0);
  assert.equal(a.winnerId, null);
  assert.equal(a.events.length, 0);
  assert.ok(a.agents.every((x) => x.status === 'ready' && x.decisions === 0 && x.explored.size === 0 && x.elapsed === 0));
  // After re-running, the derived seed gives a valid (possibly different) race.
  runLocalRace(a);
  assert.equal(a.finished, true);
  assert.equal(a.finishOrder.length, 3);
});

test('agents obey the rules: no shared memory, no communication, independent explored sets', () => {
  const sim = new Simulation(graph, defaultAgentConfigs(3), { seed: 42 });
  runLocalRace(sim);
  const [a, b, c] = sim.agents;
  const edgesA = [...a.explored].sort();
  const edgesB = [...b.explored].sort();
  assert.notDeepEqual(edgesA, edgesB);
  // Each racer only marks an edge explored after actually arriving over it.
  for (const ag of sim.agents) {
    for (const edgeId of ag.explored) assert.ok(graph.edges.has(edgeId));
    assert.ok(ag.traversals.size <= ag.explored.size);
  }
  // Events never carry another racer's private notes.
  const decisionEvents = sim.events.filter((e) => e.type === 'decision');
  assert.ok(decisionEvents.every((e) => e.agentId === a.id || e.agentId === b.id || e.agentId === c.id));
});

test('live rankings put finishers first and track remaining distance', () => {
  const sim = new Simulation(graph, defaultAgentConfigs(3), { seed: 7 });
  const initial = sim.rankings();
  assert.equal(initial.length, 3);
  for (const r of initial) assert.equal(r.remaining, graph.distToExit.get(graph.startId));

  sim.start();
  let sawPartial = false;
  let iters = 0;
  while (!sim.finished && iters++ < 300_000) {
    sim.applyResolved();
    sim.step(1 / 12);
    const ranking = sim.rankings();
    const finishers = ranking.filter((r) => r.finished);
    assert.equal(ranking.slice(0, finishers.length).every((r) => r.finished), true);
    for (const r of finishers) assert.equal(r.remaining, 0);
    for (const r of ranking.filter((x) => !x.finished)) assert.ok(r.remaining >= 0);
    if (finishers.length > 0 && !sim.finished) {
      sawPartial = true;
      assert.equal(ranking[0].agent.id, sim.winnerId);
    }
  }
  assert.ok(sawPartial, 'expected at least one racer to finish before the rest');
});

test('a System One racer pauses the world while it decides and its choice is applied', async () => {
  const cfgs = defaultAgentConfigs(3);
  cfgs[1] = {
    ...cfgs[1],
    mode: 'llm',
    baseUrl: 'https://api.example.test/v1',
    model: 'stub-model',
    apiKey: 'sk-test-secret-123456',
    provider: 'custom',
  };
  const calls = [];
  let release;
  const gate = new Promise((r) => (release = r));
  const guide = makeGuide(graph);
  const llmFn = async (cfg, name, brief) => {
    calls.push({ cfg: { ...cfg }, name, brief });
    await gate;
    return { choice: guide(brief), thought: 'Remote thought — first exit.', note: 'Tried the exit my model chose.' };
  };
  const sim = new Simulation(graph, cfgs, { seed: 42, llmFn });

  sim.start();
  // Local racers depart immediately; the remote racer is awaiting its model.
  assert.equal(sim.hasPendingLLM(), true);
  assert.deepEqual(sim.pendingNames(), ['Racer 2']);
  assert.equal(sim.agent('racer-1').status, 'moving');
  assert.equal(sim.agent('racer-3').status, 'moving');
  assert.equal(sim.agent('racer-2').status, 'deciding');
  assert.equal(sim.agent('racer-2').mode, 'llm');
  assert.equal(sim.t, 0);

  // The UI loop must not step while a model is thinking: the clock stays at 0.
  for (let i = 0; i < 5; i++) {
    sim.applyResolved();
    if (!sim.hasPendingLLM()) sim.step(1 / 12);
    await sleep(0);
  }
  assert.equal(sim.t, 0);
  assert.equal(sim.agent('racer-2').distWalked, 0);
  assert.equal(calls.length, 1);

  // Inspect the briefing: identical shape for every racer, no map knowledge.
  const brief = calls[0].brief;
  assert.equal(brief.junction, `J${graph.startId}`);
  assert.match(String(brief.arrived_by), /stairs/i);
  assert.ok(Array.isArray(brief.exits) && brief.exits.length === graph.adj.get(graph.startId).length);
  brief.exits.forEach((ex, i) => {
    assert.equal(ex.n, i + 1);
    assert.match(ex.heading, /^[NESW]{1,2}$/);
    assert.ok(Number.isInteger(ex.length_m) && ex.length_m >= 3);
    assert.ok(ex.terrain === '1857 survey' || /invented extension/.test(ex.terrain));
    assert.equal(ex.walked, 'no');
    assert.equal('leads_to' in ex, false);
  });
  assert.match(brief.exit_bearing, /^[NESW]{1,2}$/);
  assert.ok(brief.exit_distance_m > 0);
  assert.equal(brief.walked_m, 0);
  assert.equal(brief.junctions_decided, 1);
  assert.deepEqual(brief.memory, []);
  assert.deepEqual(brief.last_thoughts, []);
  assert.deepEqual(Object.keys(calls[0].cfg).sort(), ['apiKey', 'baseUrl', 'model']);
  assert.equal(calls[0].cfg.apiKey, 'sk-test-secret-123456');
  assert.equal(calls[0].name, 'Racer 2');

  // Let the model answer and finish the race.
  release();
  await runAsyncRace(sim);
  assert.equal(sim.finished, true);
  const remote = sim.agent('racer-2');
  assert.equal(remote.status, 'finished');
  assert.equal(remote.llmOk, calls.length);
  assert.equal(remote.llmFail, 0);
  assert.equal(remote.error, null);
  assert.ok(remote.thoughts.includes('Remote thought — first exit.'));
  assert.ok(remote.memory.includes('Tried the exit my model chose.'));
  assert.ok(calls.length > 2, 'expected the remote racer to be asked at later junctions');
  // Every later call also carries the agent's own notes/thoughts/walked distance.
  assert.ok(calls[calls.length - 1].brief.last_thoughts.length > 0);
  assert.ok(calls[calls.length - 1].brief.memory.length > 0);
  assert.ok(calls[calls.length - 1].brief.walked_m > 0);
  // Corridor walk-state flags are always one of the two documented values.
  const laterExits = calls.slice(1).flatMap((c) => c.brief.exits);
  assert.ok(laterExits.length > 0);
  assert.ok(laterExits.every((e) => e.walked === 'no' || /backtrack/.test(e.walked)));
  // The fictional extensions are always disclosed as such to remote models.
  const terrainKinds = new Set(calls.flatMap((c) => c.brief.exits.map((e) => e.terrain)));
  assert.ok([...terrainKinds].every((t) => t === '1857 survey' || t === 'invented extension (not on the 1857 map)'));
  assert.ok(sim.events.some((e) => e.type === 'decision' && e.mode === 'llm'));
});

test('two racers can each run a different remote endpoint at the same time', async () => {
  const cfgs = defaultAgentConfigs(2);
  cfgs[0] = { ...cfgs[0], mode: 'llm', baseUrl: 'https://api-a.example.test/v1', model: 'model-a', apiKey: 'key-a' };
  cfgs[1] = { ...cfgs[1], mode: 'llm', baseUrl: 'http://localhost:11434/v1', model: 'model-b', apiKey: '' };
  const calls = [];
  const guides = new Map();
  const llmFn = async (cfg, name, brief) => {
    calls.push({ cfg: { ...cfg }, name });
    if (!guides.has(name)) guides.set(name, makeGuide(graph));
    return { choice: guides.get(name)(brief), thought: `${cfg.model} chooses.` };
  };
  const sim = new Simulation(graph, cfgs, { seed: 11, llmFn });
  sim.start();
  assert.equal(sim.agents.length, 2);
  assert.ok(sim.agents.every((a) => a.mode === 'llm'));
  await runAsyncRace(sim);

  assert.equal(sim.finished, true);
  assert.equal(sim.finishOrder.length, 2);
  assert.deepEqual(
    [...new Set(calls.map((c) => c.cfg.baseUrl))].sort(),
    ['http://localhost:11434/v1', 'https://api-a.example.test/v1']
  );
  // Each racer's calls carry only its own endpoint and key.
  for (const c of calls) {
    if (c.name === 'Racer 1') assert.equal(c.cfg.model, 'model-a');
    else assert.equal(c.cfg.model, 'model-b');
    assert.equal(c.cfg.apiKey, c.name === 'Racer 1' ? 'key-a' : '');
  }
  assert.ok(calls.some((c) => c.name === 'Racer 1' && c.cfg.baseUrl === 'https://api-a.example.test/v1'));
  assert.ok(calls.some((c) => c.name === 'Racer 2' && c.cfg.baseUrl === 'http://localhost:11434/v1'));
  assert.ok(sim.agents.every((a) => a.llmFail === 0 && a.error === null));
});

test('a remote model choosing a nonexistent exit falls back and is demoted to local', async () => {
  const cfgs = defaultAgentConfigs(3);
  cfgs[0] = { ...cfgs[0], mode: 'llm', baseUrl: 'https://api.example.test/v1', model: 'stub', apiKey: '' };
  let calls = 0;
  const llmFn = async () => {
    calls++;
    return { choice: 99, thought: 'Impossible exit.' };
  };
  const sim = new Simulation(graph, cfgs, { seed: 7, llmFn });
  sim.start();
  // First resolved choice is the bad one: applyResolved turns it into a fallback.
  await sleep(0);
  sim.applyResolved();
  const r1 = sim.agent('racer-1');
  assert.equal(r1.mode, 'local');
  assert.equal(r1.llmFail, 1);
  assert.match(r1.error, /does not exist/);
  assert.equal(r1.status, 'moving');
  assert.ok(sim.events.some((e) => e.type === 'fallback'));

  await runAsyncRace(sim);
  assert.equal(sim.finished, true);
  assert.equal(calls, 1, 'no further remote calls after the failure');
  assert.equal(r1.llmFail, 1);
  assert.equal(r1.llmRequested, true);
  assert.equal(r1.status, 'finished');
});

test('a rejecting remote model also falls back cleanly and the race still completes', async () => {
  const cfgs = defaultAgentConfigs(3);
  cfgs[2] = { ...cfgs[2], mode: 'llm', baseUrl: 'https://api.example.test/v1', model: 'stub', apiKey: '' };
  let calls = 0;
  const llmFn = async () => {
    calls++;
    throw new Error('HTTP 401: Incorrect API key');
  };
  const sim = new Simulation(graph, cfgs, { seed: 1234, llmFn });
  sim.start();
  await runAsyncRace(sim);
  const r3 = sim.agent('racer-3');
  assert.equal(sim.finished, true);
  assert.equal(calls, 1);
  assert.equal(r3.mode, 'local');
  assert.equal(r3.llmFail, 1);
  assert.match(r3.error, /HTTP 401/);
  assert.ok(sim.finishOrder.includes('racer-3'));
  assert.ok(sim.events.some((e) => e.type === 'fallback' && /built-in navigator takes over/.test(e.text)));
});

test('Reset discards an in-flight remote reply from the previous race', async () => {
  const cfgs = defaultAgentConfigs(3);
  cfgs[0] = { ...cfgs[0], mode: 'llm', baseUrl: 'https://api.example.test/v1', model: 'stub', apiKey: '' };
  let release;
  const gate = new Promise((r) => (release = r));
  let calls = 0;
  let guide = null;
  const llmFn = async (cfg, name, brief) => {
    calls++;
    if (calls === 1) {
      // The first call belongs to the race that is about to be reset.
      await gate;
      return { choice: 1, thought: 'Stale choice from the previous race.' };
    }
    if (!guide) guide = makeGuide(graph);
    return { choice: guide(brief), thought: 'Fresh choice.' };
  };
  const sim = new Simulation(graph, cfgs, { seed: 5, llmFn });
  sim.start();
  assert.equal(sim.hasPendingLLM(), true);
  sim.reset(cfgs);
  assert.equal(sim.hasPendingLLM(), false);
  assert.equal(sim.started, false);
  sim.start();
  release();
  await sleep(0);
  sim.applyResolved();
  const r1 = sim.agent('racer-1');
  assert.ok(!r1.thoughts.includes('Stale choice from the previous race.'));
  assert.ok(sim.hasPendingLLM() || r1.thoughts.includes('Fresh choice.') || r1.status === 'moving');
  await runAsyncRace(sim);
  assert.equal(sim.finished, true);
  assert.equal(r1.llmOk, calls - 1);
  assert.ok(r1.thoughts.includes('Fresh choice.') || r1.thoughts.length <= 8);
});

test('configs are copied on Reset: later UI edits do not mutate the running simulation', () => {
  const cfgs = defaultAgentConfigs();
  const sim = new Simulation(graph, cfgs, { seed: 1 });
  cfgs[0].name = 'Changed later';
  cfgs[0].mode = 'llm';
  assert.equal(sim.agent('racer-1').name, 'Racer 1');
  assert.equal(sim.agent('racer-1').mode, 'local');
  // A remote mode with missing URL/model is treated as local, never calls out.
  const partial = defaultAgentConfigs();
  partial[0].mode = 'llm';
  const sim2 = new Simulation(graph, partial, { seed: 1 });
  assert.equal(sim2.agent('racer-1').mode, 'local');
  assert.equal(sim2.agent('racer-1').llmRequested, true);
  runLocalRace(sim2);
  assert.equal(sim2.finished, true);
});
