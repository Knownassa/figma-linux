const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const wrapperPath = path.resolve(__dirname, '../frame-fix-wrapper.js');

const FIXTURE = String.raw`
const Module = require('module');
const wrapperPath = process.env.WRAPPER;
const ozone = process.env.OZONE || 'wayland';

class Emitter {
  constructor() { this._handlers = {}; }
  on(event, fn) { (this._handlers[event] = this._handlers[event] || []).push(fn); return this; }
  once(event, fn) { return this.on(event, fn); }
  emit(event, ...args) { for (const fn of this._handlers[event] || []) fn(...args); }
}

class FakeWindow extends Emitter {
  constructor(options) {
    super();
    this.options = options;
    this.background = options.backgroundColor;
    this.destroyed = false;
    this.webContents = { userAgent: 'default', setUserAgent(ua) { this.userAgent = ua; } };
    this.contentView = { radius: null, setBorderRadius(r) { this.radius = r; } };
    FakeWindow.windows.push(this);
  }
  static fromWebContents() { return null; }
  static getAllWindows() { return FakeWindow.windows; }
  setMenuBarVisibility() {}
  getSize() { return [800, 600]; }
  isDestroyed() { return this.destroyed; }
  isMaximized() { return false; }
  isFullScreen() { return false; }
  getContentBounds() { return { x: 0, y: 0, width: 800, height: 600 }; }
  setSize() {}
  setBackgroundColor(color) { this.background = color; }
  loadURL() { return Promise.resolve(); }
  destroy() { this.destroyed = true; }
}
FakeWindow.windows = [];

const listeners = {};
const app = {
  isReady: () => true,
  whenReady: () => Promise.resolve(),
  on: (event, fn) => { listeners[event] = fn; },
  once: () => {},
  commandLine: { getSwitchValue: (name) => (name === 'ozone-platform' ? ozone : '') },
  getAppMetrics: () => [],
};
const electron = {
  app,
  BrowserWindow: FakeWindow,
  Menu: { setApplicationMenu() {} },
  nativeTheme: { shouldUseDarkColors: true, on() {} },
  ipcMain: { on() {} },
  session: { defaultSession: { registerPreloadScript() {} } },
  webContents: { getAllWebContents: () => [] },
};

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron' || request === 'electron/main') return electron;
  return originalLoad.apply(this, arguments);
};

require(wrapperPath);
const patched = require('electron');

// A contents created outside the patched constructors (popup/webview/inline view).
const popup = { userAgent: 'default', setUserAgent(ua) { this.userAgent = ua; } };
if (listeners['web-contents-created']) listeners['web-contents-created']({}, popup);

const win = new patched.BrowserWindow({
  titleBarStyle: 'default',
  width: 800,
  height: 600,
  backgroundColor: '#383838',
});
win.setBackgroundColor('#383838');

setTimeout(() => {
  console.log(JSON.stringify({
    fallback: app.userAgentFallback,
    popupUa: popup.userAgent,
    winUa: win.webContents.userAgent,
    background: win.background,
    transparent: win.options.transparent,
    roundedCorners: win.options.roundedCorners,
    radius: win.contentView.radius,
    frame: win.options.frame,
  }));
  process.exit(0);
}, 60);
`;

function runFixture(ozone) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'figma-wrapper-'));
  const fixture = path.join(dir, 'fixture.js');
  fs.writeFileSync(fixture, FIXTURE);
  try {
    const result = spawnSync(process.execPath, [fixture], {
      env: { ...process.env, WRAPPER: wrapperPath, OZONE: ozone },
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const line = result.stdout.trim().split('\n').pop();
    return JSON.parse(line);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('Windows User-Agent is applied to every web contents, including popups', () => {
  const out = runFixture('wayland');
  const winUa = /^Mozilla\/5\.0 \(Windows NT 10\.0; Win64; x64\) AppleWebKit\/537\.36 \(KHTML, like Gecko\) Chrome\/\S+ Safari\/537\.36$/;
  assert.match(out.fallback, winUa);
  assert.match(out.popupUa, winUa);
  assert.match(out.winUa, winUa);
});

test('native Wayland keeps the transparent surface and rounded corners after setBackgroundColor', () => {
  const out = runFixture('wayland');
  assert.equal(out.transparent, true);
  assert.equal(out.roundedCorners, true);
  assert.equal(out.frame, false);
  assert.equal(out.background, '#00000000');
  assert.equal(out.radius, 12);
});

test('X11 still allows Figma to change the opaque window background', () => {
  const out = runFixture('x11');
  assert.equal(out.transparent, undefined);
  assert.equal(out.background, '#383838');
  assert.equal(out.radius, null);
});
