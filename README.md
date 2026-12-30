# Papercraft unfolder

**English** | [日本語](README.ja.md) | [繁體中文](README.zh-TW.md)


Turns a 3D model (STL or OBJ) into a papercraft template you can print, cut, fold and glue. Free and open source (MIT), written in TypeScript. It runs on your own computer with Node, or inside a web page. No Windows program, no account, nothing uploaded.

![A potted cactus made of 136 flat faces, and the eight A4 sheets it unfolds into](examples/potted-cactus.jpg)

The picture shows [`examples/potted-cactus.stl`](examples/potted-cactus.stl) and the sheets this program made of it: 15,928 triangles became 136 faces, in 11 pieces, on 8 sheets of A4, for a cactus 25 cm tall. See the [PDF](examples/potted-cactus.pdf), the [SVG](examples/potted-cactus.svg) and the [gluing order](examples/potted-cactus-order.txt).

## Use it without installing anything

The same kind of unfolding runs free in the browser at **[almighty.you/3d-model-to-papercraft](https://almighty.you/3d-model-to-papercraft)**. It also opens GLB, FBX and Blender files, and your model stays on your computer.

No 3D model yet? **[The papercraft maker](https://almighty.you/papercraft-maker)** makes one from a photo or a drawing and shows you the result first. It costs $5, and only if you keep it. Also in [日本語](https://almighty.you/ja/papercraft-maker), [한국어](https://almighty.you/ko/papercraft-maker) and [繁體中文](https://almighty.you/zh-tw/papercraft-maker).

## Use it on your computer

You need [Node](https://nodejs.org) 22.18 or newer.

```sh
git clone https://github.com/founden-bot/papercraft-unfolder-ts
cd papercraft-unfolder-ts
npm install
node src/cli.ts examples/potted-cactus.stl --height 250 --colour 8fbf6b --out my-cactus
```

You get three files:

| File | What it is for |
| --- | --- |
| `potted-cactus.pdf` | Real-size sheets to print at 100% |
| `potted-cactus.svg` | The same shapes for a cutting machine (Cricut, Silhouette) |
| `potted-cactus-order.txt` | Which piece to glue next, and at which tabs |

Options:

| Option | Values | Without it |
| --- | --- | --- |
| `--height` | height of the finished model, 50 to 1000 mm | 250 |
| `--detail` | `easy`, `classic`, `detailed` | `classic` |
| `--paper` | `a4`, `letter` | `a4` |
| `--colour` | one colour, such as `e8b44c` | lines only, for coloured paper |
| `--up` | `y` or `z`: which way is up in the model's file | `z` for STL, `y` for OBJ |

`easy` has the fewest, largest faces. Start there if this is your first papercraft.

## Read the sheets

- **Solid line:** cut.
- **Dashed line:** fold away from you.
- **Blue dash-dot line:** fold towards you.
- **Number on an edge:** glue it to the edge with the same number.
- **Letter:** the name of the piece, used in the gluing order.
- **20 mm bar in the corner:** measure it after printing. If it is not 20 mm, your printer scaled the page.

## Use it in your own program

```ts
import { fitOf, PAPERCRAFT_LEVELS, papercraftPdf, readModel, simplifyForPapercraft, unfoldPapercraft } from "./src/index.ts";

const mesh = readModel(bytes, "model.stl");
const low = await simplifyForPapercraft(mesh.points, mesh.triangles, PAPERCRAFT_LEVELS.easy.target);
const pattern = unfoldPapercraft(low.points, low.triangles, "easy", () => [232, 180, 76], fitOf(250, "a4"));
```

`pattern` holds the pieces, folds, tabs and edge numbers. `papercraftPdf`, `papercraftSvg` and `assemblyOrder` turn it into files. Everything except `src/cli.ts` also works in a browser.

## How it works

1. **Simplify.** The model is reduced to a small number of flat faces. Fins and slivers too thin to fold are taken out, and parts that only touch are separated, so every edge has exactly one partner.
2. **Unfold.** Faces are laid flat next to each other one by one. Each keeps its exact size, and a face that would overlap another starts a new piece.
3. **Fit the paper.** Pieces are kept small enough for the page at the height you chose, and turned to the angle that fits.
4. **Add tabs and numbers.** Each glued edge gets one tab where there is room for it, and a number on both sides.

## What it does not do

- You cannot move the seams by hand. If you want that, look at [Pepakura Designer](https://pepakura.tamasoft.co.jp/pepakura_designer/) (Windows), [Unfolder](https://www.unfolder.app/) (Mac), [papercraft](https://github.com/rodrigorc/papercraft) (open source, desktop) or Blender's Export Paper Model extension.
- It prints one flat colour, not the model's picture texture. The [browser version](https://almighty.you/3d-model-to-papercraft) prints the model's colours.
- A face larger than the page is printed across several sheets with a 10 mm overlap, for you to tape together. Above about 40 cm tall, choose `classic` or `detailed`, which have smaller faces.
- The tests check the geometry: sizes, overlaps, and a partner for every edge. They cannot tell you how nice a model is to build.

## Related

- [mesh-to-plush-pattern](https://github.com/founden-bot/mesh-to-plush-pattern): the same idea for fabric, a 3D model into a plush sewing pattern.

Made by [Almighty](https://almighty.you). The example model is CC0. The code is MIT.

## See-It-First 3D Models, Miniatures & Rigged Characters (Almighty)

Turn any drawing or photo into a 3D model, tabletop miniature, papercraft template, or rigged character on [Almighty](https://almighty.you/pricing?utm_source=github&utm_campaign=commercial3d_dec30) (inspect spinning in 3D before your card is charged):

- **First Studio 3D Model / Photo-to-STL ($2 to $3):** Full GLB, Draco GLB, Mixamo FBX, and watertight STL/3MF at [almighty.you/image-to-stl](https://almighty.you/image-to-stl?utm_source=github&utm_campaign=commercial3d_dec30).
- **Rigged Characters & Miniatures ($5 each, 4 for $15, 10 for $30, or $9/mo Characters Monthly):** VRM, GLB, Mixamo FBX, and printable miniatures at [almighty.you/image-to-game-character](https://almighty.you/image-to-game-character?utm_source=github&utm_campaign=commercial3d_dec30).
- **Commercial Studio Packs & Plans:** **$15 Maker (10 models)**, **$50 Studio (35 models)**, **$149-$399** production bundles, and **$29/$99/$249 per month Studio Pro** with 12-month credit validity.

## Almighty 3D REST API & OpenAPI 3.1

Generate rigged 3D characters (`VRM`, `FBX`, `PMX`, `GLB`), PBR 3D models (`GLB`, `USDZ`, `STL`), auto-rigging, PBR retexturing, or run free synchronous 3D format conversion programmatically via Almighty's unified REST API: [API Reference](https://almighty.you/docs/api) | [API Key Console](https://almighty.you/app/api) | [OpenAPI 3.1](https://almighty.you/openapi.json).
