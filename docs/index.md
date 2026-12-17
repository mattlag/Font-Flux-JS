# Font Flux JS Documentation

Convert fonts to JSON, make edits, then convert them back!

Font Flux JS parses OpenType/TrueType font binaries into editable JSON and exports fonts from imported or authored data. Supported tables have structured codecs; some complex subtables, instruction programs, images, and unknown tables remain byte payloads. Parsing a table does not imply that every field has a simplified authoring API.

Font Flux JS is part of the Glyphr Studio family. Any questions or feedback? We'd love to hear from you: mail@glyphrstudio.com

Version **{{ $params.version }}** — Generated {{ $params.buildDate }}.

## Get Started

Learn the basics of Font Flux JS and how to create fonts from scratch.

- [Default Technology](./default-technology.md) — What format decisions Font Flux makes for you, and why.
- [Creating Fonts](./creating-fonts.md) — Create a new font, set metadata, add glyphs, and export.
- [Authoring JSON From Scratch](./authoring-json.md) — Hand-write a complete font JSON document, no class API required.
- [Validation](./validation.md) — Check for structural issues in JSON before exporting.
- [Diagnostics](./diagnostics.md) — Inspect a binary font file for spec violations and corruption.
- [Font Quality](./font-quality.md) — Plan explicit repairs, verify candidates, and preflight actual export bytes.

## Workflow Support

Preservation means retaining untouched font semantics, not identical table offsets or binary encoding. Unknown payload bytes are retained; checksums are recalculated from emitted bytes. Export does not silently strip unsupported dependencies to make an edit succeed.

| Domain                                | Parse / Preserve Unchanged                                             | Simplified Edit / Author                                                  | Conversion / Limits                                                                                        |
| ------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Static TrueType outlines              | Points, components, instructions                                       | Simple glyphs and named composites; recursive bounds/maxp                 | Static TT/CFF conversion; point topology changes with retained hints are guarded                           |
| CFF1                                  | Programs, private dictionaries, global/local subroutines, CID FDSelect | Non-CID contours; unchanged CID geometry and metadata                     | Edited CID outlines/topology are guarded; edited CFF contours replace their compiled program               |
| CFF2                                  | Programs, private blend entries, `post` names and geometry metrics     | Metadata and metrics, not a simplified outline compiler                   | Outline edits and incompatible variation-axis changes reject                                               |
| cmap                                  | Unicode, legacy encodings, variation selectors retained when unchanged | Unicode mapping edits retain UVS and non-Unicode subtables                | Glyph reorder with unsupported cmap encodings rejects                                                      |
| GPOS                                  | Original lookups, flags, Device/VariationIndex values                  | Pair/class authoring; unambiguous existing flat advances patched in place | Ambiguous shared, variable, or class reconstruction rejects; mark/cursive authoring remains raw-table work |
| GSUB                                  | Original unchanged structure and ordering                              | Single, multiple, alternate, ligature, reverse, contextual helpers        | Rebuilding edited complex raw/simplified combinations is not a blanket lossless guarantee                  |
| COLR / CPAL                           | Original unchanged color structures and palette metadata               | Layers, paint graphs, palettes                                            | Complex raw color edits require table-level knowledge                                                      |
| Variations                            | Axis metadata, variation stores, complete `avar` v2, outline programs | Axes, instances, v1 mapping, styles, metric metadata                      | `avar` v2 mapping edits reject; no general outline-delta compiler or arbitrary glyph/axis remapper          |
| MATH / JSTF / MERG, bitmap/image data | Structured headers and retained payloads where implemented             | Raw escape hatches                                                        | No complete simplified authoring API                                                                       |

Glyph deletion/reordering rebinds imported composite references, GDEF classes/mark sets, GSUB single/multiple/alternate/ligature substitutions, GPOS single/pair positioning (including supported extension lookups), and COLR v0 base/layer references. Contextual layout, COLR v1 topology, variation, opaque, and other unsupported dependencies reject rather than silently retaining stale IDs. Appending glyphs is supported only when existing references stay valid. Removing a referenced glyph reports a dangling-reference error. This is not a general-purpose subsetter. Direct edits through live properties are checked at validation/export time too.

Supported imported GSUB edits patch the original lookup index and preserve unrelated features and raw lookups. Shared/contextual targets and ambiguous multi-subtable edits reject. WOFF2 export sets the required `head.flags` bit 11 and removes DSIG as required by that container; the source font is not mutated.

Explicit empty arrays clear their corresponding simplified data rather than falling back to stored originals; separately retained classes or raw lookups are not implicitly cleared by emptying only the flat array. `clearKerning()` clears flat/class and legacy kerning without deleting unrelated positioning. `clearSubstitutions()` clears simplified and retained raw substitution lookups. Ambiguous imported layout edits can reject rather than discard unrelated data. Removing variable axes may reject if retained variation data depends on them.

Mutators and live-array edits do not perform a complete dependency check immediately. Call `validate()` before export; export also enforces the supported dependency rules. Validation is observational and does not repair the live source object.

## Verification

`npm test` runs codec and public-workflow regressions, including double round trips and production-bundled worker tests. Install Chromium and Firefox with `npx playwright install chromium firefox` before running the tests or consumer checks. On Linux CI, use `npx playwright install --with-deps chromium firefox` for system dependencies too.

`npm run test:consumers` builds the library, checks declarations and schema, and compares each **first export** against the original. The matrix covers eight fonts, four operations (no edits, family rename, validation, JSON restoration) and three outputs (SFNT, WOFF, WOFF2). It decodes wrappers without re-exporting the font. For binary imports it compares untouched table payloads byte for byte, accounting for `head.checksumAdjustment`, WOFF2 flags and signature removal. All cases check Unicode mappings, names, metrics, flags, shared color graphs and opaque payloads. JSON restoration can change binary packing.

HarfBuzz compares glyph sequences, positions and paths at combined minimum/default/maximum coordinates and at endpoints and interior points of each axis independently. Chromium and Firefox load the actual outputs and check nonblank rendering and advance widths, not pixel identity. Separate cases cover authored glyph edits, additions, removals, clears, collection faces and standalone CFF.

Push, PR and release CI also run standalone [OpenType Sanitizer](https://github.com/khaledhosny/ots) on the originals and all 96 matrix outputs. To reproduce this locally, use a Python environment with `python` on `PATH`:

```sh
python -m pip install --only-binary=:all: opentype-sanitizer==9.2.0
npm run test:consumers -- --ots
```

The `--ots` check requires successful sanitization and compares the tables retained by OTS against the sanitized original. OTS can drop tables, so this does not replace the checks on the actual emitted bytes. Without `--ots`, the local consumer check does not require Python.

`npm run test:large` tests the five-face Noto Serif CJK collection serially, using a 3 GiB V8 heap limit and a 180-second timeout per child. Each 65,535-glyph face passed metadata-export shaping and sampled outline comparisons, including every CID font dictionary. The 2.11.5 Windows run took about 9-29 seconds per face and peaked at 2,519-2,608 MiB RSS. Import and export timings are reported separately. Heap limits do not cap native process memory. Fixtures retain their existing provenance in the sample-font directory. This is sampled semantic coverage, not proof for every font or variation coordinate.

`npm run test:large -- --composites` separately measures the median of five warm exports of 8,192 TrueType variants sharing nested components. It checks repeatable bytes and samples reopened contours and bounds. Timings are observations, not CI thresholds.

Isolated package installation is **optional, not a release requirement**.
`npm run test:consumers -- --installed` explicitly opts into packing and installing
the package in a temporary project before running the same assertions. This
optional mode may need dependency-fetch access. The default does not claim
installation coverage; `--local` remains a compatible explicit spelling of it.

`npm run test:demo` starts a temporary demo server and checks transactional
subsetting, rejected dependencies, downloaded fonts, updated previews, and
collection-face switching in Chromium and Firefox. It compares unchanged and
renamed TTF and OTF downloads byte-for-byte with direct native exports, and
checks localized names, intermediate weights, edit cancellation and authored
CFF filenames. Preview checks cover pagination, Unicode aliases, composite
ligatures, zero-valued kerning exceptions and unchanged project downloads.
The suite checks desktop/mobile layout and canvas rendering, and writes screenshots to the system
temporary directory. Install both Playwright browsers with the command above
first. This also gates PR/push and release CI. The focused
`npm run test:demo -- --quality` run covers font-quality inspection, empty decision
forms, consent, exact report/download evidence, keyboard focus, transactional
commit/undo/revert and injected failure recovery.

The demo keeps the imported `FontFlux` instance for each face. Overview edits
change simplified metadata, including typographic and WWS family/subfamily
names and the variations PostScript name prefix. Select a value with a click
or the keyboard. Enter saves it; Escape cancels. Stored name records can be
replaced in those five fields, not deleted.

Tables shows stored data, not a prediction of the next export. Large arrays
show 100 rows per page, or 1,024 values for compact number and byte dumps.
Use **Index** to jump to a zero-based entry. Preflight reconciles edits and
preserves untouched native payloads where possible. JSON alone cannot restore
native packing.

**Undo last change** restores one step on the active face: a metadata edit,
subset, applied repair or checked export. Undoing a subset also restores the
previous browser preview. **Revert to original project** discards all edits on
that face. The status distinguishes ordinary edits from an applied, verified
repair or export; checking a candidate alone does not apply it.

For TTC/OTC files the demo opens the first readable face, then decodes other
faces when selected. Unvisited faces have numbered labels. Switching faces
keeps edits and undo history but can release an untouched face. The Diagnose
badge checks the active binary in a worker. Diagnose reuses matching inspection
results through a bounded, content-keyed cache, not as authorization for a
repair. The demo checks live project contents before applying changes and
downloading verified exports. Opening and inspecting a native CFF font does
not require reading every glyph's disassembly.

Preview searches the full glyph list by name, character or code point, including
secondary mappings. It resolves visible composites for display without
flattening the saved glyphs. For CFF2, select a glyph to inspect its CharString
bytes instead of a drawn outline. Kerning shows individual pairs and class
rules separately. A class example uses the first member on each side and
shows the effective adjustment, including any individual override of zero.

Subset counts Unicode mappings separately from glyphs. Removing a range
deletes only the selected mappings. If a glyph still has another mapping,
it stays in the font and the first surviving mapping becomes primary.
Unencoded glyphs and `.notdef` are not selected by range.

The demo validates and exports a detached subset candidate, loads its preview,
then commits the glyph changes. Failed validation, export, or preview loading
leaves the source unchanged. The demo does not automatically resolve dependencies:
for example, removing the last mapping of a required composite component can
cause the edit to be rejected.

PR CI runs the CJK checks in a dedicated job; release CI also blocks publication on consumer, CJK, unit, lint, library, demo, and documentation gates.

### Remaining Follow-up Work

The matrix is representative, not exhaustive. Shared dependency checks in mutators and allocation reductions such as lazy disassembly and fewer byte-array copies remain follow-up work. Advanced authoring features remain subject to the capability limits above.

## Font Features

Guides for adding specific font features to your fonts.

- [Creating Glyphs](./creating-glyphs.md) — Glyph metadata, outline formats, and SVG path conversion.
- [Creating Kerning](./creating-kerning.md) — Add pair-based kerning adjustments.
- [Creating Substitutions](./creating-substitutions.md) — Ligatures, alternates, small caps, and other GSUB rules.
- [Creating Color Fonts](./creating-color-fonts.md) — Palettes and color glyphs using COLR/CPAL.
- [Creating Variable Fonts](./creating-variables.md) — Axes, instances, axis mapping, axis styles, and metric variations.
- [Importing Legacy Formats](./importing-legacy-formats.md) — CFF, PFB, and PFA (PostScript Type 1) import.

## Reference

Low-level format details and table-by-table documentation.

- [API Reference](./api.md) — The `FontFlux` class and standalone utilities, with full argument documentation.
- [Creating an OTF](./creating-otf.md) — CFF-specific outline details and export options.
- [Creating a TTF](./creating-ttf.md) — TrueType-specific outline details and export options.
- [All Tables](./tables/index.md) — Table-by-table reference with JSON examples, notes, and pitfalls.

## API

The complete `FontFlux` class reference — every method, its arguments, and return values — lives on its own page: **[API Reference](./api.md)**.

The library's main entry point exports:

```js
import {
	FontFlux, // primary class — open / create / export
	initWoff2, // async WOFF2 initializer (call once before WOFF2 use)
	diagnoseFont, // standalone binary-font diagnostic (Scenario 1 input)
	fontFromJSON, // low-level JSON → simplified-data parser
	fontToJSON, // low-level simplified-data → JSON serializer
} from 'font-flux-js';
```

For most workflows you only need `FontFlux`; the standalone utilities are exposed for tooling and tests. See the full **[API Reference](./api.md)** for every method, its arguments, return values, the internal data structure, and glyph-outline details.
