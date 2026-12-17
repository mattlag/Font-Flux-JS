# Preserve what the user did not edit

**Next: agree on the scope of [F02 - dependency-aware subsetting](#feature-candidates).** All five [demo phases](#demo-app) are complete.
The 14 defects reproduced at `56df983` (2.10.5) have regressions in 2.11.0.

**Done means:** add a failing regression, fix the cause, verify the first emitted
font against the original or intended edit, and cover an unaffected case. Update
relevant docs, declarations and schema if contracts change. Check off the ID with
a link to the regression. Keep the queue short; don't append session logs.

## Correctness regressions (2.11.0)

Fixtures live in [test/sample fonts](../test/sample%20fonts/). For imported fonts
start with `FontFlux.open(bytes)`, then test no edits, a family rename and JSON
restoration where relevant. Keep the original bytes as the baseline. Use
[HarfBuzz consumer checks](../scripts/verify-consumers.mjs) for actual paths and
positions, not just library reimports. If an edit cannot preserve dependencies,
reject it explicitly before returning bytes.

- [x] **R01** [Preserve `avar` v2 bytes and weight-dependent paths](../test/variable-metrics.test.js); reject unsupported mapping edits.
- [x] **R02** [Retain shared COLR v1 data and reject dangling paints](../test/color.test.js).
- [x] **R03** [Keep CFF2 `post` names](../test/ots-compliance.test.js); only CFF1 requires 3.0.
- [x] **R04** [Preserve CFF2 bounds, extents and cap height](../test/ots-compliance.test.js).
- [x] **R05** [Apply flat exceptions instead of adding class kerning](../test/kerning-pipeline.test.js), including zero and removal.
- [x] **R06** [Keep imported coverage and line metrics](../test/variable-metrics.test.js) and [respect explicit zero values](../test/font-flux.test.js).
- [x] **R07** [Retain per-glyph overlap flags through JSON](../test/variable-metrics.test.js) and [after repair](../test/repair-extensions.test.js).
- [x] **R08** [Isolate `.notdef` geometry in new fonts](../test/font-flux.test.js).
- [x] **R09** [Split Unicode aliases and reject conflicting mappings](../test/font-flux.test.js).
- [x] **R10** [Resolve kerning names, numeric code points and hex IDs consistently](../test/kerning-pipeline.test.js).
- [x] **R11** [Remove pairs from GPOS and retained legacy kerning](../test/kerning-pipeline.test.js) without overwriting unrelated values.
- [x] **R12** [Accept original preflight bytes without options](../test/quality-worker-preflight.test.js).
- [x] **R13** [Initialize implicit WOFF2 output in workers after JSON restoration](../test/quality-worker-preflight.test.js).
- [x] **R14** [Reject combined WOFF/WOFF2 collections](../test/font-flux.test.js); [keep split faces and TTC](../test/woff/cross-format.test.js).

## Engineering work

- [x] **E01 - First-export suite (2.11.1).** The [consumer matrix](../scripts/verify-consumers.mjs)
  checks 96 first exports against original bytes, with per-axis HarfBuzz samples,
  browsers and standalone OTS in CI. See [verification](../docs/index.md#verification).
  Keep [double round trips](../test/roundtrip-all-samples-double.test.js) separate.
- [x] **E02 - Preservation-first export (2.11.2).** [Native payload selection](../src/table_preservation.js)
  runs after [edit reconciliation](../src/expand.js). The matrix checks untouched
  bytes; [regressions](../test/font-flux.test.js) cover JSON, explicit clears,
  raw dependencies and [preflight parity](../test/quality-worker-preflight.test.js).
- [x] **E03 - Bulk edits (2.11.3).** [Glyph](../test/font-flux.test.js) and
  [color](../test/color.test.js) batches use per-call indexes. The [benchmark](../scripts/benchmark-bulk.mjs)
  covers named and numeric kerning, insertion, COLR merging, CFF strings and
  indirect cmap segments. Never cache across calls: the arrays are live.
- [x] **E04 - Responsive preflight (2.11.4).** [Worker preflight](../test/quality-worker-preflight.test.js)
  fingerprints off-thread and checks live data against the call-time snapshot.
  Both paths [serialize the resolved candidate once](../src/validate/quality.js).
  The [Inter benchmark](../scripts/verify-quality-workers.mjs) separates caller delay from total time.
- [x] **E05 - Large fonts (2.11.5).** [CFF disassembly](../test/otf/charstring_interpreter.test.js)
  is lazy; internal CFF byte views keep public arrays intact. [Composite geometry](../test/composite-authoring.test.js)
  is reused within a single operation. [Benchmarks](../scripts/verify-large-font.mjs)
  measure CJK faces and shared TrueType components separately.

## Demo app

Run `npm run test:demo` in Chromium and Firefox. Test downloaded bytes, not just the displayed result.

- [x] **DEMO-01 - Preservation and metadata (2.11.6).** Keep native instances separate from UI state. [Browser regressions](../scripts/verify-demo-quality.mjs) cover unchanged and renamed exports, localized names, intermediate weights, cancel/no-op edits and authored CFF.
- [x] **DEMO-02 - Responsive document management (2.11.7).** [Browser checks](../scripts/verify-demo-quality.mjs) cover bounded project serialization, stale inputs, lazy CFF disassembly, asynchronous badge inspection, cache reuse and on-demand collection faces.
- [x] **DEMO-03 - Accurate previews (2.11.8).** [Browser checks](../scripts/verify-demo.mjs) cover paged glyphs, aliases, composite outlines and ligatures, CFF2 data and effective kerning exceptions.
- [x] **DEMO-04 - Safer subsetting (2.11.9).** One removal plan counts mappings and glyphs separately. [Transaction tests](../test/demo-subset.test.js) and [browser checks](../scripts/verify-demo.mjs) cover surviving aliases, unencoded glyphs, rejected dependencies and downloads. Dependency-aware subsetting remains F02.
- [x] **DEMO-05 - Editing and usability (2.11.10).** [Browser checks](../scripts/verify-demo-quality.mjs) cover five additional name fields, per-face editing and indexed table pages. [Subset undo](../scripts/verify-demo.mjs) restores the preview and export. Info explains preservation and verification limits.

## Feature candidates

These are proposals, not shipped APIs. Agree on scope before implementation.
IDs retain the original idea numbers; rows are ordered by priority.

| ID | Priority | Feature | Scope |
| --- | --- | --- | --- |
| F02 | Very high | Dependency-aware subsetting | Keep selected characters and dependencies from composites, layout, color and variation selectors. Preview why glyphs are retained and report unsupported dependencies. |
| F03 | High | Metadata-only editing | Start with metadata without decoding outlines. Automatically switch to full editing when an action requires it, preserving prior edits without a manual reload or mode change. |
| F06 | High | Selective loading | Extend E05 to decode tables and glyphs on demand. Consider sharing this machinery with F03. |
| F05 | Medium-high | Variable font instancing | Generate a static font at selected axis coordinates. Compare outlines, metrics and layout with the original at those coordinates. |
| F01 | Medium | Support for comparison apps | FFJS works on one font at a time. Keep comparison in the application layer. Review [FontDiff](https://github.com/mattlag/FontDiff) for single-font data or helpers FFJS could expose to make comparisons easier. |
| F04 | Medium | Transactions | Validate a detached group of edits, then commit or discard the entire group. |
| F08 | Medium | Optimization profiles | Preview file-size savings and potential changes to font behavior before applying optimizations. |
| F10 | Medium | Command-line interface | Expose inspection, validation, conversion and repair with machine-readable results. |
| F07 | Low | Outline geometry tools | Callers can already edit raw glyph outlines. Native helpers for bounds, area, transforms, contour reversal and decomposition are lower priority. |
| F09 | Low | Optional shaping integration | Inspect positioned glyph runs and advances without adding a mandatory runtime dependency. |
