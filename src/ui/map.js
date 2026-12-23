// Canvas renderer + pan/zoom controller for the CATACODE tunnel map.
// World coordinates are metres. Real (1857 survey) galleries are drawn as
// bone double-lines; fictional extensions are teal and dashed. The 1857 scan
// sits underneath as a faint survey underlay.

import { ordinal } from '../core/sim.js';

const FONT_DISPLAY = '"Cormorant Garamond", "Iowan Old Style", Georgia, serif';
const FONT_MONO = '"IBM Plex Mono", ui-monospace, "SFMono-Regular", Menlo, monospace';

const C = {
  bg0: '#0c1014',
  bg1: '#050708',
  ink: '#07090c',
  corridor: '#0b0f14',
  bone: '#e1d5bd',
  boneDim: 'rgba(190,178,154,0.30)',
  boneSoft: 'rgba(214,201,176,0.62)',
  teal: '#62c4ba',
  tealDim: 'rgba(98,196,186,0.44)',
  amber: '#f0bd72',
  text: '#ece2cd',
  textDim: 'rgba(214,201,176,0.72)',
  grid: 'rgba(230,220,200,0.045)',
};

function hexToRgb(hex) {
  let h = String(hex || '').replace('#', '');
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  const n = parseInt(h, 16);
  if (!isFinite(n)) return [230, 220, 200];
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function rgba(hex, a) {
  const [r, g, b] = hexToRgb(hex);
  return `rgba(${r},${g},${b},${a})`;
}
function clamp(v, a, b) {
  return Math.max(a, Math.min(b, v));
}
function niceStep(metres) {
  const steps = [5, 10, 20, 50, 100, 200, 500, 1000];
  for (const s of steps) if (s >= metres) return s;
  return 2000;
}

export class MapView {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {object} opts { graph, getAgents, getSelected, getWinner, reducedMotion }
   */
  constructor(canvas, opts) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.graph = opts.graph;
    this.getAgents = opts.getAgents;
    this.getSelected = opts.getSelected;
    this.getWinner = opts.getWinner || (() => null);
    this.reducedMotion = !!opts.reducedMotion;
    this.view = { w: 0, h: 0, dpr: 1 };
    this.cam = { x: 0, y: 0, scale: 1 };
    this.fitScale = 1;
    this._pointers = new Map();
    this._pinch = null;
    this._dragging = false;
    this.underlay = new Image();
    this.underlayReady = false;
    this.underlay.onload = () => {
      this.underlayReady = true;
    };
    this.underlay.src = import.meta.env.BASE_URL + 'plan1857-underlay.jpg';

    this._onPointerDown = this._onPointerDown.bind(this);
    this._onPointerMove = this._onPointerMove.bind(this);
    this._onPointerUp = this._onPointerUp.bind(this);
    this._onWheel = this._onWheel.bind(this);
    this._onDblClick = this._onDblClick.bind(this);
    this._onKeyDown = this._onKeyDown.bind(this);

    canvas.addEventListener('pointerdown', this._onPointerDown);
    canvas.addEventListener('pointermove', this._onPointerMove);
    canvas.addEventListener('pointerup', this._onPointerUp);
    canvas.addEventListener('pointercancel', this._onPointerUp);
    canvas.addEventListener('wheel', this._onWheel, { passive: false });
    canvas.addEventListener('dblclick', this._onDblClick);
    canvas.addEventListener('keydown', this._onKeyDown);

    this._ro = new ResizeObserver(() => this.resize());
    this._ro.observe(canvas);
    this.resize(true);
  }

  destroy() {
    this._ro.disconnect();
  }

  resize(initial = false) {
    const rect = this.canvas.getBoundingClientRect();
    const w = Math.max(50, Math.round(rect.width));
    const h = Math.max(50, Math.round(rect.height));
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const wasFit = initial || Math.abs(this.cam.scale - this.fitScale) < 1e-6;
    this.view = { w, h, dpr };
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    if (wasFit) this.fit();
    else this.fitScale = this._computeFitScale();
  }

  _bounds() {
    return this.graph.meta.bounds;
  }

  _computeFitScale() {
    const b = this._bounds();
    const padX = 44, padY = 46;
    const w = Math.max(60, this.view.w - padX * 2);
    const h = Math.max(60, this.view.h - padY * 2);
    return Math.min(w / (b.maxX - b.minX), h / (b.maxY - b.minY));
  }

  fit() {
    const b = this._bounds();
    this.fitScale = this._computeFitScale();
    this.cam.scale = this.fitScale;
    this.cam.x = (b.minX + b.maxX) / 2;
    this.cam.y = (b.minY + b.maxY) / 2;
  }

  w2s(x, y) {
    return [(x - this.cam.x) * this.cam.scale + this.view.w / 2, (y - this.cam.y) * this.cam.scale + this.view.h / 2];
  }
  s2w(sx, sy) {
    return [(sx - this.view.w / 2) / this.cam.scale + this.cam.x, (sy - this.view.h / 2) / this.cam.scale + this.cam.y];
  }

  zoomAt(sx, sy, factor) {
    const old = this.cam.scale;
    const next = clamp(old * factor, this.fitScale * 0.72, this.fitScale * 20);
    if (next === old) return;
    const wx = (sx - this.view.w / 2) / old + this.cam.x;
    const wy = (sy - this.view.h / 2) / old + this.cam.y;
    this.cam.scale = next;
    this.cam.x = wx - (sx - this.view.w / 2) / next;
    this.cam.y = wy - (sy - this.view.h / 2) / next;
  }

  zoomBy(factor) {
    this.zoomAt(this.view.w / 2, this.view.h / 2, factor);
  }

  panByPixels(dx, dy) {
    this.cam.x -= dx / this.cam.scale;
    this.cam.y -= dy / this.cam.scale;
  }

  _local(e) {
    const r = this.canvas.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  }

  _onPointerDown(e) {
    if (e.button != null && e.button !== 0 && e.pointerType === 'mouse') return;
    try {
      this.canvas.setPointerCapture(e.pointerId);
    } catch {
      /* noop */
    }
    const [x, y] = this._local(e);
    this._pointers.set(e.pointerId, { x, y, sx: e.clientX, sy: e.clientY });
    this._dragging = true;
    this._pinch = null;
    this.canvas.classList.add('is-dragging');
  }

  _onPointerMove(e) {
    const p = this._pointers.get(e.pointerId);
    if (!p) return;
    const [x, y] = this._local(e);
    if (this._pointers.size === 1) {
      const dx = x - p.x, dy = y - p.y;
      p.x = x;
      p.y = y;
      this.panByPixels(dx, dy);
    } else if (this._pointers.size >= 2) {
      p.x = x;
      p.y = y;
      const pts = [...this._pointers.values()];
      const a = pts[0], b = pts[1];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      const mid = [(a.x + b.x) / 2, (a.y + b.y) / 2];
      if (this._pinch && this._pinch.d > 0) {
        this.zoomAt(mid[0], mid[1], d / this._pinch.d);
        this.panByPixels(mid[0] - this._pinch.mid[0], mid[1] - this._pinch.mid[1]);
      }
      this._pinch = { d, mid };
    }
  }

  _onPointerUp(e) {
    this._pointers.delete(e.pointerId);
    try {
      this.canvas.releasePointerCapture(e.pointerId);
    } catch {
      /* noop */
    }
    if (this._pointers.size < 2) this._pinch = null;
    if (this._pointers.size === 0) {
      this._dragging = false;
      this.canvas.classList.remove('is-dragging');
    }
  }

  _onWheel(e) {
    e.preventDefault();
    const [x, y] = this._local(e);
    const k = e.deltaMode === 1 ? 0.045 : 0.0016;
    const f = clamp(Math.exp(-e.deltaY * k), 0.72, 1.42);
    this.zoomAt(x, y, f);
  }

  _onDblClick(e) {
    const [x, y] = this._local(e);
    this.zoomAt(x, y, 1.7);
  }

  _onKeyDown(e) {
    const big = e.shiftKey ? 220 : 64;
    let handled = true;
    switch (e.key) {
      case 'ArrowLeft': this.panByPixels(big, 0); break;
      case 'ArrowRight': this.panByPixels(-big, 0); break;
      case 'ArrowUp': this.panByPixels(0, big); break;
      case 'ArrowDown': this.panByPixels(0, -big); break;
      case '+': case '=': this.zoomBy(1.25); break;
      case '-': case '_': this.zoomBy(0.8); break;
      case '0': case 'Home': this.fit(); break;
      default: handled = false;
    }
    if (handled) e.preventDefault();
  }

  // ------------------------------------------------------------------ render
  render(now = 0) {
    const { w, h, dpr } = this.view;
    if (!w || !h) return;
    const ctx = this.ctx;
    const scale = this.cam.scale;
    const fit = this.fitScale || 1;
    const relZoom = scale / fit;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    // Background: deep ink with a soft central glow
    const bg = ctx.createRadialGradient(w * 0.5, h * 0.46, 10, w * 0.5, h * 0.5, Math.max(w, h) * 0.72);
    bg.addColorStop(0, C.bg0);
    bg.addColorStop(1, C.bg1);
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);

    // Survey grid (world-aligned, adaptive spacing)
    this._drawGrid(ctx, scale, w, h);

    // 1857 scan underlay
    if (this.underlayReady) {
      const r = this.graph.meta.underlayRect;
      const [x0, y0] = this.w2s(r.x, r.y);
      ctx.save();
      ctx.globalAlpha = 0.5;
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(this.underlay, x0, y0, r.w * scale, r.h * scale);
      ctx.restore();
      // fade the underlay toward the edges of its rectangle for a calmer frame
      const [x1, y1] = this.w2s(r.x + r.w, r.y + r.h);
      const g = ctx.createRadialGradient(w / 2, h / 2, Math.min(w, h) * 0.35, w / 2, h / 2, Math.max(w, h) * 0.78);
      g.addColorStop(0, 'rgba(6,8,11,0)');
      g.addColorStop(1, 'rgba(6,8,11,0.55)');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, w, h);
      void x1; void y1;
    }

    const agents = this.getAgents();
    const selectedId = this.getSelected();
    const selected = selectedId ? agents.find((a) => a.id === selectedId) || null : null;

    // Explored set according to the knowledge view
    const explored = new Set();
    if (selected) {
      for (const id of selected.explored) explored.add(id);
    } else {
      for (const a of agents) for (const id of a.explored) explored.add(id);
    }

    // Geometry metrics (world metres -> pixels), exaggerated for legibility
    const baseW = clamp(8.4 * scale, 3.4, 60);
    const wall = clamp(1.15 * scale, 1.25, 5.5);
    const dash = [Math.max(3.5, 2.6 * scale), Math.max(3, 1.7 * scale)];
    const tint = selected ? selected.color : null;

    // Fiction backdrop (soft teal wash)
    ctx.save();
    ctx.lineCap = 'round';
    ctx.strokeStyle = 'rgba(80,170,162,0.07)';
    ctx.lineWidth = baseW + 22;
    for (const edge of this.graph.edges.values()) {
      if (edge.zone !== 'fiction') continue;
      this._path(ctx, edge, scale, w, h);
      ctx.stroke();
    }
    ctx.restore();

    // Corridors: unexplored first, explored on top
    for (const pass of [0, 1]) {
      for (const edge of this.graph.edges.values()) {
        const ex = explored.has(edge.id);
        if (pass === 0 && ex) continue;
        if (pass === 1 && !ex) continue;
        if (edge.zone === 'fiction') this._drawFiction(ctx, edge, ex, baseW, wall, dash, scale, w, h);
        else this._drawReal(ctx, edge, ex, baseW, wall, tint, scale, w, h);
      }
    }

    // Chambers
    for (const node of this.graph.nodes.values()) {
      if (node.kind !== 'chamber') continue;
      const ex = explored.size > 0 && [...this.graph.edges.values()].some((e) => (e.a === node.id || e.b === node.id) && explored.has(e.id));
      const [cx, cy] = this.w2s(node.x, node.y);
      const r = Math.max(5.5, 6.2 * scale);
      ctx.save();
      ctx.fillStyle = '#08120f';
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.lineWidth = Math.max(1.5, wall);
      ctx.strokeStyle = ex ? (tint || C.teal) : C.tealDim;
      if (ex) ctx.strokeStyle = C.teal;
      if (!ex) ctx.setLineDash([Math.max(3, 2.2 * scale), Math.max(2.5, 1.5 * scale)]);
      ctx.stroke();
      ctx.restore();
    }

    // Junction pips (tiny survey marks at decision points)
    if (relZoom > 0.8) {
      const inked = explored;
      ctx.save();
      for (const node of this.graph.nodes.values()) {
        const deg = (this.graph.adj.get(node.id) || []).length;
        if (deg < 3) continue;
        const [sx, sy] = this.w2s(node.x, node.y);
        if (sx < -20 || sy < -20 || sx > w + 20 || sy > h + 20) continue;
        const anyEx = (this.graph.adj.get(node.id) || []).some((o) => inked.has(o.edgeId));
        ctx.beginPath();
        ctx.arc(sx, sy, 1.9, 0, Math.PI * 2);
        ctx.fillStyle = node.zone === 'fiction' ? (anyEx ? 'rgba(98,196,186,0.85)' : 'rgba(98,196,186,0.4)') : anyEx ? 'rgba(240,231,213,0.62)' : 'rgba(206,192,166,0.3)';
        ctx.fill();
      }
      ctx.restore();
    }

    // Trails
    for (const a of agents) {
      if (selected && a.id !== selected.id) continue;
      const trail = a.trail;
      if (trail.length < 2) continue;
      ctx.save();
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.beginPath();
      for (let i = 0; i < trail.length; i++) {
        const [sx, sy] = this.w2s(trail[i][0], trail[i][1]);
        if (i === 0) ctx.moveTo(sx, sy);
        else ctx.lineTo(sx, sy);
      }
      ctx.strokeStyle = rgba(a.color, 0.13);
      ctx.lineWidth = 7.5;
      ctx.stroke();
      ctx.strokeStyle = rgba(a.color, 0.62);
      ctx.lineWidth = 2.1;
      ctx.stroke();
      ctx.restore();
    }

    // Landmarks + finish beacon
    this._drawLandmarks(ctx, scale, relZoom, w, h, now, agents);

    // Agents (selected drawn last)
    const order = [...agents].sort((a, b) => (a.id === selectedId ? 1 : 0) - (b.id === selectedId ? 1 : 0));
    order.forEach((a, idx) => this._drawAgent(ctx, a, idx, agents, selected, now, w, h));

    // Scale bar
    this._drawScaleBar(ctx, scale, w, h);
  }

  _drawGrid(ctx, scale, w, h) {
    const step = niceStep(46 / scale);
    const [wx0, wy0] = this.s2w(0, 0);
    const [wx1, wy1] = this.s2w(w, h);
    ctx.save();
    ctx.strokeStyle = C.grid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = Math.floor(wx0 / step) * step; x <= wx1; x += step) {
      const [sx] = this.w2s(x, 0);
      ctx.moveTo(Math.round(sx) + 0.5, 0);
      ctx.lineTo(Math.round(sx) + 0.5, h);
    }
    for (let y = Math.floor(wy0 / step) * step; y <= wy1; y += step) {
      const [, sy] = this.w2s(0, y);
      ctx.moveTo(0, Math.round(sy) + 0.5);
      ctx.lineTo(w, Math.round(sy) + 0.5);
    }
    ctx.stroke();
    ctx.restore();
  }

  _path(ctx, edge, scale, w, h) {
    const path = edge.pathA;
    ctx.beginPath();
    for (let i = 0; i < path.length; i++) {
      const [sx, sy] = this.w2s(path[i][0], path[i][1]);
      if (i === 0) ctx.moveTo(sx, sy);
      else ctx.lineTo(sx, sy);
    }
    void scale; void w; void h;
  }

  _drawReal(ctx, edge, explored, baseW, wall, tint, scale, w, h) {
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.setLineDash([]);
    // wall (outer)
    ctx.strokeStyle = explored ? (tint ? rgba(tint, 0.86) : 'rgba(226,214,190,0.93)') : C.boneDim;
    ctx.lineWidth = baseW + 2 * wall;
    this._path(ctx, edge, scale, w, h);
    ctx.stroke();
    // floor (inner)
    ctx.strokeStyle = explored ? '#0b0f14' : 'rgba(6,8,11,0.74)';
    ctx.lineWidth = baseW;
    ctx.stroke();
    ctx.restore();
  }

  _drawFiction(ctx, edge, explored, baseW, wall, dash, scale, w, h) {
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.setLineDash(dash);
    ctx.lineCap = 'butt';
    ctx.strokeStyle = explored ? 'rgba(110,212,201,0.96)' : C.tealDim;
    ctx.lineWidth = baseW + 2 * wall;
    this._path(ctx, edge, scale, w, h);
    ctx.stroke();
    // floor
    ctx.setLineDash([]);
    ctx.lineCap = 'round';
    ctx.strokeStyle = explored ? '#08120f' : 'rgba(6,11,11,0.8)';
    ctx.lineWidth = baseW;
    ctx.stroke();
    ctx.restore();
  }

  _text(ctx, text, x, y, { font, fill, align = 'center', baseline = 'alphabetic', halo = true, haloColor = 'rgba(5,7,9,0.86)', haloW = 4, spacing = '0px' }) {
    ctx.save();
    ctx.font = font;
    ctx.textAlign = align;
    ctx.textBaseline = baseline;
    if ('letterSpacing' in ctx) ctx.letterSpacing = spacing;
    if (halo) {
      ctx.lineJoin = 'round';
      ctx.strokeStyle = haloColor;
      ctx.lineWidth = haloW;
      ctx.strokeText(text, x, y);
    }
    ctx.fillStyle = fill;
    ctx.fillText(text, x, y);
    ctx.restore();
  }

  _drawLandmarks(ctx, scale, relZoom, w, h, now, agents) {
    const showMinor = relZoom >= 1.12;
    const winner = this.getWinner();
    const running = winner == null && agents.some((a) => a.status === 'moving' || a.status === 'deciding');
    for (const lm of this.graph.landmarks) {
      if (lm.tier === 2 && !showMinor) continue;
      const [sx, sy] = this.w2s(lm.x, lm.y);
      if (sx < -220 || sy < -80 || sx > w + 220 || sy > h + 80) continue;
      const isStart = lm.zone === 'start';
      const isExit = lm.zone === 'exit';
      const isFiction = lm.zone === 'fiction';
      const isReal = lm.zone === 'real';
      let col = C.text;
      let subCol = C.textDim;
      if (isStart) { col = C.amber; subCol = 'rgba(240,189,114,0.72)'; }
      if (isFiction) { col = '#7fd3c9'; subCol = 'rgba(127,211,201,0.72)'; }
      if (isReal) { col = '#e9dfca'; subCol = 'rgba(214,201,176,0.75)'; }

      let tx = sx, ty = sy;
      if (isStart) {
        // entrance marker: amber ring with a downward chevron
        ctx.save();
        ctx.beginPath();
        ctx.arc(sx, sy, 10, 0, Math.PI * 2);
        ctx.fillStyle = '#0a0d10';
        ctx.fill();
        ctx.lineWidth = 2.2;
        ctx.strokeStyle = C.amber;
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(sx - 4, sy - 4);
        ctx.lineTo(sx, sy + 1);
        ctx.lineTo(sx + 4, sy - 4);
        ctx.moveTo(sx, sy - 8);
        ctx.lineTo(sx, sy + 1);
        ctx.strokeStyle = C.amber;
        ctx.lineWidth = 2;
        ctx.stroke();
        ctx.restore();
        tx = sx + 16; ty = sy - 3;
      } else if (isExit) {
        // exit beacon: bone target + pulsing ring while the race runs
        ctx.save();
        if (running && !this.reducedMotion) {
          const ph = (now / 1900) % 1;
          ctx.beginPath();
          ctx.arc(sx, sy, 12 + ph * 26, 0, Math.PI * 2);
          ctx.strokeStyle = `rgba(242,230,207,${0.5 * (1 - ph)})`;
          ctx.lineWidth = 2;
          ctx.stroke();
        } else if (running) {
          ctx.beginPath();
          ctx.arc(sx, sy, 18, 0, Math.PI * 2);
          ctx.strokeStyle = 'rgba(242,230,207,0.35)';
          ctx.lineWidth = 1.5;
          ctx.stroke();
        }
        ctx.beginPath();
        ctx.arc(sx, sy, 10, 0, Math.PI * 2);
        ctx.fillStyle = '#0a0d10';
        ctx.fill();
        ctx.lineWidth = 2.2;
        ctx.strokeStyle = '#f2e6cf';
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(sx, sy, 4, 0, Math.PI * 2);
        ctx.fillStyle = '#f2e6cf';
        ctx.fill();
        ctx.restore();
        tx = sx - 16; ty = sy + 4;
      } else if (isFiction) {
        ctx.save();
        ctx.beginPath();
        ctx.arc(sx, sy, 3, 0, Math.PI * 2);
        ctx.fillStyle = '#0a1514';
        ctx.fill();
        ctx.strokeStyle = '#7fd3c9';
        ctx.lineWidth = 1.5;
        ctx.stroke();
        ctx.restore();
      } else {
        ctx.save();
        ctx.beginPath();
        ctx.arc(sx, sy, 2.4, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(233,223,202,0.8)';
        ctx.fill();
        ctx.restore();
      }

      const align = lm.align === 'left' ? 'left' : lm.align === 'right' ? 'right' : 'center';
      const big = isStart || isExit || lm.tier === 1;
      // Only show the main label for the start / exit; the sub-line appears when zoomed in.
      const font = `italic 600 ${big ? (isStart || isExit ? 20 : 17) : 15}px ${FONT_DISPLAY}`;
      if (big || showMinor) {
        this._text(ctx, lm.label, tx, ty, { font, fill: col, align, halo: true, haloW: 4.5 });
      }
      if (showMinor && lm.sub) {
        const subFont = `500 ${isStart || isExit ? 9.5 : 9}px ${FONT_MONO}`;
        this._text(ctx, lm.sub.toUpperCase(), tx, ty + (isStart || isExit ? 15 : 13), {
          font: subFont, fill: subCol, align, halo: true, haloW: 3.5, spacing: '0.6px',
        });
      }
    }
  }

  _drawAgent(ctx, a, idx, agents, selected, now, w, h) {
    let [sx, sy] = this.w2s(a.pos.x, a.pos.y);
    const dimmed = selected && a.id !== selected.id;
    // Spread markers that share a node (start line-up / finishers at the exit)
    if (a.status === 'ready' || a.finished || a.status === 'finished') {
      const n = Math.max(2, agents.length);
      const k = a.status === 'ready' ? agents.indexOf(a) : (a.rank || 1) - 1;
      const ang = -Math.PI / 2 + (k * Math.PI * 2) / n;
      const rad = 15;
      sx += Math.cos(ang) * rad;
      sy += Math.sin(ang) * rad;
    }
    const color = a.color;
    const pulse = this.reducedMotion ? 0.5 : 0.5 + 0.5 * Math.sin(now / 260 + idx * 1.7);
    ctx.save();
    ctx.globalAlpha = dimmed ? 0.38 : 1;

    // pulsing halo for the winner
    if (a.id === this.getWinner()) {
      const r = 15 + (this.reducedMotion ? 2 : 3.5 * Math.sin(now / 300));
      ctx.beginPath();
      ctx.arc(sx, sy, r, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(255,226,160,0.92)';
      ctx.lineWidth = 2.2;
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(sx, sy, r + 5, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(255,226,160,0.28)';
      ctx.lineWidth = 1.2;
      ctx.stroke();
    }

    // deciding ring (thinking)
    if (a.status === 'deciding') {
      ctx.save();
      ctx.beginPath();
      ctx.arc(sx, sy, 13.5, 0, Math.PI * 2);
      ctx.setLineDash([3.5, 4]);
      ctx.lineDashOffset = this.reducedMotion ? 0 : -(now / 45) % 100;
      ctx.strokeStyle = rgba(color, 0.95);
      ctx.lineWidth = 1.8;
      ctx.stroke();
      ctx.restore();
    } else if (a.status === 'ready') {
      ctx.beginPath();
      ctx.arc(sx, sy, 12.5, 0, Math.PI * 2);
      ctx.strokeStyle = rgba(color, 0.35 + 0.3 * pulse);
      ctx.lineWidth = 1.4;
      ctx.stroke();
    }

    // glow + core
    ctx.save();
    ctx.shadowColor = rgba(color, 0.9);
    ctx.shadowBlur = 14;
    ctx.beginPath();
    ctx.arc(sx, sy, 8, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.restore();
    ctx.beginPath();
    ctx.arc(sx, sy, 8, 0, Math.PI * 2);
    ctx.strokeStyle = '#06080b';
    ctx.lineWidth = 2;
    ctx.stroke();

    // initial
    ctx.font = `700 10px ${FONT_MONO}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#08090b';
    if ('letterSpacing' in ctx) ctx.letterSpacing = '0px';
    ctx.fillText((a.name || '?').trim().charAt(0).toUpperCase(), sx, sy + 0.5);

    // name chip
    const isWinner = a.id === this.getWinner();
    const label = (isWinner ? '★ ' : '') + a.name.toUpperCase();
    ctx.font = `600 10px ${FONT_MONO}`;
    if ('letterSpacing' in ctx) ctx.letterSpacing = '0.6px';
    const tw = ctx.measureText(label).width;
    const cw = tw + 12, ch = 17;
    const above = idx % 2 === 0;
    let cx = clamp(sx - cw / 2, 4, w - cw - 4);
    let cy = above ? sy - 14 - ch - 11 : sy + 15 + 11;
    cy = clamp(cy, 4, h - ch - 4);
    // leader line
    ctx.beginPath();
    ctx.moveTo(sx, sy + (above ? -10 : 10));
    ctx.lineTo(sx, above ? cy + ch : cy);
    ctx.strokeStyle = rgba(color, 0.55);
    ctx.lineWidth = 1;
    ctx.stroke();
    this._roundRect(ctx, cx, cy, cw, ch, 3);
    ctx.fillStyle = 'rgba(6,8,11,0.86)';
    ctx.fill();
    ctx.strokeStyle = isWinner ? 'rgba(255,226,160,0.95)' : rgba(color, 0.8);
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = isWinner ? '#ffe4a8' : '#f1e8d6';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, cx + 6, cy + ch / 2 + 0.5);
    ctx.restore();
  }

  _roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  _drawScaleBar(ctx, scale, w, h) {
    const targetPx = 118;
    const raw = targetPx / scale;
    const steps = [5, 10, 20, 25, 50, 100, 200, 250, 500, 1000];
    let m = steps[steps.length - 1];
    for (const s of steps) if (s >= raw) { m = s; break; }
    const len = m * scale;
    const x1 = w - 22, x0 = x1 - len, y = h - 22;
    ctx.save();
    // soft backdrop for legibility
    const g = ctx.createLinearGradient(x0 - 60, 0, x1 + 12, 0);
    g.addColorStop(0, 'rgba(5,7,9,0)');
    g.addColorStop(0.35, 'rgba(5,7,9,0.55)');
    g.addColorStop(1, 'rgba(5,7,9,0.55)');
    ctx.fillStyle = g;
    ctx.fillRect(x0 - 64, y - 26, len + 78, 36);
    ctx.strokeStyle = 'rgba(232,222,202,0.85)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(x0, y - 5);
    ctx.lineTo(x0, y);
    ctx.lineTo(x1, y);
    ctx.lineTo(x1, y - 5);
    ctx.moveTo(x0 + len / 2, y);
    ctx.lineTo(x0 + len / 2, y - 3.5);
    ctx.stroke();
    ctx.font = `500 10px ${FONT_MONO}`;
    ctx.fillStyle = 'rgba(232,222,202,0.9)';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'alphabetic';
    if ('letterSpacing' in ctx) ctx.letterSpacing = '0.6px';
    ctx.fillText(`${m} m`, x1, y - 9);
    ctx.textAlign = 'left';
    ctx.fillStyle = 'rgba(214,201,176,0.6)';
    ctx.fillText('1857', x0 - 48, y);
    ctx.restore();
    void ordinal;
  }
}
