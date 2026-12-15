import { compareCmapRecords } from './sfnt/table_cmap.js';
import { compareNameRecords } from './sfnt/table_name.js';
import { extractFontInfo, NAME_ID_MAP } from './simplify.js';
import { parseLoca } from './ttf/table_loca.js';

// Binary evidence belongs to a particular imported face, never to its JSON or
// to a caller-supplied preflight baseline. Live table references are mutable.
const sources = new WeakMap();

function snapshot(tag, table) {
	if (tag === 'head') {
		const { _checksum, checksumAdjustment, created, modified, ...fields } = table;
		return JSON.stringify([fields, String(created), String(modified)]);
	}
	if (table._checksum === undefined) return JSON.stringify(table);
	const { _checksum, ...fields } = table;
	return JSON.stringify(fields);
}

export function retainFace(project, buffer, directory) {
	const source = new Map();
	for (const { tag, offset, length } of directory) {
		const table = project.tables[tag];
		if (table._raw) continue;
		// Keep the writers' mandatory record ordering for nonconforming inputs.
		if (tag === 'name' && table.names.some((r, i, all) =>
			i && compareNameRecords(all[i - 1], r) > 0)) continue;
		if (tag === 'cmap' && table.encodingRecords.some((r, i, all) =>
			i && compareCmapRecords(all[i - 1], r, table.subtables) > 0)) continue;
		source.set(tag, {
			bytes: new Uint8Array(buffer, offset, length).slice(),
			snapshot: snapshot(tag, table),
		});
	}
	sources.set(project, { tables: source });
	return project;
}

export function retainWrapperVersion(project, buffer, offset) {
	const source = sources.get(project);
	if (source) source.wrapperVersion = new DataView(buffer).getUint32(offset);
}

export function restoreWrapperVersion(project, buffer, offset) {
	const version = sources.get(project)?.wrapperVersion;
	if (version !== undefined) new DataView(buffer).setUint32(offset, version);
	return buffer;
}

export function withFaceSource(project, copy) {
	const source = sources.get(project);
	if (source) sources.set(copy, source);
	return copy;
}

export function hasFaceSource(project) {
	return sources.has(project);
}

export function releaseFaceSource(project) {
	sources.delete(project);
}

// Only a resolved, unchanged table may bypass its writer. In particular, a
// removed table must never be restored from the original directory.
export function preservedPayloads(resolved) {
	const payloads = new Map();
	const source = sources.get(resolved);
	if (!source) return payloads;
	for (const [tag, table] of Object.entries(resolved.tables)) {
		const entry = source.tables.get(tag);
		if (entry && !table._raw && snapshot(tag, table) === entry.snapshot)
			payloads.set(tag, entry.bytes);
	}
	return payloads;
}

const offsetPairs = [
	['glyf', 'loca'], ['CBDT', 'CBLC'], ['EBDT', 'EBLC'], ['bdat', 'bloc'],
];

export function checkRawPairs(tables) {
	for (const [data, index] of offsetPairs) {
		if (!!tables[data]?._raw !== !!tables[index]?._raw)
			throw new Error(`Raw ${data} and ${index} overrides must be supplied together.`);
	}
}

function reconcileRawCounts(tables, glyphCount) {
	if (tables.loca?._raw && tables.glyf?._raw && !tables.head._raw) {
		const width = tables.loca._raw.length / (glyphCount + 1);
		if (width !== 2 && width !== 4)
			throw new Error('Raw loca length must match the glyph count.');
		tables.head.indexToLocFormat = width === 2 ? 0 : 1;
		const { offsets } = parseLoca(tables.loca._raw, { head: tables.head, maxp: { numGlyphs: glyphCount } });
		if (offsets.some((offset, i) => offset > tables.glyf._raw.length || offset < offsets[i - 1]))
			throw new Error('Raw loca offsets must be ordered and within glyf.');
	}
	for (const [tag, header, field] of [
		['hmtx', 'hhea', 'numberOfHMetrics'], ['vmtx', 'vhea', 'numOfLongVerMetrics'],
	]) {
		if (!tables[tag]?._raw || tables[header]?._raw) continue;
		// Each glyph has a bearing; only long metrics also have an advance.
		const count = tables[tag]._raw.length / 2 - glyphCount;
		if (!tables[header] || !Number.isInteger(count) || count < 1 || count > glyphCount)
			throw new Error(`Raw ${tag} requires ${header} and a valid metric count.`);
		tables[header] = { ...tables[header], [field]: count };
	}
}

export function sameData(a, b) {
	return a === b || JSON.stringify(a) === JSON.stringify(b);
}

export function unchangedNameFields(font, tables) {
	const original = extractFontInfo({ name: tables.name });
	return Object.values(NAME_ID_MAP).every((key) => font[key] === original[key]);
}

export function sameVerticalMetrics(glyphs, table) {
	const metrics = table?.vMetrics;
	return metrics?.length && table.topSideBearings &&
		metrics.length + (table.topSideBearings?.length ?? 0) === glyphs.length &&
		glyphs.every((glyph, i) =>
			glyph.advanceHeight === (metrics[i] ?? metrics.at(-1)).advanceHeight &&
			glyph.topSideBearing === (metrics[i]?.topSideBearing ?? table.topSideBearings[i - metrics.length]));
}

// A missing projection is not a deletion. An explicit empty array owns the
// corresponding table, even if there was nothing to build in its place.
export function mergeRetainedTables(project, tables, unchangedKerning) {
	const original = project.tables;
	if (!original) return;
	const owned = new Set();
	for (const [key, tag] of [
		['colorGlyphs', 'COLR'], ['palettes', 'CPAL'], ['substitutions', 'GSUB'],
		['gasp', 'gasp'], ['cvt', 'cvt '], ['fpgm', 'fpgm'], ['prep', 'prep'],
	]) {
		if (Array.isArray(project[key])) owned.add(tag);
	}
	if (project.axes?.length === 0) {
		owned.add('fvar');
		owned.add('avar');
	}
	if (!unchangedKerning && (project.kerning || project.kerningClasses || project._options?.kerningFormat))
		owned.add('kern');
	for (const [tag, table] of Object.entries(original)) {
		if (table._raw !== undefined) {
			if (!(table._raw instanceof Uint8Array) &&
				(!Array.isArray(table._raw) || table._raw.some((b) => !Number.isInteger(b) || b < 0 || b > 255)))
				throw new Error(`Invalid raw bytes for ${tag}.`);
			tables[tag] = table._raw instanceof Uint8Array ? { _raw: Array.from(table._raw) } : table;
		} else if (!tables[tag] && !owned.has(tag)) {
			tables[tag] = table;
		}
	}
	checkRawPairs(tables);
	reconcileRawCounts(tables, project.glyphs.length);
}
