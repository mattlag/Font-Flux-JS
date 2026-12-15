# Font Flux JS contributor guide

**Start with the [roadmap](ROADMAP.md).** Pick one open ID. For shipped behavior, see
the [support matrix](../docs/index.md#workflow-support), [API](../docs/api.md),
[authoring defaults](../docs/default-technology.md) and [quality contracts](../docs/font-quality.md).
The [quality backlog](../FONT-QUALITY-BACKLOG.md) records completed work, not the next queue.

## Trace an edit

1. [FontFlux](../src/font_flux.js) exposes live objects. [Import](../src/import.js)
   reads tables; [simplify](../src/simplify.js) projects them into editable fields
   alongside retained `tables` and `_header`. Use [the JSON helpers](../src/json.js)
   for exact integers and WOFF metadata.
2. [Export](../src/export.js) routes **both** imported and authored projects through
   [expand](../src/expand.js). Decide there what to preserve, rebuild, clear or
   reject. Raw `{ header, tables }` bypasses expansion. Test the public path too.
   An absent field and an explicit `[]` can mean different things. Mutator-only
   change tracking misses direct edits and restored JSON. [Private face snapshots](../src/table_preservation.js)
   match resolved tables to native payloads. They do not survive JSON; worker
   preflight restores them from the retained import, not a diagnostic baseline.
3. [Validation](../src/validate/validateJSON.js) must not repair the live project.
   [Preflight](../src/validate/quality.js) checks emitted bytes; neither a clean
   report nor a stable second export proves the first export preserved behavior.

## Codec checklist

- Check the [offline specs](../specs/README.md). Use big-endian [reader](../src/reader.js)
  and [writer](../src/writer.js) helpers. Tags are four bytes: `'CFF '`, `'cvt '`,
  `'SVG '`, `'OS/2'` (file `table_OS-2.js`).
- Check `tableParsers`, dependency order (`tableParseOrder`), `tableWriters` and
  [validation's table registry](../src/validate/tables.js) together. Import adds
  `_checksum`. On write, coordinated bytes take precedence over `_raw`, then the
  registered writer. Regenerate dependent offsets together, e.g. `glyf` -> `loca`
  -> `head.indexToLocFormat`; never copy offsets from an earlier encoding.
- CFF INDEX counts are 16-bit in CFF1 and 32-bit in CFF2. Local `Subrs` offsets
  are relative to their Private DICT. Preserve per-FD context in CID fonts.

## Verify the change

Run from the repo root, selecting the relevant tests. See [verification](../docs/index.md#verification)
for prerequisites and scope.

```sh
npm test -- test/variable-metrics.test.js
node scripts/benchmark-bulk.mjs
node scripts/verify-quality-workers.mjs --preflight
npm run test:consumers
npm run test:large
npm run test:large -- --composites
```

The first is an example. The bulk benchmark reports warm medians for two input
sizes, not CI thresholds. The preflight benchmark separates Inter's promise-return
delay from total time and checks direct-export parity. Use consumers for first-export, HarfBuzz and browser
checks; use large for CJK memory/performance or `--composites` for shared TrueType geometry. CI adds `-- --ots` to the consumer
command to compare standalone sanitizer acceptance and retained tables.
For diagnostic changes, regenerate the [inventory](../docs/check-inventory.md)
with `node scripts/generate-check-inventory.mjs` and verify with `--verify-baseline --check`.
