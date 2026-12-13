'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const {
	resolveCacheFile,
	loadCache,
	loadCacheState,
	saveCache,
	saveCacheState,
	buildDiscovery,
	isDiscoveryFresh,
	discoveryEqual,
	samePathSets,
	isValidFace,
	isValidEntry,
	SCHEMA_VERSION,
	PARSER_VERSION,
} = require('../cache-store');

function makeTempDir() {
	return fs.mkdtempSync(path.join(os.tmpdir(), 'fontcachestore-'));
}

const FACE = {
	postscript: 'Example-Regular',
	family: 'Example',
	id: 'Example',
	style: 'Regular',
	weight: 400,
	stretch: 5,
	italic: false,
};

function entry(overrides = {}) {
	return { mtimeMs: 1234, size: 5678, faces: [{ ...FACE }], ...overrides };
}

test('saveCache/loadCache round-trips entries and writes owner-only file', () => {
	const dir = makeTempDir();
	try {
		const file = path.join(dir, 'fonts-cache.json');
		const entries = new Map([['/fonts/a.ttf', entry()]]);
		assert.equal(saveCache(file, entries), true);

		const loaded = loadCache(file);
		assert.equal(loaded.size, 1);
		assert.deepEqual(loaded.get('/fonts/a.ttf'), entry());

		const mode = fs.statSync(file).mode & 0o777;
		assert.equal(mode, 0o600, 'cache file must be owner-only');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('loadCache ignores missing, corrupt, and wrong-version files', () => {
	const dir = makeTempDir();
	try {
		const file = path.join(dir, 'fonts-cache.json');
		assert.equal(loadCache(file).size, 0, 'missing file');

		fs.writeFileSync(file, '{not json');
		assert.equal(loadCache(file).size, 0, 'corrupt JSON');

		fs.writeFileSync(file, JSON.stringify({
			version: SCHEMA_VERSION + 1,
			parser: PARSER_VERSION,
			entries: { '/fonts/a.ttf': entry() },
		}));
		assert.equal(loadCache(file).size, 0, 'future schema version');

		fs.writeFileSync(file, JSON.stringify({
			version: SCHEMA_VERSION,
			parser: PARSER_VERSION + 1,
			entries: { '/fonts/a.ttf': entry() },
		}));
		assert.equal(loadCache(file).size, 0, 'different parser version');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('loadCache drops entries with invalid metadata or faces', () => {
	const dir = makeTempDir();
	try {
		const file = path.join(dir, 'fonts-cache.json');
		fs.writeFileSync(file, JSON.stringify({
			version: SCHEMA_VERSION,
			parser: PARSER_VERSION,
			entries: {
				'/fonts/good.ttf': entry(),
				'/fonts/bad-mtime.ttf': entry({ mtimeMs: '1234' }),
				'/fonts/bad-faces.ttf': entry({ faces: [{ family: 'Missing fields' }] }),
				'/fonts/not-array.ttf': entry({ faces: 'nope' }),
			},
		}));
		const loaded = loadCache(file);
		assert.deepEqual([...loaded.keys()], ['/fonts/good.ttf']);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('isValidFace/isValidEntry enforce the Figma contract', () => {
	assert.equal(isValidFace(FACE), true);
	assert.equal(isValidFace({ ...FACE, weight: '400' }), false);
	assert.equal(isValidFace({ ...FACE, italic: 0 }), false);
	assert.equal(isValidFace(null), false);

	assert.equal(isValidEntry(entry()), true);
	assert.equal(isValidEntry(entry({ size: '5678' })), false);
});

test('resolveCacheFile honors explicit path, env override, and XDG default', () => {
	const previous = process.env.FIGMA_FONT_CACHE_FILE;
	const previousXdg = process.env.XDG_CACHE_HOME;
	try {
		assert.equal(resolveCacheFile({ cacheFile: '/tmp/explicit.json' }), '/tmp/explicit.json');

		process.env.FIGMA_FONT_CACHE_FILE = '/tmp/from-env.json';
		assert.equal(resolveCacheFile(), '/tmp/from-env.json');

		delete process.env.FIGMA_FONT_CACHE_FILE;
		process.env.XDG_CACHE_HOME = '/tmp/xdg-cache';
		assert.equal(
			resolveCacheFile(),
			path.join('/tmp/xdg-cache', 'figma-desktop-linux', 'fonts-cache.json')
		);
	} finally {
		if (previous === undefined) delete process.env.FIGMA_FONT_CACHE_FILE;
		else process.env.FIGMA_FONT_CACHE_FILE = previous;
		if (previousXdg === undefined) delete process.env.XDG_CACHE_HOME;
		else process.env.XDG_CACHE_HOME = previousXdg;
	}
});

test('buildDiscovery records parent directories and the scan scope', () => {
	const dir = makeTempDir();
	try {
		const sub = path.join(dir, 'fonts');
		fs.mkdirSync(sub);
		const a = path.join(sub, 'a.ttf');
		const b = path.join(sub, 'b.ttf');
		fs.writeFileSync(a, 'x');
		fs.writeFileSync(b, 'y');

		const record = buildDiscovery([a, b], 1000, 'default');
		assert.deepEqual(record.paths, [a, b]);
		assert.equal(record.scope, 'default');
		assert.equal(record.savedAt, 1000);
		assert.deepEqual(Object.keys(record.dirMtimes), [sub]);
		assert.equal(record.dirMtimes[sub], fs.statSync(sub).mtimeMs);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('buildDiscovery watches explicit roots even before they contain fonts', () => {
	const dir = makeTempDir();
	try {
		const emptyRoot = path.join(dir, 'empty');
		const missingRoot = path.join(dir, 'missing');
		fs.mkdirSync(emptyRoot);

		const record = buildDiscovery([], 1000, 'default', [emptyRoot, missingRoot]);
		assert.deepEqual(record.paths, []);
		assert.deepEqual(Object.keys(record.dirMtimes), [emptyRoot],
			'missing roots are omitted, existing empty roots are watched');
		assert.equal(isDiscoveryFresh(record, 60 * 1000, 1500, 'default'), true);

		// Installing the first font there must invalidate the record.
		fs.writeFileSync(path.join(emptyRoot, 'first.ttf'), 'x');
		const later = new Date(record.dirMtimes[emptyRoot] + 5000);
		fs.utimesSync(emptyRoot, later, later);
		assert.equal(isDiscoveryFresh(record, 60 * 1000, 1500, 'default'), false);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('isDiscoveryFresh enforces scope, age, and directory mtimes', () => {
	const dir = makeTempDir();
	try {
		const sub = path.join(dir, 'fonts');
		fs.mkdirSync(sub);
		const font = path.join(sub, 'a.ttf');
		fs.writeFileSync(font, 'x');

		const record = buildDiscovery([font], 1000, 'default');
		const now = 1500;
		assert.equal(isDiscoveryFresh(record, 1000, now, 'default'), true);
		assert.equal(isDiscoveryFresh(record, 1000, now, 'other-scope'), false,
			'a record must not be reused across scopes');
		assert.equal(isDiscoveryFresh(record, 100, now, 'default'), false,
			'expired records are rejected');

		// Changing the directory mtime invalidates the record.
		const later = new Date(record.dirMtimes[sub] + 5000);
		fs.utimesSync(sub, later, later);
		assert.equal(isDiscoveryFresh(record, 10 * 60 * 1000, now, 'default'), false,
			'a directory change invalidates the record');

		// A deleted directory invalidates it too.
		const fresh = makeTempDir();
		const freshFont = path.join(fresh, 'b.ttf');
		fs.writeFileSync(freshFont, 'y');
		const freshRecord = buildDiscovery([freshFont], 1000, 'default');
		fs.rmSync(fresh, { recursive: true, force: true });
		assert.equal(isDiscoveryFresh(freshRecord, 1000, 1500, 'default'), false);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('discoveryEqual compares scope, paths, and directory mtimes but not savedAt', () => {
	const a = { paths: ['/f/a.ttf'], dirMtimes: { '/f': 10 }, savedAt: 1, scope: 'default' };
	const b = { paths: ['/f/a.ttf'], dirMtimes: { '/f': 10 }, savedAt: 2, scope: 'default' };
	const c = { paths: ['/f/a.ttf'], dirMtimes: { '/f': 11 }, savedAt: 1, scope: 'default' };
	const d = { paths: ['/f/a.ttf'], dirMtimes: { '/f': 10 }, savedAt: 1, scope: 'dirs' };

	assert.equal(discoveryEqual(a, b), true, 'savedAt does not matter');
	assert.equal(discoveryEqual(a, c), false, 'directory mtime matters');
	assert.equal(discoveryEqual(a, d), false, 'scope matters');
	assert.equal(samePathSets(['a', 'b'], ['b', 'a']), true);
	assert.equal(samePathSets(['a'], ['a', 'b']), false);
});

test('saveCacheState/loadCacheState round-trip entries and discovery', () => {
	const dir = makeTempDir();
	try {
		const fontsDir = path.join(dir, 'fonts');
		fs.mkdirSync(fontsDir);
		const font = path.join(fontsDir, 'a.ttf');
		fs.writeFileSync(font, 'x');

		const file = path.join(dir, 'fonts-cache.json');
		const discovery = buildDiscovery([font], Date.now(), 'default');
		const entries = new Map([[font, entry()]]);
		assert.equal(saveCacheState(file, { entries, discovery }), true);

		const state = loadCacheState(file);
		assert.deepEqual(state.entries.get(font), entry());
		assert.deepEqual(state.discovery, discovery);

		// Invalid discovery is dropped while entries still load.
		const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
		delete raw.discovery.scope;
		fs.writeFileSync(file, JSON.stringify(raw));
		const partial = loadCacheState(file);
		assert.equal(partial.entries.size, 1);
		assert.equal(partial.discovery, null);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
