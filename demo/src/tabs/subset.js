/**
 * Subset tab — select Unicode blocks to remove from the font.
 * No blocks are checked by default; check the ranges you want to remove.
 */
import { FontFlux } from 'font-flux-js';
import { UNICODE_BLOCKS } from '../unicode-blocks.js';
import { formatUnicodeLabel, glyphCodePoints } from '../unicode-label.js';

export const subsetTab = {
	id: 'subset',
	label: 'Subset',
	render,
};

const PREVIEW_PAGE_SIZE = 1000;

function removableCodes(glyph, index) {
	return index === 0 || glyph.name === '.notdef' ? [] : glyphCodePoints(glyph);
}

function coveredBlocks(glyphs, ranges = UNICODE_BLOCKS) {
	const codes = new Set();
	glyphs.forEach((glyph, index) => {
		for (const cp of removableCodes(glyph, index)) codes.add(cp);
	});
	// Walk only mapped code points, even for large, sparsely covered blocks.
	const sorted = [...codes].sort((a, b) => a - b);
	let cursor = 0;
	const blocks = [];
	for (const block of ranges) {
		while (sorted[cursor] < block.start) cursor++;
		const start = cursor;
		while (sorted[cursor] <= block.end) cursor++;
		if (cursor > start) blocks.push({ ...block, codes: sorted.slice(start, cursor) });
	}
	return blocks;
}

function planSubset(glyphs, blocks) {
	const checked = blocks.filter((block) => block.checked);
	const edits = new Map();
	const removedNames = new Set();
	let mappingCount = 0;
	let glyphCount = 0;
	if (checked.length) {
		const selected = new Set(checked.flatMap((block) => block.codes));
		glyphs.forEach((glyph, index) => {
			const codes = removableCodes(glyph, index);
			if (!codes.some((cp) => selected.has(cp))) return;
			const remaining = codes.filter((cp) => !selected.has(cp));
			edits.set(index, remaining);
			mappingCount += codes.length - remaining.length;
			if (!remaining.length) {
				glyphCount++;
				removedNames.add(glyph.name);
			}
		});
	}
	return { edits, removedNames, mappingCount, glyphCount, rangeCount: checked.length };
}

function removalLabel({ mappingCount, glyphCount }) {
	return `${mappingCount} mapping${mappingCount === 1 ? '' : 's'} and ${glyphCount} glyph${glyphCount === 1 ? '' : 's'}`;
}

function render(container, fontData, appContext) {
	const wrap = document.createElement('div');
	wrap.className = 'subset-tab';

	const glyphs = fontData.glyphs ?? [];
	const blockData = coveredBlocks(glyphs);
	let plan;

	// ── Apply bar (summary + remove button) — shown first ──
	const applyBar = document.createElement('div');
	applyBar.className = 'subset-apply-bar';

	const summaryEl = document.createElement('div');
	summaryEl.className = 'subset-summary';
	summaryEl.setAttribute('aria-live', 'polite');

	const applyBtn = document.createElement('button');
	let applying = false;
	applyBtn.className = 'subset-apply-btn';
	applyBtn.textContent = 'Remove Checked Ranges';
	applyBtn.disabled = true;
	applyBtn.addEventListener('click', async () => {
		if (applying) return;
		applying = true;
		applyBtn.disabled = true;
		status.style.display = 'none';
		try {
			await applySubset(fontData, plan, appContext);
		} catch (err) {
			status.textContent = `Subset failed: ${err.message}. Font unchanged.`;
			status.style.display = '';
		} finally {
			applying = false;
			updateSummary();
		}
	});

	applyBar.append(summaryEl, applyBtn);
	wrap.appendChild(applyBar);
	const status = document.createElement('div');
	status.className = 'validation-results invalid';
	status.setAttribute('role', 'alert');
	status.style.display = 'none';
	wrap.appendChild(status);

	// ── Toolbar (filter + toggle) — below summary ──
	const toolbar = document.createElement('div');
	toolbar.className = 'subset-toolbar';

	const searchInput = document.createElement('input');
	searchInput.type = 'text';
	searchInput.placeholder = 'Filter blocks…';
	searchInput.addEventListener('input', () => {
		const q = searchInput.value.toLowerCase();
		for (const row of blockRows) {
			const name = row.dataset.name.toLowerCase();
			row.style.display = name.includes(q) ? '' : 'none';
		}
	});

	const toggleBtn = document.createElement('button');
	toggleBtn.className = 'subset-toggle-btn';
	toggleBtn.innerHTML =
		'<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
		'<polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/>' +
		'<polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/>' +
		'</svg> Toggle Selection';
	toggleBtn.addEventListener('click', () => {
		for (const b of blockData) b.checked = !b.checked;
		for (const row of blockRows) {
			const cb = row.querySelector('input');
			cb.checked = !cb.checked;
			row.classList.toggle('checked', cb.checked);
		}
		updateSummary();
	});

	toolbar.append(searchInput, toggleBtn);
	wrap.appendChild(toolbar);

	// ── Block list ──
	const list = document.createElement('div');
	list.className = 'subset-block-list';

	const blockRows = [];
	for (let bi = 0; bi < blockData.length; bi++) {
		const b = blockData[bi];
		const row = document.createElement('label');
		row.className = 'subset-block';
		row.dataset.name = b.name;

		const cb = document.createElement('input');
		cb.type = 'checkbox';
		cb.checked = false;
		cb.addEventListener('change', () => {
			b.checked = cb.checked;
			row.classList.toggle('checked', cb.checked);
			updateSummary();
		});

		const nameEl = document.createElement('span');
		nameEl.className = 'subset-block-name';
		nameEl.textContent = b.name;

		const rangeEl = document.createElement('span');
		rangeEl.className = 'subset-block-range';
		rangeEl.textContent = `U+${hex(b.start)}–${hex(b.end)}`;

		const countBtn = document.createElement('button');
		countBtn.className = 'subset-block-count';
		countBtn.type = 'button';
		countBtn.textContent = `${b.codes.length}`;
		countBtn.title = `Preview ${b.name}`;
		const blockIdx = bi;
		countBtn.addEventListener('click', (e) => {
			e.preventDefault();
			e.stopPropagation();
			previewSelect.value = String(blockIdx);
			previewSelect.dispatchEvent(new Event('change'));
			previewSection.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
		});

		row.append(cb, nameEl, rangeEl, countBtn);
		list.appendChild(row);
		blockRows.push(row);
	}

	wrap.appendChild(list);

	// ── Range Preview ──
	const previewSection = document.createElement('div');
	previewSection.className = 'subset-preview';

	const previewHeader = document.createElement('div');
	previewHeader.className = 'subset-preview-header';

	const previewLabel = document.createElement('span');
	previewLabel.className = 'subset-preview-label';
	previewLabel.textContent = 'Range Preview';

	const previewSelect = document.createElement('select');
	previewSelect.className = 'subset-preview-select';
	const defaultOpt = document.createElement('option');
	defaultOpt.value = '';
	defaultOpt.textContent = 'Select a range…';
	previewSelect.appendChild(defaultOpt);
	for (let i = 0; i < blockData.length; i++) {
		const opt = document.createElement('option');
		opt.value = String(i);
		opt.textContent = `${blockData[i].name} (${blockData[i].codes.length})`;
		previewSelect.appendChild(opt);
	}

	previewHeader.append(previewLabel, previewSelect);

	const previewBody = document.createElement('div');
	previewBody.className = 'subset-preview-body';

	const previewGrid = document.createElement('div');
	previewGrid.className = 'subset-preview-grid';

	const previewPaging = document.createElement('div');
	previewPaging.className = 'subset-preview-paging';

	previewBody.append(previewGrid, previewPaging);
	previewSection.append(previewHeader, previewBody);
	wrap.appendChild(previewSection);

	let currentPreviewBlock = null;
	let currentPage = 0;

	previewSelect.addEventListener('change', () => {
		const idx = previewSelect.value;
		if (idx === '') {
			currentPreviewBlock = null;
			previewGrid.innerHTML = '';
			previewPaging.innerHTML = '';
			previewBody.classList.remove('has-content');
			return;
		}
		currentPreviewBlock = blockData[parseInt(idx, 10)];
		currentPage = 0;
		renderPreview();
	});

	function renderPreview() {
		if (!currentPreviewBlock) return;
		previewBody.classList.add('has-content');

		const codes = currentPreviewBlock.codes;

		const totalPages = Math.max(
			1,
			Math.ceil(codes.length / PREVIEW_PAGE_SIZE),
		);
		if (currentPage >= totalPages) currentPage = totalPages - 1;
		if (currentPage < 0) currentPage = 0;

		const start = currentPage * PREVIEW_PAGE_SIZE;
		const pageCodes = codes.slice(start, start + PREVIEW_PAGE_SIZE);

		previewGrid.innerHTML = '';
		for (const cp of pageCodes) {
			const cell = document.createElement('div');
			cell.className = 'subset-preview-cell';
			cell.title = formatUnicodeLabel(cp);

			const charEl = document.createElement('span');
			charEl.className = 'subset-preview-char';
			charEl.style.fontFamily = "'DemoLoadedFont', sans-serif";
			charEl.textContent = String.fromCodePoint(cp);

			const codeEl = document.createElement('span');
			codeEl.className = 'subset-preview-code';
			codeEl.textContent = hex(cp);

			cell.append(charEl, codeEl);
			previewGrid.appendChild(cell);
		}

		previewPaging.innerHTML = '';
		if (totalPages > 1) {
			const prevBtn = document.createElement('button');
			prevBtn.className = 'subset-preview-page-btn';
			prevBtn.textContent = '← Prev';
			prevBtn.disabled = currentPage === 0;
			prevBtn.addEventListener('click', () => {
				currentPage--;
				renderPreview();
			});

			const pageInfo = document.createElement('span');
			pageInfo.className = 'subset-preview-page-info';
			pageInfo.textContent = `Page ${currentPage + 1} of ${totalPages}`;

			const nextBtn = document.createElement('button');
			nextBtn.className = 'subset-preview-page-btn';
			nextBtn.textContent = 'Next →';
			nextBtn.disabled = currentPage === totalPages - 1;
			nextBtn.addEventListener('click', () => {
				currentPage++;
				renderPreview();
			});

			previewPaging.append(prevBtn, pageInfo, nextBtn);
		}
	}

	container.appendChild(wrap);

	function updateSummary() {
		plan = planSubset(glyphs, blockData);
		const remaining = glyphs.length - plan.glyphCount;
		summaryEl.textContent = plan.mappingCount
			? `Remove ${removalLabel(plan)} · ${remaining} glyph${remaining === 1 ? '' : 's'} will remain`
			: `All ${glyphs.length} glyphs included`;
		applyBtn.disabled = applying || !plan.mappingCount;
	}

	updateSummary();
}

export async function applySubset(fontData, selection, appContext) {
	let plan = selection;
	if (Array.isArray(selection)) {
		const ranges = selection.filter((block) => block.checked).sort((a, b) => a.start - b.start);
		plan = planSubset(fontData.glyphs, coveredBlocks(fontData.glyphs, ranges));
	}
	const { edits, removedNames, mappingCount, rangeCount } = plan;
	if (!mappingCount) return;

	const ok = confirm(
		`Remove ${removalLabel(plan)} from ${rangeCount} checked range${rangeCount === 1 ? '' : 's'}?\n\nGlyphs with mappings outside these ranges are kept. This modifies the font data in memory.`,
	);
	if (!ok) return;

	const candidate = new FontFlux(
		structuredClone(
			Object.fromEntries(
				Object.entries(fontData).filter(
					([key]) =>
						!key.startsWith('_collection') &&
						!['_originalBuffer', '_loadError'].includes(key),
				),
			),
		),
	);
	candidate.data.glyphs = candidate.glyphs.filter((glyph, index) => {
		const remaining = edits.get(index);
		if (!remaining) return true;
		if (!remaining.length) return false;
		glyph.unicode = remaining[0];
		if (remaining.length > 1) glyph.unicodes = remaining;
		else delete glyph.unicodes;
		return true;
	});
	if (candidate.data.kerning) {
		candidate.data.kerning = candidate.data.kerning.filter(
			(pair) => !removedNames.has(pair.left) && !removedNames.has(pair.right),
		);
	}
	const report = candidate.validate();
	if (!report.valid) {
		throw new Error(report.errors.map((issue) => issue.message).join('\n'));
	}
	const buffer = candidate.export({ format: 'sfnt' });
	await appContext?.refreshPreview?.(buffer);
	fontData.glyphs = candidate.glyphs;
	if (candidate.data.kerning) fontData.kerning = candidate.data.kerning;

	if (appContext) {
		appContext.markDirty();
		appContext.invalidateL1Cache();
	}
}

function hex(cp) {
	return cp.toString(16).toUpperCase().padStart(4, '0');
}
