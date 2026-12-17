/**
 * Generic table detail tab — renders any parsed table as a collapsible data tree.
 */

import { getTableDescription } from '../table-descriptions.js';
import { glyphCodePoints } from '../unicode-label.js';

const COLLAPSE_THRESHOLD = 20; // Auto-collapse arrays/objects larger than this
const PAGE_ROWS = 100;
const DUMP_PAGE_SIZE = 1024;

// Keys whose primitive value is itself a glyph index. When seen, append a
// badge with the resolved glyph name so the human reader doesn't have to
// cross-reference numeric GIDs by hand.
const GID_LEAF_KEYS = new Set([
	'glyphID',
	'glyphId',
	'glyphIndex',
	'gid',
	'gID',
	'startGlyphID',
	'endGlyphID',
	'firstGlyph',
	'lastGlyph',
	'startGlyph',
	'endGlyph',
	'baseGlyph',
	'baseGlyphID',
	'ligGlyph',
	'markGlyph',
	'componentGlyphID',
	'secondGlyph',
]);

/**
 * Create a table detail tab definition for a given table tag.
 */
export function createTableTab(tag, tableData) {
	return {
		id: `table:${tag.trim()}`,
		label: tag.trim(),
		className: 'tab-btn-sm',
		render(container, fontData) {
			const wrap = document.createElement('div');
			wrap.className = 'table-detail';

			const header = document.createElement('div');
			header.className = 'table-detail-header';
			const description = getTableDescription(tag);
			header.innerHTML =
				`<h2>${escapeHTML(tag.trim())}</h2>` +
				(description
					? `<p class="table-detail-desc">${escapeHTML(description)}</p>`
					: '');
			wrap.appendChild(header);

			const ctx = makeContext(tag.trim(), fontData);
			const note = document.createElement('p');
			note.className = 'table-detail-desc';
			note.textContent = 'Stored table data, before export. Array indexes start at 0.';
			if (ctx.glyphOrderChanged) note.textContent += ' Glyph labels are hidden because the glyph count changed.';
			header.appendChild(note);

			const tree = document.createElement('div');
			tree.className = 'data-tree';
			if (
				tableData &&
				typeof tableData === 'object' &&
				!Array.isArray(tableData) &&
				!ArrayBuffer.isView(tableData)
			) {
				const keys = Object.keys(tableData).filter((k) => !k.startsWith('_'));
				const internalKeys = Object.keys(tableData).filter((k) =>
					k.startsWith('_'),
				);
				for (const k of keys) {
					tree.appendChild(buildNode(tableData[k], k, true, ctx, [k]));
				}
				for (const k of internalKeys) {
					tree.appendChild(buildNode(tableData[k], k, false, ctx, [k]));
				}
			} else {
				tree.appendChild(buildNode(tableData, tag.trim(), true, ctx, []));
			}
			wrap.appendChild(tree);

			container.appendChild(wrap);
		},
	};
}

/**
 * Build a per-tab context with a glyph lookup function and a per-table
 * "is this array gid-indexed?" mapper.
 */
function makeContext(tag, fontData) {
	const glyphs = fontData?.glyphs;
	const tables = fontData?.tables || {};
	const glyphOrderChanged = tables.maxp?.numGlyphs != null && tables.maxp.numGlyphs !== glyphs?.length;

	function glyphBadge(gid) {
		if (glyphOrderChanged || !Number.isInteger(gid) || gid < 0) return null;
		const g = glyphs?.[gid];
		if (!g) return null;
		const name = g.name || null;
		const code = glyphCodePoints(g)[0];
		const uni =
			typeof code === 'number'
				? `U+${code.toString(16).toUpperCase().padStart(4, '0')}`
				: null;
		const printable =
			typeof code === 'number' && code >= 0x20 && code !== 0x7f
				? String.fromCodePoint(code)
				: null;

		if (!name && !uni) return null;
		const parts = [];
		if (name) parts.push(name);
		if (uni) parts.push(printable ? `${uni} "${printable}"` : uni);
		return parts.join(' · ');
	}

	// Offsets for the trailing-LSB sub-arrays in hmtx/vmtx.
	const hmtxLsbOffset = tables.hhea?.numberOfHMetrics ?? null;
	const vmtxTsbOffset =
		tables.vhea?.numberOfLongVerMetrics ??
		tables.vhea?.numOfLongVerMetrics ??
		null;

	/**
	 * Return a function (index → gid) when `path` points at an array whose
	 * elements correspond 1:1 with glyph indices. Otherwise null.
	 */
	function gidMapperFor(pathArr) {
		const last = pathArr[pathArr.length - 1];

		if (tag === 'glyf' && last === 'glyphs') return (i) => i;
		if (tag === 'hmtx') {
			if (last === 'hMetrics') return (i) => i;
			if (last === 'leftSideBearings' && hmtxLsbOffset != null)
				return (i) => hmtxLsbOffset + i;
		}
		if (tag === 'vmtx') {
			if (last === 'vMetrics') return (i) => i;
			if (last === 'topSideBearings' && vmtxTsbOffset != null)
				return (i) => vmtxTsbOffset + i;
		}
		if (tag === 'loca' && last === 'offsets') {
			// loca has numGlyphs+1 entries; the trailing sentinel has no glyph.
			const numGlyphs = glyphs?.length;
			return (i) => (numGlyphs != null && i >= numGlyphs ? null : i);
		}
		if (tag === 'LTSH' && last === 'yPels') return (i) => i;
		if (
			tag === 'hdmx' &&
			last === 'widths' &&
			pathArr[pathArr.length - 3] === 'records'
		) {
			return (i) => i;
		}
		if (tag === 'VDMX' && last === 'widths') return (i) => i;

		return null;
	}

	return { glyphBadge, gidMapperFor, glyphOrderChanged };
}

function pagedArray(length, pageSize, renderRange) {
	if (length <= pageSize) return renderRange(0, length);

	const pages = document.createElement('div');
	pages.className = 'data-pages';
	const controls = document.createElement('form');
	controls.className = 'data-paging';
	controls.innerHTML = `
		<button type="button" class="glyph-page-btn">Previous</button>
		<span class="glyph-page-info" aria-live="polite"></span>
		<button type="button" class="glyph-page-btn">Next</button>
		<label>Index <input type="number" min="0" max="${length - 1}" required></label>
		<button class="glyph-page-btn" type="submit">Go</button>`;
	const [previous, next] = controls.querySelectorAll('button');
	const status = controls.querySelector('span');
	const input = controls.querySelector('input');
	const body = document.createElement('div');
	pages.append(controls, body);
	let start = 0;
	function show(index) {
		start = Math.floor(index / pageSize) * pageSize;
		const end = Math.min(start + pageSize, length);
		const content = renderRange(start, end);
		content.classList.add('data-expanded');
		body.replaceChildren(content);
		status.textContent = `${start}–${end - 1} of ${length}`;
		previous.disabled = start === 0;
		next.disabled = end === length;
		input.value = index;
	}
	previous.addEventListener('click', () => show(start - pageSize));
	next.addEventListener('click', () => show(start + pageSize));
	controls.addEventListener('submit', (event) => {
		event.preventDefault();
		const index = input.valueAsNumber;
		show(index);
		const content = body.firstElementChild;
		const row = content.children[index - start];
		if (row) {
			row.tabIndex = -1;
			row.focus();
		} else {
			const line = Math.floor((index - start) / 16);
			content.scrollTop = line * parseFloat(getComputedStyle(content).lineHeight);
		}
	});
	show(0);
	return pages;
}

/**
 * Recursively build a DOM tree for a value.
 *
 * @param value          The value to render.
 * @param key            The label to show in front of the value.
 * @param startOpen      Whether to expand the node by default.
 * @param ctx            Per-tab context (glyph lookup + gid mapping rules).
 * @param path           Key path from the root of the current table.
 * @param glyphBadgeText Optional pre-computed glyph badge for this row.
 */
function buildNode(
	value,
	key,
	startOpen = false,
	ctx,
	path = [],
	glyphBadgeText = null,
) {
	// Handle null/undefined
	if (value === null || value === undefined) {
		return makeLeaf(key, 'null', 'null', null, glyphBadgeText);
	}

	// Handle typed arrays / ArrayBuffer
	if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
		const arr = value instanceof ArrayBuffer ? new Uint8Array(value)
			: new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
		if (arr.length <= 32) {
			return makeLeaf(
				key,
				`[${arr.join(', ')}]`,
				'bytes',
				`${arr.length} bytes`,
				glyphBadgeText,
			);
		}
		return makeCollapsible(
			key,
			`${arr.length} bytes`,
			false,
			() => pagedArray(arr.length, DUMP_PAGE_SIZE, (start, end) => {
				const pre = document.createElement('pre');
				pre.className = 'data-bytes';
				pre.textContent = formatHexDump(arr, start, end);
				return pre;
			}),
			glyphBadgeText,
		);
	}

	// Handle BigInt
	if (typeof value === 'bigint') {
		return makeLeaf(key, value.toString(), 'number', null, glyphBadgeText);
	}

	// Handle arrays
	if (Array.isArray(value)) {
		if (value.length === 0) {
			return makeLeaf(key, '[]', 'empty', '0 items', glyphBadgeText);
		}

		const mapper = ctx?.gidMapperFor ? ctx.gidMapperFor(path) : null;

		// Glyph-indexed numbers need their own rows for the GID badges.
		if (!mapper && value.every((v) => typeof v === 'number')) {
			if (value.length <= COLLAPSE_THRESHOLD) {
				return makeLeaf(key, `[${value.join(', ')}]`, 'array', `${value.length} numbers`, glyphBadgeText);
			}
			return makeCollapsible(
				key,
				`${value.length} numbers`,
				false,
				() => pagedArray(value.length, DUMP_PAGE_SIZE, (start, end) => {
					const pre = document.createElement('pre');
					pre.className = 'data-number-array';
					const rows = [];
					for (let i = start; i < end; i += 16) {
						const chunk = value.slice(i, Math.min(i + 16, end));
						rows.push(`[${String(i).padStart(4)}] ${chunk.join(', ')}`);
					}
					pre.textContent = rows.join('\n');
					return pre;
				}),
				glyphBadgeText,
			);
		}

		const open = startOpen && value.length < COLLAPSE_THRESHOLD;
		return makeCollapsible(
			key,
			`${value.length} items`,
			open,
			() => pagedArray(value.length, PAGE_ROWS, (start, end) => {
				const list = document.createElement('div');
				list.className = 'data-children';
				for (let i = start; i < end; i++) {
					const gid = mapper ? mapper(i) : null;
					const badge = gid != null ? ctx.glyphBadge(gid) : null;
					list.appendChild(
						buildNode(
							value[i],
							String(i),
							false,
							ctx,
							[...path, String(i)],
							badge,
						),
					);
				}
				return list;
			}),
			glyphBadgeText,
		);
	}

	// Handle objects
	if (typeof value === 'object') {
		const keys = Object.keys(value).filter((k) => !k.startsWith('_'));
		const internalKeys = Object.keys(value).filter((k) => k.startsWith('_'));

		if (keys.length === 0 && internalKeys.length === 0) {
			return makeLeaf(key, '{}', 'empty', '0 fields', glyphBadgeText);
		}

		const totalKeys = keys.length + internalKeys.length;
		const open = startOpen && totalKeys < COLLAPSE_THRESHOLD;
		return makeCollapsible(
			key,
			`${totalKeys} fields`,
			open,
			() => {
				const list = document.createElement('div');
				list.className = 'data-children';
				for (const k of keys) {
					list.appendChild(buildNode(value[k], k, false, ctx, [...path, k]));
				}
				if (internalKeys.length > 0) {
					for (const k of internalKeys) {
						list.appendChild(buildNode(value[k], k, false, ctx, [...path, k]));
					}
				}
				return list;
			},
			glyphBadgeText,
		);
	}

	// Primitives — also append a glyph badge when this leaf's key names a GID.
	const leafBadge =
		glyphBadgeText ||
		(GID_LEAF_KEYS.has(key) && typeof value === 'number' && ctx?.glyphBadge
			? ctx.glyphBadge(value)
			: null);

	const type = typeof value;
	if (type === 'boolean') {
		return makeLeaf(key, String(value), 'boolean', null, leafBadge);
	}
	if (type === 'number') {
		return makeLeaf(key, String(value), 'number', null, leafBadge);
	}
	// String
	const strVal = String(value);
	if (strVal.length > 200) {
		return makeCollapsible(
			key,
			`${strVal.length} chars`,
			false,
			() => {
				const pre = document.createElement('pre');
				pre.className = 'data-string-long';
				pre.textContent = strVal;
				return pre;
			},
			leafBadge,
		);
	}
	return makeLeaf(key, strVal, 'string', null, leafBadge);
}

/**
 * A simple key: value leaf node.
 */
function makeLeaf(key, displayValue, type, badge, glyphBadge) {
	const row = document.createElement('div');
	row.className = 'data-row';

	row.innerHTML = `
		<span class="data-key">${escapeHTML(key)}</span>
		<span class="data-value data-${type}">${escapeHTML(displayValue)}</span>
		${badge ? `<span class="data-badge">${escapeHTML(badge)}</span>` : ''}
		${glyphBadge ? `<span class="data-badge data-badge-glyph">${escapeHTML(glyphBadge)}</span>` : ''}
	`;
	return row;
}

/**
 * A collapsible node (click to expand).
 */
function makeCollapsible(key, summary, startOpen, buildChildren, glyphBadge) {
	const row = document.createElement('div');
	row.className = 'data-collapsible';

	const header = document.createElement('button');
	header.type = 'button';
	header.setAttribute('aria-expanded', String(startOpen));
	header.className = 'data-row data-row-toggle';
	header.innerHTML = `
		<span class="data-arrow">${startOpen ? '▼' : '▶'}</span>
		<span class="data-key">${escapeHTML(key)}</span>
		<span class="data-badge">${escapeHTML(summary)}</span>
		${glyphBadge ? `<span class="data-badge data-badge-glyph">${escapeHTML(glyphBadge)}</span>` : ''}
	`;

	row.appendChild(header);

	let childContainer = null;
	let expanded = startOpen;

	if (startOpen) {
		childContainer = buildChildren();
		childContainer.classList.add('data-expanded');
		row.appendChild(childContainer);
	}

	header.addEventListener('click', () => {
		expanded = !expanded;
		header.setAttribute('aria-expanded', String(expanded));
		header.querySelector('.data-arrow').textContent = expanded ? '▼' : '▶';

		if (expanded) {
			if (!childContainer) {
				childContainer = buildChildren();
				row.appendChild(childContainer);
			}
			childContainer.classList.add('data-expanded');
		} else if (childContainer) {
			childContainer.classList.remove('data-expanded');
		}
	});

	return row;
}

function formatHexDump(arr, start, end) {
	const rows = [];
	for (let i = start; i < end; i += 16) {
		const hex = [];
		const ascii = [];
		for (let j = 0; j < 16; j++) {
			if (i + j < end) {
				hex.push(arr[i + j].toString(16).padStart(2, '0'));
				const c = arr[i + j];
				ascii.push(c >= 32 && c <= 126 ? String.fromCharCode(c) : '.');
			} else {
				hex.push('  ');
				ascii.push(' ');
			}
		}
		const offset = i.toString(16).padStart(6, '0');
		rows.push(
			`${offset}  ${hex.slice(0, 8).join(' ')}  ${hex.slice(8).join(' ')}  |${ascii.join('')}|`,
		);
	}
	return rows.join('\n');
}

function escapeHTML(str) {
	const div = document.createElement('div');
	div.textContent = str;
	return div.innerHTML;
}
