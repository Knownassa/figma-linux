'use strict';

// Best-effort font cache prewarming (Goal 1).
//
// The persistent cache makes a *warm* launch fast, but the very first launch
// still has to parse every font on the synchronous `getFonts()` path. This
// module starts the same scan in a worker thread so the cache can be populated
// in the background. It is scheduled after the first content has loaded (see
// figma-native-stub.js): running it during startup cost ~290 ms of
// time-to-first-content against ~115 ms saved on the first font query. If
// anything goes wrong (no worker support, asar loading quirks, a parse error)
// the worker is simply ignored and the synchronous path behaves exactly as
// before.
//
// Controlled by FIGMA_FONT_PREWARM:
//   auto (default) - prewarm only when the cache file is missing/empty
//   1 / true / on  - always prewarm
//   0 / false / off - never prewarm

const fs = require('fs');
const path = require('path');
const { resolveCacheFile } = require('./cache-store');

let workerThreads = null;
try {
	workerThreads = require('worker_threads');
} catch {
	workerThreads = null;
}

const activeWorkers = new Set();

function prewarmMode(env) {
	const raw = String((env && env.FIGMA_FONT_PREWARM) || 'auto').trim().toLowerCase();
	if (raw === '0' || raw === 'false' || raw === 'off' || raw === 'no') return 'off';
	if (raw === '1' || raw === 'true' || raw === 'on' || raw === 'yes') return 'always';
	return 'auto';
}

function cacheFileHasContent(file) {
	try {
		return fs.statSync(file).size > 0;
	} catch {
		return false;
	}
}

// Start a background scan. Returns { worker, promise } or null when disabled,
// skipped, or worker threads are unavailable. The promise always resolves
// (never rejects) with a small status object.
function startFontPrewarm(options = {}, deps = {}) {
	const env = options.env || process.env;
	const mode = options.mode || prewarmMode(env);
	if (mode === 'off') return null;
	// No point warming a cache the scanner is told to ignore.
	if (!options.cacheFile && env.FIGMA_FONT_CACHE_DISABLED === '1') return null;

	const WorkerCtor = deps.Worker || (workerThreads && workerThreads.Worker);
	if (typeof WorkerCtor !== 'function') return null;

	const cacheFile = options.cacheFile || resolveCacheFile(options);
	// A warm cache already makes the first getFonts() fast, so 'auto' only pays
	// for a worker on what looks like a cold start.
	if (mode === 'auto' && cacheFileHasContent(cacheFile)) return null;

	const workerPath = deps.workerPath || path.join(__dirname, 'prewarm-worker.js');
	const workerData = {
		cacheFile,
		directories: options.directories,
		useFcList: options.useFcList,
	};

	let worker;
	try {
		worker = new WorkerCtor(workerPath, { workerData });
	} catch {
		return null;
	}

	activeWorkers.add(worker);
	// Never keep the process alive just for prewarming.
	if (typeof worker.unref === 'function') worker.unref();

	const promise = new Promise((resolve) => {
		let settled = false;
		const finish = (value) => {
			if (settled) return;
			settled = true;
			activeWorkers.delete(worker);
			resolve(value);
		};
		worker.once('message', (message) => {
			finish(message && typeof message === 'object' ? message : { ok: true });
		});
		worker.once('error', (err) => {
			finish({ ok: false, error: String((err && err.message) || err) });
		});
		worker.once('exit', (code) => finish({ ok: code === 0, code }));
	});

	return { worker, promise };
}

function stopFontPrewarm(handle) {
	if (!handle || !handle.worker) return;
	activeWorkers.delete(handle.worker);
	try {
		handle.worker.terminate();
	} catch {
		// Already gone.
	}
}

function resetFontPrewarmForTests() {
	for (const worker of activeWorkers) {
		try {
			worker.terminate();
		} catch {
			// Already gone.
		}
	}
	activeWorkers.clear();
}

module.exports = {
	startFontPrewarm,
	stopFontPrewarm,
	prewarmMode,
	resetFontPrewarmForTests,
};
