import { kerningSummary } from '../preview-data.js';

/**
 * Overview tab — font identity, metrics, and stats.
 * Supports inline editing of identity strings and metric values.
 */
export const overviewTab = {
	id: 'overview',
	label: 'Overview',
	render,
};

// ── Weight / width label maps ───────────────────────────────────────────────
const WEIGHT_LABELS = {
	100: 'Thin',
	200: 'ExtraLight',
	300: 'Light',
	400: 'Regular',
	500: 'Medium',
	600: 'SemiBold',
	700: 'Bold',
	800: 'ExtraBold',
	900: 'Black',
};
const WIDTH_LABELS = {
	1: 'UltraCondensed',
	2: 'ExtraCondensed',
	3: 'Condensed',
	4: 'SemiCondensed',
	5: 'Normal',
	6: 'SemiExpanded',
	7: 'Expanded',
	8: 'ExtraExpanded',
	9: 'UltraExpanded',
};
const WIDTH_OPTIONS = Object.entries(WIDTH_LABELS).map(([v, l]) => ({
	value: Number(v),
	label: `${v} (${l})`,
}));

// ─────────────────────────────────────────────────────────────────────────────

function render(container, state, appContext) {
	const wrap = document.createElement('div');
	wrap.className = 'overview';

	wrap.appendChild(buildStatsSection(state));

	const hint = document.createElement('p');
	hint.className = 'overview-edit-hint';
	hint.textContent =
		'Select a value to edit. Enter saves, Escape cancels. Undo restores the last change on this face.';
	wrap.appendChild(hint);

	wrap.appendChild(buildIdentitySection(state.font, appContext.editMetadata));
	wrap.appendChild(buildMetricsSection(state.font.info, appContext.editMetadata));

	container.appendChild(wrap);
}

// ─── Stats ──────────────────────────────────────────────────────────────────

function buildStatsSection({ font, collection }) {
	const section = makeSection('At a Glance');

	const tableCount = font.tables ? Object.keys(font.tables).length : 0;
	const format = { truetype: 'TrueType', cff: 'CFF (PostScript)', cff2: 'CFF2 (PostScript)' }[font.format];
	const axesCount = font.axes?.length ?? 0;
	const { pairs, ruleCount } = kerningSummary(font.data);

	const stats = [
		{ value: font.glyphCount.toLocaleString(), label: 'Glyphs' },
		{ value: tableCount, label: 'Tables' },
		{ value: format, label: 'Outline Format' },
		{ value: axesCount > 0 ? `${axesCount} axes` : 'No', label: 'Variable' },
		{ value: pairs.length.toLocaleString(), label: 'Kerning: individual pairs' },
		{ value: ruleCount.toLocaleString(), label: 'Kerning: class rules' },
	];

	if (collection) {
		stats.push({
			value: collection.length,
			label: 'Fonts in Collection',
		});
	}

	const row = document.createElement('div');
	row.className = 'stats-row';
	for (const s of stats) {
		const card = document.createElement('div');
		card.className = 'stat-card';
		card.innerHTML = `
			<div class="stat-value">${s.value}</div>
			<div class="stat-label">${s.label}</div>
		`;
		row.appendChild(card);
	}
	section.appendChild(row);
	return section;
}

// ─── Identity ───────────────────────────────────────────────────────────────

function buildIdentitySection(font, editMetadata) {
	const section = makeSection('Font Identity');

	const fields = [
		{ label: 'Family Name', key: 'familyName' },
		{ label: 'Style Name', key: 'styleName' },
		{ label: 'Typographic Family', key: 'typographicFamily', nameID: 16, legacy: 'familyName' },
		{ label: 'Typographic Subfamily', key: 'typographicSubfamily', nameID: 17, legacy: 'styleName' },
		{ label: 'WWS Family', key: 'wwsFamily', nameID: 21 },
		{ label: 'WWS Subfamily', key: 'wwsSubfamily', nameID: 22 },
		{ label: 'Full Name', key: 'fullName' },
		{ label: 'PostScript Name', key: 'postScriptName', mono: true },
		{ label: 'Variations PostScript Name Prefix', key: 'variationsPostScriptNamePrefix', nameID: 25, mono: true },
		{ label: 'Version', key: 'version' },
		{ label: 'Unique ID', key: 'uniqueID', mono: true },
		{ label: 'Copyright', key: 'copyright' },
		{ label: 'Trademark', key: 'trademark' },
		{ label: 'Designer', key: 'designer' },
		{ label: 'Manufacturer', key: 'manufacturer' },
		{ label: 'Vendor URL', key: 'vendorURL' },
		{ label: 'Designer URL', key: 'designerURL' },
		{ label: 'Description', key: 'description' },
		{ label: 'License', key: 'license' },
		{ label: 'License URL', key: 'licenseURL' },
		{ label: 'Sample Text', key: 'sampleText' },
	];

	for (const field of fields) {
		if (field.nameID) field.stored = font.tables?.name?.names?.some((record) => record.nameID === field.nameID);
	}
	section.appendChild(buildEditableMetaGrid(fields, font.info, editMetadata));
	return section;
}

// ─── Metrics ────────────────────────────────────────────────────────────────

function buildMetricsSection(font, editMetadata) {
	const section = makeSection('Metrics');

	const fields = [
		{ label: 'Units per Em', key: 'unitsPerEm', type: 'number', min: 16, max: 16384, step: 1, mono: true },
		{ label: 'Ascender', key: 'ascender', type: 'number', mono: true },
		{ label: 'Descender', key: 'descender', type: 'number', mono: true },
		{ label: 'Line Gap', key: 'lineGap', type: 'number', mono: true },
		{
			label: 'Weight Class',
			key: 'weightClass',
			type: 'number',
			min: 1,
			max: 1000,
			step: 1,
			mono: true,
		},
		{
			label: 'Width Class',
			key: 'widthClass',
			type: 'enum',
			enumOptions: WIDTH_OPTIONS,
			mono: true,
		},
		{ label: 'Italic Angle', key: 'italicAngle', type: 'number', mono: true },
		{ label: 'Fixed Pitch', key: 'isFixedPitch', type: 'boolean' },
		{
			label: 'Underline Position',
			key: 'underlinePosition',
			type: 'number',
			mono: true,
		},
		{
			label: 'Underline Thickness',
			key: 'underlineThickness',
			type: 'number',
			mono: true,
		},
		{ label: 'Vendor ID', key: 'achVendID', type: 'string', mono: true },
		{ label: 'Created', key: 'created', type: 'string' },
		{ label: 'Modified', key: 'modified', type: 'string' },
	];

	section.appendChild(buildEditableMetaGrid(fields, font, editMetadata));
	return section;
}

// ─── Editable Meta Grid ─────────────────────────────────────────────────────

function buildEditableMetaGrid(fields, dataObj, onChange) {
	const WIDE_THRESHOLD = 60;
	const grid = document.createElement('div');
	grid.className = 'meta-grid';

	for (const field of fields) {
		const item = document.createElement('div');
		item.className = 'meta-item';

		const rawValue = dataObj[field.key];
		const displayStr = formatDisplayValue(rawValue, field);

		if (displayStr.length > WIDE_THRESHOLD) {
			item.classList.add('meta-item-wide');
		}

		const labelEl = document.createElement('div');
		labelEl.className = 'label';
		labelEl.textContent = field.label;

		const valueEl = document.createElement('div');
		valueEl.className = 'value editable';
		if (field.mono) valueEl.classList.add('mono');

		setDisplayMode(valueEl, rawValue, field);

		function edit() {
			if (valueEl.classList.contains('editing')) return;
			enterEditMode(valueEl, dataObj, field, (newValue) => {
				onChange(field.key, newValue);
				valueEl.classList.add('modified');
				setDisplayMode(valueEl, newValue, field);
				item.classList.toggle('meta-item-wide', valueEl.textContent.length > WIDE_THRESHOLD);
			});
		}
		valueEl.addEventListener('click', (event) => {
			if (event.target === valueEl) edit();
		});
		valueEl.addEventListener('keydown', (event) => {
			if (event.target !== valueEl || !['Enter', ' '].includes(event.key)) return;
			event.preventDefault();
			edit();
		});

		item.append(labelEl, valueEl);
		grid.appendChild(item);
	}

	return grid;
}

function formatDisplayValue(value, field) {
	if (value === undefined || value === null || value === '') return '';
	if (field.type === 'boolean') return value ? 'Yes' : 'No';
	if (field.key === 'weightClass' && WEIGHT_LABELS[value]) return `${value} (${WEIGHT_LABELS[value]})`;
	if (field.type === 'enum' && field.enumOptions) {
		const opt = field.enumOptions.find((o) => o.value === value);
		return opt ? opt.label : String(value);
	}
	if (field.key === 'italicAngle') return `${value}°`;
	return String(value);
}

function setDisplayMode(valueEl, value, field) {
	valueEl.classList.remove('editing');
	const str = formatDisplayValue(value, field);
	valueEl.tabIndex = 0;
	valueEl.setAttribute('role', 'button');
	valueEl.setAttribute('aria-label', `Edit ${field.label}: ${str || 'not set'}`);
	if (!str) {
		valueEl.classList.add('empty');
		valueEl.textContent = '-';
	} else {
		valueEl.classList.remove('empty');
		valueEl.textContent = str;
	}
}

function enterEditMode(valueEl, data, field, onCommit) {
	const currentValue = data[field.key];
	valueEl.classList.add('editing');
	valueEl.removeAttribute('role');
	valueEl.removeAttribute('aria-label');
	valueEl.removeAttribute('tabindex');
	valueEl.classList.remove('empty');
	valueEl.innerHTML = '';

	const type = field.type || 'string';

	const input = document.createElement(type === 'enum' ? 'select' : 'input');
	input.setAttribute('aria-label', field.label);
	if (type === 'boolean') {
		input.type = 'checkbox';
		input.checked = !!currentValue;
		input.className = 'edit-checkbox';
	} else if (type === 'enum') {
		input.className = 'edit-select';
		for (const opt of field.enumOptions) {
			const option = document.createElement('option');
			option.value = opt.value;
			option.textContent = opt.label;
			input.appendChild(option);
		}
		input.value = currentValue ?? '';
	} else {
		input.type = type === 'number' ? 'number' : 'text';
		input.className = 'edit-input';
		if (field.mono) input.classList.add('mono');
		if (type === 'number') {
			input.step = field.step ?? 'any';
			if (field.min !== undefined) input.min = field.min;
			if (field.max !== undefined) input.max = field.max;
		}
		input.value = currentValue ?? '';
	}

	valueEl.appendChild(input);
	const read = () => type === 'boolean' ? input.checked : input.value;
	const initial = read();
	let settled = false;

	function finish(cancel = false) {
		// Removing a focused control can synchronously fire blur.
		if (settled) return;
		settled = true;
		const raw = read();
		if (cancel || (raw === initial && input.validity.valid)) {
			setDisplayMode(valueEl, currentValue, field);
			return;
		}
		if (field.stored && !raw.trim()) {
			input.setCustomValidity('Stored name records can be replaced but not deleted here.');
		}
		if (field.legacy && raw && raw === data[field.legacy]) {
			input.setCustomValidity('A typographic name is only written when it differs from the legacy name.');
		}
		if (field.nameID === 25 && raw && !/^[A-Za-z0-9]+$/.test(raw)) {
			input.setCustomValidity('Use only ASCII letters and digits for this prefix.');
		}
		if (!input.validity.valid) {
			const message = input.validationMessage;
			setDisplayMode(valueEl, currentValue, field);
			const error = document.createElement('span');
			error.setAttribute('role', 'alert');
			error.textContent = ` ${message} Value unchanged.`;
			valueEl.appendChild(error);
			return;
		}
		const value = raw === '' ? undefined : type === 'number' || type === 'enum' ? Number(raw) : raw;
		if (value === currentValue) setDisplayMode(valueEl, currentValue, field);
		else onCommit(value);
	}

	input.addEventListener('keydown', (e) => {
		if (e.key === 'Enter' || e.key === 'Escape') {
			e.preventDefault();
			finish(e.key === 'Escape');
			valueEl.focus();
		}
	});
	input.addEventListener('blur', () => finish());
	if (type === 'boolean' || type === 'enum') input.addEventListener('change', () => finish());
	input.focus();
	if (type === 'string' || type === 'number') input.select();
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
