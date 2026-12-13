'use strict';

// Worker-thread entry point for font prewarming (Goal 1).
//
// Runs the normal font scan off the main thread so the persistent cache is
// populated before the app asks for fonts. Any failure is reported to the
// parent and never affects the synchronous fallback there.

const { parentPort, workerData } = require('worker_threads');

function run() {
	const fontEnum = require('./index');
	const options = {};
	if (workerData && workerData.cacheFile) options.cacheFile = workerData.cacheFile;
	if (workerData && Array.isArray(workerData.directories)) options.directories = workerData.directories;
	if (workerData && workerData.useFcList === false) options.useFcList = false;

	fontEnum.getFonts(options);
	return {
		ok: true,
		discoveries: fontEnum._internal.getDiscoveryCount(),
		parsedFiles: fontEnum._internal.getParsedFileCount(),
	};
}

let result;
try {
	result = run();
} catch (err) {
	result = { ok: false, error: String((err && err.message) || err) };
}

if (parentPort) parentPort.postMessage(result);
