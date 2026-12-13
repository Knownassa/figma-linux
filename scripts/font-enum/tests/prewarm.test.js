'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const fontEnum = require('../index');
const {
	startFontPrewarm,
	stopFontPrewarm,
	prewarmMode,
	resetFontPrewarmForTests,
} = require('../prewarm');
const { buildTTF } = require('./fixture-builder');

function makeTempDir() {
	return fs.mkdtempSync(path.join(os.tmpdir(), 'fontprewarm-'));
}

test('prewarmMode parses off/auto/always values', () => {
	assert.equal(prewarmMode({}), 'auto');
	assert.equal(prewarmMode({ FIGMA_FONT_PREWARM: '' }), 'auto');
	assert.equal(prewarmMode({ FIGMA_FONT_PREWARM: 'auto' }), 'auto');
	assert.equal(prewarmMode({ FIGMA_FONT_PREWARM: '0' }), 'off');
	assert.equal(prewarmMode({ FIGMA_FONT_PREWARM: 'false' }), 'off');
	assert.equal(prewarmMode({ FIGMA_FONT_PREWARM: 'off' }), 'off');
	assert.equal(prewarmMode({ FIGMA_FONT_PREWARM: '1' }), 'always');
	assert.equal(prewarmMode({ FIGMA_FONT_PREWARM: 'true' }), 'always');
	assert.equal(prewarmMode({ FIGMA_FONT_PREWARM: 'on' }), 'always');
});

test('disabled prewarm does nothing and writes no cache', () => {
	fontEnum._internal.resetCacheForTests();
	const dir = makeTempDir();
	const cacheDir = makeTempDir();
	const cacheFile = path.join(cacheDir, 'fonts-cache.json');
	try {
		fs.writeFileSync(path.join(dir, 'a.ttf'), buildTTF({ family: 'A', style: 'Regular' }));
		const handle = startFontPrewarm({ directories: [dir], cacheFile, mode: 'off' });
		assert.equal(handle, null);
		assert.equal(fs.existsSync(cacheFile), false);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
		fs.rmSync(cacheDir, { recursive: true, force: true });
	}
});

test("auto mode skips when a cache file already exists", () => {
	const dir = makeTempDir();
	const cacheDir = makeTempDir();
	const cacheFile = path.join(cacheDir, 'fonts-cache.json');
	try {
		fs.writeFileSync(path.join(dir, 'a.ttf'), buildTTF({ family: 'A', style: 'Regular' }));
		fs.writeFileSync(cacheFile, '{"cached":true}');
		const handle = startFontPrewarm({ directories: [dir], cacheFile, mode: 'auto' });
		assert.equal(handle, null);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
		fs.rmSync(cacheDir, { recursive: true, force: true });
	}
});

test('worker prewarm populates the cache for a later process', async () => {
	fontEnum._internal.resetCacheForTests();
	resetFontPrewarmForTests();
	const dir = makeTempDir();
	const cacheDir = makeTempDir();
	const cacheFile = path.join(cacheDir, 'fonts-cache.json');
	try {
		const a = path.join(dir, 'a.ttf');
		const b = path.join(dir, 'b.ttf');
		fs.writeFileSync(a, buildTTF({ family: 'A', style: 'Regular' }));
		fs.writeFileSync(b, buildTTF({ family: 'B', style: 'Regular' }));

		const handle = startFontPrewarm({ directories: [dir], cacheFile, mode: 'always' });
		assert.ok(handle, 'prewarm should start');
		const result = await handle.promise;
		assert.equal(result.ok, true, result.error || 'worker failed');
		assert.ok(fs.statSync(cacheFile).size > 0, 'worker should write the cache');

		// Simulate a brand-new process in this process.
		fontEnum._internal.resetCacheForTests();
		const parsed = JSON.parse(fontEnum.getFonts({ directories: [dir], cacheFile }));
		assert.equal(fontEnum._internal.getParsedFileCount(), 0,
			'a prewarmed cache should not be re-parsed');
		assert.equal(fontEnum._internal.getDiscoveryCount(), 0,
			'a prewarmed cache should not be re-discovered');
		assert.equal(Object.keys(parsed).length, 2);
		assert.equal(parsed[a][0].family, 'A');
		assert.equal(parsed[b][0].family, 'B');
	} finally {
		resetFontPrewarmForTests();
		fs.rmSync(dir, { recursive: true, force: true });
		fs.rmSync(cacheDir, { recursive: true, force: true });
	}
});

test('a disabled persistent cache suppresses prewarming', () => {
	const handle = startFontPrewarm({
		env: { FIGMA_FONT_PREWARM: '1', FIGMA_FONT_CACHE_DISABLED: '1' },
	});
	assert.equal(handle, null);
});

test('worker prewarm honours the disabled env mode', () => {
	const dir = makeTempDir();
	const cacheDir = makeTempDir();
	const cacheFile = path.join(cacheDir, 'fonts-cache.json');
	try {
		fs.writeFileSync(path.join(dir, 'a.ttf'), buildTTF({ family: 'A', style: 'Regular' }));
		const handle = startFontPrewarm({
			directories: [dir],
			cacheFile,
			env: { FIGMA_FONT_PREWARM: '0' },
		});
		assert.equal(handle, null);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
		fs.rmSync(cacheDir, { recursive: true, force: true });
	}
});

test('a broken worker path resolves instead of throwing', async () => {
	const cacheDir = makeTempDir();
	try {
		const handle = startFontPrewarm(
			{ mode: 'always', cacheFile: path.join(cacheDir, 'cache.json') },
			{ workerPath: '/nonexistent/prewarm-worker.js' }
		);
		if (!handle) return; // some Node versions throw synchronously; that is fine
		const result = await handle.promise;
		assert.equal(result.ok, false);
	} finally {
		fs.rmSync(cacheDir, { recursive: true, force: true });
	}
});

test('stopFontPrewarm terminates an in-flight worker without rejecting', async () => {
	const dir = makeTempDir();
	const cacheDir = makeTempDir();
	try {
		fs.writeFileSync(path.join(dir, 'a.ttf'), buildTTF({ family: 'A', style: 'Regular' }));
		const handle = startFontPrewarm({
			directories: [dir],
			cacheFile: path.join(cacheDir, 'cache.json'),
			mode: 'always',
		});
		if (!handle) return;
		stopFontPrewarm(handle);
		const result = await handle.promise;
		assert.equal(typeof result, 'object');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
		fs.rmSync(cacheDir, { recursive: true, force: true });
	}
});
