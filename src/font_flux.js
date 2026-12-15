/**
 * Font Flux JS : FontFlux Class
 *
 * The v2 public API — a wrapper around the simplified font object that provides
 * a clean, discoverable interface for font manipulation.
 *
 * Design: Hybrid wrapper (Option C from architecture doc).
 * - Readable properties return live references (zero-friction reads).
 * - Mutations should go through methods for coordination and cleanup.
 * - Direct mutation of exposed properties also works — export always rebuilds.
 */

import { createColorGlyph, normalizePalette } from './color.js';
import { convertOutlines } from './convert.js';
import { exportFont, resolveExportSource } from './export.js';
import {
	createGlyph,
	createGlyphResolver,
	decomposeGlyph,
	getGlyph,
	resolveGlyphId,
} from './glyph.js';
import { importFont } from './import.js';
import { fontFromJSON, fontToJSON } from './json.js';
import { createKerning, getKerningValue } from './kerning.js';
import {
	assembleCharString,
	compileCharString,
} from './otf/charstring_compiler.js';
import {
	disassembleCharString,
	interpretCharString,
} from './otf/charstring_interpreter.js';
import { createSubstitution, getSubstitutions } from './substitution.js';
import { contoursToSVGPath, svgPathToContours } from './svg_path.js';
import { hasFaceSource, releaseFaceSource, withFaceSource } from './table_preservation.js';
import { CHECK_CATALOG } from './validate/check-catalog.js';
import { diagnoseFont, validateJSON } from './validate/index.js';
import { qualityProfiles } from './validate/profiles.js';
import {
	applyRepairs,
	inspectFont,
	planRepairs,
	preflightFont,
	repairCatalog,
	resumeRepairPlan,
	scopedValidation,
} from './validate/quality.js';
import {
	buildReport,
	validateSimplifiedJSON,
} from './validate/validateJSON.js';
import { initBrotli } from './woff/woff2.js';
import * as qualityWorkflows from './validate/quality-workflows.js';

const originalSources = new WeakMap();
let browserWorkerFactory;

export function configureBrowserQualityWorker(factory) {
	if (typeof factory !== 'function') throw new TypeError('Expected a browser worker factory.');
	browserWorkerFactory = factory;
}

function workerOptions(options = {}) {
	if (options.onProgress !== undefined && typeof options.onProgress !== 'function')
		throw new TypeError('onProgress must be a function.');
	return {
		...options, entryURL: import.meta.url, browserWorkerFactory,
		onProgress: options.onProgress
			? (progress) => options.onProgress({ ...progress, phase: progress.stage })
			: undefined,
	};
}

// ============================================================================
//  INPUT DETECTION — distinguish JSON vs. binary font input
// ============================================================================

/**
 * Detect whether an input is a JSON string/bytes or a binary font.
 *
 * Returns `{ kind: 'json', text }` for JSON inputs and
 * `{ kind: 'binary', buffer }` (always an ArrayBuffer) for everything else.
 *
 * Detection rules:
 *  - String → JSON.
 *  - ArrayBuffer/Uint8Array whose first non-whitespace byte is `{` or `[` → JSON
 *    (decoded as UTF-8, with optional BOM stripped).
 *  - Otherwise → binary.
 *
 * @param {ArrayBuffer|Uint8Array|string} input
 * @returns {{ kind: 'json', text: string } | { kind: 'binary', buffer: ArrayBuffer }}
 */
function detectInput(input) {
	if (typeof input === 'string') {
		return { kind: 'json', text: input };
	}

	let bytes;
	let buffer;
	if (input instanceof ArrayBuffer) {
		buffer = input;
		bytes = new Uint8Array(input);
	} else if (ArrayBuffer.isView(input)) {
		bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
		// Make a contiguous copy so importFont gets a clean ArrayBuffer.
		buffer = bytes.slice().buffer;
	} else {
		throw new TypeError(
			'FontFlux.open() expects an ArrayBuffer, Uint8Array, or JSON string.',
		);
	}

	// Look for `{` or `[` as the first non-whitespace byte.  Skip a UTF-8 BOM
	// (EF BB BF) if present.  Whitespace per JSON spec: space, tab, LF, CR.
	let i = 0;
	if (
		bytes.length >= 3 &&
		bytes[0] === 0xef &&
		bytes[1] === 0xbb &&
		bytes[2] === 0xbf
	) {
		i = 3;
	}
	while (
		i < bytes.length &&
		(bytes[i] === 0x20 ||
			bytes[i] === 0x09 ||
			bytes[i] === 0x0a ||
			bytes[i] === 0x0d)
	) {
		i++;
	}
	if (
		i < bytes.length &&
		(bytes[i] === 0x7b /* { */ || bytes[i] === 0x5b) /* [ */
	) {
		const decoder = new TextDecoder('utf-8', { fatal: false });
		return { kind: 'json', text: decoder.decode(bytes) };
	}

	return { kind: 'binary', buffer };
}

// ============================================================================
//  NOTDEF GLYPH — minimal rectangle used by createFont
// ============================================================================

const DEFAULT_NOTDEF = {
	name: '.notdef',
	advanceWidth: 500,
	contours: [
		[
			{ x: 50, y: 0, onCurve: true },
			{ x: 50, y: 700, onCurve: true },
			{ x: 450, y: 700, onCurve: true },
			{ x: 450, y: 0, onCurve: true },
		],
	],
};

/**
 * Produce a glyph name that is not already used.
 * Prefers an AGL-style code-point name (`uniXXXX` for the BMP, `uXXXXXX`
 * above it) so the result is meaningful; falls back to suffixing the glyph's
 * existing name with `.N`. Used to resolve name collisions in addGlyph without
 * discarding data.
 *
 * @param {Map|Set} used - Existing names.
 * @param {object} glyph - The incoming glyph needing a unique name.
 * @returns {string}
 */
function uniqueGlyphName(used, glyph) {
	let base;
	if (glyph.unicode != null) {
		const hex = glyph.unicode.toString(16).toUpperCase();
		base =
			glyph.unicode <= 0xffff
				? `uni${hex.padStart(4, '0')}`
				: `u${hex.padStart(6, '0')}`;
	} else {
		base = glyph.name || 'glyph';
	}

	if (!used.has(base)) return base;
	let n = 1;
	while (used.has(`${base}.${n}`)) n++;
	return `${base}.${n}`;
}

function glyphEditIndex(glyphs) {
	const names = new Map();
	const codes = new Map();
	for (const [index, glyph] of glyphs.entries()) {
		// Ambiguous imported names or direct edits need the full ordered scan.
		if (names.has(glyph.name)) return undefined;
		names.set(glyph.name, index);
		for (const code of glyph.unicodes?.length ? glyph.unicodes : [glyph.unicode]) {
			if (code == null) continue;
			if (codes.has(code)) return undefined;
			codes.set(code, index);
		}
	}
	return { names, codes };
}

function prepareGlyph(glyph) {
	if (!glyph || typeof glyph !== 'object' || Array.isArray(glyph))
		throw new TypeError('addGlyph: expected a glyph object.');
	if (glyph.path || (glyph.name && glyph.advanceWidth && !glyph._created))
		return createGlyph(glyph);
	return glyph;
}

function insertGlyph(glyphs, glyph, lookup) {
	const claimed = new Set(glyph.unicodes ?? (glyph.unicode == null ? [] : [glyph.unicode]));
	// Replacement priority follows glyph order, not the order of incoming aliases.
	let candidates;
	if (lookup) {
		const owners = new Set();
		for (const code of claimed) {
			const owner = lookup.codes.get(code);
			if (owner !== undefined) owners.add(owner);
		}
		candidates = [...owners].sort((a, b) => a - b);
	}
	let replacement = -1;
	let sameName = lookup?.names.get(glyph.name) ?? -1;
	const count = candidates?.length ?? glyphs.length;
	for (let i = 0; i < count; i++) {
		const index = candidates ? candidates[i] : i;
		const existing = glyphs[index];
		if (existing.name === glyph.name) sameName = index;
		if (!claimed.size) continue;
		if (existing.unicodes?.length) {
			const remaining = existing.unicodes.filter((code) => !claimed.has(code));
			if (remaining.length === existing.unicodes.length) continue;
			// Splitting an alias must leave the other mappings on the original glyph.
			if (remaining.length) {
				existing.unicode = remaining[0];
				if (remaining.length > 1) existing.unicodes = remaining;
				else delete existing.unicodes;
				continue;
			}
		} else if (!claimed.has(existing.unicode)) continue;

		// Keep any additional displaced glyphs available to named references.
		if (replacement < 0) {
			replacement = index;
			continue;
		}
		const displaced = existing.name === glyph.name ? glyphs[replacement] : existing;
		if (existing.name === glyph.name) replacement = index;
		delete displaced.unicodes;
		displaced.unicode = null;
	}
	if (sameName >= 0 && sameName !== replacement) {
		const existing = glyphs[sameName];
		if (replacement < 0 && (!claimed.size || (existing.unicode == null && !existing.unicodes?.length))) {
			replacement = sameName;
		} else {
			const used = lookup?.names ?? new Set(glyphs.map((g) => g.name));
			glyph = { ...glyph, name: uniqueGlyphName(used, glyph) };
		}
	}
	const index = replacement < 0 ? glyphs.length : replacement;
	if (lookup) {
		const previous = glyphs[index];
		if (previous) {
			lookup.names.delete(previous.name);
			for (const code of previous.unicodes ?? [previous.unicode]) lookup.codes.delete(code);
		}
		lookup.names.set(glyph.name, index);
		for (const code of claimed) lookup.codes.set(code, index);
	}
	glyphs[index] = glyph;
}

// ============================================================================
//  FONTFLUX CLASS
// ============================================================================

export class FontFlux {
	/**
	 * @private — use FontFlux.open(), FontFlux.create(), or FontFlux.fromJSON().
	 * @param {object} data - The internal simplified font data object.
	 */
	constructor(data, sourceProject) {
		/** @type {object} Internal simplified font data. */
		this._data = withFaceSource(sourceProject, data);
	}

	// ========================================================================
	//  STATIC FACTORY METHODS
	// ========================================================================

	/**
	 * Create a new font from scratch (Scenario 2).
	 *
	 * Returns a FontFlux instance pre-populated with two glyphs at the front of
	 * the glyph order: `.notdef` at index 0 and `space` (U+0020) at index 1.
	 * Glyphs you add via addGlyph() are appended after these, so the first
	 * glyph you add lives at index 2. Because composite components can be
	 * resolved by `glyphName` (see createGlyph), you normally never need to
	 * reason about these indices — but if you do compute indices by hand,
	 * account for the two leading glyphs.
	 *
	 * @param {object} [options]
	 * @param {string} options.family - Font family name (required)
	 * @param {string} [options.style='Regular'] - Style name
	 * @param {number} [options.unitsPerEm=1000] - Units per em
	 * @param {number} [options.ascender=800] - Ascender
	 * @param {number} [options.descender=-200] - Descender
	 * @returns {FontFlux}
	 */
	static create(options = {}) {
		const {
			family = 'Untitled',
			style = 'Regular',
			unitsPerEm = 1000,
			ascender = 800,
			descender = -200,
		} = options;

		const data = {
			font: {
				familyName: family,
				styleName: style,
				unitsPerEm,
				ascender,
				descender,
				lineGap: 0,
			},
			glyphs: [
				structuredClone(DEFAULT_NOTDEF),
				{
					name: 'space',
					unicode: 32,
					advanceWidth: Math.round(unitsPerEm / 4),
				},
			],
			kerning: [],
			// Default gasp table: enable symmetric smoothing at all sizes.
			// Optimal for unhinted fonts — tells rasterizers to use anti-aliasing.
			gasp: [{ maxPPEM: 0xffff, behavior: 0x000a }],
		};

		return new FontFlux(data);
	}

	/**
	 * Open an existing font from binary data, a JSON string, or a JSON byte
	 * sequence (Scenario 1).
	 *
	 * Accepted inputs:
	 *  - `ArrayBuffer` — binary TTF/OTF/WOFF/WOFF2/TTC/OTC.
	 *  - `Uint8Array`  — binary font bytes, or UTF-8 bytes of a JSON file.
	 *  - `string`      — JSON produced by `font.toJSON()`.
	 *
	 * @param {ArrayBuffer|Uint8Array|string} input
	 * @returns {FontFlux} Single-font instance. For collections, use openAll().
	 * @throws {Error} If input is a collection (TTC/OTC) — use openAll() instead.
	 */
	static open(input, options = {}) {
		const detected = detectInput(input);

		if (detected.kind === 'json') {
			const data = fontFromJSON(detected.text);
			if (data && data.collection && Array.isArray(data.fonts)) {
				if (options.faceIndex !== undefined) {
					if (
						!Number.isInteger(options.faceIndex) ||
						options.faceIndex < 0 ||
						options.faceIndex >= data.fonts.length
					)
						throw new Error('faceIndex is outside the collection.');
					return new FontFlux(data.fonts[options.faceIndex]);
				}
				throw new Error(
					'FontFlux.open() received a font collection JSON. ' +
						'Use FontFlux.openAll() for collections.',
				);
			}
			return new FontFlux(data);
		}

		if (
			options.faceIndex === undefined &&
			detected.buffer.byteLength >= 4 &&
			new DataView(detected.buffer).getUint32(0) === 0x74746366
		)
			throw new Error(
				'FontFlux.open() received a font collection (TTC/OTC). Use openAll() or specify faceIndex.',
			);
		const result = importFont(detected.buffer, options);

		// Collection check
		if (result.collection && result.fonts) {
			throw new Error(
				'FontFlux.open() received a font collection (TTC/OTC). ' +
					'Use FontFlux.openAll() for collections.',
			);
		}

		const font = new FontFlux(result);
		originalSources.set(font, {
			bytes: detected.buffer.slice(0), options: structuredClone(options),
		});
		return font;
	}

	/**
	 * Open all fonts from a binary file or JSON. Works for both single fonts
	 * and collections.  Accepts the same input types as `FontFlux.open()`.
	 *
	 * @param {ArrayBuffer|Uint8Array|string} input
	 * @returns {FontFlux[]} Array of FontFlux instances (one per face).
	 */
	static openAll(input, options = {}) {
		const detected = detectInput(input);

		if (detected.kind === 'json') {
			const data = fontFromJSON(detected.text);
			if (data && data.collection && Array.isArray(data.fonts)) {
				return data.fonts.map((face) => new FontFlux(face));
			}
			return [new FontFlux(data)];
		}

		const result = importFont(detected.buffer, {
			...options,
			faceIndex: undefined,
		});

		const bytes = detected.buffer.slice(0);
		const faces = result.collection && result.fonts ? result.fonts : [result];
		return faces.map((face, faceIndex) => {
			const font = new FontFlux(face);
			originalSources.set(font, {
				bytes, options: { ...structuredClone(options), faceIndex },
			});
			return font;
		});
	}

	/**
	 * Restore a font from a JSON string.
	 *
	 * @param {string} jsonString - JSON produced by font.toJSON().
	 * @returns {FontFlux}
	 */
	static fromJSON(jsonString) {
		const data = fontFromJSON(jsonString);
		return new FontFlux(data);
	}

	/**
	 * Initialize WOFF2 support. Must be called (and awaited) once before
	 * opening or exporting WOFF2 files.
	 *
	 * @returns {Promise<void>}
	 */
	static async initWoff2() {
		return initBrotli();
	}

	/**
	 * Export a collection of FontFlux instances as a TTC/OTC file.
	 *
	 * @param {FontFlux[]} fonts - Array of FontFlux instances.
	 * @param {object} [options] - Export options.
	 * @param {'sfnt'} [options.format='sfnt'] - Web fonts must be exported per face.
	 * @returns {ArrayBuffer}
	 */
	static exportCollection(fonts, options = {}) {
		if (!Array.isArray(fonts) || fonts.length === 0) {
			throw new Error(
				'exportCollection requires a non-empty array of FontFlux instances',
			);
		}

		// Build a collection data structure that exportFont understands
		const collectionData = {
			collection: {
				tag: 'ttcf',
				majorVersion: 2,
				minorVersion: 0,
				numFonts: fonts.length,
			},
			fonts: fonts.map((f) => f._data),
		};

		return exportFont(collectionData, options);
	}

	// ========================================================================
	//  STATIC UTILITIES (font-independent)
	// ========================================================================

	/**
	 * Diagnose a binary font file and return a detailed report of problems.
	 *
	 * Unlike `FontFlux.open()` which throws on corruption, this method
	 * catches errors at each phase and continues, producing a comprehensive
	 * report that explains exactly what's wrong with the file.
	 *
	 * @param {ArrayBuffer} buffer - Raw font file bytes.
	 * @returns {object} Report: `{ valid, errors, warnings, infos, issues, summary }`.
	 */
	static diagnose(buffer, options) {
		return diagnoseFont(buffer, options);
	}

	static inspect(input, options) {
		return inspectFont(input, options);
	}

	static inspectAsync(input, options) {
		return qualityWorkflows.inspectInWorker(input, workerOptions(options));
	}

	static createInspectionCache(options) {
		return qualityWorkflows.createInspectionCache(options);
	}

	static fingerprintRepairPlan(plan, options) {
		return qualityWorkflows.fingerprintRepairPlan(plan, options);
	}

	static repairAsync(input, requests, options) {
		return qualityWorkflows.repairInWorker(input, requests, workerOptions(options));
	}

	static planRepairsAsync(input, requests, options) {
		return qualityWorkflows.planInWorker(input, requests, workerOptions(options));
	}

	static applyRepairsAsync(input, plan, options) {
		return qualityWorkflows.applyPlanInWorker(input, plan, workerOptions(options));
	}

	static inspectFamily(inputs, options) {
		return qualityWorkflows.inspectFamily(inputs, options);
	}

	static repairFamily(inputs, requests, options) {
		return qualityWorkflows.repairFamily(inputs, requests, options, FontFlux);
	}

	static inspectExpectations(input, options) {
		return qualityWorkflows.inspectExpectations(input, options);
	}

	static inspectSourceQuality(projects, options) {
		return qualityWorkflows.inspectSourceQuality(projects, options);
	}

	static inspectLegacy(input, options) {
		return qualityWorkflows.inspectLegacy(input, options);
	}

	static recoverLegacy(input, replacement, options) {
		return qualityWorkflows.recoverLegacy(input, replacement, options, FontFlux);
	}

	static checkCatalog() {
		return CHECK_CATALOG;
	}

	static qualityProfiles() {
		return qualityProfiles();
	}

	static repairCatalog() {
		return repairCatalog();
	}

	static planRepairs(input, requests, options) {
		return planRepairs(input, requests, options);
	}

	static resumeRepairPlan(input, serialized, options) {
		return resumeRepairPlan(input, serialized, options);
	}

	static applyRepairs(input, plan, options) {
		return applyRepairs(input, plan, options);
	}

	/** Convert an SVG path `d` string to font contours. */
	static svgToContours(pathData, format) {
		return svgPathToContours(pathData, format);
	}

	/** Convert font contours to an SVG path `d` string. */
	static contoursToSVG(contours) {
		return contoursToSVGPath(contours);
	}

	/** Compile CFF contours to Type 2 charstring bytecode. */
	static compileCharString(contours) {
		return compileCharString(contours);
	}

	/** Assemble charstring assembly text to Type 2 bytecode. */
	static assembleCharString(text) {
		return assembleCharString(text);
	}

	/** Interpret Type 2 charstring bytecode to CFF contours. */
	static interpretCharString(bytes, globalSubrs, localSubrs) {
		return interpretCharString(bytes, globalSubrs, localSubrs);
	}

	/** Disassemble Type 2 charstring bytecode to assembly text. */
	static disassembleCharString(bytes) {
		return disassembleCharString(bytes);
	}

	// ========================================================================
	//  DIRECT DATA ACCESS (live references — zero friction reads)
	// ========================================================================

	/**
	 * The full simplified font data object — the same shape returned by
	 * `FontFlux.fromJSON()`. This is a live reference (mutations persist),
	 * intended as an escape hatch for power users who need to read or
	 * transform the whole document without going field-by-field.
	 *
	 * The instance getters below (`.info`, `.glyphs`, `.tables`, ...) read
	 * into this same object.
	 */
	get data() {
		return this._data;
	}

	/** Font metadata object. */
	get info() {
		return this._data.font;
	}

	/** Glyphs array. */
	get glyphs() {
		return this._data.glyphs;
	}

	/** Kerning pairs array. */
	get kerning() {
		if (!this._data.kerning) this._data.kerning = [];
		return this._data.kerning;
	}

	/** Variable font axes, or undefined. */
	get axes() {
		return this._data.axes;
	}

	/** Named instances, or undefined. */
	get instances() {
		return this._data.instances;
	}

	/** OpenType features { GPOS, GSUB, GDEF }, or undefined. */
	get features() {
		return this._data.features;
	}

	/** Original stored raw tables (Scenario 1 imports), or undefined. */
	get tables() {
		return this._data.tables;
	}

	/** Number of glyphs. */
	get glyphCount() {
		return this._data.glyphs.length;
	}

	/** Detected outline format: 'truetype', 'cff', or 'cff2'. */
	get format() {
		if (this._data.tables?.CFF2) return 'cff2';
		if (this._data._header?.sfVersion === 0x4f54544f) return 'cff';
		const glyphs = this._data.glyphs;
		if (glyphs.some((g) => g.charString)) return 'cff';
		return 'truetype';
	}

	// ========================================================================
	//  FONT INFO
	// ========================================================================

	/**
	 * Get font metadata as a plain object.
	 * @returns {object}
	 */
	getInfo() {
		return this._data.font;
	}

	/**
	 * Update font metadata by merging partial values.
	 * @param {object} partial - Fields to update (e.g. { familyName: 'New' }).
	 */
	setInfo(partial) {
		Object.assign(this._data.font, partial);
	}

	// ========================================================================
	//  GLYPHS
	// ========================================================================

	/**
	 * List all glyphs (lightweight summary).
	 * @returns {Array<{name: string, unicode: number|null, index: number}>}
	 */
	listGlyphs() {
		return this._data.glyphs.map((g, i) => ({
			name: g.name,
			unicode: g.unicode ?? null,
			index: i,
		}));
	}

	/**
	 * Get a glyph by name, Unicode code point, or hex string.
	 * Returns the live internal glyph object (direct mutation works).
	 *
	 * @param {string|number} id - Glyph name, code point, or hex string.
	 * @returns {object|undefined}
	 */
	getGlyph(id) {
		return getGlyph(this._data, id);
	}

	/**
	 * Check if a glyph exists.
	 * @param {string|number} id
	 * @returns {boolean}
	 */
	hasGlyph(id) {
		return getGlyph(this._data, id) !== undefined;
	}

	/**
	 * Get a glyph's renderable outline contours, recursively flattening
	 * composite (component-based) glyphs into absolute TrueType contours and
	 * applying each component's offset and 2×2 transform.
	 *
	 * Simple glyphs return a copy of their own contours. Composite glyphs (e.g.
	 * accented letters built from a base letter plus a diacritic) return the
	 * decomposed geometry rather than an empty array. The stored glyph is not
	 * mutated, so its `components` remain intact for a lossless export.
	 *
	 * @param {string|number} id - Glyph name, code point, or hex string.
	 * @returns {Array} Array of contours ([{ x, y, onCurve }, …]), or [] when
	 *   the glyph has no geometry or does not exist.
	 */
	getGlyphContours(id) {
		const glyph = getGlyph(this._data, id);
		if (!glyph) return [];
		return decomposeGlyph(this._data.glyphs, glyph);
	}

	/**
	 * Add or replace a glyph. If raw options are provided (not a glyph object),
	 * they are passed through createGlyph() automatically.
	 *
	 * Replacement rules (in priority order):
	 *   1. A Unicode code point maps to exactly one glyph, so a new glyph that
	 *      claims a code point already owned by another glyph replaces it.
	 *   2. Otherwise, a glyph with the same `name` is replaced in place — but
	 *      only when doing so would not discard a glyph that owns a *different*
	 *      code point. Two glyphs that merely share a name yet map to distinct
	 *      code points must both survive; the incoming one is auto-uniquified
	 *      (AGL `uniXXXX` / `uXXXXXX`) and appended instead of silently dropping
	 *      the existing glyph.
	 *
	 * @param {object|object[]} glyphOrOptions - One glyph or an ordered batch.
	 */
	addGlyph(glyphOrOptions) {
		const glyphs = this._data.glyphs;
		if (!Array.isArray(glyphOrOptions))
			return insertGlyph(glyphs, prepareGlyph(glyphOrOptions));
		const batch = Array.from(glyphOrOptions, prepareGlyph);
		const lookup = batch.length > 1 ? glyphEditIndex(glyphs) : undefined;
		for (const glyph of batch) insertGlyph(glyphs, glyph, lookup);
	}

	/**
	 * Remove a glyph by name, Unicode code point, or hex string.
	 * Also removes any kerning pairs referencing the removed glyph.
	 *
	 * @param {string|number} id
	 * @returns {boolean} True if a glyph was removed.
	 */
	removeGlyph(id) {
		const glyphs = this._data.glyphs;
		const glyph = getGlyph(this._data, id);
		if (!glyph) return false;

		const idx = glyphs.indexOf(glyph);
		if (idx < 0) return false;

		// Resolve code-point references while the glyph is still present.
		if (this._data.kerning && glyph.name) {
			const resolve = createGlyphResolver(glyphs);
			this._data.kerning = this._data.kerning.filter(
				(p) => resolve(p.left) !== glyph.name && resolve(p.right) !== glyph.name,
			);
		}
		glyphs.splice(idx, 1);
		return true;
	}

	// ========================================================================
	//  KERNING
	// ========================================================================

	/**
	 * Get the kerning value for a pair of glyphs.
	 *
	 * @param {string|number} left - Glyph name, code point, or hex string.
	 * @param {string|number} right - Glyph name, code point, or hex string.
	 * @returns {number|undefined}
	 */
	getKerning(left, right) {
		return getKerningValue(this._data, left, right);
	}

	/**
	 * Add kerning pairs. Accepts all createKerning() input formats.
	 * Duplicate pairs are resolved with last-write-wins.
	 *
	 * @param {object|object[]} pairsOrInput - Kerning data in any supported format.
	 */
	addKerning(pairsOrInput) {
		const newPairs = createKerning(pairsOrInput, this._data.glyphs);
		if (!this._data.kerning) this._data.kerning = [];
		if (!this._data.kerning.length) {
			for (const pair of newPairs) this._data.kerning.push(pair);
			return;
		}
		const resolve = createGlyphResolver(this._data.glyphs);
		const name = (id) => resolve(id) ?? id;
		const key = (left, right) => JSON.stringify([left, right]);
		const indices = new Map();
		for (const [index, pair] of this._data.kerning.entries())
			indices.set(key(name(pair.left), name(pair.right)), index);
		for (const pair of newPairs) {
			const id = key(pair.left, pair.right);
			const index = indices.get(id) ?? this._data.kerning.length;
			this._data.kerning[index] = pair;
			indices.set(id, index);
		}
	}

	/**
	 * Remove a specific kerning pair.
	 *
	 * @param {string|number} left
	 * @param {string|number} right
	 * @returns {boolean} True if a pair was removed.
	 */
	removeKerning(left, right) {
		if (!this._data.kerning) return false;
		const glyphs = this._data.glyphs;
		const leftName = resolveGlyphId(glyphs, left);
		const rightName = resolveGlyphId(glyphs, right);
		if (!leftName || !rightName) return false;

		const resolve = createGlyphResolver(glyphs);
		const idx = this._data.kerning.findIndex(
			(p) => resolve(p.left) === leftName && resolve(p.right) === rightName,
		);
		if (idx < 0) return false;
		this._data.kerning.splice(idx, 1);
		return true;
	}

	/**
	 * List all kerning pairs.
	 * @returns {Array<{left: string, right: string, value: number}>}
	 */
	listKerning() {
		return this._data.kerning || [];
	}

	/**
	 * Remove all kerning.
	 */
	clearKerning() {
		this._data.kerning = [];
		this._data.kerningClasses = [];
	}

	// ========================================================================
	//  GSUB SUBSTITUTIONS
	// ========================================================================

	/**
	 * Live reference to substitution rules.
	 * @returns {Array<object>}
	 */
	get substitutions() {
		if (!this._data.substitutions) this._data.substitutions = [];
		return this._data.substitutions;
	}

	/**
	 * List all substitution rules.
	 * @param {object} [filter] - Optional { type?, feature? } filter.
	 * @returns {Array<object>}
	 */
	listSubstitutions(filter) {
		const subs = this._data.substitutions || [];
		if (!filter) return subs;
		return subs.filter((rule) => {
			if (filter.type && rule.type !== filter.type) return false;
			if (filter.feature && rule.feature !== filter.feature) return false;
			return true;
		});
	}

	/**
	 * Find substitution rules for a specific glyph.
	 *
	 * @param {string|number} glyphId - Glyph name, code point, or hex string.
	 * @param {object} [options] - { type?, feature? }
	 * @returns {Array<object>}
	 */
	getSubstitution(glyphId, options) {
		return getSubstitutions(this._data, glyphId, options);
	}

	/**
	 * Add substitution rules. Accepts the same flexible formats as
	 * createSubstitution(): single rules, arrays, class-based, etc.
	 *
	 * @param {object|object[]} rulesOrInput - Substitution rule(s).
	 */
	addSubstitution(rulesOrInput) {
		const newRules = createSubstitution(rulesOrInput);
		if (!this._data.substitutions) this._data.substitutions = [];

		for (const rule of newRules) {
			this._data.substitutions.push(rule);
		}
	}

	/**
	 * Remove substitution rules matching a filter.
	 *
	 * @param {object} filter - { type?, feature?, from?, ligature? }
	 * @returns {number} Number of rules removed.
	 */
	removeSubstitution(filter) {
		if (!this._data.substitutions) return 0;
		const before = this._data.substitutions.length;
		this._data.substitutions = this._data.substitutions.filter((rule) => {
			if (filter.type && rule.type !== filter.type) return true;
			if (filter.feature && rule.feature !== filter.feature) return true;
			if (filter.from && rule.from !== filter.from) return true;
			if (filter.ligature && rule.ligature !== filter.ligature) return true;
			return false;
		});
		return before - this._data.substitutions.length;
	}

	/**
	 * Remove all substitution rules.
	 */
	clearSubstitutions() {
		this._data.substitutions = [];
		this._data._rawGSUBLookups = [];
		delete this._data.substitutionMetadata;
		if (this._data.features) delete this._data.features.GSUB;
	}

	// ========================================================================
	//  VARIABLE FONT AXES
	// ========================================================================

	/**
	 * List variable font axes.
	 * @returns {Array<{tag: string, name: string, min: number, default: number, max: number}>}
	 */
	listAxes() {
		return this._data.axes || [];
	}

	/**
	 * Get a specific axis by tag.
	 * @param {string} tag - 4-character axis tag (e.g. 'wght', 'wdth').
	 * @returns {object|undefined}
	 */
	getAxis(tag) {
		return this._data.axes?.find((a) => a.tag === tag);
	}

	/**
	 * Add a new variable font axis.
	 * @param {object} axis - { tag, name, min, default, max, hidden? }
	 */
	addAxis(axis) {
		if (!this._data.axes) this._data.axes = [];
		const existing = this._data.axes.findIndex((a) => a.tag === axis.tag);
		if (existing >= 0) {
			this._data.axes[existing] = axis;
		} else {
			this._data.axes.push(axis);
		}
	}

	/**
	 * Remove an axis by tag. Also removes instances referencing it.
	 * @param {string} tag
	 * @returns {boolean}
	 */
	removeAxis(tag) {
		if (!this._data.axes) return false;
		const idx = this._data.axes.findIndex((a) => a.tag === tag);
		if (idx < 0) return false;
		this._data.axes.splice(idx, 1);

		// Clean up instances referencing this axis
		if (this._data.instances) {
			this._data.instances = this._data.instances.filter(
				(inst) => !inst.coordinates || !(tag in inst.coordinates),
			);
		}

		// Remove axes array entirely if empty
		if (this._data.axes.length === 0) {
			this._data.instances = [];
		}
		return true;
	}

	/**
	 * Update an axis's properties.
	 * @param {string} tag
	 * @param {object} partial - Fields to update.
	 * @returns {boolean}
	 */
	setAxis(tag, partial) {
		const axis = this._data.axes?.find((a) => a.tag === tag);
		if (!axis) return false;
		Object.assign(axis, partial);
		return true;
	}

	// ========================================================================
	//  NAMED INSTANCES
	// ========================================================================

	/**
	 * List named instances.
	 * @returns {Array<{name: string, coordinates: object}>}
	 */
	listInstances() {
		return this._data.instances || [];
	}

	/**
	 * Add a named instance.
	 * @param {object} instance - { name, coordinates: { wght: 700, ... } }
	 */
	addInstance(instance) {
		if (!this._data.instances) this._data.instances = [];
		const existing = this._data.instances.findIndex(
			(i) => i.name === instance.name,
		);
		if (existing >= 0) {
			this._data.instances[existing] = instance;
		} else {
			this._data.instances.push(instance);
		}
	}

	/**
	 * Remove a named instance by name.
	 * @param {string} name
	 * @returns {boolean}
	 */
	removeInstance(name) {
		if (!this._data.instances) return false;
		const idx = this._data.instances.findIndex((i) => i.name === name);
		if (idx < 0) return false;
		this._data.instances.splice(idx, 1);
		return true;
	}

	// ========================================================================
	//  COLOR FONTS (PALETTES + COLOR GLYPHS)
	// ========================================================================

	/**
	 * Live reference to palettes array.
	 * Each palette is an array of hex color strings (#RRGGBB or #RRGGBBAA).
	 * @returns {string[][]}
	 */
	get palettes() {
		if (!this._data.palettes) this._data.palettes = [];
		return this._data.palettes;
	}

	/**
	 * Get a palette by index.
	 * @param {number} index - Palette index.
	 * @returns {string[]|undefined} Array of hex strings, or undefined.
	 */
	getPalette(index) {
		return this._data.palettes?.[index];
	}

	/**
	 * Add a palette.
	 *
	 * @param {Array<string|object>} colors - Array of hex strings or BGRA objects.
	 * @returns {number} The index of the added palette.
	 */
	addPalette(colors) {
		if (!this._data.palettes) this._data.palettes = [];
		const normalized = normalizePalette(colors);
		this._data.palettes.push(normalized);
		return this._data.palettes.length - 1;
	}

	/**
	 * Remove a palette by index.
	 * @param {number} index
	 * @returns {boolean} True if a palette was removed.
	 */
	removePalette(index) {
		if (
			!this._data.palettes ||
			index < 0 ||
			index >= this._data.palettes.length
		) {
			return false;
		}
		this._data.palettes.splice(index, 1);
		return true;
	}

	/**
	 * Update a single color in a palette.
	 * @param {number} paletteIndex
	 * @param {number} colorIndex
	 * @param {string} hex - Hex color string.
	 */
	setPaletteColor(paletteIndex, colorIndex, hex) {
		const palette = this._data.palettes?.[paletteIndex];
		if (!palette) {
			throw new Error(`Palette ${paletteIndex} does not exist`);
		}
		if (colorIndex < 0 || colorIndex >= palette.length) {
			throw new Error(`Color index ${colorIndex} out of range`);
		}
		// Validate the hex string
		const validated = normalizePalette([hex]);
		palette[colorIndex] = validated[0];
	}

	/**
	 * Live reference to color glyphs array.
	 * @returns {object[]}
	 */
	get colorGlyphs() {
		if (!this._data.colorGlyphs) this._data.colorGlyphs = [];
		return this._data.colorGlyphs;
	}

	/**
	 * Get color data for a glyph by name, code point, or hex string.
	 * @param {string|number} id
	 * @returns {object|undefined} The color glyph object, or undefined.
	 */
	getColorGlyph(id) {
		const name = resolveGlyphId(this._data.glyphs, id);
		if (!name) return undefined;
		return this._data.colorGlyphs?.find((cg) => cg.name === name);
	}

	/**
	 * Add color data for a glyph. Replaces existing color data for the same glyph.
	 *
	 * @param {object|object[]} input - One color glyph or an ordered batch.
	 */
	addColorGlyph(input) {
		const batch = Array.isArray(input) ? Array.from(input, createColorGlyph) : [createColorGlyph(input)];
		if (!batch.length) return;
		const colors = this.colorGlyphs;
		if (batch.length === 1) {
			const index = colors.findIndex((c) => c.name === batch[0].name);
			colors[index < 0 ? colors.length : index] = batch[0];
			return;
		}
		const indices = new Map();
		for (const [index, color] of colors.entries())
			if (!indices.has(color.name)) indices.set(color.name, index);
		for (const color of batch) {
			const index = indices.get(color.name) ?? colors.length;
			colors[index] = color;
			indices.set(color.name, index);
		}
	}

	/**
	 * Remove color data for a glyph.
	 * @param {string|number} id - Glyph name, code point, or hex string.
	 * @returns {boolean} True if color data was removed.
	 */
	removeColorGlyph(id) {
		if (!this._data.colorGlyphs) return false;
		const name = resolveGlyphId(this._data.glyphs, id);
		if (!name) return false;
		const idx = this._data.colorGlyphs.findIndex((cg) => cg.name === name);
		if (idx < 0) return false;
		this._data.colorGlyphs.splice(idx, 1);
		return true;
	}

	/**
	 * List all glyphs that have color data.
	 * @returns {Array<{name: string, type: string}>}
	 */
	listColorGlyphs() {
		return (this._data.colorGlyphs || []).map((cg) => ({
			name: cg.name,
			type: cg.layers ? 'layers' : 'paint',
		}));
	}

	// ========================================================================
	//  FEATURES & HINTING
	// ========================================================================

	/**
	 * Get OpenType features (GPOS, GSUB, GDEF) as raw parsed objects.
	 * @returns {object}
	 */
	getFeatures() {
		return this._data.features || {};
	}

	/**
	 * Replace or update feature tables.
	 * @param {object} partial - { GPOS?, GSUB?, GDEF? }
	 */
	setFeatures(partial) {
		if (!this._data.features) this._data.features = {};
		Object.assign(this._data.features, partial);
	}

	/**
	 * Get TrueType hinting tables.
	 * @returns {object} { gasp?, cvt?, fpgm?, prep? }
	 */
	getHinting() {
		return {
			gasp: this._data.gasp,
			cvt: this._data.cvt,
			fpgm: this._data.fpgm,
			prep: this._data.prep,
		};
	}

	/**
	 * Update TrueType hinting tables.
	 * @param {object} partial - { gasp?, cvt?, fpgm?, prep? }
	 */
	setHinting(partial) {
		if (partial.gasp !== undefined) this._data.gasp = partial.gasp;
		if (partial.cvt !== undefined) this._data.cvt = partial.cvt;
		if (partial.fpgm !== undefined) this._data.fpgm = partial.fpgm;
		if (partial.prep !== undefined) this._data.prep = partial.prep;
	}

	// ========================================================================
	//  EXPORT & SERIALIZATION
	// ========================================================================

	/**
	 * Export the font to binary data.
	 *
	 * @param {object} [options]
	 * @param {string} [options.format] - 'sfnt', 'woff', 'woff2', 'cff', 'ttf',
	 *   or 'otf'. `ttf` and `otf` emit an SFNT file but first convert the glyph
	 *   outlines to TrueType (`glyf`) or PostScript (`CFF `) respectively.
	 * @returns {ArrayBuffer}
	 */
	export(options) {
		return exportFont(this._data, options);
	}

	/**
	 * Convert the font's glyph outlines between TrueType (`glyf`, quadratic) and
	 * PostScript/CFF (`CFF `, cubic) technologies in place, switching the
	 * sfntVersion and swapping the outline tables. Static fonts only.
	 *
	 * @param {'truetype'|'cff'} target - Desired outline technology.
	 * @returns {FontFlux} this (for chaining).
	 */
	convertOutlines(target) {
		this._data = convertOutlines(this._data, target);
		return this;
	}

	/**
	 * Serialize the font to a JSON string.
	 *
	 * @param {number} [indent=2] - Indentation level.
	 * @returns {string}
	 */
	toJSON(indent) {
		return fontToJSON(this._data, indent);
	}

	/**
	 * Validate a detached export candidate without changing the font data.
	 *
	 * @returns {object} { valid, errors, warnings, infos }
	 */
	validate() {
		const report = scopedValidation(validateSimplifiedJSON(this._data), 'editable-project');
		if (!report.valid) return report;
		let resolved;
		try {
			resolved = scopedValidation(validateJSON(
				resolveExportSource(structuredClone(this._data)),
			), 'resolved-candidate');
		} catch (error) {
			resolved = scopedValidation(buildReport([
				{
					severity: 'error',
					code: 'EXPORT_RESOLUTION_FAILED',
					message: error.message,
					path: '$',
				},
			]), 'resolved-candidate');
		}
		return {
			...buildReport([...report.issues, ...resolved.issues]),
			schemaVersion: 1, source: 'validation-candidate', complete: false,
			checks: [...report.checks, ...resolved.checks],
		};
	}

	async preflight(options) {
		return preflightFont(this._data, options, originalSources.get(this) ?? options?.originalSource);
	}

	async preflightAsync(options) {
		const original = originalSources.get(this);
		return qualityWorkflows.preflightInWorker(this._data, {
			...workerOptions(options), originalSource: original ?? options?.originalSource,
			reopenImportedFace: !!original && hasFaceSource(this._data),
		});
	}

	/**
	 * Strip stored tables and header, converting to a pure hand-authored shape.
	 * Non-decomposed tables (COLR, gvar, bitmap data, etc.) are lost.
	 *
	 * @returns {FontFlux} Returns `this` for chaining.
	 */
	detach() {
		delete this._data._header;
		delete this._data.tables;
		delete this._data._woff;
		releaseFaceSource(this._data);
		return this;
	}
}
