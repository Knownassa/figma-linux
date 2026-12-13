'use strict';

const { findFontFiles, statMTimes, statFontFiles, defaultDirectories } = require('./scanner');
const { parseAnyFontFileSync } = require('./ttc-parser');
const {
	resolveCacheFile,
	loadCacheState,
	saveCacheState,
	buildDiscovery,
	isDiscoveryFresh,
	discoveryEqual,
	samePathSets,
} = require('./cache-store');

// Module-level cache.
// State:
//   cachedFonts: Map<filePath, IFontFigmaItem[]>
//   cachedMTimes: Map<filePath, mtimeMs>
//   lastScanAt: number  (mtime threshold for getModifiedFonts; 0 means "never scanned")
//   parsedFileCount: number  (font files actually parsed; test/benchmark aid)
let cachedFonts = new Map();
let cachedMTimes = new Map();
let lastScanAt = 0;
let parsedFileCount = 0;
// Number of times the filesystem/fc-list was actually scanned (test/bench aid).
let discoveryCount = 0;

// Short-lived cache for the *system* font file list (the expensive fc-list
// spawn / directory walk). Figma queries fonts several times in a burst at
// startup and while serving font-file requests, so re-running discovery on
// every call wastes tens of milliseconds. Parsing is still incremental and
// stat-based, so edits/deletions are picked up immediately; only brand-new
// files can lag by up to this TTL on the default search path. Explicit
// `directories`/`useFcList` callers bypass the TTL so tests and one-off scans
// remain exact.
const DEFAULT_DISCOVERY_TTL_MS = 1000;

// Persistent discovery (the fc-list result) is trusted for at most this long
// even if no watched directory changed. It mainly bounds the rare case where a
// font appears in a directory that contributed no fonts when the list was
// saved (so it is not in the watched set). A day is far cheaper than a startup
// fc-list on every launch, while still self-healing quickly.
const DEFAULT_DISCOVERY_MAX_AGE_MS = 24 * 60 * 60 * 1000;

let discoveryCache = null; // { at: number, paths: string[] }

// Persistent cache (loaded lazily on first cached scan). `diskState` holds both
// parsed entries and the discovery record; tests reset it to simulate a new
// process while keeping the cache file in place.
let diskState = null; // { entries: Map, discovery: record|null } | null
let diskCacheFile = null;

function resetCacheForTests() {
	cachedFonts = new Map();
	cachedMTimes = new Map();
	lastScanAt = 0;
	parsedFileCount = 0;
	discoveryCount = 0;
	discoveryCache = null;
	diskState = null;
	diskCacheFile = null;
}

function hasExplicitScanOptions(options) {
	return Boolean(options && (options.directories || options.useFcList === false));
}

// Identifies which scan produced a discovery record. A record from one scope
// (e.g. an explicit test directory) must never be reused for another.
function discoveryScope(options) {
	if (!hasExplicitScanOptions(options)) {
		// Include the roots so a changed XDG_DATA_HOME cannot reuse a list saved
		// for a different search path.
		return `default:${JSON.stringify(defaultDirectories())}`;
	}
	if (options && options.directories) {
		return `directories:${JSON.stringify(options.directories)}`;
	}
	return 'manual';
}

// How the paths returned by the last discoverPaths() call were obtained:
// 'fresh' (ran fc-list/walk) or 'disk'/'memory' (reused an earlier list).
let lastDiscoverySource = 'fresh';

function discoverPaths(options, force) {
	const now = Date.now();
	const explicit = hasExplicitScanOptions(options);

	// In-memory TTL only for the default search path; explicit scans are exact.
	if (!force && !explicit && discoveryCache && now - discoveryCache.at < DEFAULT_DISCOVERY_TTL_MS) {
		lastDiscoverySource = discoveryCache.source;
		return discoveryCache.paths;
	}

	// Reuse the persisted list when it matches this scan and no watched
	// directory changed. This skips the fc-list spawn on a later process.
	if (!force && persistentCacheEnabled(options)) {
		const state = ensureDiskCache(options);
		if (isDiscoveryFresh(state.discovery, DEFAULT_DISCOVERY_MAX_AGE_MS, now, discoveryScope(options))) {
			discoveryCache = { at: now, paths: state.discovery.paths, source: 'disk' };
			lastDiscoverySource = 'disk';
			return state.discovery.paths;
		}
	}

	const paths = findFontFiles(options);
	discoveryCount++;
	discoveryCache = { at: now, paths, source: 'fresh' };
	lastDiscoverySource = 'fresh';
	return paths;
}

// Persistent caching is on for the real application scan. Explicit
// `directories` / `useFcList` scans (tests, diagnostics) opt out unless they
// pass a `cacheFile`, so they never read or pollute the user's cache.
function persistentCacheEnabled(options) {
	if (options && options.persistentCache === false) return false;
	if (options && options.cacheFile) return true;
	return !hasExplicitScanOptions(options) && process.env.FIGMA_FONT_CACHE_DISABLED !== '1';
}

function ensureDiskCache(options) {
	if (diskState) return diskState;
	diskCacheFile = resolveCacheFile(options);
	diskState = loadCacheState(diskCacheFile);
	return diskState;
}

function diskEntryMatches(entry, info) {
	return Boolean(entry) && entry.mtimeMs === info.mtimeMs && entry.size === info.size;
}

function commitDiskCache(entries, discovery, changed) {
	diskState = { entries, discovery: discovery || null };
	if (changed) saveCacheState(diskCacheFile, diskState);
}

// Persist parsed entries together with a discovery record. While a scan reuses
// the persisted list ('disk') the existing record is kept as-is; after a fresh
// scan the directory mtimes are recomputed (they may have changed even when the
// file list did not) and only written when something actually differs.
function persistScan(options, paths, entries, entriesChanged) {
	const existing = diskState ? diskState.discovery : null;
	const scope = discoveryScope(options);
	const pathsMatch = Boolean(existing) && existing.scope === scope
		&& samePathSets(existing.paths, paths);

	let discovery = existing;
	if (lastDiscoverySource === 'fresh' || !pathsMatch) {
		// For the default search path also watch the roots themselves, so a font
		// installed where none existed before still invalidates the list.
		const watchDirs = hasExplicitScanOptions(options) ? [] : defaultDirectories();
		const candidate = buildDiscovery(paths, Date.now(), scope, watchDirs);
		if (existing && discoveryEqual(existing, candidate)) {
			// Same content, but always refresh savedAt. A record that aged past
			// DEFAULT_DISCOVERY_MAX_AGE_MS is rebuilt here; if we kept the old
			// savedAt the next launch would rebuild it again (fc-list) and the
			// cache would never become fresh, because discoveryEqual() ignores
			// savedAt. Rebuilding the list once a day is expected; rebuilding it
			// on every launch is the bug this prevents.
			discovery = { ...existing, savedAt: candidate.savedAt };
		} else {
			discovery = candidate;
		}
	}

	const discoveryChanged = !existing || !discoveryEqual(existing, discovery)
		|| existing.savedAt !== discovery.savedAt;
	commitDiskCache(entries, discovery, entriesChanged || discoveryChanged);

	// The on-disk record now matches the in-memory path list, so later calls
	// within the TTL can reuse it without re-statting directories.
	if (discoveryCache && samePathSets(discoveryCache.paths, paths)) {
		discoveryCache.source = 'disk';
	}
}

// Parse one font file, counting how often the (expensive) parser actually runs.
function parseFontFile(filePath) {
	parsedFileCount++;
	return parseAnyFontFileSync(filePath);
}

function buildResultObject(fontMap) {
	const out = {};
	for (const [path, faces] of fontMap.entries()) {
		out[path] = faces;
	}
	return out;
}

function faceWithAgentMetadata(face, modifiedAtMs) {
	return {
		...face,
		modified_at: Math.floor((modifiedAtMs || 0) / 1000),
		user_installed: true,
	};
}

function buildFontFilesObject(fontMap, mtimeMap) {
	const out = {};
	for (const [p, faces] of fontMap.entries()) {
		if (faces.length > 0) {
			const modifiedAtMs = mtimeMap.get(p) || 0;
			out[p] = faces.map((face) => faceWithAgentMetadata(face, modifiedAtMs));
		}
	}
	return out;
}

// Force a complete re-parse of every discovered font file. Kept for diagnostics
// and tests; normal calls should use refreshCache() so unchanged files are reused.
function fullScan(options) {
	const paths = discoverPaths(options, true);
	const mtimes = statMTimes(paths);
	const fonts = new Map();
	for (const p of mtimes.keys()) {
		fonts.set(p, parseFontFile(p));
	}
	cachedFonts = fonts;
	cachedMTimes = mtimes;
	lastScanAt = Date.now();
	return fonts;
}

// Refresh the cache incrementally: discover paths, stat them, and only parse
// files that are new or whose mtime changed. Unchanged files reuse their cached
// faces; deleted files are dropped. This keeps getFonts() cheap on repeat calls
// (Figma queries fonts several times during startup and for each font-file
// request) while still reflecting additions, removals, and edits.
function refreshCache(options) {
	const paths = discoverPaths(options);
	const infos = statFontFiles(paths);
	const useDisk = persistentCacheEnabled(options);
	const state = useDisk ? ensureDiskCache(options) : null;
	const disk = state ? state.entries : null;
	const nextDisk = disk ? new Map() : null;
	let diskChanged = false;

	const fonts = new Map();
	for (const [p, info] of infos.entries()) {
		const previousMtime = cachedMTimes.get(p);
		const diskEntry = disk ? disk.get(p) : null;
		const diskHit = diskEntryMatches(diskEntry, info);
		let faces;

		if (previousMtime === info.mtimeMs && cachedFonts.has(p)) {
			faces = cachedFonts.get(p);
		} else if (diskHit) {
			// Unchanged since a previous process parsed it: reuse without parsing.
			faces = diskEntry.faces;
		} else {
			faces = parseFontFile(p);
		}
		fonts.set(p, faces);

		if (nextDisk) {
			if (diskHit) {
				nextDisk.set(p, diskEntry);
			} else {
				nextDisk.set(p, { mtimeMs: info.mtimeMs, size: info.size, faces });
				diskChanged = true;
			}
		}
	}

	cachedFonts = fonts;
	cachedMTimes = new Map();
	for (const [p, info] of infos.entries()) cachedMTimes.set(p, info.mtimeMs);
	lastScanAt = Date.now();

	if (nextDisk) {
		if (nextDisk.size !== (disk ? disk.size : 0)) diskChanged = true;
		persistScan(options, paths, nextDisk, diskChanged);
	}
	return fonts;
}

// Public API: returns JSON string mirroring desktop_rust.getFonts() contract.
function getFonts(options) {
	const fonts = refreshCache(options);
	// Drop empty arrays from final output to match Figma's expectations
	// (paths with no parseable faces are uninteresting to the renderer).
	const result = {};
	for (const [p, faces] of fonts.entries()) {
		if (faces.length > 0) result[p] = faces;
	}
	return JSON.stringify(result);
}

// Returns JSON matching neetly/figma-agent-linux's /figma/font-files endpoint.
// Figma's web surface probes this localhost helper when the user agent advertises
// a supported desktop OS, so the packaged app exposes the same shape in-process.
function getFontFilesPayload(options) {
	const fonts = refreshCache(options);
	const fontFiles = buildFontFilesObject(fonts, cachedMTimes);
	return JSON.stringify({
		fontFiles,
		modified_at: null,
		modified_fonts: null,
		package: 'figma-agent-linux',
		version: 1,
	});
}

// Returns the most recent mtime across known font files (in ms).
// Cheap: re-stats only, no font parsing. Mirrors desktop_rust.getFontsModifiedAt().
// Uses cached discovery (memory/persistent) rather than forcing fc-list; watched
// directory mtimes invalidate the list when fonts are added or removed, and the
// per-file stat below catches edits.
function getFontsModifiedAt(options) {
	const paths = discoverPaths(options);
	const mtimes = statMTimes(paths);
	let max = 0;
	for (const m of mtimes.values()) if (m > max) max = m;
	// Account for deletions: if a previously-cached file is gone, that's a change too.
	for (const p of cachedMTimes.keys()) {
		if (!mtimes.has(p)) {
			max = Math.max(max, Date.now());
			break;
		}
	}
	return Math.floor(max);
}

// Returns JSON string with only fonts whose mtime > lastScanAt OR whose path is new.
// Updates cache so subsequent calls only return further changes.
function getModifiedFonts(options) {
	const paths = discoverPaths(options, true);
	const infos = statFontFiles(paths);
	const useDisk = persistentCacheEnabled(options);
	const state = useDisk ? ensureDiskCache(options) : null;
	const disk = state ? state.entries : null;
	const nextDisk = disk ? new Map() : null;
	let diskChanged = false;
	const result = {};
	const newCachedFonts = new Map();

	for (const [p, info] of infos.entries()) {
		const previousMtime = cachedMTimes.get(p);
		const isNew = previousMtime === undefined;
		const isChanged = !isNew && info.mtimeMs > previousMtime;
		const diskEntry = disk ? disk.get(p) : null;
		const diskHit = diskEntryMatches(diskEntry, info);
		let faces;

		if (isNew || isChanged) {
			// On a fresh process a "new" file may already be in the persistent
			// cache, so reuse it instead of parsing again.
			faces = diskHit ? diskEntry.faces : parseFontFile(p);
			if (faces.length > 0) {
				result[p] = faces;
				newCachedFonts.set(p, faces);
			} else {
				newCachedFonts.set(p, []);
			}
		} else {
			faces = cachedFonts.get(p) || [];
			newCachedFonts.set(p, faces);
		}

		if (nextDisk) {
			if (diskHit) {
				nextDisk.set(p, diskEntry);
			} else {
				nextDisk.set(p, { mtimeMs: info.mtimeMs, size: info.size, faces });
				diskChanged = true;
			}
		}
	}

	cachedFonts = newCachedFonts;
	cachedMTimes = new Map();
	for (const [p, info] of infos.entries()) cachedMTimes.set(p, info.mtimeMs);
	lastScanAt = Date.now();

	if (nextDisk) {
		if (nextDisk.size !== (disk ? disk.size : 0)) diskChanged = true;
		persistScan(options, paths, nextDisk, diskChanged);
	}
	return JSON.stringify(result);
}

function hasKnownFontFile(filePath) {
	return cachedFonts.has(filePath) && (cachedFonts.get(filePath) || []).length > 0;
}

module.exports = {
	getFonts,
	getFontFilesPayload,
	getFontsModifiedAt,
	getModifiedFonts,
	hasKnownFontFile,
	// Test-only helpers (not part of the public contract).
	_internal: {
		resetCacheForTests,
		buildResultObject,
		buildFontFilesObject,
		fullScan,
		refreshCache,
		getParsedFileCount: () => parsedFileCount,
		getDiscoveryCount: () => discoveryCount,
	},
};
