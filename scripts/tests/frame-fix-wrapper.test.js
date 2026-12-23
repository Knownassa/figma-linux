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

class FakeView extends Emitter {
  constructor() {
    super();
    this.bounds = { x: 0, y: 0, width: 800, height: 600 };
    this.radius = null;
    this.children = [];
  }
  getBounds() { return this.bounds; }
  setBounds(bounds) { this.bounds = bounds; this.emit('bounds-changed'); }
  setBorderRadius(radius) { this.radius = radius; }
  addChildView(child) { this.children.push(child); }
  removeChildView(child) { this.children = this.children.filter((c) => c !== child); }
}

let cssSeq = 0;
class FakeWebContentsView extends FakeView {
  constructor() {
    super();
    this.backgroundColor = null;
    const contents = new Emitter();
    contents.userAgent = 'default';
    contents.setUserAgent = (ua) => { contents.userAgent = ua; };
    contents.inserted = new Map();
    contents.insertCSS = async (css) => {
      const key = 'css-' + (++cssSeq);
      contents.inserted.set(key, css);
      return key;
    };
    contents.removeInsertedCSS = async (key) => { contents.inserted.delete(key); };
    contents.isDestroyed = () => false;
    this.webContents = contents;
  }
  setBackgroundColor(color) { this.backgroundColor = color; }
}

class FakeWindow extends Emitter {
  constructor(options) {
    super();
    this.options = options;
    this.background = options.backgroundColor;
    this.destroyed = false;
    this.webContents = { userAgent: 'default', setUserAgent(ua) { this.userAgent = ua; } };
    this.contentView = new FakeView();
    FakeWindow.windows.push(this);
  }
  static fromWebContents() { return null; }
  static getAllWindows() { return FakeWindow.windows; }
  setMenuBarVisibility() {}
  getSize() { return [800, 600]; }
  isDestroyed() { return this.destroyed; }
  isMaximized() { return false; }
  isFullScreen() { return false; }
  getBounds() { return { x: 0, y: 0, width: 800, height: 600 }; }
  setBounds() {}
  getContentBounds() { return { x: 0, y: 0, width: 800, height: 600 }; }
  setSize() {}
  setBackgroundColor(color) { this.background = color; }
  loadURL(url) { this.loadedUrl = url; return Promise.resolve(); }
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
  WebContentsView: FakeWebContentsView,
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

const fullView = new patched.WebContentsView({});
fullView.setBounds({ x: 0, y: 0, width: 768, height: 568 });
win.contentView.addChildView(fullView);
// Figma sets the theme background after adding; the wrapper keeps the view
// transparent but remembers the request for when it leaves the window.
fullView.setBackgroundColor('#383838');
fullView.webContents.emit('dom-ready');

// Figma's shell strip only touches the top corners of the window.
const shellView = new patched.WebContentsView({});
shellView.setBounds({ x: 0, y: 0, width: 768, height: 38 });
win.contentView.addChildView(shellView);
shellView.setBackgroundColor('#00000000');
shellView.webContents.emit('dom-ready');

setTimeout(() => {
  const lastCss = (view) => Array.from(view.webContents.inserted.values()).pop() || null;
  console.log(JSON.stringify({
    fallback: app.userAgentFallback,
    popupUa: popup.userAgent,
    winUa: win.webContents.userAgent,
    background: win.background,
    transparent: win.options.transparent,
    roundedCorners: win.options.roundedCorners,
    hasShadow: win.options.hasShadow,
    radius: win.contentView.radius,
    insetBounds: win.contentView.getBounds(),
    shadowLoaded: typeof win.loadedUrl === 'string' && win.loadedUrl.startsWith('data:text/html'),
    frame: win.options.frame,
    fullCss: lastCss(fullView),
    shellCss: lastCss(shellView),
    fullBackground: fullView.backgroundColor,
    fullRequestedBackground: fullView.__figmaRequestedBackground,
  }));
  process.exit(0);
}, 80);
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

function assertRoundedInsetWindow(out) {
  assert.equal(out.transparent, true);
  assert.equal(out.frame, false);
  assert.equal(out.background, '#00000000');
  assert.equal(out.radius, 0);
  assert.equal(out.hasShadow, false);
  assert.deepEqual(out.insetBounds, { x: 16, y: 16, width: 768, height: 568 });
  assert.equal(out.shadowLoaded, true);
  // Full-window views round all four corners in the page via clip-path, with
  // a transparent view background so the shadow/desktop shows through.
  // html must be pinned to the viewport size first: Figma's shell/app pages
  // can leave html at height 0, and clip-path on a 0-height html hides the
  // whole page (transparent windowed window).
  assert.match(
    out.fullCss,
    /html\{width:100%!important;height:100%!important;overflow:hidden!important;background:linear-gradient\(transparent,transparent\)!important;clip-path:inset\(0 round 12px 12px 12px 12px\)!important\}/
  );
  assert.equal(out.fullBackground, '#00000000');
  assert.equal(out.fullRequestedBackground, '#383838');
  // A top strip only rounds its top corners; the seam below stays square.
  assert.match(out.shellCss, /clip-path:inset\(0 round 12px 12px 0px 0px\)!important/);
}

test('native Wayland uses transparent inset content with CSS-rounded views and shadow', () => {
  assertRoundedInsetWindow(runFixture('wayland'));
});

test('X11 uses the same CSS-rounded views, inset, and shadow instead of an opaque square window', () => {
  assertRoundedInsetWindow(runFixture('x11'));
});
