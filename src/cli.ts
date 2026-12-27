#!/usr/bin/env node
/**
 * node src/cli.ts model.stl [--height 250] [--detail easy|classic|detailed] [--paper a4|letter] [--colour e8b44c] [--up y|z] [--out folder]
 * Writes <model>.pdf (real-size sheets), <model>.svg (for a cutting machine) and <model>-order.txt (what to glue first).
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { deflateSync } from "node:zlib";
import { assemblyOrder, fitOf, papercraftPdf, papercraftSvg, PAPERCRAFT_LEVELS, PAPERS, readModel, simplifyForPapercraft, unfoldPapercraft } from "./index.ts";
import type { PapercraftLevel, Paper } from "./index.ts";

const { values: say, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    height: { type: "string", default: "250" }, detail: { type: "string", default: "classic" }, paper: { type: "string", default: "a4" },
    colour: { type: "string" }, up: { type: "string" }, out: { type: "string", default: "." },
  },
});
const file = positionals[0], height = Number(say.height);
if (!file || !(height >= 50 && height <= 1000) || !(say.detail! in PAPERCRAFT_LEVELS) || !(say.paper! in PAPERS)) {
  console.error("Usage: node src/cli.ts model.stl [--height 250] [--detail easy|classic|detailed] [--paper a4|letter] [--colour e8b44c] [--up y|z] [--out folder]\nThe height is in millimetres, from 50 to 1000.");
  process.exit(1);
}
const level = say.detail as PapercraftLevel, paper = say.paper as Paper, name = basename(file).replace(/\.[^.]+$/, "");
const ink = say.colour ? parseInt(say.colour.replace("#", ""), 16) : 0xffffff, one: [number, number, number] = [(ink >> 16) & 255, (ink >> 8) & 255, ink & 255];

const mesh = readModel(readFileSync(file), file, say.up as "y" | "z" | undefined);
const low = await simplifyForPapercraft(mesh.points, mesh.triangles, PAPERCRAFT_LEVELS[level].target);
const pattern = unfoldPapercraft(low.points, low.triangles, level, () => one, fitOf(height, paper));
const print = { height, paper, colour: Boolean(say.colour) };
const pdf = await papercraftPdf(pattern, print, [], name, async (b) => new Uint8Array(deflateSync(b)));
const order = assemblyOrder(pattern, height).map((s, i) => `${i + 1}. Glue piece ${s.add} to ${s.to.join(", ")} at tabs ${s.tabs.join(", ")}`);

mkdirSync(say.out!, { recursive: true });
writeFileSync(join(say.out!, `${name}.pdf`), pdf.bytes);
writeFileSync(join(say.out!, `${name}.svg`), papercraftSvg(pattern, print));
writeFileSync(join(say.out!, `${name}-order.txt`), `Start with piece A.\n${order.join("\n")}\n`);
console.log(`${name}: ${mesh.triangles.length / 3} triangles became ${pattern.faces}, in ${pattern.pieces.length} pieces with ${pattern.pairs} glued edges, on ${pdf.pages} sheets of ${PAPERS[paper].label}, ${height} mm tall.`);
