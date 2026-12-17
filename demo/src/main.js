import { FontFlux, fontToJSON, initWoff2 } from 'font-flux-js';
import { createLoadingScreen } from './components/loading.js';
import { createSaveDialog } from './components/save-dialog.js';
import { createTabBar } from './components/tab-bar.js';
import { diagnoseTab } from './tabs/diagnose.js';
import { renderInfoTab } from './tabs/info.js';
import { overviewTab } from './tabs/overview.js';
import { previewTab } from './tabs/preview.js';
import { subsetTab } from './tabs/subset.js';
import { createTableTab } from './tabs/table-detail.js';

const app = document.getElementById('app');

let fontFaceURL = null;
let previewFontFace = null;
let currentDocument = null;
let currentPreviewBuffer = null;
let navigationVersion = 0;
let woff2Failure = null;
let badgeController = null;

function projectKey(font) {
	if (!font) return null;
	if (!font.tables?.['CFF ']) return font.toJSON(0);

	// Compare the actual programs, not their lazy, display-only disassembly.
	// Explicit overrides and restored JSON are data properties and stay in the key.
	const glyphs = font.glyphs.map((glyph) => {
		if (!Object.getOwnPropertyDescriptor(glyph, 'charStringDisassembly')?.get) return glyph;
		const copy = Object.create(null);
		for (const key of Object.keys(glyph)) {
			if (key !== 'charStringDisassembly') copy[key] = glyph[key];
		}
		return copy;
	});
	return fontToJSON({ ...font.data, glyphs }, 0);
}

// Native preservation belongs to the imported instance. Keep UI state and
// circular collection links out of the editable data sent to the worker.
function prepareFace(state, font, error) {
	const key = projectKey(font);
	Object.assign(state, {
		font, originalKey: key, binaryKey: key,
		loadError: error, originalError: error,
		displayName: font?.info?.fullName || font?.info?.familyName,
	});
}

function openFace(state) {
	if (state.font !== undefined) return;
	let font;
	try {
		font = FontFlux.open(state.originalBuffer, { faceIndex: state.faceIndex });
	} catch (error) {
		prepareFace(state, null, error);
		return;
	}
	prepareFace(state, font);
}

function prepareDocument(fileName, buffer, error) {
	const originalBuffer = typeof buffer === 'string' ? null : buffer;
	// Read only the bounded face count for navigation. FontFlux checks each
	// selected offset and decodes the face, including recovery from bad peers.
	const view = originalBuffer && new DataView(originalBuffer);
	const count = view?.byteLength >= 12 && view.getUint32(0) === 0x74746366 ? view.getUint32(8) : 0;
	const lazy = !error && count > 0 && count <= 64 && 12 + count * 4 <= view.byteLength;
	const instances = lazy || error ? null : FontFlux.openAll(buffer);
	const faces = Array.from({ length: lazy ? count : instances?.length ?? 1 }, (_, faceIndex) => ({
		fileName, faceIndex, originalBuffer, binary: originalBuffer,
		dirty: false, revision: 0, undo: null,
	}));
	for (const face of faces) {
		if (lazy || faces.length > 1) face.collection = faces;
		if (!lazy) prepareFace(face, instances?.[face.faceIndex] ?? null, error);
	}
	if (lazy) {
		for (const face of faces) {
			openFace(face);
			if (face.font) return face;
		}
	}
	return faces[0];
}

function showLoadingScreen() {
	badgeController?.abort();
	currentDocument = null;
	clearFontPreview();

	app.className = '';
	app.innerHTML = '';
	const screen = createLoadingScreen(app, onFontLoaded);
	if (woff2Failure) screen.showError(`WOFF2 initialization failed: ${woff2Failure.message}. Other formats remain available; WOFF2 operations may be unavailable.`);

	async function onFontLoaded(buffer, fileName) {
		try {
			const first = prepareDocument(fileName, buffer);
			if (first.font) {
				try {
					const preview = first.collection || !first.originalBuffer ? first.font.export({ format: 'sfnt' }) : buffer;
					injectFontFace(preview, fileName.replace(/\.json$/i, '.otf'));
				} catch (previewError) {
					console.warn('Font imported without a browser preview:', previewError);
				}
			}
			showApp(first, { initialTab: first.font ? 'overview' : 'diagnose' });
		} catch (err) {
			console.error('Import error:', err);
			if (typeof buffer === 'string') {
				screen.showError(`Failed to parse JSON font: ${err.message}`);
				return;
			}
			// Binary font failed to fully parse. Switch into the regular
			// tabs UI but in "diagnose-only" mode, landing on the Diagnose
			// tab so the user immediately sees what went wrong.
			showApp(prepareDocument(fileName, buffer, err), { initialTab: 'diagnose' });
		}
	}
}

function clearFontPreview(retainFace = null) {
	const prev = document.getElementById('demo-font-face');
	if (prev) prev.remove();
	if (fontFaceURL) URL.revokeObjectURL(fontFaceURL);
	fontFaceURL = null;
	if (previewFontFace && previewFontFace !== retainFace) document.fonts.delete(previewFontFace);
	previewFontFace = null;
	currentPreviewBuffer = null;
}

async function refreshFontPreview(buffer, expectedDocument) {
	const expectedNavigation = navigationVersion;
	const nextPreview = buffer.slice(0);
	const replacement = new FontFace('DemoLoadedFont', buffer);
	await replacement.load();
	if (currentDocument !== expectedDocument || navigationVersion !== expectedNavigation) {
		throw new Error('The active font changed while loading the preview');
	}
	document.fonts.add(replacement);
	clearFontPreview(replacement);
	previewFontFace = replacement;
	currentPreviewBuffer = nextPreview;
}

function prepareCSSPreview(buffer, fileName) {
	// Determine MIME by extension
	const ext = fileName.split('.').pop().toLowerCase();
	const mimeMap = {
		ttf: 'font/ttf',
		otf: 'font/otf',
		woff: 'font/woff',
		ttc: 'font/collection',
		otc: 'font/collection',
	};
	const mime = mimeMap[ext] || 'font/ttf';

	const blob = new Blob([buffer], { type: mime });
	const url = URL.createObjectURL(blob);

	const style = document.createElement('style');
	style.media = 'not all';
	style.textContent = `
		@font-face {
			font-family: 'DemoLoadedFont';
			src: url('${url}');
		}
	`;
	try {
		document.head.appendChild(style);
	} catch (error) {
		URL.revokeObjectURL(url);
		throw error;
	}
	return { style, url };
}

function activateCSSPreview({ style, url }) {
	style.id = 'demo-font-face';
	style.media = 'all';
	fontFaceURL = url;
}

function injectFontFace(buffer, fileName) {
	const nextPreview = buffer.slice(0);
	const prepared = prepareCSSPreview(buffer, fileName);
	clearFontPreview();
	activateCSSPreview(prepared);
	currentPreviewBuffer = nextPreview;
}

function showApp(state, { initialTab = 'overview' } = {}) {
	badgeController?.abort();
	badgeController = null;
	const inspectionCache = FontFlux.createInspectionCache({ maxEntries: 2, maxBytes: 8 * 1024 * 1024 });
	const fontData = state.font?.data;
	const errorMode = !state.font;
	navigationVersion++;
	currentDocument = state;
	if (!state.originalPreview && !state.dirty && currentPreviewBuffer) {
		state.originalPreview = currentPreviewBuffer.slice(0);
		state.originalPreviewFace = previewFontFace;
		state.originalPreviewWasCSS = !!document.getElementById('demo-font-face');
	}
	app.className = 'app-loaded';
	app.innerHTML = '';

	// ── App context shared with tabs ──

	function markDirty() {
		badgeController?.abort();
		state.dirty = true;
		state.qualityReceipt = null;
		state.revision++;
		updateDocumentTools();
		updateQualitySummary(null);
		window.dispatchEvent(new Event('fontflux:project-change'));
	}

	// Ordinary edits keep the native instance. Save only the fields being
	// replaced, not a serialized copy of the glyphs, tables or collection.
	function previousProject(edits) {
		return {
			font: state.font, edits,
			dirty: state.dirty, loadError: state.loadError,
			preview: currentPreviewBuffer, previewFace: previewFontFace,
			previewWasCSS: !!document.getElementById('demo-font-face'),
			binary: state.binary, binaryKey: state.binaryKey,
			qualityReceipt: state.qualityReceipt,
		};
	}

	function invalidateL1Cache(key) {
		if (key) {
			delete l1Cache[key];
		} else {
			for (const k of Object.keys(l1Cache)) delete l1Cache[k];
		}
		// Re-render active tab
		if (activeL1) {
			const prev = activeL1;
			activeL1 = null;
			setL1Active(prev);
		}
	}

	function capture() {
		const key = projectKey(state.font);
		return {
			state, revision: state.revision, navigation: navigationVersion, key,
			receipt: state.binaryKey === key ? state.qualityReceipt : null,
		};
	}

	function isActive(token) {
		return token?.state === state && currentDocument === state && state.revision === token.revision
			&& navigationVersion === token.navigation;
	}

	function isCurrent(token) {
		return isActive(token) && projectKey(state.font) === token.key;
	}

	function matchesBinary(key) {
		if (!state.binary || state.binaryKey !== key) return false;
		return !state.collection || new DataView(state.binary).getUint32(0) !== 0x74746366 ||
			state.collection.every((other) => other === state || (other.binary === state.binary &&
				(other.font === undefined || other.binaryKey === projectKey(other.font))));
	}

	let diagnoseLeave = null;
	let inspectionFace = '';

	async function installProject(next, buffer, token, restore = null, isAllowed = () => true, binary = buffer, receipt = null) {
		// Prepare everything before changing either live data or the visible face.
		// Undo restores the previous preview resource, including an original
		// CSS fallback for damaged fonts; it must not require repairing it first.
		const replacement = restore ? restore.previewFace
			: buffer ? new FontFace('DemoLoadedFont', buffer) : null;
		const nextBinary = restore ? restore.binary : binary.slice(0);
		const nextPreview = buffer?.slice(0) ?? null;
		const nextBinaryKey = restore ? restore.binaryKey : projectKey(next);
		const collection = !restore && binary.byteLength >= 4 && new DataView(binary).getUint32(0) === 0x74746366;
		if (replacement && !restore) await replacement.load();
		if (!isCurrent(token) || !isAllowed() || (collection && !matchesBinary(token.key)))
			throw new Error('The project, active view, or decision changed; candidate is stale');
		const previous = restore ? null : {
			...previousProject(),
			qualityReceipt: token.receipt,
			collectionBinaries: (state.collection ?? []).map((member) => member.binary),
		};
		const cssPreview = !replacement && restore?.previewWasCSS && buffer
			? prepareCSSPreview(buffer, state.fileName) : null;
		if (replacement) document.fonts.add(replacement);
		diagnoseLeave?.();
		if (restore?.edits) Object.assign(next.data, restore.edits);
		state.font = next;
		state.dirty = restore ? restore.dirty : true;
		state.loadError = restore?.loadError;
		state.revision++;
		state.binary = nextBinary;
		state.binaryKey = nextBinaryKey;
		state.qualityReceipt = restore ? restore.qualityReceipt ?? null : receipt;
		state.undo = previous;
		for (const member of state.collection ?? []) {
			if (member === state || restore?.edits) continue;
			// Collection repairs append only the selected face. Peer content
			// keys stay valid even if a peer was first opened after the commit.
			const binary = restore?.collectionBinaries?.[member.faceIndex] ?? (collection ? state.binary : member.binary);
			if (binary === member.binary) continue;
			member.binary = binary;
			member.qualityReceipt = null;
			if (member.undo?.edits) {
				member.undo.binary = binary;
				member.undo.qualityReceipt = null;
			} else member.undo = null;
		}
		clearFontPreview(replacement);
		if (replacement) {
			previewFontFace = replacement;
		} else if (cssPreview) {
			activateCSSPreview(cssPreview);
		}
		currentPreviewBuffer = nextPreview;
		window.dispatchEvent(new Event('fontflux:project-change'));
		const initialTab = next ? activeL1 : 'diagnose';
		showApp(state, { initialTab });
		app.querySelector(initialTab === 'diagnose' ? '#dx-tab-current' : '.l1-tab.active')?.focus();
	}

	const appContext = {
		markDirty,
		editMetadata(key, value) {
			state.undo = previousProject({ font: { ...fontData.font } });
			fontData.font[key] = value;
			delete l1Cache.preview;
			markDirty();
		},
		updateQualitySummary,
		invalidateL1Cache,
		async refreshPreview(buffer) {
			const edits = { glyphs: fontData.glyphs };
			if (fontData.kerning) edits.kerning = fontData.kerning;
			const previous = previousProject(edits);
			await refreshFontPreview(buffer, state);
			state.undo = previous;
		},
		capture,
		isActive,
		isCurrent,
		inspectionCache,
		repairInput: (token) => matchesBinary(token.key) ? state.binary.slice(0) : null,
		canUndo: () => !!state.undo,
		onDiagnoseLeave: (handler) => { diagnoseLeave = handler; },
		get inspectionFace() { return inspectionFace; },
		commit: async (buffer, token, isAllowed, scope = {}) => {
			if (!isCurrent(token)) throw new Error('Candidate is stale');
			const collection = scope.format === 'collection';
			if (collection && scope.faceIndex !== state.faceIndex)
				throw new Error('The repaired collection face is not the active project face.');
			const font = FontFlux.open(buffer, collection ? { faceIndex: scope.faceIndex } : {});
			let preview = buffer;
			if (collection) {
				const checked = await font.preflightAsync({ format: 'sfnt' });
				if (checked.state !== 'verified') throw new Error(checked.error);
				preview = checked.buffer;
			}
			await installProject(font, preview, token, null, isAllowed, buffer, scope.receipt);
		},
		undo: async () => {
			const previous = state.undo;
			if (!previous) throw new Error('No undo step is available');
			await installProject(previous.font, previous.preview, capture(), previous);
		},
		revert: async () => {
			const font = state.originalError ? null : state.originalBuffer
				? FontFlux.open(state.originalBuffer, { faceIndex: state.faceIndex })
				: FontFlux.fromJSON(state.originalKey);
			const original = {
				dirty: false, loadError: state.originalError,
				binary: state.originalBuffer, binaryKey: state.originalKey,
				previewFace: state.originalPreviewFace, previewWasCSS: state.originalPreviewWasCSS,
			};
			const members = state.collection ?? [];
			if (members.every((member) => member === state || member.font === undefined || projectKey(member.font) === member.originalKey))
				original.collectionBinaries = members.map((member) => member.originalBuffer);
			await installProject(font, state.originalPreview, capture(), original);
		},
	};

	// Header
	const header = document.createElement('header');
	header.className = 'app-header';

	// Left: title + font name
	const headerLeft = document.createElement('div');
	headerLeft.className = 'header-left';

	const title = document.createElement('img');
	title.src = new URL('./assets/font-flux-js-logo.svg', import.meta.url).href;
	title.alt = 'font flux js';
	title.className = 'header-logo';

	const fontName = document.createElement('span');
	fontName.className = 'font-name';
	headerLeft.append(title, fontName);

	// Collection font chooser
	let chooser;
	if (state.collection?.length > 1) {
		chooser = document.createElement('select');
		chooser.className = 'font-chooser';
		chooser.setAttribute('aria-label', 'Active collection face');
		for (const { font, faceIndex, displayName } of state.collection) {
			const opt = document.createElement('option');
			opt.value = String(faceIndex);
			opt.textContent =
				font?.info?.fullName || font?.info?.familyName || displayName || `Font ${faceIndex + 1}`;
			if (faceIndex === state.faceIndex) opt.selected = true;
			chooser.appendChild(opt);
		}
		chooser.addEventListener('change', async () => {
			const idx = parseInt(chooser.value, 10);
			const next = state.collection[idx];
			chooser.disabled = true;
			try {
				openFace(next);
				diagnoseLeave?.();
				if (!next.font) {
					chooser.value = String(state.faceIndex);
					inspectionFace = idx;
					activeL1 = null;
					setL1Active('diagnose');
					return;
				}
				navigationVersion++;
				const buffer = next.font.export({ format: 'sfnt' });
				await refreshFontPreview(buffer, state);
				showApp(next);
				if (state !== next && state.originalBuffer && !state.dirty && !state.undo &&
					projectKey(state.font) === state.originalKey) {
					state.font = undefined;
					state.originalKey = undefined;
					state.binaryKey = undefined;
					state.originalPreview = null;
					state.originalPreviewFace = null;
				}
			} catch (err) {
				chooser.value = String(state.faceIndex);
				alert(`Unable to preview this face: ${err.message}`);
			} finally {
				chooser.disabled = false;
			}
		});
		headerLeft.appendChild(chooser);
	}

	// Center: L1 nav
	const l1Nav = document.createElement('nav');
	l1Nav.className = 'l1-nav';

	const l1Defs = [
		{ key: 'overview', label: 'Overview' },
		{ key: 'preview', label: 'Preview' },
		{ key: 'subset', label: 'Subset' },
		{ key: 'tables', label: 'Tables' },
		{ key: 'diagnose', label: 'Diagnose & fix' },
		{ key: 'info', label: 'Info' },
	];

	const l1Buttons = {};
	l1Defs.forEach(({ key, label }) => {
		const btn = document.createElement('button');
		btn.className = 'l1-tab';
		btn.textContent = label;
		const disabled = errorMode && key !== 'diagnose' && key !== 'info';
		if (disabled) {
			btn.disabled = true;
			btn.classList.add('l1-tab-disabled');
			btn.title = 'Not available - fix the font errors first.';
		} else {
			btn.addEventListener('click', () => setL1Active(key));
		}
		l1Nav.appendChild(btn);
		l1Buttons[key] = btn;
	});

	function updateQualitySummary(summary, failure = null) {
		l1Buttons.diagnose.querySelector('.l1-tab-badge')?.remove();
		if (!failure && summary?.errorCount === 0 && summary.warningCount === 0) return;
		const errors = summary?.errorCount, warnings = summary?.warningCount;
		const badge = document.createElement('span');
		const severity = failure || errors > 0 ? 'error' : warnings > 0 ? 'warning' : 'neutral';
		badge.className = `l1-tab-badge l1-tab-badge-${severity}`;
		badge.textContent = failure ? '!' : summary ? String(errors > 0 ? errors : warnings) : '?';
		badge.title = failure ? `Inspection failed: ${failure}` : !summary
			? 'Current font needs checking'
			: errors > 0 ? `${errors} error${errors !== 1 ? 's' : ''}`
				: `${warnings} warning${warnings !== 1 ? 's' : ''}`;
		badge.setAttribute('aria-label', badge.title);
		l1Buttons.diagnose.appendChild(badge);
	}

	async function inspectBadge() {
		updateQualitySummary(null);
		if (!state.binary) return;
		if ((state.dirty || state.collection?.some((other) => other.dirty)) &&
			!matchesBinary(projectKey(state.font))) return;
		const controller = new AbortController();
		badgeController = controller;
		try {
			const profile = FontFlux.qualityProfiles().find(({ id }) => id === 'structural');
			const report = await FontFlux.inspectAsync(state.binary, {
				profile: profile.id, profileVersion: profile.version,
				...(state.collection ? { faceIndex: state.faceIndex } : {}),
				cache: inspectionCache, signal: controller.signal,
			});
			if (!controller.signal.aborted) updateQualitySummary(report.diagnostics.summary);
		} catch (error) {
			if (controller.signal.aborted) return;
			console.error('Current-font badge inspection failed:', error);
			updateQualitySummary(null, error.message);
		} finally {
			if (badgeController === controller) badgeController = null;
		}
	}

	// Tables tab badge: medium-gray count of parsed tables.
	if (fontData?.tables) {
		const tableCount = Object.keys(fontData.tables).length;
		if (tableCount > 0) {
			const badge = document.createElement('span');
			badge.className = 'l1-tab-badge l1-tab-badge-neutral';
			badge.textContent = String(tableCount);
			badge.title = `${tableCount} parsed table${tableCount !== 1 ? 's' : ''}`;
			l1Buttons.tables.appendChild(badge);
		}
	}

	// Right: Download JSON + Export Font (hidden in error mode — there is
	// no parsed font data to export.)
	const headerRight = document.createElement('div');
	headerRight.className = 'header-right';

	if (!errorMode) {
		const jsonBtn = document.createElement('button');
		jsonBtn.className = 'header-btn';
		jsonBtn.textContent = 'Download JSON';
		jsonBtn.addEventListener('click', () => {
			const name =
				fontData.font?.familyName ||
				fontData.font?.fullName ||
				state.fileName?.replace(/\.[^.]+$/, '') ||
				'font';
			const json = state.font.toJSON();
			const blob = new Blob([json], { type: 'application/json' });
			const url = URL.createObjectURL(blob);
			const a = document.createElement('a');
			a.href = url;
			a.download = `${name}.json`;
			a.click();
			URL.revokeObjectURL(url);
		});

		const exportBtn = document.createElement('button');
		exportBtn.className = 'header-btn header-btn-primary';
		exportBtn.textContent = 'Export Font';
		exportBtn.addEventListener('click', () => {
			createSaveDialog(app, state, appContext);
		});

		headerRight.append(jsonBtn, exportBtn);
	}
	header.append(headerLeft, l1Nav, headerRight);
	app.appendChild(header);

	const tools = document.createElement('div');
	tools.className = 'project-tools';
	const status = document.createElement('span');
	status.className = 'project-status';
	status.setAttribute('role', 'status');
	const undo = document.createElement('button');
	undo.className = 'header-btn';
	undo.textContent = 'Undo last change';
	const revert = document.createElement('button');
	revert.className = 'header-btn';
	revert.textContent = 'Revert to original project';
	tools.append(status, undo, revert);
	app.appendChild(tools);

	function updateDocumentTools() {
		const name = fontData?.font?.fullName || fontData?.font?.familyName;
		fontName.textContent = name || state.fileName || 'Untitled Font';
		if (chooser) chooser.options[state.faceIndex].textContent = name || `Font ${state.faceIndex + 1}`;
		status.textContent = !state.dirty ? 'Original' : !state.qualityReceipt ? 'Edited'
			: state.qualityReceipt.repairId ? 'Verified repair' : 'Verified export';
		undo.hidden = !state.undo;
		revert.hidden = !state.dirty;
	}
	updateDocumentTools();
	undo.addEventListener('click', async () => {
		try {
			await appContext.undo();
		} catch (error) {
			alert(`Undo failed: ${error.message}. Project and preview unchanged.`);
		}
	});
	revert.addEventListener('click', async () => {
		if (!confirm('Discard current edits and restore the original project?')) return;
		try {
			await appContext.revert();
		} catch (error) {
			alert(`Revert failed: ${error.message}. Project and preview unchanged.`);
		}
	});

	// Content area
	const content = document.createElement('div');
	content.className = 'app-content';
	app.appendChild(content);

	// L1 state
	const l1Cache = {};
	let activeL1 = null;

	function setL1Active(key) {
		if (activeL1 === key) return;
		if (activeL1 === 'diagnose') diagnoseLeave?.();
		navigationVersion++;
		activeL1 = key;
		tools.hidden = key === 'diagnose' || key === 'info';
		if (key === 'diagnose') {
			badgeController?.abort();
			delete l1Cache.diagnose;
		}

		Object.entries(l1Buttons).forEach(([k, btn]) => {
			btn.classList.toggle('active', k === key);
		});

		if (!l1Cache[key]) {
			const panel = document.createElement('div');
			panel.className = 'l1-panel';

			if (key === 'overview') {
				panel.classList.add('l1-panel-padded');
				overviewTab.render(panel, state, appContext);
			} else if (key === 'preview') {
				panel.classList.add('l1-panel-padded');
				previewTab.render(panel, state.font);
			} else if (key === 'subset') {
				panel.classList.add('l1-panel-padded');
				subsetTab.render(panel, fontData, appContext);
			} else if (key === 'tables') {
				panel.classList.add('l1-panel-tables');
				renderTablesPanel(panel, fontData);
			} else if (key === 'diagnose') {
				panel.classList.add('l1-panel-padded');
				diagnoseTab.render(panel, state, appContext);
			} else if (key === 'info') {
				panel.classList.add('l1-panel-padded');
				renderInfoTab(panel);
			}

			l1Cache[key] = panel;
		}

		content.innerHTML = '';
		content.appendChild(l1Cache[key]);
	}

	setL1Active(initialTab);
	if (initialTab !== 'diagnose') inspectBadge();
}

function renderTablesPanel(panel, fontData) {
	if (!fontData.tables) {
		panel.textContent = 'No tables found.';
		return;
	}

	const tags = Object.keys(fontData.tables).sort();
	const tabs = tags.map((tag) => createTableTab(tag, fontData.tables[tag]));
	createTabBar(panel, tabs, fontData);
}

// Boot
initWoff2().then(showLoadingScreen, (error) => {
	woff2Failure = error;
	console.error('WOFF2 initialization failed:', error);
	showLoadingScreen();
});
