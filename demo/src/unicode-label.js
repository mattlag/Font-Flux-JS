import { getUnicodeName } from './unicode_definitions/index.js';

export function glyphCodePoints(glyph) {
	if (glyph.unicodes?.length) return glyph.unicodes;
	return glyph.unicode == null ? [] : [glyph.unicode];
}

/**
 * Format a glyph's optional Unicode code point for preview tooltips.
 * @param {number | null | undefined} codePoint
 * @returns {string}
 */
export function formatUnicodeLabel(codePoint) {
	if (codePoint == null) return '';
	const code = `U+${codePoint.toString(16).toUpperCase().padStart(4, '0')}`;
	const name = getUnicodeName(codePoint);
	return name ? `${code} - ${name}` : code;
}
