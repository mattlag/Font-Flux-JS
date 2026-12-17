/**
 * Font Flux JS : Simplify
 * Derives a human-friendly `simplified` object from the `raw` parsed font data.
 *
 * The simplified structure consolidates data scattered across many tables into
 * a single coherent view: glyphs are self-contained, font metadata is flat
 * strings, and metrics live in one place.
 */

import {
	bgraToHex,
	buildGlyphIdToNameMap,
	resolvePaintGlyphIds,
} from './color.js';
import { getCFFGlyphContext } from './otf/cff_common.js';
import {
	disassembleCharString,
	interpretCharString,
} from './otf/charstring_interpreter.js';

// ===========================================================================
//  MAIN ENTRY
// ===========================================================================

/**
 * Tables with top-level editable projections. Parsed originals remain in
 * `tables` for comparison and preservation of fields the projections omit.
 */
export const DECOMPOSED_TABLES = new Set([
	'head',
	'hhea',
	'hmtx',
	'vmtx',
	'name',
	'OS/2',
	'post',
	'maxp',
	'cmap',
	'glyf',
	'loca',
	'CFF ',
	'kern',
	'fvar',
	'avar',
	'STAT',
	'MVAR',
	'GPOS',
	'GSUB',
	'GDEF',
	'gasp',
	'cvt ',
	'fpgm',
	'prep',
	'COLR',
	'CPAL',
]);

/**
 * Build a simplified representation from raw parsed font data.
 * @param {{ header: object, tables: object }} raw
 * @returns {object} simplified object
 */
export function buildSimplified(raw, options = {}) {
	const { header, tables } = raw;

	const font = extractFontInfo(tables);
	const glyphs = buildSimplifiedGlyphs(tables, options);

	const result = { font, glyphs };

	// Kerning
	const { pairs: kerning, classes: kerningClasses } = extractKerning(
		tables,
		glyphs,
	);
	if (kerning.length > 0) {
		result.kerning = kerning;
	}
	if (kerningClasses) {
		result.kerningClasses = kerningClasses;
	}

	// Variable font axes
	if (tables.fvar) {
		result.axes = extractAxes(tables);
		result.instances = extractInstances(tables);
	}

	// Variable font axis mapping (avar)
	const axisMapping = extractAxisMapping(tables);
	if (axisMapping) {
		result.axisMapping = axisMapping;
	}

	// Variable font axis styles (STAT)
	const axisStyles = extractAxisStyles(tables);
	if (axisStyles) {
		result.axisStyles = axisStyles;
	}

	// Variable font metric variations (MVAR)
	const metricVariations = extractMetricVariations(tables);
	if (metricVariations) {
		result.metricVariations = metricVariations;
	}

	// GSUB substitutions — decompose types 1-4, 8 into simplified form
	if (tables.GSUB && !tables.GSUB._raw) {
		const { substitutions, rawLookups } = extractSubstitutions(
			tables.GSUB,
			glyphs,
		);
		result.substitutionMetadata = extractSubstitutionMetadata(tables.GSUB);
		if (substitutions.length > 0) {
			result.substitutions = substitutions;
		}
		// Store raw lookups that couldn't be simplified (types 5/6)
		if (rawLookups.length > 0) {
			result._rawGSUBLookups = structuredClone(rawLookups);
		}
	}

	// OpenType layout features (passthrough: GPOS, GDEF)
	// GSUB is now decomposed into substitutions; only pass through non-GSUB features
	const features = {};
	if (tables.GPOS && !tables.GPOS._raw)
		features.GPOS = structuredClone(tables.GPOS);
	if (tables.GDEF && !tables.GDEF._raw)
		features.GDEF = structuredClone(tables.GDEF);
	if (Object.keys(features).length > 0) {
		result.features = features;
	}

	// Gasp
	if (tables.gasp && !tables.gasp._raw && tables.gasp.gaspRanges) {
		result.gasp = tables.gasp.gaspRanges.map((r) => ({
			maxPPEM: r.rangeMaxPPEM,
			behavior: r.rangeGaspBehavior,
		}));
	}

	// TrueType hinting programs (passthrough)
	if (tables['cvt '] && !tables['cvt ']._raw && tables['cvt '].values) {
		result.cvt = tables['cvt '].values.slice();
	}
	if (tables.fpgm && !tables.fpgm._raw && tables.fpgm.instructions) {
		result.fpgm = tables.fpgm.instructions.slice();
	}
	if (tables.prep && !tables.prep._raw && tables.prep.instructions) {
		result.prep = tables.prep.instructions.slice();
	}

	// Color font data (CPAL palettes + COLR color glyphs)
	const palettes = extractPalettes(tables);
	if (palettes) {
		result.palettes = palettes;
	}
	const colorGlyphs = extractColorGlyphs(tables, glyphs);
	if (colorGlyphs && colorGlyphs.length > 0) {
		result.colorGlyphs = colorGlyphs;
	}

	// Store ALL original parsed tables for lossless round-trip export.
	// The top-level simplified fields (font, glyphs, etc.) are the
	// editable interface; tables is the authoritative data for export.
	result.tables = { ...tables };

	// Store the SFNT header (needed for lossless export round-trip)
	result._header = header;

	return result;
}

export function extractSubstitutionMetadata(gsub) {
	const featureRecords = gsub.featureList?.featureRecords || [];
	const requiredFeatures = [];
	for (const scriptRecord of gsub.scriptList?.scriptRecords || []) {
		const collect = (langSys, language) => {
			const index = langSys?.requiredFeatureIndex;
			if (index === undefined || index === 0xffff) return;
			const feature = featureRecords[index]?.featureTag;
			if (feature) {
				requiredFeatures.push({
					script: scriptRecord.scriptTag,
					language,
					feature,
				});
			}
		};
		collect(scriptRecord.script.defaultLangSys, null);
		for (const languageRecord of scriptRecord.script.langSysRecords || []) {
			collect(languageRecord.langSys, languageRecord.langSysTag);
		}
	}
	const metadata = {
		majorVersion: gsub.majorVersion,
		minorVersion: gsub.minorVersion,
		featureOrder: featureRecords.map((record) => record.featureTag),
		requiredFeatures,
	};
	if (gsub.featureVariations) {
		metadata.featureVariations = structuredClone(gsub.featureVariations);
	}
	return metadata;
}

// ===========================================================================
//  FONT INFO
// ===========================================================================

/**
 * Name ID -> simplified property key mapping.
 */
export const NAME_ID_MAP = {
	0: 'copyright',
	1: 'familyName',
	2: 'styleName',
	3: 'uniqueID',
	4: 'fullName',
	5: 'version',
	6: 'postScriptName',
	7: 'trademark',
	8: 'manufacturer',
	9: 'designer',
	10: 'description',
	11: 'vendorURL',
	12: 'designerURL',
	13: 'license',
	14: 'licenseURL',
	16: 'typographicFamily',
	17: 'typographicSubfamily',
	19: 'sampleText',
	21: 'wwsFamily',
	22: 'wwsSubfamily',
	25: 'variationsPostScriptNamePrefix',
};

/**
 * Extract the best string for a given nameID from the name table.
 * Preference: Windows Unicode (3,1,0x0409) -> Unicode (0,*,0) -> Mac Roman (1,0,0).
 */
function getBestName(nameTable, nameID) {
	if (!nameTable || !nameTable.names) return undefined;
	const records = nameTable.names.filter((r) => r.nameID === nameID);
	if (records.length === 0) return undefined;

	// Prefer Windows English
	const win = records.find(
		(r) => r.platformID === 3 && r.encodingID === 1 && r.languageID === 0x0409,
	);
	if (win) return win.value;

	// Unicode
	const uni = records.find((r) => r.platformID === 0);
	if (uni) return uni.value;

	// Mac Roman
	const mac = records.find(
		(r) => r.platformID === 1 && r.encodingID === 0 && r.languageID === 0,
	);
	if (mac) return mac.value;

	// Any
	return records[0].value;
}

/**
 * Extract font identity and metrics from multiple raw tables.
 */
export function extractFontInfo(tables) {
	const nameTable = tables.name;
	const head = tables.head;
	const hhea = tables.hhea;
	const os2 = tables['OS/2'];
	const post = tables.post;

	const font = {};

	// Name table strings
	for (const [nameID, key] of Object.entries(NAME_ID_MAP)) {
		const value = getBestName(nameTable, Number(nameID));
		if (value !== undefined && value.trim() !== '') {
			font[key] = value;
		}
	}

	// Core metrics from head
	if (head && !head._raw) {
		font.unitsPerEm = head.unitsPerEm;
		font.created = longdatetimeToISO(head.created);
		font.modified = longdatetimeToISO(head.modified);
		// Preserve the style bits so an imported font round-trips its exact
		// macStyle instead of having it re-derived from weight/italic angle.
		if (head.macStyle !== undefined) font.macStyle = head.macStyle;
	}

	// Vertical metrics from hhea
	if (hhea && !hhea._raw) {
		font.ascender = hhea.ascender;
		font.descender = hhea.descender;
		font.lineGap = hhea.lineGap;
	}

	// Style from post
	if (post && !post._raw) {
		font.italicAngle = post.italicAngle;
		font.underlinePosition = post.underlinePosition;
		font.underlineThickness = post.underlineThickness;
		font.isFixedPitch = post.isFixedPitch !== 0;
	}

	// OS/2 fields
	if (os2 && !os2._raw) {
		font.weightClass = os2.usWeightClass;
		font.widthClass = os2.usWidthClass;
		font.fsType = os2.fsType;
		font.fsSelection = os2.fsSelection;
		font.achVendID = os2.achVendID;
		if (os2.panose) font.panose = os2.panose;
	}

	return font;
}

// ===========================================================================
//  GLYPHS
// ===========================================================================

/**
 * Mac OS Roman (platform 1, encoding 0) high-byte (0x80–0xFF) to Unicode
 * scalar value mapping. Bytes 0x00–0x7F are identical to ASCII/Unicode.
 *
 * Without this table, the raw single-byte Mac Roman positions would be
 * surfaced as if they were Unicode code points (e.g. byte 0xA0 — “†” in Mac
 * Roman — would be reported as U+00A0 instead of U+2020).
 */
const MAC_ROMAN_HIGH_TO_UNICODE = [
	0x00c4,
	0x00c5,
	0x00c7,
	0x00c9,
	0x00d1,
	0x00d6,
	0x00dc,
	0x00e1, // 0x80
	0x00e0,
	0x00e2,
	0x00e4,
	0x00e3,
	0x00e5,
	0x00e7,
	0x00e9,
	0x00e8, // 0x88
	0x00ea,
	0x00eb,
	0x00ed,
	0x00ec,
	0x00ee,
	0x00ef,
	0x00f1,
	0x00f3, // 0x90
	0x00f2,
	0x00f4,
	0x00f6,
	0x00f5,
	0x00fa,
	0x00f9,
	0x00fb,
	0x00fc, // 0x98
	0x2020,
	0x00b0,
	0x00a2,
	0x00a3,
	0x00a7,
	0x2022,
	0x00b6,
	0x00df, // 0xA0
	0x00ae,
	0x00a9,
	0x2122,
	0x00b4,
	0x00a8,
	0x2260,
	0x00c6,
	0x00d8, // 0xA8
	0x221e,
	0x00b1,
	0x2264,
	0x2265,
	0x00a5,
	0x00b5,
	0x2202,
	0x2211, // 0xB0
	0x220f,
	0x03c0,
	0x222b,
	0x00aa,
	0x00ba,
	0x03a9,
	0x00e6,
	0x00f8, // 0xB8
	0x00bf,
	0x00a1,
	0x00ac,
	0x221a,
	0x0192,
	0x2248,
	0x2206,
	0x00ab, // 0xC0
	0x00bb,
	0x2026,
	0x00a0,
	0x00c0,
	0x00c3,
	0x00d5,
	0x0152,
	0x0153, // 0xC8
	0x2013,
	0x2014,
	0x201c,
	0x201d,
	0x2018,
	0x2019,
	0x00f7,
	0x25ca, // 0xD0
	0x00ff,
	0x0178,
	0x2044,
	0x20ac,
	0x2039,
	0x203a,
	0xfb01,
	0xfb02, // 0xD8
	0x2021,
	0x00b7,
	0x201a,
	0x201e,
	0x2030,
	0x00c2,
	0x00ca,
	0x00c1, // 0xE0
	0x00cb,
	0x00c8,
	0x00cd,
	0x00ce,
	0x00cf,
	0x00cc,
	0x00d3,
	0x00d4, // 0xE8
	0xf8ff,
	0x00d2,
	0x00da,
	0x00db,
	0x00d9,
	0x0131,
	0x02c6,
	0x02dc, // 0xF0
	0x00af,
	0x02d8,
	0x02d9,
	0x02da,
	0x00b8,
	0x02dd,
	0x02db,
	0x02c7, // 0xF8
];

/**
 * Determine whether a cmap encoding record refers to a genuine Unicode
 * subtable, i.e. one whose character codes are Unicode scalar values.
 *
 *   • platform 0 (Unicode)            — any encoding
 *   • platform 3 (Windows) encoding 0 — Symbol (PUA U+F0xx, still Unicode)
 *   • platform 3 (Windows) encoding 1 — Unicode BMP
 *   • platform 3 (Windows) encoding 10 — Unicode full repertoire
 *
 * Legacy encodings (Mac Roman at platform 1, or Windows DBCS encodings such
 * as Shift-JIS / Big5) are intentionally excluded — their character codes are
 * NOT Unicode scalar values.
 */
function isUnicodeCmapEncoding(platformID, encodingID) {
	if (platformID === 0) return true;
	if (platformID === 3) {
		return encodingID === 0 || encodingID === 1 || encodingID === 10;
	}
	return false;
}

/**
 * Translate a raw character code from a subtable into a Unicode scalar value.
 * For Mac Roman subtables the single-byte value is mapped through the Mac
 * Roman → Unicode table; otherwise the code is already Unicode.
 */
function toUnicodeCodepoint(code, translateMacRoman) {
	if (!translateMacRoman) return code;
	if (code < 0x80) return code;
	if (code <= 0xff) return MAC_ROMAN_HIGH_TO_UNICODE[code - 0x80];
	return code;
}

/**
 * Read a single cmap subtable's character-code → glyph mappings into `map`.
 * When `translateMacRoman` is set, character codes are interpreted as Mac
 * Roman byte values and converted to Unicode before being recorded.
 */
function readSubtableInto(map, subtable, translateMacRoman) {
	let mappingCount = 0;
	for (const range of subtable.groups || subtable.segments || []) {
		const start = range.startCharCode ?? range.startCode;
		const end = range.endCharCode ?? range.endCode;
		if (
			!Number.isInteger(start) ||
			!Number.isInteger(end) ||
			start < 0 ||
			end > 0x10ffff ||
			end < start
		)
			throw new Error('cmap range is outside Unicode bounds.');
		mappingCount += end - start + 1;
		if (mappingCount > 0x110000)
			throw new Error('cmap mapping expansion exceeds Unicode budget.');
	}
	switch (subtable.format) {
		case 0:
			for (let code = 0; code < subtable.glyphIdArray.length; code++) {
				const gid = subtable.glyphIdArray[code];
				if (gid !== 0)
					addToMap(map, gid, toUnicodeCodepoint(code, translateMacRoman));
			}
			break;

		case 4:
			for (const [segmentIndex, seg] of subtable.segments.entries()) {
				for (let c = seg.startCode; c <= seg.endCode; c++) {
					let gid;
					if (seg.idRangeOffset === 0) {
						gid = (c + seg.idDelta) & 0xffff;
					} else {
						// idRangeOffset-based lookup: we need the glyphIdArray
						const idx =
							seg.idRangeOffset / 2 +
							(c - seg.startCode) -
							(subtable.segments.length - segmentIndex);
						gid = subtable.glyphIdArray[idx];
						if (gid !== undefined && gid !== 0) {
							gid = (gid + seg.idDelta) & 0xffff;
						}
					}
					if (gid !== undefined && gid !== 0)
						addToMap(map, gid, toUnicodeCodepoint(c, translateMacRoman));
				}
			}
			break;

		case 6:
			for (let i = 0; i < subtable.glyphIdArray.length; i++) {
				const gid = subtable.glyphIdArray[i];
				if (gid !== 0)
					addToMap(
						map,
						gid,
						toUnicodeCodepoint(subtable.firstCode + i, translateMacRoman),
					);
			}
			break;

		case 12:
			for (const group of subtable.groups) {
				for (let c = group.startCharCode; c <= group.endCharCode; c++) {
					const gid = group.startGlyphID + (c - group.startCharCode);
					if (gid !== 0)
						addToMap(map, gid, toUnicodeCodepoint(c, translateMacRoman));
				}
			}
			break;

		case 13:
			for (const group of subtable.groups) {
				for (let c = group.startCharCode; c <= group.endCharCode; c++) {
					if (group.glyphID !== 0)
						addToMap(
							map,
							group.glyphID,
							toUnicodeCodepoint(c, translateMacRoman),
						);
				}
			}
			break;
		// Format 14 (variation selectors) — skip for simplified mapping
	}
}

/**
 * Build a reverse map: glyphIndex -> array of unicode codepoints.
 *
 * Only genuine Unicode subtables are used so that `glyph.unicode` /
 * `glyph.unicodes` never contain legacy byte values. A legacy Macintosh (Mac
 * Roman) subtable is consulted only as a fallback when the font has no Unicode
 * subtable at all, and then only after translating its single-byte values
 * through the Mac Roman → Unicode mapping table.
 */
export function buildGlyphToUnicodeMap(cmapTable) {
	const map = new Map();
	if (!cmapTable || cmapTable._raw || !cmapTable.subtables) return map;

	const subtables = cmapTable.subtables;
	const records = cmapTable.encodingRecords;

	// Each entry: { index, translateMacRoman }
	let entries;
	if (Array.isArray(records) && records.length > 0) {
		const unicodeIdx = new Set();
		const macRomanIdx = new Set();
		for (const r of records) {
			if (isUnicodeCmapEncoding(r.platformID, r.encodingID)) {
				unicodeIdx.add(r.subtableIndex);
			} else if (r.platformID === 1 && r.encodingID === 0) {
				macRomanIdx.add(r.subtableIndex);
			}
		}

		if (unicodeIdx.size > 0) {
			// Prefer genuine Unicode subtables and ignore everything else.
			entries = [...unicodeIdx].map((index) => ({
				index,
				translateMacRoman: false,
			}));
		} else if (macRomanIdx.size > 0) {
			// No Unicode subtable — fall back to Mac Roman, translated to Unicode.
			entries = [...macRomanIdx].map((index) => ({
				index,
				translateMacRoman: true,
			}));
		} else {
			// No recognized encodings; read all subtables as-is (legacy behavior).
			entries = subtables.map((_, index) => ({
				index,
				translateMacRoman: false,
			}));
		}
	} else {
		// No encoding records (e.g. synthetic cmap from a Type 1 / CFF import).
		// Preserve historical behavior and read all subtables as-is.
		entries = subtables.map((_, index) => ({
			index,
			translateMacRoman: false,
		}));
	}

	for (const { index, translateMacRoman } of entries) {
		const subtable = subtables[index];
		if (subtable) readSubtableInto(map, subtable, translateMacRoman);
	}

	return map;
}

function addToMap(map, glyphIndex, codepoint) {
	if (!map.has(glyphIndex)) {
		map.set(glyphIndex, []);
	}
	const arr = map.get(glyphIndex);
	if (!arr.includes(codepoint)) {
		arr.push(codepoint);
	}
}

/**
 * Get glyph names from post or CFF tables.
 */
export function getGlyphNames(tables, numGlyphs) {
	// post table v2.0 has individual glyph names
	if (
		tables.post &&
		!tables.post._raw &&
		tables.post.glyphNames &&
		tables.post.glyphNames.length > 0
	) {
		return tables.post.glyphNames;
	}

	// CFF charset has glyph names (as SIDs)
	if (tables['CFF '] && !tables['CFF ']._raw) {
		const cff = tables['CFF '];
		if (cff.fonts && cff.fonts[0] && cff.fonts[0].charset) {
			const charset = cff.fonts[0].charset;
			const strings = cff.strings || [];
			// Resolve SIDs: 0-390 are standard CFF strings, 391+ are custom
			const resolved = charset.map((sid) => {
				if (typeof sid === 'string') return sid;
				if (typeof sid === 'number' && sid >= 391) {
					const custom = strings[sid - 391];
					return typeof custom === 'string' && custom !== ''
						? custom
						: String(sid);
				}
				return String(sid);
			});
			return ['.notdef', ...resolved];
		}
	}

	// Fallback: generate generic names
	const names = [];
	for (let i = 0; i < numGlyphs; i++) {
		names.push(i === 0 ? '.notdef' : `glyph${i}`);
	}
	return names;
}

// Disassembly describes the imported bytes, even if either editable program
// is changed before the first read. Keep it enumerable for JSON and cloning.
function deferDisassembly(glyph, bytes) {
	let original = new Uint8Array(bytes);
	let text;
	Object.defineProperty(glyph, 'charStringDisassembly', {
		enumerable: true,
		configurable: true,
		get() {
			if (original) {
				text = disassembleCharString(original);
				original = null;
			}
			return text;
		},
		set(value) {
			// An explicit override is project data, no longer a derived view.
			Object.defineProperty(this, 'charStringDisassembly', {
				value, writable: true, enumerable: true, configurable: true,
			});
		},
	});
}

/**
 * Build the unified simplified glyphs array.
 */
function buildSimplifiedGlyphs(tables, options) {
	const isTrueType = tables.glyf && !tables.glyf._raw;
	const isCFF = tables['CFF '] && !tables['CFF ']._raw;
	const hmtx = tables.hmtx && !tables.hmtx._raw ? tables.hmtx : null;
	const vmtx = tables.vmtx && !tables.vmtx._raw ? tables.vmtx : null;
	const hhea = tables.hhea && !tables.hhea._raw ? tables.hhea : null;
	const vhea = tables.vhea && !tables.vhea._raw ? tables.vhea : null;

	// Determine glyph count
	let numGlyphs = 0;
	if (tables.maxp && !tables.maxp._raw) {
		numGlyphs = tables.maxp.numGlyphs;
	} else if (isTrueType) {
		numGlyphs = tables.glyf.glyphs.length;
	} else if (isCFF) {
		numGlyphs = tables['CFF '].fonts[0].charStrings.length;
	} else if (hmtx) {
		numGlyphs = hmtx.hMetrics.length + (hmtx.leftSideBearings?.length || 0);
	}

	const numberOfHMetrics = hhea ? hhea.numberOfHMetrics : numGlyphs;
	const numberOfVMetrics = vhea ? vhea.numOfLongVerMetrics : 0;

	const unicodeMap = buildGlyphToUnicodeMap(tables.cmap);
	const glyphNames = getGlyphNames(tables, numGlyphs);

	const glyphs = [];
	for (let i = 0; i < numGlyphs; i++) {
		const glyph = {};

		// Name
		if (glyphNames[i]) {
			glyph.name = glyphNames[i];
		}

		// Unicode mapping
		const unicodes = unicodeMap.get(i) || [];
		if (unicodes.length === 1) {
			glyph.unicode = unicodes[0];
		} else if (unicodes.length > 1) {
			glyph.unicode = unicodes[0];
			glyph.unicodes = unicodes;
		} else {
			glyph.unicode = null;
		}

		// Horizontal metrics
		if (hmtx) {
			if (i < numberOfHMetrics) {
				glyph.advanceWidth = hmtx.hMetrics[i].advanceWidth;
				glyph.leftSideBearing = hmtx.hMetrics[i].lsb;
			} else {
				// Use last hMetric's advanceWidth
				glyph.advanceWidth = hmtx.hMetrics[numberOfHMetrics - 1].advanceWidth;
				glyph.leftSideBearing = hmtx.leftSideBearings[i - numberOfHMetrics];
			}
		}

		// Vertical metrics
		if (vmtx) {
			if (i < numberOfVMetrics) {
				glyph.advanceHeight = vmtx.vMetrics[i].advanceHeight;
				glyph.topSideBearing = vmtx.vMetrics[i].topSideBearing;
			} else if (vmtx.topSideBearings) {
				glyph.advanceHeight = vmtx.vMetrics[numberOfVMetrics - 1].advanceHeight;
				glyph.topSideBearing = vmtx.topSideBearings[i - numberOfVMetrics];
			}
		}

		// TrueType outlines
		if (isTrueType) {
			const rawGlyph = tables.glyf.glyphs[i];
			if (rawGlyph && rawGlyph.type === 'simple') {
				glyph.contours = structuredClone(rawGlyph.contours);
				if (rawGlyph.overlapSimple) glyph.overlapSimple = true;
				if (rawGlyph.instructions && rawGlyph.instructions.length > 0) {
					glyph.instructions = rawGlyph.instructions.slice();
				}
			} else if (rawGlyph && rawGlyph.type === 'composite') {
				glyph.components = structuredClone(rawGlyph.components);
				if (rawGlyph.instructions && rawGlyph.instructions.length > 0) {
					glyph.instructions = rawGlyph.instructions.slice();
				}
			}
			// null/empty glyphs have no outline data
		}

		// CFF outlines
		if (isCFF) {
			const cffTable = tables['CFF '];
			const font = cffTable.fonts[0];
			const charStrings = font.charStrings;
			if (charStrings[i]) {
				glyph.charString = charStrings[i].slice();
				deferDisassembly(glyph, charStrings[i]);
				// Interpret bytecode into cubic Bézier contours
				const { globalSubrs, localSubrs } = getCFFGlyphContext(cffTable, i);
				const result = interpretCharString(
					charStrings[i],
					globalSubrs,
					localSubrs,
					options,
				);
				if (result.contours.length > 0) {
					glyph.contours = result.contours;
				}
			}
		}

		glyphs.push(glyph);
	}

	return glyphs;
}

// ===========================================================================
//  KERNING
// ===========================================================================

/**
 * Extract kerning from all available sources (GPOS and kern table),
 * resolved to glyph names.
 *
 * Returns both individual pairs and a class-based representation:
 *   - `pairs`  : flat `{ left, right, value }` entries from inherently
 *                individual sources (PairPos Format 1, kern Format 0/1).
 *   - `classes`: a `kerningClasses` object `{ leftClasses, rightClasses,
 *                pairs }` built from class-based sources (GPOS PairPos
 *                Format 2, kern Format 2/3) WITHOUT permuting every member
 *                pair. `null` when no class-based kerning exists.
 *
 * GPOS takes priority over the legacy kern table on conflict.
 *
 * @returns {{ pairs: Array, classes: object|null }}
 */
export function extractKerning(tables, glyphs) {
	const gpos = extractGPOSKerning(tables, glyphs);
	const kern = extractKernTableKerning(tables, glyphs);

	// Merge individual pairs: GPOS wins on conflict, dedup by (left, right)
	const seen = new Map();
	for (const p of gpos.pairs) {
		const key = `${p.left}\0${p.right}`;
		// Later class lookups can contain zero masks for an earlier exception.
		if (p.value !== 0 || !seen.has(key)) seen.set(key, p);
	}
	for (const p of kern.pairs) {
		const key = `${p.left}\0${p.right}`;
		if (!seen.has(key)) seen.set(key, p);
	}
	const pairs = Array.from(seen.values());

	// Class-based data: prefer GPOS; fall back to kern table classes. Each is an
	// array of subtable groups (one per source PairPos Format 2 / kern class
	// subtable), preserving the original grouping so it round-trips faithfully.
	const classes =
		(gpos.classes && gpos.classes.length ? gpos.classes : null) ||
		(kern.classes && kern.classes.length ? kern.classes : null) ||
		null;

	return { pairs, classes };
}

/**
 * Build a single class-based kerning group (one subtable) from a class matrix,
 * materialising only the classes actually referenced by a non-zero value.
 * Shared by GPOS Format 2 and kern Format 2/3 extraction.
 *
 * Each group is self-contained: `{ leftClasses, rightClasses, pairs }`. Class
 * names are derived from the source class index (`kern_L{c1}` / `kern_R{c2}`)
 * so the representation is stable across export → import round-trips. Singleton
 * classes are emitted as bare glyph names rather than `@class` references.
 *
 * @param {object} opts
 * @param {Map<number,string[]>} opts.leftMembers  - left class index → names
 * @param {Map<number,string[]>} opts.rightMembers - right class index → names
 * @param {number} opts.leftCount
 * @param {number} opts.rightCount
 * @param {(c1:number,c2:number)=>number} opts.valueAt
 * @returns {object|null} a group object, or null when nothing was emitted
 */
function buildKerningClassGroup(opts) {
	const { leftMembers, rightMembers, leftCount, rightCount, valueAt } = opts;
	const group = { leftClasses: {}, rightClasses: {}, pairs: [] };
	const leftCache = new Map();
	const rightCache = new Map();

	const resolveRef = (idx, members, cache, classDict, prefix) => {
		const existing = cache.get(idx);
		if (existing !== undefined) return existing;
		let ref;
		if (members.length === 1) {
			ref = members[0]; // bare glyph name
		} else {
			const name = `${prefix}${idx}`;
			classDict[name] = members;
			ref = `@${name}`;
		}
		cache.set(idx, ref);
		return ref;
	};

	for (let c1 = 0; c1 < leftCount; c1++) {
		const lmembers = leftMembers.get(c1);
		if (!lmembers || lmembers.length === 0) continue;
		for (let c2 = 0; c2 < rightCount; c2++) {
			const value = valueAt(c1, c2);
			if (!value) continue;
			const rmembers = rightMembers.get(c2);
			if (!rmembers || rmembers.length === 0) continue;
			const left = resolveRef(
				c1,
				lmembers,
				leftCache,
				group.leftClasses,
				'kern_L',
			);
			const right = resolveRef(
				c2,
				rmembers,
				rightCache,
				group.rightClasses,
				'kern_R',
			);
			group.pairs.push({ left, right, value });
		}
	}

	return group.pairs.length > 0 ? group : null;
}

/**
 * Extract kerning from GPOS PairPos lookups tagged with the 'kern' feature.
 * @returns {{ pairs: Array, classes: object|null }}
 */
function extractGPOSKerning(tables, glyphs) {
	const gpos = tables.GPOS;
	const empty = { pairs: [], classes: null };
	if (!gpos || gpos._raw || !gpos.featureList || !gpos.lookupList) return empty;

	// Find 'kern' feature lookup indices
	const kernLookupIndices = new Set();
	for (const rec of gpos.featureList.featureRecords) {
		if (rec.featureTag === 'kern') {
			for (const idx of rec.feature.lookupListIndices) {
				kernLookupIndices.add(idx);
			}
		}
	}
	if (kernLookupIndices.size === 0) return empty;

	const pairs = [];
	const groups = [];
	for (const idx of kernLookupIndices) {
		const lookup = gpos.lookupList.lookups[idx];
		if (!lookup || lookup.lookupType !== 2) continue; // PairPos only

		const hasClasses = lookup.subtables.some((st) => st.format === 2);
		for (const st of lookup.subtables) {
			if (st.format === 1) {
				extractPairPosFormat1(st, glyphs, pairs, hasClasses);
			} else if (st.format === 2) {
				const grp = extractPairPosFormat2(st, glyphs);
				if (grp) groups.push(grp);
			}
		}
	}
	return { pairs, classes: groups.length ? groups : null };
}

/**
 * Extract pairs from GPOS PairPos Format 1 (individual glyph pairs).
 */
function extractPairPosFormat1(st, glyphs, pairs, hasClasses) {
	const covGlyphs = expandCoverage(st.coverage);
	for (let i = 0; i < covGlyphs.length && i < st.pairSets.length; i++) {
		const leftGlyph = covGlyphs[i];
		const leftName = glyphs[leftGlyph]?.name || `glyph${leftGlyph}`;
		for (const pvr of st.pairSets[i]) {
			const value = pvr.value1?.xAdvance;
			if (value === undefined || (value === 0 && !hasClasses)) continue;
			const rightName =
				glyphs[pvr.secondGlyph]?.name || `glyph${pvr.secondGlyph}`;
			pairs.push({ left: leftName, right: rightName, value });
		}
	}
}

/**
 * Extract class-based kerning from GPOS PairPos Format 2 into a single
 * kerningClasses group (no member-pair permutation).
 * @returns {object|null} a group, or null when nothing was emitted
 */
function extractPairPosFormat2(st, glyphs) {
	const glyphToClass1 = buildClassMap(st.classDef1, glyphs.length);
	const glyphToClass2 = buildClassMap(st.classDef2, glyphs.length);

	// class 1 members come only from the coverage; class 2 members from all glyphs
	const covSet = new Set(expandCoverage(st.coverage));
	const leftMembers = new Map();
	for (const g of covSet) {
		const c1 = glyphToClass1.get(g) ?? 0;
		if (!leftMembers.has(c1)) leftMembers.set(c1, []);
		leftMembers.get(c1).push(glyphs[g]?.name || `glyph${g}`);
	}
	const rightMembers = new Map();
	for (let g = 0; g < glyphs.length; g++) {
		const c2 = glyphToClass2.get(g) ?? 0;
		if (!rightMembers.has(c2)) rightMembers.set(c2, []);
		rightMembers.get(c2).push(glyphs[g]?.name || `glyph${g}`);
	}

	return buildKerningClassGroup({
		leftMembers,
		rightMembers,
		leftCount: st.class1Count,
		rightCount: st.class2Count,
		valueAt: (c1, c2) => st.class1Records[c1]?.[c2]?.value1?.xAdvance || 0,
	});
}

/**
 * Expand a Coverage table to an array of glyph indices.
 */
function expandCoverage(coverage) {
	if (coverage.format === 1) return coverage.glyphs;
	if (coverage.format === 2) {
		const result = [];
		for (const range of coverage.ranges) {
			for (let g = range.startGlyphID; g <= range.endGlyphID; g++) {
				result.push(g);
			}
		}
		return result;
	}
	return [];
}

/**
 * Build a Map<glyphIndex, classIndex> from a ClassDef table.
 */
function buildClassMap(classDef, numGlyphs) {
	const map = new Map();
	if (classDef.format === 1) {
		for (let i = 0; i < classDef.classValues.length; i++) {
			map.set(classDef.startGlyphID + i, classDef.classValues[i]);
		}
	} else if (classDef.format === 2) {
		for (const range of classDef.ranges) {
			for (let g = range.startGlyphID; g <= range.endGlyphID; g++) {
				map.set(g, range.class);
			}
		}
	}
	return map;
}

/**
 * Extract kerning from the legacy kern table (all supported formats).
 * @returns {{ pairs: Array, classes: object|null }}
 */
function extractKernTableKerning(tables, glyphs) {
	const kern = tables.kern;
	if (!kern || kern._raw || !kern.subtables)
		return { pairs: [], classes: null };

	const pairs = [];
	const groups = [];
	for (const subtable of kern.subtables) {
		if (subtable._raw) continue;

		if (subtable.format === 0 && subtable.pairs) {
			// Format 0: ordered pair list (OT and Apple) — individual pairs
			for (const pair of subtable.pairs) {
				const leftName = glyphs[pair.left]?.name || `glyph${pair.left}`;
				const rightName = glyphs[pair.right]?.name || `glyph${pair.right}`;
				pairs.push({
					left: leftName,
					right: rightName,
					value: pair.value,
				});
			}
		} else if (subtable.format === 2 && subtable.values) {
			// Format 2: class-based n×m array (OT and Apple)
			const grp = extractKernFormat2Pairs(subtable, glyphs);
			if (grp) groups.push(grp);
		} else if (subtable.format === 3 && subtable.kernValues) {
			// Format 3: compact class-based (Apple)
			const grp = extractKernFormat3Pairs(subtable, glyphs);
			if (grp) groups.push(grp);
		} else if (subtable.format === 1 && subtable.states) {
			// Format 1: state table contextual kerning (Apple) — best-effort
			extractKernFormat1Pairs(subtable, glyphs, pairs);
		}
	}

	return { pairs, classes: groups.length ? groups : null };
}

/**
 * Extract class-based kerning from kern Format 2 (n×m array) into a single
 * kerningClasses group (no member-pair permutation).
 * Left/right class tables map glyphs to row/column indices.
 * @returns {object|null} a group, or null when nothing was emitted
 */
function extractKernFormat2Pairs(subtable, glyphs) {
	const {
		leftClassTable,
		rightClassTable,
		rowWidth,
		kerningArrayOffset,
		values,
	} = subtable;
	if (!values) return null;

	const nRightClasses = rowWidth > 0 ? rowWidth / 2 : 0;

	// Build glyph → class index maps
	// Left offsets are pre-multiplied by rowWidth, offset from kerningArrayOffset
	const leftMembers = new Map();
	for (let i = 0; i < leftClassTable.nGlyphs; i++) {
		const g = leftClassTable.firstGlyph + i;
		const rawOffset = leftClassTable.offsets[i] || 0;
		// Left class = (offset - kerningArrayOffset) / rowWidth
		const classIdx =
			rowWidth > 0
				? Math.floor((rawOffset - kerningArrayOffset) / rowWidth)
				: 0;
		if (classIdx >= 0 && classIdx < values.length) {
			if (!leftMembers.has(classIdx)) leftMembers.set(classIdx, []);
			leftMembers.get(classIdx).push(glyphs[g]?.name || `glyph${g}`);
		}
	}

	// Right offsets are pre-multiplied by 2 (sizeof int16)
	const rightMembers = new Map();
	for (let i = 0; i < rightClassTable.nGlyphs; i++) {
		const g = rightClassTable.firstGlyph + i;
		const rawOffset = rightClassTable.offsets[i] || 0;
		const classIdx = Math.floor(rawOffset / 2);
		if (classIdx >= 0 && classIdx < nRightClasses) {
			if (!rightMembers.has(classIdx)) rightMembers.set(classIdx, []);
			rightMembers.get(classIdx).push(glyphs[g]?.name || `glyph${g}`);
		}
	}

	return buildKerningClassGroup({
		leftMembers,
		rightMembers,
		leftCount: values.length,
		rightCount: nRightClasses,
		valueAt: (lc, rc) => values[lc]?.[rc] || 0,
	});
}

/**
 * Extract class-based kerning from kern Format 3 (compact class-based) into a
 * single kerningClasses group (no member-pair permutation).
 * value = kernValues[kernIndices[leftClass[L] * rightClassCount + rightClass[R]]]
 * @returns {object|null} a group, or null when nothing was emitted
 */
function extractKernFormat3Pairs(subtable, glyphs) {
	const {
		glyphCount,
		leftClassCount,
		rightClassCount,
		kernValues,
		leftClasses,
		rightClasses,
		kernIndices,
	} = subtable;

	const maxGlyph = Math.min(glyphCount, glyphs.length);

	const leftMembers = new Map();
	const rightMembers = new Map();
	for (let g = 0; g < maxGlyph; g++) {
		const lc = leftClasses[g];
		if (lc < leftClassCount) {
			if (!leftMembers.has(lc)) leftMembers.set(lc, []);
			leftMembers.get(lc).push(glyphs[g]?.name || `glyph${g}`);
		}
		const rc = rightClasses[g];
		if (rc < rightClassCount) {
			if (!rightMembers.has(rc)) rightMembers.set(rc, []);
			rightMembers.get(rc).push(glyphs[g]?.name || `glyph${g}`);
		}
	}

	return buildKerningClassGroup({
		leftMembers,
		rightMembers,
		leftCount: leftClassCount,
		rightCount: rightClassCount,
		valueAt: (lc, rc) => {
			const kernIdx = kernIndices[lc * rightClassCount + rc];
			if (kernIdx === undefined || kernIdx >= kernValues.length) return 0;
			return kernValues[kernIdx] || 0;
		},
	});
}

/**
 * Extract pairs from Apple kern Format 1 (state table) — best-effort.
 * Simulates the state machine for each ordered glyph pair in the class table.
 * This is lossy — contextual rules involving 3+ glyph sequences can't be
 * represented as simple pairs.
 */
function extractKernFormat1Pairs(subtable, glyphs, pairs) {
	const {
		stateSize,
		classTable,
		states,
		entryTable,
		valueTable,
		stateArrayOffset,
	} = subtable;
	if (!classTable || !states || !entryTable || !valueTable) return;
	if (states.length === 0 || stateSize === 0) return;

	// Build glyph → class map (classes 0–3 are reserved: EOT, OOB, deleted, EOL)
	const glyphToClass = new Map();
	for (let i = 0; i < classTable.nGlyphs; i++) {
		const g = classTable.firstGlyph + i;
		const c = classTable.classArray[i];
		if (c >= 4) {
			// only user-defined classes
			glyphToClass.set(g, c);
		}
	}

	// Collect all glyphs with assigned classes
	const classGlyphs = Array.from(glyphToClass.keys());
	if (classGlyphs.length === 0) return;

	// Simulate for each pair of classified glyphs
	for (const leftGlyph of classGlyphs) {
		for (const rightGlyph of classGlyphs) {
			const value = simulateKernFormat1(
				leftGlyph,
				rightGlyph,
				glyphToClass,
				states,
				entryTable,
				valueTable,
				stateSize,
				stateArrayOffset,
			);
			if (value !== 0) {
				const leftName = glyphs[leftGlyph]?.name || `glyph${leftGlyph}`;
				const rightName = glyphs[rightGlyph]?.name || `glyph${rightGlyph}`;
				pairs.push({ left: leftName, right: rightName, value });
			}
		}
	}
}

/**
 * Simulate the Apple kern Format 1 state machine for a two-glyph sequence.
 * Returns the total kerning value applied to the first glyph.
 */
function simulateKernFormat1(
	leftGlyph,
	rightGlyph,
	glyphToClass,
	states,
	entryTable,
	valueTable,
	stateSize,
	stateArrayOffset,
) {
	let stateIdx = 0; // start-of-text state
	let totalKern = 0;
	const kernStack = [];

	const sequence = [leftGlyph, rightGlyph];

	for (const glyph of sequence) {
		const glyphClass = glyphToClass.get(glyph) ?? 1; // 1 = out-of-bounds
		if (glyphClass >= stateSize || stateIdx >= states.length) break;

		const entryIdx = states[stateIdx][glyphClass];
		if (entryIdx === undefined || entryIdx >= entryTable.length) break;

		const entry = entryTable[entryIdx];
		const push = (entry.flags & 0x8000) !== 0;
		const valueOffset = entry.flags & 0x3fff;

		if (push) {
			kernStack.push(glyph);
		}

		if (valueOffset > 0 && kernStack.length > 0) {
			// valueOffset is byte offset from start of subtable to value table;
			// convert to index into our valueTable array
			const baseIdx = Math.floor((valueOffset - (valueTable._offset || 0)) / 2);
			for (let k = 0; k < kernStack.length; k++) {
				const vidx = baseIdx + k;
				if (vidx >= 0 && vidx < valueTable.length) {
					const v = valueTable[vidx];
					// Check for end-of-list marker (odd value)
					const isLast = (v & 1) !== 0;
					totalKern += isLast ? v & ~1 : v;
					if (isLast) break;
				}
			}
			kernStack.length = 0;
		}

		// Advance state: newStateOffset is byte offset from stateArrayOffset
		const newStateByteOffset = entry.newStateOffset;
		stateIdx =
			stateSize > 0
				? Math.floor((newStateByteOffset - stateArrayOffset) / stateSize)
				: 0;
		if (stateIdx < 0 || stateIdx >= states.length) stateIdx = 0;
	}

	return totalKern;
}

// ===========================================================================
//  VARIABLE FONT
// ===========================================================================

/**
 * Extract variation axes from fvar, resolving nameIDs to strings.
 */
export function extractAxes(tables) {
	const fvar = tables.fvar;
	if (!fvar || fvar._raw || !fvar.axes) return [];

	return fvar.axes.map((axis) => ({
		tag: axis.axisTag,
		name: getBestName(tables.name, axis.axisNameID) || axis.axisTag,
		min: axis.minValue,
		default: axis.defaultValue,
		max: axis.maxValue,
		hidden: (axis.flags & 0x0001) !== 0,
	}));
}

/**
 * Extract named instances from fvar, resolving nameIDs to strings.
 */
export function extractInstances(tables) {
	const fvar = tables.fvar;
	if (!fvar || fvar._raw || !fvar.instances) return [];

	const axes = fvar.axes;
	return fvar.instances.map((inst) => {
		const coordinates = {};
		for (let j = 0; j < axes.length; j++) {
			coordinates[axes[j].axisTag] = inst.coordinates[j];
		}
		const instance = {
			name:
				getBestName(tables.name, inst.subfamilyNameID) ||
				`Instance ${inst.subfamilyNameID}`,
			coordinates,
		};
		if (inst.postScriptNameID !== undefined) {
			const psName = getBestName(tables.name, inst.postScriptNameID);
			if (psName) instance.postScriptName = psName;
		}
		return instance;
	});
}

/**
 * MVAR value tag → human-readable metric name mapping.
 * Spec: https://learn.microsoft.com/en-us/typography/opentype/spec/mvar
 */
const MVAR_TAG_NAMES = {
	hasc: 'ascender',
	hdsc: 'descender',
	hlgp: 'lineGap',
	hcla: 'caretSlopeRise',
	hcld: 'caretSlopeRun',
	hcof: 'caretOffset',
	hcrn: 'hCaretRun',
	hcrs: 'hCaretRise',
	vasc: 'vAscender',
	vdsc: 'vDescender',
	vlgp: 'vLineGap',
	xhgt: 'xHeight',
	cpht: 'capHeight',
	sbxs: 'subscriptXSize',
	sbys: 'subscriptYSize',
	sbxo: 'subscriptXOffset',
	sbyo: 'subscriptYOffset',
	spxs: 'superscriptXSize',
	spys: 'superscriptYSize',
	spxo: 'superscriptXOffset',
	spyo: 'superscriptYOffset',
	strs: 'strikeoutSize',
	stro: 'strikeoutOffset',
	unds: 'underlineSize',
	undo: 'underlineOffset',
	gsp0: 'gaspRange0',
	gsp1: 'gaspRange1',
	gsp2: 'gaspRange2',
	gsp3: 'gaspRange3',
	gsp4: 'gaspRange4',
	gsp5: 'gaspRange5',
	gsp6: 'gaspRange6',
	gsp7: 'gaspRange7',
	gsp8: 'gaspRange8',
	gsp9: 'gaspRange9',
};

/** Reverse map: human metric name → MVAR tag. */
const MVAR_NAME_TAGS = Object.fromEntries(
	Object.entries(MVAR_TAG_NAMES).map(([tag, name]) => [name, tag]),
);

// Export for expand.js
export { MVAR_NAME_TAGS };

/**
 * Extract axis coordinate mapping from the avar table.
 * Returns an object keyed by axis tag with arrays of {from, to} pairs,
 * or null if there is no avar data or axes to correlate with.
 */
export function extractAxisMapping(tables) {
	const avar = tables.avar;
	const fvar = tables.fvar;
	if (!avar || avar._raw || !avar.segmentMaps) return null;
	if (!fvar || fvar._raw || !fvar.axes) return null;

	const mapping = {};
	const axes = fvar.axes;

	for (let i = 0; i < avar.segmentMaps.length && i < axes.length; i++) {
		const segMap = avar.segmentMaps[i];
		if (!segMap.axisValueMaps || segMap.axisValueMaps.length === 0) continue;

		// Skip identity mappings (only -1→-1, 0→0, 1→1)
		const maps = segMap.axisValueMaps;
		const isIdentity =
			maps.length === 3 &&
			maps[0].fromCoordinate === -1 &&
			maps[0].toCoordinate === -1 &&
			maps[1].fromCoordinate === 0 &&
			maps[1].toCoordinate === 0 &&
			maps[2].fromCoordinate === 1 &&
			maps[2].toCoordinate === 1;
		if (isIdentity) continue;

		mapping[axes[i].axisTag] = maps.map((m) => ({
			from: m.fromCoordinate,
			to: m.toCoordinate,
		}));
	}

	return Object.keys(mapping).length > 0 ? mapping : null;
}

/**
 * Extract style attributes from the STAT table.
 * Returns a simplified axisStyles object with designAxes info embedded,
 * or null if there is no STAT table.
 */
export function extractAxisStyles(tables) {
	const stat = tables.STAT;
	const fvar = tables.fvar;
	if (!stat || stat._raw) return null;

	// Build axis tag lookup from STAT designAxes
	const statAxes = stat.designAxes || [];
	const fvarAxes = fvar?.axes || [];

	const result = {};

	// Elided fallback name
	if (stat.elidedFallbackNameID !== undefined) {
		result.elidedFallbackName =
			getBestName(tables.name, stat.elidedFallbackNameID) || 'Regular';
	}

	// Convert axis value tables to simplified form
	if (stat.axisValues && stat.axisValues.length > 0) {
		result.values = stat.axisValues.map((av) => {
			const resolveAxisTag = (axisIndex) => {
				// Prefer STAT designAxes, fallback to fvar
				if (axisIndex < statAxes.length) return statAxes[axisIndex].axisTag;
				if (axisIndex < fvarAxes.length) return fvarAxes[axisIndex].axisTag;
				return `axis${axisIndex}`;
			};

			const name = getBestName(tables.name, av.valueNameID) || '';
			const base = { name, flags: av.flags };

			switch (av.format) {
				case 1:
					return {
						...base,
						axis: resolveAxisTag(av.axisIndex),
						value: av.value,
					};
				case 2:
					return {
						...base,
						axis: resolveAxisTag(av.axisIndex),
						range: [av.rangeMinValue, av.nominalValue, av.rangeMaxValue],
					};
				case 3:
					return {
						...base,
						axis: resolveAxisTag(av.axisIndex),
						value: av.value,
						linkedValue: av.linkedValue,
					};
				case 4: {
					const values = {};
					for (const entry of av.axisValues) {
						values[resolveAxisTag(entry.axisIndex)] = entry.value;
					}
					return { ...base, values };
				}
				default:
					// Preserve unknown formats as-is
					return { ...base, _raw: av };
			}
		});
	}

	return result;
}

/**
 * Extract metric variations from the MVAR table.
 * Resolves the ItemVariationStore indirection into direct region→delta mappings.
 * Returns null if there is no MVAR table or no variation data.
 */
export function extractMetricVariations(tables) {
	const mvar = tables.MVAR;
	const fvar = tables.fvar;
	if (!mvar || mvar._raw || !mvar.itemVariationStore) return null;
	if (!fvar || fvar._raw || !fvar.axes) return null;

	const ivs = mvar.itemVariationStore;
	const regionList = ivs.variationRegionList;
	const fvarAxes = fvar.axes;

	// Build simplified regions: convert axis-indexed arrays to tag-keyed objects
	const regions = regionList.regions.map((region) => {
		const axes = {};
		for (let a = 0; a < region.regionAxes.length && a < fvarAxes.length; a++) {
			const ra = region.regionAxes[a];
			// Skip axes with no influence (all zeros = neutral)
			if (ra.startCoord === 0 && ra.peakCoord === 0 && ra.endCoord === 0) {
				continue;
			}
			axes[fvarAxes[a].axisTag] = [ra.startCoord, ra.peakCoord, ra.endCoord];
		}
		return { axes };
	});

	// Resolve each value record's deltas through the IVS
	const metrics = {};
	for (const rec of mvar.valueRecords) {
		const humanName = MVAR_TAG_NAMES[rec.valueTag] || rec.valueTag;
		const outer = rec.deltaSetOuterIndex;
		const inner = rec.deltaSetInnerIndex;

		const ivd = ivs.itemVariationData[outer];
		if (!ivd || inner >= ivd.deltaSets.length) continue;

		const deltaRow = ivd.deltaSets[inner];
		const deltas = [];
		for (let r = 0; r < ivd.regionIndexes.length; r++) {
			const delta = deltaRow[r];
			if (delta !== 0) {
				deltas.push({ region: ivd.regionIndexes[r], delta });
			}
		}

		if (deltas.length > 0) {
			metrics[humanName] = deltas;
		}
	}

	if (Object.keys(metrics).length === 0) return null;

	return { regions, metrics };
}

// ===========================================================================
//  TIMESTAMP CONVERSION
// ===========================================================================

/**
 * OpenType epoch: 1904-01-01 00:00:00 UTC in milliseconds from Unix epoch.
 */
const OT_EPOCH_MS = Date.UTC(1904, 0, 1, 0, 0, 0);

/**
 * Convert an OpenType longdatetime (BigInt, seconds since 1904) to ISO 8601 string.
 * Returns undefined if the input is null/undefined/0.
 */
export function longdatetimeToISO(value) {
	if (value === undefined || value === null) return undefined;
	const bigVal = typeof value === 'bigint' ? value : BigInt(value);
	if (bigVal === 0n) return undefined;
	const ms = Number(bigVal) * 1000 + OT_EPOCH_MS;
	if (!Number.isFinite(ms) || ms < -8640000000000000 || ms > 8640000000000000) {
		return undefined;
	}
	return new Date(ms).toISOString();
}

/**
 * Convert an ISO 8601 string to OpenType longdatetime (BigInt).
 */
export function isoToLongdatetime(isoString) {
	if (!isoString) return 0n;
	const ms = Date.parse(isoString);
	if (isNaN(ms)) return 0n;
	return BigInt(Math.floor((ms - OT_EPOCH_MS) / 1000));
}

// ===========================================================================
//  GSUB SUBSTITUTION EXTRACTION
// ===========================================================================

/** GSUB lookup types that can be simplified. */
const SIMPLIFIABLE_GSUB_TYPES = new Set([1, 2, 3, 4, 8]);

/**
 * Extract GSUB substitution rules into simplified form.
 * Types 1-4 and 8 are decomposed. Types 5/6 (contextual) are preserved
 * as raw lookups for lossless round-trip.
 *
 * @param {object} gsub - Parsed GSUB table.
 * @param {object[]} glyphs - Simplified glyphs array (for name resolution).
 * @returns {{ substitutions: object[], rawLookups: object[] }}
 */
export function extractSubstitutions(gsub, glyphs) {
	const substitutions = [];
	const rawLookups = [];

	if (!gsub.featureList || !gsub.lookupList) {
		return { substitutions, rawLookups };
	}

	// Build feature→lookup mapping: for each feature, which lookups it uses
	// and what script/language associations it has.
	const featureInfo = buildFeatureInfo(gsub);

	// Classify each lookup
	const lookups = gsub.lookupList.lookups;
	const simplifiedLookupIndices = new Set();
	const contextualTargets = collectContextualLookupTargets(lookups);

	for (let i = 0; i < lookups.length; i++) {
		const lookup = lookups[i];
		if (!lookup) continue;
		const featureRefs = featureInfo.lookupToFeatures.get(i) || [];
		const uniqueFeatures = deduplicateFeatureRefs(featureRefs);
		const effectiveFeatures = uniqueFeatures.length
			? uniqueFeatures
			: [
					{
						featureTag: 'DFLT',
						script: 'DFLT',
						language: null,
						allScripts: undefined,
					},
				];

		if (lookup.lookupType === 5 || lookup.lookupType === 6) {
			let supported = true;
			const extracted = [];
			const usedHelpers = new Set();
			for (const ref of effectiveFeatures) {
				const result = extractContextualLookup(lookup, i, lookups, glyphs, ref);
				if (!result) {
					supported = false;
					break;
				}
				extracted.push(...result.rules);
				for (const helper of result.usedHelpers) usedHelpers.add(helper);
			}
			if (supported) {
				substitutions.push(...extracted);
				simplifiedLookupIndices.add(i);
				for (const helper of usedHelpers) simplifiedLookupIndices.add(helper);
			}
			continue;
		}

		if (
			SIMPLIFIABLE_GSUB_TYPES.has(lookup.lookupType) &&
			(!contextualTargets.has(i) || featureRefs.length > 0)
		) {
			for (const ref of uniqueFeatures) {
				const rules = extractLookupSubstitutions(
					lookup,
					glyphs,
					ref.featureTag,
					ref.script,
					ref.language,
					ref.allScripts,
					i,
				);
				substitutions.push(...rules);
			}

			// If no feature references this lookup, still extract with defaults
			if (uniqueFeatures.length === 0) {
				const rules = extractLookupSubstitutions(
					lookup,
					glyphs,
					'DFLT',
					'DFLT',
					null,
					undefined,
					i,
				);
				substitutions.push(...rules);
			}

			simplifiedLookupIndices.add(i);
		}
	}

	// Preserve contextual lookups, their helper lookups, and any unhandled types.
	// A type 1-4 helper invoked by type 5/6 is conditional and must not also be
	// exposed as an unconditional simplified substitution.
	for (let i = 0; i < lookups.length; i++) {
		if (!simplifiedLookupIndices.has(i) && lookups[i]) {
			rawLookups.push({
				index: i,
				lookup: lookups[i],
				features: featureInfo.lookupToFeatures.get(i) || [],
			});
		}
	}

	return { substitutions, rawLookups };
}

function extractContextualLookup(lookup, lookupIndex, lookups, glyphs, ref) {
	const rules = [];
	const usedHelpers = new Set();
	for (const subtable of lookup.subtables || []) {
		const matches = extractContextMatches(subtable, lookup.lookupType, glyphs);
		if (!matches) return null;
		for (const match of matches) {
			const actions = [];
			for (const record of match.records) {
				const helper = lookups[record.lookupListIndex];
				if (!helper || !SIMPLIFIABLE_GSUB_TYPES.has(helper.lookupType)) {
					return null;
				}
				const helperRules = extractLookupSubstitutions(
					helper,
					glyphs,
					ref.featureTag,
					ref.script,
					ref.language,
					undefined,
					record.lookupListIndex,
				).map(stripRuleContext);
				if (helperRules.length === 0) return null;
				actions.push({
					at: record.sequenceIndex,
					lookup: lookupMetadata(helper, record.lookupListIndex),
					substitutions: helperRules,
				});
				usedHelpers.add(record.lookupListIndex);
			}
			const rule = {
				type: 'contextual',
				feature: ref.featureTag,
				script: ref.script,
				language: ref.language,
				backtrack: match.backtrack,
				input: match.input,
				lookahead: match.lookahead,
				actions,
				lookup: lookupMetadata(lookup, lookupIndex),
			};
			if (ref.allScripts) rule.allScripts = ref.allScripts;
			rules.push(rule);
		}
	}
	return { rules, usedHelpers };
}

function lookupMetadata(lookup, id) {
	const metadata = { id, flags: lookup.lookupFlag || 0 };
	if (lookup.markFilteringSet !== undefined) {
		metadata.markFilteringSet = lookup.markFilteringSet;
	}
	if (lookup.useExtension) metadata.useExtension = true;
	return metadata;
}

function stripRuleContext(rule) {
	const { feature, script, language, allScripts, lookup, ...substitution } =
		rule;
	return substitution;
}

function extractContextMatches(subtable, lookupType, glyphs) {
	const emptyContext = { backtrack: [], lookahead: [] };
	if (lookupType === 5 && subtable.format === 1) {
		const firstGlyphs = expandCoverage(subtable.coverage);
		const matches = [];
		for (let i = 0; i < (subtable.seqRuleSets || []).length; i++) {
			for (const rule of subtable.seqRuleSets[i] || []) {
				matches.push({
					...emptyContext,
					input: [
						[glyphName(glyphs, firstGlyphs[i])],
						...rule.inputSequence.map((gid) => [glyphName(glyphs, gid)]),
					],
					records: rule.seqLookupRecords || [],
				});
			}
		}
		return matches;
	}
	if (lookupType === 5 && subtable.format === 2) {
		const classMembers = buildClassMembers(subtable.classDef, glyphs);
		const coverage = new Set(expandCoverage(subtable.coverage));
		const matches = [];
		for (let i = 0; i < (subtable.classSeqRuleSets || []).length; i++) {
			for (const rule of subtable.classSeqRuleSets[i] || []) {
				matches.push({
					...emptyContext,
					input: [
						(classMembers.get(i) || []).filter((name) =>
							coverage.has(glyphIndexByName(glyphs, name)),
						),
						...rule.inputSequence.map(
							(classId) => classMembers.get(classId) || [],
						),
					],
					records: rule.seqLookupRecords || [],
				});
			}
		}
		return matches;
	}
	if (lookupType === 5 && subtable.format === 3) {
		return [
			{
				...emptyContext,
				input: subtable.coverages.map((coverage) =>
					expandCoverage(coverage).map((gid) => glyphName(glyphs, gid)),
				),
				records: subtable.seqLookupRecords || [],
			},
		];
	}
	if (lookupType === 6 && subtable.format === 1) {
		const firstGlyphs = expandCoverage(subtable.coverage);
		const matches = [];
		for (let i = 0; i < (subtable.chainedSeqRuleSets || []).length; i++) {
			for (const rule of subtable.chainedSeqRuleSets[i] || []) {
				matches.push({
					backtrack: rule.backtrackSequence.map((gid) => [
						glyphName(glyphs, gid),
					]),
					input: [
						[glyphName(glyphs, firstGlyphs[i])],
						...rule.inputSequence.map((gid) => [glyphName(glyphs, gid)]),
					],
					lookahead: rule.lookaheadSequence.map((gid) => [
						glyphName(glyphs, gid),
					]),
					records: rule.seqLookupRecords || [],
				});
			}
		}
		return matches;
	}
	if (lookupType === 6 && subtable.format === 2) {
		const backtrack = buildClassMembers(subtable.backtrackClassDef, glyphs);
		const input = buildClassMembers(subtable.inputClassDef, glyphs);
		const lookahead = buildClassMembers(subtable.lookaheadClassDef, glyphs);
		const coverage = new Set(expandCoverage(subtable.coverage));
		const matches = [];
		for (let i = 0; i < (subtable.chainedClassSeqRuleSets || []).length; i++) {
			for (const rule of subtable.chainedClassSeqRuleSets[i] || []) {
				matches.push({
					backtrack: rule.backtrackSequence.map(
						(classId) => backtrack.get(classId) || [],
					),
					input: [
						(input.get(i) || []).filter((name) =>
							coverage.has(glyphIndexByName(glyphs, name)),
						),
						...rule.inputSequence.map((classId) => input.get(classId) || []),
					],
					lookahead: rule.lookaheadSequence.map(
						(classId) => lookahead.get(classId) || [],
					),
					records: rule.seqLookupRecords || [],
				});
			}
		}
		return matches;
	}
	if (lookupType === 6 && subtable.format === 3) {
		return [
			{
				backtrack: subtable.backtrackCoverages.map((coverage) =>
					expandCoverage(coverage).map((gid) => glyphName(glyphs, gid)),
				),
				input: subtable.inputCoverages.map((coverage) =>
					expandCoverage(coverage).map((gid) => glyphName(glyphs, gid)),
				),
				lookahead: subtable.lookaheadCoverages.map((coverage) =>
					expandCoverage(coverage).map((gid) => glyphName(glyphs, gid)),
				),
				records: subtable.seqLookupRecords || [],
			},
		];
	}
	return null;
}

function buildClassMembers(classDef, glyphs) {
	const classMap = buildClassMap(classDef, glyphs.length);
	const members = new Map();
	for (let gid = 0; gid < glyphs.length; gid++) {
		const classId = classMap.get(gid) ?? 0;
		if (!members.has(classId)) members.set(classId, []);
		members.get(classId).push(glyphName(glyphs, gid));
	}
	return members;
}

function glyphIndexByName(glyphs, name) {
	return glyphs.findIndex((glyph) => glyph.name === name);
}

function collectContextualLookupTargets(lookups) {
	const targets = new Set();
	const collectRecords = (records) => {
		for (const record of records || []) targets.add(record.lookupListIndex);
	};
	for (const lookup of lookups) {
		if (lookup?.lookupType !== 5 && lookup?.lookupType !== 6) continue;
		for (const subtable of lookup.subtables || []) {
			collectRecords(subtable.seqLookupRecords);
			for (const key of [
				'seqRuleSets',
				'classSeqRuleSets',
				'chainedSeqRuleSets',
				'chainedClassSeqRuleSets',
			]) {
				for (const ruleSet of subtable[key] || []) {
					for (const rule of ruleSet || [])
						collectRecords(rule.seqLookupRecords);
				}
			}
		}
	}
	return targets;
}

/**
 * Build a mapping of feature tags and script/language to lookup indices,
 * and the reverse mapping from lookup index to feature references.
 */
function buildFeatureInfo(gsub) {
	const lookupToFeatures = new Map();

	const scriptRecords = gsub.scriptList?.scriptRecords || [];
	const featureRecords = gsub.featureList?.featureRecords || [];

	for (const scriptRec of scriptRecords) {
		const scriptTag = scriptRec.scriptTag;
		const script = scriptRec.script;

		// Process defaultLangSys
		if (script.defaultLangSys) {
			processLangSys(
				script.defaultLangSys,
				scriptTag,
				null,
				featureRecords,
				lookupToFeatures,
			);
		}

		// Process each langSysRecord
		for (const langRec of script.langSysRecords || []) {
			processLangSys(
				langRec.langSys,
				scriptTag,
				langRec.langSysTag,
				featureRecords,
				lookupToFeatures,
			);
		}
	}

	return { lookupToFeatures };
}

/**
 * Deduplicate feature references: keep one entry per unique featureTag.
 * When a lookup is referenced by the same feature tag from multiple
 * script/language pairs, we only need one simplified rule set — the
 * expand step will reconstruct all script/language associations.
 *
 * Preserves ALL unique script/language pairs per feature tag so the
 * expand step can rebuild the scriptList correctly.
 */
function deduplicateFeatureRefs(featureRefs) {
	const byTag = new Map();
	for (const ref of featureRefs) {
		if (!byTag.has(ref.featureTag)) {
			byTag.set(ref.featureTag, {
				featureTag: ref.featureTag,
				script: ref.script,
				language: ref.language,
				allScripts: [{ script: ref.script, language: ref.language }],
			});
		} else {
			byTag.get(ref.featureTag).allScripts.push({
				script: ref.script,
				language: ref.language,
			});
		}
	}
	return Array.from(byTag.values());
}

function processLangSys(
	langSys,
	scriptTag,
	languageTag,
	featureRecords,
	lookupToFeatures,
) {
	for (const featureIdx of langSys.featureIndices || []) {
		const featureRec = featureRecords[featureIdx];
		if (!featureRec) continue;

		for (const lookupIdx of featureRec.feature.lookupListIndices || []) {
			if (!lookupToFeatures.has(lookupIdx)) {
				lookupToFeatures.set(lookupIdx, []);
			}
			const refs = lookupToFeatures.get(lookupIdx);
			// Avoid duplicates
			const exists = refs.some(
				(r) =>
					r.featureTag === featureRec.featureTag &&
					r.script === scriptTag &&
					r.language === languageTag,
			);
			if (!exists) {
				refs.push({
					featureTag: featureRec.featureTag,
					script: scriptTag,
					language: languageTag,
				});
			}
		}
	}
}

/**
 * Extract simplified substitution rules from a single GSUB lookup.
 */
function extractLookupSubstitutions(
	lookup,
	glyphs,
	featureTag,
	script,
	language,
	allScripts,
	lookupIndex,
) {
	const rules = [];
	const base = {
		feature: featureTag,
		script,
		language,
		lookup: lookupMetadata(lookup, lookupIndex),
	};
	if (allScripts) base.allScripts = allScripts;

	for (const st of lookup.subtables || []) {
		switch (lookup.lookupType) {
			case 1:
				extractSingleSubst(st, glyphs, base, rules);
				break;
			case 2:
				extractMultipleSubst(st, glyphs, base, rules);
				break;
			case 3:
				extractAlternateSubst(st, glyphs, base, rules);
				break;
			case 4:
				extractLigatureSubst(st, glyphs, base, rules);
				break;
			case 8:
				extractReverseChainSubst(st, glyphs, base, rules);
				break;
		}
	}
	return rules;
}

/** Resolve glyph ID to name. */
function glyphName(glyphs, gid) {
	return glyphs[gid]?.name || `glyph${gid}`;
}

/** Type 1: Single substitution. */
function extractSingleSubst(st, glyphs, base, rules) {
	const covGlyphs = expandCoverage(st.coverage);

	if (st.format === 1) {
		for (const gid of covGlyphs) {
			const toGid = (gid + st.deltaGlyphID) & 0xffff;
			rules.push({
				type: 'single',
				...base,
				from: glyphName(glyphs, gid),
				to: glyphName(glyphs, toGid),
			});
		}
	} else if (st.format === 2) {
		for (let i = 0; i < covGlyphs.length; i++) {
			rules.push({
				type: 'single',
				...base,
				from: glyphName(glyphs, covGlyphs[i]),
				to: glyphName(glyphs, st.substituteGlyphIDs[i]),
			});
		}
	}
}

/** Type 2: Multiple substitution. */
function extractMultipleSubst(st, glyphs, base, rules) {
	const covGlyphs = expandCoverage(st.coverage);
	for (let i = 0; i < covGlyphs.length; i++) {
		rules.push({
			type: 'multiple',
			...base,
			from: glyphName(glyphs, covGlyphs[i]),
			to: (st.sequences[i] || []).map((gid) => glyphName(glyphs, gid)),
		});
	}
}

/** Type 3: Alternate substitution. */
function extractAlternateSubst(st, glyphs, base, rules) {
	const covGlyphs = expandCoverage(st.coverage);
	for (let i = 0; i < covGlyphs.length; i++) {
		rules.push({
			type: 'alternate',
			...base,
			from: glyphName(glyphs, covGlyphs[i]),
			alternates: (st.alternateSets[i] || []).map((gid) =>
				glyphName(glyphs, gid),
			),
		});
	}
}

/** Type 4: Ligature substitution. */
function extractLigatureSubst(st, glyphs, base, rules) {
	const covGlyphs = expandCoverage(st.coverage);
	for (let i = 0; i < covGlyphs.length; i++) {
		const ligatureSet = st.ligatureSets[i] || [];
		for (const lig of ligatureSet) {
			const components = [
				glyphName(glyphs, covGlyphs[i]),
				...lig.componentGlyphIDs.map((gid) => glyphName(glyphs, gid)),
			];
			rules.push({
				type: 'ligature',
				...base,
				components,
				ligature: glyphName(glyphs, lig.ligatureGlyph),
			});
		}
	}
}

/** Type 8: Reverse chained contexts single substitution. */
function extractReverseChainSubst(st, glyphs, base, rules) {
	const covGlyphs = expandCoverage(st.coverage);
	for (let i = 0; i < covGlyphs.length; i++) {
		rules.push({
			type: 'reverse',
			...base,
			from: glyphName(glyphs, covGlyphs[i]),
			to: glyphName(glyphs, st.substituteGlyphIDs[i]),
			backtrack: (st.backtrackCoverages || []).map((cov) =>
				expandCoverage(cov).map((gid) => glyphName(glyphs, gid)),
			),
			lookahead: (st.lookaheadCoverages || []).map((cov) =>
				expandCoverage(cov).map((gid) => glyphName(glyphs, gid)),
			),
		});
	}
}

// ===========================================================================
//  COLOR FONTS — CPAL / COLR
// ===========================================================================

/**
 * Extract simplified palettes from the CPAL table.
 * Returns an array of palettes, each palette an array of hex color strings.
 *
 * @param {object} tables
 * @returns {string[][]|null}
 */
export function extractPalettes(tables) {
	const cpal = tables.CPAL;
	if (!cpal || cpal._raw || !cpal.palettes) return null;

	return cpal.palettes.map((palette) =>
		palette.map((color) => bgraToHex(color)),
	);
}

/**
 * Extract simplified color glyphs from the COLR table.
 * Resolves glyphIDs to glyph names.
 *
 * @param {object} tables
 * @param {object[]} glyphs - Simplified glyph array.
 * @returns {object[]|null}
 */
export function extractColorGlyphs(tables, glyphs) {
	const colr = tables.COLR;
	if (!colr || colr._raw) return null;

	const idToName = buildGlyphIdToNameMap(glyphs);
	const results = [];

	// v0 base glyph records → simplified layers
	if (colr.baseGlyphRecords) {
		for (const rec of colr.baseGlyphRecords) {
			const name = idToName.get(rec.glyphID) ?? String(rec.glyphID);
			const layers = [];
			for (let i = 0; i < rec.numLayers; i++) {
				const layer = colr.layerRecords[rec.firstLayerIndex + i];
				if (layer) {
					layers.push({
						glyph: idToName.get(layer.glyphID) ?? String(layer.glyphID),
						paletteIndex: layer.paletteIndex,
					});
				}
			}
			results.push({ name, layers });
		}
	}

	// v1 base glyph paint records → simplified with paint tree
	if (colr.baseGlyphPaintRecords?.length) {
		const byName = new Map();
		for (const entry of results)
			if (!byName.has(entry.name)) byName.set(entry.name, entry);
		for (const rec of colr.baseGlyphPaintRecords) {
			const name = idToName.get(rec.glyphID) ?? String(rec.glyphID);
			const existing = byName.get(name);

			// Deep clone the paint tree so we don't mutate the original table
			const paint = structuredClone(rec.paint);
			resolvePaintGlyphIds(paint, idToName);

			if (existing) {
				// Merge: add paint alongside existing v0 layers
				existing.paint = paint;
			} else {
				const entry = { name, paint };
				results.push(entry);
				byName.set(name, entry);
			}
		}
	}

	return results;
}
