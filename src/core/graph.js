// Builds a navigable graph from the vector dataset (metres) and exposes the
// geometry / compass helpers shared by the simulation, the local navigator
// and the canvas renderer. Pure ES module — no DOM dependencies.

export const TAU = Math.PI * 2;
export const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];

/** Normalise an angle to (-PI, PI]. */
export function normAngle(a) {
  a = (a + Math.PI) % TAU;
  if (a < 0) a += TAU;
  return a - Math.PI;
}

/** Screen-less heading: 0 = north (up, -y), clockwise positive, radians. */
export function headingOf(dx, dy) {
  return Math.atan2(dx, -dy);
}

/** 8-point compass label for a heading in radians. */
export function compass8(rad) {
  let a = rad % TAU;
  if (a < 0) a += TAU;
  return COMPASS[Math.round(a / (Math.PI / 4)) % 8];
}

/** Human turn label for a turn delta in radians (positive = clockwise = right). */
export function turnLabel(delta) {
  const d = (normAngle(delta) * 180) / Math.PI;
  const side = d >= 0 ? 'right' : 'left';
  const a = Math.abs(d);
  if (a <= 20) return 'straight';
  if (a <= 67.5) return 'slight ' + side;
  if (a <= 112.5) return side;
  if (a <= 157.5) return 'sharp ' + side;
  return 'back';
}

export function makeRng(seed) {
  // mulberry32
  let s = seed >>> 0;
  return function rng() {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class MinHeap {
  constructor() { this.a = []; }
  get size() { return this.a.length; }
  push(item) {
    const a = this.a;
    a.push(item);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p].d <= a[i].d) break;
      [a[p], a[i]] = [a[i], a[p]];
      i = p;
    }
  }
  pop() {
    const a = this.a;
    const top = a[0];
    const last = a.pop();
    if (a.length) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < a.length && a[l].d < a[m].d) m = l;
        if (r < a.length && a[r].d < a[m].d) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i], a[m]];
        i = m;
      }
    }
    return top;
  }
}

function distinct(points) {
  const out = [];
  for (const p of points) {
    const q = out[out.length - 1];
    if (!q || Math.hypot(p[0] - q[0], p[1] - q[1]) > 1e-6) out.push(p);
  }
  return out;
}

function firstHeading(path) {
  for (let i = 1; i < path.length; i++) {
    const dx = path[i][0] - path[0][0], dy = path[i][1] - path[0][1];
    if (Math.hypot(dx, dy) > 1e-6) return headingOf(dx, dy);
  }
  return 0;
}

function pathLength(path) {
  let l = 0;
  for (let i = 1; i < path.length; i++) l += Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]);
  return l;
}

export function buildGraph(data) {
  const nodes = new Map();
  for (const n of data.nodes) nodes.set(n.id, { ...n });
  const edges = new Map();
  const adj = new Map();
  for (const id of nodes.keys()) adj.set(id, []);

  for (const raw of data.edges) {
    // Stored point lists are not guaranteed to run from `a` to `b`; orient
    // them by endpoint proximity so geometry helpers can trust the direction.
    let pts = [];
    for (const p of raw.pts) {
      const q = pts[pts.length - 1];
      if (!q || Math.hypot(p[0] - q[0], p[1] - q[1]) > 1e-6) pts.push([p[0], p[1]]);
    }
    const na = nodes.get(raw.a);
    const nb = nodes.get(raw.b);
    if (pts.length >= 2 && na && nb) {
      const first = pts[0];
      const last = pts[pts.length - 1];
      const forward = Math.hypot(first[0] - na.x, first[1] - na.y) + Math.hypot(last[0] - nb.x, last[1] - nb.y);
      const backward = Math.hypot(last[0] - na.x, last[1] - na.y) + Math.hypot(first[0] - nb.x, first[1] - nb.y);
      if (backward < forward) pts = pts.reverse();
    }
    const a = pts;
    const b = a.slice().reverse();
    const len = pathLength(a);
    const edge = {
      id: raw.id,
      a: raw.a,
      b: raw.b,
      zone: raw.zone || 'real',
      kind: raw.kind || 'gallery',
      cluster: raw.cluster,
      len,
      pathA: a,
      pathB: b,
    };
    edges.set(edge.id, edge);
    adj.get(edge.a).push({ edgeId: edge.id, to: edge.b, len, heading: firstHeading(a), edge });
    adj.get(edge.b).push({ edgeId: edge.id, to: edge.a, len, heading: firstHeading(b), edge });
  }

  // Sort each adjacency list by compass heading (N -> E -> S -> W) for stable,
  // readable exit numbering.
  for (const list of adj.values()) list.sort((p, q) => ((p.heading % TAU) + TAU) % TAU - (((q.heading % TAU) + TAU) % TAU));

  const exitId = data.meta.exit;
  const startId = data.meta.start;
  const toExit = dijkstra({ nodes, edges, adj }, exitId);

  return {
    nodes,
    edges,
    adj,
    landmarks: data.landmarks || [],
    meta: data.meta,
    startId,
    exitId,
    distToExit: toExit.dist,
    /* geometry helpers bound to this graph */
    edgePathFrom(edge, fromNodeId) {
      return fromNodeId === edge.a ? edge.pathA : edge.pathB;
    },
    /** Heading of travel when arriving at `atNodeId` along `edge`. */
    arrivalHeading(edge, atNodeId) {
      const path = atNodeId === edge.b ? edge.pathA : edge.pathB;
      for (let i = path.length - 1; i > 0; i--) {
        const dx = path[i][0] - path[i - 1][0], dy = path[i][1] - path[i - 1][1];
        if (Math.hypot(dx, dy) > 1e-6) return headingOf(dx, dy);
      }
      return 0;
    },
    /** Point + heading at `dist` metres along `edge`, starting from `fromNodeId`. */
    pointOnEdge(edge, fromNodeId, dist) {
      const path = fromNodeId === edge.a ? edge.pathA : edge.pathB;
      let left = Math.max(0, dist);
      let heading = firstHeading(path);
      for (let i = 1; i < path.length; i++) {
        const p = path[i - 1], q = path[i];
        const dx = q[0] - p[0], dy = q[1] - p[1];
        const seg = Math.hypot(dx, dy);
        if (seg < 1e-9) continue;
        heading = headingOf(dx, dy);
        if (left <= seg) {
          const t = left / seg;
          return { x: p[0] + dx * t, y: p[1] + dy * t, heading };
        }
        left -= seg;
      }
      const q = path[path.length - 1];
      return { x: q[0], y: q[1], heading };
    },
  };
}

/**
 * Dijkstra over the graph. `opts.allowedEdges` (Set of edge ids) restricts
 * traversal; `opts.source` may be one node or an iterable of nodes priced 0.
 * Returns { dist: Map(node -> metres), prev: Map(node -> {node, edgeId}) }.
 */
export function dijkstra(graph, source, opts = {}) {
  const dist = new Map();
  const prev = new Map();
  const heap = new MinHeap();
  const sources = typeof source === 'number' ? [source] : source;
  for (const s of sources) {
    dist.set(s, 0);
    heap.push({ node: s, d: 0 });
  }
  const allowed = opts.allowedEdges || null;
  while (heap.size) {
    const { node, d } = heap.pop();
    if (d > (dist.get(node) ?? Infinity) + 1e-9) continue;
    if (opts.stopAt !== undefined && node === opts.stopAt) break;
    for (const inc of graph.adj.get(node) || []) {
      if (allowed && !allowed.has(inc.edgeId)) continue;
      const nd = d + inc.len;
      if (nd < (dist.get(inc.to) ?? Infinity) - 1e-9) {
        dist.set(inc.to, nd);
        prev.set(inc.to, { node, edgeId: inc.edgeId });
        heap.push({ node: inc.to, d: nd });
      }
    }
  }
  return { dist, prev };
}

/** Reconstruct the list of steps (edgeId, to) from `from` to `to` using prev map. */
export function pathFromPrev(prev, from, to) {
  const steps = [];
  let cur = to;
  let guard = 0;
  while (cur !== from && prev.has(cur) && guard++ < 10000) {
    const p = prev.get(cur);
    steps.push({ node: p.node, edgeId: p.edgeId, to: cur });
    cur = p.node;
  }
  if (cur !== from) return null;
  return steps.reverse();
}
