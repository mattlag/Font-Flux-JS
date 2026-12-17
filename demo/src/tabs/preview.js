/**
 * Preview tab — live text preview and glyph outline grid.
 */
import { createGlyphTile, drawGlyphTile } from '../components/glyph-tile.js';
import { filterGlyphs, kerningSummary, previewGlyph } from '../preview-data.js';
import { formatUnicodeLabel, glyphCodePoints } from '../unicode-label.js';
import { getUnicodeName } from '../unicode_definitions/index.js';

export const previewTab = {
	id: 'preview',
	label: 'Preview',
	render,
};

function render(container, font) {
	const wrap = document.createElement('div');
	wrap.className = 'overview preview-tab';

	const tabList = document.createElement('div');
	tabList.className = 'preview-subtabs';
	tabList.setAttribute('role', 'tablist');
	tabList.setAttribute('aria-label', 'Preview type');

	const content = document.createElement('div');
	content.className = 'preview-subtab-content';

	const tabs = [
		{
			id: 'characters',
			label: 'Characters',
			render: () => [buildPreviewSection(font.data), buildGlyphSample(font)],
		},
		{
			id: 'ligatures',
			label: 'Ligatures',
			render: () => [buildLigaturePreview(font)],
		},
		{
			id: 'kerning',
			label: 'Kerning',
			render: () => [buildKerningPreview(font)],
		},
	];

	const buttons = new Map();
	function selectTab(id) {
		content.replaceChildren();
		for (const tab of tabs) {
			const active = tab.id === id;
			const button = buttons.get(tab.id);
			button.classList.toggle('active', active);
			button.setAttribute('aria-selected', String(active));
			button.tabIndex = active ? 0 : -1;
			if (active) content.append(...tab.render());
		}
	}

	for (const tab of tabs) {
		const button = document.createElement('button');
		button.className = 'preview-subtab';
		button.type = 'button';
		button.id = `preview-tab-${tab.id}`;
		button.setAttribute('role', 'tab');
		button.setAttribute('aria-controls', 'preview-subtab-panel');
		button.textContent = tab.label;
		button.addEventListener('click', () => selectTab(tab.id));
		tabList.appendChild(button);
		buttons.set(tab.id, button);
	}

	content.id = 'preview-subtab-panel';
	content.setAttribute('role', 'tabpanel');
	wrap.append(tabList, content);
	selectTab('characters');

	container.appendChild(wrap);
}

// ─── Live Preview ───────────────────────────────────────────────────────────

function buildPreviewSection(fontData) {
	const section = makeSection('Text Preview');
	const area = document.createElement('div');
	area.className = 'preview-area';

	// Controls
	const controls = document.createElement('div');
	controls.className = 'preview-controls';

	const label = document.createElement('label');
	label.textContent = 'Size';

	const slider = document.createElement('input');
	slider.type = 'range';
	slider.min = '12';
	slider.max = '120';
	slider.value = '48';

	const sizeDisplay = document.createElement('span');
	sizeDisplay.className = 'size-display';
	sizeDisplay.textContent = '48px';

	controls.append(label, slider, sizeDisplay);

	// Editable preview text
	const input = document.createElement('input');
	input.className = 'preview-text-input';
	input.type = 'text';
	input.value =
		fontData.font?.sampleText || 'The quick brown fox jumps over the lazy dog';
	input.placeholder = 'Type preview text…';

	// Preview output
	const preview = document.createElement('div');
	preview.className = 'preview-text';
	preview.style.fontFamily = "'DemoLoadedFont', sans-serif";
	preview.textContent = input.value;

	slider.addEventListener('input', () => {
		const size = slider.value;
		sizeDisplay.textContent = `${size}px`;
		preview.style.fontSize = `${size}px`;
	});

	input.addEventListener('input', () => {
		preview.textContent = input.value;
	});

	area.append(controls, input, preview);
	section.appendChild(area);
	return section;
}

// ─── Glyph Outlines Grid ───────────────────────────────────────────────────

function buildGlyphSample(font) {
	const { glyphs, data: fontData, format } = font;
	const isCFF2 = format === 'cff2';
	const section = makeSection('Glyph Outlines');
	const heading = section.querySelector('h2');
	heading.setAttribute('aria-live', 'polite');
	const controls = document.createElement('div');
	controls.className = 'preview-filters';
	const search = document.createElement('input');
	search.type = 'search';
	search.placeholder = 'Name, character or U+0041';
	search.setAttribute('aria-label', 'Search glyphs');
	const filter = document.createElement('select');
	filter.setAttribute('aria-label', 'Filter glyphs');
	filter.add(new Option('All glyphs', 'all'));
	if (!isCFF2) {
		filter.add(new Option('Simple outlines', 'simple'));
		filter.add(new Option('Composite outlines', 'composite'));
		filter.add(new Option('Empty outlines', 'empty'));
	}
	filter.add(new Option('Unencoded', 'unencoded'));
	filter.add(new Option('Multiple mappings', 'aliases'));
	controls.append(search, filter);
	section.appendChild(controls);
	if (isCFF2) section.appendChild(makeEmptyMessage(
		'CFF2 outlines are stored as variable CharStrings. Select a glyph to inspect its data; the grid does not draw CFF2 outlines.',
	));
	const detailPanel = makeDetailPanel(section);
	const grid = document.createElement('div');
	grid.className = 'glyph-grid';
	const paging = document.createElement('div');
	paging.className = 'glyph-paging';
	const empty = makeEmptyMessage('No matching glyphs.');
	section.append(empty, grid, paging);

	function renderCell(source) {
		const glyph = previewGlyph(font, source);
		const cell = document.createElement('button');
		cell.type = 'button';
		cell.className = 'glyph-cell';
		if (glyph.contours?.length) {
			cell.appendChild(createGlyphTile({ glyph, fontData }));
		} else {
			const placeholder = document.createElement('span');
			placeholder.className = 'glyph-placeholder';
			placeholder.textContent = glyph.previewError ? 'Error' : isCFF2 ? 'CFF2' : 'Empty';
			cell.appendChild(placeholder);
		}
		const codes = glyphCodePoints(glyph).map(formatUnicodeLabel);
		const label = document.createElement('span');
		label.className = 'glyph-label';
		label.textContent = glyph.name || codes[0] || '-';
		cell.title = [glyph.name, ...codes, glyph.previewError].filter(Boolean).join(' · ');
		cell.appendChild(label);
		cell.addEventListener('click', () => {
			showGlyphDetail(detailPanel, glyph, fontData, format, glyphs.indexOf(source));
		});
		return cell;
	}

	function refresh() {
		const matches = filterGlyphs(glyphs, search.value, filter.value, isCFF2);
		heading.textContent = `Glyph Outlines (${matches.length} of ${glyphs.length})`;
		empty.hidden = matches.length !== 0;
		buildPagedGrid(matches, grid, paging, renderCell, detailPanel);
	}

	search.addEventListener('input', refresh);
	filter.addEventListener('change', refresh);
	refresh();
	return section;
}

// ─── Glyph Detail Panel ─────────────────────────────────────────────────────

function showGlyphDetail(panel, glyph, fontData, format, index) {
	const layout = openDetailPanel(panel);

	// --- Left: large preview ---
	const canvasWrap = document.createElement('div');
	canvasWrap.className = 'glyph-detail-canvas-wrap';
	const canvas = document.createElement('canvas');
	let showBounds = false;
	drawGlyphTile(canvas, { glyph, fontData, size: 256, showBounds });
	canvasWrap.appendChild(canvas);

	const boundsToggle = document.createElement('label');
	boundsToggle.className = 'glyph-detail-bounds-toggle';
	const boundsCheckbox = document.createElement('input');
	boundsCheckbox.type = 'checkbox';
	boundsCheckbox.checked = showBounds;
	boundsCheckbox.addEventListener('change', () => {
		showBounds = boundsCheckbox.checked;
		drawGlyphTile(canvas, { glyph, fontData, size: 256, showBounds });
	});
	const boundsLabel = document.createTextNode(' Show glyph bounds');
	boundsToggle.append(boundsCheckbox, boundsLabel);
	canvasWrap.appendChild(boundsToggle);

	if (glyph.contours?.length) layout.appendChild(canvasWrap);

	// --- Right: data ---
	const data = document.createElement('div');
	data.className = 'glyph-detail-data';

	// Identity
	const name = glyph.name || '(unnamed)';
	const [primary, ...aliases] = glyphCodePoints(glyph);

	const title = document.createElement('h3');
	title.className = 'glyph-detail-title';
	title.textContent = name;
	data.appendChild(title);
	if (primary != null) {
		const uniSpan = document.createElement('span');
		uniSpan.className = 'glyph-detail-unicode';
		uniSpan.textContent = ` U+${primary.toString(16).toUpperCase().padStart(4, '0')} "${String.fromCodePoint(primary)}"`;
		title.appendChild(uniSpan);
		const unicodeName = document.createElement('p');
		unicodeName.className = 'glyph-detail-unicode-name';
		unicodeName.textContent = `Unicode name: ${getUnicodeName(primary) ?? 'No standard Unicode name'}`;
		data.appendChild(unicodeName);
	}
	if (aliases.length) {
		const mappings = document.createElement('p');
		mappings.className = 'glyph-detail-unicode-name';
		mappings.textContent = `Aliases: ${aliases.map(formatUnicodeLabel).join(' · ')}`;
		data.appendChild(mappings);
	}
	if (glyph.previewError) data.appendChild(makeEmptyMessage(`Cannot draw composite: ${glyph.previewError}`));

	// Metrics
	const metrics = [['Glyph index', index]];
	if (glyph.advanceWidth != null)
		metrics.push(['Advance Width', glyph.advanceWidth]);
	if (glyph.leftSideBearing != null)
		metrics.push(['Left Side Bearing', glyph.leftSideBearing]);
	if (glyph.advanceHeight != null)
		metrics.push(['Advance Height', glyph.advanceHeight]);
	if (glyph.topSideBearing != null)
		metrics.push(['Top Side Bearing', glyph.topSideBearing]);

	// Outline info
	if (glyph.components?.length) {
		metrics.push(['Components', glyph.components.map((component) =>
			fontData.glyphs[component.glyphIndex]?.name ?? component.glyphName ?? `GID ${component.glyphIndex}`,
		).join(', ')]);
	}
	metrics.push(['Outline Format', format === 'cff2' ? 'CFF2 (not projected)'
		: glyph.components?.length ? 'TrueType (Composite)'
		: !glyph.contours?.length ? 'Empty'
		: glyph.contours[0][0]?.type ? 'CFF (Cubic Bézier)' : 'TrueType (Quadratic)']);
	if (glyph.contours?.length) {
		metrics.push(['Contours', glyph.contours.length]);
		metrics.push(['Points / Commands', glyph.contours.reduce((count, contour) => count + contour.length, 0)]);
	}
	data.appendChild(makeMetricGrid(metrics));

	// CFF Disassembly
	if (glyph.charStringDisassembly) {
		const section = document.createElement('div');
		section.className = 'glyph-detail-section';
		const h4 = document.createElement('h4');
		h4.textContent = 'CharString Disassembly';
		section.appendChild(h4);
		const pre = document.createElement('pre');
		pre.className = 'glyph-detail-code';
		pre.textContent = glyph.charStringDisassembly;
		section.appendChild(pre);
		data.appendChild(section);
	}

	// Contour path data
	if (glyph.contours && glyph.contours.length > 0) {
		const section = document.createElement('div');
		section.className = 'glyph-detail-section';
		const h4 = document.createElement('h4');
		h4.textContent = glyph.components?.length ? 'Resolved Contour Data' : 'Contour Data';
		section.appendChild(h4);
		const pre = document.createElement('pre');
		pre.className = 'glyph-detail-code';
		pre.textContent = formatContours(glyph.contours);
		section.appendChild(pre);
		data.appendChild(section);
	}

	// Raw charString bytes (collapsed by default)
	const bytes = glyph.charString ?? fontData.tables?.CFF2?.charStrings?.[index];
	if (bytes) {
		const section = document.createElement('div');
		section.className = 'glyph-detail-section';
		const toggle = document.createElement('h4');
		toggle.className = 'glyph-detail-toggle';
		toggle.textContent = '▶ Raw CharString Bytes';
		const pre = document.createElement('pre');
		pre.className = 'glyph-detail-code glyph-detail-collapsed';
		pre.textContent = formatBytes(bytes);
		toggle.addEventListener('click', () => {
			const collapsed = pre.classList.toggle('glyph-detail-collapsed');
			toggle.textContent = (collapsed ? '▶' : '▼') + ' Raw CharString Bytes';
		});
		section.append(toggle, pre);
		data.appendChild(section);
	}

	layout.appendChild(data);
	panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

// ─── Ligatures ──────────────────────────────────────────────────────────────

function buildLigaturePreview(font) {
	const fontData = font.data;
	const ligatures = (fontData.substitutions || []).filter(
		(substitution) => substitution.type === 'ligature',
	);
	const section = makeSection(`Ligatures (${ligatures.length})`);
	if (ligatures.length === 0) {
		section.appendChild(
			makeEmptyMessage('No ligature substitutions are defined in this font.'),
		);
		return section;
	}

	const detailPanel = makeDetailPanel(section);
	const grid = document.createElement('div');
	grid.className = 'glyph-grid preview-rule-grid';
	const paging = document.createElement('div');
	paging.className = 'glyph-paging';
	section.append(grid, paging);

	buildPagedGrid(ligatures, grid, paging, (ligature) => {
		const resultGlyph = previewGlyph(font, font.getGlyph(ligature.ligature));
		const cell = makeRuleCell();
		if (resultGlyph?.contours?.length) {
			cell.appendChild(createGlyphTile({ glyph: resultGlyph, fontData, size: 64 }));
		} else if (resultGlyph?.previewError) {
			cell.appendChild(makeEmptyMessage(resultGlyph.previewError));
		} else {
			cell.appendChild(
				makeFontSpecimen(glyphNamesToText(ligature.components, font)),
			);
		}
		cell.appendChild(
			makeRuleLabel(
				`${ligature.components.join(' + ')} → ${ligature.ligature}`,
			),
		);
		cell.addEventListener('click', () => showLigatureDetail(detailPanel, ligature, resultGlyph, font));
		return cell;
	}, detailPanel);
	return section;
}

function showLigatureDetail(panel, ligature, resultGlyph, font) {
	const layout = openDetailPanel(panel);
	const preview = document.createElement('div');
	preview.className = 'glyph-detail-canvas-wrap rule-detail-preview';
	if (resultGlyph?.contours?.length) {
		const canvas = document.createElement('canvas');
		drawGlyphTile(canvas, {
			glyph: resultGlyph,
			fontData: font.data,
			size: 224,
			showBounds: true,
		});
		preview.appendChild(canvas);
	} else if (resultGlyph?.previewError) {
		preview.appendChild(makeEmptyMessage(resultGlyph.previewError));
	} else {
		preview.appendChild(
			makeFontSpecimen(
				glyphNamesToText(ligature.components, font),
				true,
			),
		);
	}
	layout.appendChild(preview);

	const data = document.createElement('div');
	data.className = 'glyph-detail-data';
	const title = document.createElement('h3');
	title.className = 'glyph-detail-title';
	title.textContent = `${ligature.components.join(' + ')} → ${ligature.ligature}`;
	data.append(
		title,
		makeMetricGrid([
			['Feature', ligature.feature || '-'],
			['Script', ligature.script || '-'],
			['Language', ligature.language || 'Default'],
			['Components', ligature.components.length],
			['Result glyph', ligature.ligature],
		]),
	);
	layout.appendChild(data);
}

// ─── Kerning ────────────────────────────────────────────────────────────────

function buildKerningPreview(font) {
	const { pairs, groups, ruleCount } = kerningSummary(font.data);
	const section = makeSection('Kerning');
	if (!pairs.length && !ruleCount) {
		section.appendChild(
			makeEmptyMessage('No kerning pairs are defined in this font.'),
		);
		return section;
	}

	const controls = document.createElement('div');
	controls.className = 'preview-filters';
	const source = document.createElement('select');
	source.setAttribute('aria-label', 'Kerning source');
	source.add(new Option(`Individual pairs (${pairs.length.toLocaleString()})`, 'pair'));
	source.add(new Option(`Class rules (${ruleCount.toLocaleString()})`, 'class'));
	source.options[0].disabled = !pairs.length;
	source.options[1].disabled = !ruleCount;
	source.value = pairs.length ? 'pair' : 'class';
	controls.appendChild(source);
	section.appendChild(controls);
	const detailPanel = makeDetailPanel(section);
	const grid = document.createElement('div');
	grid.className = 'glyph-grid preview-rule-grid kerning-grid';
	const paging = document.createElement('div');
	paging.className = 'glyph-paging';
	section.append(grid, paging);

	function renderCell(entry) {
		const cell = makeRuleCell();
		const left = entry.leftMembers ? entry.leftMembers[0] : entry.left;
		const right = entry.rightMembers ? entry.rightMembers[0] : entry.right;
		const text = glyphNamesToText([left, right], font);
		const effective = left == null || right == null ? undefined : font.getKerning(left, right);
		cell.append(
			makeFontSpecimen(text),
			makeRuleLabel(`${entry.left} · ${entry.right}`),
			makeAdjustmentLabel(effective),
		);
		if (effective !== entry.value)
			cell.appendChild(makeRuleLabel(`${entry.leftMembers ? 'Class' : 'Declared'}: ${entry.value}`));
		cell.addEventListener('click', () =>
			showKerningDetail(detailPanel, entry, text, left, right, effective),
		);
		return cell;
	}

	function refresh() {
		const items = source.value === 'class' ? collectClassRules(groups) : pairs;
		buildPagedGrid(items, grid, paging, renderCell, detailPanel);
	}
	source.addEventListener('change', refresh);
	refresh();
	return section;
}

function collectClassRules(groups) {
	const entries = [];
	for (const group of groups) {
		for (const pair of group.pairs || []) {
			entries.push({
				...pair,
				leftMembers: resolveKerningSide(pair.left, group.leftClasses),
				rightMembers: resolveKerningSide(pair.right, group.rightClasses),
			});
		}
	}
	return entries;
}

function resolveKerningSide(reference, classes = {}) {
	if (typeof reference !== 'string' || !reference.startsWith('@')) return [reference];
	return classes[reference.slice(1)] ?? [];
}

function showKerningDetail(panel, entry, text, left, right, effective) {
	const layout = openDetailPanel(panel);
	const preview = document.createElement('div');
	preview.className = 'glyph-detail-canvas-wrap kerning-detail-preview';
	const unkerned = makeFontSpecimen(text, true);
	unkerned.style.fontKerning = 'none';
	unkerned.dataset.label = 'Unkerned';
	const kerned = makeFontSpecimen(text, true);
	kerned.style.fontKerning = 'normal';
	kerned.dataset.label = 'Kerned';
	if (text) preview.append(unkerned, kerned);
	else preview.appendChild(makeEmptyMessage('This pair has no complete Unicode text sample.'));
	layout.appendChild(preview);

	const data = document.createElement('div');
	data.className = 'glyph-detail-data';
	const title = document.createElement('h3');
	title.className = 'glyph-detail-title';
	title.textContent = `${entry.left} · ${entry.right}`;
	const metrics = [
		[entry.leftMembers ? 'Class rule' : 'Individual pair', `${entry.value} font units`],
		['Effective pair', effective == null ? 'Unavailable' : `${effective} font units`],
		['Preview glyphs', `${left ?? '-'} + ${right ?? '-'}`],
	];
	if (entry.leftMembers)
		metrics.push(['Left class members', entry.leftMembers.join(', ') || '-']);
	if (entry.rightMembers)
		metrics.push(['Right class members', entry.rightMembers.join(', ') || '-']);
	data.append(title, makeMetricGrid(metrics));
	layout.appendChild(data);
}

// ─── Shared Preview Helpers ─────────────────────────────────────────────────

function buildPagedGrid(items, grid, paging, renderCell, detailPanel) {
	const pageSize = 100;
	let currentPage = 0;
	const totalPages = Math.ceil(items.length / pageSize);
	function renderPage() {
		detailPanel.hidden = true;
		detailPanel.replaceChildren();
		grid.replaceChildren();
		const start = currentPage * pageSize;
		for (const item of items.slice(start, start + pageSize))
			grid.appendChild(renderCell(item));
		paging.replaceChildren();
		if (totalPages <= 1) return;
		const previous = makePageButton('← Prev', currentPage === 0, () => {
			currentPage--;
			renderPage();
			grid.scrollIntoView({ behavior: 'smooth', block: 'start' });
		});
		const info = document.createElement('span');
		info.className = 'glyph-page-info';
		info.textContent = `Page ${currentPage + 1} of ${totalPages}`;
		const next = makePageButton(
			'Next →',
			currentPage === totalPages - 1,
			() => {
				currentPage++;
				renderPage();
				grid.scrollIntoView({ behavior: 'smooth', block: 'start' });
			},
		);
		paging.append(previous, info, next);
	}
	renderPage();
}

function makePageButton(label, disabled, onClick) {
	const button = document.createElement('button');
	button.className = 'glyph-page-btn';
	button.type = 'button';
	button.textContent = label;
	button.disabled = disabled;
	button.addEventListener('click', onClick);
	return button;
}

function makeRuleCell() {
	const cell = document.createElement('button');
	cell.type = 'button';
	cell.className = 'glyph-cell preview-rule-cell';
	return cell;
}

function makeFontSpecimen(text, large = false) {
	const specimen = document.createElement('div');
	specimen.className = `rule-specimen${large ? ' rule-specimen-large' : ''}`;
	specimen.style.fontFamily = "'DemoLoadedFont', sans-serif";
	specimen.textContent = text || '-';
	return specimen;
}

function makeRuleLabel(text) {
	const label = document.createElement('div');
	label.className = 'glyph-label rule-label';
	label.textContent = text;
	label.title = text;
	return label;
}

function makeAdjustmentLabel(value) {
	const label = document.createElement('span');
	label.className = 'kerning-value';
	if (value) label.classList.add(value < 0 ? 'negative' : 'positive');
	label.textContent = value == null ? 'Unavailable' : value > 0 ? `+${value}` : String(value);
	return label;
}

function glyphNamesToText(names, font) {
	let text = '';
	for (const name of names) {
		const glyph = font.getGlyph(name);
		const point = glyph && glyphCodePoints(glyph)[0];
		if (point == null) return '';
		text += String.fromCodePoint(point);
	}
	return text;
}

function makeEmptyMessage(text) {
	const message = document.createElement('p');
	message.className = 'preview-empty';
	message.textContent = text;
	return message;
}

function makeDetailPanel(section) {
	const panel = document.createElement('div');
	panel.className = 'glyph-detail-panel';
	panel.hidden = true;
	section.appendChild(panel);
	return panel;
}

function openDetailPanel(panel) {
	panel.hidden = false;
	panel.replaceChildren();
	const close = document.createElement('button');
	close.className = 'glyph-detail-close';
	close.type = 'button';
	close.textContent = '×';
	close.title = 'Close';
	close.setAttribute('aria-label', 'Close details');
	close.addEventListener('click', () => {
		panel.hidden = true;
	});
	const layout = document.createElement('div');
	layout.className = 'glyph-detail-layout';
	panel.append(close, layout);
	panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
	return layout;
}

function makeMetricGrid(metrics) {
	const grid = document.createElement('div');
	grid.className = 'glyph-detail-metrics';
	for (const [label, value] of metrics) {
		const row = document.createElement('div');
		row.className = 'glyph-detail-metric';
		const key = document.createElement('span');
		key.className = 'gdm-label';
		key.textContent = label;
		const content = document.createElement('span');
		content.className = 'gdm-value';
		content.textContent = String(value);
		row.append(key, content);
		grid.appendChild(row);
	}
	return grid;
}

function formatContours(contours) {
	const lines = [];
	for (let i = 0; i < contours.length; i++) {
		lines.push(`Contour ${i}:`);
		for (const pt of contours[i]) {
			if (pt.type) {
				// CFF command format
				switch (pt.type) {
					case 'M':
						lines.push(`  M ${pt.x} ${pt.y}`);
						break;
					case 'L':
						lines.push(`  L ${pt.x} ${pt.y}`);
						break;
					case 'C':
						lines.push(
							`  C ${pt.x1} ${pt.y1}  ${pt.x2} ${pt.y2}  ${pt.x} ${pt.y}`,
						);
						break;
				}
			} else {
				// TrueType point format
				lines.push(`  ${pt.onCurve ? 'on' : 'off'}  ${pt.x} ${pt.y}`);
			}
		}
	}
	return lines.join('\n');
}

function formatBytes(bytes) {
	const rows = [];
	for (let i = 0; i < bytes.length; i += 16) {
		const chunk = Array.from(bytes.slice(i, i + 16));
		const hex = chunk.map((b) => b.toString(16).padStart(2, '0')).join(' ');
		rows.push(`${i.toString(16).padStart(4, '0')}  ${hex}`);
	}
	return rows.join('\n');
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function makeSection(title) {
	const section = document.createElement('section');
	section.className = 'overview-section';
	const h2 = document.createElement('h2');
	h2.textContent = title;
	section.appendChild(h2);
	return section;
}
