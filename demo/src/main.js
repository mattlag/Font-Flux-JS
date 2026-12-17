import { FontFlux, initWoff2 } from 'font-flux-js';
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
function projectKey(state) {
	return state.font?.toJSON(0) ?? null;
}

// Native preservation belongs to the imported instance. Keep UI state and
// circular collection links out of the editable data sent to the worker.
function prepareFromInstances(instances, fileName, buffer) {
	const originalBuffer = buffer?.slice(0) ?? null;
	const faces = instances.map((instance, faceIndex) => {
		const font = instance instanceof FontFlux ? instance : null;
		const originalKey = font?.toJSON(0) ?? null;
		return {
			font, fileName, faceIndex, originalBuffer, originalKey,
			loadError: instance.error, originalError: instance.error,
			dirty: false, revision: 0, undo: null,
			binary: originalBuffer, binaryKey: originalKey,
		};
	});
	if (faces.length > 1) {
		for (const face of faces) face.collection = faces;
	}
	return faces.find((face) => face.font) ?? faces[0];
}

function showLoadingScreen() {
	currentDocument = null;
	clearFontPreview();

	app.className = '';
	app.innerHTML = '';
	const screen = createLoadingScreen(app, onFontLoaded);
	if (woff2Failure) screen.showError(`WOFF2 initialization failed: ${woff2Failure.message}. Other formats remain available; WOFF2 operations may be unavailable.`);

	async function onFontLoaded(buffer, fileName) {
		try {
			// JSON file: buffer is actually a string of JSON text.
			if (typeof buffer === 'string') {
				// FontFlux.openAll() handles both single fonts and collections,
				// in either JSON or binary form. Always returns an array.
				const instances = FontFlux.openAll(buffer);

				// Try to produce a binary blob for live @font-face preview.
				// If export fails, the preview tab will simply not have a
				// custom font available — the rest of the app still works.
				try {
					const exported = instances[0].export({ format: 'sfnt' });
					injectFontFace(exported, fileName.replace(/\.json$/i, '.otf'));
				} catch (exportErr) {
					console.warn(
						'JSON imported but could not be exported for live preview:',
						exportErr,
					);
				}

				showApp(prepareFromInstances(instances, fileName, null));
				return;
			}

			let instances;
			try {
				instances = FontFlux.openAll(buffer);
			} catch (error) {
				// A corrupt later face must not hide readable faces. The bounded
				// header is used only for host navigation; core owns diagnosis.
				const view = new DataView(buffer);
				const count = buffer.byteLength >= 12 && view.getUint32(0) === 0x74746366
					? view.getUint32(8) : 0;
				if (!count || count > 64 || 12 + count * 4 > buffer.byteLength) throw error;
				instances = Array.from({ length: count }, (_, faceIndex) => {
					try {
						return FontFlux.open(buffer, { faceIndex });
					} catch (faceError) {
						return { error: faceError };
					}
				});
			}

			const first = prepareFromInstances(instances, fileName, buffer);
			if (first.font) {
				try {
					const preview = first.collection ? first.font.export({ format: 'sfnt' }) : buffer;
					injectFontFace(preview, fileName);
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
			let canDiagnose = false;
			let inspectionError = null;
			try {
				FontFlux.inspect(buffer);
				canDiagnose = true;
			} catch (error) {
				inspectionError = error;
				console.error('Inspection failed:', error);
			}
			if (canDiagnose) {
				showApp(prepareFromInstances([{ error: err }], fileName, buffer), { initialTab: 'diagnose' });
			} else {
				screen.showError(`Failed to parse font: ${err.message}. Inspection failed: ${inspectionError?.message}`);
			}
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
		state.dirty = true;
		state.revision++;
		updateQualitySummary(null);
		window.dispatchEvent(new Event('fontflux:project-change'));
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
		return { state, revision: state.revision, navigation: navigationVersion, key: projectKey(state) };
	}

	function isCurrent(token) {
		return !!token && currentDocument === token.state && state.revision === token.revision
			&& navigationVersion === token.navigation && projectKey(state) === token.key;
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
		const nextBinaryKey = restore ? restore.binaryKey : next.toJSON(0);
		const nextCollectionKeys = !restore && binary.byteLength >= 4 && new DataView(binary).getUint32(0) === 0x74746366
			? (state.collection ?? []).map((member) => ({ member, key: member === state ? nextBinaryKey : projectKey(member) })) : [];
		if (replacement && !restore) await replacement.load();
		if (!isCurrent(token) || !isAllowed()) throw new Error('The project, active view, or decision changed; candidate is stale');
		const previous = {
			font: state.font,
			dirty: state.dirty,
			loadError: state.loadError,
			preview: currentPreviewBuffer?.slice(0) ?? null,
			previewFace: previewFontFace,
			previewWasCSS: !!document.getElementById('demo-font-face'),
			binary: state.binary,
			binaryKey: state.binaryKey,
			qualityReceipt: state.binaryKey === token.key ? state.qualityReceipt : null,
			collectionBinaries: (state.collection ?? []).map((member) => ({
				member, binary: member.binary, binaryKey: member.binaryKey,
			})),
		};
		const cssPreview = !replacement && restore?.previewWasCSS && buffer
			? prepareCSSPreview(buffer, state.fileName) : null;
		if (replacement) document.fonts.add(replacement);
		diagnoseLeave?.();
		state.font = next;
		state.dirty = restore ? restore.dirty : true;
		state.loadError = restore?.loadError;
		state.revision++;
		state.binary = nextBinary;
		state.binaryKey = nextBinaryKey;
		state.qualityReceipt = restore ? restore.qualityReceipt ?? null : receipt;
		state.undo = restore ? null : previous;
		for (const member of state.collection ?? []) {
			if (member !== state) {
				member.undo = null;
				member.qualityReceipt = null;
			}
		}
		if (restore?.collectionBinaries) {
			for (const { member, binary, binaryKey } of restore.collectionBinaries) {
				member.binary = binary;
				member.binaryKey = binaryKey;
			}
		} else {
			for (const { member, key } of nextCollectionKeys) {
				member.binary = state.binary;
				member.binaryKey = key;
			}
		}
		clearFontPreview(replacement);
		if (replacement) {
			previewFontFace = replacement;
		} else if (cssPreview) {
			activateCSSPreview(cssPreview);
		}
		currentPreviewBuffer = nextPreview;
		window.dispatchEvent(new Event('fontflux:project-change'));
		showApp(state, { initialTab: 'diagnose' });
		app.querySelector('#dx-tab-current')?.focus();
	}

	const appContext = {
		markDirty,
		updateQualitySummary,
		invalidateL1Cache,
		refreshPreview: (buffer) => refreshFontPreview(buffer, state),
		capture,
		isCurrent,
		repairInput: () => {
			if (!state.binary || state.binaryKey !== projectKey(state)) return null;
			if (state.binary.byteLength >= 4 && new DataView(state.binary).getUint32(0) === 0x74746366 &&
				state.collection?.some((other) =>
					other.binary !== state.binary || other.binaryKey !== projectKey(other))) return null;
			return state.binary.slice(0);
		},
		canUndo: () => !!state.undo,
		get qualityReceipt() { return state.binaryKey === projectKey(state) ? state.qualityReceipt : null; },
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
			if (members.every((member) => member === state || projectKey(member) === member.originalKey))
				original.collectionBinaries = members.map((member) => ({
					member, binary: member.originalBuffer, binaryKey: member.originalKey,
				}));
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
	const displayName =
		fontData?.font?.fullName ||
		fontData?.font?.familyName ||
		state.fileName ||
		'Untitled Font';
	fontName.textContent = displayName;

	headerLeft.append(title, fontName);

	// Collection font chooser
	if (state.collection) {
		const chooser = document.createElement('select');
		chooser.className = 'font-chooser';
		chooser.setAttribute('aria-label', 'Active collection face');
		for (const { font, faceIndex } of state.collection) {
			const opt = document.createElement('option');
			opt.value = String(faceIndex);
			opt.textContent =
				font?.info?.fullName || font?.info?.familyName || `Font ${faceIndex + 1}`;
			if (faceIndex === state.faceIndex) opt.selected = true;
			chooser.appendChild(opt);
		}
		chooser.addEventListener('change', async () => {
			const idx = parseInt(chooser.value, 10);
			const next = state.collection[idx];
			if (!next.font) {
				diagnoseLeave?.();
				chooser.value = String(state.faceIndex);
				inspectionFace = idx;
				delete l1Cache.diagnose;
				activeL1 = null;
				setL1Active('diagnose');
				return;
			}
			chooser.disabled = true;
			try {
				diagnoseLeave?.();
				navigationVersion++;
				const buffer = next.font.export({ format: 'sfnt' });
				await refreshFontPreview(buffer, state);
				showApp(next);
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

	try {
		const binary = appContext.repairInput();
		const report = binary ? FontFlux.inspect(binary,
			state.collection ? { faceIndex: state.faceIndex } : {}) : null;
		updateQualitySummary(report?.diagnostics?.summary ?? null);
	} catch (error) {
		console.error('Current-font badge inspection failed:', error);
		updateQualitySummary(null, error.message);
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
		if (key === 'diagnose') delete l1Cache.diagnose;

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
				previewTab.render(panel, fontData);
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
