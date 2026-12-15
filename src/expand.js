/**
 * Font Flux JS : Expand
 * Builds a `raw` font object from a `simplified` schema object.
 *
 * This is the reverse of simplify.js — it takes the human-friendly format
 * and produces the table-by-table structure that export.js can encode to binary.
 *
 * ---------------------------------------------------------------------------
 * Symmetry with simplify.js
 * ---------------------------------------------------------------------------
 * The `DECOMPOSED_TABLES` Set in simplify.js lists every table whose data is
 * hoisted into a top-level simplified field instead of being passed through
 * verbatim in `simplified.tables`. This file owns the reverse mapping: each
 * decomposed table has a corresponding `buildXxxTable` builder below.
 *
 *   Simplified field       →  Output table tag   →  Builder in this file
 *   ---------------------------------------------------------------------
 *   font                   →  head               →  buildHeadTable
 *   font                   →  hhea               →  buildHheaTable
 *   glyphs (+ font)        →  maxp               →  buildMaxpTable
 *   font (+ metrics)       →  OS/2               →  buildOS2Table
 *   font                   →  name               →  buildNameTable
 *   font + glyphs          →  post               →  buildPostTable
 *   glyphs                 →  cmap               →  buildCmapTable
 *   glyphs                 →  hmtx               →  buildHmtxTable
 *   glyphs (advanceHeight) →  vhea / vmtx        →  buildVheaTable / buildVmtxTable
 *   glyphs                 →  glyf (+ loca)      →  buildGlyfTable (loca finalized in export.js)
 *   glyphs (charString)    →  CFF                →  buildCFFShell
 *   kerning                →  GPOS / kern        →  buildGPOSFromKerning / buildKernTable*
 *   substitutions          →  GSUB               →  buildGSUBFromSubstitutions
 *   axes / instances       →  fvar               →  buildFvarTable
 *   axisMapping            →  avar               →  buildAvarTable
 *   axisStyles             →  STAT               →  buildSTATFromAxisStyles / buildSTATTable
 *   metricVariations       →  MVAR               →  buildMVARTable
 *   palettes               →  CPAL               →  buildCPALFromPalettes
 *   colorGlyphs            →  COLR               →  buildCOLRFromColorGlyphs
 *   gasp                   →  gasp               →  inline (main entry)
 *   cvt                    →  cvt                →  inline (main entry)
 *   fpgm                   →  fpgm               →  inline (main entry)
 *   prep                   →  prep               →  inline (main entry)
 *   features.GDEF          →  GDEF               →  passthrough (main entry)
 *
 * Anything else in `simplified.tables` is copied through verbatim by
 * export.js. Keep this list in sync with `DECOMPOSED_TABLES` in simplify.js.
 */

import { computeUnicodeRangeBits } from './sfnt/unicode_ranges.js';
import { validateEditedPaintGraph } from './sfnt/colr_paint.js';
import { assertUnchangedAvarV2 } from './sfnt/table_avar.js';
import {
	buildNameToGlyphIdMap,
	hexToBGRA,
	resolvePaintGlyphNames,
} from './color.js';
import { cubicContourToPoints, isCubicContours } from './convert.js';
import { decomposeGlyph, normalizeComponent, resolveGlyphId } from './glyph.js';
import { remapLayoutGlyphs } from './layout_remap.js';
import { getCFFGlyphContext } from './otf/cff_common.js';
import { compileCharString } from './otf/charstring_compiler.js';
import { interpretCharString } from './otf/charstring_interpreter.js';
import {
	buildGlyphToUnicodeMap,
	extractAxes,
	extractAxisMapping,
	extractAxisStyles,
	extractColorGlyphs,
	extractInstances,
	extractKerning,
	extractMetricVariations,
	extractPalettes,
	extractSubstitutionMetadata,
	extractSubstitutions,
	getGlyphNames,
	isoToLongdatetime,
	longdatetimeToISO,
	MVAR_NAME_TAGS,
} from './simplify.js';
import { mergeRetainedTables, sameData, sameVerticalMetrics, unchangedNameFields } from './table_preservation.js';
import { validateSimplifiedJSON } from './validate/validateJSON.js';

// ===========================================================================
//  MAIN ENTRY
// ===========================================================================

/**
 * Build a raw font data object from a simplified representation.
 * The returned object has the shape { header, tables } expected by exportFont.
 *
 * @param {object} simplified
 * @returns {{ header: object, tables: object }}
 */
export function buildRawFromSimplified(simplified) {
	const validation = validateSimplifiedJSON(simplified);
	if (!validation.valid)
		throw new Error(validation.errors.map((error) => error.message).join('\n'));
	const { font } = simplified;
	let { glyphs } = simplified;
	let originalTables = simplified.tables;
	let unchangedGlyf = false;
	let unchangedInstructions = true;
	let unchangedOverlap = true;
	let unchangedNames = false;
	if (originalTables?.glyf?.glyphs && simplified._header) {
		unchangedGlyf = originalTables.glyf.glyphs.length === glyphs.length;
		for (const [index, glyph] of glyphs.entries()) {
			const original = originalTables.glyf.glyphs[index];
			if (!sameData(original?.instructions || [], glyph.instructions || [])) unchangedInstructions = false;
			if (!!original?.overlapSimple !== !!glyph.overlapSimple) unchangedOverlap = false;
			if (!original) {
				if (glyph.contours?.length || glyph.components?.length) unchangedGlyf = false;
				continue;
			}
			const changed =
				JSON.stringify(original.contours || []) !==
					JSON.stringify(glyph.contours || []) ||
				JSON.stringify(original.components || []) !==
					JSON.stringify(glyph.components || []);
			if (changed) unchangedGlyf = false;
			if (changed && originalTables.gvar)
				throw new Error(
					'Editing imported variable outlines requires remapping retained gvar point data.',
				);
			const oldTopology = (original.contours || []).map((contour) =>
				contour.map((point) => point.onCurve),
			);
			const newTopology = (glyph.contours || []).map((contour) =>
				contour.map((point) => point.onCurve),
			);
			if (
				original.instructions?.length &&
				JSON.stringify(oldTopology) !== JSON.stringify(newTopology) &&
				glyph.instructions?.length
			)
				throw new Error(
					'Changing hinted point topology requires explicitly replacing the glyph instructions.',
				);
		}
	}
	if (originalTables?.maxp && simplified._header) {
		const originalNames =
			simplified._sourceGlyphNames ||
			getGlyphNames(originalTables, originalTables.maxp.numGlyphs);
		const topologyChanged =
			originalNames.length !== glyphs.length ||
			originalNames.some((name, index) => name !== glyphs[index]?.name);
		unchangedNames = !topologyChanged;
		if (topologyChanged) {
			if (new Set(originalNames).size !== originalNames.length)
				throw new Error(
					'Glyph topology changes require unique original glyph names for reference remapping.',
				);
			const safeTables = new Set([
				'COLR',
				'CPAL',
				'GDEF',
				'GPOS',
				'GSUB',
				'head',
				'hhea',
				'hmtx',
				'vhea',
				'vmtx',
				'maxp',
				'name',
				'OS/2',
				'post',
				'cmap',
				'glyf',
				'loca',
				'gasp',
				'cvt ',
				'fpgm',
				'prep',
				'meta',
				'ltag',
			]);
			const appendOnly =
				glyphs.length >= originalNames.length &&
				originalNames.every((name, index) => name === glyphs[index].name);
			if (appendOnly)
				for (const tag of ['GDEF', 'GPOS', 'GSUB', 'kern', 'FFTM', 'CFF '])
					safeTables.add(tag);
			const unsafe = Object.keys(originalTables).filter(
				(tag) => !safeTables.has(tag),
			);
			if (unsafe.length)
				throw new Error(
					`Glyph topology changes require unsupported reference remapping in: ${unsafe.join(', ')}.`,
				);
			if (glyphs[0]?.name !== originalNames[0])
				throw new Error(
					'The original .notdef glyph must remain at glyph index zero.',
				);
			if (
				!appendOnly &&
				originalTables.cmap?.subtables?.some(
					(subtable) => ![4, 12].includes(subtable.format),
				)
			)
				throw new Error(
					'Glyph topology changes require remapping retained cmap encodings.',
				);
			const newIndices = new Map(
				glyphs.map((glyph, index) => [glyph.name, index]),
			);
			if (!appendOnly) {
				const indices = new Map(
					originalNames.flatMap((name, index) =>
						newIndices.has(name) ? [[index, newIndices.get(name)]] : [],
					),
				);
				originalTables = { ...originalTables };
				const features = { ...simplified.features };
				for (const tag of ['GDEF', 'GPOS', 'GSUB', 'COLR']) {
					if (originalTables[tag])
						originalTables[tag] = remapLayoutGlyphs(
							originalTables[tag],
							tag,
							indices,
						);
					if (features[tag])
						features[tag] = remapLayoutGlyphs(features[tag], tag, indices);
				}
				delete originalTables.cmap;
				simplified = { ...simplified, tables: originalTables, features };
			}
			glyphs = glyphs.map((glyph) => ({
				...glyph,
				...(glyph.components
					? {
							components: glyph.components.map((component) => {
								if (
									component.glyphName != null ||
									!originalNames.includes(glyph.name)
								)
									return component;
								const targetName = originalNames[component.glyphIndex];
								if (!newIndices.has(targetName))
									throw new Error(
										`Composite references removed glyph: ${targetName}`,
									);
								return { ...component, glyphIndex: newIndices.get(targetName) };
							}),
						}
					: {}),
			}));
		}
	}
	if (originalTables?.fvar?.axes && simplified._header) {
		const axes = simplified.axes || [];
		const changed =
			originalTables.fvar.axes.length !== axes.length ||
			originalTables.fvar.axes.some((axis, index) => {
				const edited = axes[index];
				return (
					!edited ||
					axis.axisTag !== edited.tag ||
					axis.minValue !== edited.min ||
					axis.defaultValue !== edited.default ||
					axis.maxValue !== edited.max
				);
			});
		const dependencies = [
			'gvar',
			'cvar',
			'HVAR',
			'VVAR',
			'MVAR',
			'CFF2',
			'GDEF',
			'GPOS',
			'COLR',
			'avar',
		];
		if (changed && dependencies.some((tag) => originalTables[tag]))
			throw new Error(
				'Changing imported axis layout requires remapping retained variation data; axis order, ranges and count must be preserved.',
			);
	}
	const isCFF2 = !!simplified.tables?.CFF2;

	// Determine outline format: CFF (PostScript) vs TrueType (glyf).
	//
	// A bare `charString` is NOT sufficient evidence of a CFF font: createGlyph
	// opportunistically compiles a charString whenever it is handed
	// command-format (cubic M/L/C) contours, even for a TrueType-bound font.
	// If a single such glyph (e.g. a hand-authored .notdef) flipped the whole
	// font to CFF, every composite glyph would be silently dropped because CFF
	// has no composite-glyph concept.
	//
	// Decide by the dominant signal instead:
	//   - Any composite component is glyf-only ⇒ the font is TrueType.
	//   - Otherwise compare how many glyphs carry CFF charstrings against how
	//     many carry TrueType point-format contours ({x, y, onCurve}). The
	//     charstring side must win (ties go to CFF) for the font to be CFF.
	// The tie rule keeps a from-scratch CFF font correct: FontFlux.create seeds
	// a point-format .notdef box, so a single-glyph CFF font has one charstring
	// vs one point contour.
	const hasComposites = glyphs.some(
		(g) => g.components && g.components.length > 0,
	);
	let charStringCount = 0;
	let pointContourCount = 0;
	for (const g of glyphs) {
		if (g.charString) {
			charStringCount++;
		} else if (
			g.contours &&
			g.contours.length > 0 &&
			!isCubicContours(g.contours)
		) {
			pointContourCount++;
		}
	}
	const isCFF =
		!hasComposites &&
		charStringCount > 0 &&
		charStringCount >= pointContourCount;

	const maxp = buildMaxpTable(glyphs, isCFF || isCFF2);
	// The empty outline pair synthesized for a bitmap-only import cannot
	// supply the strike bounds or the original font's profile maxima.
	const bitmapOnly = originalTables?.CBDT && originalTables.CBLC && !originalTables.glyf &&
		!isCFF && !isCFF2 && unchangedNames && !hasComposites &&
		glyphs.every((g) => !g.contours?.length && !g.instructions?.length);
	const keepGlyf = unchangedGlyf && unchangedInstructions && unchangedOverlap && unchangedNames;
	const glyf = !isCFF && !isCFF2 ? (keepGlyf ? originalTables.glyf : buildGlyfTable(glyphs)) : null;
	const cff = isCFF && !isCFF2 ? buildCFFShell(font, glyphs, originalTables?.['CFF ']) : null;
	const metrics = computeGlyphMetrics(glyphs, font, glyf);
	const tables = {};

	// == Required tables ==============================================
	tables.head = buildHeadTable(font, metrics);
	tables.hhea = buildHheaTable(font, metrics, glyphs.length);
	tables.maxp = maxp;
	if (!isCFF && !isCFF2 && simplified.tables?.maxp) {
		for (const key of [
			'maxZones',
			'maxTwilightPoints',
			'maxStorage',
			'maxFunctionDefs',
			'maxInstructionDefs',
			'maxStackElements',
		]) {
			tables.maxp[key] = Math.max(
				tables.maxp[key],
				simplified.tables.maxp[key] || 0,
			);
		}
		if ((keepGlyf || bitmapOnly) && sameData(simplified.fpgm, originalTables.fpgm?.instructions) &&
			sameData(simplified.prep, originalTables.prep?.instructions))
			tables.maxp = originalTables.maxp;
	}
	tables['OS/2'] = buildOS2Table(font, metrics);
	const preservedFields = {
		head: [
			'fontRevision',
			'flags',
			'lowestRecPPEM',
			'fontDirectionHint',
			'glyphDataFormat',
		],
		hhea: [
			'caretSlopeRise',
			'caretSlopeRun',
			'caretOffset',
			'reserved1',
			'reserved2',
			'reserved3',
			'reserved4',
			'metricDataFormat',
		],
		'OS/2': [
			'version',
			'ulCodePageRange1',
			'ulCodePageRange2',
			'ySubscriptXSize',
			'ySubscriptYSize',
			'ySubscriptXOffset',
			'ySubscriptYOffset',
			'ySuperscriptXSize',
			'ySuperscriptYSize',
			'ySuperscriptXOffset',
			'ySuperscriptYOffset',
			'yStrikeoutSize',
			'yStrikeoutPosition',
			'sFamilyClass',
			'usBreakChar',
			'usDefaultChar',
			'usMaxContext',
			'usLowerOpticalPointSize',
			'usUpperOpticalPointSize',
		],
	};
	// An imported font may intentionally use different hhea and OS/2 line metrics.
	for (const [field, typo] of [
		['ascender', 'sTypoAscender'],
		['descender', 'sTypoDescender'],
		['lineGap', 'sTypoLineGap'],
	]) {
		if (font[field] === originalTables?.hhea?.[field])
			preservedFields['OS/2'].push(typo);
	}
	for (const field of ['created', 'modified']) {
		if (font[field] === longdatetimeToISO(originalTables?.head?.[field]))
			preservedFields.head.push(field);
	}
	const sourcePrograms = originalTables?.['CFF ']?.fonts?.[0]?.charStrings;
	const unchangedCFF = cff && sourcePrograms?.length === glyphs.length &&
		cff.fonts[0].charStrings.every((program, i) =>
			program.length === sourcePrograms[i].length &&
			program.every((byte, j) => byte === sourcePrograms[i][j]));
	const unchangedOutlines = unchangedGlyf || unchangedCFF || isCFF2 || bitmapOnly;
	// A variable font's source bounds can cover more than its default instance.
	if (unchangedOutlines) {
		preservedFields['OS/2'].push('sxHeight', 'sCapHeight', 'usWinAscent', 'usWinDescent');
		preservedFields.head.push('xMin', 'yMin', 'xMax', 'yMax');
	}
	const hmtx = originalTables?.hmtx;
	const longMetrics = hmtx?.hMetrics;
	const sameWidths = longMetrics?.length &&
		longMetrics.length + (hmtx.leftSideBearings?.length ?? 0) === glyphs.length &&
		glyphs.every((g, i) => g.advanceWidth === (longMetrics[i] ?? longMetrics.at(-1)).advanceWidth);
	if (sameWidths) {
		preservedFields['OS/2'].push('xAvgCharWidth');
		preservedFields.hhea.push('advanceWidthMax');
	}
	const sameBearings = sameWidths && hmtx.leftSideBearings && glyphs.every((g, i) =>
		g.leftSideBearing === (longMetrics[i]?.lsb ?? hmtx.leftSideBearings[i - longMetrics.length]));
	if (isCFF2 || (unchangedOutlines && sameBearings))
		preservedFields.hhea.push('minLeftSideBearing', 'minRightSideBearing', 'xMaxExtent');
	for (const [tag, fields] of Object.entries(preservedFields)) {
		const original = simplified.tables?.[tag];
		if (!original || original._raw) continue;
		for (const key of fields) {
			if (original[key] !== undefined) tables[tag][key] = original[key];
		}
	}
	const sameAxes = originalTables?.fvar && sameData(simplified.axes, extractAxes(originalTables));
	const sameFvar = originalTables?.fvar?._raw || (sameAxes && sameData(simplified.instances || [], extractInstances(originalTables)));
	const sameStyles = originalTables?.STAT && sameData(simplified.axisStyles, extractAxisStyles(originalTables));
	const writesVariationNames = simplified.axes?.length &&
		(!sameFvar || (simplified.axisStyles && !sameStyles));
	const keepNames = simplified._header && originalTables?.name?.names && !writesVariationNames &&
		unchangedNameFields(font, originalTables);
	tables.name = keepNames ? originalTables.name : buildNameTable(font);
	// Preserve name records the info model does not own — localized (non-English)
	// copies of known IDs, unknown IDs and custom records referenced by other tables.
	if (!keepNames && simplified.tables?.name?.names) {
		tables.name = mergePreservedNameRecords(
			tables.name,
			simplified.tables.name,
		);
	}
	tables.post = buildPostTable(font, glyphs,
		isCFF || (unchangedNames && originalTables.post?.version === 0x00030000));
	const fixedPitch = originalTables?.post?.isFixedPitch;
	if (fixedPitch !== undefined && font.isFixedPitch === (fixedPitch !== 0))
		tables.post.isFixedPitch = fixedPitch;
	tables.cmap = buildCmapTable(glyphs);
	const originalCmap = simplified.tables?.cmap;
	if (originalCmap && !originalCmap._raw) {
		const originalMapping = buildGlyphToUnicodeMap(originalCmap);
		const generatedMapping = buildGlyphToUnicodeMap(tables.cmap);
		const mappingsEqual =
			originalMapping.size === generatedMapping.size &&
			[...originalMapping].every(([glyphId, codes]) => {
				const generatedCodes = generatedMapping.get(glyphId);
				return (
					generatedCodes?.length === codes.length &&
					codes.every((code) => generatedCodes.includes(code))
				);
			});
		if (mappingsEqual) {
			tables.cmap = originalCmap;
			for (const key of ['ulUnicodeRange1', 'ulUnicodeRange2', 'ulUnicodeRange3', 'ulUnicodeRange4']) {
				const value = originalTables['OS/2']?.[key];
				if (value !== undefined) tables['OS/2'][key] = value;
			}
		} else {
			const preservedIndices = new Map();
			for (const record of originalCmap.encodingRecords || []) {
				const subtable = originalCmap.subtables[record.subtableIndex];
				const isUnicode =
					record.platformID === 0 ||
					(record.platformID === 3 && [1, 10].includes(record.encodingID));
				if (isUnicode && subtable.format !== 14) continue;
				if (!preservedIndices.has(record.subtableIndex)) {
					preservedIndices.set(
						record.subtableIndex,
						tables.cmap.subtables.length,
					);
					tables.cmap.subtables.push(subtable);
				}
				tables.cmap.encodingRecords.push({
					...record,
					subtableIndex: preservedIndices.get(record.subtableIndex),
				});
			}
		}
	}
	tables.hmtx = sameBearings ? hmtx : buildHmtxTable(glyphs);
	if (sameBearings) tables.hhea.numberOfHMetrics = longMetrics.length;

	// == Outline tables ===============================================
	if (isCFF2) {
		if (
			glyphs.length !== simplified.tables.maxp?.numGlyphs ||
			glyphs.some(
				(glyph) =>
					glyph.contours?.length ||
					glyph.components?.length ||
					glyph.charString,
			)
		) {
			throw new Error(
				'CFF2 outline or glyph-count editing is not supported; preserve the imported glyph topology.',
			);
		}
		tables.CFF2 = simplified.tables.CFF2;
	} else if (isCFF) {
		tables['CFF '] = cff;
	} else {
		tables.glyf = glyf;
		tables.loca = keepGlyf && originalTables.loca ? originalTables.loca : { offsets: [] };
		if (keepGlyf && originalTables.head)
			tables.head.indexToLocFormat = originalTables.head.indexToLocFormat;
	}

	// == Vertical metrics (only when glyphs carry vertical data) ======
	const hasVerticalMetrics = glyphs.some((g) => g.advanceHeight !== undefined);
	if (hasVerticalMetrics) {
		tables.vhea = buildVheaTable(glyphs);
		const original = originalTables?.vhea;
		const sameVertical = sameVerticalMetrics(glyphs, originalTables?.vmtx);
		if (original && !original._raw) {
			const fields = [
				'version', 'vertTypoAscender', 'vertTypoDescender', 'vertTypoLineGap',
				'caretSlopeRise', 'caretSlopeRun', 'caretOffset',
			];
			if (isCFF2 || (unchangedOutlines && sameVertical))
				fields.push('minTopSideBearing', 'minBottomSideBearing', 'yMaxExtent');
			for (const key of fields)
				if (original[key] !== undefined) tables.vhea[key] = original[key];
		}
		if (sameVertical) {
			tables.vmtx = originalTables.vmtx;
			tables.vhea.numOfLongVerMetrics = tables.vmtx.vMetrics.length;
		} else tables.vmtx = buildVmtxTable(glyphs);
	}

	// == Optional kerning =============================================
	const kerningFormat = simplified._options?.kerningFormat || 'gpos';
	const originalKerning =
		simplified.tables && extractKerning(simplified.tables, glyphs);
	const unchangedKerning =
		originalKerning &&
		!simplified._options?.kerningFormat &&
		JSON.stringify(originalKerning.pairs) ===
			JSON.stringify(simplified.kerning || []) &&
		JSON.stringify(originalKerning.classes || []) ===
			JSON.stringify(simplified.kerningClasses || []);
	const hasFlatKerning = simplified.kerning && simplified.kerning.length > 0;
	const hasClassKerning =
		Array.isArray(simplified.kerningClasses) &&
		simplified.kerningClasses.some(
			(g) => g && Array.isArray(g.pairs) && g.pairs.length > 0,
		);
	const clearedKerning =
		!hasFlatKerning &&
		!hasClassKerning &&
		(Array.isArray(simplified.kerning) ||
			Array.isArray(simplified.kerningClasses));
	if (clearedKerning && !unchangedKerning && simplified.features?.GPOS) {
		tables.GPOS = structuredClone(simplified.features.GPOS);
		for (const record of tables.GPOS.featureList?.featureRecords || []) {
			if (record.featureTag === 'kern') record.feature.lookupListIndices = [];
		}
	}
	if (!unchangedKerning && (hasFlatKerning || hasClassKerning)) {
		const wantGpos = !originalTables?.GPOS?._raw && (kerningFormat === 'gpos' || kerningFormat === 'gpos+kern');
		const legacy = originalTables?.kern;
		const retainLegacy = legacy && !simplified._options?.kerningFormat;

		if (wantGpos) {
			const existingGPOS = simplified.features?.GPOS;
			const hasValidGPOS =
				existingGPOS?.scriptList?.scriptRecords &&
				existingGPOS?.featureList?.featureRecords &&
				existingGPOS?.lookupList?.lookups;
			let gpos;
			const patched =
				hasValidGPOS && originalKerning
					? patchImportedKerning(
							existingGPOS,
							simplified,
							originalKerning,
							glyphs,
						)
					: null;
			if (patched) {
				gpos = patched;
			} else if (hasClassKerning) {
				// Class-based path: emit PairPos Format 2 directly (no permutation),
				// plus a Format 1 lookup for any individual pairs.
				const lookups = buildKerningLookups(
					simplified.kerningClasses,
					simplified.kerning || [],
					glyphs,
				);
				if (lookups.length > 0) {
					gpos = hasValidGPOS
						? replaceKernLookupsInGPOS(existingGPOS, lookups) ||
							buildGPOSFromLookups(lookups)
						: buildGPOSFromLookups(lookups);
				} else if (hasValidGPOS) {
					gpos = existingGPOS;
				}
			} else if (hasValidGPOS) {
				gpos = mergeKerningIntoGPOS(existingGPOS, simplified.kerning, glyphs);
			} else {
				gpos = buildGPOSFromKerning(simplified.kerning, glyphs);
			}
			if (gpos) tables.GPOS = gpos;
		}

		if (retainLegacy) {
			const kernTable = patchLegacyKerning(legacy, originalKerning, simplified, glyphs);
			if (kernTable) tables.kern = kernTable;
		} else if (kerningFormat !== 'gpos') {
			// Legacy kern table builders operate on flat pairs; expand any
			// class-based kerning into individual pairs for these formats.
			let flatKerning = simplified.kerning || [];
			if (hasClassKerning) {
				flatKerning = expandKerningClasses(simplified.kerningClasses, glyphs)
					.concat(flatKerning);
			}
			const kernTable = buildKernTableForFormat(
				flatKerning,
				glyphs,
				kerningFormat,
			);
			if (kernTable) tables.kern = kernTable;
		}
	}

	// == Variable font ================================================
	if (simplified.axes && simplified.axes.length > 0) {
		tables.fvar = sameFvar ? originalTables.fvar : buildFvarTable(simplified, tables.name);

		// avar from axisMapping (if provided)
		if (originalTables?.avar?.majorVersion === 2 || originalTables?.avar?.v2Bytes) {
			assertUnchangedAvarV2(originalTables.avar);
			if (JSON.stringify(extractAxisMapping(originalTables)) !== JSON.stringify(simplified.axisMapping ?? null))
				throw new Error('avar v2 requires unchanged axis mapping.');
			tables.avar = originalTables.avar;
		} else if (simplified.axisMapping) {
			tables.avar = sameAxes && originalTables.avar && sameData(simplified.axisMapping, extractAxisMapping(originalTables))
				? originalTables.avar : buildAvarTable(simplified);
		}

		// STAT from axisStyles (if provided), else auto-generate
		if (simplified.axisStyles) {
			tables.STAT = sameStyles
				? originalTables.STAT
				: buildSTATFromAxisStyles(simplified, tables.name);
		} else if (!originalTables?.STAT && !sameAxes) {
			tables.STAT = buildSTATTable(simplified, tables.name);
		}

		// MVAR from metricVariations (if provided)
		if (simplified.metricVariations) {
			tables.MVAR = sameAxes && originalTables.MVAR &&
				sameData(simplified.metricVariations, extractMetricVariations(originalTables))
				? originalTables.MVAR : buildMVARTable(simplified);
		}
	}

	// == Hinting ======================================================
	if (simplified.gasp?.length) {
		tables.gasp = {
			version: 1,
			gaspRanges: simplified.gasp.map((g) => ({
				rangeMaxPPEM: g.maxPPEM,
				rangeGaspBehavior: g.behavior,
			})),
		};
		if (sameData(tables.gasp.gaspRanges, originalTables?.gasp?.gaspRanges))
			tables.gasp = originalTables.gasp;
	}
	if (simplified.cvt?.length) {
		tables['cvt '] = { values: simplified.cvt };
	}
	if (simplified.fpgm?.length) {
		tables.fpgm = { instructions: simplified.fpgm };
	}
	if (simplified.prep?.length) {
		tables.prep = { instructions: simplified.prep };
	}

	// -- OpenType layout features (passthrough) -----------------------
	if (simplified.features) {
		if (simplified.features.GPOS && !tables.GPOS)
			tables.GPOS = simplified.features.GPOS;
		if (simplified.features.GDEF) tables.GDEF = simplified.features.GDEF;
	}

	// -- GSUB from simplified substitutions ---------------------------
	const originalSubstitutions =
		originalTables?.GSUB && !originalTables.GSUB._raw && extractSubstitutions(originalTables.GSUB, glyphs);
	const unchangedSubstitutions =
		originalSubstitutions &&
		JSON.stringify(originalSubstitutions.substitutions) ===
			JSON.stringify(simplified.substitutions || []) &&
		JSON.stringify(originalSubstitutions.rawLookups) ===
			JSON.stringify(simplified._rawGSUBLookups || []) &&
		JSON.stringify(extractSubstitutionMetadata(originalTables.GSUB)) ===
			JSON.stringify(simplified.substitutionMetadata);
	if (originalTables?.GSUB?._raw || unchangedSubstitutions) {
		tables.GSUB = originalTables.GSUB;
	} else if (simplified.substitutions && simplified.substitutions.length > 0) {
		tables.GSUB =
			(originalSubstitutions &&
				patchImportedSubstitutions(
					originalTables.GSUB,
					originalSubstitutions,
					simplified,
					glyphs,
				)) ||
			buildGSUBFromSubstitutions(
				simplified.substitutions,
				simplified._rawGSUBLookups || [],
				glyphs,
				simplified.substitutionMetadata,
			);
	} else if (
		simplified._rawGSUBLookups &&
		simplified._rawGSUBLookups.length > 0
	) {
		tables.GSUB =
			(originalSubstitutions &&
				patchImportedSubstitutions(
					originalTables.GSUB,
					originalSubstitutions,
					simplified,
					glyphs,
				)) ||
			buildGSUBFromRawLookups(
				simplified._rawGSUBLookups,
				simplified.substitutionMetadata,
			);
	}

	// Legacy: if features.GSUB is set directly (e.g. setFeatures), use it
	if (simplified.features?.GSUB && !tables.GSUB) {
		tables.GSUB = simplified.features.GSUB;
	}

	// -- Color font tables (CPAL + COLR from simplified) ----------------
	if (simplified.palettes && simplified.palettes.length > 0) {
		tables.CPAL =
			originalTables?.CPAL &&
			JSON.stringify(extractPalettes(originalTables)) ===
				JSON.stringify(simplified.palettes)
				? originalTables.CPAL
				: buildCPALFromPalettes(simplified.palettes);
	}
	if (simplified.colorGlyphs && simplified.colorGlyphs.length > 0) {
		tables.COLR =
			originalTables?.COLR &&
			JSON.stringify(extractColorGlyphs(originalTables, glyphs)) ===
				JSON.stringify(simplified.colorGlyphs)
				? originalTables.COLR
				: buildCOLRFromColorGlyphs(simplified.colorGlyphs, glyphs, originalTables?.COLR);
	}

	mergeRetainedTables(simplified, tables, unchangedKerning);

	// == SFNT header ==================================================
	// Prefer the original header if available (lossless round-trip),
	// otherwise compute one.
	let header;
	if (simplified._header) {
		header = { ...simplified._header, numTables: Object.keys(tables).length };
	} else {
		const numTables = Object.keys(tables).length;
		const entrySelector = Math.floor(Math.log2(numTables));
		const searchRange = Math.pow(2, entrySelector) * 16;
		const rangeShift = numTables * 16 - searchRange;

		header = {
			sfVersion: isCFF || isCFF2 ? 0x4f54544f : 0x00010000,
			numTables,
			searchRange,
			entrySelector,
			rangeShift,
		};
	}

	return { header, tables };
}

// ===========================================================================
//  GLYPH METRICS AGGREGATION
// ===========================================================================

/**
 * Compute aggregate metrics from all glyphs.
 */
function computeGlyphMetrics(glyphs, font, glyf) {
	let xMin = Infinity,
		yMin = Infinity,
		xMax = -Infinity,
		yMax = -Infinity;
	let advanceWidthMax = 0;
	let advanceWidthSum = 0;
	let nonzeroAdvanceCount = 0;
	let minLSB = Infinity;
	let minRSB = Infinity;
	let maxExtent = -Infinity;
	let firstCharIndex = Infinity;
	let lastCharIndex = 0;
	const unicodeRanges = new Set();

	for (const [index, glyph] of glyphs.entries()) {
		const aw = glyph.advanceWidth || 0;
		advanceWidthSum += aw;
		if (aw !== 0) nonzeroAdvanceCount++;
		if (aw > advanceWidthMax) advanceWidthMax = aw;

		const bbox = glyf ? glyf.glyphs[index] : getGlyphBBox(glyph);

		if (bbox) {
			if (bbox.xMin < xMin) xMin = bbox.xMin;
			if (bbox.yMin < yMin) yMin = bbox.yMin;
			if (bbox.xMax > xMax) xMax = bbox.xMax;
			if (bbox.yMax > yMax) yMax = bbox.yMax;

			const lsb = glyph.leftSideBearing ?? 0;
			const rsb = aw - (lsb + (bbox.xMax - bbox.xMin));
			const extent = lsb + (bbox.xMax - bbox.xMin);

			if (lsb < minLSB) minLSB = lsb;
			if (rsb < minRSB) minRSB = rsb;
			if (extent > maxExtent) maxExtent = extent;
		}

		// Unicode tracking
		const codes = glyph.unicodes || (glyph.unicode != null ? [glyph.unicode] : []);
		for (const code of codes) {
			if (code < firstCharIndex) firstCharIndex = code;
			if (code > lastCharIndex) lastCharIndex = code;
			unicodeRanges.add(code);
		}
	}

	// Clamp to safe values if no glyphs had outlines
	if (xMin === Infinity) xMin = 0;
	if (yMin === Infinity) yMin = 0;
	if (xMax === -Infinity) xMax = 0;
	if (yMax === -Infinity) yMax = 0;
	if (minLSB === Infinity) minLSB = 0;
	if (minRSB === Infinity) minRSB = 0;
	if (maxExtent === -Infinity) maxExtent = 0;
	if (firstCharIndex === Infinity) firstCharIndex = 0;
	if (lastCharIndex === 0) lastCharIndex = 0;

	// Estimate sxHeight and sCapHeight
	const sxHeight = estimateMetricForChars(
		glyphs,
		'xyvw',
		font.ascender ? Math.round(font.ascender / 2) : 0,
	);
	const sCapHeight = estimateMetricForChars(
		glyphs,
		'HIKLEFJMNTZBDPRAGOQSUVWXY',
		yMax,
	);

	return {
		xMin,
		yMin,
		xMax,
		yMax,
		advanceWidthMax,
		advanceWidthAvg:
			nonzeroAdvanceCount > 0 ? Math.round(advanceWidthSum / nonzeroAdvanceCount) : 0,
		minLSB,
		minRSB,
		maxExtent,
		firstCharIndex: Math.min(firstCharIndex, 0xffff),
		lastCharIndex: Math.min(lastCharIndex, 0xffff),
		sxHeight,
		sCapHeight,
		unicodeRanges,
	};
}

/**
 * Get bounding box from a glyph's contour data.
 */
function getGlyphBBox(glyph) {
	if (glyph.contours && glyph.contours.length > 0) {
		let xMin = Infinity,
			yMin = Infinity,
			xMax = -Infinity,
			yMax = -Infinity;
		let hasPoints = false;
		for (const contour of glyph.contours) {
			for (const pt of contour) {
				// Collect all numeric coordinate fields (x, y, x1, y1, x2, y2)
				const coords = [
					[pt.x, pt.y],
					[pt.x1, pt.y1],
					[pt.x2, pt.y2],
				];
				for (const [cx, cy] of coords) {
					if (typeof cx === 'number' && typeof cy === 'number') {
						hasPoints = true;
						if (cx < xMin) xMin = cx;
						if (cy < yMin) yMin = cy;
						if (cx > xMax) xMax = cx;
						if (cy > yMax) yMax = cy;
					}
				}
			}
		}
		if (hasPoints) return { xMin, yMin, xMax, yMax };
	}
	// Components and CFF: can't easily compute bbox here,
	// return null (the export pipeline handles it)
	return null;
}

/**
 * Estimate a vertical metric by looking for specific characters in the glyph set.
 */
function estimateMetricForChars(glyphs, chars, fallback) {
	for (const ch of chars) {
		const code = ch.charCodeAt(0);
		const glyph = glyphs.find((g) => {
			const codes = g.unicodes || (g.unicode ? [g.unicode] : []);
			return codes.includes(code);
		});
		if (glyph) {
			const bbox = getGlyphBBox(glyph);
			if (bbox) return bbox.yMax;
		}
	}
	return fallback || 0;
}

// ===========================================================================
//  TABLE BUILDERS
// ===========================================================================

/**
 * Resolve the bold/italic style flags used to coordinate head.macStyle and
 * OS/2.fsSelection.
 *
 * Follows the RIBBI rule: the bold bit is set only when the weight is
 * *exactly* 700, so ExtraBold/Black (800/900) faces do not receive
 * contradictory bits across the two tables. Explicit `info.isBold` /
 * `info.isItalic` flags override the derived values.
 */
function resolveStyleFlags(font) {
	const isBold =
		font.isBold !== undefined
			? !!font.isBold
			: (font.weightClass || 400) === 700;
	const isItalic =
		font.isItalic !== undefined
			? !!font.isItalic
			: (font.italicAngle || 0) !== 0;
	return { isBold, isItalic };
}

/**
 * Build the head table from simplified font info and computed metrics.
 */
function buildHeadTable(font, metrics) {
	let macStyle;
	if (font.macStyle !== undefined) {
		// Honor an explicit macStyle (e.g. preserved on import or set by the author).
		macStyle = font.macStyle;
	} else {
		const { isBold, isItalic } = resolveStyleFlags(font);
		macStyle = 0;
		if (isBold) macStyle |= 1;
		if (isItalic) macStyle |= 2;
	}

	return {
		majorVersion: 1,
		minorVersion: 0,
		fontRevision: 1.0,
		checksumAdjustment: 0, // will be overwritten by export
		magicNumber: 0x5f0f3cf5,
		flags: 0x000b, // baseline at y=0, lsb at x=0, instructions may alter advance
		unitsPerEm: font.unitsPerEm,
		created: isoToLongdatetime(font.created),
		modified: isoToLongdatetime(font.modified),
		xMin: metrics.xMin,
		yMin: metrics.yMin,
		xMax: metrics.xMax,
		yMax: metrics.yMax,
		macStyle,
		lowestRecPPEM: 8,
		fontDirectionHint: 2,
		indexToLocFormat: 0, // coordinated by export.js for glyf/loca
		glyphDataFormat: 0,
	};
}

/**
 * Build the hhea table.
 */
function buildHheaTable(font, metrics, numGlyphs) {
	return {
		majorVersion: 1,
		minorVersion: 0,
		ascender: font.ascender || 0,
		descender: font.descender || 0,
		lineGap: font.lineGap || 0,
		advanceWidthMax: metrics.advanceWidthMax,
		minLeftSideBearing: metrics.minLSB,
		minRightSideBearing: metrics.minRSB,
		xMaxExtent: metrics.maxExtent,
		caretSlopeRise: 1,
		caretSlopeRun: 0,
		caretOffset: 0,
		reserved1: 0,
		reserved2: 0,
		reserved3: 0,
		reserved4: 0,
		metricDataFormat: 0,
		numberOfHMetrics: numGlyphs,
	};
}

/**
 * Build the maxp table.
 */
function buildMaxpTable(glyphs, isCFF) {
	if (isCFF) {
		return {
			version: 0x00005000,
			numGlyphs: glyphs.length,
		};
	}

	// TrueType: compute maxPoints, maxContours, etc.
	let maxPoints = 0;
	let maxContours = 0;
	let maxCompositePoints = 0;
	let maxCompositeContours = 0;
	let maxComponentElements = 0;
	let maxComponentDepth = 0;
	let maxSizeOfInstructions = 0;

	const nameToIndex = new Map(
		glyphs.map((glyph, index) => [glyph.name, index]),
	);
	const totals = new Map();
	const active = new Set();
	function measure(index, depth = 0) {
		if (active.has(index)) throw new Error('Cyclic composite glyph reference.');
		if (depth > 64)
			throw new Error('Composite nesting exceeds the supported depth of 64.');
		if (totals.has(index)) return totals.get(index);
		const glyph = glyphs[index];
		if (!glyph) throw new Error(`Invalid composite glyph reference: ${index}`);
		active.add(index);
		const contours = glyph.contours || [];
		const normalized = isCubicContours(contours)
			? contours.map((contour) => cubicContourToPoints(contour))
			: contours;
		const total = {
			points: normalized.reduce((count, contour) => count + contour.length, 0),
			contours: normalized.length,
			depth: 0,
		};
		for (const component of glyph.components || []) {
			if (component.glyphName != null && !nameToIndex.has(component.glyphName))
				throw new Error(
					`Composite references unknown glyph name "${component.glyphName}".`,
				);
			const target =
				component.glyphName != null
					? nameToIndex.get(component.glyphName)
					: component.glyphIndex;
			if (!Number.isInteger(target) || target < 0 || target >= glyphs.length)
				throw new Error(
					`Invalid composite glyph reference: ${component.glyphName ?? target}`,
				);
			const child = measure(target, depth + 1);
			total.points += child.points;
			total.contours += child.contours;
			total.depth = Math.max(total.depth, child.depth + 1);
			if (total.points > 65535 || total.contours > 65535)
				throw new Error('Composite geometry exceeds maxp limits.');
		}
		active.delete(index);
		totals.set(index, total);
		return total;
	}

	for (const [index, glyph] of glyphs.entries()) {
		const total = measure(index);
		if (glyph.contours) {
			const points = total.points;
			if (points > maxPoints) maxPoints = points;
			if (glyph.contours.length > maxContours)
				maxContours = glyph.contours.length;
		}
		if (glyph.components) {
			if (glyph.components.length > maxComponentElements)
				maxComponentElements = glyph.components.length;
			maxComponentDepth = Math.max(maxComponentDepth, total.depth);
			maxCompositePoints = Math.max(maxCompositePoints, total.points);
			maxCompositeContours = Math.max(maxCompositeContours, total.contours);
		}
		if (
			glyph.instructions &&
			glyph.instructions.length > maxSizeOfInstructions
		) {
			maxSizeOfInstructions = glyph.instructions.length;
		}
	}

	return {
		version: 0x00010000,
		numGlyphs: glyphs.length,
		maxPoints,
		maxContours,
		maxCompositePoints,
		maxCompositeContours,
		maxZones: 2,
		maxTwilightPoints: 0,
		maxStorage: 0,
		maxFunctionDefs: 0,
		maxInstructionDefs: 0,
		maxStackElements: 0,
		maxSizeOfInstructions,
		maxComponentElements,
		maxComponentDepth,
	};
}

/**
 * Build the OS/2 table.
 */
function buildOS2Table(font, metrics) {
	let fsSelection = font.fsSelection;
	if (fsSelection === undefined) {
		const { isBold, isItalic } = resolveStyleFlags(font);
		fsSelection = 0;
		if (isBold) fsSelection |= 0x0020; // BOLD
		if (isItalic) fsSelection |= 0x0001; // ITALIC
		if (!isBold && !isItalic) fsSelection |= 0x0040; // REGULAR
		fsSelection |= 0x0080; // USE_TYPO_METRICS — recommended by the OpenType spec
	}

	const unicodeBits = computeUnicodeRangeBits(metrics.unicodeRanges);

	// Check if space glyph exists
	const hasSpace = metrics.unicodeRanges.has(32);

	return {
		version: 4,
		xAvgCharWidth: metrics.advanceWidthAvg,
		usWeightClass: font.weightClass || 400,
		usWidthClass: font.widthClass || 5,
		fsType: font.fsType || 0,
		ySubscriptXSize: Math.round((font.unitsPerEm || 1000) * 0.65),
		ySubscriptYSize: Math.round((font.unitsPerEm || 1000) * 0.6),
		ySubscriptXOffset: 0,
		ySubscriptYOffset: Math.round((font.unitsPerEm || 1000) * 0.075),
		ySuperscriptXSize: Math.round((font.unitsPerEm || 1000) * 0.65),
		ySuperscriptYSize: Math.round((font.unitsPerEm || 1000) * 0.6),
		ySuperscriptXOffset: 0,
		ySuperscriptYOffset: Math.round((font.unitsPerEm || 1000) * 0.35),
		yStrikeoutSize: Math.round((font.unitsPerEm || 1000) * 0.05),
		yStrikeoutPosition: Math.round((font.unitsPerEm || 1000) * 0.3),
		sFamilyClass: 0,
		panose: font.panose || [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
		ulUnicodeRange1: unicodeBits[0],
		ulUnicodeRange2: unicodeBits[1],
		ulUnicodeRange3: unicodeBits[2],
		ulUnicodeRange4: unicodeBits[3],
		achVendID: font.achVendID || 'XXXX',
		fsSelection,
		usFirstCharIndex: metrics.firstCharIndex,
		usLastCharIndex: metrics.lastCharIndex,
		sTypoAscender: font.ascender || 0,
		sTypoDescender: font.descender || 0,
		sTypoLineGap: font.lineGap || 0,
		usWinAscent: metrics.yMax > 0 ? metrics.yMax : font.ascender || 0,
		usWinDescent: metrics.yMin < 0 ? Math.abs(metrics.yMin) : 0,
		ulCodePageRange1: 1,
		ulCodePageRange2: 0,
		sxHeight: metrics.sxHeight,
		sCapHeight: metrics.sCapHeight,
		usDefaultChar: hasSpace ? 32 : 0,
		usBreakChar: hasSpace ? 32 : 0,
		usMaxContext: 0,
	};
}

/**
 * Build name table with multi-platform records.
 */
function buildNameTable(font) {
	const names = [];

	// Name ID mapping
	const entries = {
		0: font.copyright || '',
		1: font.familyName || '',
		2: font.styleName || '',
		3: font.uniqueID || buildUniqueID(font),
		4:
			font.fullName ||
			`${font.familyName || ''} ${font.styleName || ''}`.trim(),
		5: font.version || 'Version 1.000',
		6: font.postScriptName || buildPostScriptName(font),
		7: font.trademark || '',
		8: font.manufacturer || '',
		9: font.designer || '',
		10: font.description || '',
		11: font.vendorURL || '',
		12: font.designerURL || '',
		13: font.license || '',
		14: font.licenseURL || '',
		19: font.sampleText || '',
	};

	// Typographic family/subfamily (name IDs 16/17). Per OpenType guidance,
	// emit them only when they differ from the legacy family/subfamily
	// (IDs 1/2); this is what lets multi-weight families group correctly in
	// modern apps. Never synthesize them — write only what the author or the
	// imported font supplied.
	if (
		font.typographicFamily &&
		font.typographicFamily !== (font.familyName || '')
	) {
		entries[16] = font.typographicFamily;
	}
	if (
		font.typographicSubfamily &&
		font.typographicSubfamily !== (font.styleName || '')
	) {
		entries[17] = font.typographicSubfamily;
	}

	// WWS family/subfamily (name IDs 21/22) — used when the typographic family
	// carries non-WWS attributes (Display, Caption, Optical size, etc.).
	if (font.wwsFamily) entries[21] = font.wwsFamily;
	if (font.wwsSubfamily) entries[22] = font.wwsSubfamily;

	// Variations PostScript name prefix (name ID 25) for variable fonts.
	if (font.variationsPostScriptNamePrefix) {
		entries[25] = font.variationsPostScriptNamePrefix;
	}

	for (const [nameIDStr, value] of Object.entries(entries)) {
		const nameID = Number(nameIDStr);
		if (!value) continue;

		// Windows (platformID 3, encodingID 1, languageID 0x0409)
		names.push({
			platformID: 3,
			encodingID: 1,
			languageID: 0x0409,
			nameID,
			value,
		});

		// Macintosh (platformID 1, encodingID 0, languageID 0)
		names.push({
			platformID: 1,
			encodingID: 0,
			languageID: 0,
			nameID,
			value,
		});

		// Unicode (platformID 0, encodingID 3, languageID 0)
		names.push({
			platformID: 0,
			encodingID: 3,
			languageID: 0,
			nameID,
			value,
		});
	}

	return { version: 0, names };
}

/**
 * Merge name records preserved from an imported font into a freshly built name
 * table, without disturbing the info-driven records.
 *
 * Records are keyed by the full (platformID, encodingID, languageID, nameID)
 * tuple so that localized copies of a known ID (e.g. a Japanese family name at
 * nameID 1) survive even though the built table already carries the English
 * copy of that ID.
 *
 * @param {object} builtName    - name table produced by buildNameTable (info-driven)
 * @param {object} originalName - original parsed name table from the import
 * @returns {object} merged name table
 */
function mergePreservedNameRecords(builtName, originalName) {
	if (!originalName?.names?.length) return builtName;

	const tupleKey = (r) =>
		`${r.platformID},${r.encodingID},${r.languageID},${r.nameID}`;

	const present = new Set(builtName.names.map(tupleKey));
	const names = builtName.names.slice();

	for (const rec of originalName.names) {
		// The info model already owns this exact record.
		if (present.has(tupleKey(rec))) continue;
		names.push({
			platformID: rec.platformID,
			encodingID: rec.encodingID,
			languageID: rec.languageID,
			nameID: rec.nameID,
			value: rec.value,
		});
		present.add(tupleKey(rec));
	}

	const merged = { version: builtName.version, names };

	// Preserve version-1 language-tag records so carried records that reference
	// them (languageID >= 0x8000) remain valid.
	if (originalName.version === 1 && originalName.langTagRecords?.length) {
		merged.version = 1;
		merged.langTagRecords = originalName.langTagRecords.map((lt) => ({
			...lt,
		}));
	}

	return merged;
}

function buildUniqueID(font) {
	const fullName =
		font.fullName || `${font.familyName || ''} ${font.styleName || ''}`.trim();
	if (font.manufacturer) return `${font.manufacturer}: ${fullName}`;
	return fullName;
}

function buildPostScriptName(font) {
	// A PostScript name must be ASCII, contain no spaces or the reserved
	// characters '[](){}<>/%', and be at most 63 characters long.
	const sanitize = (s) =>
		(s || '')
			.replace(/[^\x21-\x7e]/g, '') // drop spaces and non-ASCII
			.replace(/[[\](){}<>/%]/g, ''); // drop reserved characters
	const family = sanitize(font.familyName);
	const style = sanitize(font.styleName) || 'Regular';
	return `${family}-${style}`.slice(0, 63);
}

/**
 * Build the post table.
 *
 * Per the OpenType spec and OTS sanitizer, CFF-flavored fonts (those with a
 * `CFF ` table) MUST use post version 3.0 — which omits glyph names because
 * CFF carries them in its own Charset.  Using version 2.0 in a CFF font causes
 * Firefox to reject the font with an OTS warning.
 */
function buildPostTable(font, glyphs, isCFF = false) {
	const italicAngle = font.italicAngle || 0;
	const underlinePosition =
		font.underlinePosition ?? Math.round(-(font.unitsPerEm || 1000) * 0.1);
	const underlineThickness =
		font.underlineThickness ?? Math.round((font.unitsPerEm || 1000) * 0.05);

	const base = {
		italicAngle,
		underlinePosition,
		underlineThickness,
		isFixedPitch: font.isFixedPitch ? 1 : 0,
		minMemType42: 0,
		maxMemType42: 0,
		minMemType1: 0,
		maxMemType1: 0,
	};

	if (isCFF) {
		// Version 3.0: header only, no glyph names.
		return { version: 0x00030000, ...base };
	}

	return {
		version: 0x00020000,
		...base,
		glyphNames: glyphs.map((g) => String(g.name ?? '.notdef')),
	};
}

/**
 * Build the cmap table from glyph unicodes.
 */
function buildCmapTable(glyphs) {
	// Build unicode -> glyphID map
	const unicodeMap = new Map();
	let hasBeyondBMP = false;

	for (let i = 0; i < glyphs.length; i++) {
		const glyph = glyphs[i];
		const codes =
			glyph.unicodes || (glyph.unicode != null ? [glyph.unicode] : []);
		for (const code of codes) {
			if (!unicodeMap.has(code)) {
				unicodeMap.set(code, i);
			}
			if (code > 0xffff) hasBeyondBMP = true;
		}
	}

	// Sort by codepoint
	const sortedEntries = [...unicodeMap.entries()].sort((a, b) => a[0] - b[0]);

	const subtables = [];
	const encodingRecords = [];

	if (hasBeyondBMP) {
		// Use Format 12 (segmented coverage, full 32-bit)
		const groups = buildFormat12Groups(sortedEntries);
		subtables.push({ format: 12, language: 0, groups });
		// Windows full repertoire
		encodingRecords.push({ platformID: 3, encodingID: 10, subtableIndex: 0 });
		// Unicode full
		encodingRecords.push({ platformID: 0, encodingID: 4, subtableIndex: 0 });
	}

	// Format 4 for BMP entries
	const bmpEntries = sortedEntries.filter(([code]) => code <= 0xffff);
	if (bmpEntries.length > 0 || subtables.length === 0) {
		const { segments, glyphIdArray } = buildFormat4Data(bmpEntries);
		const subtableIndex = subtables.length;
		subtables.push({ format: 4, language: 0, segments, glyphIdArray });
		// Windows BMP
		encodingRecords.push({ platformID: 3, encodingID: 1, subtableIndex });
		// Unicode BMP
		encodingRecords.push({ platformID: 0, encodingID: 3, subtableIndex });
	}

	return { version: 0, encodingRecords, subtables };
}

/**
 * Build Format 12 groups from sorted (codepoint, glyphID) pairs.
 */
export function buildFormat12Groups(entries) {
	if (entries.length === 0) return [];

	const groups = [];
	let startCode = entries[0][0];
	let startGlyphID = entries[0][1];
	let prevCode = startCode;
	let prevGlyphID = startGlyphID;

	for (let i = 1; i < entries.length; i++) {
		const [code, gid] = entries[i];
		// Continue group if consecutive codepoints and consecutive glyph IDs
		if (code === prevCode + 1 && gid === prevGlyphID + 1) {
			prevCode = code;
			prevGlyphID = gid;
		} else {
			groups.push({
				startCharCode: startCode,
				endCharCode: prevCode,
				startGlyphID,
			});
			startCode = code;
			startGlyphID = gid;
			prevCode = code;
			prevGlyphID = gid;
		}
	}
	groups.push({
		startCharCode: startCode,
		endCharCode: prevCode,
		startGlyphID,
	});

	return groups;
}

/**
 * Build Format 4 segments from sorted BMP (codepoint, glyphID) pairs.
 * Uses idDelta encoding (idRangeOffset = 0) for simplicity.
 */
export function buildFormat4Data(entries) {
	const segments = [];
	const glyphIdArray = [];
	const lastEntry = entries[entries.length - 1];
	const hasTerminalMapping = lastEntry?.[0] === 0xffff;
	const terminalSegment = {
		startCode: 0xffff,
		endCode: 0xffff,
		idDelta: hasTerminalMapping ? lastEntry[1] - 0xffff : 1,
		idRangeOffset: 0,
	};
	// U+FFFF may map to a glyph, but must occupy its own terminal segment.
	if (hasTerminalMapping) entries = entries.slice(0, -1);

	if (entries.length === 0) {
		segments.push(terminalSegment);
		return { segments, glyphIdArray };
	}

	let segStart = entries[0][0];
	let segDelta = entries[0][1] - entries[0][0];
	let prevCode = entries[0][0];

	for (let i = 1; i < entries.length; i++) {
		const [code, gid] = entries[i];
		const delta = gid - code;
		if (code === prevCode + 1 && delta === segDelta) {
			prevCode = code;
		} else {
			segments.push({
				startCode: segStart,
				endCode: prevCode,
				idDelta: segDelta,
				idRangeOffset: 0,
			});
			segStart = code;
			segDelta = delta;
			prevCode = code;
		}
	}
	segments.push({
		startCode: segStart,
		endCode: prevCode,
		idDelta: segDelta,
		idRangeOffset: 0,
	});

	segments.push(terminalSegment);

	return { segments, glyphIdArray };
}

/**
 * Build the hmtx table from simplified glyphs.
 */
function buildHmtxTable(glyphs) {
	const hMetrics = glyphs.map((g) => ({
		advanceWidth: g.advanceWidth || 0,
		lsb: g.leftSideBearing ?? 0,
	}));
	return { hMetrics, leftSideBearings: [] };
}

/**
 * Build the vhea table from simplified glyphs (vertical header).
 * Mirrors buildHheaTable but for vertical metrics.
 */
function buildVheaTable(glyphs) {
	let advanceHeightMax = 0;
	let minTSB = Infinity;
	let minBSB = Infinity;
	let maxExtent = -Infinity;

	for (const glyph of glyphs) {
		const ah = glyph.advanceHeight || 0;
		if (ah > advanceHeightMax) advanceHeightMax = ah;

		const bbox = getGlyphBBox(glyph);
		if (bbox) {
			const tsb = glyph.topSideBearing ?? 0;
			const height = bbox.yMax - bbox.yMin;
			const bsb = ah - (tsb + height);
			const extent = tsb + height;

			if (tsb < minTSB) minTSB = tsb;
			if (bsb < minBSB) minBSB = bsb;
			if (extent > maxExtent) maxExtent = extent;
		}
	}

	if (minTSB === Infinity) minTSB = 0;
	if (minBSB === Infinity) minBSB = 0;
	if (maxExtent === -Infinity) maxExtent = 0;

	return {
		version: 0x00011000, // v1.1
		vertTypoAscender: 0,
		vertTypoDescender: 0,
		vertTypoLineGap: 0,
		advanceHeightMax,
		minTopSideBearing: minTSB,
		minBottomSideBearing: minBSB,
		yMaxExtent: maxExtent,
		caretSlopeRise: 0,
		caretSlopeRun: 0,
		caretOffset: 0,
		reserved1: 0,
		reserved2: 0,
		reserved3: 0,
		reserved4: 0,
		metricDataFormat: 0,
		numOfLongVerMetrics: glyphs.length,
	};
}

/**
 * Build the vmtx table from simplified glyphs (vertical metrics).
 * Mirrors buildHmtxTable but for advanceHeight / topSideBearing.
 */
function buildVmtxTable(glyphs) {
	const vMetrics = glyphs.map((g) => ({
		advanceHeight: g.advanceHeight || 0,
		topSideBearing: g.topSideBearing ?? 0,
	}));
	return { vMetrics, topSideBearings: [] };
}

/**
 * Build the glyf table from simplified glyphs.
 *
 * Two robustness passes happen here so hand-authored fonts survive export:
 *   1. Command-format (cubic M/L/C) contours are normalised to TrueType
 *      point format. createGlyph accepts cubic contours for convenience, but
 *      the glyf writer needs on/off-curve points; without this conversion a
 *      stray cubic glyph would be written as garbage points.
 *   2. Composite components may reference their base glyph by `glyphName`
 *      instead of `glyphIndex`. Names are resolved against the final glyph
 *      order here — after any auto-injected glyphs — so callers never have to
 *      track indices that shift underneath them.
 */
function buildGlyfTable(glyphs) {
	// name -> index map for resolving composite component references by name.
	const nameToIndex = new Map();
	for (let i = 0; i < glyphs.length; i++) {
		const nm = glyphs[i] && glyphs[i].name;
		if (nm != null && !nameToIndex.has(nm)) nameToIndex.set(nm, i);
	}

	const rawGlyphs = glyphs.map((glyph) => {
		if (glyph.contours && glyph.contours.length > 0) {
			// Normalise cubic command contours to TrueType points if needed.
			const contours = isCubicContours(glyph.contours)
				? glyph.contours.map(cubicContourToPoints)
				: glyph.contours;
			// Simple glyph
			const bbox = getGlyphBBox({ contours });
			return {
				type: 'simple',
				xMin: bbox ? bbox.xMin : 0,
				yMin: bbox ? bbox.yMin : 0,
				xMax: bbox ? bbox.xMax : 0,
				yMax: bbox ? bbox.yMax : 0,
				contours,
				instructions: glyph.instructions || [],
				overlapSimple: glyph.overlapSimple ?? false,
			};
		}
		if (glyph.components && glyph.components.length > 0) {
			// Composite glyph — normalise each component into the low-level
			// writer shape, resolving any name-based references.
			const components = glyph.components.map((comp) =>
				normalizeComponent(comp, nameToIndex),
			);
			return {
				type: 'composite',
				xMin: 0,
				yMin: 0,
				xMax: 0,
				yMax: 0,
				components,
				instructions: glyph.instructions || [],
			};
		}
		// Empty glyph (e.g., space)
		return null;
	});
	for (const glyph of rawGlyphs) {
		if (glyph?.type !== 'composite') continue;
		const bbox = getGlyphBBox({ contours: decomposeGlyph(rawGlyphs, glyph) });
		if (bbox) Object.assign(glyph, bbox);
	}
	return { glyphs: rawGlyphs };
}

/**
 * Encode an integer using Type 2 CharString number encoding.
 * Mirrors the encoder in charstring_compiler.js for the integer cases that
 * advance widths use (hmtx values are unsigned 16-bit, well within range).
 */
function encodeCFFInteger(value) {
	const v = Math.round(value);
	if (v >= -107 && v <= 107) return [v + 139];
	if (v >= 108 && v <= 1131) {
		const x = v - 108;
		return [((x >> 8) & 0xff) + 247, x & 0xff];
	}
	if (v >= -1131 && v <= -108) {
		const x = -v - 108;
		return [((x >> 8) & 0xff) + 251, x & 0xff];
	}
	const u = v < 0 ? v + 0x10000 : v;
	return [28, (u >> 8) & 0xff, u & 0xff];
}

/**
 * Ensure a Type 2 charstring carries a leading width operand. If the existing
 * charstring already encodes a width (per CFF Type 2 spec: an extra operand on
 * the stack before the first moveto/endchar), it is returned unchanged.
 * Otherwise, when a `width` is supplied, the encoded width is prepended.
 *
 * Required for renderers that source glyph advances from the CFF charstring
 * (Chrome/Blink for OpenType-CFF); without it, glyphs render with advance = 0
 * and stack at x = 0.
 */
export function ensureCharStringWidth(charString, width, options = {}) {
	if (!Number.isFinite(width)) return charString;
	const {
		globalSubrs = [],
		localSubrs = [],
		nominalWidthX = 0,
		defaultWidthX = 0,
	} = options;
	// Bail on degenerate charstrings (no endchar or no drawing): the writer
	// normalizes empty charstrings to `[endchar]`, so adding a width prefix
	// only on charstrings that have drawing operators keeps double round-trip
	// stable. See test/sample fonts/invalid-example.otf.
	if (!hasEndChar(charString)) return charString;
	let interpreted = null;
	try {
		interpreted = interpretCharString(charString, globalSubrs, localSubrs);
	} catch {
		return charString;
	}
	if (interpreted.width !== null && interpreted.width !== undefined) {
		return charString;
	}
	if (!interpreted.contours || interpreted.contours.length === 0) {
		return charString;
	}
	if (width === defaultWidthX) return charString;
	const prefix = encodeCFFInteger(width - nominalWidthX);
	const out = new Array(prefix.length + charString.length);
	for (let i = 0; i < prefix.length; i++) out[i] = prefix[i];
	for (let i = 0; i < charString.length; i++)
		out[prefix.length + i] = charString[i];
	return out;
}

/**
 * Walk a Type 2 charstring's bytes (skipping operands) and report whether an
 * `endchar` (0x0e) opcode terminates it. Returns false for empty or operand-
 * only byte sequences, which would otherwise cause the width-prefix logic
 * above to keep growing the bytes on every round-trip.
 */
function hasEndChar(bytes) {
	if (!bytes || bytes.length === 0) return false;
	let i = 0;
	while (i < bytes.length) {
		const b = bytes[i];
		if (b === 0x0e) return true;
		if (b >= 32 && b <= 246) {
			i += 1;
			continue;
		}
		if (b >= 247 && b <= 254) {
			i += 2;
			continue;
		}
		if (b === 28) {
			i += 3;
			continue;
		}
		if (b === 255) {
			i += 5;
			continue;
		}
		// Any other byte (0..27, 29..31) is an operator
		i += b === 12 ? 2 : 1;
	}
	return false;
}

/**
 * Build a minimal CFF table shell from simplified glyphs.
 * Note: This creates the parsed CFF structure that the existing
 * writeCFF function can encode.
 */
function buildCFFShell(font, glyphs, original) {
	if (
		original?.fonts?.[0] &&
		original.fonts[0].charStrings.length <= glyphs.length
	) {
		const cff = structuredClone(original);
		const source = original.fonts[0];
		if (
			!source.topDict?.FontMatrix &&
			font.unitsPerEm !== 1000 &&
			!source.fdArray?.length
		) {
			const scale = 1 / (font.unitsPerEm || 1000);
			cff.fonts[0].topDict = {
				...cff.fonts[0].topDict,
				FontMatrix: [scale, 0, 0, scale, 0, 0],
			};
		}
		if (source.charStrings.length !== glyphs.length) {
			if (source.fdArray?.length || source.topDict?.ROS)
				throw new Error(
					'Appending CID CFF glyphs requires per-FD compilation support.',
				);
			cff.fonts[0].charset = glyphs.slice(1).map((glyph) => {
				let index = cff.strings.indexOf(glyph.name);
				if (index < 0) {
					index = cff.strings.length;
					cff.strings.push(glyph.name || '.notdef');
				}
				return index + 391;
			});
		}
		cff.fonts[0].charStrings = glyphs.map((glyph, index) => {
			const context = getCFFGlyphContext(original, index);
			if (index >= source.charStrings.length)
				return compileCharString(
					glyph.contours || [],
					(glyph.advanceWidth || 0) - context.nominalWidthX,
				);
			const originalContours = interpretCharString(
				source.charStrings[index],
				context.globalSubrs,
				context.localSubrs,
			).contours;
			if (
				JSON.stringify(glyph.contours || []) !==
				JSON.stringify(originalContours)
			) {
				if (source.fdArray?.length || source.topDict?.ROS)
					throw new Error(
						'Editing CID CFF outlines requires per-FD compilation support.',
					);
				return compileCharString(
					glyph.contours || [],
					(glyph.advanceWidth || 0) - context.nominalWidthX,
				);
			}
			return ensureCharStringWidth(
				glyph.charString || source.charStrings[index],
				glyph.advanceWidth,
				context,
			);
		});
		return cff;
	}
	const fontName = font.postScriptName || buildPostScriptName(font);
	const charset = glyphs.slice(1).map((g) => g.name || '.notdef');
	const charStrings = glyphs.map((g) => {
		const width = Number.isFinite(g.advanceWidth) ? g.advanceWidth : undefined;
		if (g.charString && g.charString.length > 0) {
			return ensureCharStringWidth(g.charString, width);
		}
		// Auto-compile CFF contours to charstring bytes if not provided.
		// compileCharString() also handles the empty case by emitting
		// `0 0 rmoveto endchar`, ensuring every entry in the CharStrings
		// INDEX is a valid Type 2 charstring (terminated by endchar 0x0E).
		// An empty byte sequence here would be rejected by font sanitizers
		// (e.g. Firefox/OTS: "Failed validating CharStrings INDEX").
		// The leading width operand (when supplied) is required for renderers
		// that read glyph advances from the CFF charstring rather than hmtx
		// — notably Chrome/Blink for OpenType-CFF, which would otherwise see
		// defaultWidthX = 0 and render every glyph stacked at x = 0.
		return compileCharString(g.contours || [], width);
	});

	// CFF Top DICT string values (FullName, FamilyName, Weight) must be
	// stored as SIDs. Custom strings get SID = 391 + index in the strings array.
	const strings = [];
	function addString(str) {
		const sid = 391 + strings.length;
		strings.push(str);
		return sid;
	}

	const fullName =
		font.fullName || `${font.familyName || ''} ${font.styleName || ''}`.trim();
	const familyName = font.familyName || '';
	const weight = getWeightString(font.weightClass);

	// Charset glyph names also need SIDs
	const charsetSIDs = charset.map((name) => addString(name));

	const unitsPerEm = font.unitsPerEm || 1000;
	const topDict = {
		FullName: addString(fullName),
		FamilyName: addString(familyName),
		Weight: addString(weight),
		FontBBox: [0, font.descender || 0, unitsPerEm, font.ascender || 0],
	};
	// The CFF spec's default FontMatrix is [0.001 0 0 0.001 0 0], i.e. outline
	// units are interpreted as 1/1000 em. When the OTF's unitsPerEm is anything
	// other than 1000, we must emit an explicit FontMatrix of [1/upm ... 1/upm]
	// — otherwise rasterizers render the glyph outlines at the wrong scale
	// relative to hmtx advances and the em-square, producing oversized,
	// overlapping text. (See issue: Oblegg-Regular at upm=2048.)
	if (unitsPerEm !== 1000) {
		const s = 1 / unitsPerEm;
		topDict.FontMatrix = [s, 0, 0, s, 0, 0];
	}

	return {
		majorVersion: 1,
		minorVersion: 0,
		names: [fontName],
		strings,
		globalSubrs: [],
		fonts: [
			{
				topDict,
				charset: charsetSIDs,
				encoding: [],
				charStrings,
				privateDict: {},
				localSubrs: [],
			},
		],
	};
}

function getWeightString(weightClass) {
	if (!weightClass || weightClass <= 400) return 'Regular';
	if (weightClass <= 500) return 'Medium';
	if (weightClass <= 600) return 'SemiBold';
	if (weightClass <= 700) return 'Bold';
	if (weightClass <= 800) return 'ExtraBold';
	return 'Black';
}

/**
 * Build the kern table from simplified kerning pairs.
 */
function buildKernTable(kerning, glyphs) {
	return buildFormat0Kern(resolveKerningPairs(kerning, glyphs).pairs, false);
}

function buildFormat0Kern(pairs, apple) {
	if (pairs.length === 0) return null;

	const nPairs = pairs.length;
	if ((!apple && 14 + nPairs * 6 > 0xffff) || nPairs >= 16384)
		throw new Error('Too many pairs for a single kern Format 0 subtable; use GPOS.');
	const entrySelector = Math.floor(Math.log2(nPairs));
	const searchRange = Math.pow(2, entrySelector) * 6;
	const rangeShift = nPairs * 6 - searchRange;

	return {
		formatVariant: apple ? 'apple' : 'opentype',
		version: apple ? 0x00010000 : 0,
		nTables: 1,
		subtables: [
			{
				...(apple ? { tupleIndex: 0, coverage: 0 } : { version: 0, coverage: 1 }),
				format: 0,
				nPairs,
				searchRange,
				entrySelector,
				rangeShift,
				pairs,
			},
		],
	};
}

function patchLegacyKerning(legacy, original, simplified, glyphs) {
	const apple = legacy.formatVariant === 'apple';
	const subtable = legacy.subtables?.[0];
	if (legacy.subtables?.length !== 1 || subtable.format !== 0 ||
		subtable.coverage !== (apple ? 0 : 1) || !subtable.pairs ||
		JSON.stringify(original.classes || []) !== JSON.stringify(simplified.kerningClasses || []))
		throw new Error('Editing complex legacy kerning requires an explicit kerningFormat.');

	// Apply just the flat-pair delta. Legacy values may differ from GPOS and
	// unrelated GPOS classes must not be expanded into the legacy table.
	const key = (pair) => pair.left * 65536 + pair.right;
	const retained = new Map(subtable.pairs.map((pair) => [key(pair), pair]));
	const before = new Map(resolveKerningPairs(original.pairs, glyphs).pairs.map(
		(pair) => [key(pair), pair.value],
	));
	for (const pair of resolveKerningPairs(simplified.kerning || [], glyphs).pairs) {
		const id = key(pair);
		if (before.get(id) !== pair.value) retained.set(id, pair);
		before.delete(id);
	}
	for (const removed of before.keys()) retained.delete(removed);
	return buildFormat0Kern([...retained.values()].sort((a, b) => key(a) - key(b)), apple);
}

// ===========================================================================
//  KERNING FORMAT BUILDERS
// ===========================================================================

/**
 * Resolve simplified kerning pairs to glyph-index pairs.
 * @returns {{ pairs: Array<{left: number, right: number, value: number}>, nameToIndex: Map }}
 */
function resolveKerningPairs(kerning, glyphs) {
	const nameToIndex = buildNameToIndex(glyphs);
	const unique = new Map();
	for (const pair of kerning) {
		const left = resolveToIndex(pair.left, glyphs, nameToIndex);
		const right = resolveToIndex(pair.right, glyphs, nameToIndex);
		if (left === undefined || right === undefined)
			throw new Error(`Unknown glyph reference in kerning pair ${pair.left}/${pair.right}.`);
		unique.set(left * 65536 + right, { left, right, value: pair.value });
	}
	const pairs = [...unique.values()].sort((a, b) => a.left - b.left || a.right - b.right);
	return { pairs, nameToIndex };
}

/**
 * Dispatch kern table building based on the requested format string.
 */
function buildKernTableForFormat(kerning, glyphs, format) {
	switch (format) {
		case 'kern-ot-f0':
		case 'gpos+kern':
			return buildKernTable(kerning, glyphs);
		case 'kern-ot-f2':
			return buildKernTableOTFormat2(kerning, glyphs);
		case 'kern-apple-f0':
			return buildKernTableAppleFormat0(kerning, glyphs);
		case 'kern-apple-f3':
			return buildKernTableAppleFormat3(kerning, glyphs);
		default:
			return buildKernTable(kerning, glyphs);
	}
}

/**
 * Build an OpenType kern Format 2 (class-based) table from simplified pairs.
 */
function buildKernTableOTFormat2(kerning, glyphs) {
	const { pairs } = resolveKerningPairs(kerning, glyphs);
	if (pairs.length === 0) return null;

	// Group pairs by left glyph to find classes
	const {
		leftClasses,
		rightClasses,
		valueMatrix,
		leftGlyphToClass,
		rightGlyphToClass,
	} = buildClassesFromPairs(pairs);

	const nLeftClasses = leftClasses.length;
	const nRightClasses = rightClasses.length;
	const rowWidth = nRightClasses * 2;

	// Layout: header(8) + leftClassTable + rightClassTable + array
	const headerSize = 8;

	// Find glyph ranges for class tables
	const leftGlyphs = Array.from(leftGlyphToClass.keys()).sort((a, b) => a - b);
	const rightGlyphs = Array.from(rightGlyphToClass.keys()).sort(
		(a, b) => a - b,
	);

	const leftFirstGlyph = leftGlyphs.length > 0 ? leftGlyphs[0] : 0;
	const leftNGlyphs =
		leftGlyphs.length > 0
			? leftGlyphs[leftGlyphs.length - 1] - leftFirstGlyph + 1
			: 0;
	const rightFirstGlyph = rightGlyphs.length > 0 ? rightGlyphs[0] : 0;
	const rightNGlyphs =
		rightGlyphs.length > 0
			? rightGlyphs[rightGlyphs.length - 1] - rightFirstGlyph + 1
			: 0;

	const leftClassTableSize = 4 + leftNGlyphs * 2;
	const rightClassTableSize = 4 + rightNGlyphs * 2;
	const arraySize = nLeftClasses * nRightClasses * 2;

	const leftOffsetTable = headerSize;
	const rightOffsetTable = leftOffsetTable + leftClassTableSize;
	const kerningArrayOffset = rightOffsetTable + rightClassTableSize;

	// Build pre-multiplied offset arrays
	const leftOffsets = [];
	for (let i = 0; i < leftNGlyphs; i++) {
		const g = leftFirstGlyph + i;
		const c = leftGlyphToClass.get(g) ?? 0;
		leftOffsets.push(kerningArrayOffset + c * rowWidth);
	}

	const rightOffsets = [];
	for (let i = 0; i < rightNGlyphs; i++) {
		const g = rightFirstGlyph + i;
		const c = rightGlyphToClass.get(g) ?? 0;
		rightOffsets.push(c * 2);
	}

	return {
		formatVariant: 'opentype',
		version: 0,
		nTables: 1,
		subtables: [
			{
				version: 0,
				coverage: (2 << 8) | 1, // format 2, horizontal
				format: 2,
				rowWidth,
				leftOffsetTable,
				rightOffsetTable,
				kerningArrayOffset,
				leftClassTable: {
					firstGlyph: leftFirstGlyph,
					nGlyphs: leftNGlyphs,
					offsets: leftOffsets,
				},
				rightClassTable: {
					firstGlyph: rightFirstGlyph,
					nGlyphs: rightNGlyphs,
					offsets: rightOffsets,
				},
				nLeftClasses,
				nRightClasses,
				values: valueMatrix,
			},
		],
	};
}

/**
 * Build an Apple kern Format 0 table from simplified pairs.
 */
function buildKernTableAppleFormat0(kerning, glyphs) {
	return buildFormat0Kern(resolveKerningPairs(kerning, glyphs).pairs, true);
}

/**
 * Build an Apple kern Format 3 (compact class-based) table from simplified pairs.
 * Falls back to Apple Format 0 if > 256 classes or > 256 unique values.
 */
function buildKernTableAppleFormat3(kerning, glyphs) {
	const { pairs } = resolveKerningPairs(kerning, glyphs);
	if (pairs.length === 0) return null;

	const {
		leftClasses,
		rightClasses,
		valueMatrix,
		leftGlyphToClass,
		rightGlyphToClass,
	} = buildClassesFromPairs(pairs);

	const leftClassCount = leftClasses.length;
	const rightClassCount = rightClasses.length;

	// Collect unique kern values from the matrix
	const uniqueValues = new Set();
	uniqueValues.add(0);
	for (const row of valueMatrix) {
		for (const v of row) {
			uniqueValues.add(v);
		}
	}

	// Check Format 3 limits (uint8 for all arrays)
	if (
		leftClassCount > 255 ||
		rightClassCount > 255 ||
		uniqueValues.size > 255
	) {
		return buildKernTableAppleFormat0(kerning, glyphs);
	}

	// Build kernValues array and value-to-index map
	const kernValues = Array.from(uniqueValues).sort((a, b) => a - b);
	const valueToIndex = new Map();
	for (let i = 0; i < kernValues.length; i++) {
		valueToIndex.set(kernValues[i], i);
	}

	// Build left/right class arrays indexed by glyph index
	const glyphCount = glyphs.length;
	const leftClassArr = new Array(glyphCount).fill(0);
	const rightClassArr = new Array(glyphCount).fill(0);

	for (const [g, c] of leftGlyphToClass) {
		if (g < glyphCount) leftClassArr[g] = c;
	}
	for (const [g, c] of rightGlyphToClass) {
		if (g < glyphCount) rightClassArr[g] = c;
	}

	// Build kern index array
	const kernIndices = [];
	for (let lc = 0; lc < leftClassCount; lc++) {
		for (let rc = 0; rc < rightClassCount; rc++) {
			const value = valueMatrix[lc]?.[rc] || 0;
			kernIndices.push(valueToIndex.get(value) ?? 0);
		}
	}

	return {
		formatVariant: 'apple',
		version: 0x00010000,
		nTables: 1,
		subtables: [
			{
				coverage: 0x00,
				format: 3,
				tupleIndex: 0,
				glyphCount,
				kernValueCount: kernValues.length,
				leftClassCount,
				rightClassCount,
				flags: 0,
				kernValues,
				leftClasses: leftClassArr,
				rightClasses: rightClassArr,
				kernIndices,
			},
		],
	};
}

/**
 * Build glyph classes from a list of resolved kerning pairs.
 * Groups glyphs with identical kerning profiles into the same class.
 */
function buildClassesFromPairs(pairs) {
	// Build left and right kerning profiles
	// Left profile: for each left glyph, the set of (right, value) entries
	const leftProfiles = new Map(); // leftGlyph → Map<rightGlyph, value>
	const rightGlyphSet = new Set();

	for (const { left, right, value } of pairs) {
		if (!leftProfiles.has(left)) leftProfiles.set(left, new Map());
		leftProfiles.get(left).set(right, value);
		rightGlyphSet.add(right);
	}

	// Group left glyphs by identical kerning profile → same class
	const leftProfileKey = new Map(); // leftGlyph → serialized profile key
	for (const [glyph, profile] of leftProfiles) {
		const entries = Array.from(profile.entries()).sort((a, b) => a[0] - b[0]);
		leftProfileKey.set(glyph, entries.map((e) => `${e[0]}:${e[1]}`).join(','));
	}

	const leftKeyToClass = new Map();
	const leftGlyphToClass = new Map();
	let nextLeftClass = 1; // class 0 = no-kern default
	for (const [glyph, key] of leftProfileKey) {
		if (!leftKeyToClass.has(key)) {
			leftKeyToClass.set(key, nextLeftClass++);
		}
		leftGlyphToClass.set(glyph, leftKeyToClass.get(key));
	}

	// Build right profiles similarly
	const rightProfiles = new Map(); // rightGlyph → Map<leftGlyph, value>
	for (const { left, right, value } of pairs) {
		if (!rightProfiles.has(right)) rightProfiles.set(right, new Map());
		rightProfiles.get(right).set(left, value);
	}

	const rightProfileKey = new Map();
	for (const [glyph, profile] of rightProfiles) {
		const entries = Array.from(profile.entries()).sort((a, b) => a[0] - b[0]);
		rightProfileKey.set(glyph, entries.map((e) => `${e[0]}:${e[1]}`).join(','));
	}

	const rightKeyToClass = new Map();
	const rightGlyphToClass = new Map();
	let nextRightClass = 1;
	for (const [glyph, key] of rightProfileKey) {
		if (!rightKeyToClass.has(key)) {
			rightKeyToClass.set(key, nextRightClass++);
		}
		rightGlyphToClass.set(glyph, rightKeyToClass.get(key));
	}

	const nLeftClasses = nextLeftClass; // 0..nextLeftClass-1
	const nRightClasses = nextRightClass;

	// Build value matrix: leftClasses × rightClasses
	const valueMatrix = [];
	for (let lc = 0; lc < nLeftClasses; lc++) {
		valueMatrix.push(new Array(nRightClasses).fill(0));
	}

	for (const { left, right, value } of pairs) {
		const lc = leftGlyphToClass.get(left) ?? 0;
		const rc = rightGlyphToClass.get(right) ?? 0;
		valueMatrix[lc][rc] = value;
	}

	const leftClasses = Array.from({ length: nLeftClasses }, (_, i) => i);
	const rightClasses = Array.from({ length: nRightClasses }, (_, i) => i);

	return {
		leftClasses,
		rightClasses,
		valueMatrix,
		leftGlyphToClass,
		rightGlyphToClass,
	};
}

// ===========================================================================
//  GPOS KERNING BUILDERS
// ===========================================================================

/**
 * Build a minimal GPOS table from simplified kerning pairs.
 * Creates a single PairPos Format 1 lookup with a 'kern' feature.
 */
function buildGPOSFromKerning(kerning, glyphs) {
	const { pairs } = resolveKerningPairs(kerning, glyphs);
	if (pairs.length === 0) return null;

	return buildGPOSFromLookups([buildPairPosLookup(pairs)]);
}

/**
 * Wrap one or more GPOS lookups in a minimal GPOS table whose 'kern' feature
 * references every supplied lookup (in order).
 */
function buildGPOSFromLookups(lookups) {
	if (!lookups || lookups.length === 0) return null;
	const lookupIndices = lookups.map((_, i) => i);

	return {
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
					feature: {
						featureParamsOffset: 0,
						lookupListIndices: lookupIndices,
					},
				},
			],
		},
		lookupList: {
			lookups,
		},
	};
}

/**
 * Merge kerning pairs into an existing GPOS table.
 * Replaces the 'kern' feature lookups; preserves all other features/lookups.
 */
function collectLayoutTargets(lookupList) {
	const contextualTargets = new Set();
	const visited = new WeakSet();
	let fields = 0;
	const collectTargets = (node, depth = 0) => {
		if (++fields > 10000000 || depth > 64)
			throw new Error(
				'Layout dependency traversal exceeds the complexity limit.',
			);
		if (!node || typeof node !== 'object') return;
		if (visited.has(node)) return;
		visited.add(node);
		if (Number.isInteger(node.lookupListIndex))
			contextualTargets.add(node.lookupListIndex);
		for (const value of Object.values(node)) collectTargets(value, depth + 1);
	};
	collectTargets(lookupList);
	return contextualTargets;
}

function patchImportedKerning(existingGPOS, simplified, original, glyphs) {
	const contextualTargets = collectLayoutTargets(existingGPOS.lookupList);
	const records = existingGPOS.featureList.featureRecords;
	const indices = new Set(
		records
			.filter((record) => record.featureTag === 'kern')
			.flatMap((record) => record.feature.lookupListIndices),
	);
	if (!indices.size) return null;
	const gpos = structuredClone(existingGPOS);
	const key = (left, right) =>
		JSON.stringify([
			resolveGlyphId(glyphs, left),
			resolveGlyphId(glyphs, right),
		]);
	const before = new Map(
		original.pairs.map((pair) => [key(pair.left, pair.right), pair.value]),
	);
	const after = new Map(
		(simplified.kerning || []).map((pair) => [
			key(pair.left, pair.right),
			pair.value,
		]),
	);
	const changed = new Set(
		[...before.keys(), ...after.keys()].filter(
			(pair) => before.get(pair) !== after.get(pair),
		),
	);
	const classesChanged =
		JSON.stringify(original.classes || []) !==
		JSON.stringify(simplified.kerningClasses || []);
	const seen = new Set();
	let complex =
		records.filter((record) => record.featureTag === 'kern').length > 1 ||
		!!gpos.featureVariations;
	for (const index of indices) {
		const lookup = gpos.lookupList.lookups[index];
		const shared =
			contextualTargets.has(index) ||
			!!gpos.featureVariations ||
			records.some(
				(record) =>
					record.featureTag !== 'kern' &&
					record.feature.lookupListIndices.includes(index),
			);
		complex ||= shared || !!lookup.lookupFlag;
		for (const wrapped of lookup.subtables) {
			const subtable = lookup.lookupType === 9 ? wrapped.subtable : wrapped;
			if (
				!subtable ||
				(lookup.lookupType !== 2 && wrapped.extensionLookupType !== 2) ||
				subtable.format !== 1
			) {
				complex = true;
				continue;
			}
			const coverage =
				subtable.coverage.glyphs ||
				(subtable.coverage.ranges || []).flatMap((range) =>
					Array.from(
						{ length: range.endGlyphID - range.startGlyphID + 1 },
						(_, offset) => range.startGlyphID + offset,
					),
				);
			const hasClasses = lookup.subtables.some((st) => st.format === 2);
			for (const [leftIndex, pairs] of subtable.pairSets.entries()) {
				for (let i = pairs.length - 1; i >= 0; i--) {
					const pair = pairs[i];
					complex ||=
						!!subtable.valueFormat2 || (subtable.valueFormat1 & ~4) !== 0;
					const pairKey = key(
						glyphs[coverage[leftIndex]]?.name,
						glyphs[pair.secondGlyph]?.name,
					);
					if (!changed.has(pairKey)) continue;
					const advanceOnly = subtable.valueFormat1 === 4 && !subtable.valueFormat2;
					const mask = hasClasses && advanceOnly && pair.value1.xAdvance === 0;
					if (shared || (seen.has(pairKey) && !mask))
						throw new Error(
							'Kerning edit requires disambiguating shared or repeated positioning records.',
						);
					if (!(subtable.valueFormat1 & 4))
						throw new Error(
							'Kerning edit requires adding a ValueRecord field; edit the raw GPOS table explicitly.',
						);
					// A zero advance still matches and suppresses the following class.
					if (!after.has(pairKey) && advanceOnly) pairs.splice(i, 1);
					else if (!seen.has(pairKey)) pair.value1.xAdvance = after.get(pairKey) ?? 0;
					seen.add(pairKey);
				}
			}
		}
	}
	if (!classesChanged && [...changed].every((pair) => seen.has(pair)))
		return gpos;
	if (complex)
		throw new Error(
			'Kerning edit requires unsupported reconstruction of retained class, variable, flagged or shared positioning; edit raw GPOS explicitly.',
		);
	return null;
}

function mergeKerningIntoGPOS(existingGPOS, kerning, glyphs) {
	const resolved = resolveKerningPairs(kerning, glyphs);
	return replaceKernLookupsInGPOS(existingGPOS, [
		buildPairPosLookup(resolved.pairs),
	]);
}

/**
 * Build a PairPos Format 1 lookup from resolved glyph-index pairs.
 */
function buildPairPosLookup(pairs) {
	// Group by first (left) glyph
	const byLeft = new Map();
	for (const { left, right, value } of pairs) {
		if (!byLeft.has(left)) byLeft.set(left, []);
		byLeft
			.get(left)
			.push({ secondGlyph: right, value1: { xAdvance: value }, value2: null });
	}

	// Sort coverage glyphs and pair sets
	const covGlyphs = Array.from(byLeft.keys()).sort((a, b) => a - b);
	const pairSets = covGlyphs.map((g) => {
		const ps = byLeft.get(g);
		ps.sort((a, b) => a.secondGlyph - b.secondGlyph);
		return ps;
	});

	return {
		lookupType: 2,
		lookupFlag: 0,
		subtables: [
			{
				format: 1,
				coverage: { format: 1, glyphs: covGlyphs },
				valueFormat1: 0x0004, // xAdvance
				valueFormat2: 0x0000,
				pairSets,
			},
		],
	};
}

// ===========================================================================
//  CLASS-BASED GPOS KERNING BUILDERS
// ===========================================================================

/**
 * Build a compact ClassDef (format 2) from a Map<glyphIndex, classIndex>.
 * Coalesces consecutive same-class glyphs into ranges.
 */
function buildKerningClassDef(glyphClassMap) {
	const entries = Array.from(glyphClassMap.entries()).sort(
		(a, b) => a[0] - b[0],
	);
	const ranges = [];
	for (const [gi, cls] of entries) {
		const last = ranges[ranges.length - 1];
		if (last && last.class === cls && gi === last.endGlyphID + 1) {
			last.endGlyphID = gi;
		} else {
			ranges.push({ startGlyphID: gi, endGlyphID: gi, class: cls });
		}
	}
	return { format: 2, ranges };
}

/**
 * Build a compact Coverage (format 2) from a sorted array of glyph indices.
 */
function buildKerningCoverage(sortedGlyphs) {
	const ranges = [];
	for (let i = 0; i < sortedGlyphs.length; i++) {
		const gi = sortedGlyphs[i];
		const last = ranges[ranges.length - 1];
		if (last && gi === last.endGlyphID + 1) {
			last.endGlyphID = gi;
		} else {
			ranges.push({ startGlyphID: gi, endGlyphID: gi, startCoverageIndex: i });
		}
	}
	return { format: 2, ranges };
}

/**
 * Resolve a kerningClasses reference (`@className` or a bare glyph name) to an
 * array of glyph indices, using the provided class dictionary.
 */
function resolveKernClassRefToIndices(ref, classDict, nameToIndex) {
	if (typeof ref === 'string' && ref.startsWith('@')) {
		const members = classDict[ref.slice(1)];
		if (!members) return [];
		const out = [];
		for (const n of members) {
			const gi = nameToIndex.get(n);
			if (gi !== undefined) out.push(gi);
		}
		return out;
	}
	const gi = nameToIndex.get(ref);
	return gi !== undefined ? [gi] : [];
}

/**
 * Build a single GPOS PairPos Format 2 (class-based) lookup directly from one
 * kerningClasses group — WITHOUT permuting every member pair.
 *
 * Returns `null` when the group cannot be represented as a single Format 2
 * subtable (empty, or overlapping classes assign a glyph to two classes); the
 * caller then falls back to expanding the group into individual pairs.
 *
 * @returns {object|null} a lookup object, or null
 */
function buildPairPosFormat2Lookup(group, glyphs) {
	const nameToIndex = new Map();
	for (let i = 0; i < glyphs.length; i++) {
		if (glyphs[i].name) nameToIndex.set(glyphs[i].name, i);
	}

	const { leftClasses = {}, rightClasses = {}, pairs = [] } = group;

	// Assign a distinct class index (≥1) to every distinct left/right reference.
	const leftRefClass = new Map();
	const rightRefClass = new Map();
	const leftClassIndices = [null]; // index 0 reserved (default / no-kern)
	const rightClassIndices = [null];

	function ensureClass(ref, dict, refMap, store) {
		if (refMap.has(ref)) return refMap.get(ref);
		const ci = store.length;
		store.push(resolveKernClassRefToIndices(ref, dict, nameToIndex));
		refMap.set(ref, ci);
		return ci;
	}

	const cells = [];
	for (const p of pairs) {
		if (!p || !p.value) continue;
		const lc = ensureClass(p.left, leftClasses, leftRefClass, leftClassIndices);
		const rc = ensureClass(
			p.right,
			rightClasses,
			rightRefClass,
			rightClassIndices,
		);
		cells.push({ lc, rc, value: p.value });
	}

	const class1Count = leftClassIndices.length;
	const class2Count = rightClassIndices.length;
	if (class1Count <= 1 || class2Count <= 1 || cells.length === 0) return null;

	// Build glyph→class maps with conflict detection (a glyph may belong to
	// only one class per side in a single Format 2 subtable).
	const glyphLeft = new Map();
	const glyphRight = new Map();
	for (let ci = 1; ci < class1Count; ci++) {
		for (const gi of leftClassIndices[ci]) {
			if (glyphLeft.has(gi) && glyphLeft.get(gi) !== ci) return null;
			glyphLeft.set(gi, ci);
		}
	}
	for (let ci = 1; ci < class2Count; ci++) {
		for (const gi of rightClassIndices[ci]) {
			if (glyphRight.has(gi) && glyphRight.get(gi) !== ci) return null;
			glyphRight.set(gi, ci);
		}
	}
	if (glyphLeft.size === 0 || glyphRight.size === 0) return null;

	// Build the class1 × class2 value matrix.
	const class1Records = [];
	for (let c1 = 0; c1 < class1Count; c1++) {
		const row = [];
		for (let c2 = 0; c2 < class2Count; c2++) {
			row.push({ value1: { xAdvance: 0 }, value2: null });
		}
		class1Records.push(row);
	}
	for (const { lc, rc, value } of cells) {
		class1Records[lc][rc].value1.xAdvance = value;
	}

	const covGlyphs = Array.from(glyphLeft.keys()).sort((a, b) => a - b);

	return {
		lookupType: 2,
		lookupFlag: 0,
		subtables: [
			{
				format: 2,
				coverage: buildKerningCoverage(covGlyphs),
				valueFormat1: 0x0004, // xAdvance
				valueFormat2: 0x0000,
				classDef1: buildKerningClassDef(glyphLeft),
				classDef2: buildKerningClassDef(glyphRight),
				class1Count,
				class2Count,
				class1Records,
			},
		],
	};
}

/**
 * Expand a kerningClasses structure (array of groups) into a flat array of
 * individual `{ left, right, value }` pairs (glyph names). Used for the legacy
 * kern table and as a fallback when Format 2 cannot represent a group.
 */
function expandKerningClasses(kerningClasses, glyphs) {
	if (!Array.isArray(kerningClasses)) return [];
	const nameSet = new Set();
	for (const g of glyphs) if (g.name) nameSet.add(g.name);

	function resolve(ref, dict) {
		if (typeof ref === 'string' && ref.startsWith('@')) {
			const members = dict[ref.slice(1)];
			return members ? members.filter((n) => nameSet.has(n)) : [];
		}
		return nameSet.has(ref) ? [ref] : [];
	}

	const out = [];
	for (const group of kerningClasses) {
		if (!group || !Array.isArray(group.pairs)) continue;
		const { leftClasses = {}, rightClasses = {}, pairs = [] } = group;
		for (const p of pairs) {
			if (!p || !p.value) continue;
			const lefts = resolve(p.left, leftClasses);
			const rights = resolve(p.right, rightClasses);
			for (const l of lefts) {
				for (const r of rights) {
					out.push({ left: l, right: r, value: p.value });
				}
			}
		}
	}
	return out;
}

/**
 * Build the GPOS lookups for kerning: one class-based PairPos Format 2 lookup
 * per representable group, with individual exceptions matched first.
 * @returns {object[]} array of lookup objects (possibly empty)
 */
function buildKerningLookups(kerningClasses, individualKerning, glyphs) {
	const lookups = [];
	let individual = individualKerning ? [...individualKerning] : [];

	const groups = Array.isArray(kerningClasses) ? kerningClasses : [];
	for (const group of groups) {
		if (!group || !Array.isArray(group.pairs) || group.pairs.length === 0) {
			continue;
		}
		const f2 = buildPairPosFormat2Lookup(group, glyphs);
		if (f2) {
			lookups.push(f2);
		} else {
			// Could not represent this group as Format 2 — expand to individuals.
			individual = expandKerningClasses([group], glyphs).concat(individual);
		}
	}

	if (individual.length > 0) {
		const { pairs } = resolveKerningPairs(individual, glyphs);
		const exceptions = buildPairPosLookup(pairs);
		if (!lookups.length) return [exceptions];
		// Subtables stop at the first match; separate lookups accumulate. Mask
		// exceptions in later class lookups without applying their advance twice.
		lookups[0].subtables.unshift(exceptions.subtables[0]);
		for (const lookup of lookups.slice(1)) {
			const mask = buildPairPosLookup(pairs.map((pair) => ({ ...pair, value: 0 })));
			lookup.subtables.unshift(mask.subtables[0]);
		}
	}

	return lookups;
}

/**
 * Replace the 'kern' feature lookups of an existing GPOS table with the given
 * lookups, preserving all other features and lookups. Returns a new GPOS object
 * or null when the existing GPOS structure is incomplete.
 */
function replaceKernLookupsInGPOS(existingGPOS, newLookups) {
	if (!newLookups || newLookups.length === 0) return null;
	const gpos = JSON.parse(JSON.stringify(existingGPOS));

	if (
		!gpos.scriptList?.scriptRecords ||
		!gpos.featureList?.featureRecords ||
		!gpos.lookupList?.lookups
	) {
		return null;
	}

	// Collect and remove all existing kern lookups.
	const oldKernIndices = new Set();
	for (const rec of gpos.featureList.featureRecords) {
		if (rec.featureTag === 'kern') {
			for (const idx of rec.feature.lookupListIndices) oldKernIndices.add(idx);
		}
	}

	// Append the new lookups.
	const newIndices = [];
	for (const lk of newLookups) {
		newIndices.push(gpos.lookupList.lookups.length);
		gpos.lookupList.lookups.push(lk);
	}

	// Point the kern feature(s) at the new lookups (or create one).
	let foundKern = false;
	for (const rec of gpos.featureList.featureRecords) {
		if (rec.featureTag === 'kern') {
			rec.feature.lookupListIndices = [...newIndices];
			foundKern = true;
		}
	}
	if (!foundKern) {
		gpos.featureList.featureRecords.push({
			featureTag: 'kern',
			feature: { featureParamsOffset: 0, lookupListIndices: [...newIndices] },
		});
		const kernFeatureIdx = gpos.featureList.featureRecords.length - 1;
		for (const sr of gpos.scriptList.scriptRecords) {
			if (sr.script.defaultLangSys) {
				sr.script.defaultLangSys.featureIndices.push(kernFeatureIdx);
			}
			for (const lr of sr.script.langSysRecords || []) {
				lr.langSys.featureIndices.push(kernFeatureIdx);
			}
		}
	}

	return gpos;
}

/**
 * Build the fvar table from simplified axes and instances.
 * Adds name records to the existing name table for axis and instance names.
 */
function buildFvarTable(simplified, nameTable) {
	const { axes, instances = [] } = simplified;
	const original = simplified.tables?.fvar;
	let nextNameID =
		Math.max(255, ...nameTable.names.map((record) => record.nameID)) + 1;

	const fvarAxes = axes.map((axis) => {
		const originalAxis = original?.axes.find(
			(entry) => entry.axisTag === axis.tag,
		);
		const nameID = originalAxis?.axisNameID ?? nextNameID++;
		// Add the axis name to the name table
		addNameRecord(nameTable, nameID, axis.name || axis.tag);
		return {
			axisTag: axis.tag,
			minValue: axis.min,
			defaultValue: axis.default,
			maxValue: axis.max,
			flags: ((originalAxis?.flags || 0) & ~1) | (axis.hidden ? 1 : 0),
			axisNameID: nameID,
		};
	});

	const fvarInstances = instances.map((inst, index) => {
		const originalInstance = original?.instances[index];
		const nameID = originalInstance?.subfamilyNameID ?? nextNameID++;
		addNameRecord(nameTable, nameID, inst.name);
		const coordinates = axes.map((a) => inst.coordinates[a.tag] ?? a.default);
		const instance = {
			subfamilyNameID: nameID,
			flags: originalInstance?.flags || 0,
			coordinates,
		};
		if (inst.postScriptName) {
			const psNameID =
				originalInstance?.postScriptNameID !== 0xffff
					? (originalInstance?.postScriptNameID ?? nextNameID++)
					: nextNameID++;
			addNameRecord(nameTable, psNameID, inst.postScriptName);
			instance.postScriptNameID = psNameID;
		}
		return instance;
	});

	return {
		majorVersion: 1,
		minorVersion: 0,
		reserved: 2,
		axisSize: 20,
		instanceSize:
			4 +
			axes.length * 4 +
			(fvarInstances.some((i) => i.postScriptNameID !== undefined) ? 2 : 0),
		axes: fvarAxes,
		instances: fvarInstances,
	};
}

/**
 * Helper: add a name record to the name table for all three platforms.
 */
function addNameRecord(nameTable, nameID, value) {
	if (!value) return;
	const records = [
		{ platformID: 3, encodingID: 1, languageID: 0x0409, nameID, value },
		{ platformID: 1, encodingID: 0, languageID: 0, nameID, value },
		{ platformID: 0, encodingID: 3, languageID: 0, nameID, value },
	];
	for (const record of records) {
		const existing = nameTable.names.find(
			(entry) =>
				entry.nameID === nameID &&
				entry.platformID === record.platformID &&
				entry.encodingID === record.encodingID &&
				entry.languageID === record.languageID,
		);
		if (existing) existing.value = value;
		else nameTable.names.push(record);
	}
}

/**
 * Build a STAT (Style Attributes) table from axes and instances.
 * Auto-generates format 1 axis value tables for each axis default value,
 * plus format 2 range axis values when instances provide additional values.
 * Uses the 'Regular' elided fallback name per OpenType spec convention.
 */
function buildSTATTable(simplified, nameTable) {
	const { axes } = simplified;

	// Find the next available nameID after what the name table already has
	let nextNameID = 256;
	for (const rec of nameTable.names) {
		if (rec.nameID >= nextNameID) nextNameID = rec.nameID + 1;
	}

	// Build designAxes array (STAT axis records)
	const designAxes = axes.map((axis) => {
		const nameID = nextNameID++;
		addNameRecord(nameTable, nameID, axis.name || axis.tag);
		return {
			axisTag: axis.tag,
			axisNameID: nameID,
			axisOrdering: 0,
		};
	});

	// Build axis value tables: one format 1 entry per axis for its default value
	const axisValues = [];
	for (let axisIndex = 0; axisIndex < axes.length; axisIndex++) {
		const axis = axes[axisIndex];
		const nameID = nextNameID++;
		const axisLabel = axis.name || axis.tag;
		addNameRecord(nameTable, nameID, axisLabel);

		// Flag the default value with ELIDABLE_AXIS_VALUE_NAME (0x0002)
		// so it can be omitted in UI when it equals the default
		const isDefault = true;
		axisValues.push({
			format: 1,
			axisIndex,
			flags: isDefault ? 0x0002 : 0,
			valueNameID: nameID,
			value: axis.default,
		});
	}

	// Elided fallback name — 'Regular' per OpenType convention
	const elidedNameID = nextNameID++;
	addNameRecord(nameTable, elidedNameID, 'Regular');

	return {
		majorVersion: 1,
		minorVersion: 1,
		designAxes,
		axisValues,
		elidedFallbackNameID: elidedNameID,
	};
}

/**
 * Build a STAT table from explicit axisStyles.
 * Handles all 4 STAT axis value formats based on which fields are present.
 */
function buildSTATFromAxisStyles(simplified, nameTable) {
	const { axes, axisStyles } = simplified;

	let nextNameID = 256;
	for (const rec of nameTable.names) {
		if (rec.nameID >= nextNameID) nextNameID = rec.nameID + 1;
	}

	// Build designAxes array
	const designAxes = axes.map((axis) => {
		const nameID = nextNameID++;
		addNameRecord(nameTable, nameID, axis.name || axis.tag);
		return {
			axisTag: axis.tag,
			axisNameID: nameID,
			axisOrdering: 0,
		};
	});

	// Build axis tag → index lookup
	const tagToIndex = {};
	for (let i = 0; i < axes.length; i++) {
		tagToIndex[axes[i].tag] = i;
	}

	// Convert simplified axis values to STAT format
	const axisValues = [];
	if (axisStyles.values) {
		for (const av of axisStyles.values) {
			const nameID = nextNameID++;
			addNameRecord(nameTable, nameID, av.name || '');

			if (av._raw) {
				// Preserved unknown format — restore directly
				axisValues.push({ ...av._raw, valueNameID: nameID });
			} else if (av.values) {
				// Format 4: multi-axis
				const entries = Object.entries(av.values).map(([tag, value]) => ({
					axisIndex: tagToIndex[tag] ?? 0,
					value,
				}));
				axisValues.push({
					format: 4,
					axisCount: entries.length,
					flags: av.flags ?? 0,
					valueNameID: nameID,
					axisValues: entries,
				});
			} else if (av.range) {
				// Format 2: range
				axisValues.push({
					format: 2,
					axisIndex: tagToIndex[av.axis] ?? 0,
					flags: av.flags ?? 0,
					valueNameID: nameID,
					nominalValue: av.range[1],
					rangeMinValue: av.range[0],
					rangeMaxValue: av.range[2],
				});
			} else if (av.linkedValue !== undefined) {
				// Format 3: linked value
				axisValues.push({
					format: 3,
					axisIndex: tagToIndex[av.axis] ?? 0,
					flags: av.flags ?? 0,
					valueNameID: nameID,
					value: av.value,
					linkedValue: av.linkedValue,
				});
			} else {
				// Format 1: single value
				axisValues.push({
					format: 1,
					axisIndex: tagToIndex[av.axis] ?? 0,
					flags: av.flags ?? 0,
					valueNameID: nameID,
					value: av.value,
				});
			}
		}
	}

	// Elided fallback name
	const elidedNameID = nextNameID++;
	addNameRecord(
		nameTable,
		elidedNameID,
		axisStyles.elidedFallbackName || 'Regular',
	);

	return {
		majorVersion: 1,
		minorVersion: 1,
		designAxes,
		axisValues,
		elidedFallbackNameID: elidedNameID,
	};
}

/**
 * Build an avar table from the simplified axisMapping.
 */
function buildAvarTable(simplified) {
	const { axes, axisMapping } = simplified;

	const segmentMaps = axes.map((axis) => {
		const maps = axisMapping[axis.tag];
		if (!maps || maps.length === 0) {
			// Identity mapping: required minimum entries
			return {
				positionMapCount: 3,
				axisValueMaps: [
					{ fromCoordinate: -1, toCoordinate: -1 },
					{ fromCoordinate: 0, toCoordinate: 0 },
					{ fromCoordinate: 1, toCoordinate: 1 },
				],
			};
		}
		return {
			positionMapCount: maps.length,
			axisValueMaps: maps.map((m) => ({
				fromCoordinate: m.from,
				toCoordinate: m.to,
			})),
		};
	});

	return {
		majorVersion: 1,
		minorVersion: 0,
		reserved: 0,
		segmentMaps,
	};
}

/**
 * Build an MVAR table from the simplified metricVariations.
 * Reconstructs the ItemVariationStore and value records.
 */
function buildMVARTable(simplified) {
	const { axes, metricVariations } = simplified;
	const { regions, metrics } = metricVariations;

	// Build the variation region list with axis-tag keys → axis-indexed arrays
	const tagToIndex = {};
	for (let i = 0; i < axes.length; i++) {
		tagToIndex[axes[i].tag] = i;
	}

	const ivsRegions = regions.map((region) => {
		const regionAxes = [];
		for (let a = 0; a < axes.length; a++) {
			const tag = axes[a].tag;
			if (region.axes[tag]) {
				const [start, peak, end] = region.axes[tag];
				regionAxes.push({ startCoord: start, peakCoord: peak, endCoord: end });
			} else {
				regionAxes.push({ startCoord: 0, peakCoord: 0, endCoord: 0 });
			}
		}
		return { regionAxes };
	});

	// Collect all unique region indices used across all metrics
	const allRegionIndices = new Set();
	for (const deltas of Object.values(metrics)) {
		for (const d of deltas) {
			allRegionIndices.add(d.region);
		}
	}
	const regionIndexes = [...allRegionIndices].sort((a, b) => a - b);
	const regionToLocal = new Map();
	for (let i = 0; i < regionIndexes.length; i++) {
		regionToLocal.set(regionIndexes[i], i);
	}

	// Build delta sets: one row per metric, columns = regions
	const metricEntries = Object.entries(metrics);
	const deltaSets = [];
	const valueRecords = [];

	for (const [humanName, deltas] of metricEntries) {
		const tag = MVAR_NAME_TAGS[humanName] || humanName;
		const row = new Array(regionIndexes.length).fill(0);
		for (const d of deltas) {
			const localIdx = regionToLocal.get(d.region);
			if (localIdx !== undefined) row[localIdx] = d.delta;
		}
		deltaSets.push(row);
		valueRecords.push({
			valueTag: tag,
			deltaSetOuterIndex: 0,
			deltaSetInnerIndex: deltaSets.length - 1,
		});
	}

	// Determine the per-column delta width and reorder columns so that the
	// "word" columns form the LEADING wordDeltaCount columns. The
	// ItemVariationData format stores word deltas first, then short deltas, so a
	// word-sized delta sitting in a trailing column would otherwise be written
	// with the narrower short encoding and wrap around on round-trip.
	const LONG_WORDS = 0x8000;
	let needsLong = false;
	for (const row of deltaSets) {
		for (const v of row) {
			if (v < -32768 || v > 32767) {
				needsLong = true;
				break;
			}
		}
		if (needsLong) break;
	}
	// In long mode a "word" column is int32 (values beyond int16); otherwise a
	// "word" column is int16 (values beyond int8).
	const wordCols = [];
	const shortCols = [];
	for (let r = 0; r < regionIndexes.length; r++) {
		let needsWord = false;
		for (const row of deltaSets) {
			const v = row[r];
			if (needsLong ? v < -32768 || v > 32767 : v < -128 || v > 127) {
				needsWord = true;
				break;
			}
		}
		(needsWord ? wordCols : shortCols).push(r);
	}
	const columnOrder = [...wordCols, ...shortCols];
	const orderedRegionIndexes = columnOrder.map((r) => regionIndexes[r]);
	const orderedDeltaSets = deltaSets.map((row) =>
		columnOrder.map((r) => row[r]),
	);
	const wordDeltaCount = needsLong
		? wordCols.length | LONG_WORDS
		: wordCols.length;

	return {
		majorVersion: 1,
		minorVersion: 0,
		reserved: 0,
		valueRecordSize: 8,
		valueRecords,
		itemVariationStore: {
			format: 1,
			variationRegionList: {
				axisCount: axes.length,
				regions: ivsRegions,
			},
			itemVariationData: [
				{
					itemCount: orderedDeltaSets.length,
					wordDeltaCount,
					regionIndexes: orderedRegionIndexes,
					deltaSets: orderedDeltaSets,
				},
			],
		},
	};
}

// ===========================================================================
//  GSUB FROM SIMPLIFIED SUBSTITUTIONS
// ===========================================================================

/**
 * Build a glyph name → index mapping. Supports names, numeric codepoints,
 * and hex strings ('U+0041', '0x41') via resolveGlyphId.
 */
function buildNameToIndex(glyphs) {
	const map = new Map();
	for (let i = 0; i < glyphs.length; i++) {
		if (glyphs[i].name) map.set(glyphs[i].name, i);
	}
	return map;
}

/**
 * Resolve a glyph reference (name, codepoint, hex) to a glyph index.
 * Returns undefined if the glyph can't be found.
 */
function resolveToIndex(ref, glyphs, nameToIndex) {
	// Fast path: direct name lookup
	if (typeof ref === 'string' && nameToIndex.has(ref)) {
		return nameToIndex.get(ref);
	}
	// Slow path: resolveGlyphId handles U+XXXX, 0xXX, numeric
	const name = resolveGlyphId(glyphs, ref);
	if (name !== undefined) {
		return nameToIndex.get(name);
	}
	return undefined;
}

/**
 * Build a complete GSUB table from simplified substitution rules
 * and any raw (non-simplifiable) lookups from the original font.
 *
 * @param {object[]} substitutions - Simplified substitution rules.
 * @param {object[]} rawLookups - Raw lookup objects (types 5/6) to preserve.
 * @param {object[]} glyphs - Simplified glyphs array.
 * @returns {object} Full GSUB table structure.
 */
function patchImportedSubstitutions(original, projection, simplified, glyphs) {
	const before = projection.substitutions;
	const after = simplified.substitutions || [];
	const contextualTargets = collectLayoutTargets(original.lookupList);
	const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
	const ids = new Set(before.map((rule) => rule.lookup?.id));
	const metadataChanged = !same(
		extractSubstitutionMetadata(original),
		simplified.substitutionMetadata,
	);
	const added = after.some((rule) => !ids.has(rule.lookup?.id));
	if (metadataChanged || added) {
		if (
			original.featureVariations ||
			original.lookupList.lookups.some(
				(lookup) => ![1, 2, 3, 4, 8].includes(lookup.lookupType),
			) ||
			original.featureList.featureRecords.some(
				(record) => record.feature.featureParams,
			)
		)
			throw new Error(
				'Adding GSUB lookups or changing metadata requires explicit raw layout editing for this imported font.',
			);
		return null;
	}
	const gsub = structuredClone(original);
	const nameToIndex = buildNameToIndex(glyphs);
	for (const id of ids) {
		const oldRules = before.filter((rule) => rule.lookup?.id === id);
		const newRules = after.filter((rule) => rule.lookup?.id === id);
		if (same(oldRules, newRules)) continue;
		const lookup = original.lookupList.lookups[id];
		const bindings = (rules) => [
			...new Set(
				rules.map((rule) =>
					JSON.stringify([
						rule.type,
						rule.feature,
						rule.script,
						rule.language,
						rule.allScripts,
						rule.lookup,
					]),
				),
			),
		];
		if (
			!lookup ||
			contextualTargets.has(id) ||
			lookup.subtables.length !== 1 ||
			oldRules.some((rule) => rule.type === 'contextual') ||
			bindings(oldRules).length !== 1 ||
			(newRules.length && !same(bindings(oldRules), bindings(newRules)))
		)
			throw new Error(
				'GSUB edit requires disambiguating shared, contextual or multi-subtable rules; edit raw GSUB explicitly.',
			);
		gsub.lookupList.lookups[id] = newRules.length
			? buildLookupFromRules(newRules[0].type, newRules, glyphs, nameToIndex)
			: {
					...lookup,
					lookupType: 1,
					subtables: [
						{
							format: 2,
							coverage: { format: 1, glyphs: [] },
							substituteGlyphIDs: [],
						},
					],
				};
	}
	const rawBefore = projection.rawLookups;
	const rawAfter = simplified._rawGSUBLookups || [];
	if (
		!same(
			rawBefore.map(({ index, features }) => ({ index, features })),
			rawAfter.map(({ index, features }) => ({ index, features })),
		)
	)
		throw new Error(
			'Changing raw GSUB lookup identities requires explicit raw table editing.',
		);
	for (const raw of rawAfter)
		gsub.lookupList.lookups[raw.index] = structuredClone(raw.lookup);
	return gsub;
}

function buildGSUBFromSubstitutions(
	substitutions,
	rawLookups,
	glyphs,
	metadata = {},
) {
	const nameToIndex = buildNameToIndex(glyphs);
	const lookups = [];
	const featureMap = new Map(); // 'featureTag' → { lookupIndices: Set, scripts: Map }
	const lookupIndexRemap = new Map();

	// Group substitutions by type + feature tag
	const groups = groupSubstitutions(substitutions);
	let syntheticLookupId = -1;

	for (const [key, rules] of groups) {
		const [type, featureTag] = key.split('\0');
		let lookup;
		if (type === 'contextual') {
			const built = buildContextualSubstLookup(
				rules,
				glyphs,
				nameToIndex,
				lookups,
				lookupIndexRemap,
				syntheticLookupId,
			);
			lookup = built.lookup;
			syntheticLookupId = built.nextSyntheticLookupId;
		} else {
			lookup = buildLookupFromRules(type, rules, glyphs, nameToIndex);
		}
		if (!lookup) continue;

		const lookupIndex = lookups.length;
		lookups.push(lookup);
		const originalLookupIndex = rules[0]?.lookup?.id;
		if (originalLookupIndex !== undefined) {
			lookupIndexRemap.set(originalLookupIndex, lookupIndex);
		}

		if (!featureMap.has(featureTag)) {
			featureMap.set(featureTag, {
				lookupIndices: new Set(),
				scripts: new Map(),
			});
		}
		const featureEntry = featureMap.get(featureTag);
		featureEntry.lookupIndices.add(lookupIndex);

		// Collect script/language associations from rules.
		// If rules have allScripts (from the deduplication pass),
		// use that to get ALL original script/language associations.
		for (const rule of rules) {
			const scriptEntries = rule.allScripts || [
				{ script: rule.script, language: rule.language },
			];
			for (const entry of scriptEntries) {
				const script = entry.script || 'DFLT';
				const language = entry.language || null;
				if (!featureEntry.scripts.has(script)) {
					featureEntry.scripts.set(script, new Set());
				}
				featureEntry.scripts.get(script).add(language);
			}
		}
	}

	// Merge contextual lookups and their helper lookups from import.
	for (const raw of rawLookups) {
		lookupIndexRemap.set(raw.index, lookups.length);
		lookups.push(structuredClone(raw.lookup));

		// Re-register feature associations for raw lookups
		for (const ref of raw.features) {
			const featureTag = ref.featureTag;
			if (!featureMap.has(featureTag)) {
				featureMap.set(featureTag, {
					lookupIndices: new Set(),
					scripts: new Map(),
				});
			}
			const featureEntry = featureMap.get(featureTag);
			featureEntry.lookupIndices.add(lookups.length - 1);

			const script = ref.script || 'DFLT';
			const language = ref.language || null;
			if (!featureEntry.scripts.has(script)) {
				featureEntry.scripts.set(script, new Set());
			}
			featureEntry.scripts.get(script).add(language);
		}
	}

	// Remap lookup indices inside raw contextual subtables (types 5/6)
	if (lookupIndexRemap.size > 0) {
		remapContextualLookupIndices(lookups, lookupIndexRemap);
	}

	// Build featureList
	const featureRecords = [];
	const featureTagToIndex = new Map();

	for (const [featureTag, entry] of featureMap) {
		featureTagToIndex.set(featureTag, featureRecords.length);
		featureRecords.push({
			featureTag,
			feature: {
				featureParamsOffset: 0,
				lookupListIndices: Array.from(entry.lookupIndices).sort(
					(a, b) => a - b,
				),
			},
		});
	}

	// Build scriptList from all script/language associations
	const scriptMap = new Map(); // scriptTag → Map<langTag|null, Set<featureIndex>>

	for (const [featureTag, entry] of featureMap) {
		const featureIndex = featureTagToIndex.get(featureTag);
		for (const [scriptTag, languages] of entry.scripts) {
			if (!scriptMap.has(scriptTag)) {
				scriptMap.set(scriptTag, new Map());
			}
			const langMap = scriptMap.get(scriptTag);
			for (const langTag of languages) {
				if (!langMap.has(langTag)) {
					langMap.set(langTag, new Set());
				}
				langMap.get(langTag).add(featureIndex);
			}
		}
	}

	const scriptRecords = [];
	for (const [scriptTag, langMap] of scriptMap) {
		const langSysRecords = [];
		let defaultLangSys = null;

		for (const [langTag, featureIndices] of langMap) {
			const langSys = {
				lookupOrderOffset: 0,
				requiredFeatureIndex: resolveRequiredFeatureIndex(
					metadata,
					scriptTag,
					langTag,
					featureTagToIndex,
				),
				featureIndices: Array.from(featureIndices).sort((a, b) => a - b),
			};

			if (langTag === null) {
				defaultLangSys = langSys;
			} else {
				langSysRecords.push({
					langSysTag: langTag,
					langSys,
				});
			}
		}

		// Ensure there's always a defaultLangSys
		if (!defaultLangSys) {
			// Merge all language-specific features into a default
			const allIndices = new Set();
			for (const [, featureIndices] of langMap) {
				for (const idx of featureIndices) allIndices.add(idx);
			}
			defaultLangSys = {
				lookupOrderOffset: 0,
				requiredFeatureIndex: resolveRequiredFeatureIndex(
					metadata,
					scriptTag,
					null,
					featureTagToIndex,
				),
				featureIndices: Array.from(allIndices).sort((a, b) => a - b),
			};
		}

		scriptRecords.push({
			scriptTag,
			script: {
				defaultLangSys,
				langSysRecords,
			},
		});
	}

	const featureVariations = remapFeatureVariations(
		metadata,
		featureTagToIndex,
		lookupIndexRemap,
	);
	const result = {
		majorVersion: metadata.majorVersion ?? 1,
		minorVersion: featureVariations
			? Math.max(metadata.minorVersion ?? 0, 1)
			: 0,
		scriptList: { scriptRecords },
		featureList: { featureRecords },
		lookupList: { lookups },
	};
	if (featureVariations) result.featureVariations = featureVariations;
	return result;
}

/**
 * Build a minimal GSUB table from only raw (non-simplifiable) lookups.
 * Used when there are no simplified substitutions but raw lookups need preserving.
 */
function buildGSUBFromRawLookups(rawLookups, metadata = {}) {
	const lookups = [];
	const featureMap = new Map();
	const lookupIndexRemap = new Map();

	for (const raw of rawLookups) {
		lookupIndexRemap.set(raw.index, lookups.length);
		lookups.push(structuredClone(raw.lookup));

		for (const ref of raw.features) {
			const featureTag = ref.featureTag;
			if (!featureMap.has(featureTag)) {
				featureMap.set(featureTag, {
					lookupIndices: new Set(),
					scripts: new Map(),
				});
			}
			const entry = featureMap.get(featureTag);
			entry.lookupIndices.add(lookups.length - 1);

			const script = ref.script || 'DFLT';
			const language = ref.language || null;
			if (!entry.scripts.has(script)) {
				entry.scripts.set(script, new Set());
			}
			entry.scripts.get(script).add(language);
		}
	}

	if (lookupIndexRemap.size > 0) {
		remapContextualLookupIndices(lookups, lookupIndexRemap);
	}

	const featureRecords = [];
	const featureTagToIndex = new Map();
	for (const [featureTag, entry] of featureMap) {
		featureTagToIndex.set(featureTag, featureRecords.length);
		featureRecords.push({
			featureTag,
			feature: {
				featureParamsOffset: 0,
				lookupListIndices: Array.from(entry.lookupIndices).sort(
					(a, b) => a - b,
				),
			},
		});
	}

	const scriptMap = new Map();
	for (const [featureTag, entry] of featureMap) {
		const featureIndex = featureTagToIndex.get(featureTag);
		for (const [scriptTag, languages] of entry.scripts) {
			if (!scriptMap.has(scriptTag)) {
				scriptMap.set(scriptTag, new Map());
			}
			const langMap = scriptMap.get(scriptTag);
			for (const langTag of languages) {
				if (!langMap.has(langTag)) {
					langMap.set(langTag, new Set());
				}
				langMap.get(langTag).add(featureIndex);
			}
		}
	}

	const scriptRecords = [];
	for (const [scriptTag, langMap] of scriptMap) {
		let defaultLangSys = null;
		const langSysRecords = [];
		for (const [langTag, featureIndices] of langMap) {
			const langSys = {
				lookupOrderOffset: 0,
				requiredFeatureIndex: resolveRequiredFeatureIndex(
					metadata,
					scriptTag,
					langTag,
					featureTagToIndex,
				),
				featureIndices: Array.from(featureIndices).sort((a, b) => a - b),
			};
			if (langTag === null) {
				defaultLangSys = langSys;
			} else {
				langSysRecords.push({ langSysTag: langTag, langSys });
			}
		}
		if (!defaultLangSys) {
			const allIndices = new Set();
			for (const [, featureIndices] of langMap) {
				for (const idx of featureIndices) allIndices.add(idx);
			}
			defaultLangSys = {
				lookupOrderOffset: 0,
				requiredFeatureIndex: resolveRequiredFeatureIndex(
					metadata,
					scriptTag,
					null,
					featureTagToIndex,
				),
				featureIndices: Array.from(allIndices).sort((a, b) => a - b),
			};
		}
		scriptRecords.push({
			scriptTag,
			script: { defaultLangSys, langSysRecords },
		});
	}

	const featureVariations = remapFeatureVariations(
		metadata,
		featureTagToIndex,
		lookupIndexRemap,
	);
	const result = {
		majorVersion: metadata.majorVersion ?? 1,
		minorVersion: featureVariations
			? Math.max(metadata.minorVersion ?? 0, 1)
			: 0,
		scriptList: { scriptRecords },
		featureList: { featureRecords },
		lookupList: { lookups },
	};
	if (featureVariations) result.featureVariations = featureVariations;
	return result;
}

function resolveRequiredFeatureIndex(
	metadata,
	script,
	language,
	featureTagToIndex,
) {
	const match = (metadata.requiredFeatures || []).find(
		(entry) => entry.script === script && entry.language === language,
	);
	return match ? (featureTagToIndex.get(match.feature) ?? 0xffff) : 0xffff;
}

function remapFeatureVariations(metadata, featureTagToIndex, lookupIndexRemap) {
	if (!metadata.featureVariations) return null;
	const variations = structuredClone(metadata.featureVariations);
	for (const record of variations.featureVariationRecords || []) {
		for (const substitution of record.featureTableSubstitution?.substitutions ||
			[]) {
			const tag = metadata.featureOrder?.[substitution.featureIndex];
			if (!tag || !featureTagToIndex.has(tag)) continue;
			substitution.featureIndex = featureTagToIndex.get(tag);
			substitution.feature.lookupListIndices = (
				substitution.feature.lookupListIndices || []
			)
				.map((index) => lookupIndexRemap.get(index))
				.filter((index) => index !== undefined);
		}
	}
	return variations;
}

/**
 * Group substitution rules by type + feature tag.
 * Returns Map<'type\0featureTag', rules[]>.
 */
function groupSubstitutions(substitutions) {
	const groups = new Map();
	for (const rule of substitutions) {
		const lookup = rule.lookup || {};
		const identity =
			lookup.id !== undefined
				? `id:${lookup.id}`
				: `auto:${lookup.flags || 0}:${lookup.markFilteringSet ?? ''}:${lookup.useExtension ? 1 : 0}`;
		const key = `${rule.type}\0${rule.feature}\0${identity}`;
		if (!groups.has(key)) groups.set(key, []);
		groups.get(key).push(rule);
	}
	return groups;
}

/**
 * Build a GSUB lookup from a group of simplified rules of the same type.
 */
function buildLookupFromRules(type, rules, glyphs, nameToIndex) {
	let lookup;
	switch (type) {
		case 'single':
			lookup = buildSingleSubstLookup(rules, glyphs, nameToIndex);
			break;
		case 'multiple':
			lookup = buildMultipleSubstLookup(rules, glyphs, nameToIndex);
			break;
		case 'alternate':
			lookup = buildAlternateSubstLookup(rules, glyphs, nameToIndex);
			break;
		case 'ligature':
			lookup = buildLigatureSubstLookup(rules, glyphs, nameToIndex);
			break;
		case 'reverse':
			lookup = buildReverseChainSubstLookup(rules, glyphs, nameToIndex);
			break;
		default:
			return null;
	}
	if (!lookup) return null;
	const metadata = rules[0]?.lookup;
	if (metadata) {
		lookup.lookupFlag = metadata.flags || 0;
		if (metadata.markFilteringSet !== undefined) {
			lookup.markFilteringSet = metadata.markFilteringSet;
			lookup.lookupFlag |= 0x0010;
		}
		if (metadata.useExtension) lookup.useExtension = true;
	}
	return lookup;
}

function buildContextualSubstLookup(
	rules,
	glyphs,
	nameToIndex,
	lookups,
	lookupIndexRemap,
	syntheticLookupId,
) {
	const subtables = [];
	let lookupType = 5;
	for (const rule of rules) {
		const seqLookupRecords = [];
		for (const action of rule.actions || []) {
			let helperId = action.lookup?.id;
			if (helperId === undefined) helperId = syntheticLookupId--;
			if (!lookupIndexRemap.has(helperId)) {
				const substitutions = action.substitutions || [];
				const helperType = substitutions[0]?.type;
				const helperRules = substitutions.map((substitution) => ({
					...substitution,
					lookup: action.lookup,
				}));
				const helper = buildLookupFromRules(
					helperType,
					helperRules,
					glyphs,
					nameToIndex,
				);
				if (!helper) continue;
				lookupIndexRemap.set(helperId, lookups.length);
				lookups.push(helper);
			}
			seqLookupRecords.push({
				sequenceIndex: action.at,
				lookupListIndex: helperId,
			});
		}
		if (seqLookupRecords.length === 0) continue;

		const inputCoverages = buildContextCoverages(
			rule.input,
			glyphs,
			nameToIndex,
		);
		if (inputCoverages.some((coverage) => coverage.glyphs.length === 0))
			continue;
		const backtrackCoverages = buildContextCoverages(
			rule.backtrack,
			glyphs,
			nameToIndex,
		);
		const lookaheadCoverages = buildContextCoverages(
			rule.lookahead,
			glyphs,
			nameToIndex,
		);
		if (backtrackCoverages.length || lookaheadCoverages.length) {
			lookupType = 6;
			subtables.push({
				format: 3,
				backtrackCoverages,
				inputCoverages,
				lookaheadCoverages,
				seqLookupRecords,
			});
		} else {
			subtables.push({
				format: 3,
				coverages: inputCoverages,
				seqLookupRecords,
			});
		}
	}
	if (subtables.length === 0) {
		return { lookup: null, nextSyntheticLookupId: syntheticLookupId };
	}
	const lookup = { lookupType, lookupFlag: 0, subtables };
	const metadata = rules[0]?.lookup;
	if (metadata) {
		lookup.lookupFlag = metadata.flags || 0;
		if (metadata.markFilteringSet !== undefined) {
			lookup.markFilteringSet = metadata.markFilteringSet;
			lookup.lookupFlag |= 0x0010;
		}
		if (metadata.useExtension) lookup.useExtension = true;
	}
	return { lookup, nextSyntheticLookupId: syntheticLookupId };
}

function buildContextCoverages(positions, glyphs, nameToIndex) {
	return (positions || []).map((position) => ({
		format: 1,
		glyphs: position
			.map((reference) => resolveToIndex(reference, glyphs, nameToIndex))
			.filter((index) => index !== undefined)
			.sort((a, b) => a - b),
	}));
}

/** Build a Single Substitution lookup (type 1, format 2). */
function buildSingleSubstLookup(rules, glyphs, nameToIndex) {
	const fromGlyphs = [];
	const toGlyphs = [];

	for (const rule of rules) {
		const fromIdx = resolveToIndex(rule.from, glyphs, nameToIndex);
		const toIdx = resolveToIndex(rule.to, glyphs, nameToIndex);
		if (fromIdx !== undefined && toIdx !== undefined) {
			fromGlyphs.push(fromIdx);
			toGlyphs.push(toIdx);
		}
	}

	if (fromGlyphs.length === 0) return null;

	// Sort by glyph ID for proper coverage ordering
	const sorted = fromGlyphs
		.map((g, i) => ({ from: g, to: toGlyphs[i] }))
		.sort((a, b) => a.from - b.from);

	return {
		lookupType: 1,
		lookupFlag: 0,
		subtables: [
			{
				format: 2,
				coverage: { format: 1, glyphs: sorted.map((s) => s.from) },
				substituteGlyphIDs: sorted.map((s) => s.to),
			},
		],
	};
}

/** Build a Multiple Substitution lookup (type 2, format 1). */
function buildMultipleSubstLookup(rules, glyphs, nameToIndex) {
	const entries = [];

	for (const rule of rules) {
		const fromIdx = resolveToIndex(rule.from, glyphs, nameToIndex);
		if (fromIdx === undefined) continue;

		const toIdxs = [];
		let valid = true;
		for (const ref of rule.to) {
			const idx = resolveToIndex(ref, glyphs, nameToIndex);
			if (idx === undefined) {
				valid = false;
				break;
			}
			toIdxs.push(idx);
		}
		if (valid && toIdxs.length > 0) {
			entries.push({ from: fromIdx, to: toIdxs });
		}
	}

	if (entries.length === 0) return null;

	entries.sort((a, b) => a.from - b.from);

	return {
		lookupType: 2,
		lookupFlag: 0,
		subtables: [
			{
				format: 1,
				coverage: { format: 1, glyphs: entries.map((e) => e.from) },
				sequences: entries.map((e) => e.to),
			},
		],
	};
}

/** Build an Alternate Substitution lookup (type 3, format 1). */
function buildAlternateSubstLookup(rules, glyphs, nameToIndex) {
	const entries = [];

	for (const rule of rules) {
		const fromIdx = resolveToIndex(rule.from, glyphs, nameToIndex);
		if (fromIdx === undefined) continue;

		const altIdxs = [];
		let valid = true;
		for (const ref of rule.alternates) {
			const idx = resolveToIndex(ref, glyphs, nameToIndex);
			if (idx === undefined) {
				valid = false;
				break;
			}
			altIdxs.push(idx);
		}
		if (valid && altIdxs.length > 0) {
			entries.push({ from: fromIdx, alternates: altIdxs });
		}
	}

	if (entries.length === 0) return null;

	entries.sort((a, b) => a.from - b.from);

	return {
		lookupType: 3,
		lookupFlag: 0,
		subtables: [
			{
				format: 1,
				coverage: { format: 1, glyphs: entries.map((e) => e.from) },
				alternateSets: entries.map((e) => e.alternates),
			},
		],
	};
}

/** Build a Ligature Substitution lookup (type 4, format 1). */
function buildLigatureSubstLookup(rules, glyphs, nameToIndex) {
	// Group by first component glyph
	const groups = new Map();

	for (const rule of rules) {
		if (!rule.components || rule.components.length < 2) continue;

		const firstIdx = resolveToIndex(rule.components[0], glyphs, nameToIndex);
		const ligIdx = resolveToIndex(rule.ligature, glyphs, nameToIndex);
		if (firstIdx === undefined || ligIdx === undefined) continue;

		const restIdxs = [];
		let valid = true;
		for (let i = 1; i < rule.components.length; i++) {
			const idx = resolveToIndex(rule.components[i], glyphs, nameToIndex);
			if (idx === undefined) {
				valid = false;
				break;
			}
			restIdxs.push(idx);
		}
		if (!valid) continue;

		if (!groups.has(firstIdx)) groups.set(firstIdx, []);
		groups.get(firstIdx).push({
			ligatureGlyph: ligIdx,
			componentCount: rule.components.length,
			componentGlyphIDs: restIdxs,
		});
	}

	if (groups.size === 0) return null;

	// Sort coverage glyphs by glyph ID
	const covGlyphs = Array.from(groups.keys()).sort((a, b) => a - b);
	const ligatureSets = covGlyphs.map((gid) => groups.get(gid));

	return {
		lookupType: 4,
		lookupFlag: 0,
		subtables: [
			{
				format: 1,
				coverage: { format: 1, glyphs: covGlyphs },
				ligatureSets,
			},
		],
	};
}

/** Build a Reverse Chained Contexts Single Substitution lookup (type 8). */
function buildReverseChainSubstLookup(rules, glyphs, nameToIndex) {
	const subtables = [];

	for (const rule of rules) {
		const fromIdx = resolveToIndex(rule.from, glyphs, nameToIndex);
		const toIdx = resolveToIndex(rule.to, glyphs, nameToIndex);
		if (fromIdx === undefined || toIdx === undefined) continue;

		const backtrackCoverages = (rule.backtrack || []).map((arr) => {
			const gids = arr
				.map((ref) => resolveToIndex(ref, glyphs, nameToIndex))
				.filter((idx) => idx !== undefined)
				.sort((a, b) => a - b);
			return { format: 1, glyphs: gids };
		});

		const lookaheadCoverages = (rule.lookahead || []).map((arr) => {
			const gids = arr
				.map((ref) => resolveToIndex(ref, glyphs, nameToIndex))
				.filter((idx) => idx !== undefined)
				.sort((a, b) => a - b);
			return { format: 1, glyphs: gids };
		});

		subtables.push({
			format: 1,
			coverage: { format: 1, glyphs: [fromIdx] },
			backtrackCoverages,
			lookaheadCoverages,
			substituteGlyphIDs: [toIdx],
		});
	}

	if (subtables.length === 0) return null;

	return {
		lookupType: 8,
		lookupFlag: 0,
		subtables,
	};
}

/**
 * Remap lookup indices inside contextual/chained contextual subtables (types 5/6)
 * after reordering lookups.
 */
function remapContextualLookupIndices(lookups, indexRemap) {
	for (const lookup of lookups) {
		if (!lookup || !lookup.subtables) continue;
		if (lookup.lookupType !== 5 && lookup.lookupType !== 6) continue;

		for (const st of lookup.subtables) {
			// SequenceContext and ChainedSequenceContext share similar structures
			// with seqLookupRecords / substitutionLookupRecords
			remapSubtableLookupRefs(st, indexRemap);
		}
	}
}

function remapSubtableLookupRefs(st, indexRemap) {
	// SequenceContext format 1
	if (st.seqRuleSets) {
		for (const ruleSet of st.seqRuleSets) {
			if (!ruleSet) continue;
			for (const rule of ruleSet) {
				remapSeqLookupRecords(rule.seqLookupRecords, indexRemap);
			}
		}
	}
	// SequenceContext format 2
	if (st.classSeqRuleSets) {
		for (const classSet of st.classSeqRuleSets) {
			if (!classSet) continue;
			for (const rule of classSet) {
				remapSeqLookupRecords(rule.seqLookupRecords, indexRemap);
			}
		}
	}
	// Format 3: direct seqLookupRecords
	if (st.seqLookupRecords) {
		remapSeqLookupRecords(st.seqLookupRecords, indexRemap);
	}
	// Chained context variants
	if (st.chainedSeqRuleSets) {
		for (const ruleSet of st.chainedSeqRuleSets) {
			if (!ruleSet) continue;
			for (const rule of ruleSet) {
				remapSeqLookupRecords(rule.seqLookupRecords, indexRemap);
			}
		}
	}
	if (st.chainedClassSeqRuleSets) {
		for (const classSet of st.chainedClassSeqRuleSets) {
			if (!classSet) continue;
			for (const rule of classSet) {
				remapSeqLookupRecords(rule.seqLookupRecords, indexRemap);
			}
		}
	}
}

function remapSeqLookupRecords(records, indexRemap) {
	if (!records) return;
	for (const rec of records) {
		const newIdx = indexRemap.get(rec.lookupListIndex);
		if (newIdx !== undefined) {
			rec.lookupListIndex = newIdx;
		}
	}
}

// ===========================================================================
//  COLOR FONT TABLE BUILDERS
// ===========================================================================

/**
 * Build a CPAL table from simplified palettes (arrays of hex strings).
 *
 * @param {string[][]} palettes - Array of palettes, each an array of hex strings.
 * @returns {object} Parsed CPAL table object.
 */
function buildCPALFromPalettes(palettes) {
	if (!palettes || palettes.length === 0) return null;

	const numPaletteEntries = palettes[0].length;

	const cpalPalettes = palettes.map((palette) =>
		palette.map((hex) => hexToBGRA(hex)),
	);

	return {
		version: 0,
		numPaletteEntries,
		palettes: cpalPalettes,
	};
}

/**
 * Build a COLR table from simplified color glyphs.
 *
 * If all color glyphs use `layers` (no `paint`), produces COLR v0.
 * If any use `paint`, produces COLR v1.
 *
 * @param {object[]} colorGlyphs - Simplified color glyph array.
 * @param {object[]} glyphs - Full glyph array for name→index resolution.
 * @returns {object} Parsed COLR table object.
 */
function buildCOLRFromColorGlyphs(colorGlyphs, glyphs, original) {
	if (!colorGlyphs || colorGlyphs.length === 0) return null;

	const nameToId = buildNameToGlyphIdMap(glyphs);
	const resolveId = (name) => nameToId.get(name) ?? 0;

	const hasV1 = colorGlyphs.some((cg) => cg.paint);

	// Build v0 records from entries that have layers
	const v0Entries = colorGlyphs.filter((cg) => cg.layers);
	const baseGlyphRecords = [];
	const layerRecords = [];

	// Sort v0 entries by glyph ID for binary search compatibility
	const sortedV0 = v0Entries
		.map((cg) => ({ ...cg, glyphID: resolveId(cg.name) }))
		.sort((a, b) => a.glyphID - b.glyphID);

	for (const entry of sortedV0) {
		const firstLayerIndex = layerRecords.length;
		for (const layer of entry.layers) {
			layerRecords.push({
				glyphID: resolveId(layer.glyph),
				paletteIndex: layer.paletteIndex,
			});
		}
		baseGlyphRecords.push({
			glyphID: entry.glyphID,
			firstLayerIndex,
			numLayers: entry.layers.length,
		});
	}

	if (!hasV1) {
		return {
			version: 0,
			baseGlyphRecords,
			layerRecords,
		};
	}

	// Build v1 paint records
	const v1Entries = colorGlyphs.filter((cg) => cg.paint);
	const baseGlyphPaintRecords = [];

	// Sort v1 entries by glyph ID
	const sortedV1 = v1Entries
		.map((cg) => ({ ...cg, glyphID: resolveId(cg.name) }))
		.sort((a, b) => a.glyphID - b.glyphID);

	for (const entry of sortedV1) {
		const paint = structuredClone(entry.paint);
		resolvePaintGlyphNames(paint, nameToId);
		baseGlyphPaintRecords.push({
			glyphID: entry.glyphID,
			paint,
		});
	}

	// PaintColrLayers uses indices into a shared list, not the base record array.
	const layerPaints = original?.layerPaints ?? [];
	validateEditedPaintGraph(baseGlyphPaintRecords, layerPaints);
	return {
		version: 1,
		baseGlyphRecords,
		layerRecords,
		baseGlyphPaintRecords,
		layerPaints,
		clipList: original?.clipList ?? null,
		varIndexMap: original?.varIndexMap ?? null,
		itemVariationStore: original?.itemVariationStore ?? null,
	};
}
