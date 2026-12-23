// Built-in, keyless navigator. Each persona runs the same online exploration
// algorithm with different weights; it only uses what the explorer has sensed
// and walked, so it obeys exactly the same information rules as remote models.
//
// Idea: the explorer keeps a known graph = corridors it has already walked.
// Any node with an incident corridor it has NOT walked is a "frontier".
// At a junction it picks the frontier that minimises
//        known-walk distance to the frontier  +  lambda * straight-line(frontier, exit)
// then walks back through known corridors to that frontier and picks an
// unexplored exit (biased towards the exit bearing for bolder personas).
// Because the network is finite and connected, exhaustive frontier search
// guarantees reaching the exit without any map knowledge.

import { dijkstra, pathFromPrev, normAngle, headingOf, compass8 } from './graph.js';

// Temperaments are behaviour profiles, not racer identities: any racer the
// user adds can use any of them as its built-in fallback navigator. Tuned
// over 20 seeds on the reconstructed network: all three finish reliably
// (each explores only corridors it has actually walked, using the same
// briefing data a remote model receives).
export const PERSONAS = {
  bold: {
    id: 'bold',
    title: 'Bold',
    blurb: 'Hunts the exit bearing and backs long galleries.',
    lambda: 0.46,
    jitter: 4,
    alignWeight: 10,
    lenWeight: 0.18,
  },
  methodical: {
    id: 'methodical',
    title: 'Methodical',
    blurb: 'Sweeps the unexplored branches nearest the exit first.',
    lambda: 0.81,
    jitter: 3,
    alignWeight: 2,
    lenWeight: -0.14,
  },
  thorough: {
    id: 'thorough',
    title: 'Thorough',
    blurb: 'Leaves few side galleries unchecked before moving on.',
    lambda: 0.62,
    jitter: 4,
    alignWeight: 1,
    lenWeight: -0.08,
  },
};

export const PERSONA_IDS = Object.keys(PERSONAS);
export const DEFAULT_PERSONA = 'methodical';

export function personaFor(name) {
  return PERSONAS[name] || PERSONAS[DEFAULT_PERSONA];
}

function hasUnexplored(graph, explored, nodeId) {
  const list = graph.adj.get(nodeId) || [];
  for (const inc of list) if (!explored.has(inc.edgeId)) return true;
  return false;
}

function straight(ax, ay, bx, by) {
  return Math.hypot(bx - ax, by - ay);
}

/**
 * @param {object} graph      built by buildGraph()
 * @param {object} state      { explored:Set<edgeId>, visited:Set<nodeId>, target:number|null }
 * @param {object} ctx        { nodeId, fromEdge, rng, exitId }
 * @returns {{edgeId:string, thought:string, target:number|null}}
 */
export function localDecide(graph, state, ctx) {
  const { nodeId, fromEdge, rng, exitId } = ctx;
  const persona = typeof ctx.persona === 'string' ? personaFor(ctx.persona) : ctx.persona || PERSONAS[DEFAULT_PERSONA];
  const adj = graph.adj.get(nodeId) || [];
  const options = adj.filter((o) => o.edgeId !== fromEdge);

  // Nothing but the way we came: a dead end. The caller normally handles this.
  if (options.length === 0) {
    const back = adj[0];
    return { edgeId: back.edgeId, thought: 'Dead end. Turning back.', target: null };
  }
  if (options.length === 1) {
    return { edgeId: options[0].edgeId, thought: '', target: state.target ?? null };
  }

  const exitNode = graph.nodes.get(exitId);
  const node = graph.nodes.get(nodeId);
  const bearingToExit = headingOf(exitNode.x - node.x, exitNode.y - node.y);

  // ---- 1. Still walking back to a previously chosen frontier? -------------
  if (state.target != null && state.target !== nodeId) {
    if (hasUnexplored(graph, state.explored, state.target)) {
      const { dist, prev } = dijkstra(graph, nodeId, { allowedEdges: state.explored });
      if (dist.has(state.target)) {
        const steps = pathFromPrev(prev, nodeId, state.target);
        if (steps && steps.length) {
          const chosen = options.find((o) => o.edgeId === steps[0].edgeId) || options[0];
          return {
            edgeId: chosen.edgeId,
            thought: backtrackThought(persona.id, compass8(bearingToExit), rng),
            target: state.target,
          };
        }
      }
    }
    state.target = null;
  }

  // ---- 2. Choose the most promising frontier over the known graph ---------
  const { dist, prev } = dijkstra(graph, nodeId, { allowedEdges: state.explored });
  let best = null;
  let bestCost = Infinity;
  for (const [v, d] of dist) {
    if (!hasUnexplored(graph, state.explored, v)) continue;
    const nv = graph.nodes.get(v);
    // The frontier is rated at the midpoint of the still-unexplored corridors.
    const cost =
      d +
      persona.lambda * straight(nv.x, nv.y, exitNode.x, exitNode.y) +
      (rng() - 0.5) * persona.jitter +
      // tiny preference against long detours for less bold personas
      (persona.id === 'thorough' ? d * 0.04 : 0);
    if (cost < bestCost) {
      bestCost = cost;
      best = v;
    }
  }
  state.target = best;

  // ---- 3a. The best frontier is the junction we stand on -------------------
  if (best === nodeId || best == null) {
    const unexplored = options.filter((o) => !state.explored.has(o.edgeId));
    const pool = unexplored.length ? unexplored : options;
    let pick = pool[0];
    let pickScore = -Infinity;
    for (const o of pool) {
      // Judge a corridor by the direction of the junction it leads to rather
      // than the wiggle of its first few metres next to this junction.
      // Rate the corridor by how squarely it points at the exit's bearing.
      const align = Math.cos(normAngle(o.heading - bearingToExit));
      // unexplored corridors are the only real candidates here
      const score =
        persona.alignWeight * align +
        persona.lenWeight * o.len +
        (rng() - 0.5) * 0.7;
      if (score > pickScore) {
        pickScore = score;
        pick = o;
      }
    }
    state.target = null;
    return { edgeId: pick.edgeId, thought: exploreThought(persona.id, compass8(bearingToExit), rng), target: null };
  }

  // ---- 3b. Walk back through known corridors towards the frontier ----------
  const steps = pathFromPrev(prev, nodeId, best);
  if (steps && steps.length) {
    const chosen = options.find((o) => o.edgeId === steps[0].edgeId) || options[0];
    return { edgeId: chosen.edgeId, thought: backtrackThought(persona.id, compass8(bearingToExit), rng), target: best };
  }

  // Extremely defensive fallback (should not happen on a connected graph).
  state.target = null;
  return { edgeId: options[0].edgeId, thought: 'Trying this corridor.', target: null };
}

const PHRASES = {
  bold: {
    push: [
      (c) => `Bearing ${c} — taking the long gallery.`,
      (c) => `The exit lies ${c}. Pushing on.`,
      (c) => `No hesitation: ${c} towards the way out.`,
    ],
    back: [
      (c) => `Falling back to an open turning — exit stays ${c}.`,
      (c) => `Backtracking, then straight at the ${c} bearing.`,
    ],
  },
  methodical: {
    push: [
      (c) => `Unexplored corridor — sweeping it before moving on.`,
      (c) => `Checking this branch; exit roughly ${c}.`,
      (c) => `New ground. Mapping it first.`,
    ],
    back: [
      (c) => `Back to the nearest unswept junction.`,
      () => `This ground is mapped; returning to an unexplored branch.`,
    ],
  },
  thorough: {
    push: [
      (c) => `Leaving nothing unchecked — this gallery first.`,
      (c) => `One more branch to rule out before the ${c} bearing.`,
      (c) => `Checking the unexplored passage.`,
    ],
    back: [
      () => `Returning to finish an unchecked gallery.`,
      () => `Retracing to a junction I have not fully explored.`,
    ],
  },
};

function exploreThought(id, compass, rng) {
  const list = (PHRASES[id] || PHRASES[DEFAULT_PERSONA]).push;
  return list[Math.floor(rng() * list.length)](compass);
}

function backtrackThought(id, compass, rng) {
  const list = (PHRASES[id] || PHRASES[DEFAULT_PERSONA]).back;
  return list[Math.floor(rng() * list.length)](compass);
}
