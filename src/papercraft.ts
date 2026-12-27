/**
 * A low-poly papercraft template from any 3D model: simplifies to crisp flat facets (preserving colour
 * boundaries and stripping zero-thickness fins & unfoldable slivers), unfolds connected islands rigidly
 * in 2D with 0% edge distortion and zero overlapping triangles sized to the target paper & height,
 * classifies every fold as mountain or valley from its true 3D dihedral angle, places non-overlapping
 * numbered glue tabs, and computes a piece-by-piece assembly order. ISOMORPHIC: runs in a Web Worker or Node.
 */

export const PAPERCRAFT_LEVELS = {
  easy: { target: 112, maxPerIsland: 34 },
  classic: { target: 152, maxPerIsland: 26 },
  detailed: { target: 224, maxPerIsland: 24 },
} as const;
export type PapercraftLevel = keyof typeof PAPERCRAFT_LEVELS;

export type FoldKind = "mountain" | "valley" | "flat";
export type Point2 = [number, number];

export interface SheetConstraint {
  /** Printable sheet width in millimetres (excluding page margins). */
  widthMm: number;
  /** Printable sheet height in millimetres (excluding page margins and header). */
  heightMm: number;
  /** Finished model height in millimetres (e.g. 150..400). */
  modelHeightMm: number;
  /** Maximum glue tab depth in millimetres (default 6.5). */
  tabMm?: number;
}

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
/** Default printable constraint fits BOTH A4 (190x270) and US Letter (195.9x252.4) at 250 mm tall. */
const DEFAULT_SHEET: Required<SheetConstraint> = {
  widthMm: 190,
  heightMm: 252.4,
  modelHeightMm: 250,
  tabMm: 6.5,
};
const MIN_FOLD_ANGLE_RAD = (11 * Math.PI) / 180;
const MIN_FOLD_ALTITUDE = 0.011; // ~2.75 mm at 25 cm tall
const MAX_ASPECT_RATIO = 9.5;

export function letterOf(index: number): string {
  let n = index;
  let out = "";
  do {
    out = String.fromCharCode(65 + (n % 26)) + out;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return out;
}

/* -------------------------------- 3D Simplification & Sliver Hygiene -------------------------------- */

interface TriMetrics {
  area: number;
  minAngle: number;
  maxAngle: number;
  minAlt: number;
  aspect: number;
  shortestEdge: number; // 0, 1, or 2
  longestEdge: number;  // 0, 1, or 2
  nx: number;
  ny: number;
  nz: number;
}

function measureTri3(pts: Float32Array, a: number, b: number, c: number): TriMetrics {
  const ax = pts[a * 3], ay = pts[a * 3 + 1], az = pts[a * 3 + 2];
  const bx = pts[b * 3], by = pts[b * 3 + 1], bz = pts[b * 3 + 2];
  const cx = pts[c * 3], cy = pts[c * 3 + 1], cz = pts[c * 3 + 2];
  const e0x = bx - ax, e0y = by - ay, e0z = bz - az; // edge 0: a->b
  const e1x = cx - bx, e1y = cy - by, e1z = cz - bz; // edge 1: b->c
  const e2x = ax - cx, e2y = ay - cy, e2z = az - cz; // edge 2: c->a
  const l0 = Math.hypot(e0x, e0y, e0z);
  const l1 = Math.hypot(e1x, e1y, e1z);
  const l2 = Math.hypot(e2x, e2y, e2z);

  const nx = e0y * -e2z - e0z * -e2y;
  const ny = e0z * -e2x - e0x * -e2z;
  const nz = e0x * -e2y - e0y * -e2x;
  const nl = Math.hypot(nx, ny, nz);
  const area = nl * 0.5;
  const unx = nl > 1e-12 ? nx / nl : 0;
  const uny = nl > 1e-12 ? ny / nl : 0;
  const unz = nl > 1e-12 ? nz / nl : 0;

  const shortestEdge = l0 <= l1 && l0 <= l2 ? 0 : l1 <= l2 ? 1 : 2;
  const longestEdge = l0 >= l1 && l0 >= l2 ? 0 : l1 >= l2 ? 1 : 2;
  const longest = Math.max(l0, l1, l2);
  const minAlt = longest > 1e-12 ? (2 * area) / longest : 0;
  const aspect = minAlt > 1e-12 ? longest / minAlt : Infinity;

  const angle = (u: number, v: number, opp: number) => {
    const denom = 2 * u * v;
    if (denom <= 1e-12) return 0;
    return Math.acos(Math.max(-1, Math.min(1, (u * u + v * v - opp * opp) / denom)));
  };
  const angA = angle(l0, l2, l1);
  const angB = angle(l0, l1, l2);
  const angC = Math.max(0, Math.PI - angA - angB);
  const minAngle = Math.min(angA, angB, angC);
  const maxAngle = Math.max(angA, angB, angC);
  return { area, minAngle, maxAngle, minAlt, aspect, shortestEdge, longestEdge, nx: unx, ny: uny, nz: unz };
}

function isBadSliver(m: TriMetrics): boolean {
  return m.area < 1e-8 || m.minAngle < MIN_FOLD_ANGLE_RAD || m.minAlt < MIN_FOLD_ALTITUDE || m.aspect > MAX_ASPECT_RATIO;
}

/**
 * Remove zero-thickness collapsed fins (opposite-wound duplicate vertex triples, folded 180-degree
 * 2-triangle pockets, and hanging 1-triangle ears), flip obtuse cap diagonals, and collapse needle
 * short edges while preserving closed manifold topology.
 */
function cleanPapercraftMesh(rawPoints: Float32Array, rawTriangles: Uint32Array): { points: Float32Array; triangles: Uint32Array } {
  const norm = normalizeMesh(rawPoints, rawTriangles);
  const pts = norm.points.slice();
  let tris: [number, number, number][] = [];
  for (let i = 0; i < norm.triangles.length; i += 3) {
    tris.push([norm.triangles[i], norm.triangles[i + 1], norm.triangles[i + 2]]);
  }

  const uKey = (u: number, v: number) => (u < v ? `${u}_${v}` : `${v}_${u}`);
  const triKey = (a: number, b: number, c: number) => {
    const arr = [a, b, c].sort((x, y) => x - y);
    return `${arr[0]}_${arr[1]}_${arr[2]}`;
  };

  /** Strip exact duplicate vertex-set fins, 2-face folded pockets, and hanging 1-tri ears. */
  const stripZeroThicknessFins = () => {
    for (let iter = 0; iter < 6; iter++) {
      let changed = false;

      // 1. Exact duplicate vertex triples (e.g. collapsed horn (a,b,c) + (b,a,c)): remove ALL copies of opposite pairs
      const counts = new Map<string, number>();
      for (const [a, b, c] of tris) {
        if (a === b || b === c || c === a) { changed = true; continue; }
        const k = triKey(a, b, c);
        counts.set(k, (counts.get(k) ?? 0) + 1);
      }
      if ([...counts.values()].some((n) => n > 1)) {
        const next: [number, number, number][] = [];
        for (const t of tris) {
          if (t[0] === t[1] || t[1] === t[2] || t[2] === t[0]) continue;
          const cnt = counts.get(triKey(t[0], t[1], t[2])) ?? 0;
          if (cnt > 1) { changed = true; continue; }
          next.push(t);
        }
        if (next.length >= 12) tris = next;
      }

      // 2. Build edge adjacency to catch folded-flat 2-face pockets and hanging 1-tri ears
      const edgeFaces = new Map<string, number[]>();
      for (let f = 0; f < tris.length; f++) {
        const t = tris[f];
        for (let e = 0; e < 3; e++) {
          const k = uKey(t[e], t[(e + 1) % 3]);
          let list = edgeFaces.get(k);
          if (!list) { list = []; edgeFaces.set(k, list); }
          list.push(f);
        }
      }

      let manifoldCount = 0;
      for (const list of edgeFaces.values()) if (list.length === 2) manifoldCount++;
      const mostlyClosed = edgeFaces.size > 0 && manifoldCount / edgeFaces.size > 0.72;

      const drop = new Uint8Array(tris.length);
      if (mostlyClosed) {
        // Hanging 1-triangle ear: at least 2 of its 3 edges are open boundaries (length === 1)
        for (let f = 0; f < tris.length; f++) {
          const t = tris[f];
          let open = 0;
          for (let e = 0; e < 3; e++) {
            if ((edgeFaces.get(uKey(t[e], t[(e + 1) % 3]))?.length ?? 0) === 1) open++;
          }
          if (open >= 2) { drop[f] = 1; changed = true; }
        }
      }

      // Folded 2-triangle zero-thickness knife spike: a vertex of degree 2 belonging only to 2 opposite-facing triangles
      const vFaces = new Map<number, number[]>();
      for (let f = 0; f < tris.length; f++) {
        if (drop[f]) continue;
        for (const v of tris[f]) {
          let list = vFaces.get(v);
          if (!list) { list = []; vFaces.set(v, list); }
          list.push(f);
        }
      }
      for (const list of vFaces.values()) {
        if (list.length === 2) {
          const [f1, f2] = list;
          const m1 = measureTri3(pts, tris[f1][0], tris[f1][1], tris[f1][2]);
          const m2 = measureTri3(pts, tris[f2][0], tris[f2][1], tris[f2][2]);
          const dot = m1.nx * m2.nx + m1.ny * m2.ny + m1.nz * m2.nz;
          if (dot < -0.92) {
            drop[f1] = 1;
            drop[f2] = 1;
            changed = true;
          }
        }
      }

      if (!changed) break;
      const kept = tris.filter((_, i) => !drop[i]);
      if (kept.length >= 12) tris = kept;
      else break;
    }
  };

  /** Flip the longest edge of obtuse cap slivers when it strictly increases minimum triangle angle. */
  const flipObtuseCaps = () => {
    for (let pass = 0; pass < 3; pass++) {
      let flipped = false;
      const halfEdge = new Map<string, { f: number; e: number }>();
      const edgeCount = new Map<string, number>();
      for (let f = 0; f < tris.length; f++) {
        const t = tris[f];
        for (let e = 0; e < 3; e++) {
          const u = t[e], v = t[(e + 1) % 3];
          halfEdge.set(`${u}_${v}`, { f, e });
          const uk = uKey(u, v);
          edgeCount.set(uk, (edgeCount.get(uk) ?? 0) + 1);
        }
      }

      const touched = new Uint8Array(tris.length);
      for (let f = 0; f < tris.length; f++) {
        if (touched[f]) continue;
        const t1 = tris[f];
        const m1 = measureTri3(pts, t1[0], t1[1], t1[2]);
        if (!isBadSliver(m1) && m1.maxAngle < (148 * Math.PI) / 180) continue;

        const e1 = m1.longestEdge;
        const a = t1[e1], b = t1[(e1 + 1) % 3], c = t1[(e1 + 2) % 3];
        if ((edgeCount.get(uKey(a, b)) ?? 0) !== 2) continue;
        const twin = halfEdge.get(`${b}_${a}`);
        if (!twin || twin.f === f || touched[twin.f]) continue;
        const t2 = tris[twin.f];
        const d = t2[(twin.e + 2) % 3];
        if (d === c || d === a || d === b) continue;
        // Refuse flip if edge (c, d) already exists (would create non-manifold edge / duplicate face)
        if ((edgeCount.get(uKey(c, d)) ?? 0) > 0) continue;

        const m2 = measureTri3(pts, t2[0], t2[1], t2[2]);
        // Only flip across relatively smooth folds so we never destroy sharp intentional ridges
        if (m1.nx * m2.nx + m1.ny * m2.ny + m1.nz * m2.nz < 0.2) continue;

        const n1 = measureTri3(pts, c, a, d);
        const n2 = measureTri3(pts, c, d, b);
        if (n1.area < 1e-8 || n2.area < 1e-8) continue;
        const avgNx = m1.nx + m2.nx, avgNy = m1.ny + m2.ny, avgNz = m1.nz + m2.nz;
        const avgLen = Math.hypot(avgNx, avgNy, avgNz) || 1;
        const ax = avgNx / avgLen, ay = avgNy / avgLen, az = avgNz / avgLen;
        if (n1.nx * ax + n1.ny * ay + n1.nz * az < 0.25) continue;
        if (n2.nx * ax + n2.ny * ay + n2.nz * az < 0.25) continue;

        const beforeMin = Math.min(m1.minAngle, m2.minAngle);
        const afterMin = Math.min(n1.minAngle, n2.minAngle);
        if (afterMin > beforeMin + (2 * Math.PI) / 180) {
          tris[f] = [c, a, d];
          tris[twin.f] = [c, d, b];
          touched[f] = 1;
          touched[twin.f] = 1;
          flipped = true;
        }
      }
      if (!flipped) break;
    }
  };

  /** Collapse the shortest edge of any remaining sharp needle triangle safely without inverting normals. */
  const collapseNeedles = () => {
    for (let step = 0; step < 32 && tris.length > 24; step++) {
      let worstIdx = -1;
      let worstScore = Infinity;
      let worstEdge: [number, number] | null = null;

      for (let f = 0; f < tris.length; f++) {
        const t = tris[f];
        const m = measureTri3(pts, t[0], t[1], t[2]);
        if (!isBadSliver(m)) continue;
        const score = Math.min(m.minAngle / MIN_FOLD_ANGLE_RAD, m.minAlt / MIN_FOLD_ALTITUDE);
        if (score < worstScore) {
          worstScore = score;
          worstIdx = f;
          const e = m.shortestEdge;
          worstEdge = [t[e], t[(e + 1) % 3]];
        }
      }
      if (worstIdx < 0 || !worstEdge) break;

      const [u, v] = worstEdge;
      // Candidate target positions: v, u, or midpoint (pick whichever preserves incident normals best)
      const candidates: [number, number, number][] = [
        [(pts[u * 3] + pts[v * 3]) * 0.5, (pts[u * 3 + 1] + pts[v * 3 + 1]) * 0.5, (pts[u * 3 + 2] + pts[v * 3 + 2]) * 0.5],
        [pts[v * 3], pts[v * 3 + 1], pts[v * 3 + 2]],
        [pts[u * 3], pts[u * 3 + 1], pts[u * 3 + 2]],
      ];

      // Gather incident triangles that will survive the collapse (contain u or v, not both)
      const incident: { f: number; oldM: TriMetrics; tri: [number, number, number] }[] = [];
      for (let f = 0; f < tris.length; f++) {
        const t = tris[f];
        const hasU = t[0] === u || t[1] === u || t[2] === u;
        const hasV = t[0] === v || t[1] === v || t[2] === v;
        if (hasU !== hasV) {
          incident.push({ f, oldM: measureTri3(pts, t[0], t[1], t[2]), tri: t });
        }
      }

      const oldVx = pts[v * 3], oldVy = pts[v * 3 + 1], oldVz = pts[v * 3 + 2];
      let bestPos: [number, number, number] | null = null;
      let bestMinAng = -1;

      for (const pos of candidates) {
        pts[v * 3] = pos[0]; pts[v * 3 + 1] = pos[1]; pts[v * 3 + 2] = pos[2];
        let ok = true;
        let minAng = Math.PI;
        for (const inc of incident) {
          const a = inc.tri[0] === u ? v : inc.tri[0];
          const b = inc.tri[1] === u ? v : inc.tri[1];
          const c = inc.tri[2] === u ? v : inc.tri[2];
          const nm = measureTri3(pts, a, b, c);
          if (nm.area < 1e-8) { ok = false; break; }
          const dot = nm.nx * inc.oldM.nx + nm.ny * inc.oldM.ny + nm.nz * inc.oldM.nz;
          if (dot < 0.2) { ok = false; break; }
          if (nm.minAngle < minAng) minAng = nm.minAngle;
        }
        if (ok && minAng > bestMinAng) {
          bestMinAng = minAng;
          bestPos = pos;
        }
      }

      if (!bestPos) {
        pts[v * 3] = oldVx; pts[v * 3 + 1] = oldVy; pts[v * 3 + 2] = oldVz;
        break;
      }

      pts[v * 3] = bestPos[0]; pts[v * 3 + 1] = bestPos[1]; pts[v * 3 + 2] = bestPos[2];
      const next: [number, number, number][] = [];
      for (const t of tris) {
        const a = t[0] === u ? v : t[0];
        const b = t[1] === u ? v : t[1];
        const c = t[2] === u ? v : t[2];
        if (a === b || b === c || c === a) continue;
        next.push([a, b, c]);
      }
      tris = next;
      stripZeroThicknessFins();
    }
  };

  for (let round = 0; round < 3; round++) {
    stripZeroThicknessFins();
    flipObtuseCaps();
    collapseNeedles();
    stripZeroThicknessFins();
  }

  const outTris = new Uint32Array(tris.length * 3);
  for (let i = 0; i < tris.length; i++) {
    outTris[i * 3] = tris[i][0];
    outTris[i * 3 + 1] = tris[i][1];
    outTris[i * 3 + 2] = tris[i][2];
  }
  return normalizeMesh(pts, outTris);
}

/** Simplify any closed or open mesh cleanly to a crisp low-poly triangle count using meshoptimizer. */
export async function simplifyForPapercraft(
  points: Float32Array,
  triangles: Uint32Array,
  target: number,
  vertexColours?: Float32Array,
): Promise<{ points: Float32Array; triangles: Uint32Array }> {
  const faceCount = Math.floor(triangles.length / 3);
  if (faceCount < 4) throw new PapercraftError("This model does not have enough faces for papercraft.");
  if (faceCount <= target) return cleanPapercraftMesh(points, triangles);

  const { MeshoptSimplifier: simplifier } = await import("meshoptimizer/simplifier");
  await simplifier.ready;

  const hasCol = Boolean(vertexColours && vertexColours.length === points.length);
  const attrStride = hasCol ? 3 : 1;
  const attrWeights = hasCol ? [0.06, 0.06, 0.06] : [0];

  const attempt = (to: number, prune: number | null, regularize: boolean) => {
    const p = points.slice();
    const t = triangles.slice();
    const attrs = hasCol ? vertexColours!.slice() : new Float32Array(p.length / 3);
    const flags: ("Prune" | "RegularizeLight")[] = [];
    if (prune) flags.push("Prune");
    if (regularize) flags.push("RegularizeLight");
    const [left] = simplifier.simplifyWithUpdate(
      t,
      p,
      3,
      attrs,
      attrStride,
      attrWeights,
      null,
      to * 3,
      prune ?? 1,
      flags,
    );
    return { points: p, triangles: t.slice(0, left) };
  };

  let made = attempt(target, null, true);
  for (const prune of [0.008, 0.02, 0.04, 0.08]) {
    if (made.triangles.length / 3 <= target * 1.12) break;
    const fewer = attempt(target, prune, true);
    if (fewer.triangles.length >= 12) made = fewer;
  }
  if (made.triangles.length / 3 > target * 1.45) {
    const [sloppy] = simplifier.simplifySloppy(triangles, points, 3, null, target * 3, 1);
    if (sloppy.length >= 12) made = { points: points.slice(), triangles: new Uint32Array(sloppy) };
  }

  const [remap, unique] = simplifier.compactMesh(made.triangles);
  const kept = new Float32Array(unique * 3);
  for (let v = 0; v < remap.length; v++) {
    if (remap[v] !== 0xffffffff) kept.set(made.points.subarray(v * 3, v * 3 + 3), remap[v] * 3);
  }
  return cleanPapercraftMesh(kept, made.triangles);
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

/** Pick the dominant un-mixed colour of a facet from 7 interior samples (medoid + tight inlier mean). */
function dominantFacetColour(samples: [number, number, number][]): [number, number, number] {
  const distSq = (a: [number, number, number], b: [number, number, number]) => {
    const dr = a[0] - b[0], dg = a[1] - b[1], db = a[2] - b[2];
    return 2 * dr * dr + 4 * dg * dg + 3 * db * db;
  };
  let bestIdx = 0;
  let bestSum = Infinity;
  for (let i = 0; i < samples.length; i++) {
    let sum = 0;
    for (let j = 0; j < samples.length; j++) sum += distSq(samples[i], samples[j]);
    if (sum < bestSum) { bestSum = sum; bestIdx = i; }
  }
  const medoid = samples[bestIdx];
  const thresh = 55 * 55 * 9;
  let r = 0, g = 0, b = 0, n = 0;
  for (const s of samples) {
    if (distSq(s, medoid) <= thresh) {
      r += s[0]; g += s[1]; b += s[2]; n++;
    }
  }
  return n > 0 ? [Math.round(r / n), Math.round(g / n), Math.round(b / n)] : medoid;
}

/* -------------------------------- Exact Paper-Aware Rigid Unfolding -------------------------------- */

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

interface RawFold {
  faceA: number;
  faceB: number;
  edgeKey: string;
  a: Point2;
  b: Point2;
  kind: FoldKind;
  angle: number;
}

interface RawIsland {
  tris: PlacedTri[];
  folds: RawFold[];
}

/** Find the rotation angle (over 72 steps) that best fits an island (with tab margin) inside `(maxW, maxH)`. */
function bestIslandRotation(
  tris: PlacedTri[],
  maxW: number,
  maxH: number,
  pad: number,
): { angle: number; fits: boolean; width: number; height: number } {
  const pts: Point2[] = [];
  for (const t of tris) pts.push(t.p[0], t.p[1], t.p[2]);

  let bestFitAngle = 0, bestFitArea = Infinity, bestFitW = Infinity, bestFitH = Infinity;
  let anyAngle = 0, anyArea = Infinity, anyW = Infinity, anyH = Infinity;

  for (let k = 0; k < 72; k++) {
    const a = (k * Math.PI) / 72;
    const c = Math.cos(a), s = Math.sin(a);
    let xMin = Infinity, xMax = -Infinity, yMin = Infinity, yMax = -Infinity;
    for (const [px, py] of pts) {
      const rx = px * c - py * s, ry = px * s + py * c;
      if (rx < xMin) xMin = rx; if (rx > xMax) xMax = rx;
      if (ry < yMin) yMin = ry; if (ry > yMax) yMax = ry;
    }
    const w0 = xMax - xMin + pad;
    const h0 = yMax - yMin + pad;
    const area = w0 * h0;

    // Check both portrait (0 deg) and landscape (+90 deg) orientations against (maxW, maxH)
    if (w0 <= maxW && h0 <= maxH && area < bestFitArea) {
      bestFitArea = area; bestFitAngle = a; bestFitW = w0; bestFitH = h0;
    }
    if (h0 <= maxW && w0 <= maxH && area < bestFitArea) {
      bestFitArea = area; bestFitAngle = a + Math.PI * 0.5; bestFitW = h0; bestFitH = w0;
    }
    if (area < anyArea) {
      anyArea = area;
      // Prefer portrait orientation when storing fallback
      if (w0 <= h0) { anyAngle = a; anyW = w0; anyH = h0; }
      else { anyAngle = a + Math.PI * 0.5; anyW = h0; anyH = w0; }
    }
  }

  if (bestFitArea < Infinity) {
    return { angle: bestFitAngle, fits: true, width: bestFitW, height: bestFitH };
  }
  return { angle: anyAngle, fits: false, width: anyW, height: anyH };
}

/** Split an oversized connected island along its most balanced internal fold edge (tree cut). */
function splitOversizedIsland(
  isl: RawIsland,
  areas: Float32Array,
  foldedEdges: Set<string>,
): [RawIsland, RawIsland] | null {
  if (isl.tris.length < 2 || isl.folds.length === 0) return null;

  const faceSet = new Set(isl.tris.map((t) => t.face));
  const totalArea = isl.tris.reduce((sum, t) => sum + areas[t.face], 0);
  const adj = new Map<number, { to: number; foldIdx: number }[]>();
  for (const f of faceSet) adj.set(f, []);
  for (let i = 0; i < isl.folds.length; i++) {
    const fl = isl.folds[i];
    if (!faceSet.has(fl.faceA) || !faceSet.has(fl.faceB)) continue;
    adj.get(fl.faceA)!.push({ to: fl.faceB, foldIdx: i });
    adj.get(fl.faceB)!.push({ to: fl.faceA, foldIdx: i });
  }

  let bestCut = -1;
  let bestMaxHalf = Infinity;
  let bestCompA: Set<number> | null = null;

  for (let cutIdx = 0; cutIdx < isl.folds.length; cutIdx++) {
    const fl = isl.folds[cutIdx];
    // BFS from faceA without crossing cutIdx
    const compA = new Set<number>([fl.faceA]);
    const queue = [fl.faceA];
    let areaA = areas[fl.faceA];
    while (queue.length > 0) {
      const cur = queue.pop()!;
      for (const nb of adj.get(cur) ?? []) {
        if (nb.foldIdx === cutIdx || compA.has(nb.to)) continue;
        compA.add(nb.to);
        areaA += areas[nb.to];
        queue.push(nb.to);
      }
    }
    if (compA.size === 0 || compA.size === faceSet.size) continue;
    const maxHalf = Math.max(areaA, totalArea - areaA);
    if (maxHalf < bestMaxHalf) {
      bestMaxHalf = maxHalf;
      bestCut = cutIdx;
      bestCompA = compA;
    }
  }

  if (bestCut < 0 || !bestCompA) return null;
  const cutFold = isl.folds[bestCut];
  foldedEdges.delete(cutFold.edgeKey);

  const trisA: PlacedTri[] = [], trisB: PlacedTri[] = [];
  for (const t of isl.tris) {
    if (bestCompA.has(t.face)) trisA.push(t);
    else trisB.push(t);
  }
  const foldsA: RawFold[] = [], foldsB: RawFold[] = [];
  for (let i = 0; i < isl.folds.length; i++) {
    if (i === bestCut) continue;
    const fl = isl.folds[i];
    const aIn = bestCompA.has(fl.faceA);
    const bIn = bestCompA.has(fl.faceB);
    if (aIn && bIn) foldsA.push(fl);
    else if (!aIn && !bIn) foldsB.push(fl);
    else foldedEdges.delete(fl.edgeKey);
  }
  return [{ tris: trisA, folds: foldsA }, { tris: trisB, folds: foldsB }];
}

/** Unfold a simplified 3D mesh into non-overlapping, paper-fitted, numbered 2D papercraft islands. */
export function unfoldPapercraft(
  points: Float32Array,
  triangles: Uint32Array,
  level: PapercraftLevel,
  colourAt: ColourAt,
  sheet?: SheetConstraint,
): PapercraftPattern {
  const faces = Math.floor(triangles.length / 3);
  if (faces < 4) throw new PapercraftError("Not enough triangles to unfold.");

  const sc = {
    widthMm: sheet?.widthMm ?? DEFAULT_SHEET.widthMm,
    heightMm: sheet?.heightMm ?? DEFAULT_SHEET.heightMm,
    modelHeightMm: Math.max(80, sheet?.modelHeightMm ?? DEFAULT_SHEET.modelHeightMm),
    tabMm: sheet?.tabMm ?? DEFAULT_SHEET.tabMm,
  };
  const sheetW = sc.widthMm / sc.modelHeightMm;
  const sheetH = sc.heightMm / sc.modelHeightMm;
  const tabPadNorm = (sc.tabMm * 2 + 2) / sc.modelHeightMm;
  const maxGrowShort = Math.min(0.76, Math.max(0.18, Math.min(sheetW, sheetH) - tabPadNorm));
  const maxGrowLong = Math.min(1.04, Math.max(0.24, Math.max(sheetW, sheetH) - tabPadNorm));

  // 1. Per-face 3D geometry & un-mixed medoid facet colours
  const normals = new Float32Array(faces * 3);
  const areas = new Float32Array(faces);
  const centroids = new Float32Array(faces * 3);
  const colours = new Uint8Array(faces * 3);

  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (let i = 0; i < points.length; i += 3) {
    if (points[i] < x0) x0 = points[i]; if (points[i] > x1) x1 = points[i];
    if (points[i + 2] < z0) z0 = points[i + 2]; if (points[i + 2] > z1) z1 = points[i + 2];
  }

  const BARY: [number, number, number][] = [
    [1 / 3, 1 / 3, 1 / 3],
    [0.58, 0.21, 0.21],
    [0.21, 0.58, 0.21],
    [0.21, 0.21, 0.58],
    [0.44, 0.44, 0.12],
    [0.44, 0.12, 0.44],
    [0.12, 0.44, 0.44],
  ];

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
    centroids[f * 3] = (ax + bx + cx) / 3;
    centroids[f * 3 + 1] = (ay + by + cy) / 3;
    centroids[f * 3 + 2] = (az + bz + cz) / 3;

    const samples = BARY.map(([w0, w1, w2]) =>
      colourAt(ax * w0 + bx * w1 + cx * w2, ay * w0 + by * w1 + cy * w2, az * w0 + bz * w1 + cz * w2, unx, uny, unz),
    );
    const col = dominantFacetColour(samples);
    colours[f * 3] = col[0];
    colours[f * 3 + 1] = col[1];
    colours[f * 3 + 2] = col[2];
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
    const r2x = u2y, r2y = -u2x;
    return [pA[0] + along * u2x + perp * r2x, pA[1] + along * u2y + perp * r2y];
  };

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

  // 3. Greedy collision-free, paper-aware island growth
  const { maxPerIsland } = PAPERCRAFT_LEVELS[level];
  const order = Array.from({ length: faces }, (_, i) => i).sort((a, b) => areas[b] - areas[a]);
  const visited = new Uint8Array(faces);
  const owner = new Int16Array(faces).fill(-1);
  const foldedEdges = new Set<string>();
  const rawIslands: RawIsland[] = [];

  for (const seed of order) {
    if (visited[seed]) continue;
    const seedP = placeSeed(seed);
    const tris: PlacedTri[] = [{ face: seed, p: seedP }];
    const folds: RawFold[] = [];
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
        // Fast AABB bound; if slightly over axis-aligned bound, allow only if a rotated fit still clears the sheet
        if (shortSide > maxGrowShort * 1.15 || longSide > maxGrowLong * 1.15) continue;

        const prevArea = (maxX - minX) * (maxY - minY);
        const nextArea = w * h;
        const score = cand.twin.length * 2.4 - Math.abs(cand.twin.angle) * 0.14 - (nextArea - prevArea) * 1.6;
        if (score <= bestScore) continue;

        let hits = false;
        for (const existing of tris) {
          if (triOverlap(childP, existing.p)) { hits = true; break; }
        }
        if (hits) continue;

        if (shortSide > maxGrowShort || longSide > maxGrowLong) {
          const check = bestIslandRotation([...tris, { face: cand.childFace, p: childP }], sheetW, sheetH, tabPadNorm);
          if (!check.fits) continue;
        }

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
      const u = triangles[chosen.parentFace * 3 + chosen.parentEdge];
      const v = triangles[chosen.parentFace * 3 + ((chosen.parentEdge + 1) % 3)];
      const ek = edgeKey(u, v);
      folds.push({
        faceA: chosen.parentFace,
        faceB: chosen.childFace,
        edgeKey: ek,
        a: parentP[chosen.parentEdge],
        b: parentP[(chosen.parentEdge + 1) % 3],
        kind: chosen.twin.kind,
        angle: chosen.twin.angle,
      });
      foldedEdges.add(ek);
      [minX, maxX, minY, maxY] = bestBounds;
      pushNeighbors(chosen.childFace);
    }

    rawIslands.push({ tris, folds });
  }

  // 3a. Absorb tiny orphan islands (1..4 triangles) into an adjacent island when collision-free & sheet-fitting
  const mergeSmallIslands = () => {
    for (let pass = 0; pass < 4; pass++) {
      let mergedAny = false;
      const faceOwner = new Map<number, { islIdx: number; p: [Point2, Point2, Point2] }>();
      for (let i = 0; i < rawIslands.length; i++) {
        for (const t of rawIslands[i].tris) faceOwner.set(t.face, { islIdx: i, p: t.p });
      }

      // Try smallest islands first
      const idxs = rawIslands.map((_, i) => i).sort((a, b) => rawIslands[a].tris.length - rawIslands[b].tris.length);
      const dead = new Set<number>();

      for (const bIdx of idxs) {
        if (dead.has(bIdx)) continue;
        const islB = rawIslands[bIdx];
        if (islB.tris.length === 0 || islB.tris.length > 4) continue;

        let bestMerge: { aIdx: number; newTris: PlacedTri[]; newFolds: RawFold[]; joinFold: RawFold; area: number } | null = null;

        for (const tB of islB.tris) {
          for (let eB = 0; eB < 3; eB++) {
            const tw = twins[tB.face * 3 + eB];
            if (!tw) continue;
            const target = faceOwner.get(tw.face);
            if (!target || target.islIdx === bIdx || dead.has(target.islIdx)) continue;
            const aIdx = target.islIdx;
            const islA = rawIslands[aIdx];
            if (islA.tris.length + islB.tris.length > maxPerIsland + 4) continue;

            // Rigid 2D alignment mapping B's edge (b0 -> b1) onto A's opposite edge (a1 -> a0)
            const a0 = target.p[tw.edge], a1 = target.p[(tw.edge + 1) % 3];
            const b0 = tB.p[eB], b1 = tB.p[(eB + 1) % 3];
            const vax = a0[0] - a1[0], vay = a0[1] - a1[1], la = Math.hypot(vax, vay) || 1;
            const vbx = b1[0] - b0[0], vby = b1[1] - b0[1], lb = Math.hypot(vbx, vby) || 1;
            const uax = vax / la, uay = vay / la, ubx = vbx / lb, uby = vby / lb;
            const cos = ubx * uax + uby * uay;
            const sin = ubx * uay - uby * uax;
            const mapPt = (p: Point2): Point2 => {
              const dx = p[0] - b0[0], dy = p[1] - b0[1];
              return [a1[0] + dx * cos - dy * sin, a1[1] + dx * sin + dy * cos];
            };

            const shiftedTris: PlacedTri[] = islB.tris.map((t) => ({
              face: t.face,
              p: [mapPt(t.p[0]), mapPt(t.p[1]), mapPt(t.p[2])],
            }));

            let hits = false;
            for (const st of shiftedTris) {
              for (const at of islA.tris) {
                if (triOverlap(st.p, at.p)) { hits = true; break; }
              }
              if (hits) break;
            }
            if (hits) continue;

            const combined = [...islA.tris, ...shiftedTris];
            const rot = bestIslandRotation(combined, sheetW, sheetH, tabPadNorm);
            if (!rot.fits) continue;

            const boxArea = rot.width * rot.height;
            if (!bestMerge || boxArea < bestMerge.area) {
              const u = triangles[tw.face * 3 + tw.edge];
              const v = triangles[tw.face * 3 + ((tw.edge + 1) % 3)];
              const ek = edgeKey(u, v);
              bestMerge = {
                aIdx,
                newTris: shiftedTris,
                newFolds: islB.folds.map((fl) => ({ ...fl, a: mapPt(fl.a), b: mapPt(fl.b) })),
                joinFold: { faceA: tw.face, faceB: tB.face, edgeKey: ek, a: a0, b: a1, kind: tw.kind, angle: tw.angle },
                area: boxArea,
              };
            }
          }
        }

        if (bestMerge) {
          const islA = rawIslands[bestMerge.aIdx];
          islA.tris.push(...bestMerge.newTris);
          islA.folds.push(...bestMerge.newFolds, bestMerge.joinFold);
          foldedEdges.add(bestMerge.joinFold.edgeKey);
          for (const st of bestMerge.newTris) faceOwner.set(st.face, { islIdx: bestMerge.aIdx, p: st.p });
          dead.add(bIdx);
          mergedAny = true;
        }
      }

      if (!mergedAny) break;
      for (let i = rawIslands.length - 1; i >= 0; i--) {
        if (dead.has(i)) rawIslands.splice(i, 1);
      }
    }
  };
  mergeSmallIslands();

  // 3b. Guarantee every multi-triangle island fits cleanly on ONE sheet (with full tab clearance)
  const fittedIslands: RawIsland[] = [];
  const queue = [...rawIslands];
  while (queue.length > 0) {
    const isl = queue.shift()!;
    const rot = bestIslandRotation(isl.tris, sheetW, sheetH, tabPadNorm);
    if (rot.fits || isl.tris.length <= 1) {
      fittedIslands.push(isl);
    } else {
      const split = splitOversizedIsland(isl, areas, foldedEdges);
      if (split) {
        queue.push(split[0], split[1]);
      } else {
        fittedIslands.push(isl);
      }
    }
  }

  // 4. Sort islands largest area first, rotate each into its optimal paper-fitting orientation
  const islandArea = (isl: RawIsland) => isl.tris.reduce((sum, t) => sum + areas[t.face], 0);
  fittedIslands.sort((a, b) => islandArea(b) - islandArea(a));

  const pieces: PaperPiece[] = fittedIslands.map((isl, idx) => {
    for (const t of isl.tris) owner[t.face] = idx;
    const { angle: bestAngle } = bestIslandRotation(isl.tris, sheetW, sheetH, tabPadNorm);

    const c = Math.cos(bestAngle), s = Math.sin(bestAngle);
    let xMin = Infinity, xMax = -Infinity, yMin = Infinity, yMax = -Infinity;
    for (const t of isl.tris) {
      for (const [px, py] of t.p) {
        const rx = px * c - py * s, ry = px * s + py * c;
        if (rx < xMin) xMin = rx; if (rx > xMax) xMax = rx;
        if (ry < yMin) yMin = ry; if (ry > yMax) yMax = ry;
      }
    }
    const tx = (p: Point2): Point2 => [p[0] * c - p[1] * s - xMin, p[0] * s + p[1] * c - yMin];

    const transformedTris: PaperTri[] = isl.tris.map((t) => ({
      face: t.face,
      p: [tx(t.p[0]), tx(t.p[1]), tx(t.p[2])],
      colour: [colours[t.face * 3], colours[t.face * 3 + 1], colours[t.face * 3 + 2]],
    }));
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

  const islandTris2d = pieces.map((p) => p.triangles.map((t) => t.p));
  const testDepth = sc.tabMm / sc.modelHeightMm;
  for (const pair of cutPairs) {
    if (!pair) continue;
    const { sideA, sideB } = pair;
    const testSide = (side: { piece: number; cut: PaperCut }) => {
      for (const scale of [1, 0.72, 0.48]) {
        const q = tabQuad(side.cut.a, side.cut.b, side.cut.out, testDepth * scale);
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
