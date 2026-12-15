import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolveExportSource } from '../src/export.js';
import { FontFlux } from '../src/font_flux.js';
import { buildGlyphToUnicodeMap, extractColorGlyphs } from '../src/simplify.js';

const cff = await readFile(new URL('../test/sample%20fonts/oblegg.otf', import.meta.url));

// Time the operation, not fixture creation. Medians are for local comparisons,
// not CI thresholds: garbage collection and system load affect absolute times.
function measure(label, size, prepare) {
	const samples = [];
	for (let i = 0; i < 6; i++) {
		const run = prepare();
		const start = performance.now();
		const count = run();
		const elapsed = performance.now() - start;
		assert.equal(count, size, label);
		if (i) samples.push(elapsed);
	}
	console.log(`${label}\t${size}\t${samples.sort((a, b) => a - b)[2].toFixed(2)} ms`);
}

for (const size of [8000, 16000]) {
	const glyphs = Array.from({ length: size }, (_, i) => ({
		name: `bulk${i}`, unicode: 0x10000 + i, advanceWidth: 500,
	}));
	for (const field of ['name', 'unicode']) {
		const pairs = glyphs.map((g) => ({ left: g[field], right: g[field], value: -10 }));
		measure(`kerning/${field}`, size, () => {
			const font = FontFlux.create();
			font.glyphs.push(...glyphs);
			return () => {
				font.addKerning(pairs);
				assert.equal(font.kerning.at(-1).left, glyphs.at(-1).name);
				return font.kerning.length;
			};
		});
	}
	measure('glyph insertion', size, () => {
		const font = FontFlux.create();
		const initial = font.glyphCount;
		return () => {
			font.addGlyph(glyphs);
			return font.glyphCount - initial;
		};
	});
	const colors = glyphs.map(({ name }) => ({ name, paint: { format: 2, paletteIndex: 0, alpha: 1 } }));
	measure('color insertion', size, () => {
		const font = FontFlux.create();
		return () => {
			font.addColorGlyph(colors);
			return font.colorGlyphs.length;
		};
	});
	const COLR = {
		baseGlyphRecords: glyphs.map((_, glyphID) => ({ glyphID, firstLayerIndex: 0, numLayers: 0 })),
		baseGlyphPaintRecords: colors.map(({ paint }, glyphID) => ({ glyphID, paint })),
	};
	measure('COLR merge', size, () => () => extractColorGlyphs({ COLR }, glyphs).length);
	measure('CFF append + resolve', size, () => {
		const font = FontFlux.open(cff);
		const initial = font.glyphCount;
		font.glyphs.push(...glyphs.map((g) => ({ ...g, charString: [14] })));
		return () => resolveExportSource(font.data).tables['CFF '].fonts[0].charset.length + 1 - initial;
	});
	// Two indirect mappings per segment, within the format 4 length limit.
	const count = size / 4;
	const segments = Array.from({ length: count }, (_, i) => ({
		startCode: i * 3, endCode: i * 3 + 1, idDelta: 0, idRangeOffset: 2 * (count + i),
	}));
	const glyphIdArray = Array.from({ length: count * 2 }, (_, i) => i + 1);
	const cmap = { subtables: [{ format: 4, segments, glyphIdArray }] };
	measure('cmap mappings', glyphIdArray.length, () => () => buildGlyphToUnicodeMap(cmap).size);
}
