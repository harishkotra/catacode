import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import { buildGraph, dijkstra, pathFromPrev, compass8, turnLabel, headingOf } from '../src/core/graph.js';
import { formatTime, formatMetres, formatClock, escapeHtml } from '../src/core/format.js';
import { ordinal } from '../src/core/sim.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const data = JSON.parse(fs.readFileSync(root + 'src/data/network.json', 'utf8'));

test('network data: real survey component + fictional clusters', () => {
  const graph = buildGraph(data);
  assert.equal(graph.nodes.size, 337);
  assert.equal(graph.edges.size, 406);
  assert.equal(graph.startId, 30);
  assert.equal(graph.exitId, 307);

  const fiction = [...graph.edges.values()].filter((e) => e.zone === 'fiction');
  assert.equal(fiction.length, 17);
  for (const e of fiction) {
    assert.ok(['Carrières des Oubliés', 'La Fausse Sortie', 'Galerie du Chaudron'].includes(e.cluster));
    assert.equal(e.kind, 'gallery');
  }
  const real = [...graph.edges.values()].filter((e) => e.zone === 'real');
  assert.equal(real.length, 389);

  // Every node can reach the exit and no edge is empty or zero-length.
  for (const id of graph.nodes.keys()) {
    assert.ok(graph.distToExit.has(id), `node ${id} cannot reach the exit`);
    assert.ok(graph.adj.get(id).length >= 1, `node ${id} is isolated`);
  }
  for (const e of graph.edges.values()) {
    assert.ok(e.len > 0.5, `edge ${e.id} has length ${e.len}`);
    assert.notEqual(e.a, e.b, `edge ${e.id} is a self-loop`);
    assert.ok(e.pathA.length >= 2);
    // The two directions are exact reverses of each other.
    assert.deepEqual(e.pathA[0], e.pathB[e.pathB.length - 1]);
    assert.deepEqual(e.pathA[e.pathA.length - 1], e.pathB[0]);
  }

  // Hand-authored fictional clusters attach to real nodes and form loops.
  const fictionNodes = new Set(fiction.flatMap((e) => [e.a, e.b]));
  const attachments = new Set();
  for (const e of fiction) {
    if (!fictionNodes.has(e.a) || e.a < 1000) attachments.add(e.a);
    if (!fictionNodes.has(e.b) || e.b < 1000) attachments.add(e.b);
  }
  assert.deepEqual([...attachments].sort((a, b) => a - b), [20, 28, 277, 318, 321]);
});

test('graph helpers: shortest path honours lengths and fiction stays optional', () => {
  const graph = buildGraph(data);
  const { dist, prev } = dijkstra(graph, graph.exitId);
  const steps = pathFromPrev(prev, graph.exitId, graph.startId);
  assert.ok(steps && steps.length > 0);
  let total = 0;
  for (const s of steps) total += graph.edges.get(s.edgeId).len;
  assert.ok(Math.abs(total - dist.get(graph.startId)) < 1e-6);
  assert.ok(dist.get(graph.startId) > 900 && dist.get(graph.startId) < 1300);

  // Walking the same path without any fictional corridor must be longer
  // (or equal) — the straight-line shortcut through invented space is never
  // required to reach the exit.
  const realOnly = new Set([...graph.edges.values()].filter((e) => e.zone === 'real').map((e) => e.id));
  const realDist = dijkstra(graph, graph.exitId, { allowedEdges: realOnly }).dist;
  assert.ok(realDist.has(graph.startId));
  assert.ok(realDist.get(graph.startId) >= dist.get(graph.startId) - 1e-6);
});

test('pointOnEdge and headings agree with the stored geometry', () => {
  const graph = buildGraph(data);
  for (const edge of [...graph.edges.values()].slice(0, 60)) {
    const start = graph.pointOnEdge(edge, edge.a, 0);
    const na = graph.nodes.get(edge.a);
    assert.ok(Math.hypot(start.x - na.x, start.y - na.y) < 1e-6);
    const end = graph.pointOnEdge(edge, edge.a, edge.len);
    const nb = graph.nodes.get(edge.b);
    assert.ok(Math.hypot(end.x - nb.x, end.y - nb.y) < 1e-6);
    const mid = graph.pointOnEdge(edge, edge.a, edge.len / 2);
    const midBack = graph.pointOnEdge(edge, edge.b, edge.len / 2);
    assert.ok(Math.hypot(mid.x - midBack.x, mid.y - midBack.y) < 1e-6);
    // Heading is a real number and arrival heading is defined both ways.
    assert.ok(Number.isFinite(mid.heading));
    assert.ok(Number.isFinite(graph.arrivalHeading(edge, edge.b)));
  }
  assert.equal(compass8(0), 'N');
  assert.equal(compass8(Math.PI / 2), 'E');
  assert.equal(compass8(Math.PI), 'S');
  assert.equal(compass8(-Math.PI / 2), 'W');
  assert.equal(compass8(headingOf(1, 1)), 'SE');
  assert.equal(turnLabel(0), 'straight');
  assert.equal(turnLabel(Math.PI / 2), 'right');
  assert.equal(turnLabel(-Math.PI / 2), 'left');
  assert.equal(turnLabel(Math.PI), 'back');
});

test('formatting helpers', () => {
  assert.equal(formatTime(0), '00:00.0');
  assert.equal(formatTime(65.47), '01:05.4');
  assert.equal(formatClock(65.9), '01:05');
  assert.equal(formatMetres(42.4), '42 m');
  assert.equal(formatMetres(1234), '1.23 km');
  assert.equal(formatMetres(null), '—');
  assert.equal(ordinal(1), '1st');
  assert.equal(ordinal(2), '2nd');
  assert.equal(ordinal(3), '3rd');
  assert.equal(ordinal(4), '4th');
  assert.equal(ordinal(11), '11th');
  assert.equal(ordinal(12), '12th');
  assert.equal(ordinal(13), '13th');
  assert.equal(ordinal(21), '21st');
  assert.equal(ordinal(22), '22nd');
  assert.equal(ordinal(113), '113th');
  assert.equal(escapeHtml('<b>"x" & \'y\'</b>'), '&lt;b&gt;&quot;x&quot; &amp; &#39;y&#39;&lt;/b&gt;');
});

test('landmarks cover real and fictional places', () => {
  const zones = data.landmarks.map((l) => l.zone).sort();
  assert.deepEqual(zones, ['exit', 'fiction', 'fiction', 'fiction', 'real', 'real', 'start']);
  const start = data.landmarks.find((l) => l.id === 'start');
  const exit = data.landmarks.find((l) => l.id === 'exit');
  assert.ok(start.sub && /approximatif/i.test(start.sub));
  assert.ok(exit.sub && /approximatif/i.test(exit.sub));
});
