'use strict';

const fs = require('fs');
const { parseFace } = require('./ttf-parser');

const TTC_TAG = 0x74746366; // 'ttcf'

// Parse a TrueType/OpenType Collection from an already-open fd.
function parseCollectionFd(fd) {
	const headerBuf = Buffer.allocUnsafe(12);
	const headerRead = fs.readSync(fd, headerBuf, 0, 12, 0);
	if (headerRead < 12) return [];
	const tag = headerBuf.readUInt32BE(0);
	if (tag !== TTC_TAG) return [];
	const numFonts = headerBuf.readUInt32BE(8);
	if (numFonts === 0 || numFonts > 1024) return [];
	const offsetsBuf = Buffer.allocUnsafe(numFonts * 4);
	fs.readSync(fd, offsetsBuf, 0, numFonts * 4, 12);
	const faces = [];
	for (let i = 0; i < numFonts; i++) {
		const faceOffset = offsetsBuf.readUInt32BE(i * 4);
		const face = parseFace(fd, faceOffset);
		if (face) faces.push(face);
	}
	return faces;
}

// Parse a TrueType/OpenType Collection: returns array of face objects.
function parseCollectionSync(filePath) {
	let fd;
	try {
		fd = fs.openSync(filePath, 'r');
	} catch {
		return [];
	}
	try {
		return parseCollectionFd(fd);
	} catch {
		return [];
	} finally {
		try { fs.closeSync(fd); } catch { /* ignore */ }
	}
}

// Sniff a file and dispatch to the right parser. The file is opened once:
// reopening it (and re-reading the signature) used to double the syscalls for
// every single-face font on a cold scan.
function parseAnyFontFileSync(filePath) {
	let fd;
	try {
		fd = fs.openSync(filePath, 'r');
	} catch {
		return [];
	}
	try {
		const sigBuf = Buffer.allocUnsafe(4);
		const n = fs.readSync(fd, sigBuf, 0, 4, 0);
		if (n < 4) return [];
		if (sigBuf.readUInt32BE(0) === TTC_TAG) return parseCollectionFd(fd);
		const face = parseFace(fd, 0);
		return face ? [face] : [];
	} catch {
		return [];
	} finally {
		try { fs.closeSync(fd); } catch { /* ignore */ }
	}
}

module.exports = {
	parseCollectionSync,
	parseAnyFontFileSync,
};
