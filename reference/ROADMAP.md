# Preserve what the user did not edit

**Start with E01.** The 14 defects reproduced at `56df983` (2.10.5) have
regressions in 2.11.0. Future release labels are suggestions, not commitments.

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

- [ ] **E01 - First-export suite (2.12).** Grow the regressions above into a
  matrix of operations and containers. Compare mappings, names, metrics, flags,
  shared graphs, opaque payloads and independently shaped results. Sample axes
  individually and at interior points. Keep [double round trips](../test/roundtrip-all-samples-double.test.js)
  as a separate stability check. Add standalone OTS coverage alongside browsers.
- [ ] **E02 - Preservation-first export (2.12).** Use E01 to introduce decisions
  per table: preserve, rebuild, derive or reject. Respect direct edits, explicit
  clears, raw overrides, signatures and container rules. Reuse [repair verification](../src/validate/repair-containers.js)
  where applicable. Extract domains from `expand.js` only as they change.
- [ ] **E03 - Bulk edits (2.13).** Remeasure `addKerning` now that it indexes
  pairs once per call. Doubling 8k to 16k pairs took ~304 to ~1,198 ms at
  baseline. Profile numeric ID resolution, glyph insertion, CFF strings,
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
