'use strict';

// Repeatable benchmark for the font enumerator (Goal 1: startup performance).
//
// Usage:
//   node scripts/font-enum/bench.js [iterations]
//
// Prints JSON so results can be diffed between commits. Run on the same
// machine / power profile when comparing, and note that cold-disk numbers are
// dominated by the OS page cache after the first run.
//
// The benchmark redirects the persistent cache to a temp file, so it never
// reads or writes the user's real ~/.cache entry.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const fontEnum = require('./index');
const { findFontFiles, statMTimes } = require('./scanner');

const iterations = Number(process.argv[2] || 10);

function hr() {
	return process.hrtime.bigint();
}

function ms(a, b) {
	return Number(b - a) / 1e6;
}

function stats(samples) {
	const sorted = samples.slice().sort((a, b) => a - b);
	const sum = sorted.reduce((x, y) => x + y, 0);
	const pct = (p) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
	return {
		min: +sorted[0].toFixed(2),
		median: +pct(50).toFixed(2),
		mean: +(sum / sorted.length).toFixed(2),
		p90: +pct(90).toFixed(2),
		max: +sorted[sorted.length - 1].toFixed(2),
	};
}

function time(fn) {
	const start = hr();
	const out = fn();
	return { ms: ms(start, hr()), out };
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'figma-font-bench-'));
const cacheFile = path.join(tmpDir, 'fonts-cache.json');
const previousCacheEnv = process.env.FIGMA_FONT_CACHE_FILE;
process.env.FIGMA_FONT_CACHE_FILE = cacheFile;

try {
	// Isolate the two components of a scan: discovery (fc-list/walk) and stat.
	fontEnum._internal.resetCacheForTests();
	const discover = [];
	const statTimes = [];
	for (let i = 0; i < iterations; i++) {
		const d = time(() => findFontFiles());
		discover.push(d.ms);
		statTimes.push(time(() => statMTimes(d.out)).ms);
	}

	// True first run: no in-memory state and no cache file yet.
	fontEnum._internal.resetCacheForTests();
	const cold = time(() => fontEnum.getFonts());
	const coldParsed = fontEnum._internal.getParsedFileCount();
	const coldDiscoveries = fontEnum._internal.getDiscoveryCount();

	// Warm calls within the same process (discovery TTL + in-memory parse cache).
	const warm = [];
	for (let i = 0; i < iterations; i++) warm.push(time(() => fontEnum.getFonts()).ms);
	const warmParsed = fontEnum._internal.getParsedFileCount();
	const warmDiscoveries = fontEnum._internal.getDiscoveryCount();

	const payload = [];
	for (let i = 0; i < iterations; i++) payload.push(time(() => fontEnum.getFontFilesPayload()).ms);

	const modifiedAt = [];
	for (let i = 0; i < iterations; i++) modifiedAt.push(time(() => fontEnum.getFontsModifiedAt()).ms);

	// Simulate a new process: the cache file written above is loaded instead of
	// re-parsing. This is the metric the persistent cache is meant to improve.
	fontEnum._internal.resetCacheForTests();
	const reload = time(() => fontEnum.getFonts());
	const reloadParsed = fontEnum._internal.getParsedFileCount();
	const reloadDiscoveries = fontEnum._internal.getDiscoveryCount();

	const discovered = findFontFiles();
	console.log(JSON.stringify({
		fontFilesDiscovered: discovered.length,
		pathsWithFaces: Object.keys(JSON.parse(cold.out)).length,
		iterations,
		findFontFiles_ms: stats(discover),
		statMTimes_ms: stats(statTimes),
		getFonts_cold_ms: +cold.ms.toFixed(2),
		getFonts_cold_parsedFiles: coldParsed,
		getFonts_cold_discoveries: coldDiscoveries,
		getFonts_warm_ms: stats(warm),
		getFonts_warm_parsedFiles: warmParsed,
		getFonts_warm_discoveries: warmDiscoveries,
		getFonts_reload_ms: +reload.ms.toFixed(2),
		getFonts_reload_parsedFiles: reloadParsed,
		getFonts_reload_discoveries: reloadDiscoveries,
		getFontFilesPayload_warm_ms: stats(payload),
		getFontsModifiedAt_warm_ms: stats(modifiedAt),
	}, null, 2));
} finally {
	if (previousCacheEnv === undefined) delete process.env.FIGMA_FONT_CACHE_FILE;
	else process.env.FIGMA_FONT_CACHE_FILE = previousCacheEnv;
	fs.rmSync(tmpDir, { recursive: true, force: true });
}
