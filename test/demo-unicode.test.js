import { describe, expect, it } from 'vitest';
import { filterGlyphs } from '../demo/src/preview-data.js';
import { formatUnicodeLabel } from '../demo/src/unicode-label.js';

describe('demo Unicode labels', () => {
	it.each([
		[0x41, 'U+0041 - LATIN CAPITAL LETTER A'],
		[0x20, 'U+0020 - SPACE'],
		[0x1f600, 'U+1F600 - GRINNING FACE'],
		[0x20000, 'U+20000 - CJK UNIFIED IDEOGRAPH-20000'],
		[0, 'U+0000'],
		[0x378, 'U+0378'],
		[0xe000, 'U+E000'],
		[0xffff, 'U+FFFF'],
		[null, ''],
		[undefined, ''],
	])('formats %s without inventing Unicode names', (codePoint, expected) => {
		expect(formatUnicodeLabel(codePoint)).toBe(expected);
	});

	describe('demo glyph search', () => {
		const smile = { name: 'happy', unicodes: [0x263a, 0x1f600] };
		const space = { name: 'space', unicode: 0x20 };
		const component = { name: 'face.alt', components: [{ name: 'happy' }] };
		const glyphs = [smile, space, component];

		it('matches supplementary aliases as characters or code points without requiring a primary field', () => {
			for (const query of ['\u{1f600}', 'U+1F600', '0x1f600', '128512']) {
				expect(filterGlyphs(glyphs, query, 'aliases')).toEqual([smile]);
			}
		});

		it('distinguishes a literal space from an empty query and unencoded composites from empty glyphs', () => {
			expect(filterGlyphs(glyphs, ' ', 'all')).toEqual([space]);
			expect(filterGlyphs(glyphs, 'ALT', 'unencoded')).toEqual([component]);
			expect(filterGlyphs(glyphs, '', 'empty')).not.toContain(component);
		});
	});
});
