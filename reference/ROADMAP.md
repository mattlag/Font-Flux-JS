# Preserve what the user did not edit

Review baseline: `56df983` (2.10.5). **Start with R01**, or take an independent
quick fix in R08-R14. The release labels below are suggested groupings, not
commitments. The defects were reproduced at the baseline; recheck current HEAD.

**Done means:** add a failing regression, fix the cause, verify the first emitted
font against the original or intended edit, and cover an unaffected case. Update
relevant docs, declarations and schema if contracts change. Check off the ID with
a link to the regression. Keep the queue short; don't append session logs.

## Correctness

Fixtures live in [test/sample fonts](../test/sample%20fonts/). For imported fonts
start with `FontFlux.open(bytes)`, then test no edits, a family rename and JSON
restoration where relevant. Keep the original bytes as the baseline. Use
[HarfBuzz consumer checks](../scripts/verify-consumers.mjs) for actual paths and
positions, not just library reimports. If an edit cannot preserve dependencies,
reject it explicitly before returning bytes.

### First-export data loss and rendering (2.11)

- [ ] **R01 - Preserve `avar` v2.** `Amstelvar-avar2-online-test.ttf`: the table
  shrinks from 2,614 to 32 bytes even in a verified preflight. [Codec](../src/sfnt/table_avar.js)
  reads only segment maps; [expansion](../src/expand.js) can rebuild v1. Preserve
  the entire v2 payload until supported edits can rebuild it. In
  [variable metrics](../test/variable-metrics.test.js), compare original and first
  output table bytes. Shape `Test` at `wght` 100, 400 and 900 with other axes at
  default: match the original at each weight; all four paths must vary.
- [ ] **R02 - Keep COLR v1 references valid.** In `noto-cff2_colr_1-online-test.otf`,
  call `font.removeColorGlyph(font.colorGlyphs.at(-1).name)`. Validation passes
  but diagnosis goes from zero errors to 3,641 invalid layer ranges and 56,731
  missing paint references. `buildCOLRFromColorGlyphs` in [expand](../src/expand.js)
  discards shared layers, clips and variation structures. Preserve/rebind them or
  refuse the edit. Check surviving paints and v0 in [color tests](../test/color.test.js).
- [ ] **R03 - Distinguish CFF2 from CFF1.** `AdobeVFPrototype-online-test.otf`
  loses 312 names. Restrict the forced `post` 3.0 rule in [export](../src/export.js)
  and [diagnosis](../src/validate/diagnoseFont.js) to CFF1 per the [spec](../specs/opentype/post.html).
  Test both formats in [OTS compliance](../test/ots-compliance.test.js).
- [ ] **R04 - Preserve CFF2 geometry metrics.** Same sample: direct export turns
  `head` bounds `[-178,-250,1135,908]` into zeros. Missing projected contours do
  not mean empty outlines. Check `computeGlyphMetrics`, horizontal extents and
  cap height against the source. Keep the signature guard in preflight.
- [ ] **R05 - Honor kerning exceptions.** Author a class pair `[A,T] x [V,W]`
  at -50 and a flat `A/V` at -80. [Lookup](../src/kerning.js) reports -80 but
  `buildKerningLookups` emits additive lookups: HarfBuzz sees -130. Assert -80
  for `AV` and -50 for `AW` in [kerning tests](../test/kerning-pipeline.test.js).
- [ ] **R06 - Separate defaults from imported metrics.** In [expand](../src/expand.js),
  preserve explicit values including zero. Check `OS/2.ulCodePageRange1` on
  `RobotoFlex-online-test.ttf` (536871327, not 1), Amstelvar typo ascender/gap
  (1500/420), `VVARTest-online-test.ttf` vertical ascender/descender (500/-500)
  and `oblegg.ttf` underline position (0). Test intentional edits and new fonts too.
- [ ] **R07 - Retain TrueType overlap flags.** Carry `overlapSimple` through
  [simplify](../src/simplify.js), JSON and `buildGlyfTable`. Compare flags by
  glyph, not just totals: Inter (`Inter_18pt-Regular.ttf`) loses 1,027 and
  Roboto Flex loses 422. Check a prior `tt.overlap-flag` repair survives export.

### Focused API fixes (2.10.6)

Start in [FontFlux](../src/font_flux.js) and [public API tests](../test/font-flux.test.js)
unless noted. Each item is independent of the broader export redesign.

- [ ] **R08 - Isolate `.notdef`.** Mutate a point in one new font. Neither an
  existing sibling nor a subsequently created font may change.
- [ ] **R09 - Respect Unicode aliases.** Add `space` with `unicodes: [32,160]`,
  then `nbsp` claiming 160. Both live and reopened fonts must map 32 to `space`
  and 160 to `nbsp`, with no duplicate owner. Check direct-array conflicts too.
- [ ] **R10 - Normalize kerning IDs.** Add `65/86` or `U+0041/U+0056` for `A/V`.
  Use consistent resolution for lookup, replacement, export and removal. Verify
  actual spacing; `resolveKerningPairs` currently skips non-name IDs.
- [ ] **R11 - Don't resurrect legacy pairs.** Export `AV` and `AW` with
  `_options.kerningFormat = 'gpos+kern'`, reopen, remove `AV` and export again.
  Reconcile retained `kern` in [expand](../src/expand.js). Check both tables,
  shaping and reopened pairs: `AW` survives, `AV` does not.
- [ ] **R12 - Optional baseline options.** On an authored font,
  `preflight({ originalSource: { bytes } })` throws reading `faceIndex` in
  [quality](../src/validate/quality.js). Match worker behavior with omitted
  options and retain explicit collection face selection.
- [ ] **R13 - Infer WOFF2 in workers.** Initialize WOFF2, open `oblegg.woff2`,
  restore via `fromJSON(font.toJSON())`, then call `preflightAsync()` without
  options. [Worker initialization](../src/validate/workflow-worker-runtime.js)
  must honor the default container just like explicit `format: 'woff2'`.
- [ ] **R14 - Reject combined web collections.** Two new fonts passed to
  `exportCollection` with `woff` or `woff2` return unreadable bytes. Reject
  before wrapping in [export](../src/export.js); align [types](../index.d.ts).
  Keep TTC/OTC and separate face exports working.

## Engineering work

- [ ] **E01 - First-export suite (2.12).** Grow the regressions above into a
  matrix of operations and containers. Compare mappings, names, metrics, flags,
  shared graphs, opaque payloads and independently shaped results. Sample axes
  individually and at interior points. Keep [double round trips](../test/roundtrip-all-samples-double.test.js)
  as a separate stability check. Add standalone OTS coverage alongside browsers.
- [ ] **E02 - Preservation-first export (2.12).** Use E01 to introduce decisions
  per table: preserve, rebuild, derive or reject. Respect direct edits, explicit
  clears, raw overrides, signatures and container rules. Reuse [repair verification](../src/validate/repair-containers.js)
  where applicable. Extract domains from `expand.js` only as they change.
- [ ] **E03 - Bulk edits (2.13).** Index pairs once per `addKerning` call;
  preserve order and last-write-wins. Doubling 8k to 16k pairs took ~304 to
  ~1,198 ms locally. Remeasure scaling, then profile glyph insertion, CFF strings,
  color lookups and indirect cmap segments before optimizing them.
- [ ] **E04 - Responsive preflight (2.13).** Inter blocked the caller for
  1.3 seconds before the promise returned. Measure that separately from total
  time. Reduce [snapshot copies](../src/validate/workflow-cache.js), move work
  off-thread and serialize the already-resolved candidate once. Retain cancellation,
  stale-input checks, detached validation and diagnosis of actual output.
- [ ] **E05 - Large fonts (2.13).** Benchmark lazy CFF disassembly, typed internal
  byte storage and reuse of composite geometry separately. Compare peak RSS and
  elapsed time using `npm run test:large`; keep public JSON and rendered output stable.

## Feature candidates

These are proposals, not shipped APIs. Agree on scope before implementation.

1. **Semantic font comparison:** expose E01's meaningful differences, separating
   intentional edits from collateral changes and ignoring binary layout noise.
2. **Dependency-aware subsetting:** preview retained glyphs and reasons across
   composites, layout, color and variation selectors. Report unsupported dependencies.
3. **Metadata-only editing:** use E02 to rename without interpreting every outline.
4. **Transactions:** validate a detached group of edits, then commit or discard atomically.
5. **Variable instancing:** after R01 and E01, compare static outputs to the original
   at selected coordinates, including metrics and layout.
6. **Selective loading:** build on E05 to defer tables and glyphs until accessed.
7. **Geometry tools:** bounds, area, transforms, contour reversal and decomposition.
8. **Optimization profiles:** show size savings and semantic costs before applying.
9. **Optional shaping integration:** inspect glyph runs and advances without adding
   a mandatory runtime dependency.
10. **CLI:** reuse inspection, comparison and conversion with machine-readable results.

For a larger 3.0 effort, consider subsetting, transactions and selective loading together.
