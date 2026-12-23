#!/usr/bin/env python3
"""Build src/data/network.json for CATACODE.

Input : scripts/data/graph_clean2.json  (skeleton graph auto-vectorised from the
        public-domain 1857 "Plan des catacombes de Paris", IGC/BnF scan).
Output: src/data/network.json            (metres; real zone + fictional extensions)

Re-run:  python3 scripts/build_network.py
"""
import json, math, os, sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
SRC = os.path.join(HERE, "data", "graph_clean2.json")
OUT = os.path.join(ROOT, "src", "data", "network.json")

# Scale: the plan's graphic scale bar ("Échelle 1/1000", 500 m) spans ~1650 px
# on the 6966x4388 scan  ->  ~3.3 px per metre.  The vectorised crop starts at
# pixel (3500, 2300) of the scan.
PX_PER_M = 3.3
ORIGIN_X, ORIGIN_Y = 3500.0, 2300.0

def to_m(px, py):
    return (round((px - ORIGIN_X) / PX_PER_M, 2), round((py - ORIGIN_Y) / PX_PER_M, 2))

def plen(pts):
    return sum(math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]) for i in range(len(pts) - 1))

def main():
    src = json.load(open(SRC))
    nodes, edges = [], []
    for n in src["nodes"]:
        x, y = to_m(n["x"], n["y"])
        nodes.append({"id": int(n["id"]), "x": x, "y": y, "zone": "real", "kind": "node"})
    node_pos = {n["id"]: (n["x"], n["y"]) for n in nodes}
    for i, e in enumerate(src["edges"]):
        pts = []
        for px, py in e["pts"]:
            p = to_m(px, py)
            q = pts[-1] if pts else None
            if not q or math.hypot(p[0] - q[0], p[1] - q[1]) > 0.01:
                pts.append(p)
        a, b = int(e["a"]), int(e["b"])
        ax, ay = node_pos[a]
        bx, by = node_pos[b]
        if len(pts) < 2:
            pts = [(ax, ay), (bx, by)]
        # The auto-vectorised edge polylines lost a little geometry where
        # junction clusters were merged. Orient each polyline towards its
        # endpoints, then snap the first/last vertex onto the junction so the
        # drawn galleries meet cleanly and distances stay consistent with the
        # points an agent walks between.
        forward = math.hypot(pts[0][0] - ax, pts[0][1] - ay) + math.hypot(pts[-1][0] - bx, pts[-1][1] - by)
        backward = math.hypot(pts[-1][0] - ax, pts[-1][1] - ay) + math.hypot(pts[0][0] - bx, pts[0][1] - by)
        if backward < forward:
            pts.reverse()
        pts[0] = (ax, ay)
        pts[-1] = (bx, by)
        edges.append({"id": f"r{i}", "a": a, "b": b, "pts": pts, "zone": "real", "kind": "gallery", "len": round(plen(pts), 2)})

    # ------------------------------------------------------------------ #
    #  FICTIONAL EXTENSIONS (hand-drawn, inspired by the 1857 plan's     #
    #  gallery shapes but NOT present on any historical map).            #
    #  Coordinates below are in 1857 scan pixels for readability.        #
    # ------------------------------------------------------------------ #
    next_id = 1000
    def fx(x, y, kind="node", name=None):
        nonlocal next_id
        next_id += 1
        mx, my = to_m(x, y)
        n = {"id": next_id, "x": mx, "y": my, "zone": "fiction", "kind": kind}
        if name:
            n["name"] = name
        nodes.append(n)
        return next_id

    def fedge(a, b, via=None, kind="gallery"):
        pts_px = [via[0]] if False else None
        # build pts from endpoints + optional intermediate control points
        return (a, b, via or [], kind)

    fiction_specs = []
    # --- Cluster A : "Carrières des Oubliés" (south of the ossuary) ---
    a1 = fx(4868, 3702)
    a2 = fx(4928, 3722)
    a3 = fx(4974, 3764, "chamber", "Salle des Oubliés")
    a4 = fx(4992, 3698)
    a1b = fx(4792, 3740, "deadend")
    fiction_specs += [
        ("A", 321, a1, []),
        ("A", a1, a2, [(4898, 3714)]),
        ("A", a2, a3, [(4950, 3742)]),
        ("A", a2, a4, [(4966, 3706)]),
        ("A", a4, 318, [(4960, 3668)]),
        ("A", a1, a1b, [(4828, 3722)]),
    ]
    # --- Cluster B : "La Fausse Sortie" (near the real exit) ---
    b1 = fx(3540, 3476)
    b2 = fx(3482, 3508)
    b3 = fx(3448, 3562)
    b4 = fx(3398, 3608, "chamber", "La Fausse Sortie")
    b2b = fx(3412, 3516, "deadend")
    fiction_specs += [
        ("B", 277, b1, [(3562, 3458)]),
        ("B", b1, b2, [(3510, 3494)]),
        ("B", b2, b3, [(3472, 3534)]),
        ("B", b3, b4, [(3430, 3586)]),
        ("B", b2, b2b, [(3450, 3510)]),
    ]
    # --- Cluster C : "Galerie du Chaudron" (north of the start) ---
    c1 = fx(5238, 2325)
    c2 = fx(5300, 2282)
    c3 = fx(5384, 2296)
    c4 = fx(5452, 2342)
    c2b = fx(5256, 2248, "deadend")
    fiction_specs += [
        ("C", 20, c1, [(5258, 2350)]),
        ("C", c1, c2, [(5268, 2300)]),
        ("C", c2, c3, [(5344, 2284)]),
        ("C", c3, c4, [(5424, 2314)]),
        ("C", c4, 28, [(5444, 2384)]),
        ("C", c2, c2b, [(5278, 2264)]),
    ]
    clusters = {"A": "Carrières des Oubliés", "B": "La Fausse Sortie", "C": "Galerie du Chaudron"}
    def node_px(nid):
        n = next(n for n in nodes if n["id"] == nid)
        return (n["x"] * PX_PER_M + ORIGIN_X, n["y"] * PX_PER_M + ORIGIN_Y)
    for k, (cl, a, b, mids) in enumerate(fiction_specs, 1):
        pts_px = [node_px(a)] + list(mids) + [node_px(b)]
        pts = [to_m(px, py) for px, py in pts_px]
        edges.append({"id": f"f{k}", "a": a, "b": b, "pts": pts, "zone": "fiction", "kind": "gallery", "cluster": clusters[cl], "len": round(plen(pts), 2)})

    # ------------------------------------------------------------------ #
    #  Landmarks (label positions in world metres)                        #
    # ------------------------------------------------------------------ #
    def lm(id, label, sub, px, py, zone, align="center", glyph=None, tier=1):
        x, y = to_m(px, py)
        d = {"id": id, "label": label, "sub": sub, "x": x, "y": y, "zone": zone, "align": align, "tier": tier}
        if glyph:
            d["glyph"] = glyph
        return d

    landmarks = [
        lm("start", "Entrée · Denfert-Rochereau", "Départ — avenue du Colonel Henri Rol-Tanguy (emplacement approximatif)",
           5355, 2443, "start", "left", "start", 1),
        lm("exit", "Sortie · Rue Rémy Dumoncel", "Arrivée — 36 rue Rémy Dumoncel (emplacement approximatif)",
           3624, 3603, "exit", "right", "exit", 1),
        lm("ossuary", "L'Ossuaire — galerie des Catacombes", "Relevé 1857 : « Catacombes »",
           4572, 3242, "real", "center", None, 1),
        lm("eaux", "Eaux venues à jour · 4 avril 1837", "Inscription portée sur le plan de 1857",
           4132, 2932, "real", "center", None, 2),
        lm("fictA", "Carrières des Oubliés", "extension inventée",
           4975, 3812, "fiction", "center", None, 2),
        lm("fictB", "La Fausse Sortie", "extension inventée",
           3398, 3660, "fiction", "center", None, 2),
        lm("fictC", "Galerie du Chaudron", "extension inventée",
           5300, 2212, "fiction", "center", None, 2),
    ]

    # bounds
    xs = [p[0] for e in edges for p in e["pts"]] + [n["x"] for n in nodes]
    ys = [p[1] for e in edges for p in e["pts"]] + [n["y"] for n in nodes]
    bounds = {"minX": round(min(xs), 1), "minY": round(min(ys), 1), "maxX": round(max(xs), 1), "maxY": round(max(ys), 1)}

    out = {
        "meta": {
            "title": "Réseau de l'ossuaire — relevé 1857",
            "pxPerMetre": PX_PER_M,
            "sourceCropPx": [3500, 2300, 5600, 3700],
            "underlayRect": {"x": 0, "y": 0, "w": round(2100 / PX_PER_M, 2), "h": round(1400 / PX_PER_M, 2)},
            "start": 30,
            "exit": 307,
            "bounds": bounds,
            "counts": {"nodes": len(nodes), "edges": len(edges),
                       "realEdges": sum(1 for e in edges if e["zone"] == "real"),
                       "fictionEdges": sum(1 for e in edges if e["zone"] == "fiction")},
            "lengthM": {"real": round(sum(e["len"] for e in edges if e["zone"] == "real")),
                        "fiction": round(sum(e["len"] for e in edges if e["zone"] == "fiction"))},
        },
        "nodes": nodes,
        "edges": edges,
        "landmarks": landmarks,
    }
    json.dump(out, open(OUT, "w"), ensure_ascii=False, separators=(",", ":"))
    print("wrote", OUT, out["meta"]["counts"], out["meta"]["lengthM"], "bounds", bounds)

if __name__ == "__main__":
    main()
