## Import Options and Types

`FontFlux.open(input, { faceIndex?, ...limits })` supports selecting a zero-based face from binary or JSON collections without parsing other binary faces. Without `faceIndex`, collections reject and direct callers to `openAll()`. `FontFlux.openAll(input, limits)` always loads every face.

Binary imports accept positive safe-integer limits: `maxInputBytes` (256 MiB), `maxUncompressedBytes` (256 MiB), `maxTableBytes` (256 MiB of table data per face), `maxTables` (4,096), `maxFonts` (64), `maxGlyphs` (65,535), `maxPoints` (10,000,000 TrueType points per face), and `maxCharStringOperations` (1,000,000 interpreter steps per CFF/Type 1 glyph). WOFF2 directory counts are checked before reconstruction. Collection work is bounded per face plus the face-count limit, not by a total process-memory limit. JSON input is checked at validation/export time; these binary-parser limits do not bound JSON parsing.

`maxStructureDepth` (64, root depth 1) and `maxStructureNodes` (1,000,000)
bound nested GSUB/GPOS and COLR parsing per table. Diagnosis shares those
defaults and separately bounds composite graph traversal, indirect cmap
mapping work, and UVS entries. See [diagnostic coverage and limits](./diagnostics.md).
These controls do not establish a total-memory or wall-clock sandbox.

The npm package ships declarations for `FontFlux`, all five public exports, common editable fields, and import/export options. Advanced table fields use an explicit `Record<string, unknown>` escape hatch. `axes`, `instances`, `features`, and `tables` can be undefined. `format` distinguishes `truetype`, `cff`, and `cff2`; static outline conversion remains limited to TrueType and CFF1.

# API Reference

Complete reference for the `FontFlux` class and the library's standalone
utilities. Every method lists its arguments, return value, and notable
behaviors.

Everything common goes through the `FontFlux` class. The library's main entry
point exports:

```js
import {
	FontFlux, // primary class — open / create / export
	initWoff2, // async WOFF2 initializer (call once before WOFF2 use)
	diagnoseFont, // standalone binary-font diagnostic
	fontFromJSON, // low-level JSON → simplified-data parser
	fontToJSON, // low-level simplified-data → JSON serializer
} from 'font-flux-js';
```

For most workflows you only need `FontFlux`; the standalone utilities are
exposed for tooling and tests.

[[toc]]

## Static factories

Create a `FontFlux` instance (or array of instances) from a file, JSON, or
metadata.

### `FontFlux.open(input, options)`

Parse a single font into a `FontFlux` instance.

| Argument  | Type                                  | Description                                                                                                         |
| --------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `input`   | `ArrayBuffer \| Uint8Array \| string` | Binary font (TTF/OTF/TTC/WOFF/WOFF2/CFF/PFB/PFA), a JSON string from `font.toJSON()`, or UTF-8 JSON bytes.          |
| `options` | `ImportOptions`                       | Optional `faceIndex` and binary resource limits described in [Import Options and Types](#import-options-and-types). |

**Returns** `FontFlux` — a single-font instance.

**Throws** for a collection unless a valid zero-based `faceIndex` is supplied. Use `openAll()` to load every face. Malformed binary data or exceeded resource limits also throw.

### `FontFlux.openAll(input, options)`

Parse a font collection (or single font), returning one instance per face.

| Argument  | Type                                  | Description                                              |
| --------- | ------------------------------------- | -------------------------------------------------------- |
| `input`   | `ArrayBuffer \| Uint8Array \| string` | Same input types accepted by `open()`.                   |
| `options` | `Omit<ImportOptions, 'faceIndex'>`    | Optional binary resource limits. Always loads all faces. |

**Returns** `FontFlux[]` — one `FontFlux` instance per face in the file.

### `FontFlux.create(options)`

Create a new empty font from scratch, pre-populated with `.notdef` and `space`
glyphs and a default `gasp` table, ready for `addGlyph()` and immediate export.

| Argument             | Type     | Default      | Description             |
| -------------------- | -------- | ------------ | ----------------------- |
| `options.family`     | `string` | `'Untitled'` | Font family name.       |
| `options.style`      | `string` | `'Regular'`  | Style / subfamily name. |
| `options.unitsPerEm` | `number` | `1000`       | Units per em (UPM).     |
| `options.ascender`   | `number` | `800`        | Ascender metric.        |
| `options.descender`  | `number` | `-200`       | Descender metric.       |

**Returns** `FontFlux`.

### `FontFlux.fromJSON(jsonString)`

Deserialize a JSON string (as produced by `font.toJSON()`) into a `FontFlux`
instance.

| Argument     | Type     | Description                       |
| ------------ | -------- | --------------------------------- |
| `jsonString` | `string` | JSON produced by `font.toJSON()`. |

**Returns** `FontFlux`.

### `FontFlux.exportCollection(fonts, options)`

Export multiple `FontFlux` instances as a single TTC/OTC collection.

| Argument         | Type         | Default  | Description                                   |
| ---------------- | ------------ | -------- | --------------------------------------------- |
| `fonts`          | `FontFlux[]` | —        | Non-empty array of instances to bundle.       |
| `options.format` | `'sfnt'`     | `'sfnt'` | Use `'sfnt'` for a single TTC/OTC collection. |

**Returns** `ArrayBuffer` — the collection file bytes.

Combined WOFF/WOFF2 collection export throws an error. Export each instance
separately with `.export({ format: 'woff' })` or `'woff2'` for web fonts.

### `FontFlux.initWoff2()`

Initialize WOFF2 (Brotli) support. Must be called and **awaited** once before
opening or exporting WOFF2 files. The standalone `initWoff2()` export is
equivalent.

**Returns** `Promise<void>`.

```js
import { FontFlux } from 'font-flux-js';
await FontFlux.initWoff2();
const woff2 = font.export({ format: 'woff2' });
```

## Instance properties (live references)

These getters read directly into the simplified font data. Mutating the objects
they return (e.g. pushing to `.glyphs`) persists on the font.

| Property          | Type         | Description                                                                   |
| ----------------- | ------------ | ----------------------------------------------------------------------------- |
| `.info`           | `object`     | Font metadata (`familyName`, `styleName`, `unitsPerEm`, `ascender`, …).       |
| `.glyphs`         | `object[]`   | Glyph objects (`name`, `unicode`, `advanceWidth`, `contours`, …).             |
| `.kerning`        | `object[]`   | Kerning pairs `{ left, right, value }`.                                       |
| `.kerningClasses` | `object[]`   | Class-based kerning groups preserved from import (one per source subtable).   |
| `.substitutions`  | `object[]`   | GSUB substitution rules (ligatures, small caps, alternates, …).               |
| `.axes`           | `object[]`   | Variable font axes (from `fvar`).                                             |
| `.instances`      | `object[]`   | Named instances (from `fvar`).                                                |
| `.palettes`       | `string[][]` | Color palettes — arrays of hex strings (`#RRGGBB` / `#RRGGBBAA`).             |
| `.colorGlyphs`    | `object[]`   | Color glyph definitions (COLR layers or paint graphs).                        |
| `.features`       | `object`     | OpenType layout features (GPOS, GSUB, GDEF).                                  |
| `.tables`         | `object`     | All parsed tables (advanced / lossless access).                               |
| `.glyphCount`     | `number`     | Number of glyphs.                                                             |
| `.format`         | `string`     | Outline format: `'truetype'` or `'cff'`.                                      |
| `.data`           | `object`     | The full simplified font data object. Escape hatch for bulk reads/transforms. |

## Glyph methods

### `.listGlyphs()`

**Returns** `Array<{ name: string, unicode: number|null, index: number }>` — a
lightweight summary of every glyph.

### `.getGlyph(id)`

| Argument | Type             | Description                                                 |
| -------- | ---------------- | ----------------------------------------------------------- |
| `id`     | `string\|number` | Glyph name, Unicode code point, or hex string (`'U+0041'`). |

**Returns** `object \| undefined` — the **live** internal glyph object (direct
mutation persists).

### `.hasGlyph(id)`

| Argument | Type             | Description                            |
| -------- | ---------------- | -------------------------------------- |
| `id`     | `string\|number` | Glyph name, code point, or hex string. |

**Returns** `boolean`.

### `.getGlyphContours(id)`

Get a glyph's renderable outline contours, recursively flattening composite
(component-based) glyphs into absolute TrueType contours and applying each
component's offset and 2×2 transform. The stored glyph is **not** mutated, so its
`components` remain intact for a lossless export.

| Argument | Type             | Description                            |
| -------- | ---------------- | -------------------------------------- |
| `id`     | `string\|number` | Glyph name, code point, or hex string. |

**Returns** `Array` — array of contours (`[{ x, y, onCurve }, …]`), or `[]` when
the glyph has no geometry or does not exist.

### `.addGlyph(glyphOrOptions)`

Add or replace one glyph or an ordered batch. Raw options are passed through
`createGlyph()` automatically. For many edits, pass an array rather than calling
the method in a loop. The batch shares a temporary lookup index, so direct
changes to `font.glyphs` are visible on the next call.

| Argument         | Type     | Description                                |
| ---------------- | -------- | ------------------------------------------ |
| `glyphOrOptions` | `object\|object[]` | Glyphs or `createGlyph()` options, in insertion order. |

Replacement rules, in priority order:

1. Each code point in `unicodes` (or `unicode` when `unicodes` is absent)
   moves to the new glyph. If that takes only some of another glyph's mappings,
   the original glyph keeps the rest. Claiming its only mapping replaces it.
2. Otherwise a glyph with the same `name` is replaced in place — unless doing so
   would discard a glyph that owns a _different_ code point. In that case the
   incoming glyph's name is auto-uniquified (AGL `uniXXXX` / `uXXXXXX`) and
   appended so both glyphs survive.

### `.removeGlyph(id)`

Remove a glyph and flat kerning pairs referencing it. This does not immediately
remap all dependent tables. Validation/export rebind supported composite,
layout, and COLR v0 references, and reject dangling or unsupported dependencies;
see [Workflow Support](./index.md#workflow-support).

| Argument | Type             | Description                            |
| -------- | ---------------- | -------------------------------------- |
| `id`     | `string\|number` | Glyph name, code point, or hex string. |

**Returns** `boolean` — `true` if a glyph was removed.

## Font info methods

### `.getInfo()`

**Returns** `object` — the live font metadata object.

### `.setInfo(partial)`

Merge partial updates into the font metadata.

| Argument  | Type     | Description                                     |
| --------- | -------- | ----------------------------------------------- |
| `partial` | `object` | Fields to merge (e.g. `{ familyName: 'New' }`). |

## Kerning methods

### `.getKerning(left, right)`

| Argument | Type             | Description                             |
| -------- | ---------------- | --------------------------------------- |
| `left`   | `string\|number` | Left glyph (name, code point, or hex).  |
| `right`  | `string\|number` | Right glyph (name, code point, or hex). |

**Returns** `number \| undefined` — the kerning value, or `undefined` when no
pair exists.

### `.addKerning(input)`

Add kerning pair(s). Accepts every `createKerning()` input format. Duplicate
pairs resolve last-write-wins.

| Argument | Type               | Description                           |
| -------- | ------------------ | ------------------------------------- |
| `input`  | `object\|object[]` | Kerning data in any supported format. |

### `.removeKerning(left, right)`

| Argument | Type             | Description                             |
| -------- | ---------------- | --------------------------------------- |
| `left`   | `string\|number` | Left glyph (name, code point, or hex).  |
| `right`  | `string\|number` | Right glyph (name, code point, or hex). |

**Returns** `boolean` — `true` if a pair was removed.

### `.listKerning()`

**Returns** `Array<{ left: string, right: string, value: number }>`.

### `.clearKerning()`

Clear both flat pairs and class groups. On export, legacy kerning is removed
and unrelated positioning is retained where the edit is unambiguous; shared
or unsupported layout dependencies can reject. Returns nothing.

## Substitution methods (GSUB)

### `.listSubstitutions(filter)`

| Argument | Type     | Description                              |
| -------- | -------- | ---------------------------------------- |
| `filter` | `object` | _Optional_ `{ type?, feature? }` filter. |

**Returns** `object[]` — all substitution rules (filtered if a filter is given).

### `.getSubstitution(glyphId, options)`

| Argument  | Type             | Description                            |
| --------- | ---------------- | -------------------------------------- |
| `glyphId` | `string\|number` | Glyph name, code point, or hex string. |
| `options` | `object`         | _Optional_ `{ type?, feature? }`.      |

**Returns** `object[]` — substitution rules involving the glyph.

### `.addSubstitution(input)`

Add substitution rule(s). Accepts the same flexible formats as
`createSubstitution()` — single rules, arrays, class-based, etc.

| Argument | Type               | Description           |
| -------- | ------------------ | --------------------- |
| `input`  | `object\|object[]` | Substitution rule(s). |

### `.removeSubstitution(filter)`

Remove rules matching a filter.

| Argument | Type     | Description                              |
| -------- | -------- | ---------------------------------------- |
| `filter` | `object` | `{ type?, feature?, from?, ligature? }`. |

**Returns** `number` — count of rules removed.

### `.clearSubstitutions()`

Clear simplified rules, retained raw lookup projections, substitution metadata,
and legacy `features.GSUB`. GDEF is not removed. Returns nothing.

## Axis & instance methods

### `.listAxes()`

**Returns** `Array<{ tag, name, min, default, max }>`.

### `.getAxis(tag)`

| Argument | Type     | Description                           |
| -------- | -------- | ------------------------------------- |
| `tag`    | `string` | 4-character axis tag (e.g. `'wght'`). |

**Returns** `object \| undefined`.

### `.addAxis(axis)`

Add a new axis (or replace one with the same tag).

| Argument | Type     | Description                                  |
| -------- | -------- | -------------------------------------------- |
| `axis`   | `object` | `{ tag, name, min, default, max, hidden? }`. |

### `.removeAxis(tag)`

Remove an axis by tag. Also removes any named instances referencing it.

Retained variation tables may make the change unsupported. Dependency checks
run at validation/export; removing the final axis does not silently strip
dependent outline or metric variation data.

| Argument | Type     | Description |
| -------- | -------- | ----------- |
| `tag`    | `string` | Axis tag.   |

**Returns** `boolean`.

### `.setAxis(tag, partial)`

| Argument  | Type     | Description                    |
| --------- | -------- | ------------------------------ |
| `tag`     | `string` | Axis tag to update.            |
| `partial` | `object` | Fields to merge into the axis. |

**Returns** `boolean` — `true` if the axis existed.

### `.listInstances()`

**Returns** `Array<{ name: string, coordinates: object }>`.

### `.addInstance(instance)`

Add (or replace by name) a named instance.

| Argument   | Type     | Description                                |
| ---------- | -------- | ------------------------------------------ |
| `instance` | `object` | `{ name, coordinates: { wght: 700, … } }`. |

### `.removeInstance(name)`

| Argument | Type     | Description    |
| -------- | -------- | -------------- |
| `name`   | `string` | Instance name. |

**Returns** `boolean`.

## Color font methods (COLR / CPAL)

### `.getPalette(index)`

| Argument | Type     | Description    |
| -------- | -------- | -------------- |
| `index`  | `number` | Palette index. |

**Returns** `string[] \| undefined` — array of hex color strings.

### `.addPalette(colors)`

| Argument | Type                    | Description                  |
| -------- | ----------------------- | ---------------------------- |
| `colors` | `Array<string\|object>` | Hex strings or BGRA objects. |

**Returns** `number` — the index of the added palette.

### `.removePalette(index)`

| Argument | Type     | Description    |
| -------- | -------- | -------------- |
| `index`  | `number` | Palette index. |

**Returns** `boolean` — `true` if a palette was removed.

### `.setPaletteColor(paletteIndex, colorIndex, hex)`

| Argument       | Type     | Description                            |
| -------------- | -------- | -------------------------------------- |
| `paletteIndex` | `number` | Index of the palette to modify.        |
| `colorIndex`   | `number` | Index of the color within the palette. |
| `hex`          | `string` | New hex color string.                  |

Throws if the palette or color index is out of range.

### `.getColorGlyph(id)`

| Argument | Type             | Description                            |
| -------- | ---------------- | -------------------------------------- |
| `id`     | `string\|number` | Glyph name, code point, or hex string. |

**Returns** `object \| undefined` — the color glyph object.

### `.addColorGlyph(input)`

Add or replace color data for one or more glyphs. In an array, the last entry
for a name wins without changing its position. An empty array is a no-op.

| Argument | Type     | Description                                            |
| -------- | -------- | ------------------------------------------------------ |
| `input`  | `object\|object[]` | Color data with `name` and either `layers` or `paint`. |

### `.removeColorGlyph(id)`

| Argument | Type             | Description                            |
| -------- | ---------------- | -------------------------------------- |
| `id`     | `string\|number` | Glyph name, code point, or hex string. |

**Returns** `boolean` — `true` if color data was removed.

### `.listColorGlyphs()`

**Returns** `Array<{ name: string, type: 'layers' | 'paint' }>`.

## Feature & hinting methods

### `.getFeatures()`

**Returns** `object` — OpenType features `{ GPOS?, GSUB?, GDEF? }`.

### `.setFeatures(partial)`

Replace or update feature tables.

| Argument  | Type     | Description                |
| --------- | -------- | -------------------------- |
| `partial` | `object` | `{ GPOS?, GSUB?, GDEF? }`. |

### `.getHinting()`

**Returns** `object` — TrueType hinting tables `{ gasp?, cvt?, fpgm?, prep? }`.

### `.setHinting(partial)`

Update TrueType hinting tables. Only the keys present in `partial` are changed.

| Argument  | Type     | Description                      |
| --------- | -------- | -------------------------------- |
| `partial` | `object` | `{ gasp?, cvt?, fpgm?, prep? }`. |

## Export & serialization

### `.export(options)`

Export the font to binary data.

| Argument         | Type     | Default  | Description                                                                  |
| ---------------- | -------- | -------- | ---------------------------------------------------------------------------- |
| `options.format` | `string` | `'sfnt'` | One of `'sfnt'`, `'woff'`, `'woff2'`, `'cff'`, `'ttf'`, `'otf'` (see below). |

**Returns** `ArrayBuffer`.

Format notes:

- `'sfnt'` — a plain TTF/OTF file matching the font's current outline format.
- `'woff'` / `'woff2'` — compressed web font wrappers (call `initWoff2()` first
  for WOFF2).
- `'cff'` — a bare CFF table (PostScript outlines only).
- `'ttf'` — an SFNT file, first converting outlines to TrueType (`glyf`).
- `'otf'` — an SFNT file, first converting outlines to PostScript (`CFF `).

### `.convertOutlines(target)`

Convert the font's glyph outlines between TrueType (`glyf`, quadratic) and
PostScript/CFF (`CFF `, cubic) technologies **in place**, switching the
`sfntVersion` and swapping the outline tables. Static (non-variable) fonts only.

| Argument | Type                  | Description                 |
| -------- | --------------------- | --------------------------- |
| `target` | `'truetype' \| 'cff'` | Desired outline technology. |

**Returns** `FontFlux` — `this`, for chaining.

```js
const otf = font.convertOutlines('cff').export({ format: 'sfnt' });
```

### `.toJSON(indent)`

Serialize the font to a JSON string.

| Argument | Type     | Default | Description        |
| -------- | -------- | ------- | ------------------ |
| `indent` | `number` | `2`     | Indentation level. |

**Returns** `string`.

### `.validate()`

Check the font data for structural issues.

**Returns** a versioned observational report retaining
`{ valid, errors, warnings, infos }`, with source-scoped findings and coverage.
Use `.preflight()` to inspect the actual chosen-format output; a passing
`.validate()` alone does not establish binary validity.

### `.detach()`

Strip stored tables and header, converting to a pure hand-authored shape.
Non-decomposed tables (COLR, gvar, bitmap data, etc.) are lost.

**Returns** `FontFlux` — `this`, for chaining.

## Font quality workflow

| Method | Result |
| --- | --- |
| `FontFlux.inspect(bytes, options?)` | Observational findings, applicable repair offers, and coverage |
| `FontFlux.checkCatalog()` | Read-only diagnostic identifier/provenance inventory, including informational codes and no-fix reasons |
| `FontFlux.qualityProfiles()` | Versioned structural, interoperability, and opt-in publishing profile descriptions |
| `FontFlux.repairCatalog()` | Immutable repair descriptions, input constraints, risks, and consequences |
| `await FontFlux.planRepairs(bytes, requests, options?)` | Frozen, source-bound plan with explicit decisions and companion operations |
| `await FontFlux.applyRepairs(bytes, plan)` | Verified candidate bytes or an explicit failed verification; never mutates the source |
| `await FontFlux.resumeRepairPlan(bytes, savedPlan, options?)` | Fresh source/registry/decision validation before explicit serialized-plan resumption |
| `await FontFlux.inspectAsync(bytes, options?)` | Disposable-worker inspection with cancellation, deadlines and optional fingerprinted cache |
| `FontFlux.createInspectionCache(options?)` | Bounded immutable report reuse; detached `stats` and `clear()` |
| `await FontFlux.planRepairsAsync(bytes, requests, options?)` | Serializable source/plan-fingerprinted review envelope |
| `await FontFlux.applyRepairsAsync(bytes, review, options?)` | Resume and apply the exact reviewed plan in a worker |
| `await FontFlux.fingerprintRepairPlan(plan)` | Digest to persist alongside a raw serialized plan; pass as `reviewedPlanFingerprint` on worker application |
| `await FontFlux.repairAsync(bytes, requests, options?)` | Explicit plan-and-apply worker convenience workflow |
| `await font.preflight(options?)` | Original/project/resolved/emitted reports, normalization evidence, and exact selected-format output; accepts export and inspection/profile options |
| `await font.preflightAsync(options?)` | Cancellable worker preflight; private original or explicit caller-declared baseline |
| `FontFlux.inspectFamily(members, { family })` | Explicit family-policy evidence, never inferred collection membership |
| `await FontFlux.repairFamily(members, requestsById, { family })` | All-or-none detached candidates; caller remains responsible for atomic publication |
| `FontFlux.inspectExpectations(input, options?)` | Versioned repertoires, glyph/spacing policy and bounded reachability evidence |
| `FontFlux.inspectSourceQuality(projects, options?)` | Declared masters, topology and selected interpolation/outline evidence |
| `FontFlux.inspectLegacy(bytes, options?)` | Original CFF1/Type 1 evidence with explicit unsupported context |
| `FontFlux.recoverLegacy(original, replacement, { authorizeReplacement: true })` | Inspected caller-supplied source replacement, not a verified repair |

See [Font Quality](./font-quality.md) for supported fixes, signature and opaque-data
guards, assisted inputs, errors, and important verification limitations. Repair
supports guarded SFNT/wrappers and explicitly selected collection faces.
[Advanced workflow contracts](./quality-workflows.md) document contextual inputs,
resource limits and engine-dependent limitations. These APIs do not replace the existing
`validate()` or `export()` contracts.

## Static utilities

Font-independent helpers for diagnostics, SVG conversion, and low-level
charstring work.

### `FontFlux.diagnose(buffer, options)`

Diagnose a binary font file and return a detailed problem report. Unlike
`FontFlux.open()`, which throws on corruption, this catches errors at each phase
and continues, explaining exactly what is wrong with the file.

| Argument | Type          | Description          |
| -------- | ------------- | -------------------- |
| `buffer` | `ArrayBuffer` | Raw font file bytes. |

**Returns** `object` — `{ valid, errors, warnings, infos, issues, summary }`.

### `FontFlux.svgToContours(pathData, format)`

Parse an SVG path `d` string into font contour data.

| Argument   | Type     | Description                                                             |
| ---------- | -------- | ----------------------------------------------------------------------- |
| `pathData` | `string` | An SVG path `d` string (M, L, H, V, C, S, Q, T, Z plus relative forms). |
| `format`   | `string` | `'cff'` (cubic command objects) or `'truetype'` (point arrays).         |

For `'cff'`, quadratic curves are promoted to cubic (lossless degree elevation).
For `'truetype'`, cubic curves are approximated as quadratic (subdivision with a
0.5-unit error threshold).

### `FontFlux.contoursToSVG(contours)`

Convert font contours to an SVG path `d` string, auto-detecting TrueType
(emits `Q`) vs CFF (emits `C`).

| Argument   | Type    | Description        |
| ---------- | ------- | ------------------ |
| `contours` | `Array` | Font contour data. |

**Returns** `string` — an SVG path `d` string.

### `FontFlux.compileCharString(contours)`

Compile CFF contours into Type 2 charstring bytecode.

| Argument   | Type    | Description         |
| ---------- | ------- | ------------------- |
| `contours` | `Array` | CFF cubic contours. |

**Returns** the charstring byte array.

### `FontFlux.assembleCharString(text)`

Assemble human-readable charstring assembly text into Type 2 bytecode.

| Argument | Type     | Description               |
| -------- | -------- | ------------------------- |
| `text`   | `string` | Charstring assembly text. |

### `FontFlux.interpretCharString(bytes, globalSubrs, localSubrs)`

Interpret Type 2 charstring bytecode into cubic Bézier contours.

| Argument      | Type    | Description                         |
| ------------- | ------- | ----------------------------------- |
| `bytes`       | `Array` | Charstring bytecode.                |
| `globalSubrs` | `Array` | _Optional_ global subroutine index. |
| `localSubrs`  | `Array` | _Optional_ local subroutine index.  |

**Returns** `{ contours, width }` — decoded cubic Bézier contours and the
explicit glyph width (or `null` when not encoded in the charstring).

### `FontFlux.disassembleCharString(bytes)`

Disassemble Type 2 charstring bytecode into human-readable assembly text.

| Argument | Type    | Description          |
| -------- | ------- | -------------------- |
| `bytes`  | `Array` | Charstring bytecode. |

**Returns** `string`.

## Internal data structure

`FontFlux.open()` parses a font binary into a **simplified** internal structure.
The instance properties (`.info`, `.glyphs`, `.kerning`, …) are live references
into this data:

```json
{
	"font": {
		"familyName": "MyFont",
		"styleName": "Regular",
		"unitsPerEm": 1000,
		"ascender": 800,
		"descender": -200
	},
	"glyphs": [
		{ "name": ".notdef", "advanceWidth": 500 },
		{ "name": "A", "unicode": 65, "advanceWidth": 600, "contours": ["..."] }
	],
	"kerning": [{ "left": "A", "right": "V", "value": -80 }],
	"substitutions": [
		{
			"type": "ligature",
			"feature": "liga",
			"components": ["f", "i"],
			"ligature": "fi"
		}
	],
	"axes": [
		{ "tag": "wght", "name": "Weight", "min": 100, "default": 400, "max": 900 }
	],
	"instances": [{ "name": "Bold", "coordinates": { "wght": 700 } }],
	"axisMapping": {
		"wght": [
			{ "from": -1, "to": -1 },
			{ "from": 0, "to": 0 },
			{ "from": 1, "to": 1 }
		]
	},
	"axisStyles": { "elidedFallbackName": "Regular", "values": ["..."] },
	"metricVariations": {
		"regions": ["..."],
		"metrics": { "ascender": ["..."] }
	},
	"tables": {
		"head": { "unitsPerEm": 1000, "...": "..." },
		"cmap": { "...": "..." }
	},
	"_header": { "sfVersion": 65536 }
}
```

The top-level fields (`font`, `glyphs`, `kerning`) are the human-friendly editing
interface. The `tables` object retains parsed originals and opaque payloads.
Expansion preserves, rebuilds, removes, or rejects each domain according to
the edits and supported dependencies; it is not a universal lossless override
of simplified fields.

For a binary SFNT face (including decoded WOFF/WOFF2 and collection faces),
export compares resolved tables against a private snapshot. Unchanged tables
can reuse their original bytes. Editing a glyph, for example, can require new
`glyf` bytes, `loca` offsets and a matching `head` format. Export still writes
the directory and checksums, enforces record ordering and applies container
rules. This is not a promise of byte-identical files.

Direct export does not re-sign a font. An existing `DSIG` may no longer be
valid; preflight blocks export while that table is present. WOFF2 output
removes it. Use [the JSON contract](./authoring-json.md) for persisted edits.

## Working with glyph outlines

`FontFlux.open()` produces simplified glyph data with decoded outline contours
ready for inspection and editing. For a complete guide to creating glyphs from
scratch, see [Creating Glyphs](./creating-glyphs.md).

### TrueType glyphs (TTF)

TrueType glyphs use **quadratic Bézier** curves. Each contour is an array of
points:

```json
{ "x": 200, "y": 500, "onCurve": true }
```

- `onCurve: true` — an on-curve point (line endpoint or curve anchor).
- `onCurve: false` — a quadratic off-curve control point.
- Consecutive off-curve points have an implied on-curve midpoint between them.

### CFF glyphs (OTF)

CFF glyphs use **cubic Bézier** curves. The raw table stores opaque Type 2
charstring byte arrays. Font Flux interprets these into contour commands:

```json
{ "type": "M", "x": 100, "y": 700 }
{ "type": "L", "x": 400, "y": 700 }
{ "type": "C", "x1": 400, "y1": 500, "x2": 200, "y2": 300, "x": 100, "y": 300 }
```

- `M` — moveTo (start of contour)
- `L` — lineTo
- `C` — cubic curveTo with two control points (`x1,y1`, `x2,y2`) and an endpoint (`x,y`)

Each simplified CFF glyph includes:

- `contours` — decoded cubic Bézier commands (as above)
- `charString` — the raw charstring byte array (for lossless round-tripping)
- `charStringDisassembly` — human-readable text of the imported CFF1 program,
  computed on first read (including JSON serialization). Editing `charString`
  does not refresh this field; use `FontFlux.disassembleCharString()` for the current bytes.

Use `FontFlux.interpretCharString()` and `FontFlux.disassembleCharString()` for
manual charstring work at the table level.

### SVG path conversion

Font Flux provides read/write conversion between glyph contours and SVG path `d`
strings. This is useful for visual editing, round-trip glyph modification, and
interop with SVG-based tools.

```js
import { FontFlux } from 'font-flux-js';

// Read: contours → SVG path string
const d = FontFlux.contoursToSVG(glyph.contours);
// d = "M100 700 L400 700 C400 500 200 300 100 300 Z"

// Write: SVG path string → contours
const cffContours = FontFlux.svgToContours(d, 'cff'); // cubic commands
const ttfContours = FontFlux.svgToContours(d, 'truetype'); // quadratic points
```

Coordinates are kept in font-space (Y-up). To render in SVG (Y-down), apply
`transform="scale(1,-1)"` on the SVG element.

## Workflow recommendation

1. Start from `FontFlux.open()` output when possible.
2. Edit via instance properties and methods (`.info`, `.glyphs`, `.addGlyph()`,
   etc.) for common changes.
3. Edit `.tables` directly for low-level or table-specific changes.
4. Run `.validate()` to check for structural issues.
5. Only call `.export()` when `report.valid === true`.
