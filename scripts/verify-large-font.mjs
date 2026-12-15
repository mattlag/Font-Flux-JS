import * as hb from 'harfbuzzjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { FontFlux } from '../src/font_flux.js';

const file = resolve(
	import.meta.dirname,
	'../test/sample fonts/NotoSerifCJK-Regular-otc-online-test.ttc',
);
const faceIndex = process.argv[2];
if (faceIndex === '--composites') {
	// The CJK collection is CID CFF. Exercise TrueType geometry separately.
	const font = FontFlux.create({ family: 'Shared composites' });
	font.addGlyph({
		name: 'base', advanceWidth: 600,
		contours: [Array.from({ length: 64 }, (_, i) => ({
			x: i * 4, y: i % 2 ? 400 : 0, onCurve: true,
		}))],
	});
	let glyphName = 'base';
	for (let i = 0; i < 12; i++) {
		const name = `nested${i}`;
		font.addGlyph({ name, advanceWidth: 600, components: [{ glyphName, dx: 1, dy: 2 }] });
		glyphName = name;
	}
	font.addGlyph(Array.from({ length: 8192 }, (_, i) => ({
		name: `variant${i}`, advanceWidth: 600, components: [{ glyphName, dx: i % 100, dy: 0 }],
	})));
	const exported = font.export({ format: 'ttf' });
	const timings = [];
	for (let run = 0; run < 5; run++) {
		const started = performance.now();
		const repeated = font.export({ format: 'ttf' });
		timings.push(performance.now() - started);
		assert.deepEqual(repeated, exported);
	}
	const medianExportMs = Math.round(timings.sort((a, b) => a - b)[2]);
	const peakRssMiB = Math.round(process.resourceUsage().maxRSS / 1024);
	const reopened = FontFlux.open(exported);
	for (const i of [0, 1234, 8191]) {
		const name = `variant${i}`;
		assert.deepEqual(reopened.getGlyphContours(name), font.getGlyphContours(name));
		const raw = reopened.tables.glyf.glyphs[reopened.glyphs.findIndex((g) => g.name === name)];
		assert.deepEqual([raw.xMin, raw.yMin, raw.xMax, raw.yMax], [12 + i % 100, 24, 264 + i % 100, 424]);
	}
	console.log(JSON.stringify({ composites: 8192, medianExportMs, peakRssMiB }));
} else if (faceIndex === undefined) {
	const bytes = await readFile(file);
	const count = bytes.readUInt32BE(8);
	for (let index = 0; index < count; index++) {
		const output = execFileSync(
			process.execPath,
			['--max-old-space-size=3072', import.meta.filename, String(index)],
			{ timeout: 180000, encoding: 'utf8', maxBuffer: 1024 * 1024 },
		);
		process.stdout.write(output);
	}
} else {
	const bytes = await readFile(file);
	const started = performance.now();
	const font = FontFlux.open(bytes, { faceIndex: Number(faceIndex) });
	const opened = performance.now();
	const openPeakRssMiB = Math.round(process.resourceUsage().maxRSS / 1024);
	font.info.familyName += ' Large Consumer';
	const exported = font.export({ format: 'sfnt' });
	const written = performance.now();
	const shape = (data, index) => {
		const face = new hb.Face(new hb.Blob(data), index);
		const buffer = new hb.Buffer();
		buffer.addText('\u65e5\u672c\u8a9e\u4e2d\u6587AVATAR');
		buffer.guessSegmentProperties();
		hb.shape(new hb.Font(face), buffer);
		return {
			infos: buffer.getGlyphInfos(),
			positions: buffer.getGlyphPositions(),
		};
	};
	const original = bytes.buffer.slice(
		bytes.byteOffset,
		bytes.byteOffset + bytes.byteLength,
	);
	assert.deepEqual(shape(exported, 0), shape(original, Number(faceIndex)));
	const originalFont = new hb.Font(
		new hb.Face(new hb.Blob(original), Number(faceIndex)),
	);
	const exportedFont = new hb.Font(new hb.Face(new hb.Blob(exported)));
	const glyphIds = new Set(
		Array.from('\u65e5\u672c\u8a9e\u4e2d\u6587AVATAR', (character) =>
			originalFont.nominalGlyph(character.codePointAt(0)),
		),
	);
	const dictionaries = new Set();
	for (const [index, dictionary] of font.tables[
		'CFF '
	].fonts[0].fdSelect.entries()) {
		if (!dictionaries.has(dictionary)) glyphIds.add(index);
		dictionaries.add(dictionary);
	}
	for (const glyphId of glyphIds)
		assert.equal(
			exportedFont.glyphToPath(glyphId),
			originalFont.glyphToPath(glyphId),
			`CID glyph ${glyphId} outline changed`,
		);
	console.log(
		JSON.stringify({
			faceIndex: Number(faceIndex),
			glyphs: font.glyphCount,
			outputBytes: exported.byteLength,
			openMs: Math.round(opened - started),
			openPeakRssMiB,
			exportMs: Math.round(written - opened),
			elapsedMs: Math.round(performance.now() - started),
			peakRssMiB: Math.round(process.resourceUsage().maxRSS / 1024),
		}),
	);
}
