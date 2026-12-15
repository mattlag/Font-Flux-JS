/**
 * Tests for the kerning pipeline: extraction from all formats,
 * building to all formats, and cross-format conversion.
 */

import * as hb from 'harfbuzzjs';
import { describe, expect, it } from 'vitest';
import { buildRawFromSimplified } from '../src/expand.js';
import { FontFlux } from '../src/font_flux.js';
import { getKerningValue } from '../src/kerning.js';
import { parseGPOS, writeGPOS } from '../src/sfnt/table_GPOS.js';
import { buildSimplified } from '../src/simplify.js';

describe('first-export kerning behavior', () => {
	function makeFont() {
		const font = FontFlux.create();
		for (const name of 'ATVW')
			font.addGlyph({ name, unicode: name.charCodeAt(0), advanceWidth: 600 });
		return font;
	}

	function adjustment(bytes, text) {
		const font = new hb.Font(new hb.Face(new hb.Blob(new Uint8Array(bytes))));
		const buffer = new hb.Buffer();
		buffer.addText(text);
		buffer.guessSegmentProperties();
		hb.shape(font, buffer);
		return buffer.getGlyphPositions()[0].xAdvance - 600;
	}

	it('applies flat exceptions instead of accumulating class adjustments', () => {
		const font = makeFont();
		font.data.kerningClasses = [{
			leftClasses: { l: ['A', 'T'] }, rightClasses: { r: ['V', 'W'] },
			pairs: [{ left: '@l', right: '@r', value: -50 }],
		}];
		font.addKerning({ left: 'A', right: 'V', value: -80 });
		const bytes = font.export();
		expect(adjustment(bytes, 'AV')).toBe(-80);
		expect(adjustment(bytes, 'AW')).toBe(-50);
		expect(adjustment(bytes, 'TV')).toBe(-50);
		const reopened = FontFlux.open(bytes);
		reopened.addKerning({ left: 'A', right: 'V', value: 0 });
		const zero = FontFlux.open(reopened.export());
		expect(zero.getKerning('A', 'V')).toBe(0);
		expect(adjustment(zero.export(), 'AV')).toBe(0);
		expect(zero.removeKerning('A', 'V')).toBe(true);
		expect(adjustment(zero.export(), 'AV')).toBe(-50);
	});

	it('applies an exception once across multiple class lookups', () => {
		const font = makeFont();
		font.data.kerningClasses = ['A', 'T'].map((left) => ({
			leftClasses: {}, rightClasses: { r: ['V', 'W'] },
			pairs: [{ left, right: '@r', value: -50 }],
		}));
		font.addKerning({ left: 'T', right: 'V', value: -80 });
		const bytes = font.export();
		expect(adjustment(bytes, 'TV')).toBe(-80);
		const reopened = FontFlux.open(bytes);
		expect(reopened.getKerning('T', 'V')).toBe(-80);
		reopened.removeKerning('T', 'V');
		expect(adjustment(reopened.export(), 'TV')).toBe(-50);
	});

	it.each([[65, 86], ['U+0041', '0x56']])('normalizes %s/%s throughout editing', (left, right) => {
		const font = makeFont();
		font.addKerning({ left, right, value: -80 });
		expect(font.getKerning('A', 'V')).toBe(-80);
		expect(adjustment(font.export(), 'AV')).toBe(-80);
		font.addKerning({ left: 'A', right: 'V', value: -30 });
		expect(font.kerning).toHaveLength(1);
		expect(font.getKerning(left, right)).toBe(-30);
		expect(font.removeKerning(left, right)).toBe(true);
	});

	it('removes one pair in both legacy and modern kerning', () => {
		const font = makeFont();
		font.data._options = { kerningFormat: 'gpos+kern' };
		font.addKerning({ left: 'A', pairs: { V: -50, W: -40 } });
		const edited = FontFlux.open(font.export());
		// A legacy-only difference on an unrelated pair must not be overwritten.
		edited.tables.kern.subtables[0].pairs[1].value = -35;
		expect(edited.removeKerning('A', 'V')).toBe(true);
		const bytes = edited.export();
		const output = FontFlux.open(bytes);
		expect(output.getKerning('A', 'V')).toBeUndefined();
		expect(output.tables.kern.subtables[0].pairs).toEqual([{ left: 2, right: 5, value: -35 }]);
		expect(adjustment(bytes, 'AV')).toBe(0);
		expect(adjustment(bytes, 'AW')).toBe(-40);
	});

	it('deduplicates mixed identifiers in input order and resolves direct edits', () => {
		const font = makeFont();
		font.addKerning([
			{ left: 65, right: 86, value: -10 },
			{ left: 'A', right: 'V', value: -20 },
			{ left: 65, right: 86, value: -30 },
		]);
		expect(font.kerning).toEqual([{ left: 'A', right: 'V', value: -30 }]);
		font.kerning.push({ left: 65, right: 'U+0057', value: -40 });
		expect(adjustment(font.export(), 'AW')).toBe(-40);
		expect(font.removeKerning('A', 'W')).toBe(true);
		font.kerning.push({ left: 84, right: 'U+0057', value: -40 });
		font.removeGlyph('T');
		expect(font.kerning).toHaveLength(1);
	});
});

describe('clearing imported kerning', () => {
	it('preserves complete positioning records when kerning is unchanged', () => {
		const source = FontFlux.create({ family: 'Preserved GPOS' });
		source.addGlyph({ name: 'A', unicode: 65, advanceWidth: 600 });
		source.addGlyph({ name: 'V', unicode: 86, advanceWidth: 600 });
		source.addKerning({ left: 'A', right: 'V', value: -50 });
		const raw = buildRawFromSimplified(source.data);
		const lookup = raw.tables.GPOS.lookupList.lookups[0];
		lookup.lookupFlag = 8;
		const subtable = lookup.subtables[0];
		subtable.valueFormat1 = 5;
		subtable.valueFormat2 = 2;
		subtable.pairSets[0][0].value1.xPlacement = 12;
		subtable.pairSets[0][0].value2 = { yPlacement: 25 };
		const simplified = buildSimplified(raw);
		simplified.font.familyName = 'Metadata Edit';
		expect(buildRawFromSimplified(simplified).tables.GPOS).toEqual(
			raw.tables.GPOS,
		);
	});

	it.each(['clear', 'remove', 'splice'])(
		'keeps pairs removed using %s without dropping other positioning',
		(method) => {
			const source = FontFlux.create({ family: 'Clear Kern' });
			source.addGlyph({ name: 'A', unicode: 65, advanceWidth: 600 });
			source.addGlyph({ name: 'V', unicode: 86, advanceWidth: 600 });
			source.addKerning({ left: 'A', right: 'V', value: -50 });
			const font = FontFlux.open(source.export());
			const gpos = font.features.GPOS;
			gpos.featureList.featureRecords.push({
				featureTag: 'dist',
				feature: { lookupListIndices: [0] },
			});
			gpos.scriptList.scriptRecords[0].script.defaultLangSys.featureIndices.push(
				1,
			);
			const originalLookup = structuredClone(gpos.lookupList.lookups[0]);
			if (method === 'clear') font.clearKerning();
			if (method === 'remove') font.removeKerning('A', 'V');
			if (method === 'splice') font.kerning.splice(0);
			const reopened = FontFlux.open(FontFlux.fromJSON(font.toJSON()).export());
			expect(reopened.kerning).toEqual([]);
			const dist = reopened.features.GPOS.featureList.featureRecords.find(
				(record) => record.featureTag === 'dist',
			);
			expect(
				reopened.features.GPOS.lookupList.lookups[
					dist.feature.lookupListIndices[0]
				],
			).toEqual(originalLookup);
		},
	);

	it('patches advance edits while preserving flags and placement', () => {
		const source = FontFlux.create();
		source.addGlyph({ name: 'A', unicode: 65 });
		source.addGlyph({ name: 'V', unicode: 86 });
		source.addKerning({ left: 'A', right: 'V', value: -50 });
		const font = FontFlux.open(source.export());
		const lookup = font.features.GPOS.lookupList.lookups[0];
		lookup.lookupFlag = 1;
		lookup.subtables[0].valueFormat1 = 5;
		lookup.subtables[0].pairSets[0][0].value1.xPlacement = 12;
		font.kerning[0].value = -75;
		const reopened = FontFlux.open(font.export());
		const retained = reopened.features.GPOS.lookupList.lookups[0];
		expect(retained.lookupFlag).toBe(1);
		expect(retained.subtables[0].pairSets[0][0].value1).toEqual({
			xPlacement: 12,
			xAdvance: -75,
		});
	});

	it('clears class kerning and legacy kern along with flat pairs', () => {
		const source = FontFlux.create({ family: 'Clear Classes' });
		source.addGlyph({ name: 'A', unicode: 65, advanceWidth: 600 });
		source.addGlyph({ name: 'V', unicode: 86, advanceWidth: 600 });
		source.data.kerningClasses = [
			{
				leftClasses: { left: ['A'] },
				rightClasses: { right: ['V'] },
				pairs: [{ left: '@left', right: '@right', value: -50 }],
			},
		];
		source.data._options = { kerningFormat: 'gpos+kern' };
		const font = FontFlux.open(source.export());
		expect(font.getKerning('A', 'V')).toBe(-50);
		font.clearKerning();
		expect(font.getKerning('A', 'V')).toBeUndefined();
		const reopened = FontFlux.open(font.export());
		expect(reopened.getKerning('A', 'V')).toBeUndefined();
		expect(reopened.tables.kern).toBeUndefined();
	});
});

// Helper: build a minimal raw font with glyphs and optional tables
function makeRawFont(tables, numGlyphs = 100) {
	const glyphs = [];
	for (let i = 0; i < numGlyphs; i++) {
		glyphs.push({ name: `glyph${i}`, advanceWidth: 500 });
	}

	const baseTables = {
		head: {
			unitsPerEm: 1000,
			created: 0n,
			modified: 0n,
			flags: 0,
			macStyle: 0,
			indexToLocFormat: 0,
		},
		maxp: { version: 0x00005000, numGlyphs: numGlyphs },
		name: { names: [] },
		'OS/2': {
			version: 4,
			usWeightClass: 400,
			usWidthClass: 5,
			fsType: 0,
			panose: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
		},
		post: {
			format: 3,
			italicAngle: 0,
			underlinePosition: -100,
			underlineThickness: 50,
			isFixedPitch: 0,
		},
		hhea: {
			ascender: 800,
			descender: -200,
			lineGap: 0,
			advanceWidthMax: 1000,
			numberOfHMetrics: numGlyphs,
		},
		hmtx: {
			hMetrics: glyphs.map((g) => ({ advanceWidth: g.advanceWidth, lsb: 0 })),
			leftSideBearings: [],
		},
		cmap: {
			version: 0,
			subtables: [
				{
					platformID: 3,
					encodingID: 10,
					format: 12,
					language: 0,
					groups: glyphs.slice(1).map((g, i) => ({
						startCharCode: 65 + i,
						endCharCode: 65 + i,
						startGlyphID: i + 1,
					})),
				},
			],
		},
		...tables,
	};

	return {
		header: {
			sfVersion: 0x00010000,
			numTables: Object.keys(baseTables).length,
		},
		tables: baseTables,
	};
}

describe('GPOS kerning extraction', () => {
	it('should extract pairs from GPOS PairPos Format 1', () => {
		const raw = makeRawFont({
			GPOS: {
				majorVersion: 1,
				minorVersion: 0,
				scriptList: {
					scriptRecords: [
						{
							scriptTag: 'DFLT',
							script: {
								defaultLangSys: {
									lookupOrderOffset: 0,
									requiredFeatureIndex: 0xffff,
									featureIndices: [0],
								},
								langSysRecords: [],
							},
						},
					],
				},
				featureList: {
					featureRecords: [
						{
							featureTag: 'kern',
							feature: { featureParamsOffset: 0, lookupListIndices: [0] },
						},
					],
				},
				lookupList: {
					lookups: [
						{
							lookupType: 2,
							lookupFlag: 0,
							subtables: [
								{
									format: 1,
									coverage: { format: 1, glyphs: [1, 2] },
									valueFormat1: 0x0004,
									valueFormat2: 0,
									pairSets: [
										[
											{
												secondGlyph: 3,
												value1: { xAdvance: -50 },
												value2: null,
											},
										],
										[
											{
												secondGlyph: 4,
												value1: { xAdvance: -30 },
												value2: null,
											},
										],
									],
								},
							],
						},
					],
				},
			},
		});

		const simplified = buildSimplified(raw);

		expect(simplified.kerning).toBeDefined();
		expect(simplified.kerning.length).toBe(2);
		expect(simplified.kerning).toContainEqual({
			left: 'glyph1',
			right: 'glyph3',
			value: -50,
		});
		expect(simplified.kerning).toContainEqual({
			left: 'glyph2',
			right: 'glyph4',
			value: -30,
		});
	});

	it('should extract pairs from GPOS PairPos Format 2 (class-based)', () => {
		const raw = makeRawFont({
			GPOS: {
				majorVersion: 1,
				minorVersion: 0,
				scriptList: {
					scriptRecords: [
						{
							scriptTag: 'DFLT',
							script: {
								defaultLangSys: {
									lookupOrderOffset: 0,
									requiredFeatureIndex: 0xffff,
									featureIndices: [0],
								},
								langSysRecords: [],
							},
						},
					],
				},
				featureList: {
					featureRecords: [
						{
							featureTag: 'kern',
							feature: { featureParamsOffset: 0, lookupListIndices: [0] },
						},
					],
				},
				lookupList: {
					lookups: [
						{
							lookupType: 2,
							lookupFlag: 0,
							subtables: [
								{
									format: 2,
									coverage: { format: 1, glyphs: [1, 2] },
									valueFormat1: 0x0004,
									valueFormat2: 0,
									classDef1: {
										format: 1,
										startGlyphID: 1,
										classValues: [1, 1],
									},
									classDef2: {
										format: 1,
										startGlyphID: 3,
										classValues: [1, 1],
									},
									class1Count: 2,
									class2Count: 2,
									class1Records: [
										[
											{ value1: null, value2: null },
											{ value1: null, value2: null },
										],
										[
											{ value1: null, value2: null },
											{ value1: { xAdvance: -60 }, value2: null },
										],
									],
								},
							],
						},
					],
				},
			},
		});

		const simplified = buildSimplified(raw);

		// Class-based kerning is preserved as kerningClasses (no permutation).
		expect(Array.isArray(simplified.kerningClasses)).toBe(true);
		expect(simplified.kerningClasses).toHaveLength(1);
		expect(simplified.kerningClasses[0].pairs.length).toBe(1);
		expect(simplified.kerning).toBeUndefined();
		// All four member combinations still resolve to -60 via the class lookup.
		for (const left of ['glyph1', 'glyph2']) {
			for (const right of ['glyph3', 'glyph4']) {
				expect(getKerningValue(simplified, left, right)).toBe(-60);
			}
		}
	});

	it('should merge kern + GPOS with GPOS winning on conflict', () => {
		const raw = makeRawFont({
			kern: {
				formatVariant: 'opentype',
				version: 0,
				nTables: 1,
				subtables: [
					{
						version: 0,
						format: 0,
						coverage: 1,
						nPairs: 2,
						searchRange: 6,
						entrySelector: 0,
						rangeShift: 6,
						pairs: [
							{ left: 1, right: 3, value: -100 }, // conflicts with GPOS
							{ left: 5, right: 6, value: -25 }, // unique to kern
						],
					},
				],
			},
			GPOS: {
				majorVersion: 1,
				minorVersion: 0,
				scriptList: {
					scriptRecords: [
						{
							scriptTag: 'DFLT',
							script: {
								defaultLangSys: {
									lookupOrderOffset: 0,
									requiredFeatureIndex: 0xffff,
									featureIndices: [0],
								},
								langSysRecords: [],
							},
						},
					],
				},
				featureList: {
					featureRecords: [
						{
							featureTag: 'kern',
							feature: { featureParamsOffset: 0, lookupListIndices: [0] },
						},
					],
				},
				lookupList: {
					lookups: [
						{
							lookupType: 2,
							lookupFlag: 0,
							subtables: [
								{
									format: 1,
									coverage: { format: 1, glyphs: [1] },
									valueFormat1: 0x0004,
									valueFormat2: 0,
									pairSets: [
										[
											{
												secondGlyph: 3,
												value1: { xAdvance: -50 },
												value2: null,
											},
										],
									],
								},
							],
						},
					],
				},
			},
		});

		const simplified = buildSimplified(raw);

		expect(simplified.kerning).toBeDefined();
		// GPOS wins: glyph1→glyph3 = -50 (not -100 from kern)
		const conflictPair = simplified.kerning.find(
			(p) => p.left === 'glyph1' && p.right === 'glyph3',
		);
		expect(conflictPair.value).toBe(-50);
		// kern-only pair preserved
		const kernOnly = simplified.kerning.find(
			(p) => p.left === 'glyph5' && p.right === 'glyph6',
		);
		expect(kernOnly.value).toBe(-25);
	});
});

describe('kern Format 2 extraction', () => {
	it('should extract pairs from kern Format 2 class-based subtable', () => {
		const raw = makeRawFont({
			kern: {
				formatVariant: 'opentype',
				version: 0,
				nTables: 1,
				subtables: [
					{
						version: 0,
						format: 2,
						coverage: (2 << 8) | 1,
						rowWidth: 4,
						leftOffsetTable: 8,
						rightOffsetTable: 20,
						kerningArrayOffset: 32,
						leftClassTable: {
							firstGlyph: 1,
							nGlyphs: 2,
							offsets: [32, 36], // class 0, class 1 (32 + 4 = 36)
						},
						rightClassTable: {
							firstGlyph: 3,
							nGlyphs: 2,
							offsets: [0, 2], // class 0, class 1
						},
						nLeftClasses: 2,
						nRightClasses: 2,
						values: [
							[0, -40],
							[-20, 0],
						],
					},
				],
			},
		});

		const simplified = buildSimplified(raw);

		// Class-based kern Format 2 is preserved as kerningClasses.
		expect(Array.isArray(simplified.kerningClasses)).toBe(true);
		// glyph1 (class 0) × glyph4 (class 1) = -40
		expect(getKerningValue(simplified, 'glyph1', 'glyph4')).toBe(-40);
		// glyph2 (class 1) × glyph3 (class 0) = -20
		expect(getKerningValue(simplified, 'glyph2', 'glyph3')).toBe(-20);
	});
});

describe('kern Format 3 extraction', () => {
	it('should extract pairs from Apple kern Format 3 subtable', () => {
		const raw = makeRawFont({
			kern: {
				formatVariant: 'apple',
				version: 0x00010000,
				nTables: 1,
				subtables: [
					{
						coverage: 0x00,
						format: 3,
						tupleIndex: 0,
						glyphCount: 10,
						kernValueCount: 2,
						leftClassCount: 2,
						rightClassCount: 2,
						flags: 0,
						kernValues: [0, -50],
						leftClasses: [0, 1, 0, 0, 0, 0, 0, 0, 0, 0],
						rightClasses: [0, 0, 1, 0, 0, 0, 0, 0, 0, 0],
						kernIndices: [0, 0, 0, 1], // class1[1] × class2[1] → kernValues[1] = -50
					},
				],
			},
		});

		const simplified = buildSimplified(raw);

		// Class-based kern Format 3 is preserved as kerningClasses.
		expect(Array.isArray(simplified.kerningClasses)).toBe(true);
		expect(simplified.kerningClasses[0].pairs.length).toBe(1);
		expect(getKerningValue(simplified, 'glyph1', 'glyph2')).toBe(-50);
	});
});

describe('GPOS kerning building', () => {
	it('should build GPOS from kerning (default format)', () => {
		const simplified = {
			font: {
				family: 'Test',
				unitsPerEm: 1000,
				ascender: 800,
				descender: -200,
			},
			glyphs: [
				{ name: '.notdef', advanceWidth: 500, codePoint: null },
				{ name: 'A', advanceWidth: 600, codePoint: 65 },
				{ name: 'V', advanceWidth: 600, codePoint: 86 },
				{ name: 'T', advanceWidth: 550, codePoint: 84 },
			],
			kerning: [
				{ left: 'A', right: 'V', value: -80 },
				{ left: 'A', right: 'T', value: -50 },
			],
		};

		const result = buildRawFromSimplified(simplified);

		expect(result.tables.GPOS).toBeDefined();
		expect(result.tables.kern).toBeUndefined();

		const gpos = result.tables.GPOS;
		expect(gpos.majorVersion).toBe(1);
		expect(gpos.featureList.featureRecords[0].featureTag).toBe('kern');
		expect(gpos.lookupList.lookups[0].lookupType).toBe(2);
		expect(gpos.lookupList.lookups[0].subtables[0].format).toBe(1);

		const st = gpos.lookupList.lookups[0].subtables[0];
		expect(st.coverage.glyphs).toContain(1); // 'A' is glyph index 1

		// Find the pairSet for glyph A (index 1)
		const aIdx = st.coverage.glyphs.indexOf(1);
		const pairSet = st.pairSets[aIdx];
		expect(pairSet.length).toBe(2);
		expect(pairSet.find((p) => p.secondGlyph === 2)?.value1?.xAdvance).toBe(
			-80,
		);
		expect(pairSet.find((p) => p.secondGlyph === 3)?.value1?.xAdvance).toBe(
			-50,
		);
	});

	it('should build GPOS from kerning and write valid binary', () => {
		const simplified = {
			font: {
				family: 'Test',
				unitsPerEm: 1000,
				ascender: 800,
				descender: -200,
			},
			glyphs: [
				{ name: '.notdef', advanceWidth: 500, codePoint: null },
				{ name: 'A', advanceWidth: 600, codePoint: 65 },
				{ name: 'V', advanceWidth: 600, codePoint: 86 },
			],
			kerning: [{ left: 'A', right: 'V', value: -80 }],
		};

		const result = buildRawFromSimplified(simplified);
		const gpos = result.tables.GPOS;

		// Write to binary and parse back
		const bytes = writeGPOS(gpos);
		const parsed = parseGPOS(bytes);

		expect(parsed.majorVersion).toBe(1);
		expect(parsed.featureList.featureRecords[0].featureTag).toBe('kern');
		expect(parsed.lookupList.lookups[0].lookupType).toBe(2);
	});

	it('should build kern-ot-f0 when format specified', () => {
		const simplified = {
			font: {
				family: 'Test',
				unitsPerEm: 1000,
				ascender: 800,
				descender: -200,
			},
			glyphs: [
				{ name: '.notdef', advanceWidth: 500, codePoint: null },
				{ name: 'A', advanceWidth: 600, codePoint: 65 },
				{ name: 'V', advanceWidth: 600, codePoint: 86 },
			],
			kerning: [{ left: 'A', right: 'V', value: -80 }],
			_options: { kerningFormat: 'kern-ot-f0' },
		};

		const result = buildRawFromSimplified(simplified);

		expect(result.tables.kern).toBeDefined();
		expect(result.tables.kern.formatVariant).toBe('opentype');
		expect(result.tables.kern.subtables[0].format).toBe(0);
		// No GPOS kerning built (might have passthrough GPOS from features)
	});

	it('should build gpos+kern when format specified', () => {
		const simplified = {
			font: {
				family: 'Test',
				unitsPerEm: 1000,
				ascender: 800,
				descender: -200,
			},
			glyphs: [
				{ name: '.notdef', advanceWidth: 500, codePoint: null },
				{ name: 'A', advanceWidth: 600, codePoint: 65 },
				{ name: 'V', advanceWidth: 600, codePoint: 86 },
			],
			kerning: [{ left: 'A', right: 'V', value: -80 }],
			_options: { kerningFormat: 'gpos+kern' },
		};

		const result = buildRawFromSimplified(simplified);

		expect(result.tables.GPOS).toBeDefined();
		expect(result.tables.kern).toBeDefined();
	});

	it('should merge kerning into existing GPOS preserving non-kern features', () => {
		const simplified = {
			font: {
				family: 'Test',
				unitsPerEm: 1000,
				ascender: 800,
				descender: -200,
			},
			glyphs: [
				{ name: '.notdef', advanceWidth: 500, codePoint: null },
				{ name: 'A', advanceWidth: 600, codePoint: 65 },
				{ name: 'V', advanceWidth: 600, codePoint: 86 },
			],
			kerning: [{ left: 'A', right: 'V', value: -80 }],
			features: {
				GPOS: {
					majorVersion: 1,
					minorVersion: 0,
					scriptList: {
						scriptRecords: [
							{
								scriptTag: 'DFLT',
								script: {
									defaultLangSys: {
										lookupOrderOffset: 0,
										requiredFeatureIndex: 0xffff,
										featureIndices: [0],
									},
									langSysRecords: [],
								},
							},
						],
					},
					featureList: {
						featureRecords: [
							{
								featureTag: 'mark',
								feature: { featureParamsOffset: 0, lookupListIndices: [0] },
							},
						],
					},
					lookupList: {
						lookups: [
							{
								lookupType: 4, // MarkBase
								lookupFlag: 0,
								subtables: [],
							},
						],
					},
				},
			},
		};

		const result = buildRawFromSimplified(simplified);

		const gpos = result.tables.GPOS;
		expect(gpos).toBeDefined();

		// Original 'mark' feature preserved
		const markFeature = gpos.featureList.featureRecords.find(
			(r) => r.featureTag === 'mark',
		);
		expect(markFeature).toBeDefined();
		expect(markFeature.feature.lookupListIndices).toEqual([0]);

		// New 'kern' feature added
		const kernFeature = gpos.featureList.featureRecords.find(
			(r) => r.featureTag === 'kern',
		);
		expect(kernFeature).toBeDefined();

		// Original lookup preserved
		expect(gpos.lookupList.lookups[0].lookupType).toBe(4);
		// New PairPos lookup appended
		const kernLookupIdx = kernFeature.feature.lookupListIndices[0];
		expect(gpos.lookupList.lookups[kernLookupIdx].lookupType).toBe(2);
	});

	it('should build Apple kern Format 3', () => {
		const simplified = {
			font: {
				family: 'Test',
				unitsPerEm: 1000,
				ascender: 800,
				descender: -200,
			},
			glyphs: [
				{ name: '.notdef', advanceWidth: 500, codePoint: null },
				{ name: 'A', advanceWidth: 600, codePoint: 65 },
				{ name: 'V', advanceWidth: 600, codePoint: 86 },
			],
			kerning: [{ left: 'A', right: 'V', value: -80 }],
			_options: { kerningFormat: 'kern-apple-f3' },
		};

		const result = buildRawFromSimplified(simplified);

		expect(result.tables.kern).toBeDefined();
		expect(result.tables.kern.formatVariant).toBe('apple');
		expect(result.tables.kern.subtables[0].format).toBe(3);
	});

	it('should build OT kern Format 2 (class-based)', () => {
		const simplified = {
			font: {
				family: 'Test',
				unitsPerEm: 1000,
				ascender: 800,
				descender: -200,
			},
			glyphs: [
				{ name: '.notdef', advanceWidth: 500, codePoint: null },
				{ name: 'A', advanceWidth: 600, codePoint: 65 },
				{ name: 'V', advanceWidth: 600, codePoint: 86 },
				{ name: 'T', advanceWidth: 550, codePoint: 84 },
			],
			kerning: [
				{ left: 'A', right: 'V', value: -80 },
				{ left: 'A', right: 'T', value: -50 },
			],
			_options: { kerningFormat: 'kern-ot-f2' },
		};

		const result = buildRawFromSimplified(simplified);

		expect(result.tables.kern).toBeDefined();
		expect(result.tables.kern.formatVariant).toBe('opentype');
		expect(result.tables.kern.subtables[0].format).toBe(2);
		expect(result.tables.kern.subtables[0].values).toBeDefined();
	});
});

describe('cross-format kerning conversion', () => {
	it('should round-trip: GPOS → kerning[] → GPOS', () => {
		// Start with a GPOS font
		const raw = makeRawFont({
			GPOS: {
				majorVersion: 1,
				minorVersion: 0,
				scriptList: {
					scriptRecords: [
						{
							scriptTag: 'DFLT',
							script: {
								defaultLangSys: {
									lookupOrderOffset: 0,
									requiredFeatureIndex: 0xffff,
									featureIndices: [0],
								},
								langSysRecords: [],
							},
						},
					],
				},
				featureList: {
					featureRecords: [
						{
							featureTag: 'kern',
							feature: { featureParamsOffset: 0, lookupListIndices: [0] },
						},
					],
				},
				lookupList: {
					lookups: [
						{
							lookupType: 2,
							lookupFlag: 0,
							subtables: [
								{
									format: 1,
									coverage: { format: 1, glyphs: [1] },
									valueFormat1: 0x0004,
									valueFormat2: 0,
									pairSets: [
										[
											{
												secondGlyph: 2,
												value1: { xAdvance: -80 },
												value2: null,
											},
											{
												secondGlyph: 3,
												value1: { xAdvance: -50 },
												value2: null,
											},
										],
									],
								},
							],
						},
					],
				},
			},
		});

		// Import → simplify
		const simplified = buildSimplified(raw);
		expect(simplified.kerning.length).toBe(2);

		// Build as a new hand-authored font with the extracted kerning
		const handAuthored = {
			font: {
				family: 'Test',
				unitsPerEm: 1000,
				ascender: 800,
				descender: -200,
			},
			glyphs: raw.tables.cmap
				? Array.from({ length: 100 }, (_, i) => ({
						name: `glyph${i}`,
						advanceWidth: 500,
						codePoint: i > 0 ? 64 + i : null,
					}))
				: [],
			kerning: simplified.kerning,
		};

		// Expand → verify GPOS is built
		const result = buildRawFromSimplified(handAuthored);
		expect(result.tables.GPOS).toBeDefined();
		expect(result.tables.kern).toBeUndefined();

		const st = result.tables.GPOS.lookupList.lookups[0].subtables[0];
		const aIdx = st.coverage.glyphs.indexOf(1);
		const pairSet = st.pairSets[aIdx];
		expect(pairSet.find((p) => p.secondGlyph === 2)?.value1?.xAdvance).toBe(
			-80,
		);
		expect(pairSet.find((p) => p.secondGlyph === 3)?.value1?.xAdvance).toBe(
			-50,
		);
	});

	it('should convert: kern F0 → kerning[] → GPOS', () => {
		const raw = makeRawFont({
			kern: {
				formatVariant: 'opentype',
				version: 0,
				nTables: 1,
				subtables: [
					{
						version: 0,
						format: 0,
						coverage: 1,
						nPairs: 1,
						searchRange: 6,
						entrySelector: 0,
						rangeShift: 0,
						pairs: [{ left: 1, right: 2, value: -80 }],
					},
				],
			},
		});

		const simplified = buildSimplified(raw);
		expect(simplified.kerning.length).toBe(1);
		expect(simplified.kerning[0].value).toBe(-80);

		const handAuthored = {
			font: {
				family: 'Test',
				unitsPerEm: 1000,
				ascender: 800,
				descender: -200,
			},
			glyphs: Array.from({ length: 10 }, (_, i) => ({
				name: `glyph${i}`,
				advanceWidth: 500,
				codePoint: i > 0 ? 64 + i : null,
			})),
			kerning: simplified.kerning,
		};

		const result = buildRawFromSimplified(handAuthored);
		expect(result.tables.GPOS).toBeDefined();
		expect(result.tables.kern).toBeUndefined();
	});
});

describe('class-based kerning round-trip', () => {
	// Build a raw font whose GPOS has a single class-based PairPos Format 2
	// subtable: glyph1/glyph2 (left class) × glyph3/glyph4 (right class) = -60.
	function makeClassKernFont() {
		return makeRawFont({
			GPOS: {
				majorVersion: 1,
				minorVersion: 0,
				scriptList: {
					scriptRecords: [
						{
							scriptTag: 'DFLT',
							script: {
								defaultLangSys: {
									lookupOrderOffset: 0,
									requiredFeatureIndex: 0xffff,
									featureIndices: [0],
								},
								langSysRecords: [],
							},
						},
					],
				},
				featureList: {
					featureRecords: [
						{
							featureTag: 'kern',
							feature: { featureParamsOffset: 0, lookupListIndices: [0] },
						},
					],
				},
				lookupList: {
					lookups: [
						{
							lookupType: 2,
							lookupFlag: 0,
							subtables: [
								{
									format: 2,
									coverage: { format: 1, glyphs: [1, 2] },
									valueFormat1: 0x0004,
									valueFormat2: 0,
									classDef1: {
										format: 1,
										startGlyphID: 1,
										classValues: [1, 1],
									},
									classDef2: {
										format: 1,
										startGlyphID: 3,
										classValues: [1, 1],
									},
									class1Count: 2,
									class2Count: 2,
									class1Records: [
										[
											{ value1: null, value2: null },
											{ value1: null, value2: null },
										],
										[
											{ value1: null, value2: null },
											{ value1: { xAdvance: -60 }, value2: null },
										],
									],
								},
							],
						},
					],
				},
			},
		});
	}

	it('exports class-based kerning as PairPos Format 2 (no permutation)', () => {
		const simplified = buildSimplified(makeClassKernFont());
		expect(Array.isArray(simplified.kerningClasses)).toBe(true);

		const result = buildRawFromSimplified(simplified);
		expect(result.tables.GPOS).toBeDefined();

		// At least one lookup subtable must remain class-based Format 2 rather
		// than being permuted into individual Format 1 pairs.
		const subtables = result.tables.GPOS.lookupList.lookups.flatMap(
			(l) => l.subtables,
		);
		expect(subtables.some((st) => st.format === 2)).toBe(true);
	});

	it('is a fixed point across import → export → import', () => {
		const first = buildSimplified(makeClassKernFont());
		const exported = buildRawFromSimplified(first);
		const second = buildSimplified(exported);

		// kerningClasses survives the round-trip unchanged.
		expect(second.kerningClasses).toEqual(first.kerningClasses);

		// And all four member combinations still resolve to -60.
		for (const left of ['glyph1', 'glyph2']) {
			for (const right of ['glyph3', 'glyph4']) {
				expect(getKerningValue(second, left, right)).toBe(-60);
			}
		}
	});
});

describe('GPOS kerning with incomplete features.GPOS', () => {
	const glyphs = Array.from({ length: 10 }, (_, i) => ({
		name: `glyph${i}`,
		advanceWidth: 500,
		codePoint: i > 0 ? 64 + i : null,
	}));

	const baseFont = {
		font: {
			family: 'Test',
			unitsPerEm: 1000,
			ascender: 800,
			descender: -200,
		},
		glyphs,
		kerning: [{ left: 'glyph1', right: 'glyph2', value: -80 }],
	};

	it('should build GPOS when features.GPOS is an empty object', () => {
		const fontData = { ...baseFont, features: { GPOS: {} } };
		const result = buildRawFromSimplified(fontData);
		expect(result.tables.GPOS).toBeDefined();
		expect(result.tables.GPOS.scriptList.scriptRecords.length).toBeGreaterThan(
			0,
		);

		const bytes = writeGPOS(result.tables.GPOS);
		expect(bytes.length).toBeGreaterThan(0);
	});

	it('should build GPOS when features.GPOS has no scriptList', () => {
		const fontData = {
			...baseFont,
			features: {
				GPOS: {
					majorVersion: 1,
					minorVersion: 0,
					featureList: { featureRecords: [] },
					lookupList: { lookups: [] },
				},
			},
		};
		const result = buildRawFromSimplified(fontData);
		expect(result.tables.GPOS).toBeDefined();
		expect(result.tables.GPOS.scriptList.scriptRecords.length).toBeGreaterThan(
			0,
		);
	});

	it('should build GPOS when features.GPOS has no featureList', () => {
		const fontData = {
			...baseFont,
			features: {
				GPOS: {
					majorVersion: 1,
					minorVersion: 0,
					scriptList: { scriptRecords: [] },
					lookupList: { lookups: [] },
				},
			},
		};
		const result = buildRawFromSimplified(fontData);
		expect(result.tables.GPOS).toBeDefined();
		expect(
			result.tables.GPOS.featureList.featureRecords.length,
		).toBeGreaterThan(0);
	});

	it('should build GPOS when features.GPOS is true (truthy non-object)', () => {
		const fontData = { ...baseFont, features: { GPOS: true } };
		const result = buildRawFromSimplified(fontData);
		expect(result.tables.GPOS).toBeDefined();
		expect(result.tables.GPOS.scriptList.scriptRecords.length).toBeGreaterThan(
			0,
		);
	});
});
