# CATACODE

**Many minds. One way out.**

CATACODE is a browser-based AI maze race through a playable reconstruction of the Paris Catacombs, vectorised from the public-domain **1857 survey**. Two to six explorers start at the Denfert-Rochereau entrance and race to the exit on rue Rémy Dumoncel. Each racer knows only the corridors it has personally walked, and at every junction it must choose one corridor.

Racers can run the **built-in, keyless navigator**, or a **System One decision model** on a local or remote endpoint. CATACODE does not use chat completions: every junction is one `state` + one multiple-choice `question` POSTed to the System One API (`/v1/systemone`), and the model replies with a chosen key and a probability distribution.

- **No accounts, no analytics, no server-side storage.**
- **No chat templates, prompts or conversation history.**
- **Works fully offline** when all racers use the built-in navigator.

<img width="1869" height="1013" alt="FireShot Capture 006 - CATACODE — Paris · Underground - localhost" src="https://github.com/user-attachments/assets/849a8833-e27d-4244-8ae6-2e6976688add" />

---

## Contents

- [Quick start](#quick-start)
- [Using a System One model](#using-a-system-one-model)
- [How a race works](#how-a-race-works)
- [Architecture](#architecture)
- [The 1857 map pipeline](#the-1857-map-pipeline)
- [Simulation internals](#simulation-internals)
- [The decision contract](#the-decision-contract)
- [Project layout](#project-layout)
- [Testing](#testing)
- [Build & deploy](#build--deploy)
- [Fork & contribute](#fork--contribute)
- [Feature ideas](#feature-ideas)
- [Privacy & security](#privacy--security)
- [Credits](#credits)
- [License](#license)

---

## Quick start

**Prerequisites:** Node.js 20+ (developed on Node 26) and npm.

```bash
npm install
npm run dev        # http://localhost:5173
```

Other scripts:

```bash
npm test           # Node's built-in test runner, headless simulation + decision client
npm run build      # static production build into dist/
npm run preview    # serve dist/ at http://localhost:4173 with the relay enabled
```

The app boots with two generic racers on the built-in navigator, so it is playable immediately — no keys, no model, no network.

---

## Using a System One model

The target is any endpoint that implements the System One decision schema. The reference implementation is **Ollama 0.40+**, whose `/v1/systemone` serves models whose capability is `decision`.

```bash
ollama --version                     # needs 0.40.0 or newer
ollama list
curl -s http://localhost:11434/api/show \
  -H 'content-type: application/json' \
  -d '{"model":"tev1:0.8b"}'
# → "capabilities":["decision"]
```

In the app:

1. In a racer card, set **Mind → System One model — decision endpoint**.
2. The **Ollama · System One (local)** preset fills `http://localhost:11434` and `tev1:0.8b`.
3. Press **Test connection**. A healthy endpoint answers in milliseconds with something like `chose exit 1 · 75%`.
4. Repeat for as many racers as you like (2–6), each with its own endpoint and model.
5. Press **Start the race**.

The default model name is only a preset; any decision-capable model on any compatible gateway works.

### What a decision looks like

CATACODE sends no messages. Each junction becomes one question:

```http
POST /v1/systemone
Content-Type: application/json

{
  "model": "tev1:0.8b",
  "state": {
    "explorer": "Racer 1",
    "junction": "J30",
    "arrived_by": "the stairs down from the street",
    "exit_bearing": "SW",
    "exit_distance_m": 1310,
    "walked_m": 0,
    "junctions_decided": 0,
    "memory": [],
    "last_thoughts": []
  },
  "questions": {
    "corridor": {
      "type": "choice",
      "instructions": "Pick the single corridor that gives the best chance of reaching the exit first. …",
      "criteria": {
        "1": "exit 1, heading N, turn slight right, 21 m, 1857 survey, unwalked",
        "2": "exit 2, heading SW, turn sharp left, 44 m, invented extension (not on the 1857 map), already walked — backtracking, a junction you have visited before"
      }
    }
  }
}
```

```json
{
  "model": "tev1:0.8b",
  "answers": {
    "corridor": {
      "type": "choice",
      "choice": "2",
      "probabilities": { "1": 0.26, "2": 0.74 },
      "confidence": 0.18
    }
  }
}
```

The UI turns that into a readable trace: `Exit 2 — SW, sharp left, 44 m · 74% sure`.

---

## How a race works

- Every racer starts at the same node (`J30`) and walks continuously at `4.8 m/s` simulated. Tempo buttons scale the clock from 1× to 16×.
- A junction with **one** exit is automatic; a **dead end** means turning around with no model call. Only real choices cost a decision.
- Each racer keeps **private memory**: explored edges, visited junctions, traversal counts, dead ends and a small note buffer. There is no shared map and no communication.
- The briefing is identical in kind for every racer: numbered exits with heading, turn, length, terrain, and whether it has been walked; an approximate exit bearing and distance; and the racer's own notes.
- The **race clock freezes** while any model is deciding, so endpoint latency is never punished.
- A failing/timeouting/invalid decision demotes that racer to its built-in navigator for the rest of the race and logs a **Fallback** entry.
- The first racer out wins; the leaderboard sorts finishers by time, then everyone else by shortest remaining route.
- Races are seeded. The same seed + configuration replays exactly; **Reset** derives a fresh seed (unless a fixed seed was passed programmatically).

Rules enforced by tests: no shared memory, no communication, no inventory, no map knowledge for the built-in navigator.

---

## Architecture

```mermaid
graph TD
    scan["1857 Plan des catacombes<br/>(PD scan, 6966 × 4388)"] -->|scripts/build_network.py| net["src/data/network.json<br/>337 nodes · 406 edges"]
    net --> graph["core/graph.js<br/>geometry, dijkstra, headings"]
    graph --> sim["core/sim.js<br/>race rules, memory, movement"]
    sim --> nav["core/nav.js<br/>built-in navigator / temperaments"]
    sim --> llm["core/llm.js<br/>System One client"]
    llm -->|"POST /__relay"| relay["vite.config.js<br/>same-origin relay"]
    relay -->|"POST /v1/systemone"| model["Ollama decision model<br/>(http://localhost:11434)"]
    sim --> ui["main.js<br/>clock, roster, leaderboard, log"]
    ui --> map["ui/map.js<br/>Canvas 2D renderer"]
```

**Modules**

| File | Responsibility |
| --- | --- |
| `src/core/graph.js` | Builds the navigable graph from metres; polyline geometry, headings, `dijkstra`, `pathFromPrev`, seeded RNG. |
| `src/core/sim.js` | `Simulation`: movement along edges, private memory, junction decisions, encounters, trails, rankings, finish order. No DOM. |
| `src/core/nav.js` | Built-in online exploration (frontier search) with three temperaments: Bold, Methodical, Thorough. |
| `src/core/llm.js` | System One request builder, URL normalisation, answer validation, relay/direct transport, test probe, error sanitising. |
| `src/main.js` | Orchestration: roster, clock, speed, field log, keyboard/ARIA wiring, `requestAnimationFrame` loop. |
| `src/ui/map.js` | Canvas renderer: underlay, galleries, trails, racer markers, pan/zoom/pinch, reduced motion. |
| `vite.config.js` | Dev/preview relay at `POST /__relay` with strict target rules. |
| `scripts/build_network.py` | Offline pipeline from the vectorised 1857 scan to `src/data/network.json`. |

### One decision, end to end

```mermaid
sequenceDiagram
    autonumber
    participant UI as main.js (rAF)
    participant S as Simulation
    participant L as llm.js
    participant R as Vite relay
    participant M as System One model

    UI->>S: step(dt)
    S->>S: arrives at a junction with 2+ options
    S->>L: requestDecision(cfg, name, brief)
    L->>R: POST /__relay {url, headers, body}
    R->>M: POST /v1/systemone (JSON)
    M-->>R: answers.corridor {choice, probabilities}
    R-->>L: upstream JSON
    L-->>S: {choice: 2, thought: "Exit 2 — …"}
    UI->>S: applyResolved()
    S->>S: depart on edge 2, continue walking
```

While `hasPendingLLM()` is true the main loop only drains resolved answers; `step()` is not called, so the race clock holds still.

### The relay

Browsers cannot always reach an OpenAI-style or local endpoint because of CORS. In dev and preview, Vite mounts a tiny same-origin relay:

```js
// vite.config.js
server.middlewares.use('/__relay', relayHandler);
preview.middlewares.use('/__relay', relayHandler);
```

Its rules are deliberately narrow:

```js
function targetAllowed(u) {
  if (u.protocol === 'https:') return true;
  if (u.protocol === 'http:') return isLocalHostname(u.hostname);
  return false;
}
```

- same-origin JSON only; cross-origin relay use is refused;
- forwards only `content-type` and `authorization`;
- `https` anywhere, `http` only to loopback/LAN (Ollama, LM Studio, vLLM, gateways);
- never logs URLs, headers, prompts, replies or keys;
- answers `421` when the target is not allowed so the page can try a direct request instead.

`src/core/llm.js` trusts the relay only when `x-catacode-relay: 1` is present; otherwise it retries directly from the browser.

---

## The 1857 map pipeline

The bone-white galleries are vectorised from the public-domain *Plan des catacombes de Paris* (1857), drawn under the Inspection générale des carrières. The scan is 6966 × 4388 px; a 2100 × 1400 px sector around the ossuary was colour-cleaned, thinned to a one-pixel skeleton, traced into a graph and simplified.

`scripts/build_network.py` converts the pixel graph into metres using the plan's graphic scale bars:

```python
# ~3.3 px per metre on the 6966×4388 scan; crop origin at (3500, 2300)
PX_PER_M = 3.3
ORIGIN_X, ORIGIN_Y = 3500.0, 2300.0

def to_m(px, py):
    return (round((px - ORIGIN_X) / PX_PER_M, 2),
            round((py - ORIGIN_Y) / PX_PER_M, 2))
```

It then snaps each polyline's ends onto its junction, fixes reversed geometry, computes lengths, and appends the fictional extensions.

**Dataset facts**

- 337 junctions, 406 edges
- 389 real gallery edges (~13.35 km) + 17 fictional edges (~0.36 km)
- mapped sector ≈ 650 × 440 m; start `J30`, exit `J307`
- three invented clusters: *Carrières des Oubliés*, *La Fausse Sortie*, *Galerie du Chaudron*

```bash
python3 scripts/build_network.py   # rewrites src/data/network.json (stdlib only)
```

The underlay (`public/plan1857-underlay.jpg`) is the faded scan behind the vector network.

---

## Simulation internals

### Movement and edges

Agents move along edge polylines with constant speed. `pointOnEdge(edge, fromNode, dist)` returns position and heading; arrival is detected when `distOnEdge >= edgeLen`.

```js
// core/sim.js — advance one agent, crossing at most a few junctions per tick
_advanceAgent(a, dt) {
  let move = SPEED_MPS * dt;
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
```

### Built-in navigator

Each persona uses the same online algorithm with different weights. A junction with an unwalked corridor is a *frontier*. The navigator rates every known frontier by

```
known-walk distance to frontier
+ lambda × straight-line distance from frontier to exit
+ persona jitter
```

walks back through remembered galleries to the best frontier, then picks an unexplored exit biased towards the exit bearing (Bold prefers long galleries; Methodical and Thorough prefer shorter steps). Because the network is finite and connected, exhaustive frontier search guarantees an exit without ever reading `network.json`'s true route.

### Remote decisions

```js
// core/sim.js — a model is asked, the world waits for the answer (simplified)
_requestLLM(a, nodeId, fromEdge, options) {
  const token = ++this.tokenSeq;
  a.status = 'deciding';
  const brief = this._buildBrief(a, nodeId, fromEdge, options);
  Promise.resolve()
    .then(() => this.llmFn({ ...a.endpoint }, a.name, brief))
    .then((res) => {
      if (a.token !== token) return;              // stale reply from a reset race
      const opt = options[Number(res.choice) - 1];
      if (!opt) throw new Error('The model picked an exit that does not exist');
      a.resolved = { edgeId: opt.edgeId, thought: res.thought, error: null };
    })
    .catch((err) => {
      // fall back to the built-in navigator for this and every later junction
      const fb = localDecide(this.graph, { explored: a.explored, visited: a.visited, target: a.target }, {
        nodeId, fromEdge: fromEdge?.id ?? null, rng: a.rng, exitId: this.graph.exitId, persona: a.persona,
      });
      a.resolved = {
        edgeId: options.some((o) => o.edgeId === fb.edgeId) ? fb.edgeId : options[0].edgeId,
        thought: fb.thought || 'Falling back on instinct.',
        error: String(err.message || err).slice(0, 180),
      };
    });
}
```

Failure modes handled: HTTP errors, non-JSON bodies, HTML error pages, timeouts (20 s), missing/out-of-range choices, and replies that arrive after a **Reset** (discarded by generation token).

---

## The decision contract

The core of the integration lives in `src/core/llm.js` and is deliberately small.

### Build the request

```js
export function buildSystemOneRequest(name, brief) {
  const criteria = {};
  for (const ex of brief.exits || []) {
    const parts = [`exit ${ex.n}`, `heading ${ex.heading}`];
    if (ex.turn) parts.push(`turn ${ex.turn}`);
    parts.push(`${ex.length_m} m`);
    parts.push(/invented/i.test(ex.terrain)
      ? 'invented extension (not on the 1857 map)'
      : '1857 survey');
    parts.push(/backtrack/i.test(ex.walked)
      ? 'already walked — backtracking'
      : 'unwalked');
    if (ex.leads_to) parts.push(ex.leads_to);
    criteria[String(ex.n)] = parts.join(', ');
  }
  return {
    state: {
      explorer: name,
      junction: brief.junction,
      arrived_by: brief.arrived_by,
      exit_bearing: brief.exit_bearing,
      exit_distance_m: brief.exit_distance_m,
      walked_m: brief.walked_m,
      junctions_decided: brief.junctions_decided,
      memory: brief.memory,
      last_thoughts: brief.last_thoughts,
    },
    questions: {
      corridor: {
        type: 'choice',
        instructions: 'Pick the single corridor that gives the best chance of reaching the exit first. …',
        criteria,
      },
    },
  };
}
```

### Validate the answer

```js
export function parseSystemOneAnswer(data, optionCount) {
  const answer = data?.answers?.corridor;
  if (!answer) throw new Error('The endpoint returned no decision for the corridor question');
  const choice = Number(answer.choice);
  if (!Number.isInteger(choice) || choice < 1 || choice > optionCount) {
    throw new Error(`The model chose exit ${JSON.stringify(answer.choice)}, which does not exist here`);
  }
  const p = Number(answer.probabilities?.[String(answer.choice)]);
  return { choice, probability: Number.isFinite(p) ? p : null };
}
```

### URL normalisation

`normalizeSystemOneUrl` accepts every reasonable way of naming an endpoint and appends the suffix exactly once:

| Input | Result |
| --- | --- |
| `http://localhost:11434` | `http://localhost:11434/v1/systemone` |
| `http://localhost:11434/v1` | `http://localhost:11434/v1/systemone` |
| `http://localhost:11434/v1/systemone` | unchanged |
| `gateway.example.test/v1` | `https://gateway.example.test/v1/systemone` |

Only `choice` questions are used for racing today. The schema also supports `noul` (a probability) and `score` (2–10 ordered levels), which the **Test** probe does not require.

---

## Project layout

```text
catacode/
├── index.html               # semantic shell, racer panel, About dialog
├── vite.config.js           # dev/preview relay + build config
├── package.json
├── public/
│   ├── favicon.svg
│   └── plan1857-underlay.jpg
├── scripts/
│   ├── build_network.py     # 1857 scan → network.json
│   └── data/graph_clean2.json
├── src/
│   ├── main.js              # UI orchestration
│   ├── styles.css
│   ├── core/
│   │   ├── graph.js
│   │   ├── nav.js
│   │   ├── sim.js
│   │   ├── llm.js
│   │   └── format.js
│   ├── ui/map.js
│   └── data/network.json
└── tests/
    ├── core.test.js
    ├── sim.test.js
    └── llm.test.js
```

---

## Testing

The suite runs headlessly on Node's test runner — no browser, no network, no model:

```bash
npm test
```

- `tests/core.test.js` — data integrity, graph geometry, shortest paths, compass/turn helpers, formatting.
- `tests/sim.test.js` — full races across seeds, determinism/reset, private memory, live rankings, remote pause/fallback, stale-reply cancellation, config immutability.
- `tests/llm.test.js` — URL normalisation, request shape (asserts **no `messages`**), answer parsing, relay/direct transport, error sanitising, timeout, probe.

Tests inject a scripted `llmFn`, so they exercise the exact same `Simulation` the UI drives:

```js
const sim = new Simulation(graph, defaultAgentConfigs(3), { seed: 42, llmFn });
sim.start();
while (!sim.finished) {
  sim.applyResolved();
  if (!sim.hasPendingLLM()) sim.step(1 / 12);
}
assert.equal(sim.finishOrder.length, 3);
```

Current status: **27 tests passing**.

---

## Build & deploy

```bash
npm run build     # → dist/
npm run preview   # verify the production build + relay
```

`dist/` is a fully static site. Deploy it to any static host.

**Important:** the relay exists only in Vite dev/preview. A static deployment calls the decision endpoint directly from the browser, which requires the endpoint to send CORS headers (and HTTPS if the page is served over HTTPS). A hosted page cannot call `http://localhost:11434` in a visitor's browser. For public demos, either use a CORS-enabled remote decision gateway or keep the app local.

`vite.config.js` sets `build.target: 'es2022'` and no sourcemaps.

---

## Fork & contribute

1. **Fork and install**

   ```bash
   git clone https://github.com/<you>/catacode.git
   cd catacode
   npm install
   npm test && npm run dev
   ```

2. **Pick a seam.** The core (`src/core/`) has no DOM dependencies and is the easiest place to work:
   - `graph.js` — geometry, routing, compass helpers
   - `sim.js` — race rules and timing
   - `nav.js` — built-in exploration
   - `llm.js` — decision transport

3. **Keep the invariants.** Contributions should preserve:
   - per-racer private memory and identical information for all racers;
   - no model call for forced moves or dead ends;
   - the clock pauses while a decision is pending;
   - clean fallback on any endpoint failure;
   - deterministic replays for a fixed seed;
   - no logging/persistence of keys or prompts.

4. **Add tests first.** New navigator scoring, transport behaviour or race rules should come with a headless test. `npm test` must stay green.

5. **Style.** Vanilla ES modules, no framework, no build-time magic beyond Vite. Match the existing comment level: explain *why*, not *what*. Keep `main.js` about orchestration and put logic in `core/`.

6. **Open a PR** with a short description, the seed(s) you tested, and (for UI work) a screenshot at desktop and mobile widths.

### Good first issues

- Add `engines` metadata and a `start` script.
- Schema-validate `network.json` in a test.
- Surface per-decision probabilities in a small telemetry panel.
- Add an empty-state illustration for an exhausted roster.
- Improve the About dialog with a link to the decision schema.
- Add an integration test that runs a real local endpoint when `OLLAMA_HOST` is set (skipped otherwise).

### Feature ideas

- **Decision cache**: hash `state + criteria` and reuse answers for replay/benchmarking; measure agreement across temperatures.
- **Score & noul questions**: ask for confidence or a yes/no sub-question (e.g. “is this a dead end?”) and blend it into the navigator.
- **Shareable races**: encode seed + roster (without keys) in the URL; add a replay scrubber.
- **Endpoint profiles**: opt-in localStorage for endpoint/model pairs, never keys.
- **Tournament mode**: run N seeded races per model and chart win rate, metres walked, decisions, fallback rate.
- **Probability heatmap**: draw per-corridor probability on the map before the racer commits.
- **In-browser inference**: run a tiny decision model via WebGPU/WASM so the hosted demo needs no endpoint.
- **More maps**: other catacomb sectors, catacombs of Rome/Naples, or a generated cave system behind the same graph contract.
- **Mobile drawers**: collapse the roster/leaderboard into sheets on narrow screens.
- **i18n**: the UI copy is English/French-flavoured; extract strings.
- **A11y pass**: automated axe checks, reduced-motion audit, screen-reader flow for the leaderboard.

---

## Privacy & security

- API keys (optional for local models) live only in page memory. Nothing is written to storage, analytics or logs.
- The relay refuses cross-origin calls, strips all headers except `authorization` and `content-type`, never logs payloads, and caps request bodies at 256 KB.
- Error messages are sanitised and API-key patterns are redacted before display.
- Local racers (built-in navigator) never touch the network.
- Ending a race or resetting discards in-flight model replies.

---

## Credits

- **Map:** [Plan des catacombes de Paris, 1857](https://commons.wikimedia.org/wiki/File:Plan_cata_paris_1857_jms.jpg) — Inspection générale des carrières / ingénieurs des mines; BnF scan via Wikimedia Commons, public domain.
- **Visitor facts:** [Catacombes de Paris — official site](https://www.catacombes.paris.fr/) (1.5 km circuit, Denfert-Rochereau access, rue Rémy Dumoncel exit).
- **Typefaces:** Cormorant Garamond, IBM Plex Mono and IBM Plex Sans, bundled offline via [Fontsource](https://fontsource.org/) (SIL Open Font License).
- **Decision API:** [Ollama](https://ollama.com/) System One (`/v1/systemone`), models with the `decision` capability.
- Built with vanilla JavaScript, Canvas 2D, Vite and Node's test runner.

The reconstruction is playable, not a surveying document: automatic vectorisation drops some tiny rooms and can leave artefacts, and distance is approximate.

## License

MITNC-1.1: MIT-style terms plus a No Capture clause.

Use, copy, modify, merge, publish, distribute and sell this freely, commercial use included.

It is not OSI open source. A lab that trains on public knowledge and then restricts public
research, or VIP-gates frontier models to a hand-picked few, is excluded from the license
until that conduct has been cured publicly for 30 consecutive days.

See [LICENSE](LICENSE) for the full text.
