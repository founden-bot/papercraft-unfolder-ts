/**
 * A low-poly papercraft template from any 3D model: simplifies to crisp flat facets, unfolds connected
 * islands rigidly in 2D with 0% edge distortion and zero overlapping triangles, classifies every fold
 * as mountain or valley from its true 3D dihedral angle, places non-overlapping numbered glue tabs,
 * and computes a piece-by-piece assembly order. ISOMORPHIC: runs in a Web Worker or Node.
 */

export const PAPERCRAFT_LEVELS = {
  easy: { target: 76, maxPerIsland: 22 },
  classic: { target: 136, maxPerIsland: 26 },
  detailed: { target: 216, maxPerIsland: 30 },
} as const;
export type PapercraftLevel = keyof typeof PAPERCRAFT_LEVELS;

export type FoldKind = "mountain" | "valley" | "flat";
export type Point2 = [number, number];

export interface PaperTri {
  /** Index in the simplified 3D mesh. */
  face: number;
  /** Exact 2D vertex positions in normalized model-height units (island min corner at 0, 0). */
  p: [Point2, Point2, Point2];
  /** sRGB face colour (0..255). */
  colour: [number, number, number];
}

export interface PaperFold {
  /** Endpoints of the shared internal crease in island 2D space. */
  a: Point2;
  b: Point2;
  kind: FoldKind;
  /** Signed dihedral angle in radians (>0 mountain, <0 valley). */
  angle: number;
}

export interface PaperCut {
  /** Matching edge pair number printed on both mating sides (1..N), or 0 for an open boundary on a non-closed mesh. */
  id: number;
  /** Piece index this edge glues to, or -1 if open boundary. */
  to: number;
  /** Counter-clockwise boundary edge endpoints on this island. */
  a: Point2;
  b: Point2;
  /** Outward unit normal in 2D (pointing away from the face interior). */
  out: Point2;
  /** Whether this side carries the trapezoidal glue tab (only one side of each pair does). */
  hasTab: boolean;
  /** Maximum clear tab depth in normalized units (so tight concave corners never overlap a neighbour face). */
  tabScale: number;
  /** Owning triangle colour so edge numbers pick high-contrast ink on dark facets. */
  colour: [number, number, number];
}

export interface PaperPiece {
  letter: string;
  triangles: PaperTri[];
  folds: PaperFold[];
  cuts: PaperCut[];
  /** Island bounding box in normalized model-height units (excluding glue tabs). */
  width: number;
  height: number;
  /** Sum of 2D triangle areas in normalized units squared. */
  area: number;
  /** Average 3D position on the model, for ordering and view labelling. */
  middle: [number, number, number];
}

export interface PapercraftPattern {
  pieces: PaperPiece[];
  /** Simplified 3D mesh (normalized so yMin = 0, yMax = 1, centred in X/Z). */
  points: Float32Array;
  triangles: Uint32Array;
  /** Which island index each simplified 3D triangle belongs to. */
  owner: Int16Array;
  /** Per-face sRGB colour (3 bytes per simplified triangle). */
  colours: Uint8Array;
  /** Fold and cut edge segments on the 3D mesh: [x0,y0,z0, x1,y1,z1, ...] for viewer creases. */
  foldLines: Float32Array;
  cutLines: Float32Array;
  /** Model width, height (= 1), depth in normalized units. */
  size: [number, number, number];
  /** Total simplified triangles and numbered glue pairs. */
  faces: number;
  pairs: number;
}

export type ColourAt = (x: number, y: number, z: number, nx: number, ny: number, nz: number) => [number, number, number];

export class PapercraftError extends Error {}

const FLAT_ANGLE = (8 * Math.PI) / 180;
/** Keep islands compact enough to fit cleanly on A4/Letter without awkward multi-page splits up to ~30 cm tall. */
const MAX_ISLAND_SHORT = 0.62;
const MAX_ISLAND_LONG = 0.88;

export function letterOf(index: number): string {
  let n = index;
  let out = "";
  do {
    out = String.fromCharCode(65 + (n % 26)) + out;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return out;
}

/** Simplify any closed or open mesh cleanly to a crisp low-poly triangle count using meshoptimizer. */
export async function simplifyForPapercraft(
  points: Float32Array,
  triangles: Uint32Array,
  target: number,
): Promise<{ points: Float32Array; triangles: Uint32Array }> {
  const faceCount = Math.floor(triangles.length / 3);
  if (faceCount < 4) throw new PapercraftError("This model does not have enough faces for papercraft.");
  if (faceCount <= target) return normalizeMesh(points, triangles);

  const { MeshoptSimplifier: simplifier } = await import("meshoptimizer/simplifier");
  await simplifier.ready;

  const attempt = (to: number, prune: number | null) => {
    const p = points.slice();
    const t = triangles.slice();
    const [left] = simplifier.simplifyWithUpdate(
      t,
      p,
      3,
      new Float32Array(p.length / 3),
      1,
      [0],
      null,
      to * 3,
      prune ?? 1,
      prune ? ["Prune", "RegularizeLight"] : ["RegularizeLight"],
    );
    return { points: p, triangles: t.slice(0, left) };
  };

  let made = attempt(target, null);
  for (const prune of [0.008, 0.02, 0.04, 0.08, 0.15]) {
    if (made.triangles.length / 3 <= target * 1.08) break;
    const fewer = attempt(target, prune);
    if (fewer.triangles.length >= 12) made = fewer;
  }
  if (made.triangles.length / 3 > target * 1.15) {
    const [sloppy] = simplifier.simplifySloppy(triangles, points, 3, null, target * 3, 1);
    if (sloppy.length >= 12) made = { points: points.slice(), triangles: new Uint32Array(sloppy) };
  }

  const [remap, unique] = simplifier.compactMesh(made.triangles);
  const kept = new Float32Array(unique * 3);
  for (let v = 0; v < remap.length; v++) {
    if (remap[v] !== 0xffffffff) kept.set(made.points.subarray(v * 3, v * 3 + 3), remap[v] * 3);
  }
  const low = normalizeMesh(kept, made.triangles), clean = foldable(low.points, low.triangles);
  return normalizeMesh(clean.points, clean.triangles);
}

/**
 * Takes out what paper cannot be: a fin (two faces lying on each other, all that is left of an ear once it has no thickness), and a
 * sliver narrower than `least` model heights, whose shortest edge is closed. An edge is closed only where the surface stays whole
 * and no neighbouring face turns over.
 */
export function foldable(points: Float32Array, triangles: Uint32Array, least = 0.016): { points: Float32Array; triangles: Uint32Array } {
  const P = points.slice();
  let faces: [number, number, number][] = [];
  for (let i = 0; i < triangles.length; i += 3) faces.push([triangles[i], triangles[i + 1], triangles[i + 2]]);
  const at = (v: number): [number, number, number] => [P[v * 3], P[v * 3 + 1], P[v * 3 + 2]];
  const apart = (u: number, v: number) => Math.hypot(P[u * 3] - P[v * 3], P[u * 3 + 1] - P[v * 3 + 1], P[u * 3 + 2] - P[v * 3 + 2]);
  const normal = (f: [number, number, number]): [number, number, number] => {
    const [a, b, c] = f.map(at), u = b.map((x, k) => x - a[k]), w = c.map((x, k) => x - a[k]);
    return [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
  };
  const narrow = (f: [number, number, number]) => Math.hypot(...normal(f)) / Math.max(apart(f[0], f[1]), apart(f[1], f[2]), apart(f[2], f[0]), 1e-12);
  const dropFins = () => {
    for (;;) {
      const twice = new Map<string, number[]>();
      faces.forEach((f, i) => { const key = [...f].sort((a, b) => a - b).join(); twice.set(key, [...(twice.get(key) ?? []), i]); });
      const out = new Set([...twice.values()].filter((l) => l.length > 1).flatMap((l) => l.slice(0, l.length - (l.length % 2))));
      if (!out.size) return;
      faces = faces.filter((_, i) => !out.has(i));
    }
  };
  const close = (keep: number, drop: number): boolean => {
    const near = (v: number) => new Set(faces.filter((f) => f.includes(v)).flat().filter((n) => n !== v));
    const a = near(keep), b = near(drop);
    if ([...a].filter((n) => b.has(n)).length !== 2) return false;
    const moved = faces.filter((f) => f.includes(drop) && !f.includes(keep));
    for (const f of moved) {
      const was = normal(f), now = normal(f.map((v) => (v === drop ? keep : v)) as [number, number, number]);
      const cos = (was[0] * now[0] + was[1] * now[1] + was[2] * now[2]) / (Math.hypot(...was) * Math.hypot(...now) || 1);
      if (cos < 0.3) return false;
    }
    faces = faces.filter((f) => !(f.includes(drop) && f.includes(keep))).map((f) => f.map((v) => (v === drop ? keep : v)) as [number, number, number]);
    return true;
  };

  dropFins();
  const left = new Set<string>();
  for (let guard = 0; guard < 200 && faces.length > 12; guard++) {
    const worst = faces.filter((f) => !left.has(f.join()) && narrow(f) < least).sort((f, g) => narrow(f) - narrow(g))[0];
    if (!worst) break;
    const edges = [[0, 1], [1, 2], [2, 0]].map(([i, k]) => [worst[i], worst[k]]).sort((x, y) => apart(x[0], x[1]) - apart(y[0], y[1]));
    if (!edges.slice(0, 2).some(([u, v]) => close(u, v) || close(v, u))) left.add(worst.join());
    else dropFins();
  }
  return apartWhereTouching(P, faces);
}

/**
 * Two legs that touch along a line share an edge four faces use, and an unfolder cannot number such an edge. The faces are paired
 * the way each leg closes on itself, and every leg gets corners of its own at the same place.
 */
function apartWhereTouching(P: Float32Array, faces: [number, number, number][]): { points: Float32Array; triangles: Uint32Array } {
  const at = (v: number) => [P[v * 3], P[v * 3 + 1], P[v * 3 + 2]];
  const cross = (a: number[], b: number[]) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const less = (a: number[], b: number[]) => a.map((x, k) => x - b[k]);
  const normals = faces.map(([a, b, c]) => { const n = cross(less(at(b), at(a)), less(at(c), at(a))), l = Math.hypot(...n) || 1; return n.map((x) => x / l); });
  const lists = new Map<string, { face: number; from: number; to: number }[]>();
  faces.forEach((f, face) => [0, 1, 2].forEach((e) => {
    const from = f[e], to = f[(e + 1) % 3], key = from < to ? `${from}_${to}` : `${to}_${from}`;
    lists.set(key, [...(lists.get(key) ?? []), { face, from, to }]);
  }));
  // Corners that belong together: a corner is a face times three plus its place in the face.
  const root = Array.from({ length: faces.length * 3 }, (_, i) => i);
  const top = (i: number): number => (root[i] === i ? i : (root[i] = top(root[i])));
  const corner = (face: number, v: number) => face * 3 + faces[face].indexOf(v);
  for (const list of lists.values()) {
    const ways = list.filter((h) => h.from < h.to), back = list.filter((h) => h.from > h.to);
    while (ways.length && back.length) {
      // The sharpest solid angle first: that is one leg's own two sides, never one side of each leg.
      let best = { i: 0, k: 0, turn: -Infinity };
      ways.forEach((h, i) => back.forEach((g, k) => {
        const along = less(at(h.to), at(h.from)), l = Math.hypot(...along) || 1;
        const turn = Math.atan2(dot(cross(normals[h.face], normals[g.face]), along) / l, dot(normals[h.face], normals[g.face]));
        if (turn > best.turn) best = { i, k, turn };
      }));
      const [h] = ways.splice(best.i, 1), [g] = back.splice(best.k, 1);
      for (const v of [h.from, h.to]) root[top(corner(h.face, v))] = top(corner(g.face, v));
    }
  }
  const ids = new Map<number, number>(), points: number[] = [], triangles = new Uint32Array(faces.length * 3);
  faces.forEach((f, face) => f.forEach((v, k) => {
    const group = top(face * 3 + k);
    let id = ids.get(group);
    if (id === undefined) { id = points.length / 3; ids.set(group, id); points.push(...at(v)); }
    triangles[face * 3 + k] = id;
  }));
  return { points: new Float32Array(points), triangles };
}

/** Remove degenerate triangles and normalize so yMin = 0, height = 1, centred in X and Z. */
function normalizeMesh(rawPoints: Float32Array, rawTriangles: Uint32Array): { points: Float32Array; triangles: Uint32Array } {
  const clean: number[] = [];
  for (let i = 0; i < rawTriangles.length; i += 3) {
    const a = rawTriangles[i], b = rawTriangles[i + 1], c = rawTriangles[i + 2];
    if (a === b || b === c || c === a) continue;
    const ax = rawPoints[a * 3], ay = rawPoints[a * 3 + 1], az = rawPoints[a * 3 + 2];
    const ux = rawPoints[b * 3] - ax, uy = rawPoints[b * 3 + 1] - ay, uz = rawPoints[b * 3 + 2] - az;
    const vx = rawPoints[c * 3] - ax, vy = rawPoints[c * 3 + 1] - ay, vz = rawPoints[c * 3 + 2] - az;
    const area2 = Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
    if (area2 < 1e-8) continue;
    clean.push(a, b, c);
  }
  if (clean.length < 12) throw new PapercraftError("This model has too few valid faces to unfold.");

  // Compact used vertices
  const map = new Map<number, number>();
  const verts: number[] = [];
  const tris = new Uint32Array(clean.length);
  for (let i = 0; i < clean.length; i++) {
    const old = clean[i];
    let idx = map.get(old);
    if (idx === undefined) {
      idx = verts.length / 3;
      map.set(old, idx);
      verts.push(rawPoints[old * 3], rawPoints[old * 3 + 1], rawPoints[old * 3 + 2]);
    }
    tris[i] = idx;
  }

  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (let i = 0; i < verts.length; i += 3) {
    const x = verts[i], y = verts[i + 1], z = verts[i + 2];
    if (x < x0) x0 = x; if (x > x1) x1 = x;
    if (y < y0) y0 = y; if (y > y1) y1 = y;
    if (z < z0) z0 = z; if (z > z1) z1 = z;
  }
  const h = y1 - y0;
  if (!(h > 1e-6)) throw new PapercraftError("This model is completely flat.");
  const mx = (x0 + x1) / 2, mz = (z0 + z1) / 2;
  const pts = new Float32Array(verts.length);
  for (let i = 0; i < verts.length; i += 3) {
    pts[i] = (verts[i] - mx) / h;
    pts[i + 1] = (verts[i + 1] - y0) / h;
    pts[i + 2] = (verts[i + 2] - mz) / h;
  }
  return { points: pts, triangles: tris };
}

/* -------------------------------- 2D Geometry & Overlap Checks -------------------------------- */

function cross2(ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

function pointInTri(px: number, py: number, t: [Point2, Point2, Point2]): boolean {
  const c0 = cross2(t[0][0], t[0][1], t[1][0], t[1][1], px, py);
  const c1 = cross2(t[1][0], t[1][1], t[2][0], t[2][1], px, py);
  const c2 = cross2(t[2][0], t[2][1], t[0][0], t[0][1], px, py);
  return (c0 >= 0 && c1 >= 0 && c2 >= 0) || (c0 <= 0 && c1 <= 0 && c2 <= 0);
}

function segmentsProperIntersect(a: Point2, b: Point2, c: Point2, d: Point2): boolean {
  const d1 = cross2(c[0], c[1], d[0], d[1], a[0], a[1]);
  const d2 = cross2(c[0], c[1], d[0], d[1], b[0], b[1]);
  const d3 = cross2(a[0], a[1], b[0], b[1], c[0], c[1]);
  const d4 = cross2(a[0], a[1], b[0], b[1], d[0], d[1]);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}

/** Shrink a 2D triangle slightly toward its centroid so shared edges/vertices touch cleanly without false overlap. */
function insetTri(t: [Point2, Point2, Point2], frac = 0.002): [Point2, Point2, Point2] {
  const cx = (t[0][0] + t[1][0] + t[2][0]) / 3;
  const cy = (t[0][1] + t[1][1] + t[2][1]) / 3;
  const pull = (p: Point2): Point2 => [p[0] + (cx - p[0]) * frac, p[1] + (cy - p[1]) * frac];
  return [pull(t[0]), pull(t[1]), pull(t[2])];
}

function triOverlap(a: [Point2, Point2, Point2], b: [Point2, Point2, Point2]): boolean {
  const ax0 = Math.min(a[0][0], a[1][0], a[2][0]), ax1 = Math.max(a[0][0], a[1][0], a[2][0]);
  const bx0 = Math.min(b[0][0], b[1][0], b[2][0]), bx1 = Math.max(b[0][0], b[1][0], b[2][0]);
  if (ax1 <= bx0 + 1e-6 || bx1 <= ax0 + 1e-6) return false;
  const ay0 = Math.min(a[0][1], a[1][1], a[2][1]), ay1 = Math.max(a[0][1], a[1][1], a[2][1]);
  const by0 = Math.min(b[0][1], b[1][1], b[2][1]), by1 = Math.max(b[0][1], b[1][1], b[2][1]);
  if (ay1 <= by0 + 1e-6 || by1 <= ay0 + 1e-6) return false;

  const sa = insetTri(a);
  const sb = insetTri(b);
  for (let i = 0; i < 3; i++) {
    if (pointInTri(sa[i][0], sa[i][1], sb)) return true;
    if (pointInTri(sb[i][0], sb[i][1], sa)) return true;
  }
  for (let i = 0; i < 3; i++) {
    const a1 = sa[i], a2 = sa[(i + 1) % 3];
    for (let j = 0; j < 3; j++) {
      if (segmentsProperIntersect(a1, a2, sb[j], sb[(j + 1) % 3])) return true;
    }
  }
  return false;
}

/** Check if a convex quad (glue tab) overlaps any triangle of the island. */
function tabHitsIsland(quad: [Point2, Point2, Point2, Point2], tris: [Point2, Point2, Point2][]): boolean {
  const t1: [Point2, Point2, Point2] = [quad[0], quad[1], quad[2]];
  const t2: [Point2, Point2, Point2] = [quad[0], quad[2], quad[3]];
  for (const t of tris) {
    if (triOverlap(t1, t) || triOverlap(t2, t)) return true;
  }
  return false;
}

/** Build the trapezoidal glue tab quad on a CCW boundary edge a -> b with outward normal out. */
export function tabQuad(a: Point2, b: Point2, out: Point2, depth: number): [Point2, Point2, Point2, Point2] {
  const dx = b[0] - a[0], dy = b[1] - a[1], len = Math.hypot(dx, dy) || 1;
  const ux = dx / len, uy = dy / len;
  const d = Math.min(depth, len * 0.36);
  const bevel = Math.min(d * 0.78, len * 0.28);
  return [
    a,
    [a[0] + ux * bevel + out[0] * d, a[1] + uy * bevel + out[1] * d],
    [b[0] - ux * bevel + out[0] * d, b[1] - uy * bevel + out[1] * d],
    b,
  ];
}

/* -------------------------------- Exact Rigid Unfolding -------------------------------- */

interface Twin {
  face: number;
  edge: number;
  angle: number;
  kind: FoldKind;
  length: number;
}

interface PlacedTri {
  face: number;
  p: [Point2, Point2, Point2];
}

/** Unfold a simplified 3D mesh into non-overlapping, numbered 2D papercraft islands. */
export function unfoldPapercraft(
  points: Float32Array,
  triangles: Uint32Array,
  level: PapercraftLevel,
  colourAt: ColourAt,
  /** The largest piece that fits the sheet, in model heights (see `fitOf` in papercraft-pdf.ts). Left out, a general limit holds. */
  fit: { short: number; long: number } = { short: MAX_ISLAND_SHORT, long: MAX_ISLAND_LONG },
): PapercraftPattern {
  const faces = Math.floor(triangles.length / 3);
  if (faces < 4) throw new PapercraftError("Not enough triangles to unfold.");

  // 1. Per-face 3D geometry & sampled colours
  const normals = new Float32Array(faces * 3);
  const areas = new Float32Array(faces);
  const centroids = new Float32Array(faces * 3);
  const colours = new Uint8Array(faces * 3);

  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (let i = 0; i < points.length; i += 3) {
    if (points[i] < x0) x0 = points[i]; if (points[i] > x1) x1 = points[i];
    if (points[i + 2] < z0) z0 = points[i + 2]; if (points[i + 2] > z1) z1 = points[i + 2];
  }

  for (let f = 0; f < faces; f++) {
    const i0 = triangles[f * 3] * 3, i1 = triangles[f * 3 + 1] * 3, i2 = triangles[f * 3 + 2] * 3;
    const ax = points[i0], ay = points[i0 + 1], az = points[i0 + 2];
    const bx = points[i1], by = points[i1 + 1], bz = points[i1 + 2];
    const cx = points[i2], cy = points[i2 + 1], cz = points[i2 + 2];
    const ex = bx - ax, ey = by - ay, ez = bz - az;
    const gx = cx - ax, gy = cy - ay, gz = cz - az;
    const nx = ey * gz - ez * gy, ny = ez * gx - ex * gz, nz = ex * gy - ey * gx;
    const nl = Math.hypot(nx, ny, nz) || 1;
    const unx = nx / nl, uny = ny / nl, unz = nz / nl;
    normals[f * 3] = unx; normals[f * 3 + 1] = uny; normals[f * 3 + 2] = unz;
    areas[f] = nl * 0.5;
    const mx = (ax + bx + cx) / 3, my = (ay + by + cy) / 3, mz = (az + bz + cz) / 3;
    centroids[f * 3] = mx; centroids[f * 3 + 1] = my; centroids[f * 3 + 2] = mz;

    // Sample 4 interior points for stable representative facet colour
    const samples: [number, number, number][] = [
      colourAt(mx, my, mz, unx, uny, unz),
      colourAt((mx + ax) * 0.5, (my + ay) * 0.5, (mz + az) * 0.5, unx, uny, unz),
      colourAt((mx + bx) * 0.5, (my + by) * 0.5, (mz + bz) * 0.5, unx, uny, unz),
      colourAt((mx + cx) * 0.5, (my + cy) * 0.5, (mz + cz) * 0.5, unx, uny, unz),
    ];
    colours[f * 3] = Math.round((samples[0][0] + samples[1][0] + samples[2][0] + samples[3][0]) / 4);
    colours[f * 3 + 1] = Math.round((samples[0][1] + samples[1][1] + samples[2][1] + samples[3][1]) / 4);
    colours[f * 3 + 2] = Math.round((samples[0][2] + samples[1][2] + samples[2][2] + samples[3][2]) / 4);
  }

  // 2. Manifold half-edge adjacency & signed dihedral angles
  const edgeMap = new Map<string, { face: number; edge: number }[]>();
  const edgeKey = (u: number, v: number) => (u < v ? `${u}_${v}` : `${v}_${u}`);
  for (let f = 0; f < faces; f++) {
    for (let e = 0; e < 3; e++) {
      const u = triangles[f * 3 + e], v = triangles[f * 3 + ((e + 1) % 3)];
      const key = edgeKey(u, v);
      let list = edgeMap.get(key);
      if (!list) { list = []; edgeMap.set(key, list); }
      list.push({ face: f, edge: e });
    }
  }

  const twins: (Twin | null)[] = new Array(faces * 3).fill(null);
  for (const list of edgeMap.values()) {
    if (list.length !== 2) continue;
    const [h1, h2] = list;
    const u1 = triangles[h1.face * 3 + h1.edge], v1 = triangles[h1.face * 3 + ((h1.edge + 1) % 3)];
    const u2 = triangles[h2.face * 3 + h2.edge], v2 = triangles[h2.face * 3 + ((h2.edge + 1) % 3)];
    // Only join opposite-oriented half-edges (consistent manifold orientation)
    if (u1 !== v2 || v1 !== u2) continue;
    const ax = points[u1 * 3], ay = points[u1 * 3 + 1], az = points[u1 * 3 + 2];
    const bx = points[v1 * 3], by = points[v1 * 3 + 1], bz = points[v1 * 3 + 2];
    const ex = bx - ax, ey = by - ay, ez = bz - az;
    const len = Math.hypot(ex, ey, ez);
    if (len < 1e-7) continue;
    const ux = ex / len, uy = ey / len, uz = ez / len;
    const n1x = normals[h1.face * 3], n1y = normals[h1.face * 3 + 1], n1z = normals[h1.face * 3 + 2];
    const n2x = normals[h2.face * 3], n2y = normals[h2.face * 3 + 1], n2z = normals[h2.face * 3 + 2];
    const cos = Math.max(-1, Math.min(1, n1x * n2x + n1y * n2y + n1z * n2z));
    const cx = n1y * n2z - n1z * n2y, cy = n1z * n2x - n1x * n2z, cz = n1x * n2y - n1y * n2x;
    const sin = cx * ux + cy * uy + cz * uz;
    const angle = Math.atan2(sin, cos);
    const kind: FoldKind = angle > FLAT_ANGLE ? "mountain" : angle < -FLAT_ANGLE ? "valley" : "flat";
    twins[h1.face * 3 + h1.edge] = { face: h2.face, edge: h2.edge, angle, kind, length: len };
    twins[h2.face * 3 + h2.edge] = { face: h1.face, edge: h1.edge, angle, kind, length: len };
  }

  /** Place triangle `f` rigidly in 2D across `parent`'s edge `e` (pA -> pB). */
  const unfoldAcross = (pA: Point2, pB: Point2, vA: number, vB: number, vD: number): Point2 => {
    const ax = points[vA * 3], ay = points[vA * 3 + 1], az = points[vA * 3 + 2];
    const bx = points[vB * 3], by = points[vB * 3 + 1], bz = points[vB * 3 + 2];
    const dx = points[vD * 3], dy = points[vD * 3 + 1], dz = points[vD * 3 + 2];
    const e3x = bx - ax, e3y = by - ay, e3z = bz - az;
    const L = Math.hypot(e3x, e3y, e3z) || 1;
    const u3x = e3x / L, u3y = e3y / L, u3z = e3z / L;
    const wx = dx - ax, wy = dy - ay, wz = dz - az;
    const along = wx * u3x + wy * u3y + wz * u3z;
    const px = wx - along * u3x, py = wy - along * u3y, pz = wz - along * u3z;
    const perp = Math.hypot(px, py, pz);

    const e2x = pB[0] - pA[0], e2y = pB[1] - pA[1];
    const L2 = Math.hypot(e2x, e2y) || 1;
    const u2x = e2x / L2, u2y = e2y / L2;
    // Right normal of CCW edge pA -> pB puts the twin triangle cleanly outside `parent`
    const r2x = u2y, r2y = -u2x;
    return [pA[0] + along * u2x + perp * r2x, pA[1] + along * u2y + perp * r2y];
  };

  /** Place the seed triangle of a new island with edge 0 -> 1 along +X. */
  const placeSeed = (f: number): [Point2, Point2, Point2] => {
    const v0 = triangles[f * 3], v1 = triangles[f * 3 + 1], v2 = triangles[f * 3 + 2];
    const ax = points[v0 * 3], ay = points[v0 * 3 + 1], az = points[v0 * 3 + 2];
    const bx = points[v1 * 3], by = points[v1 * 3 + 1], bz = points[v1 * 3 + 2];
    const cx = points[v2 * 3], cy = points[v2 * 3 + 1], cz = points[v2 * 3 + 2];
    const ex = bx - ax, ey = by - ay, ez = bz - az;
    const L = Math.hypot(ex, ey, ez) || 1;
    const ux = ex / L, uy = ey / L, uz = ez / L;
    const wx = cx - ax, wy = cy - ay, wz = cz - az;
    const along = wx * ux + wy * uy + wz * uz;
    const px = wx - along * ux, py = wy - along * uy, pz = wz - along * uz;
    const perp = Math.hypot(px, py, pz);
    return [[0, 0], [L, 0], [along, perp]];
  };

  // 3. Greedy collision-free island growth (largest faces seeded first)
  const { maxPerIsland } = PAPERCRAFT_LEVELS[level];
  const order = Array.from({ length: faces }, (_, i) => i).sort((a, b) => areas[b] - areas[a]);
  const visited = new Uint8Array(faces);
  const owner = new Int16Array(faces).fill(-1);
  const foldedEdges = new Set<string>();

  interface RawIsland {
    tris: PlacedTri[];
    folds: { a: Point2; b: Point2; kind: FoldKind; angle: number }[];
    faceToLocal: Map<number, [Point2, Point2, Point2]>;
  }
  const rawIslands: RawIsland[] = [];

  for (const seed of order) {
    if (visited[seed]) continue;
    const seedP = placeSeed(seed);
    const tris: PlacedTri[] = [{ face: seed, p: seedP }];
    const folds: RawIsland["folds"] = [];
    const faceToLocal = new Map<number, [Point2, Point2, Point2]>([[seed, seedP]]);
    visited[seed] = 1;

    let minX = Math.min(seedP[0][0], seedP[1][0], seedP[2][0]);
    let maxX = Math.max(seedP[0][0], seedP[1][0], seedP[2][0]);
    let minY = Math.min(seedP[0][1], seedP[1][1], seedP[2][1]);
    let maxY = Math.max(seedP[0][1], seedP[1][1], seedP[2][1]);

    interface Frontier {
      parentFace: number;
      parentEdge: number;
      childFace: number;
      childEdge: number;
      twin: Twin;
    }
    const frontier: Frontier[] = [];
    const pushNeighbors = (f: number) => {
      for (let e = 0; e < 3; e++) {
        const tw = twins[f * 3 + e];
        if (tw && !visited[tw.face]) {
          frontier.push({ parentFace: f, parentEdge: e, childFace: tw.face, childEdge: tw.edge, twin: tw });
        }
      }
    };
    pushNeighbors(seed);

    while (frontier.length > 0 && tris.length < maxPerIsland) {
      // Remove any candidates whose target face was already absorbed
      for (let i = frontier.length - 1; i >= 0; i--) {
        if (visited[frontier[i].childFace]) frontier.splice(i, 1);
      }
      if (frontier.length === 0) break;

      let bestIdx = -1;
      let bestScore = -Infinity;
      let bestPts: [Point2, Point2, Point2] | null = null;
      let bestBounds: [number, number, number, number] | null = null;

      for (let i = 0; i < frontier.length; i++) {
        const cand = frontier[i];
        const parentP = faceToLocal.get(cand.parentFace)!;
        const pA = parentP[cand.parentEdge], pB = parentP[(cand.parentEdge + 1) % 3];
        const vA = triangles[cand.parentFace * 3 + cand.parentEdge];
        const vB = triangles[cand.parentFace * 3 + ((cand.parentEdge + 1) % 3)];
        // In child, edge childEdge runs vB -> vA, so third vertex is (childEdge + 2) % 3
        const vD = triangles[cand.childFace * 3 + ((cand.childEdge + 2) % 3)];
        const qD = unfoldAcross(pA, pB, vA, vB, vD);

        const childP: [Point2, Point2, Point2] = [[0, 0], [0, 0], [0, 0]];
        childP[cand.childEdge] = pB;
        childP[(cand.childEdge + 1) % 3] = pA;
        childP[(cand.childEdge + 2) % 3] = qD;

        const nMinX = Math.min(minX, qD[0]), nMaxX = Math.max(maxX, qD[0]);
        const nMinY = Math.min(minY, qD[1]), nMaxY = Math.max(maxY, qD[1]);
        const w = nMaxX - nMinX, h = nMaxY - nMinY;
        const shortSide = Math.min(w, h), longSide = Math.max(w, h);
        if (shortSide > fit.short || longSide > fit.long) continue;

        const prevArea = (maxX - minX) * (maxY - minY);
        const nextArea = w * h;
        const score = cand.twin.length * 2.4 - Math.abs(cand.twin.angle) * 0.14 - (nextArea - prevArea) * 1.4;
        if (score <= bestScore) continue;

        let hits = false;
        for (const existing of tris) {
          if (triOverlap(childP, existing.p)) { hits = true; break; }
        }
        if (hits) continue;

        bestScore = score;
        bestIdx = i;
        bestPts = childP;
        bestBounds = [nMinX, nMaxX, nMinY, nMaxY];
      }

      if (bestIdx < 0 || !bestPts || !bestBounds) break;
      const chosen = frontier.splice(bestIdx, 1)[0];
      visited[chosen.childFace] = 1;
      tris.push({ face: chosen.childFace, p: bestPts });
      faceToLocal.set(chosen.childFace, bestPts);
      const parentP = faceToLocal.get(chosen.parentFace)!;
      folds.push({
        a: parentP[chosen.parentEdge],
        b: parentP[(chosen.parentEdge + 1) % 3],
        kind: chosen.twin.kind,
        angle: chosen.twin.angle,
      });
      const u = triangles[chosen.parentFace * 3 + chosen.parentEdge];
      const v = triangles[chosen.parentFace * 3 + ((chosen.parentEdge + 1) % 3)];
      foldedEdges.add(edgeKey(u, v));
      [minX, maxX, minY, maxY] = bestBounds;
      pushNeighbors(chosen.childFace);
    }

    rawIslands.push({ tris, folds, faceToLocal });
  }

  // 4. Sort islands largest area first, rotate each to minimum bounding box, and build pieces
  const islandArea = (isl: RawIsland) => isl.tris.reduce((sum, t) => sum + areas[t.face], 0);
  rawIslands.sort((a, b) => islandArea(b) - islandArea(a));

  const pieces: PaperPiece[] = rawIslands.map((isl, idx) => {
    for (const t of isl.tris) owner[t.face] = idx;

    // Pick rotation angle (36 steps) that minimizes bounding box area
    const allPts: Point2[] = [];
    for (const t of isl.tris) allPts.push(t.p[0], t.p[1], t.p[2]);
    let bestAngle = 0, bestArea = Infinity;
    for (let k = 0; k < 36; k++) {
      const a = (k * Math.PI) / 36, c = Math.cos(a), s = Math.sin(a);
      let xMin = Infinity, xMax = -Infinity, yMin = Infinity, yMax = -Infinity;
      for (const [px, py] of allPts) {
        const rx = px * c - py * s, ry = px * s + py * c;
        if (rx < xMin) xMin = rx; if (rx > xMax) xMax = rx;
        if (ry < yMin) yMin = ry; if (ry > yMax) yMax = ry;
      }
      const boxA = (xMax - xMin) * (yMax - yMin);
      // A sheet is taller than it is wide, so the long side of a piece stands upright: lying across, a piece that fits would
      // spill onto a second sheet.
      // Among the angles, one at which the piece fits the sheet comes before a smaller box that does not.
      const long = Math.max(xMax - xMin, yMax - yMin), short = Math.min(xMax - xMin, yMax - yMin);
      const score = boxA + (long > fit.long + 1e-9 || short > fit.short + 1e-9 ? 1e6 : 0);
      if (score < bestArea) { bestArea = score; bestAngle = xMax - xMin > yMax - yMin ? a + Math.PI / 2 : a; }
    }

    const c = Math.cos(bestAngle), s = Math.sin(bestAngle);
    let xMin = Infinity, xMax = -Infinity, yMin = Infinity, yMax = -Infinity;
    for (const [px, py] of allPts) {
      const rx = px * c - py * s, ry = px * s + py * c;
      if (rx < xMin) xMin = rx; if (rx > xMax) xMax = rx;
      if (ry < yMin) yMin = ry; if (ry > yMax) yMax = ry;
    }
    const tx = (p: Point2): Point2 => [p[0] * c - p[1] * s - xMin, p[0] * s + p[1] * c - yMin];

    const transformedTris: PaperTri[] = isl.tris.map((t) => {
      const tp: [Point2, Point2, Point2] = [tx(t.p[0]), tx(t.p[1]), tx(t.p[2])];
      isl.faceToLocal.set(t.face, tp);
      return {
        face: t.face,
        p: tp,
        colour: [colours[t.face * 3], colours[t.face * 3 + 1], colours[t.face * 3 + 2]],
      };
    });
    const transformedFolds: PaperFold[] = isl.folds.map((fl) => ({
      a: tx(fl.a),
      b: tx(fl.b),
      kind: fl.kind,
      angle: fl.angle,
    }));

    let mx = 0, my = 0, mz = 0, totalA = 0;
    for (const t of isl.tris) {
      const a = areas[t.face];
      mx += centroids[t.face * 3] * a;
      my += centroids[t.face * 3 + 1] * a;
      mz += centroids[t.face * 3 + 2] * a;
      totalA += a;
    }
    return {
      letter: letterOf(idx),
      triangles: transformedTris,
      folds: transformedFolds,
      cuts: [],
      width: xMax - xMin,
      height: yMax - yMin,
      area: totalA,
      middle: totalA > 0 ? [mx / totalA, my / totalA, mz / totalA] : [0, 0.5, 0],
    };
  });

  // 5. Assign sequential pair numbers & non-overlapping glue tabs across cut edges
  let nextPair = 0;
  const pairIds = new Map<string, number>();
  const cutPairs: {
    id: number;
    sideA: { piece: number; cut: PaperCut };
    sideB?: { piece: number; cut: PaperCut };
  }[] = [];

  for (let pIdx = 0; pIdx < pieces.length; pIdx++) {
    const piece = pieces[pIdx];
    for (const tri of piece.triangles) {
      for (let e = 0; e < 3; e++) {
        const u = triangles[tri.face * 3 + e], v = triangles[tri.face * 3 + ((e + 1) % 3)];
        const key = edgeKey(u, v);
        if (foldedEdges.has(key)) continue;

        const a = tri.p[e], b = tri.p[(e + 1) % 3];
        const dx = b[0] - a[0], dy = b[1] - a[1], len = Math.hypot(dx, dy) || 1;
        // Outward normal of CCW edge a -> b is right normal (dy/len, -dx/len)
        const out: Point2 = [dy / len, -dx / len];
        const tw = twins[tri.face * 3 + e];
        const to = tw ? owner[tw.face] : -1;

        let pairId = 0;
        if (tw) {
          const existing = pairIds.get(key);
          if (existing !== undefined) {
            pairId = existing;
          } else {
            pairId = ++nextPair;
            pairIds.set(key, pairId);
          }
        }

        const cut: PaperCut = { id: pairId, to, a, b, out, hasTab: false, tabScale: 1, colour: tri.colour };
        piece.cuts.push(cut);

        if (pairId > 0) {
          let rec = cutPairs[pairId - 1];
          if (!rec) {
            rec = { id: pairId, sideA: { piece: pIdx, cut } };
            cutPairs[pairId - 1] = rec;
          } else {
            rec.sideB = { piece: pIdx, cut };
          }
        }
      }
    }
  }

  // Choose which side of each cut pair gets the glue tab so it avoids overlapping its island's faces
  const islandTris2d = pieces.map((p) => p.triangles.map((t) => t.p));
  const TEST_DEPTH = 0.026; // ~6.5 mm at 25 cm tall
  for (const pair of cutPairs) {
    if (!pair) continue;
    const { sideA, sideB } = pair;
    const testSide = (side: { piece: number; cut: PaperCut }) => {
      for (const scale of [1, 0.72, 0.48]) {
        const q = tabQuad(side.cut.a, side.cut.b, side.cut.out, TEST_DEPTH * scale);
        if (!tabHitsIsland(q, islandTris2d[side.piece])) return scale;
      }
      return 0;
    };
    const sA = testSide(sideA);
    const sB = sideB ? testSide(sideB) : 0;
    if (sA >= sB && sA > 0) {
      sideA.cut.hasTab = true;
      sideA.cut.tabScale = sA;
    } else if (sideB && sB > 0) {
      sideB.cut.hasTab = true;
      sideB.cut.tabScale = sB;
    } else {
      sideA.cut.hasTab = true;
      sideA.cut.tabScale = 0.45;
    }
  }

  // 6. Build 3D crease & seam lines for the interactive 3D viewer
  const foldLineArr: number[] = [];
  const cutLineArr: number[] = [];
  const seen3d = new Set<string>();
  for (let f = 0; f < faces; f++) {
    for (let e = 0; e < 3; e++) {
      const u = triangles[f * 3 + e], v = triangles[f * 3 + ((e + 1) % 3)];
      const key = edgeKey(u, v);
      if (seen3d.has(key)) continue;
      seen3d.add(key);
      const ax = points[u * 3], ay = points[u * 3 + 1], az = points[u * 3 + 2];
      const bx = points[v * 3], by = points[v * 3 + 1], bz = points[v * 3 + 2];
      if (foldedEdges.has(key)) {
        const tw = twins[f * 3 + e];
        if (!tw || tw.kind !== "flat") foldLineArr.push(ax, ay, az, bx, by, bz);
      } else {
        cutLineArr.push(ax, ay, az, bx, by, bz);
      }
    }
  }

  return {
    pieces,
    points,
    triangles,
    owner,
    colours,
    foldLines: new Float32Array(foldLineArr),
    cutLines: new Float32Array(cutLineArr),
    size: [x1 - x0, 1, z1 - z0],
    faces,
    pairs: nextPair,
  };
}
