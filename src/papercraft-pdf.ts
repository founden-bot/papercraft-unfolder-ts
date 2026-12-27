/**
 * Print-ready papercraft PDF & cutting-machine SVG writer: lays out unfolded islands at exact real size
 * on A4 or US Letter using rotation-aware 2D MaxRects bin packing (zero sliver overflow sheets), with
 * solid black cut lines, dashed mountain folds, dash-dot valley folds, numbered glue tabs, optional face
 * colours (or crisp outline-only for coloured cardstock), and a 20 mm scale check. ISOMORPHIC, zero dependencies.
 */

export type Paper = "a4" | "letter";
export const PAPERS: Record<Paper, { width: number; height: number; label: string }> = {
  a4: { width: 210, height: 297, label: "A4" },
  letter: { width: 215.9, height: 279.4, label: "US Letter" },
};
export interface PagePicture { width: number; height: number; jpeg: Uint8Array; }
import { tabQuad, type PaperPiece, type PapercraftPattern, type Point2, type SheetConstraint } from "./papercraft";


export interface PapercraftPrint {
  /** Finished model height in millimetres (150..500). */
  height: number;
  paper: Paper;
  /** Fill facets with the model's colours, or print crisp black lines on white for coloured cardstock. */
  colour: boolean;
}

const MARGIN = 10;
const HEAD = 7;
const GAP = 4.5;
const LAP = 10;
const TAB_MM = 6.5;
const PT = 72 / 25.4;

/** Exact printable area and tab clearance for unfolding against the chosen paper and model height. */
export function sheetConstraintFor(paper: Paper, modelHeightMm: number): SheetConstraint {
  const { width: pw, height: ph } = PAPERS[paper];
  return {
    widthMm: pw - MARGIN * 2,
    heightMm: ph - MARGIN * 2 - HEAD,
    modelHeightMm,
    tabMm: TAB_MM,
  };
}

export interface PlacedIsland {
  piece: PaperPiece;
  /** Offset (in mm) added to piece normalized coords * height so all tabs sit cleanly at >= 0, 0. */
  ox: number;
  oy: number;
  width: number;
  height: number;
  tabDepthMm: number;
  /** When true, coordinates are rotated 90 deg CCW around the island box so width and height swap cleanly. */
  rotated?: boolean;
}

function measureIsland(piece: PaperPiece, heightMm: number): PlacedIsland {
  const tabDepthMm = Math.max(4.5, Math.min(8, TAB_MM));
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  const include = ([x, y]: Point2) => {
    if (x < x0) x0 = x; if (x > x1) x1 = x;
    if (y < y0) y0 = y; if (y > y1) y1 = y;
  };
  for (const tri of piece.triangles) {
    for (const p of tri.p) include([p[0] * heightMm, p[1] * heightMm]);
  }
  for (const cut of piece.cuts) {
    if (!cut.hasTab) continue;
    const a: Point2 = [cut.a[0] * heightMm, cut.a[1] * heightMm];
    const b: Point2 = [cut.b[0] * heightMm, cut.b[1] * heightMm];
    const q = tabQuad(a, b, cut.out, tabDepthMm * cut.tabScale);
    for (const p of q) include(p);
  }
  if (!Number.isFinite(x0)) { x0 = 0; y0 = 0; x1 = 10; y1 = 10; }
  return {
    piece,
    ox: -x0,
    oy: -y0,
    width: x1 - x0,
    height: y1 - y0,
    tabDepthMm,
    rotated: false,
  };
}

/** Rotate a measured island 90 degrees CCW while preserving upright label placement in PDF/SVG. */
function rotated90(island: PlacedIsland): PlacedIsland {
  return {
    ...island,
    width: island.height,
    height: island.width,
    rotated: !island.rotated,
  };
}

/** Transform a local normalized point on `island` into placed mm coordinates (0..island.width, 0..island.height). */
function islandPointMm(island: PlacedIsland, p: Point2, heightMm: number): Point2 {
  const ux = p[0] * heightMm + island.ox;
  const uy = p[1] * heightMm + island.oy;
  return island.rotated ? [island.width - uy, ux] : [ux, uy];
}

function islandNormal(island: PlacedIsland, out: Point2): Point2 {
  return island.rotated ? [-out[1], out[0]] : out;
}

export interface PaperSheet {
  items: { island: PlacedIsland; x: number; y: number; part?: string }[];
}

interface FreeRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

class MaxRectsBin {
  free: FreeRect[];
  sheet: PaperSheet = { items: [] };
  usedArea = 0;

  constructor(private readonly w: number, private readonly h: number) {
    this.free = [{ x: 0, y: 0, w, h }];
  }

  /** Try placing `island` (0 deg or 90 deg) using Best Short Side Fit. Returns score or null if it does not fit. */
  findBest(island: PlacedIsland, gap: number): { x: number; y: number; rot: boolean; shortFit: number; longFit: number } | null {
    let best: { x: number; y: number; rot: boolean; shortFit: number; longFit: number } | null = null;
    const orientations: [number, number, boolean][] = [
      [island.width, island.height, false],
      [island.height, island.width, true],
    ];
    for (const r of this.free) {
      for (const [iw, ih, rot] of orientations) {
        if (iw > r.w + 1e-6 || ih > r.h + 1e-6) continue;
        const leftW = r.w - iw;
        const leftH = r.h - ih;
        const shortFit = Math.min(leftW, leftH);
        const longFit = Math.max(leftW, leftH);
        if (
          !best ||
          shortFit < best.shortFit - 1e-6 ||
          (Math.abs(shortFit - best.shortFit) <= 1e-6 && longFit < best.longFit)
        ) {
          best = { x: r.x, y: r.y, rot, shortFit, longFit };
        }
      }
    }
    return best;
  }

  place(island: PlacedIsland, x: number, y: number, rot: boolean, gap: number) {
    const placed = rot ? rotated90(island) : island;
    this.sheet.items.push({ island: placed, x, y });
    this.usedArea += placed.width * placed.height;

    const px0 = x, py0 = y;
    const px1 = Math.min(this.w, x + placed.width + gap);
    const py1 = Math.min(this.h, y + placed.height + gap);

    const next: FreeRect[] = [];
    for (const r of this.free) {
      if (px1 <= r.x || px0 >= r.x + r.w || py1 <= r.y || py0 >= r.y + r.h) {
        next.push(r);
        continue;
      }
      if (px0 > r.x) next.push({ x: r.x, y: r.y, w: px0 - r.x, h: r.h });
      if (px1 < r.x + r.w) next.push({ x: px1, y: r.y, w: r.x + r.w - px1, h: r.h });
      if (py0 > r.y) next.push({ x: r.x, y: r.y, w: r.w, h: py0 - r.y });
      if (py1 < r.y + r.h) next.push({ x: r.x, y: py1, w: r.w, h: r.y + r.h - py1 });
    }

    // Prune free rectangles fully contained inside another free rectangle
    this.free = next.filter((a, i) => {
      if (a.w < 4 || a.h < 4) return false;
      for (let j = 0; j < next.length; j++) {
        if (i === j) continue;
        const b = next[j];
        if (a.x >= b.x - 1e-6 && a.y >= b.y - 1e-6 && a.x + a.w <= b.x + b.w + 1e-6 && a.y + a.h <= b.y + b.h + 1e-6) {
          return false;
        }
      }
      return true;
    });
  }
}

function packMaxRects(islands: PlacedIsland[], w: number, h: number, gap: number): { sheets: PaperSheet[]; tiled: number; minFill: number } {
  const bins: MaxRectsBin[] = [];
  const tiledSheets: PaperSheet[] = [];

  for (const island of islands) {
    const fits0 = island.width <= w + 1e-6 && island.height <= h + 1e-6;
    const fits90 = island.height <= w + 1e-6 && island.width <= h + 1e-6;
    if (!fits0 && !fits90) {
      // Fallback tiling only when a single giant triangle exceeds the entire paper sheet
      const base = island.width > island.height && w < h ? rotated90(island) : island;
      const nx = Math.max(1, Math.ceil((base.width - LAP) / (w - LAP)));
      const ny = Math.max(1, Math.ceil((base.height - LAP) / (h - LAP)));
      for (let j = 0; j < ny; j++) {
        for (let i = 0; i < nx; i++) {
          tiledSheets.push({
            items: [{ island: base, x: -i * (w - LAP), y: -j * (h - LAP), part: `${j * nx + i + 1}/${nx * ny}` }],
          });
        }
      }
      continue;
    }

    let chosenBin: MaxRectsBin | null = null;
    let chosenPos: { x: number; y: number; rot: boolean; shortFit: number; longFit: number } | null = null;
    for (const bin of bins) {
      const pos = bin.findBest(island, gap);
      if (!pos) continue;
      if (
        !chosenPos ||
        pos.shortFit < chosenPos.shortFit - 1e-6 ||
        (Math.abs(pos.shortFit - chosenPos.shortFit) <= 1e-6 && pos.longFit < chosenPos.longFit)
      ) {
        chosenBin = bin;
        chosenPos = pos;
      }
    }
    if (!chosenBin || !chosenPos) {
      chosenBin = new MaxRectsBin(w, h);
      bins.push(chosenBin);
      chosenPos = chosenBin.findBest(island, gap) ?? { x: 0, y: 0, rot: !fits0, shortFit: 0, longFit: 0 };
    }
    chosenBin.place(island, chosenPos.x, chosenPos.y, chosenPos.rot, gap);
  }

  const sheetArea = w * h;
  const minFill = bins.length > 0 ? Math.min(...bins.map((b) => b.usedArea / sheetArea)) : 1;
  return {
    sheets: [...tiledSheets, ...bins.map((b) => b.sheet)],
    tiled: tiledSheets.length,
    minFill,
  };
}

export function paperSheets(pattern: PapercraftPattern, print: PapercraftPrint): PaperSheet[] {
  const { width: pw, height: ph } = PAPERS[print.paper];
  const w = pw - MARGIN * 2;
  const h = ph - MARGIN * 2 - HEAD;
  const measured = pattern.pieces.map((p) => measureIsland(p, print.height));

  const orders: PlacedIsland[][] = [
    [...measured].sort((a, b) => Math.max(b.width, b.height) - Math.max(a.width, a.height)),
    [...measured].sort((a, b) => b.width * b.height - a.width * a.height),
    [...measured].sort((a, b) => b.height - a.height),
    [...measured].sort((a, b) => (b.width + b.height) - (a.width + a.height)),
  ];

  let best = packMaxRects(orders[0], w, h, GAP);
  for (let i = 1; i < orders.length; i++) {
    const cand = packMaxRects(orders[i], w, h, GAP);
    if (
      cand.sheets.length < best.sheets.length ||
      (cand.sheets.length === best.sheets.length && cand.tiled < best.tiled) ||
      (cand.sheets.length === best.sheets.length && cand.tiled === best.tiled && cand.minFill > best.minFill)
    ) {
      best = cand;
    }
  }

  // If the last sheet only holds a small leftover (< 10% fill), check if a 3.5 mm scissors gap saves a whole sheet
  if (best.sheets.length >= 2 && best.minFill < 0.1) {
    for (const ord of orders) {
      const tighter = packMaxRects(ord, w, h, 3.5);
      if (tighter.sheets.length < best.sheets.length && tighter.tiled <= best.tiled) {
        best = tighter;
        break;
      }
    }
  }

  return best.sheets;
}

const n2 = (v: number) => (Math.abs(v) < 0.005 ? "0" : v.toFixed(2));
const pdfText = (x: number, y: number, size: number, words: string, centre = false) =>
  `BT /F1 ${size} Tf ${n2((x - (centre ? words.length * size * 0.278 * 0.3528 : 0)) * PT)} ${n2(y * PT)} Td (${words.replace(/[\\()]/g, "\\$&")}) Tj ET`;

/** Find the largest triangle's centroid in an island so the piece letter sits cleanly inside the piece. */
function islandAnchor(island: PlacedIsland, heightMm: number): Point2 {
  let best: Point2 = [island.width * 0.5, island.height * 0.5];
  let bestArea = -1;
  for (const tri of island.piece.triangles) {
    const a = islandPointMm(island, tri.p[0], heightMm);
    const b = islandPointMm(island, tri.p[1], heightMm);
    const c = islandPointMm(island, tri.p[2], heightMm);
    const area = Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) * 0.5;
    if (area > bestArea) {
      bestArea = area;
      best = [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3];
    }
  }
  return best;
}

/** Contrast-aware label colour on a coloured facet (white on dark colours, near-black on light). */
function labelInk(rgb: [number, number, number], coloured: boolean): string {
  if (!coloured) return "0.18 0.18 0.2 rg";
  const lum = 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2];
  return lum < 118 ? "0.97 0.97 0.98 rg" : "0.12 0.12 0.14 rg";
}

function drawIslandPdf(item: PaperSheet["items"][number], print: PapercraftPrint): string {
  const { island } = item;
  const { piece } = island;
  const H = print.height;
  const pt = (p: Point2): Point2 => islandPointMm(island, p, H);
  const out: string[] = ["q", `1 0 0 1 ${n2(item.x * PT)} ${n2(item.y * PT)} cm`, "1 j 1 J"];

  // 1. Optional coloured triangles
  if (print.colour) {
    for (const tri of piece.triangles) {
      const [r, g, b] = tri.colour;
      const c = `${(r / 255).toFixed(2)} ${(g / 255).toFixed(2)} ${(b / 255).toFixed(2)}`;
      const p0 = pt(tri.p[0]), p1 = pt(tri.p[1]), p2 = pt(tri.p[2]);
      out.push(`${c} rg ${c} RG 0.25 w ${n2(p0[0] * PT)} ${n2(p0[1] * PT)} m ${n2(p1[0] * PT)} ${n2(p1[1] * PT)} l ${n2(p2[0] * PT)} ${n2(p2[1] * PT)} l h B`);
    }
  }

  // 2. Glue tabs
  for (const cut of piece.cuts) {
    if (!cut.hasTab) continue;
    const a = pt(cut.a), b = pt(cut.b);
    const nOut = islandNormal(island, cut.out);
    const q = tabQuad(a, b, nOut, island.tabDepthMm * cut.tabScale);
    out.push(
      "0.94 0.94 0.95 rg",
      `${n2(q[0][0] * PT)} ${n2(q[0][1] * PT)} m ${n2(q[1][0] * PT)} ${n2(q[1][1] * PT)} l ${n2(q[2][0] * PT)} ${n2(q[2][1] * PT)} l ${n2(q[3][0] * PT)} ${n2(q[3][1] * PT)} l h f`,
      "0 0 0 RG 0.8 w [] 0 d",
      `${n2(q[0][0] * PT)} ${n2(q[0][1] * PT)} m ${n2(q[1][0] * PT)} ${n2(q[1][1] * PT)} l ${n2(q[2][0] * PT)} ${n2(q[2][1] * PT)} l ${n2(q[3][0] * PT)} ${n2(q[3][1] * PT)} l S`,
      "0.25 0.25 0.28 RG 0.5 w [3 2] 0 d",
      `${n2(a[0] * PT)} ${n2(a[1] * PT)} m ${n2(b[0] * PT)} ${n2(b[1] * PT)} l S`,
    );
  }

  // 3. Internal fold lines
  for (const fold of piece.folds) {
    const a = pt(fold.a), b = pt(fold.b);
    if (fold.kind === "mountain") {
      out.push("0.12 0.12 0.14 RG 0.55 w [3.5 2.2] 0 d");
    } else if (fold.kind === "valley") {
      out.push("0.1 0.35 0.72 RG 0.55 w [4.5 1.8 1.2 1.8] 0 d");
    } else {
      out.push("0.55 0.55 0.58 RG 0.2 w [] 0 d");
    }
    out.push(`${n2(a[0] * PT)} ${n2(a[1] * PT)} m ${n2(b[0] * PT)} ${n2(b[1] * PT)} l S`);
  }

  // 4. Cut edges without tabs
  out.push("0 0 0 RG 0.9 w [] 0 d");
  for (const cut of piece.cuts) {
    if (cut.hasTab) continue;
    const a = pt(cut.a), b = pt(cut.b);
    out.push(`${n2(a[0] * PT)} ${n2(a[1] * PT)} m ${n2(b[0] * PT)} ${n2(b[1] * PT)} l S`);
  }

  // 5. Pair numbers along every cut edge (always upright)
  for (const cut of piece.cuts) {
    if (cut.id <= 0) continue;
    const a = pt(cut.a), b = pt(cut.b);
    const nOut = islandNormal(island, cut.out);
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len < 5) continue;
    const mx = (a[0] + b[0]) * 0.5, my = (a[1] + b[1]) * 0.5;
    if (cut.hasTab) {
      const off = Math.min(island.tabDepthMm * cut.tabScale, len * 0.36) * 0.48;
      out.push("0.15 0.15 0.18 rg", pdfText(mx + nOut[0] * off, my + nOut[1] * off - 0.9, 6.2, String(cut.id), true));
    } else {
      const off = Math.min(3.2, len * 0.25);
      out.push(labelInk(cut.colour, print.colour), pdfText(mx - nOut[0] * off, my - nOut[1] * off - 0.9, 6.2, String(cut.id), true));
    }
  }

  // 6. Piece letter in the largest facet
  const anchor = islandAnchor(island, H);
  const largestTri = piece.triangles[0];
  out.push(labelInk(largestTri ? largestTri.colour : [240, 240, 240], print.colour), pdfText(anchor[0], anchor[1] - 2.2, 11, piece.letter, true));
  out.push("Q");
  return out.join("\n");
}

export async function papercraftPdf(
  pattern: PapercraftPattern,
  print: PapercraftPrint,
  front: PagePicture[],
  title: string,
  squeeze?: (bytes: Uint8Array) => Promise<Uint8Array>,
): Promise<{ bytes: Uint8Array; pages: number }> {
  const { width: pw, height: ph } = PAPERS[print.paper];
  const sheets = paperSheets(pattern, print);
  const total = sheets.length + front.length;

  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const offsets: number[] = [];
  let size = 0;
  const put = (part: string | Uint8Array) => {
    const b = typeof part === "string" ? encoder.encode(part) : part;
    chunks.push(b);
    size += b.length;
  };
  const object = (id: number, head: string, stream?: Uint8Array) => {
    offsets[id] = size;
    put(`${id} 0 obj\n${stream ? head.replace("<<", `<< /Length ${stream.length}`) : head}\n`);
    if (stream) { put("stream\n"); put(stream); put("\nendstream\n"); }
    put("endobj\n");
  };

  put("%PDF-1.4\n%âãÏÓ\n");
  const first = 5;
  const kids = Array.from({ length: total }, (_, i) => `${first + i * 3} 0 R`);
  const box = `/MediaBox [0 0 ${n2(pw * PT)} ${n2(ph * PT)}]`;
  object(1, "<< /Type /Catalog /Pages 2 0 R /ViewerPreferences << /PrintScaling /None >> >>");
  object(2, `<< /Type /Pages /Count ${total} /Kids [${kids.join(" ")}] >>`);
  object(3, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>");
  object(4, `<< /Title <FEFF${[...title].map((c) => c.charCodeAt(0).toString(16).padStart(4, "0")).join("")}> /Creator (Almighty, almighty.you) >>`);

  for (let i = 0; i < total; i++) {
    const id = first + i * 3;
    const picture = front[i];
    if (picture) {
      object(id, `<< /Type /Page /Parent 2 0 R ${box} /Contents ${id + 1} 0 R /Resources << /XObject << /I ${id + 2} 0 R >> >> >>`);
      object(id + 1, "<< >>", encoder.encode(`q ${n2(pw * PT)} 0 0 ${n2(ph * PT)} 0 0 cm /I Do Q`));
      object(id + 2, `<< /Type /XObject /Subtype /Image /Width ${picture.width} /Height ${picture.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode >>`, picture.jpeg);
      continue;
    }

    const sheet = sheets[i - front.length];
    const w = pw - MARGIN * 2, h = ph - MARGIN * 2 - HEAD;
    const part = sheet.items[0]?.part;
    const lines = [
      "0.42 g",
      pdfText(MARGIN, ph - MARGIN - 3, 8, `${i + 1} / ${total}${part ? `   ${sheet.items[0].island.piece.letter} ${part}` : ""}`),
      pdfText(pw - MARGIN - 36, ph - MARGIN - 3, 8, "100%   20 mm"),
      `0 0 0 RG 0.8 w ${n2((pw - MARGIN - 20) * PT)} ${n2((ph - MARGIN - 5) * PT)} m ${n2((pw - MARGIN) * PT)} ${n2((ph - MARGIN - 5) * PT)} l S`,
      "0 g q",
      `${n2(MARGIN * PT)} ${n2(MARGIN * PT)} ${n2(w * PT)} ${n2(h * PT)} re W n`,
      `1 0 0 1 ${n2(MARGIN * PT)} ${n2(MARGIN * PT)} cm`,
      ...sheet.items.map((item) => drawIslandPdf(item, print)),
      "Q",
      ...(part ? [
        `0.6 G [2 2] 0 d 0.5 w ${n2(MARGIN * PT)} ${n2(MARGIN * PT)} ${n2(w * PT)} ${n2(h * PT)} re S`,
        `${n2((MARGIN + LAP) * PT)} ${n2((MARGIN + LAP) * PT)} ${n2((w - LAP * 2) * PT)} ${n2((h - LAP * 2) * PT)} re S [] 0 d`,
      ] : []),
    ];

    object(id, `<< /Type /Page /Parent 2 0 R ${box} /Contents ${id + 1} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`);
    const drawn = encoder.encode(lines.join("\n"));
    if (squeeze) object(id + 1, "<< /Filter /FlateDecode >>", await squeeze(drawn));
    else object(id + 1, "<< >>", drawn);
    object(id + 2, "<< >>");
  }

  const last = first + total * 3;
  const table = size;
  put(`xref\n0 ${last}\n0000000000 65535 f \n${Array.from({ length: last - 1 }, (_, i) => `${String(offsets[i + 1]).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${last} /Root 1 0 R /Info 4 0 R >>\nstartxref\n${table}\n%%EOF\n`);

  const bytes = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) { bytes.set(c, at); at += c.length; }
  return { bytes, pages: total };
}

/** SVG template in real millimetres (also used for the live on-page flat preview). Layered for Cricut/Silhouette cutters. */
export function papercraftSvg(
  pattern: PapercraftPattern,
  print: PapercraftPrint,
  { ink = true, width: wide = 620 }: { ink?: boolean; width?: number } = {},
): string {
  const H = print.height;
  const islands = pattern.pieces.map((p) => measureIsland(p, H)).sort((a, b) => b.height - a.height);
  const across = Math.max(wide, ...islands.map((i) => i.width));
  let x = 0, y = 0, row = 0;
  const groups: string[] = [];

  for (const island of islands) {
    if (x > 0 && x + island.width > across) {
      x = 0;
      y += row + GAP * 2;
      row = 0;
    }
    const to = ([px, py]: Point2): Point2 => [px + x, island.height - py + y];
    const pt = (p: Point2): Point2 => to([p[0] * H + island.ox, p[1] * H + island.oy]);

    let fillLayer = "";
    let tabLayer = "";
    let foldLayer = "";
    let cutLayer = "";
    let textLayer = "";

    if (print.colour) {
      for (const tri of island.piece.triangles) {
        const p0 = pt(tri.p[0]), p1 = pt(tri.p[1]), p2 = pt(tri.p[2]);
        const c = `rgb(${tri.colour[0]},${tri.colour[1]},${tri.colour[2]})`;
        fillLayer += `<polygon points="${p0[0].toFixed(2)},${p0[1].toFixed(2)} ${p1[0].toFixed(2)},${p1[1].toFixed(2)} ${p2[0].toFixed(2)},${p2[1].toFixed(2)}" fill="${c}" stroke="${c}" stroke-width="0.25"/>`;
      }
    }

    for (const cut of island.piece.cuts) {
      const aRaw: Point2 = [cut.a[0] * H + island.ox, cut.a[1] * H + island.oy];
      const bRaw: Point2 = [cut.b[0] * H + island.ox, cut.b[1] * H + island.oy];
      if (cut.hasTab) {
        const q = tabQuad(aRaw, bRaw, cut.out, island.tabDepthMm * cut.tabScale).map(to);
        tabLayer += `<polygon points="${q.map((p) => `${p[0].toFixed(2)},${p[1].toFixed(2)}`).join(" ")}" fill="#f1f2f4" stroke="none"/>`;
        cutLayer += `<path d="M${q[0][0].toFixed(2)},${q[0][1].toFixed(2)}L${q[1][0].toFixed(2)},${q[1][1].toFixed(2)}L${q[2][0].toFixed(2)},${q[2][1].toFixed(2)}L${q[3][0].toFixed(2)},${q[3][1].toFixed(2)}" fill="none" stroke="#000" stroke-width="${ink ? 0.35 : 0.7}"/>`;
        foldLayer += `<line x1="${q[0][0].toFixed(2)}" y1="${q[0][1].toFixed(2)}" x2="${q[3][0].toFixed(2)}" y2="${q[3][1].toFixed(2)}" stroke="#444" stroke-width="${ink ? 0.25 : 0.5}" stroke-dasharray="2 1.4"/>`;
      } else {
        const a = to(aRaw), b = to(bRaw);
        cutLayer += `<line x1="${a[0].toFixed(2)}" y1="${a[1].toFixed(2)}" x2="${b[0].toFixed(2)}" y2="${b[1].toFixed(2)}" stroke="#000" stroke-width="${ink ? 0.4 : 0.8}"/>`;
      }
      if (ink && cut.id > 0) {
        const len = Math.hypot(bRaw[0] - aRaw[0], bRaw[1] - aRaw[1]);
        if (len >= 5) {
          const mx = (aRaw[0] + bRaw[0]) * 0.5, my = (aRaw[1] + bRaw[1]) * 0.5;
          const pos = cut.hasTab
            ? to([mx + cut.out[0] * Math.min(island.tabDepthMm * cut.tabScale, len * 0.36) * 0.48, my + cut.out[1] * Math.min(island.tabDepthMm * cut.tabScale, len * 0.36) * 0.48])
            : to([mx - cut.out[0] * Math.min(3.2, len * 0.25), my - cut.out[1] * Math.min(3.2, len * 0.25)]);
          const cutLum = !cut.hasTab && print.colour ? 0.299 * cut.colour[0] + 0.587 * cut.colour[1] + 0.114 * cut.colour[2] : 240;
          const numFill = cutLum < 118 ? "#f5f5f7" : "#222";
          textLayer += `<text x="${pos[0].toFixed(1)}" y="${(pos[1] + 0.9).toFixed(1)}" font-size="2.6" text-anchor="middle" fill="${numFill}">${cut.id}</text>`;
        }
      }
    }

    for (const fold of island.piece.folds) {
      const a = pt(fold.a), b = pt(fold.b);
      if (fold.kind === "mountain") {
        foldLayer += `<line x1="${a[0].toFixed(2)}" y1="${a[1].toFixed(2)}" x2="${b[0].toFixed(2)}" y2="${b[1].toFixed(2)}" stroke="#1e1e22" stroke-width="${ink ? 0.3 : 0.55}" stroke-dasharray="2.4 1.6"/>`;
      } else if (fold.kind === "valley") {
        foldLayer += `<line x1="${a[0].toFixed(2)}" y1="${a[1].toFixed(2)}" x2="${b[0].toFixed(2)}" y2="${b[1].toFixed(2)}" stroke="#1959b8" stroke-width="${ink ? 0.3 : 0.55}" stroke-dasharray="3.2 1.2 0.8 1.2"/>`;
      } else {
        foldLayer += `<line x1="${a[0].toFixed(2)}" y1="${a[1].toFixed(2)}" x2="${b[0].toFixed(2)}" y2="${b[1].toFixed(2)}" stroke="#999" stroke-width="0.18"/>`;
      }
    }

    const anchor = to(islandAnchor(island, H));
    const tri0 = island.piece.triangles[0];
    const lum = tri0 && print.colour ? 0.299 * tri0.colour[0] + 0.587 * tri0.colour[1] + 0.114 * tri0.colour[2] : 240;
    const fillTxt = lum < 118 ? "#f7f7f9" : "#18181b";
    textLayer += `<text x="${anchor[0].toFixed(1)}" y="${(anchor[1] + (ink ? 2.5 : 4.5)).toFixed(1)}" font-size="${ink ? 7 : 12}" font-weight="700" text-anchor="middle" fill="${fillTxt}">${island.piece.letter}</text>`;

    groups.push(`<g id="piece-${island.piece.letter}">${tabLayer}${fillLayer}${foldLayer}${cutLayer}${textLayer}</g>`);
    x += island.width + GAP * 2;
    row = Math.max(row, island.height);
  }

  const h = y + row;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${across.toFixed(1)}mm" height="${h.toFixed(1)}mm" viewBox="-2 -2 ${(across + 4).toFixed(1)} ${(h + 4).toFixed(1)}" font-family="Helvetica, Arial, sans-serif">${groups.join("")}</svg>`;
}

/** Greedy piece-by-piece assembly order: start with A (largest piece), then glue whichever island shares the most edge length next. */
export function assemblyOrder(pattern: PapercraftPattern, heightMm: number): { add: string; to: string[]; tabs: number[] }[] {
  const { pieces } = pattern;
  if (pieces.length <= 1) return [];
  const done = new Set([0]);
  const steps: { add: string; to: string[]; tabs: number[] }[] = [];

  while (done.size < pieces.length) {
    let best: { idx: number; score: number; to: Set<number>; tabs: Set<number> } | null = null;
    for (let i = 0; i < pieces.length; i++) {
      if (done.has(i)) continue;
      let score = 0;
      const to = new Set<number>();
      const tabs = new Set<number>();
      for (const cut of pieces[i].cuts) {
        if (cut.to >= 0 && done.has(cut.to)) {
          score += Math.hypot(cut.b[0] - cut.a[0], cut.b[1] - cut.a[1]) * heightMm;
          to.add(cut.to);
          if (cut.id > 0) tabs.add(cut.id);
        }
      }
      if (score > (best?.score ?? 0)) best = { idx: i, score, to, tabs };
    }
    if (!best) {
      const next = pieces.findIndex((_, i) => !done.has(i));
      if (next < 0) break;
      done.add(next);
      continue;
    }
    done.add(best.idx);
    steps.push({
      add: pieces[best.idx].letter,
      to: [...best.to].map((k) => pieces[k].letter),
      tabs: [...best.tabs].sort((a, b) => a - b),
    });
  }
  return steps;
}
