"""Build a small SVG-ready coastline for Great Britain + Ireland from world-atlas 50m topojson.

Writes dashboard/map-paths.json: {"viewBox": [w, h], "proj": {...}, "gb": "M..", "ie": "M.."}.
Run once: python3 -I scripts/build_map.py data/geo_dl/countries-50m.json
"""
import json
import math
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
W, H = 560, 640
LNG0, LNG1, LAT0, LAT1 = -8.4, 2.2, 49.7, 59.0  # crop window
K = math.cos(math.radians(54.5))


def decode_arcs(topo):
    sx, sy = topo["transform"]["scale"]
    tx, ty = topo["transform"]["translate"]
    arcs = []
    for arc in topo["arcs"]:
        x = y = 0
        pts = []
        for dx, dy in arc:
            x += dx
            y += dy
            pts.append((x * sx + tx, y * sy + ty))
        arcs.append(pts)
    return arcs


def ring(arcs, idxs):
    pts = []
    for i in idxs:
        a = arcs[i] if i >= 0 else list(reversed(arcs[~i]))
        pts.extend(a if not pts else a[1:])
    return pts


def proj_params():
    s = min((W - 40) / ((LNG1 - LNG0) * K), (H - 30) / (LAT1 - LAT0))
    ox = (W - (LNG1 - LNG0) * K * s) / 2
    oy = (H - (LAT1 - LAT0) * s) / 2
    return {"lng0": LNG0, "lat1": LAT1, "k": K, "s": s, "ox": ox, "oy": oy}


def project(p, pr):
    lng, lat = p
    return (pr["ox"] + (lng - pr["lng0"]) * pr["k"] * pr["s"], pr["oy"] + (pr["lat1"] - lat) * pr["s"])


def simplify(pts, tol=0.8):
    out = [pts[0]]
    for p in pts[1:]:
        if math.dist(p, out[-1]) >= tol:
            out.append(p)
    return out


def country_path(topo, arcs, cid, pr):
    geom = next(g for g in topo["objects"]["countries"]["geometries"] if str(g.get("id")) == cid)
    polys = geom["arcs"] if geom["type"] == "MultiPolygon" else [geom["arcs"]]
    d = []
    for poly in polys:
        outer = ring(arcs, poly[0])
        if not any(LNG0 <= x <= LNG1 and LAT0 <= y <= LAT1 for x, y in outer):
            continue
        xy = simplify([project(p, pr) for p in outer])
        if len(xy) < 4:
            continue
        # drop tiny islets: they read as noise at this scale
        xs, ys = [p[0] for p in xy], [p[1] for p in xy]
        if (max(xs) - min(xs)) * (max(ys) - min(ys)) < 6:
            continue
        d.append("M" + " L".join(f"{x:.1f} {y:.1f}" for x, y in xy) + "Z")
    return " ".join(d)


def main():
    topo = json.loads(Path(sys.argv[1]).read_text())
    arcs = decode_arcs(topo)
    pr = proj_params()
    out = {"viewBox": [W, H], "proj": pr,
           "gb": country_path(topo, arcs, "826", pr),
           "ie": country_path(topo, arcs, "372", pr)}
    dst = ROOT / "dashboard" / "map-paths.json"
    dst.write_text(json.dumps(out))
    print(f"wrote {dst.relative_to(ROOT)}: {dst.stat().st_size // 1024} KB, gb {len(out['gb'])} chars, ie {len(out['ie'])} chars")


if __name__ == "__main__":
    main()
