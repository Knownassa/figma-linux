const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const stubPath = path.resolve(__dirname, '../figma-native-stub.js');

function freePort() {
  return new Promise((resolve, reject) => {
    const server = http.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

test('external font agent is contacted lazily, not at module load', async () => {
  const port = await freePort();
  let requests = 0;
  const server = http.createServer((req, res) => {
    requests += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ fontFiles: { '/tmp/agent-font.ttf': [] }, version: 1 }));
  });
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'figma-stub-'));
  try {
    const child = spawn(process.execPath, ['-e', `
      const stub = require(${JSON.stringify(stubPath)});
      console.log('loaded');
      process.stdin.once('data', () => {
        stub.desktop_rust.getFonts();
        setTimeout(() => {
          const fromAgent = stub.desktop_rust.getFonts();
          console.log('agent=' + fromAgent.includes('agent-font.ttf'));
          process.exit(0);
        }, 250);
      });
    `], {
      cwd: tmp,
      env: { ...process.env, FIGMA_FONT_AGENT_URL: `http://127.0.0.1:${port}/figma/font-files`,
        FIGMA_BUILTIN_FONT_AGENT_DISABLED: '1', FIGMA_FONT_PREWARM: 'off',
        FIGMA_FONT_CACHE_DISABLED: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('child timed out: ' + output)), 5000);
      child.stdout.on('data', () => {
        if (output.includes('loaded')) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.once('exit', code => {
        clearTimeout(timer);
        if (!output.includes('loaded')) reject(new Error(`child exited ${code}: ${output}`));
      });
    });
    // Give any stray startup fetch time to arrive before checking.
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(requests, 0, 'no agent request should be made during module load');
    child.stdin.write('go\n');
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('child timed out: ' + output)), 5000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
    assert.ok(requests >= 1, 'getFonts() should contact the external agent lazily');
    assert.match(output, /agent=true/, 'cached agent payload should be used after fetch');
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('built-in font helper does not make an HTTP request to itself', async () => {
  const port = await freePort();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'figma-stub-builtin-'));
  try {
    const child = spawn(process.execPath, ['-e', `
      const http = require('http');
      const originalGet = http.get;
      let calls = 0;
      http.get = function (...args) { calls += 1; return originalGet.apply(this, args); };
      const stub = require(${JSON.stringify(stubPath)});
      setTimeout(() => {
        stub.desktop_rust.getFonts();
        setTimeout(() => {
          console.log('httpCalls=' + calls);
          process.exit(0);
        }, 100);
      }, 150);
    `], {
      cwd: tmp,
      env: { ...process.env, FIGMA_FONT_AGENT_URL: `http://127.0.0.1:${port}/figma/font-files`,
        FIGMA_FONT_PREWARM: 'off', FIGMA_FONT_CACHE_DISABLED: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('child timed out: ' + output)), 5000);
      child.once('exit', exitCode => { clearTimeout(timer); resolve(exitCode); });
    });
    assert.equal(code, 0, output);
    assert.match(output, /httpCalls=0/, 'built-in helper must not fetch its own endpoint');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
