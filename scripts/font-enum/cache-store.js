'use strict';

// Persistent, versioned cache of parsed font metadata and font discovery.
//
// Font files change rarely, but parsing hundreds of them and re-running
// `fc-list` on every launch is pure startup cost. This store saves:
//   - entries: parsed faces keyed by path + mtime + size
//   - discovery: the discovered file list plus parent-directory mtimes, so a
//     later process can skip fc-list when the directories are unchanged.
//
// Design constraints:
// - Pure JS / JSON only: no native dependency to match against Electron's ABI.
// - Entries are only consulted for paths discovered by the scanner, so the
//   store never becomes an arbitrary file index.
// - Writes are atomic (temp file + rename) and owner-only (0600).
// - A corrupt, truncated, or future-version cache is ignored and rebuilt.

const fs = require('fs');
const os = require('os');
const path = require('path');

// Bump SCHEMA_VERSION when the on-disk envelope changes.
// Bump PARSER_VERSION when parseFace() output semantics change; it invalidates
// every cached entry so users do not get stale metadata after a parser fix.
const SCHEMA_VERSION = 1;
const PARSER_VERSION = 1;

// Defensive cap: refuse to load a cache file larger than this (bytes).
const MAX_CACHE_BYTES = 32 * 1024 * 1024;

function resolveCacheFile(options) {
	if (options && options.cacheFile) return options.cacheFile;
	if (process.env.FIGMA_FONT_CACHE_FILE) return process.env.FIGMA_FONT_CACHE_FILE;
	const base = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
	return path.join(base, 'figma-desktop-linux', 'fonts-cache.json');
}

// Figma's IFontFigmaItem contract, as produced by ttf-parser.parseFace().
function isValidFace(face) {
	return Boolean(face) && typeof face === 'object'
		&& typeof face.postscript === 'string'
		&& typeof face.family === 'string'
		&& typeof face.id === 'string'
		&& typeof face.style === 'string'
		&& typeof face.weight === 'number'
		&& typeof face.stretch === 'number'
		&& typeof face.italic === 'boolean';
}

function isValidEntry(entry) {
	return Boolean(entry) && typeof entry === 'object'
		&& typeof entry.mtimeMs === 'number'
		&& typeof entry.size === 'number'
		&& Array.isArray(entry.faces)
		&& entry.faces.every(isValidFace);
}

// A discovery record is trusted only if every path is a non-empty string and
// every directory mtime is finite. Any malformed field invalidates the whole
// record so the next call falls back to a fresh fc-list/walk.
function normalizeDiscovery(discovery) {
	if (!discovery || typeof discovery !== 'object') return null;
	if (!Array.isArray(discovery.paths) || typeof discovery.savedAt !== 'number'
		|| !Number.isFinite(discovery.savedAt) || !discovery.dirMtimes
		|| typeof discovery.dirMtimes !== 'object'
		|| typeof discovery.scope !== 'string' || discovery.scope.length === 0) {
		return null;
	}

	const paths = [];
	for (const p of discovery.paths) {
		if (typeof p !== 'string' || p.length === 0) return null;
		paths.push(p);
	}

	const dirMtimes = {};
	for (const [dir, mtime] of Object.entries(discovery.dirMtimes)) {
		if (typeof dir !== 'string' || dir.length === 0
			|| typeof mtime !== 'number' || !Number.isFinite(mtime)) {
			return null;
		}
		dirMtimes[dir] = mtime;
	}

	return { paths, dirMtimes, savedAt: discovery.savedAt, scope: discovery.scope };
}

// Build a discovery record for a set of font file paths. Parent directories are
// derived from the files, so additions/removals in any directory that currently
// contributes fonts change a watched mtime. `watchDirs` lets callers also watch
// roots that currently contain no fonts (otherwise a first font installed there
// could be missed until the max age). `scope` identifies which scan produced
// the list (default search path vs. explicit directories) so records are never
// reused across different scans.
function buildDiscovery(paths, now = Date.now(), scope = 'default', watchDirs = []) {
	const dirs = new Set(watchDirs);
	for (const p of paths) dirs.add(path.dirname(p));

	const dirMtimes = {};
	for (const dir of dirs) {
		try {
			const st = fs.statSync(dir);
			if (st.isDirectory()) dirMtimes[dir] = st.mtimeMs;
		} catch {
			// Unreadable directory: omit it. Per-file stat still validates entries.
		}
	}
	return { paths: paths.slice(), dirMtimes, savedAt: now, scope };
}

function samePathSets(a, b) {
	if (a.length !== b.length) return false;
	const set = new Set(a);
	for (const p of b) if (!set.has(p)) return false;
	return true;
}

function discoveryEqual(a, b) {
	if (!a || !b) return false;
	if (a.scope !== b.scope) return false;
	if (!samePathSets(a.paths, b.paths)) return false;
	const keysA = Object.keys(a.dirMtimes);
	const keysB = Object.keys(b.dirMtimes);
	if (keysA.length !== keysB.length) return false;
	for (const key of keysB) {
		if (a.dirMtimes[key] !== b.dirMtimes[key]) return false;
	}
	return true;
}

// True when the record is for `scope`, within maxAgeMs, and every watched
// directory still exists with the same mtime. Content edits do not change
// directory mtimes and are caught by the per-file stat pass instead.
function isDiscoveryFresh(discovery, maxAgeMs, now = Date.now(), scope = 'default') {
	if (!discovery || typeof discovery.savedAt !== 'number') return false;
	if (discovery.scope !== scope) return false;
	if (now - discovery.savedAt > maxAgeMs) return false;
	for (const [dir, mtime] of Object.entries(discovery.dirMtimes)) {
		try {
			const st = fs.statSync(dir);
			if (!st.isDirectory() || st.mtimeMs !== mtime) return false;
		} catch {
			return false;
		}
	}
	return true;
}

// Returns { entries: Map<path, entry>, discovery: record|null }.
// Missing/invalid -> empty entries and null discovery.
function loadCacheState(file) {
	if (!file) return { entries: new Map(), discovery: null };
	let raw;
	try {
		const st = fs.statSync(file);
		if (!st.isFile() || st.size > MAX_CACHE_BYTES) return { entries: new Map(), discovery: null };
		raw = fs.readFileSync(file, 'utf8');
	} catch {
		return { entries: new Map(), discovery: null };
	}

	let data;
	try {
		data = JSON.parse(raw);
	} catch {
		return { entries: new Map(), discovery: null };
	}

	if (!data || data.version !== SCHEMA_VERSION || data.parser !== PARSER_VERSION
		|| !data.entries || typeof data.entries !== 'object') {
		return { entries: new Map(), discovery: null };
	}

	const entries = new Map();
	for (const [p, entry] of Object.entries(data.entries)) {
		if (typeof p === 'string' && p.length > 0 && isValidEntry(entry)) {
			entries.set(p, entry);
		}
	}
	return { entries, discovery: normalizeDiscovery(data.discovery) };
}

function loadCache(file) {
	return loadCacheState(file).entries;
}

// Atomically write entries + optional discovery. Returns true on success.
// Non-fatal on failure: the caller keeps using in-memory data and retries later.
function saveCacheState(file, state) {
	if (!file) return false;
	const dir = path.dirname(file);
	// Include a random suffix: the prewarm worker and the main process share a
	// pid and can save in the same millisecond.
	const unique = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 10)}`;
	const tmp = `${file}.${unique}.tmp`;
	const entries = (state && state.entries) || new Map();
	const discovery = normalizeDiscovery(state && state.discovery);
	let json;
	try {
		const payload = {
			version: SCHEMA_VERSION,
			parser: PARSER_VERSION,
			entries: Object.fromEntries(entries),
		};
		if (discovery) payload.discovery = discovery;
		json = JSON.stringify(payload);
	} catch {
		return false;
	}

	try {
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		fs.writeFileSync(tmp, json, { mode: 0o600 });
		fs.renameSync(tmp, file);
		return true;
	} catch {
		try { fs.unlinkSync(tmp); } catch { /* ignore */ }
		return false;
	}
}

function saveCache(file, entries) {
	return saveCacheState(file, { entries, discovery: null });
}

module.exports = {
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
	_internal: {
		MAX_CACHE_BYTES,
		normalizeDiscovery,
	},
};
