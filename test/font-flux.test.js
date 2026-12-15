/**
 * FontFlux class tests.
 *
 * Tests the v2 public API: FontFlux.create(), FontFlux.open(), instance methods,
 * and the reconciliation behavior (edits to simplified fields are honoured on export).
 */

import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import * as hb from 'harfbuzzjs';
import { describe, expect, it } from 'vitest';
import { FontFlux } from '../src/font_flux.js';

describe('editing independent projects', () => {
	it('applies a glyph batch in order, including alias splits and displaced names', () => {
		const batch = FontFlux.create();
		const sequential = FontFlux.create();
		const glyphs = [
			{ name: 'space', unicodes: [32, 160, 8192], advanceWidth: 250 },
			{ name: 'nbsp', unicode: 160, advanceWidth: 300 },
			{ name: 'A', unicode: 65, advanceWidth: 501 },
			{ name: 'A', unicode: 66, advanceWidth: 502 },
			{ name: 'uni0042', unicodes: [66, 65], advanceWidth: 503 },
			{ name: 'A', unicode: 67, advanceWidth: 504 },
			{ name: 'D', unicode: 68, advanceWidth: 505 },
			{ name: 'D', advanceWidth: 506 },
			{ name: 'E', unicode: 68, advanceWidth: 507, path: 'M0 0L100 0L0 100Z' },
		];
		const live = batch.glyphs;
		batch.addGlyph(glyphs);
		for (const glyph of glyphs) sequential.addGlyph(glyph);
		expect(batch.glyphs).toBe(live);
		expect(batch.glyphs).toEqual(sequential.glyphs);
		expect(batch.getGlyph(65)).toBe(batch.getGlyph(66));
		expect(batch.getGlyph(67).name).toBe('A');
		expect(batch.getGlyph('D').unicode).toBeUndefined();
		expect(batch.export()).toEqual(sequential.export());
	});

	it('reindexes live glyph aliases for new batches and mixed kerning identifiers', () => {
		const font = FontFlux.create();
		font.addGlyph([{ name: 'A', unicodes: [65, 97], advanceWidth: 600 },
			{ name: 'V', unicode: 86, advanceWidth: 500 }]);
		font.addKerning([{ left: 97, right: 'V', value: -1 }, { left: 'A', right: 86, value: -2 }]);
		expect(font.kerning).toEqual([{ left: 'A', right: 'V', value: -2 }]);
		font.getGlyph('A').unicodes.pop();
		font.addGlyph([{ name: 'a', unicode: 97, advanceWidth: 400 },
			{ name: 'a', unicode: 98, advanceWidth: 405 }]);
		font.kerning.push({ left: 97, right: 86, value: -3 });
		font.addKerning([{ left: '0x61', right: 'U+0056', value: -4 }]);
		expect(font.kerning.at(-1)).toEqual({ left: 'a', right: 'V', value: -4 });
		expect(font.kerning).toHaveLength(2);
		const reopened = FontFlux.open(font.export());
		expect(reopened.getGlyph(98).name).toBe('uni0062');
		expect(reopened.getKerning(97, 86)).toBe(-4);
	});

	it('isolates default outline points across existing and future fonts', () => {
		const a = FontFlux.create();
		const b = FontFlux.create();
		const point = a.glyphs[0].contours[0][0];
		const original = point.x;
		try {
			point.x++;
			expect(b.glyphs[0].contours[0][0].x).toBe(original);
			expect(FontFlux.create().glyphs[0].contours[0][0].x).toBe(original);
		} finally {
			point.x = original;
		}
	});

	it('splits a Unicode alias without losing the remaining mappings', () => {
		const font = FontFlux.create();
		font.addGlyph({ name: 'space', unicodes: [32, 160], advanceWidth: 200 });
		font.addGlyph({ name: 'nbsp', unicode: 160, advanceWidth: 420 });
		for (const f of [font, FontFlux.open(font.export())]) {
			expect(f.getGlyph(32).name).toBe('space');
			expect(f.getGlyph(160).name).toBe('nbsp');
		}
		font.getGlyph(32).unicodes = [32, 160];
		expect(font.validate().valid).toBe(false);
		expect(() => font.export()).toThrow(/Unicode/);
	});

	it('uses defaults only when metrics are absent and respects deliberate edits', () => {
		const font = FontFlux.open(FontFlux.create().export());
		expect(font.info.underlineThickness).toBeGreaterThan(0);
		font.info.underlineThickness = 0;
		font.info.ascender = 900;
		const output = FontFlux.open(font.export());
		expect(output.info.underlineThickness).toBe(0);
		expect(output.tables['OS/2'].sTypoAscender).toBe(900);
	});

	it('recomputes width aggregates after a direct advance edit', async () => {
		const font = FontFlux.open(await readFile(resolve('test/sample fonts/oblegg.ttf')));
		font.getGlyph('A').advanceWidth = 4000;
		const widths = font.glyphs.map((g) => g.advanceWidth).filter(Boolean);
		const output = FontFlux.open(font.export());
		expect(output.tables.hhea.advanceWidthMax).toBe(4000);
		expect(output.tables['OS/2'].xAvgCharWidth).toBe(
			Math.round(widths.reduce((sum, width) => sum + width, 0) / widths.length),
		);
	});
});

describe('simplified validation failures', () => {
	it.each([
		'maxInputBytes',
		'maxTableBytes',
		'maxTables',
		'maxGlyphs',
		'maxPoints',
	])('enforces configurable %s before excessive import work', (key) => {
		const bytes = FontFlux.create().export();
		expect(() => FontFlux.open(bytes, { [key]: 1 })).toThrow(new RegExp(key));
		expect(() => FontFlux.open(bytes, { [key]: Infinity })).toThrow(
			/Invalid import limit/,
		);
	});
	it('limits collection face counts before parsing faces', () => {
		const bytes = FontFlux.exportCollection([
			FontFlux.create(),
			FontFlux.create(),
		]);
		expect(() => FontFlux.openAll(bytes, { maxFonts: 1 })).toThrow(/maxFonts/);
	});
	it.each([
		'kerning',
		'kerningClasses',
		'substitutions',
		'axes',
		'instances',
		'colorGlyphs',
		'palettes',
	])('reports malformed %s arrays without throwing', (key) => {
		const font = FontFlux.create();
		font.data[key] = {};
		expect(font.validate().errors[0].code).toBe('ARRAY_SHAPE_INVALID');
		expect(() => font.export()).toThrow(/must be an array/);
	});
	it('rejects transforms outside the binary range and invalid instance coordinates', () => {
		const font = FontFlux.create();
		font.addGlyph({
			name: 'component',
			components: [{ glyphName: 'space', scale: 2 }],
		});
		font.addInstance({ name: 'Invalid', coordinates: { wght: 500 } });
		const codes = font.validate().errors.map((issue) => issue.code);
		expect(codes).toContain('COMPONENT_TRANSFORM_INVALID');
		expect(codes).toContain('INSTANCE_COORDINATES_INVALID');
	});
	it.each(['oblegg.ttf', 'oblegg.otf', 'AdobeVFPrototype-online-test.otf'])(
		'exports frozen imported data without mutation: %s',
		async (fileName) => {
			const font = FontFlux.open(
				await readFile(resolve(import.meta.dirname, 'sample fonts', fileName)),
			);
			font.info.familyName += ' Frozen';
			const freeze = (value, seen = new WeakSet()) => {
				if (!value || typeof value !== 'object' || seen.has(value)) return;
				seen.add(value);
				for (const child of Object.values(value)) freeze(child, seen);
				if (!ArrayBuffer.isView(value)) Object.freeze(value);
			};
			const before = font.toJSON();
			freeze(font.data);
			const exported = font.export();
			expect(font.toJSON()).toBe(before);
			expect(FontFlux.open(exported).info.familyName).toBe(
				font.info.familyName,
			);
		},
	);
	it('reports dangling references before silently dropping layout', () => {
		const font = FontFlux.create();
		font.data.kerning = [{ left: 'missing', right: 'space', value: -20 }];
		expect(
			font
				.validate()
				.errors.some((issue) => issue.code === 'GLYPH_REFERENCE_INVALID'),
		).toBe(true);
		expect(() => font.export()).toThrow(/Unknown glyph reference/);
	});
	it('opens one selected collection face without parsing other faces', () => {
		const buffer = FontFlux.exportCollection([
			FontFlux.create({ family: 'First Face' }),
			FontFlux.create({ family: 'Second Face' }),
		]);
		const view = new DataView(buffer);
		view.setUint32(12, 0xffffffff);
		expect(FontFlux.open(buffer, { faceIndex: 1 }).info.familyName).toBe(
			'Second Face',
		);
		expect(() => FontFlux.open(buffer, { faceIndex: 2 })).toThrow(/faceIndex/);
	});

	it('preserves metadata fields outside the editable projection', () => {
		const font = FontFlux.open(
			FontFlux.create({ family: 'Unowned Metadata' }).export(),
		);
		Object.assign(font.tables.head, {
			flags: 0x1234,
			fontRevision: 2.5,
			lowestRecPPEM: 12,
		});
		Object.assign(font.tables.hhea, {
			caretSlopeRise: 2,
			caretSlopeRun: 1,
			caretOffset: 30,
		});
		Object.assign(font.tables['OS/2'], {
			ySubscriptXSize: 333,
			ySuperscriptYOffset: 444,
			sFamilyClass: 512,
		});
		font.info.familyName = 'Metadata Renamed';
		const reopened = FontFlux.open(font.export());
		expect(reopened.tables.head).toMatchObject({
			flags: 0x1234,
			fontRevision: 2.5,
			lowestRecPPEM: 12,
		});
		expect(reopened.tables.hhea).toMatchObject({
			caretSlopeRise: 2,
			caretSlopeRun: 1,
			caretOffset: 30,
		});
		expect(reopened.tables['OS/2']).toMatchObject({
			ySubscriptXSize: 333,
			ySuperscriptYOffset: 444,
			sFamilyClass: 512,
		});
	});

	it.each([NaN, Infinity, -1, 65536, 1.5])(
		'rejects an invalid advanceWidth %s before serialization',
		(value) => {
			const font = FontFlux.create({ family: 'Invalid Metrics' });
			font.glyphs[0].advanceWidth = value;
			const report = font.validate();
			expect(report.valid).toBe(false);
			expect(
				report.errors.some((error) => error.path.includes('advanceWidth')),
			).toBe(true);
			expect(() => font.export()).toThrow(/advanceWidth/);
		},
	);

	it('reports resolver failures without throwing or mutating the input', () => {
		const font = FontFlux.create({ family: 'Invalid Components' });
		font.glyphs[0].components = [{ glyphName: '.notdef' }];
		const before = font.toJSON();
		expect(font.validate()).toMatchObject({
			valid: false,
			errors: [expect.objectContaining({ code: 'EXPORT_RESOLUTION_FAILED' })],
		});
		expect(font.toJSON()).toBe(before);
	});
});

const SAMPLES_DIR = resolve(import.meta.dirname, 'sample fonts');

// ============================================================================
//  FontFlux.create() — Scenario 2
// ============================================================================

describe('FontFlux.create()', () => {
	it('should create a minimal font with .notdef and space', () => {
		const font = FontFlux.create({ family: 'Test' });

		expect(font.info.familyName).toBe('Test');
		expect(font.info.styleName).toBe('Regular');
		expect(font.info.unitsPerEm).toBe(1000);
		expect(font.glyphCount).toBe(2);
		expect(font.glyphs[0].name).toBe('.notdef');
		expect(font.glyphs[1].name).toBe('space');
		expect(font.glyphs[1].unicode).toBe(32);
		expect(font.kerning).toEqual([]);
	});

	it('should accept custom metrics', () => {
		const font = FontFlux.create({
			family: 'Custom',
			style: 'Bold',
			unitsPerEm: 2048,
			ascender: 1800,
			descender: -500,
		});

		expect(font.info.familyName).toBe('Custom');
		expect(font.info.styleName).toBe('Bold');
		expect(font.info.unitsPerEm).toBe(2048);
		expect(font.info.ascender).toBe(1800);
		expect(font.info.descender).toBe(-500);
	});

	it('should produce a valid exportable font', () => {
		const font = FontFlux.create({ family: 'Exportable' });
		const buffer = font.export({ format: 'sfnt' });

		expect(buffer).toBeInstanceOf(ArrayBuffer);
		expect(buffer.byteLength).toBeGreaterThan(0);

		// Re-import should work
		const reimported = FontFlux.open(buffer);
		expect(reimported.info.familyName).toBe('Exportable');
		expect(reimported.glyphCount).toBe(2);
	});

	it('should use defaults when no options given', () => {
		const font = FontFlux.create();
		expect(font.info.familyName).toBe('Untitled');
		expect(font.info.unitsPerEm).toBe(1000);
	});
});

// ============================================================================
//  FontFlux.open() — Scenario 1
// ============================================================================

describe('FontFlux.open()', () => {
	it('should open a TTF file', async () => {
		const buffer = (await readFile(resolve(SAMPLES_DIR, 'oblegg.ttf'))).buffer;
		const font = FontFlux.open(buffer);

		expect(font.info.familyName).toBe('Oblegg');
		expect(font.glyphCount).toBeGreaterThan(0);
		expect(font.format).toBe('truetype');
	});

	it('should open an OTF file', async () => {
		const buffer = (await readFile(resolve(SAMPLES_DIR, 'oblegg.otf'))).buffer;
		const font = FontFlux.open(buffer);

		expect(font.info.familyName).toBe('Oblegg');
		expect(font.format).toBe('cff');
	});

	it('should throw on collection files', async () => {
		const buffer = (await readFile(resolve(SAMPLES_DIR, 'cambria-test.ttc')))
			.buffer;
		expect(() => FontFlux.open(buffer)).toThrow(/collection/i);
	});
});

// ============================================================================
//  FontFlux.openAll()
// ============================================================================

describe('FontFlux.openAll()', () => {
	it('should return array of FontFlux instances for TTC', async () => {
		const buffer = (await readFile(resolve(SAMPLES_DIR, 'cambria-test.ttc')))
			.buffer;
		const fonts = FontFlux.openAll(buffer);

		expect(fonts.length).toBeGreaterThan(1);
		expect(fonts[0]).toBeInstanceOf(FontFlux);
		expect(fonts[0].info.familyName).toBeTruthy();
	});

	it('should return single-element array for single font files', async () => {
		const buffer = (await readFile(resolve(SAMPLES_DIR, 'oblegg.ttf'))).buffer;
		const fonts = FontFlux.openAll(buffer);

		expect(fonts.length).toBe(1);
		expect(fonts[0]).toBeInstanceOf(FontFlux);
	});
});

// ============================================================================
//  Font Info
// ============================================================================

describe('Font info', () => {
	it('getInfo() returns the font metadata', () => {
		const font = FontFlux.create({ family: 'Info Test' });
		const info = font.getInfo();
		expect(info.familyName).toBe('Info Test');
		expect(info).toBe(font.info); // same reference
	});

	it('setInfo() merges partial updates', () => {
		const font = FontFlux.create({ family: 'Before' });
		font.setInfo({ familyName: 'After', weightClass: 700 });

		expect(font.info.familyName).toBe('After');
		expect(font.info.weightClass).toBe(700);
		expect(font.info.styleName).toBe('Regular'); // unchanged
	});
});

// ============================================================================
//  Glyphs
// ============================================================================

describe('Glyph operations', () => {
	it('listGlyphs() returns summary', () => {
		const font = FontFlux.create({ family: 'Test' });
		const list = font.listGlyphs();
		expect(list).toEqual([
			{ name: '.notdef', unicode: null, index: 0 },
			{ name: 'space', unicode: 32, index: 1 },
		]);
	});

	it('getGlyph() by name', () => {
		const font = FontFlux.create({ family: 'Test' });
		const g = font.getGlyph('.notdef');
		expect(g).toBeDefined();
		expect(g.name).toBe('.notdef');
	});

	it('getGlyph() by unicode', () => {
		const font = FontFlux.create({ family: 'Test' });
		expect(font.getGlyph(32)?.name).toBe('space');
	});

	it('hasGlyph() checks existence', () => {
		const font = FontFlux.create({ family: 'Test' });
		expect(font.hasGlyph('space')).toBe(true);
		expect(font.hasGlyph('A')).toBe(false);
	});

	it('addGlyph() appends new glyphs', () => {
		const font = FontFlux.create({ family: 'Test' });
		font.addGlyph({ name: 'A', unicode: 65, advanceWidth: 600 });

		expect(font.glyphCount).toBe(3);
		expect(font.getGlyph('A')?.advanceWidth).toBe(600);
	});

	it('addGlyph() replaces existing glyph by name', () => {
		const font = FontFlux.create({ family: 'Test' });
		font.addGlyph({ name: 'space', unicode: 32, advanceWidth: 999 });

		expect(font.glyphCount).toBe(2); // didn't add, replaced
		expect(font.getGlyph('space')?.advanceWidth).toBe(999);
	});

	it('removeGlyph() by name', () => {
		const font = FontFlux.create({ family: 'Test' });
		font.addGlyph({ name: 'A', unicode: 65, advanceWidth: 600 });
		font.addKerning({ left: 'A', right: 'space', value: -10 });

		expect(font.removeGlyph('A')).toBe(true);
		expect(font.glyphCount).toBe(2);
		expect(font.hasGlyph('A')).toBe(false);
		// Kerning referencing 'A' should be cleaned up
		expect(font.kerning.length).toBe(0);
	});

	it('removeGlyph() by unicode', () => {
		const font = FontFlux.create({ family: 'Test' });
		font.addGlyph({ name: 'A', unicode: 65, advanceWidth: 600 });

		expect(font.removeGlyph(65)).toBe(true);
		expect(font.hasGlyph('A')).toBe(false);
	});

	it('removeGlyph() returns false for non-existent glyph', () => {
		const font = FontFlux.create({ family: 'Test' });
		expect(font.removeGlyph('Z')).toBe(false);
	});
});

// ============================================================================
//  Kerning
// ============================================================================

describe('Kerning operations', () => {
	it('addKerning() with flat pair', () => {
		const font = FontFlux.create({ family: 'Test' });
		font.addGlyph({ name: 'A', unicode: 65, advanceWidth: 600 });
		font.addGlyph({ name: 'V', unicode: 86, advanceWidth: 600 });
		font.addKerning({ left: 'A', right: 'V', value: -80 });

		expect(font.kerning.length).toBe(1);
		expect(font.getKerning('A', 'V')).toBe(-80);
	});

	it('addKerning() deduplicates (last-write-wins)', () => {
		const font = FontFlux.create({ family: 'Test' });
		font.addGlyph({ name: 'A', unicode: 65, advanceWidth: 600 });
		font.addGlyph({ name: 'V', unicode: 86, advanceWidth: 600 });

		font.addKerning({ left: 'A', right: 'V', value: -80 });
		font.addKerning({ left: 'A', right: 'V', value: -100 });

		expect(font.kerning.length).toBe(1);
		expect(font.getKerning('A', 'V')).toBe(-100);
	});

	it('removeKerning() removes a pair', () => {
		const font = FontFlux.create({ family: 'Test' });
		font.addGlyph({ name: 'A', unicode: 65, advanceWidth: 600 });
		font.addGlyph({ name: 'V', unicode: 86, advanceWidth: 600 });
		font.addKerning({ left: 'A', right: 'V', value: -80 });

		expect(font.removeKerning('A', 'V')).toBe(true);
		expect(font.kerning.length).toBe(0);
	});

	it('clearKerning() removes all pairs', () => {
		const font = FontFlux.create({ family: 'Test' });
		font.addGlyph({ name: 'A', unicode: 65, advanceWidth: 600 });
		font.addGlyph({ name: 'V', unicode: 86, advanceWidth: 600 });
		font.addKerning({ left: 'A', right: 'V', value: -80 });

		font.clearKerning();
		expect(font.kerning.length).toBe(0);
	});
});

// ============================================================================
//  Critical: Reconciliation (edits honoured on export)
// ============================================================================

describe('Reconciliation: edits to imported fonts are honoured on export', () => {
	it('reuses the first matching CFF string ID and appends new names in order', async () => {
		const font = FontFlux.open(await readFile(resolve(SAMPLES_DIR, 'oblegg.otf')));
		const strings = font.tables['CFF '].strings;
		strings.push('reused', 'reused');
		const first = strings.indexOf('reused');
		font.addGlyph(['reused', 'extra'].map((name) => ({ name, advanceWidth: 450, charString: [14] })));
		const reopened = FontFlux.open(font.export());
		expect(reopened.tables['CFF '].fonts[0].charset.slice(-2)).toEqual([391 + first, 391 + strings.length]);
		expect(reopened.glyphs.slice(-2).map((glyph) => glyph.name)).toEqual(['reused', 'extra']);
	});

	function payload(bytes, tag) {
		const face = new hb.Face(new hb.Blob(new Uint8Array(bytes)));
		return face.referenceTable(tag)?.slice();
	}

	it('keeps untouched payloads on rename, including packed outlines and layout', async () => {
		const bytes = await readFile(resolve(SAMPLES_DIR, 'oblegg.ttf'));
		const font = FontFlux.open(bytes);
		const baseline = Uint8Array.from(bytes);
		bytes.fill(0);
		font.info.familyName = 'Only the family changed';
		const output = font.export();
		expect(FontFlux.open(output).info.familyName).toBe(font.info.familyName);
		for (const tag of ['glyf', 'loca', 'maxp', 'gasp', 'GPOS', 'GSUB', 'FFTM']) {
			const original = payload(baseline, tag);
			expect(original?.length, tag).toBeGreaterThan(0);
			expect(payload(output, tag), tag).toEqual(original);
		}
	});

	it('preserves parsed records after JSON and rebuilds only changed metrics', async () => {
		const bytes = await readFile(resolve(SAMPLES_DIR, 'SegUIVar-test.ttf'));
		const original = FontFlux.open(bytes);
		const font = FontFlux.fromJSON(original.toJSON(0));
		const reopened = FontFlux.open(font.export());
		expect(reopened.tables.name.names).toEqual(original.tables.name.names);
		expect(reopened.tables.hhea.numberOfHMetrics).toBe(original.tables.hhea.numberOfHMetrics);
		expect(reopened.tables.maxp).toEqual(original.tables.maxp);
		font.glyphs.at(-1).advanceWidth = 1789;
		expect(FontFlux.open(font.export()).glyphs.at(-1).advanceWidth).toBe(1789);
	}, 30000);

	it.each([
		['cour-test.ttf', ['post']],
		['mtextra.ttf', ['head']],
		['NotoColorEmoji-online-test.ttf', ['head', 'maxp', 'hhea', 'OS/2', 'vhea']],
	])('keeps values not represented by editable fields in %s', async (file, tags) => {
		const input = await readFile(resolve(SAMPLES_DIR, file));
		const font = FontFlux.open(input);
		font.info.familyName = 'Unchanged metrics';
		const output = font.export();
		for (const tag of tags) {
			const before = payload(input, tag);
			const after = payload(output, tag);
			if (tag === 'head') {
				before.fill(0, 8, 12);
				after.fill(0, 8, 12);
			}
			expect(after, tag).toEqual(before);
		}
	}, 30000);

	it('honors explicit byte overrides and never revives cleared hinting data', () => {
		const source = FontFlux.create();
		source.setHinting({ prep: [0xb0, 1, 0x21], fpgm: [0xb0, 2, 0x21] });
		const font = FontFlux.open(source.export());
		font.tables.prep = { _raw: [0xb0, 3, 0x21] };
		font.data.fpgm = [];
		const reopened = FontFlux.open(font.export());
		expect(reopened.data.prep).toEqual([0xb0, 3, 0x21]);
		expect(reopened.tables.fpgm).toBeUndefined();
	});

	it('rejects a partial opaque outline override instead of generating mismatched offsets', () => {
		const font = FontFlux.open(FontFlux.create().export());
		font.tables.loca = { _raw: [0, 0] };
		expect(font.validate().valid).toBe(false);
		expect(() => font.export()).toThrow(/glyf.*loca/);
	});

	it('derives long loca and compact metric counts for paired raw overrides', async () => {
		const input = await readFile(resolve(SAMPLES_DIR, 'SegUIVar-test.ttf'));
		const font = FontFlux.open(input);
		for (const tag of ['glyf', 'loca', 'hmtx'])
			font.tables[tag] = { _raw: Array.from(payload(input, tag)) };
		const reopened = FontFlux.open(font.export());
		expect(reopened.tables.head.indexToLocFormat).toBe(1);
		expect(reopened.tables.hhea.numberOfHMetrics).toBe(font.tables.hhea.numberOfHMetrics);
		expect(reopened.glyphs.at(-1).advanceWidth).toBe(font.glyphs.at(-1).advanceWidth);
		font.tables.loca._raw.pop();
		expect(() => font.export()).toThrow(/loca/);
	}, 30000);

	it('does not try to rebuild opaque layout or variation tables from their projections', async () => {
		const input = await readFile(resolve(SAMPLES_DIR, 'AdobeVFPrototype-online-test.otf'));
		const font = FontFlux.open(input);
		for (const tag of ['GPOS', 'GSUB', 'fvar'])
			font.tables[tag] = { _raw: Array.from(payload(input, tag)) };
		font.info.familyName = 'Opaque layout';
		const output = font.export();
		for (const tag of ['GPOS', 'GSUB', 'fvar'])
			expect(payload(output, tag)).toEqual(payload(input, tag));
	});

	it('familyName change survives export', async () => {
		const buffer = (await readFile(resolve(SAMPLES_DIR, 'oblegg.ttf'))).buffer;
		const font = FontFlux.open(buffer);

		font.setInfo({ familyName: 'Renamed Font' });

		const exported = font.export({ format: 'sfnt' });
		const reimported = FontFlux.open(exported);

		expect(reimported.info.familyName).toBe('Renamed Font');
	});

	it('adding a glyph survives export', async () => {
		const buffer = (await readFile(resolve(SAMPLES_DIR, 'oblegg.ttf'))).buffer;
		const font = FontFlux.open(buffer);
		const originalCount = font.glyphCount;

		font.addGlyph({
			name: 'testglyph',
			unicode: 0xe000,
			advanceWidth: 500,
			contours: [
				[
					{ x: 0, y: 0, onCurve: true },
					{ x: 500, y: 0, onCurve: true },
					{ x: 500, y: 700, onCurve: true },
					{ x: 0, y: 700, onCurve: true },
				],
			],
		});

		const exported = font.export({ format: 'sfnt' });
		const reimported = FontFlux.open(exported);

		expect(reimported.glyphCount).toBe(originalCount + 1);
		expect(reimported.hasGlyph('testglyph')).toBe(true);
	});

	it('rejects ambiguous kerning edits shared with required positioning', async () => {
		const buffer = (await readFile(resolve(SAMPLES_DIR, 'oblegg.ttf'))).buffer;
		const font = FontFlux.open(buffer);

		font.addKerning({ left: 'A', right: 'V', value: -999 });
		expect(() => font.export({ format: 'sfnt' })).toThrow(
			/shared.*positioning/,
		);
	});

	it('no-edit export preserves non-decomposed tables', async () => {
		const buffer = (await readFile(resolve(SAMPLES_DIR, 'oblegg.ttf'))).buffer;
		const font = FontFlux.open(buffer);
		const originalTableTags = Object.keys(font.tables || {}).sort();

		const exported = font.export({ format: 'sfnt' });
		const reimported = FontFlux.open(exported);
		const newTableTags = Object.keys(reimported.tables || {}).sort();

		// Non-decomposed tables should still be present
		for (const tag of originalTableTags) {
			// Some tables may be rebuilt differently, but they should exist
			expect(newTableTags).toContain(tag);
		}
	});

	// -- OTF / CFF reconciliation ----------------------------------------

	it('OTF familyName change survives export', async () => {
		const buffer = (await readFile(resolve(SAMPLES_DIR, 'oblegg.otf'))).buffer;
		const font = FontFlux.open(buffer);

		font.setInfo({ familyName: 'OTF Renamed' });

		const exported = font.export({ format: 'sfnt' });
		const reimported = FontFlux.open(exported);

		expect(reimported.info.familyName).toBe('OTF Renamed');
	});

	it('OTF adding a glyph survives export', async () => {
		const buffer = (await readFile(resolve(SAMPLES_DIR, 'oblegg.otf'))).buffer;
		const font = FontFlux.open(buffer);
		const originalCount = font.glyphCount;

		font.addGlyph({
			name: 'testglyph',
			unicode: 0xe000,
			advanceWidth: 500,
			format: 'cff',
			contours: [
				[
					{ type: 'M', x: 0, y: 0 },
					{ type: 'L', x: 500, y: 0 },
					{ type: 'L', x: 500, y: 700 },
					{ type: 'L', x: 0, y: 700 },
				],
			],
		});

		const exported = font.export({ format: 'sfnt' });
		const reimported = FontFlux.open(exported);

		expect(reimported.glyphCount).toBe(originalCount + 1);
		expect(reimported.hasGlyph('testglyph')).toBe(true);
	});

	it('OTF glyph removal rejects retained layout dependencies without remapping', async () => {
		const buffer = (await readFile(resolve(SAMPLES_DIR, 'oblegg.otf'))).buffer;
		const font = FontFlux.open(buffer);
		const originalCount = font.glyphCount;

		// Remove a glyph that exists
		const glyphName = font.glyphs[font.glyphCount - 1].name;
		font.removeGlyph(glyphName);

		expect(font.glyphCount).toBe(originalCount - 1);
		expect(() => font.export({ format: 'sfnt' })).toThrow(
			/reference remapping|Unknown glyph reference/,
		);
	});

	it('OTF glyph contour edit via charString replacement survives export', async () => {
		const buffer = (await readFile(resolve(SAMPLES_DIR, 'oblegg.otf'))).buffer;
		const font = FontFlux.open(buffer);

		// Replace glyph A with a simple rectangle charString compiled from contours
		const rectContours = [
			[
				{ type: 'M', x: 50, y: 0 },
				{ type: 'L', x: 550, y: 0 },
				{ type: 'L', x: 550, y: 700 },
				{ type: 'L', x: 50, y: 700 },
			],
		];
		const newCS = FontFlux.compileCharString(rectContours);

		const aGlyph = font.getGlyph('A');
		aGlyph.charString = newCS;
		aGlyph.contours = rectContours;

		const exported = font.export({ format: 'sfnt' });
		const reimported = FontFlux.open(exported);

		const aReimported = reimported.getGlyph('A');
		expect(aReimported).toBeDefined();
		// Contours should reflect the new rectangle, not the original A glyph
		expect(aReimported.contours).toBeDefined();
		expect(aReimported.contours.length).toBe(1); // single rectangle contour
	});

	it('OTF no-edit export preserves original CFF table', async () => {
		const buffer = (await readFile(resolve(SAMPLES_DIR, 'oblegg.otf'))).buffer;
		const font = FontFlux.open(buffer);

		// Export without any edits — should preserve original CFF
		const exported = font.export({ format: 'sfnt' });
		const reimported = FontFlux.open(exported);

		// All original glyphs should be present with the same charStrings
		expect(reimported.glyphCount).toBe(font.glyphCount);
		for (let i = 0; i < font.glyphCount; i++) {
			const orig = font.glyphs[i];
			const reim = reimported.glyphs[i];
			if (orig.charString) {
				expect(reim.charString).toBeDefined();
				expect(reim.charString.length).toBe(orig.charString.length);
			}
		}
	});

	// -- TTF glyph editing -----------------------------------------------

	it('TTF glyph contour edit survives export', async () => {
		const buffer = (await readFile(resolve(SAMPLES_DIR, 'oblegg.ttf'))).buffer;
		const font = FontFlux.open(buffer);

		// Edit glyph A contours to a simple rectangle
		const aGlyph = font.getGlyph('A');
		const newContours = [
			[
				{ x: 50, y: 0, onCurve: true },
				{ x: 550, y: 0, onCurve: true },
				{ x: 550, y: 700, onCurve: true },
				{ x: 50, y: 700, onCurve: true },
			],
		];
		aGlyph.contours = newContours;

		const exported = font.export({ format: 'sfnt' });
		const reimported = FontFlux.open(exported);

		const aReimported = reimported.getGlyph('A');
		expect(aReimported).toBeDefined();
		expect(aReimported.contours).toBeDefined();
		expect(aReimported.contours.length).toBe(1);
		expect(aReimported.contours[0].length).toBe(4);
		// Verify the coordinates match
		expect(aReimported.contours[0][0].x).toBe(50);
		expect(aReimported.contours[0][0].y).toBe(0);
	});

	it('TTF glyph removal rejects retained layout dependencies without remapping', async () => {
		const buffer = (await readFile(resolve(SAMPLES_DIR, 'oblegg.ttf'))).buffer;
		const font = FontFlux.open(buffer);
		const originalCount = font.glyphCount;

		const glyphName = font.glyphs[font.glyphCount - 1].name;
		font.removeGlyph(glyphName);

		expect(font.glyphCount).toBe(originalCount - 1);
		expect(() => font.export({ format: 'sfnt' })).toThrow(
			/reference remapping|Unknown glyph reference/,
		);
	});
});

// ============================================================================
//  JSON round-trip
// ============================================================================

describe('JSON serialization', () => {
	it('toJSON() and fromJSON() round-trip', () => {
		const font = FontFlux.create({ family: 'JSON Test' });
		font.addGlyph({ name: 'A', unicode: 65, advanceWidth: 600 });

		const json = font.toJSON();
		const restored = FontFlux.fromJSON(json);

		expect(restored.info.familyName).toBe('JSON Test');
		expect(restored.glyphCount).toBe(3);
		expect(restored.getGlyph('A')?.advanceWidth).toBe(600);
	});
});

// ============================================================================
//  Detach
// ============================================================================

describe('detach()', () => {
	it('strips _header and tables from imported font', async () => {
		const buffer = (await readFile(resolve(SAMPLES_DIR, 'oblegg.ttf'))).buffer;
		const font = FontFlux.open(buffer);

		expect(font.tables).toBeDefined();

		font.detach();

		expect(font.tables).toBeUndefined();
		// Should still export (hand-authored path)
		const exported = font.export({ format: 'sfnt' });
		expect(exported.byteLength).toBeGreaterThan(0);
	});

	it('returns this for chaining', async () => {
		const buffer = (await readFile(resolve(SAMPLES_DIR, 'oblegg.ttf'))).buffer;
		const font = FontFlux.open(buffer);
		const result = font.detach();
		expect(result).toBe(font);
	});
});

// ============================================================================
//  Validate
// ============================================================================

describe('validate()', () => {
	it('validates a created font', () => {
		const font = FontFlux.create({ family: 'Valid' });
		const before = font.toJSON();
		const result = font.validate();
		expect(result.valid).toBe(true);
		expect(result.errors).toEqual([]);
		expect(font.toJSON()).toBe(before);
	});

	it('preserves imported edits and does not change export routing', () => {
		const font = FontFlux.open(
			FontFlux.create({ family: 'Original' }).export(),
		);
		font.info.familyName = 'Edited';
		font.getGlyph('space').advanceWidth = 375;
		const before = font.toJSON();

		expect(font.validate().valid).toBe(true);
		expect(font.validate().valid).toBe(true);
		expect(font.toJSON()).toBe(before);

		const reopened = FontFlux.open(font.export());
		expect(reopened.info.familyName).toBe('Edited');
		expect(reopened.getGlyph('space').advanceWidth).toBe(375);

		font.info.familyName = 'Edited Again';
		const restored = FontFlux.fromJSON(font.toJSON());
		expect(FontFlux.open(restored.export()).info.familyName).toBe(
			'Edited Again',
		);
	});

	it('honors simplified edits in JSON with a legacy header', () => {
		const font = FontFlux.open(
			FontFlux.create({ family: 'Original' }).export(),
		);
		const data = JSON.parse(font.toJSON());
		data.header = { ...data._header };
		data.font.familyName = 'Legacy JSON Edit';
		const restored = FontFlux.fromJSON(JSON.stringify(data));

		expect(FontFlux.open(restored.export()).info.familyName).toBe(
			'Legacy JSON Edit',
		);
	});
});

// ============================================================================
//  Vertical metrics (vhea / vmtx builders)
// ============================================================================

describe('Vertical metrics round-trip', () => {
	it('glyphs with advanceHeight produce vhea/vmtx on export', () => {
		const font = FontFlux.create({ family: 'Vertical' });
		font.addGlyph({
			name: 'A',
			unicode: 65,
			advanceWidth: 600,
			advanceHeight: 1000,
			topSideBearing: 100,
			contours: [
				[
					{ x: 0, y: 0, onCurve: true },
					{ x: 600, y: 0, onCurve: true },
					{ x: 300, y: 700, onCurve: true },
				],
			],
		});

		const exported = font.export({ format: 'sfnt' });
		const reimported = FontFlux.open(exported);

		// vhea and vmtx tables should be present
		expect(reimported.tables.vhea).toBeDefined();
		expect(reimported.tables.vmtx).toBeDefined();

		// Glyph vertical metrics should survive
		const a = reimported.getGlyph('A');
		expect(a.advanceHeight).toBe(1000);
		expect(a.topSideBearing).toBe(100);
	});

	it('fonts without vertical metrics omit vhea/vmtx', () => {
		const font = FontFlux.create({ family: 'NoVertical' });
		font.addGlyph({
			name: 'A',
			unicode: 65,
			advanceWidth: 600,
			contours: [
				[
					{ x: 0, y: 0, onCurve: true },
					{ x: 600, y: 0, onCurve: true },
					{ x: 300, y: 700, onCurve: true },
				],
			],
		});

		const exported = font.export({ format: 'sfnt' });
		const reimported = FontFlux.open(exported);

		expect(reimported.tables.vhea).toBeUndefined();
		expect(reimported.tables.vmtx).toBeUndefined();
	});

	it('vertical metrics for multiple glyphs are preserved per-glyph', () => {
		const font = FontFlux.create({ family: 'MultiVert' });
		font.addGlyph({
			name: 'A',
			unicode: 65,
			advanceWidth: 600,
			advanceHeight: 1000,
			topSideBearing: 100,
			contours: [
				[
					{ x: 0, y: 0, onCurve: true },
					{ x: 600, y: 0, onCurve: true },
					{ x: 300, y: 700, onCurve: true },
				],
			],
		});
		font.addGlyph({
			name: 'B',
			unicode: 66,
			advanceWidth: 650,
			advanceHeight: 900,
			topSideBearing: 50,
			contours: [
				[
					{ x: 0, y: 0, onCurve: true },
					{ x: 650, y: 0, onCurve: true },
					{ x: 650, y: 700, onCurve: true },
					{ x: 0, y: 700, onCurve: true },
				],
			],
		});

		const exported = font.export({ format: 'sfnt' });
		const reimported = FontFlux.open(exported);

		const a = reimported.getGlyph('A');
		const b = reimported.getGlyph('B');
		expect(a.advanceHeight).toBe(1000);
		expect(a.topSideBearing).toBe(100);
		expect(b.advanceHeight).toBe(900);
		expect(b.topSideBearing).toBe(50);
	});

	it('vhea aggregate metrics are correctly computed', () => {
		const font = FontFlux.create({ family: 'VheaAgg' });
		font.addGlyph({
			name: 'A',
			unicode: 65,
			advanceWidth: 600,
			advanceHeight: 1200,
			topSideBearing: 50,
			contours: [
				[
					{ x: 0, y: 0, onCurve: true },
					{ x: 600, y: 0, onCurve: true },
					{ x: 300, y: 700, onCurve: true },
				],
			],
		});
		font.addGlyph({
			name: 'B',
			unicode: 66,
			advanceWidth: 650,
			advanceHeight: 800,
			topSideBearing: 200,
			contours: [
				[
					{ x: 0, y: 0, onCurve: true },
					{ x: 650, y: 0, onCurve: true },
					{ x: 650, y: 700, onCurve: true },
					{ x: 0, y: 700, onCurve: true },
				],
			],
		});

		const exported = font.export({ format: 'sfnt' });
		const reimported = FontFlux.open(exported);

		// advanceHeightMax should be 1200 (from glyph A)
		expect(reimported.tables.vhea.advanceHeightMax).toBe(1200);
	});
});

// ============================================================================
//  Static utilities
// ============================================================================

describe('Static utilities', () => {
	it('svgToContours() converts SVG path', () => {
		const contours = FontFlux.svgToContours(
			'M0 0 L100 0 L100 100 Z',
			'truetype',
		);
		expect(contours.length).toBeGreaterThan(0);
	});

	it('contoursToSVG() converts contours to SVG', () => {
		const contours = [
			[
				{ x: 0, y: 0, onCurve: true },
				{ x: 100, y: 0, onCurve: true },
				{ x: 100, y: 100, onCurve: true },
			],
		];
		const svg = FontFlux.contoursToSVG(contours);
		expect(typeof svg).toBe('string');
		expect(svg.length).toBeGreaterThan(0);
	});
});

// ============================================================================
//  Export collection
// ============================================================================

describe('FontFlux.exportCollection()', () => {
	it.each(['woff', 'woff2'])('rejects combined %s before wrapping', (format) => {
		expect(() => FontFlux.exportCollection([FontFlux.create(), FontFlux.create()], { format }))
			.toThrow(/collection/i);
	});
	it('exports multiple fonts as TTC', { timeout: 60000 }, async () => {
		const buffer = (await readFile(resolve(SAMPLES_DIR, 'cambria-test.ttc')))
			.buffer;
		const fonts = FontFlux.openAll(buffer);

		const ttcBuffer = FontFlux.exportCollection(fonts);
		expect(ttcBuffer).toBeInstanceOf(ArrayBuffer);
		expect(ttcBuffer.byteLength).toBeGreaterThan(0);

		// Re-import should yield same number of fonts
		const reimported = FontFlux.openAll(ttcBuffer);
		expect(reimported.length).toBe(fonts.length);
	});
});
