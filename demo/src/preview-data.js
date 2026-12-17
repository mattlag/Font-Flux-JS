import { glyphCodePoints } from './unicode-label.js';
import { normalizeCodePoint } from './unicode_definitions/index.js';

export function filterGlyphs(glyphs, query, filter, isCFF2) {
	const term = query.trim().toLowerCase();
	const point = [...query].length === 1 ? query.codePointAt(0) : normalizeCodePoint(term);
	return glyphs.filter((glyph) => {
		const composite = glyph.components?.length;
		if (filter === 'composite' && !composite) return false;
		if (filter === 'simple' && (composite || !glyph.contours?.length)) return false;
		if (filter === 'empty' && (isCFF2 || composite || glyph.contours?.length)) return false;
		if (filter === 'unencoded' && glyphCodePoints(glyph).length) return false;
		if (filter === 'aliases' && glyphCodePoints(glyph).length < 2) return false;
		if (point !== undefined) return glyphCodePoints(glyph).includes(point) || glyph.name === query;
		if (!term) return true;
		return glyph.name?.toLowerCase().includes(term);
	});
}

export function previewGlyph(font, glyph) {
	if (!glyph?.components?.length) return glyph;
	const id = glyph.name ?? glyphCodePoints(glyph)[0];
	try {
		if (font.getGlyph(id) !== glyph) throw new Error('Cannot uniquely identify this composite.');
		return { ...glyph, contours: font.getGlyphContours(id) };
	} catch (error) {
		return { ...glyph, previewError: error.message };
	}
}

export function kerningSummary(data) {
	// The editable kerning getter initializes an absent pair list.
	const pairs = data.kerning ?? [];
	const classes = data.kerningClasses;
	const groups = Array.isArray(classes) ? classes : classes ? [classes] : [];
	const ruleCount = groups.reduce((count, group) => count + (group.pairs?.length ?? 0), 0);
	return { pairs, groups, ruleCount };
}
