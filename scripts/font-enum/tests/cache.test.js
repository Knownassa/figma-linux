'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const fontEnum = require('../index');
const { buildTTF } = require('./fixture-builder');

function makeTempFontDir() {
	return fs.mkdtempSync(path.join(os.tmpdir(), 'fontcache-'));
}

// Bump mtime forward by setting it explicitly. We use fs.utimesSync to set future mtime
// which avoids race conditions with the previous getFonts call that might have happened
// in the same millisecond.
function bumpMtime(file, deltaMs) {
	const future = new Date(Date.now() + deltaMs);
	fs.utimesSync(file, future, future);
	return future.getTime();
}

// Directory mtimes can be coalesced within the same clock tick on some
// filesystems, so tests that simulate an install/deletion must bump explicitly.
function bumpDirMtime(dir, deltaMs = 60000) {
	return bumpMtime(dir, deltaMs);
}

test('getFontsModifiedAt() returns the maximum mtime in ms', () => {
	fontEnum._internal.resetCacheForTests();
	const dir = makeTempFontDir();
	try {
		const a = path.join(dir, 'a.ttf');
		const b = path.join(dir, 'b.ttf');
		fs.writeFileSync(a, buildTTF({ family: 'A', style: 'Regular' }));
		fs.writeFileSync(b, buildTTF({ family: 'B', style: 'Regular' }));
		const newest = bumpMtime(b, 60000); // 1 minute in the future

		const result = fontEnum.getFontsModifiedAt({ directories: [dir] });
		assert.equal(typeof result, 'number');
		assert.ok(result >= Math.floor(newest) - 1, `expected >= ${newest}, got ${result}`);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('getFontsModifiedAt() returns 0 for empty directory', () => {
	fontEnum._internal.resetCacheForTests();
	const dir = makeTempFontDir();
	try {
		assert.equal(fontEnum.getFontsModifiedAt({ directories: [dir] }), 0);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('getModifiedFonts() returns all fonts on first call (none previously cached)', () => {
	fontEnum._internal.resetCacheForTests();
	const dir = makeTempFontDir();
	try {
		const a = path.join(dir, 'a.ttf');
		const b = path.join(dir, 'b.ttf');
		fs.writeFileSync(a, buildTTF({ family: 'A', style: 'Regular' }));
		fs.writeFileSync(b, buildTTF({ family: 'B', style: 'Regular' }));

		const parsed = JSON.parse(fontEnum.getModifiedFonts({ directories: [dir] }));
		assert.equal(Object.keys(parsed).length, 2);
		assert.ok(parsed[a] && parsed[a][0].family === 'A');
		assert.ok(parsed[b] && parsed[b][0].family === 'B');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('getModifiedFonts() returns empty {} when nothing has changed since last call', () => {
	fontEnum._internal.resetCacheForTests();
	const dir = makeTempFontDir();
	try {
		fs.writeFileSync(path.join(dir, 'a.ttf'), buildTTF({ family: 'A', style: 'Regular' }));
		// Prime the cache.
		fontEnum.getModifiedFonts({ directories: [dir] });
		// Second call with no changes:
		const parsed = JSON.parse(fontEnum.getModifiedFonts({ directories: [dir] }));
		assert.deepEqual(parsed, {});
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('getModifiedFonts() returns only changed files on second call', () => {
	fontEnum._internal.resetCacheForTests();
	const dir = makeTempFontDir();
	try {
		const a = path.join(dir, 'a.ttf');
		const b = path.join(dir, 'b.ttf');
		fs.writeFileSync(a, buildTTF({ family: 'A', style: 'Regular' }));
		fs.writeFileSync(b, buildTTF({ family: 'B', style: 'Regular' }));
		// Prime the cache so both are known.
		fontEnum.getModifiedFonts({ directories: [dir] });

		// Touch only b with a future mtime.
		bumpMtime(b, 60000);
		const parsed = JSON.parse(fontEnum.getModifiedFonts({ directories: [dir] }));
		const names = Object.keys(parsed).map((p) => path.basename(p));
		assert.deepEqual(names, ['b.ttf']);
		assert.equal(parsed[b][0].family, 'B');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('getModifiedFonts() picks up newly added files', () => {
	fontEnum._internal.resetCacheForTests();
	const dir = makeTempFontDir();
	try {
		fs.writeFileSync(path.join(dir, 'a.ttf'), buildTTF({ family: 'A', style: 'Regular' }));
		fontEnum.getModifiedFonts({ directories: [dir] });

		// Add a new font after first scan.
		const newPath = path.join(dir, 'new.ttf');
		fs.writeFileSync(newPath, buildTTF({ family: 'New', style: 'Regular' }));

		const parsed = JSON.parse(fontEnum.getModifiedFonts({ directories: [dir] }));
		const names = Object.keys(parsed).map((p) => path.basename(p));
		assert.deepEqual(names, ['new.ttf']);
		assert.equal(parsed[newPath][0].family, 'New');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('getFonts() repopulates the cache (does not error on cache reset)', () => {
	fontEnum._internal.resetCacheForTests();
	const dir = makeTempFontDir();
	try {
		fs.writeFileSync(path.join(dir, 'a.ttf'), buildTTF({ family: 'A', style: 'Regular' }));
		const json1 = fontEnum.getFonts({ directories: [dir] });
		fontEnum._internal.resetCacheForTests();
		const json2 = fontEnum.getFonts({ directories: [dir] });
		assert.equal(json1, json2, 'getFonts should be deterministic for the same directory');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('getFonts() reuses parsed faces for unchanged files', () => {
	fontEnum._internal.resetCacheForTests();
	const dir = makeTempFontDir();
	try {
		fs.writeFileSync(path.join(dir, 'a.ttf'), buildTTF({ family: 'A', style: 'Regular' }));
		fs.writeFileSync(path.join(dir, 'b.ttf'), buildTTF({ family: 'B', style: 'Regular' }));

		fontEnum.getFonts({ directories: [dir] });
		const afterFirst = fontEnum._internal.getParsedFileCount();
		assert.equal(afterFirst, 2, 'first scan should parse both files');

		// Same files, same mtimes: no file should be parsed again.
		fontEnum.getFonts({ directories: [dir] });
		fontEnum.getFonts({ directories: [dir] });
		assert.equal(fontEnum._internal.getParsedFileCount(), afterFirst,
			'unchanged files must not be re-parsed on warm getFonts() calls');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('getFontFilesPayload() reuses the cache on repeat calls', () => {
	fontEnum._internal.resetCacheForTests();
	const dir = makeTempFontDir();
	try {
		fs.writeFileSync(path.join(dir, 'a.ttf'), buildTTF({ family: 'A', style: 'Regular' }));
		fontEnum.getFontFilesPayload({ directories: [dir] });
		const afterFirst = fontEnum._internal.getParsedFileCount();
		assert.equal(afterFirst, 1);

		fontEnum.getFontFilesPayload({ directories: [dir] });
		assert.equal(fontEnum._internal.getParsedFileCount(), afterFirst,
			'unchanged files must not be re-parsed on warm payload calls');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('getFonts() re-parses only a modified file', () => {
	fontEnum._internal.resetCacheForTests();
	const dir = makeTempFontDir();
	try {
		const a = path.join(dir, 'a.ttf');
		const b = path.join(dir, 'b.ttf');
		fs.writeFileSync(a, buildTTF({ family: 'A', style: 'Regular' }));
		fs.writeFileSync(b, buildTTF({ family: 'B', style: 'Regular' }));
		fontEnum.getFonts({ directories: [dir] });
		const afterFirst = fontEnum._internal.getParsedFileCount();

		fs.writeFileSync(a, buildTTF({ family: 'A2', style: 'Regular' }));
		bumpMtime(a, 60000);

		const parsed = JSON.parse(fontEnum.getFonts({ directories: [dir] }));
		assert.equal(fontEnum._internal.getParsedFileCount(), afterFirst + 1,
			'only the modified file should be re-parsed');
		assert.equal(parsed[a][0].family, 'A2');
		assert.equal(parsed[b][0].family, 'B', 'unchanged file keeps its cached faces');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('getFonts() drops deleted files without re-parsing others', () => {
	fontEnum._internal.resetCacheForTests();
	const dir = makeTempFontDir();
	try {
		const a = path.join(dir, 'a.ttf');
		const b = path.join(dir, 'b.ttf');
		fs.writeFileSync(a, buildTTF({ family: 'A', style: 'Regular' }));
		fs.writeFileSync(b, buildTTF({ family: 'B', style: 'Regular' }));
		fontEnum.getFonts({ directories: [dir] });
		const afterFirst = fontEnum._internal.getParsedFileCount();

		fs.unlinkSync(b);
		const parsed = JSON.parse(fontEnum.getFonts({ directories: [dir] }));
		assert.deepEqual(Object.keys(parsed), [a]);
		assert.equal(fontEnum._internal.getParsedFileCount(), afterFirst,
			'deletion should not trigger re-parsing');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('getFonts() parses newly added files only', () => {
	fontEnum._internal.resetCacheForTests();
	const dir = makeTempFontDir();
	try {
		fs.writeFileSync(path.join(dir, 'a.ttf'), buildTTF({ family: 'A', style: 'Regular' }));
		fontEnum.getFonts({ directories: [dir] });
		const afterFirst = fontEnum._internal.getParsedFileCount();

		const added = path.join(dir, 'added.ttf');
		fs.writeFileSync(added, buildTTF({ family: 'Added', style: 'Regular' }));
		const parsed = JSON.parse(fontEnum.getFonts({ directories: [dir] }));
		assert.equal(fontEnum._internal.getParsedFileCount(), afterFirst + 1,
			'only the new file should be parsed');
		assert.equal(parsed[added][0].family, 'Added');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('persistent cache reuses parsed faces across simulated restarts', () => {
	fontEnum._internal.resetCacheForTests();
	const dir = makeTempFontDir();
	const cacheDir = makeTempFontDir();
	const cacheFile = path.join(cacheDir, 'fonts-cache.json');
	try {
		const a = path.join(dir, 'a.ttf');
		const b = path.join(dir, 'b.ttf');
		fs.writeFileSync(a, buildTTF({ family: 'A', style: 'Regular' }));
		fs.writeFileSync(b, buildTTF({ family: 'B', style: 'Regular' }));

		fontEnum.getFonts({ directories: [dir], cacheFile });
		assert.equal(fontEnum._internal.getParsedFileCount(), 2, 'first process parses both');

		// Simulate a fresh process: drop in-memory state, keep the cache file.
		fontEnum._internal.resetCacheForTests();
		const parsed = JSON.parse(fontEnum.getFonts({ directories: [dir], cacheFile }));
		assert.equal(fontEnum._internal.getParsedFileCount(), 0,
			'a new process should reuse the persistent cache');
		assert.equal(Object.keys(parsed).length, 2);
		assert.equal(parsed[a][0].family, 'A');
		assert.equal(parsed[b][0].family, 'B');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
		fs.rmSync(cacheDir, { recursive: true, force: true });
	}
});

test('persistent cache invalidates only the modified file', () => {
	fontEnum._internal.resetCacheForTests();
	const dir = makeTempFontDir();
	const cacheDir = makeTempFontDir();
	const cacheFile = path.join(cacheDir, 'fonts-cache.json');
	try {
		const a = path.join(dir, 'a.ttf');
		const b = path.join(dir, 'b.ttf');
		fs.writeFileSync(a, buildTTF({ family: 'A', style: 'Regular' }));
		fs.writeFileSync(b, buildTTF({ family: 'B', style: 'Regular' }));
		fontEnum.getFonts({ directories: [dir], cacheFile });

		fontEnum._internal.resetCacheForTests();
		fs.writeFileSync(a, buildTTF({ family: 'A2', style: 'Regular' }));
		bumpMtime(a, 60000);

		const parsed = JSON.parse(fontEnum.getFonts({ directories: [dir], cacheFile }));
		assert.equal(fontEnum._internal.getParsedFileCount(), 1,
			'only the changed file should be parsed');
		assert.equal(parsed[a][0].family, 'A2');
		assert.equal(parsed[b][0].family, 'B', 'unchanged file comes from the persistent cache');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
		fs.rmSync(cacheDir, { recursive: true, force: true });
	}
});

test('persistent cache can be disabled and does not write a file', () => {
	fontEnum._internal.resetCacheForTests();
	const dir = makeTempFontDir();
	const cacheDir = makeTempFontDir();
	const cacheFile = path.join(cacheDir, 'fonts-cache.json');
	try {
		fs.writeFileSync(path.join(dir, 'a.ttf'), buildTTF({ family: 'A', style: 'Regular' }));
		fontEnum.getFonts({ directories: [dir], cacheFile, persistentCache: false });
		assert.equal(fs.existsSync(cacheFile), false, 'disabled cache must not write');

		fontEnum._internal.resetCacheForTests();
		fontEnum.getFonts({ directories: [dir], cacheFile, persistentCache: false });
		assert.equal(fontEnum._internal.getParsedFileCount(), 1,
			'disabled cache must re-parse on each process');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
		fs.rmSync(cacheDir, { recursive: true, force: true });
	}
});

test('corrupt persistent cache is ignored and rebuilt', () => {
	fontEnum._internal.resetCacheForTests();
	const dir = makeTempFontDir();
	const cacheDir = makeTempFontDir();
	const cacheFile = path.join(cacheDir, 'fonts-cache.json');
	try {
		const a = path.join(dir, 'a.ttf');
		fs.writeFileSync(a, buildTTF({ family: 'A', style: 'Regular' }));
		fs.writeFileSync(cacheFile, 'not valid json');

		const parsed = JSON.parse(fontEnum.getFonts({ directories: [dir], cacheFile }));
		assert.equal(fontEnum._internal.getParsedFileCount(), 1);
		assert.equal(parsed[a][0].family, 'A');

		const rebuilt = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
		assert.equal(rebuilt.entries[a].faces[0].family, 'A');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
		fs.rmSync(cacheDir, { recursive: true, force: true });
	}
});

test('persistent cache prunes deleted files without re-parsing survivors', () => {
	fontEnum._internal.resetCacheForTests();
	const dir = makeTempFontDir();
	const cacheDir = makeTempFontDir();
	const cacheFile = path.join(cacheDir, 'fonts-cache.json');
	try {
		const a = path.join(dir, 'a.ttf');
		const b = path.join(dir, 'b.ttf');
		fs.writeFileSync(a, buildTTF({ family: 'A', style: 'Regular' }));
		fs.writeFileSync(b, buildTTF({ family: 'B', style: 'Regular' }));
		fontEnum.getFonts({ directories: [dir], cacheFile });

		fontEnum._internal.resetCacheForTests();
		fs.unlinkSync(b);
		fontEnum.getFonts({ directories: [dir], cacheFile });
		assert.equal(fontEnum._internal.getParsedFileCount(), 0);

		const saved = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
		assert.deepEqual(Object.keys(saved.entries), [a]);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
		fs.rmSync(cacheDir, { recursive: true, force: true });
	}
});

test('getModifiedFonts reuses the persistent cache on first call in a new process', () => {
	fontEnum._internal.resetCacheForTests();
	const dir = makeTempFontDir();
	const cacheDir = makeTempFontDir();
	const cacheFile = path.join(cacheDir, 'fonts-cache.json');
	try {
		const a = path.join(dir, 'a.ttf');
		fs.writeFileSync(a, buildTTF({ family: 'A', style: 'Regular' }));
		fontEnum.getFonts({ directories: [dir], cacheFile });

		// New process: the first modified-fonts call still reports everything,
		// but it should come from the cache rather than a re-parse.
		fontEnum._internal.resetCacheForTests();
		const first = JSON.parse(fontEnum.getModifiedFonts({ directories: [dir], cacheFile }));
		assert.equal(fontEnum._internal.getParsedFileCount(), 0,
			'first call in a new process should reuse the persistent cache');
		assert.deepEqual(Object.keys(first), [a]);

		const second = JSON.parse(fontEnum.getModifiedFonts({ directories: [dir], cacheFile }));
		assert.deepEqual(second, {}, 'subsequent call reports no changes');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
		fs.rmSync(cacheDir, { recursive: true, force: true });
	}
});

test('persistent discovery skips the filesystem scan on a later process', () => {
	fontEnum._internal.resetCacheForTests();
	const dir = makeTempFontDir();
	const cacheDir = makeTempFontDir();
	const cacheFile = path.join(cacheDir, 'fonts-cache.json');
	try {
		fs.writeFileSync(path.join(dir, 'a.ttf'), buildTTF({ family: 'A', style: 'Regular' }));
		fontEnum.getFonts({ directories: [dir], cacheFile });
		assert.equal(fontEnum._internal.getDiscoveryCount(), 1, 'first process scans');

		// New process, unchanged directory: the saved file list is reused.
		fontEnum._internal.resetCacheForTests();
		JSON.parse(fontEnum.getFonts({ directories: [dir], cacheFile }));
		assert.equal(fontEnum._internal.getDiscoveryCount(), 0,
			'a new process should reuse the persistent discovery list');
		assert.equal(fontEnum._internal.getParsedFileCount(), 0);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
		fs.rmSync(cacheDir, { recursive: true, force: true });
	}
});

test('persistent discovery rescans when a font is added or removed', () => {
	fontEnum._internal.resetCacheForTests();
	const dir = makeTempFontDir();
	const cacheDir = makeTempFontDir();
	const cacheFile = path.join(cacheDir, 'fonts-cache.json');
	try {
		const a = path.join(dir, 'a.ttf');
		fs.writeFileSync(a, buildTTF({ family: 'A', style: 'Regular' }));
		fontEnum.getFonts({ directories: [dir], cacheFile });

		// Add a font: the directory mtime changes, forcing a fresh scan.
		fontEnum._internal.resetCacheForTests();
		const b = path.join(dir, 'b.ttf');
		fs.writeFileSync(b, buildTTF({ family: 'B', style: 'Regular' }));
		bumpDirMtime(dir);
		const afterAdd = JSON.parse(fontEnum.getFonts({ directories: [dir], cacheFile }));
		assert.equal(fontEnum._internal.getDiscoveryCount(), 1, 'new files force a rescan');
		assert.equal(afterAdd[b][0].family, 'B');

		// Remove it again: also a directory change. Use a distinct future
		// timestamp so this cannot collide with the previous bump within the
		// same clock tick.
		fontEnum._internal.resetCacheForTests();
		fs.unlinkSync(b);
		bumpDirMtime(dir, 120000);
		const afterRemove = JSON.parse(fontEnum.getFonts({ directories: [dir], cacheFile }));
		assert.equal(fontEnum._internal.getDiscoveryCount(), 1, 'deletions force a rescan');
		assert.deepEqual(Object.keys(afterRemove), [a]);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
		fs.rmSync(cacheDir, { recursive: true, force: true });
	}
});

test('persistent discovery refreshes directory mtimes even when the file list is unchanged', () => {
	fontEnum._internal.resetCacheForTests();
	const dir = makeTempFontDir();
	const cacheDir = makeTempFontDir();
	const cacheFile = path.join(cacheDir, 'fonts-cache.json');
	try {
		fs.writeFileSync(path.join(dir, 'a.ttf'), buildTTF({ family: 'A', style: 'Regular' }));
		fontEnum.getFonts({ directories: [dir], cacheFile });

		// Touch the directory without changing its contents (e.g. a non-font file
		// was created and removed). The next process must rescan once, then save
		// the new mtime so it does not rescan forever.
		fontEnum._internal.resetCacheForTests();
		const later = new Date(Date.now() + 60000);
		fs.utimesSync(dir, later, later);
		fontEnum.getFonts({ directories: [dir], cacheFile });
		assert.equal(fontEnum._internal.getDiscoveryCount(), 1);

		fontEnum._internal.resetCacheForTests();
		fontEnum.getFonts({ directories: [dir], cacheFile });
		assert.equal(fontEnum._internal.getDiscoveryCount(), 0,
			'refreshed mtimes should be persisted for the next process');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
		fs.rmSync(cacheDir, { recursive: true, force: true });
	}
});

test('an aged persistent discovery record is refreshed once, not rescanned every launch', () => {
	fontEnum._internal.resetCacheForTests();
	const dir = makeTempFontDir();
	const cacheDir = makeTempFontDir();
	const cacheFile = path.join(cacheDir, 'fonts-cache.json');
	try {
		fs.writeFileSync(path.join(dir, 'a.ttf'), buildTTF({ family: 'A', style: 'Regular' }));
		fontEnum.getFonts({ directories: [dir], cacheFile });

		// Age the record past the 24 h trust window, as happens to a machine
		// that did not launch Figma for a day.
		const state = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
		state.discovery.savedAt = Date.now() - 25 * 60 * 60 * 1000;
		fs.writeFileSync(cacheFile, JSON.stringify(state));

		fontEnum._internal.resetCacheForTests();
		fontEnum.getFonts({ directories: [dir], cacheFile });
		assert.equal(fontEnum._internal.getDiscoveryCount(), 1, 'an expired record is rebuilt once');

		const refreshed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
		assert.ok(Date.now() - refreshed.discovery.savedAt < 60 * 1000,
			'the rebuilt record must be persisted with a fresh savedAt');

		fontEnum._internal.resetCacheForTests();
		fontEnum.getFonts({ directories: [dir], cacheFile });
		assert.equal(fontEnum._internal.getDiscoveryCount(), 0,
			'a refreshed record must be reused by the next process');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
		fs.rmSync(cacheDir, { recursive: true, force: true });
	}
});

test('persistent discovery is scoped to the scanned directories', () => {
	fontEnum._internal.resetCacheForTests();
	const dirA = makeTempFontDir();
	const dirB = makeTempFontDir();
	const cacheDir = makeTempFontDir();
	const cacheFile = path.join(cacheDir, 'fonts-cache.json');
	try {
		const a = path.join(dirA, 'a.ttf');
		const b = path.join(dirB, 'b.ttf');
		fs.writeFileSync(a, buildTTF({ family: 'A', style: 'Regular' }));
		fs.writeFileSync(b, buildTTF({ family: 'B', style: 'Regular' }));

		fontEnum.getFonts({ directories: [dirA], cacheFile });
		fontEnum._internal.resetCacheForTests();

		const scanned = JSON.parse(fontEnum.getFonts({ directories: [dirB], cacheFile }));
		assert.equal(fontEnum._internal.getDiscoveryCount(), 1,
			'a different directory scope must not reuse another list');
		assert.deepEqual(Object.keys(scanned), [b]);
	} finally {
		fs.rmSync(dirA, { recursive: true, force: true });
		fs.rmSync(dirB, { recursive: true, force: true });
		fs.rmSync(cacheDir, { recursive: true, force: true });
	}
});
