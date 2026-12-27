/**
 * Reads the triangles of an STL (binary or text) or an OBJ. Corners at the same place are joined, since an STL repeats every corner
 * for every triangle and an unfolder needs to know which triangles share an edge. The model comes back with y pointing up.
 */
export interface Mesh { points: Float32Array; triangles: Uint32Array }

export function readModel(bytes: Uint8Array, name: string, up?: "y" | "z"): Mesh {
  const kind = name.toLowerCase().split(".").pop();
  if (kind === "stl") return weld(readStl(bytes), (up ?? "z") === "z");
  if (kind === "obj") return weld(readObj(new TextDecoder().decode(bytes)), (up ?? "y") === "z");
  throw new Error(`Only .stl and .obj can be read here, not .${kind}.`);
}

function readStl(bytes: Uint8Array): number[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = bytes.length >= 84 ? view.getUint32(80, true) : 0;
  const out: number[] = [];
  // A binary STL says its own length; a text one starts with "solid", but so do some binary ones.
  if (count > 0 && bytes.length >= 84 + count * 50) {
    for (let i = 0; i < count; i++) for (let k = 0; k < 9; k++) out.push(view.getFloat32(84 + i * 50 + 12 + k * 4, true));
    return out;
  }
  for (const m of new TextDecoder().decode(bytes).matchAll(/vertex\s+(\S+)\s+(\S+)\s+(\S+)/g)) out.push(+m[1], +m[2], +m[3]);
  return out;
}

function readObj(text: string): number[] {
  const at: number[] = [], out: number[] = [];
  for (const line of text.split("\n")) {
    const w = line.trim().split(/\s+/);
    if (w[0] === "v") at.push(+w[1], +w[2], +w[3]);
    else if (w[0] === "f") {
      const ids = w.slice(1).map((s) => { const n = parseInt(s, 10); return n < 0 ? at.length / 3 + n : n - 1; });
      for (let i = 2; i < ids.length; i++) for (const v of [ids[0], ids[i - 1], ids[i]]) out.push(at[v * 3], at[v * 3 + 1], at[v * 3 + 2]);
    }
  }
  return out;
}

function weld(corners: number[], zUp: boolean): Mesh {
  if (corners.length < 36 || corners.some((v) => !Number.isFinite(v))) throw new Error("No usable triangles were found in this file.");
  let least = Infinity, most = -Infinity;
  for (const v of corners) { if (v < least) least = v; if (v > most) most = v; }
  const grid = (most - least) * 1e-5 || 1e-9;
  const seen = new Map<string, number>(), points: number[] = [], triangles = new Uint32Array(corners.length / 3);
  for (let i = 0; i < triangles.length; i++) {
    const x = corners[i * 3], a = corners[i * 3 + 1], b = corners[i * 3 + 2];
    const y = zUp ? b : a, z = zUp ? -a : b;
    const key = `${Math.round(x / grid)} ${Math.round(y / grid)} ${Math.round(z / grid)}`;
    let id = seen.get(key);
    if (id === undefined) { id = points.length / 3; seen.set(key, id); points.push(x, y, z); }
    triangles[i] = id;
  }
  return { points: new Float32Array(points), triangles };
}
