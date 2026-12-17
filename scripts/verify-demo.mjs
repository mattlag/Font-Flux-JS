import { chromium, firefox } from '@playwright/test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { createServer } from 'vite';
import { FontFlux } from '../src/font_flux.js';
import { verifyDemoQuality } from './verify-demo-quality.mjs';

// At 60px all fixture advances (600, 900, 950) are whole pixels, even
// on platforms that round canvas text metrics to the pixel grid.
const previewSize = 60;
const unitsPerEm = 1000;

function makeFont(composite = false, advanceWidth = 600) {
	const font = FontFlux.create({ family: `Demo Test ${advanceWidth}`, unitsPerEm });
	font.addGlyph({
		name: 'A',
		unicode: 0x41,
		advanceWidth,
		path: 'M100 0 L100 500 L500 500 L500 0 Z',
		format: 'truetype',
	});
	font.addGlyph({
		name: 'Omega',
		unicode: 0x3a9,
		advanceWidth: 900,
		path: 'M100 0 L100 400 L400 400 L400 0 Z',
		format: 'truetype',
	});
	if (composite) {
		font.addGlyph({
			name: 'Aacute',
			unicode: 0xc1,
			advanceWidth,
			components: [{ glyphName: 'A', dx: 0, dy: 0 }],
		});
	}
	return FontFlux.open(font.export());
}

async function measure(page, text = 'A', expectedAdvance) {
	const result = await page.evaluate(async ({ sample, font }) => {
		await document.fonts.load(font, sample);
		const canvas = document.createElement('canvas');
		canvas.width = 160;
		canvas.height = 80;
		const context = canvas.getContext('2d');
		context.font = font;
		context.fillText(sample, 10, 60);
		const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
		return {
			width: context.measureText(sample).width,
			nonblank: pixels.some((value, index) => index % 4 === 3 && value > 0),
			loaded: [...document.fonts].filter(
				(font) =>
					font.family.replaceAll('"', '') === 'DemoLoadedFont' &&
					font.status === 'loaded',
			).length,
		};
	}, { sample: text, font: `${previewSize}px DemoLoadedFont` });
	if (expectedAdvance !== undefined) {
		const expectedWidth = expectedAdvance * previewSize / unitsPerEm;
		assert(
			Math.abs(result.width - expectedWidth) < 0.1,
			`Preview "${text}" at ${previewSize}px: expected ${expectedWidth}px, measured ${result.width}px`,
		);
	}
	return result;
}

async function verifyUnicodeNames(page, url) {
	const font = makeFont();
	const cases = [
		['smile.alt', 0x1f600, 'GRINNING FACE'],
		['ideograph.alt', 0x20000, 'CJK UNIFIED IDEOGRAPH-20000'],
		['control.alt', 0, null],
		['private.alt', 0xe000, null],
		['unassigned.alt', 0x378, null],
		['unencoded.alt', undefined, null],
	];
	for (const [name, unicode] of cases) {
		font.addGlyph({
			name,
			unicode,
			advanceWidth: 600,
			path: 'M100 0 L100 500 L500 500 L500 0 Z',
			format: 'truetype',
		});
	}
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto(url);
	await page.locator('input[type="file"]').setInputFiles({
		name: 'unicode.json',
		mimeType: 'application/json',
		buffer: Buffer.from(font.toJSON()),
	});
	await page.locator('.font-name').waitFor();
	await page.getByRole('button', { name: 'Preview', exact: true }).click();
	for (const [name, unicode, standardName] of [
		['A', 0x41, 'LATIN CAPITAL LETTER A'],
		...cases,
	]) {
		const cell = page.locator('.glyph-cell').filter({
			has: page.locator('.glyph-label', { hasText: new RegExp(`^${name}$`) }),
		});
		const code = unicode == null
			? null
			: `U+${unicode.toString(16).toUpperCase().padStart(4, '0')}`;
		assert.equal(
			await cell.getAttribute('title'),
			[name, code && `${code}${standardName ? ` - ${standardName}` : ''}`]
				.filter(Boolean).join(' · '),
		);
		await cell.click();
		const detail = page.locator('.glyph-detail-panel');
		assert.match(await detail.locator('h3').textContent(), new RegExp(name));
		if (code) {
			assert((await detail.locator('h3').textContent()).includes(code));
			assert.equal(
				await detail.locator('.glyph-detail-unicode-name').textContent(),
				`Unicode name: ${standardName ?? 'No standard Unicode name'}`,
			);
		} else {
			assert.equal(await detail.locator('.glyph-detail-unicode-name').count(), 0);
		}
		assert(
			await page.evaluate(
				() => document.documentElement.scrollWidth <= window.innerWidth,
			),
		);
	}
	await page.getByRole('button', { name: 'Subset', exact: true }).click();
	for (const [code, standardName, block] of [
		[0x41, 'LATIN CAPITAL LETTER A', 'Basic Latin'],
		[0x1f600, 'GRINNING FACE', 'Emoticons'],
		[0x20000, 'CJK UNIFIED IDEOGRAPH-20000', 'CJK Unified Ideographs Extension B'],
		[0xe000, null, 'Private Use Area'],
	]) {
		await page.locator('.subset-block').filter({
			has: page.locator('.subset-block-name', { hasText: new RegExp(`^${block}$`) }),
		}).locator('button').click();
		const hex = code.toString(16).toUpperCase().padStart(4, '0');
		const cell = page.locator('.subset-preview-cell').filter({
			has: page.locator('.subset-preview-code', { hasText: new RegExp(`^${hex}$`) }),
		});
		assert.equal(
			await cell.getAttribute('title'),
			`U+${hex}${standardName ? ` - ${standardName}` : ''}`,
		);
	}
}

async function verifyPreview(page, url) {
	const font = FontFlux.create({ family: 'Preview checks' });
	const curve = [{ x: 0, y: 0, onCurve: true }, { x: 300, y: 800, onCurve: false }, { x: 600, y: 0, onCurve: true }];
	font.addGlyph([
		{ name: 'A', unicodes: [65, 0x391], advanceWidth: 600, path: 'M100 0 L100 500 L500 500 Z' },
		{ name: 'V', unicode: 86, advanceWidth: 600, path: 'M100 500 L300 0 L500 500 Z' },
		{ name: 'curve', advanceWidth: 600, contours: [curve] },
		{ name: 'curve.rotated', advanceWidth: 600, contours: [[curve[1], curve[2], curve[0]]] },
		...Array.from({ length: 1000 }, (_, i) => ({
			name: `alt${i}`, advanceWidth: 600, path: 'M0 0 L0 100 L100 0 Z',
		})),
		{ name: 'AV.join', advanceWidth: 1200, components: [
			{ glyphName: 'A', dx: 0, dy: 0 }, { glyphName: 'V', dx: 600, dy: 0 },
		] },
	]);
	font.data.substitutions = [{ type: 'ligature', feature: 'liga', components: ['A', 'V'], ligature: 'AV.join' }];
	font.data.kerningClasses = [{
		leftClasses: { First: ['A'] }, rightClasses: { Last: ['V'] },
		pairs: [{ left: '@First', right: '@Last', value: -80 }],
	}];
	font.addKerning([{ left: 'A', right: 'V', value: 0 }]);
	await page.goto(url);
	await page.locator('input[type="file"]').setInputFiles({
		name: 'preview.json', mimeType: 'application/json', buffer: Buffer.from(font.toJSON()),
	});
	const stat = (label) => page.locator('.stat-card').filter({ hasText: label }).locator('.stat-value');
	assert.equal(await stat('Individual pairs').textContent(), '1');
	assert.equal(await stat('Class rules').textContent(), '1');
	await page.getByRole('button', { name: 'Preview', exact: true }).click();
	const grid = page.locator('.glyph-grid');
	const detail = page.locator('.glyph-detail-panel');
	assert.equal(await grid.locator('.glyph-cell').count(), 100);
	assert.equal(await page.locator('.glyph-page-info').textContent(), 'Page 1 of 11');
	const curves = await grid.locator('.glyph-cell').filter({ hasText: 'curve' })
		.locator('canvas').evaluateAll((canvases) => canvases.map((canvas) => canvas.toDataURL()));
	assert.equal(curves.length, 2);
	assert.equal(curves[0], curves[1], 'A contour starting off-curve should render identically after rotation');
	await page.locator('.glyph-page-btn').last().click();
	assert.equal(await page.locator('.glyph-page-info').textContent(), 'Page 2 of 11');
	const search = page.getByRole('searchbox', { name: 'Search glyphs' });
	for (const query of ['U+0391', '\u0391']) {
		await search.fill(query);
		assert.deepEqual(await grid.locator('.glyph-label').allTextContents(), ['A']);
	}
	await grid.locator('.glyph-cell').click();
	assert.match(await detail.textContent(), /U\+0041/);
	assert.match(await detail.textContent(), /U\+0391 - GREEK CAPITAL LETTER ALPHA/);
	await search.fill('AV.join');
	await grid.locator('.glyph-cell').click();
	assert.match(await detail.textContent(), /Composite/);
	assert.match(await detail.textContent(), /A, V/);
	assert.match(await detail.textContent(), /700 500/);
	const nonblank = (canvas) => canvas.evaluate((node) => {
		const pixels = node.getContext('2d').getImageData(0, 0, node.width, node.height).data;
		return pixels.some((value, index) => index % 4 === 3 && value);
	});
	assert(await nonblank(grid.locator('canvas')));
	assert(await nonblank(detail.locator('canvas')));
	await search.clear();
	await page.getByLabel('Filter glyphs').selectOption('composite');
	assert.deepEqual(await grid.locator('.glyph-label').allTextContents(), ['AV.join']);
	await page.getByRole('tab', { name: 'Ligatures' }).click();
	assert(await nonblank(grid.locator('canvas')));
	await grid.locator('.glyph-cell').click();
	assert(await nonblank(detail.locator('canvas')));
	await page.getByRole('tab', { name: 'Kerning' }).click();
	await page.getByLabel('Kerning source').selectOption('class');
	assert.equal(await grid.locator('.kerning-value').textContent(), '0');
	await grid.locator('.glyph-cell').click();
	assert.match(await detail.textContent(), /Class rule-80 font units/);
	assert.match(await detail.textContent(), /Effective pair0 font units/);
	assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
	const pending = page.waitForEvent('download');
	await page.getByRole('button', { name: 'Download JSON', exact: true }).click();
	const chunks = [];
	for await (const chunk of await (await pending).createReadStream()) chunks.push(chunk);
	assert(Buffer.concat(chunks).toString() === font.toJSON(), 'Preview must not flatten or edit the document');

	await page.goto(url);
	await page.locator('input[type="file"]').setInputFiles(resolve('test', 'sample fonts', 'AdobeVFPrototype-online-test.otf'));
	await page.getByRole('button', { name: 'Preview', exact: true }).click();
	assert.match(await page.locator('.preview-tab').textContent(), /CFF2 outlines are stored/);
	await grid.locator('.glyph-cell').first().click();
	assert.match(await detail.textContent(), /CFF2 \(not projected\)/);
	assert.match(await detail.textContent(), /Raw CharString Bytes/);
}

async function removeLatin(page) {
	await page.getByRole('button', { name: 'Subset', exact: true }).click();
	await page
		.locator('.subset-block')
		.filter({ hasText: 'Basic Latin' })
		.locator('input')
		.check();
	await page
		.getByRole('button', { name: 'Remove Checked Ranges', exact: true })
		.click();
}

async function verifyAliasSubset(page, url) {
	const font = makeFont();
	font.getGlyph('A').unicodes = [0x41, 0x391];
	font.getGlyph('Omega').unicodes = [0x3a9, 0x2126];
	font.addGlyph({ name: 'unencoded.alt', advanceWidth: 500 });
	await page.goto(url);
	await page.locator('input[type="file"]').setInputFiles({
		name: 'aliases.ttf',
		mimeType: 'font/ttf',
		buffer: Buffer.from(font.export()),
	});
	await page.getByRole('button', { name: 'Subset', exact: true }).click();
	const block = (name) => page.locator('.subset-block').filter({ hasText: name });
	const summary = page.locator('.subset-summary');
	const remove = page.getByRole('button', { name: 'Remove Checked Ranges' });
	const codes = page.locator('.subset-preview-code');
	const greek = block('Greek and Coptic');
	assert.equal(await greek.locator('button').textContent(), '2');
	await greek.locator('button').click();
	assert.deepEqual(await codes.allTextContents(), ['0391', '03A9']);
	for (const [name, label, remaining] of [
		['Letterlike Symbols', '1 mapping and 0 glyphs', 5],
		['Basic Latin', '2 mappings and 1 glyph', 4],
	]) {
		const row = block(name);
		await row.locator('input').check();
		assert.equal(await summary.textContent(), `Remove ${label} · ${remaining} glyphs will remain`);
		assert(await remove.isEnabled());
		assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
		const confirmation = page.waitForEvent('dialog');
		await remove.click();
		assert((await confirmation).message().startsWith(`Remove ${label} from 1 checked range?`));
		await row.waitFor({ state: 'detached' });
		assert.equal(await summary.textContent(), `All ${remaining} glyphs included`);
	}
	assert((await measure(page, '\u0391', 600)).nonblank);
	assert((await measure(page, '\u03a9', 900)).nonblank);
	const output = await downloadFont(page);
	assert.equal(output.glyphCount, 4);
	assert.equal(output.getGlyph(0x41), undefined);
	assert.equal(output.getGlyph(0x20), undefined);
	assert.equal(output.getGlyph(0x2126), undefined);
	assert.equal(output.getGlyph(0x391)?.name, 'A');
	assert.equal(output.getGlyph(0x3a9)?.name, 'Omega');
	assert.equal(output.getGlyph('unencoded.alt')?.advanceWidth, 500);
}

async function downloadFont(page) {
	await page.getByRole('button', { name: 'Export Font', exact: true }).click();
	await page.locator('.btn-validate').click();
	const pending = page.waitForEvent('download');
	await page.locator('.btn-download').click();
	const download = await pending;
	const chunks = [];
	for await (const chunk of await download.createReadStream())
		chunks.push(chunk);
	return FontFlux.open(Buffer.concat(chunks));
}

const server = await createServer({
	configFile: resolve('demo/vite.config.js'),
	server: { host: '127.0.0.1', port: 0, open: false, watch: null, hmr: false },
});

try {
	await server.listen();
	const address = server.httpServer.address();
	const url = `http://127.0.0.1:${address.port}`;
	for (const [engine, browserType] of [
		['chromium', chromium],
		['firefox', firefox],
	]) {
		const browser = await browserType.launch();
		try {
			if (process.argv.includes('--quality')) {
				const page = await browser.newPage();
				page.on('dialog', (dialog) => dialog.accept());
				await verifyDemoQuality(page, url, makeFont, engine);
				await page.close();
				continue;
			}
			for (const viewport of [
				{ width: 1440, height: 1000 },
				{ width: 390, height: 844 },
			]) {
				for (const composite of [false, true]) {
					const page = await browser.newPage({ viewport });
					const errors = [];
					page.on('pageerror', (error) => errors.push(error.message));
					page.on('dialog', (dialog) => dialog.accept());
					await page.goto(url);
					const font = makeFont(composite);
					await page.locator('input[type="file"]').setInputFiles({
						name: 'subset.json',
						mimeType: 'application/json',
						buffer: Buffer.from(font.toJSON()),
					});
					await page.locator('.font-name').waitFor();
					const before = await measure(page, 'A', 600);
					assert(before.nonblank && before.loaded === 1);
					await page
						.getByRole('button', { name: 'Preview', exact: true })
						.click();
					await removeLatin(page);
					if (composite) {
						await page.getByRole('alert').waitFor({ state: 'visible' });
						assert.match(
							await page.getByRole('alert').textContent(),
							/Font unchanged/,
						);
						assert.deepEqual(await measure(page), before);
					} else {
						await page.waitForFunction(
							() =>
								![...document.querySelectorAll('.subset-block')].some(
									(element) => element.textContent.includes('Basic Latin'),
								),
						);
						assert(Math.abs((await measure(page)).width - before.width) > 0.1);
						const remaining = await measure(page, '\u03a9', 900);
						assert(remaining.nonblank && remaining.loaded === 1);
					}
					const output = await downloadFont(page);
					assert.equal(output.glyphCount, composite ? font.glyphCount : 2);
					assert.equal(output.getGlyph(0x3a9)?.advanceWidth, 900);
					assert.equal(
						output.glyphs.some((glyph) => glyph.unicode === 0x41),
						composite,
					);
					await page
						.getByRole('button', { name: 'Preview', exact: true })
						.click();
					assert.equal(await page.locator('.l1-tab.active').count(), 1);
					assert.equal(
						await page.locator('.l1-tab.active').textContent(),
						'Preview',
					);
					assert(
						await page.evaluate(
							() => document.documentElement.scrollWidth <= window.innerWidth,
						),
					);
					assert.match(
						await page.locator('.preview-tab').textContent(),
						new RegExp(
							`Glyph Outlines \\(\\d+ of ${output.glyphCount}\\)`,
							'i',
						),
					);
					const undo = page.getByRole('button', { name: 'Undo last change', exact: true });
					assert.equal(await undo.count(), composite ? 0 : 1);
					if (!composite) {
						await undo.click();
						assert.deepEqual(await measure(page, 'A', 600), before);
						assert.equal(await page.locator('.project-status').textContent(), 'Original');
						assert.equal(await undo.count(), 0);
						const restored = await downloadFont(page);
						assert.equal(restored.glyphCount, font.glyphCount);
						assert.equal(restored.getGlyph(0x41)?.name, 'A');
					}
					const screenshot = await page.screenshot({
						fullPage: true,
						animations: 'disabled',
					});
					assert(screenshot.byteLength > 0);
					assert.deepEqual(errors, []);
					console.log(
						`${engine} ${viewport.width}px ${composite ? 'rejected' : 'successful'} subset: passed`,
					);
					await page.close();
				}
			}
			const page = await browser.newPage();
			page.on('dialog', (dialog) => dialog.accept());
			await verifyUnicodeNames(page, url);
			console.log(`${engine} Unicode preview names and unnamed code points: passed`);
			await verifyAliasSubset(page, url);
			console.log(`${engine} alias-only and mixed subset counts, preview and downloaded mappings: passed`);
			await verifyPreview(page, url);
			console.log(`${engine} paged glyphs, aliases, composite ligatures and effective kerning: passed`);
			await page.goto(url);
			await page.locator('input[type="file"]').setInputFiles({
				name: 'faces.ttc',
				mimeType: 'font/collection',
				buffer: Buffer.from(
					FontFlux.exportCollection([makeFont(), makeFont(false, 950)]),
				),
			});
			await page.locator('.font-chooser').selectOption('1');
			await page.waitForFunction(
				() =>
					document.querySelector('.font-chooser')?.value === '1' &&
					!document.querySelector('.font-chooser')?.disabled,
			);
			await measure(page, 'A', 950);
			await removeLatin(page);
			await page.waitForFunction(
				() =>
					![...document.querySelectorAll('.subset-block')].some((element) =>
						element.textContent.includes('Basic Latin'),
					),
			);
			const removedWidth = (await measure(page)).width;
			await page.locator('.font-chooser').selectOption('0');
			await page.waitForFunction(
				() =>
					document.querySelector('.font-chooser')?.value === '0' &&
					!document.querySelector('.font-chooser')?.disabled,
			);
			await measure(page, 'A', 600);
			await page.locator('.font-chooser').selectOption('1');
			await page.waitForFunction(
				() =>
					document.querySelector('.font-chooser')?.value === '1' &&
					!document.querySelector('.font-chooser')?.disabled,
			);
			assert(Math.abs((await measure(page)).width - removedWidth) < 0.1);
			assert.equal((await downloadFont(page)).glyphCount, 2);
			console.log(`${engine} collection preview switching: passed`);
			await verifyDemoQuality(page, url, makeFont, engine);
			await page.close();
		} finally {
			await browser.close();
		}
	}
} finally {
	await server.close();
}
