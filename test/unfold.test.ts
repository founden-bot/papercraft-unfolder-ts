import assert from "node:assert/strict";
import { test } from "node:test";
import { assemblyOrder, fitOf, papercraftPdf, paperSheets, PAPERS, simplifyForPapercraft, unfoldPapercraft } from "../src/index.ts";
import type { PapercraftPattern, Paper } from "../src/index.ts";

/** A bumpy ball: closed, with hills and hollows, and far more triangles than paper can take. */
function ball(rings = 40, turns = 60) {
  const p: number[] = [0, 1, 0], t: number[] = [];
  for (let i = 1; i < rings; i++) for (let k = 0; k < turns; k++) {
    const a = (i / rings) * Math.PI, b = (k / turns) * Math.PI * 2, r = 1 + 0.22 * Math.sin(3 * b) * Math.sin(a) ** 2 + 0.12 * Math.cos(5 * a);
    p.push(r * Math.sin(a) * Math.cos(b), r * Math.cos(a), r * Math.sin(a) * Math.sin(b));
  }
  p.push(0, -1, 0);
  const at = (i: number, k: number) => (i === 0 ? 0 : i === rings ? p.length / 3 - 1 : 1 + (i - 1) * turns + (k % turns));
  for (let i = 0; i < rings; i++) for (let k = 0; k < turns; k++) {
    if (i > 0) t.push(at(i, k), at(i, k + 1), at(i + 1, k));
    if (i < rings - 1) t.push(at(i, k + 1), at(i + 1, k + 1), at(i + 1, k));
  }
  return { points: new Float32Array(p), triangles: new Uint32Array(t) };
}
const white = (): [number, number, number] => [255, 255, 255];
async function made(height: number, paper: Paper): Promise<PapercraftPattern> {
  const b = ball(), low = await simplifyForPapercraft(b.points, b.triangles, 136);
  return unfoldPapercraft(low.points, low.triangles, "classic", white, fitOf(height, paper));
}

test("two edges that are glued together are equally long", async () => {
  const pattern = await made(250, "a4"), sides = new Map<number, number[]>();
  for (const piece of pattern.pieces) for (const cut of piece.cuts) {
    assert.ok(cut.id > 0, "a closed model has no edge without a number");
    sides.set(cut.id, [...(sides.get(cut.id) ?? []), Math.hypot(cut.a[0] - cut.b[0], cut.a[1] - cut.b[1])]);
  }
  for (const [id, two] of sides) { assert.equal(two.length, 2, `edge ${id} has two sides`); assert.ok(Math.abs(two[0] - two[1]) < 1e-5); }
});

test("every triangle keeps its shape and lands on exactly one piece", async () => {
  const pattern = await made(250, "a4"), seen = new Set<number>();
  for (const piece of pattern.pieces) for (const tri of piece.triangles) {
    assert.ok(!seen.has(tri.face)); seen.add(tri.face);
    for (let e = 0; e < 3; e++) {
      const u = pattern.triangles[tri.face * 3 + e] * 3, v = pattern.triangles[tri.face * 3 + ((e + 1) % 3)] * 3, q = pattern.points;
      const solid = Math.hypot(q[u] - q[v], q[u + 1] - q[v + 1], q[u + 2] - q[v + 2]), a = tri.p[e], b = tri.p[(e + 1) % 3];
      assert.ok(Math.abs(solid - Math.hypot(a[0] - b[0], a[1] - b[1])) < 1e-5);
    }
  }
  assert.equal(seen.size, pattern.faces);
});

test("no triangle of a piece lies on another", async () => {
  const inside = (p: number[], t: number[][]) => { const s = [0, 1, 2].map((i) => { const a = t[i], b = t[(i + 1) % 3]; return (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]); }); return s.every((v) => v > 1e-6) || s.every((v) => v < -1e-6); };
  for (const piece of (await made(250, "a4")).pieces) for (const a of piece.triangles) for (const b of piece.triangles) {
    if (a !== b) assert.ok(!inside([0, 1].map((k) => (a.p[0][k] + a.p[1][k] + a.p[2][k]) / 3), b.p));
  }
});

test("up to 25 cm every piece fits one sheet of either paper", async () => {
  for (const paper of ["a4", "letter"] as const) for (const height of [150, 200, 250]) {
    const sheets = paperSheets(await made(height, paper), { height, paper, colour: false });
    assert.ok(sheets.every((s) => s.items.every((i) => !i.part)), `${height} mm on ${PAPERS[paper].label}`);
  }
});

test("the PDF opens as one and the gluing order names every piece", async () => {
  const pattern = await made(250, "letter"), pdf = await papercraftPdf(pattern, { height: 250, paper: "letter", colour: false }, [], "Ball");
  const text = Buffer.from(pdf.bytes).toString("latin1");
  assert.ok(text.startsWith("%PDF-1.4") && text.trimEnd().endsWith("%%EOF"));
  assert.equal([...text.matchAll(/\/Type \/Page /g)].length, pdf.pages);
  assert.equal(assemblyOrder(pattern, 250).length, pattern.pieces.length - 1);
});
