import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const RECEIVER = new URL('../bin/receiver.mjs', import.meta.url).pathname;
const TOKEN = 'dksync_test_token_123';
let root, base, child;

function api(method, p, { body, token = TOKEN, raw } = {}) {
  return fetch(base + p, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: raw ?? (body ? JSON.stringify(body) : undefined),
  });
}

const sha = (s) => createHash('sha256').update(s).digest('hex');
const hashOf = (token) => execFileSync(process.execPath, [RECEIVER, '--hash', token], { encoding: 'utf8' }).trim();
let tmpN = 0;
const tmpFile = (content) => {
  const p = path.join(os.tmpdir(), `dk-hash-${process.pid}-${tmpN++}`);
  fs.writeFileSync(p, content);
  return p;
};

// Spawns a receiver on a free port and resolves its base URL from the
// listen line; extra env overrides the defaults.
async function spawnReceiver(env) {
  const proc = spawn(process.execPath, [RECEIVER], {
    env: { ...process.env, DOCKLETS_RECEIVER_PORT: '0',
      DOCKLETS_SYNC_MAX_BYTES: '1000000', DOCKLETS_SYNC_MAX_FILE_BYTES: '500000', ...env },
  });
  const url = await new Promise((resolve, reject) => {
    let out = '';
    proc.stdout.on('data', (d) => {
      out += d;
      const m = out.match(/receiver listening on (http:\/\/[^\s]+)/);
      if (m) resolve(m[1]);
    });
    proc.on('exit', (c) => reject(new Error(`receiver exited ${c}: ${out}`)));
    setTimeout(() => reject(new Error(`no listen line: ${out}`)), 5000);
  });
  return { proc, url };
}

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-recv-'));
  const hashFile = tmpFile(hashOf(TOKEN) + '\n');
  ({ proc: child, url: base } = await spawnReceiver({ DOCKLETS_ROOT: root, DOCKLETS_SYNC_TOKEN_HASH_FILE: hashFile }));
});
after(() => child.kill());

test('healthz needs no auth; everything else does', async () => {
  assert.equal((await fetch(base + '/healthz')).status, 200);
  assert.equal((await fetch(base + '/sync/start', { method: 'POST' })).status, 401);
  assert.equal((await api('POST', '/sync/start', { token: 'wrong', body: { files: [] } })).status, 401);
});

test('start validates the manifest', async () => {
  for (const files of [
    [{ path: '../evil', size: 1, sha256: 'a'.repeat(64) }],
    [{ path: '.env', size: 1, sha256: 'a'.repeat(64) }],
    [{ path: 'status/x', size: 1, sha256: 'a'.repeat(64) }],
    [{ path: 'ok.txt', size: 1, sha256: 'nothex' }],
    [{ path: 'dup', size: 1, sha256: 'a'.repeat(64) }, { path: 'dup', size: 1, sha256: 'a'.repeat(64) }],
  ]) {
    assert.equal((await api('POST', '/sync/start', { body: { files } })).status, 400);
  }
  // each file is under the per-file cap (500000); the total busts the quota
  const over = ['q1', 'q2', 'q3'].map((p) => ({ path: p, size: 400_000, sha256: 'a'.repeat(64) }));
  assert.equal((await api('POST', '/sync/start', { body: { files: over } })).status, 413);
  // and a single file over the per-file cap is a manifest error, not a quota error
  const huge = [{ path: 'huge', size: 600_000, sha256: 'a'.repeat(64) }];
  assert.equal((await api('POST', '/sync/start', { body: { files: huge } })).status, 400);
});

test('upload round trip: need list, sha verification, staged invisibly', async () => {
  const bytes = 'hello world';
  const sha = createHash('sha256').update(bytes).digest('hex');
  const r = await api('POST', '/sync/start', { body: { files: [{ path: 'a/hello.txt', size: 11, sha256: sha }] } });
  assert.equal(r.status, 200);
  const { session, need } = await r.json();
  assert.deepEqual(need, ['a/hello.txt']);

  const bad = await api('PUT', `/sync/file?session=${session}&path=${encodeURIComponent('a/hello.txt')}`, { raw: 'hello wrong' });
  assert.equal(bad.status, 422);
  const ok = await api('PUT', `/sync/file?session=${session}&path=${encodeURIComponent('a/hello.txt')}`, { raw: bytes });
  assert.equal(ok.status, 200);
  const notNeeded = await api('PUT', `/sync/file?session=${session}&path=elsewhere`, { raw: 'x' });
  assert.equal(notNeeded.status, 409);
  assert.ok(!fs.existsSync(path.join(root, 'a')), 'file reached the live tree before finish');

  const second = await api('POST', '/sync/start', { body: { files: [] } });
  assert.equal(second.status, 409, 'concurrent session accepted');
  await api('POST', '/sync/abort', { body: { session } });
});

async function fullSync(files, extra = {}) {
  const start = await api('POST', '/sync/start', { body: { files: files.map(({ path: p, data }) => ({
    path: p, size: Buffer.byteLength(data),
    sha256: createHash('sha256').update(data).digest('hex'),
  })), ...extra } });
  assert.equal(start.status, 200);
  const startBody = await start.json();
  const { session, need } = startBody;
  for (const p of need) {
    const f = files.find((x) => x.path === p);
    const r = await api('PUT', `/sync/file?session=${session}&path=${encodeURIComponent(p)}`, { raw: f.data });
    assert.equal(r.status, 200, p);
  }
  const fin = await api('POST', '/sync/finish', { body: { session } });
  assert.equal(fin.status, 200);
  return { ...(await fin.json()), start: startBody };
}

test('a session lists a slug in search engines, later sessions keep it, and only unlisting removes it', async () => {
  const mark = path.join(root, 'shown', '.searchable');
  const manifest = async () => (await (await api('GET', '/sync/manifest')).json());
  await fullSync([{ path: 'shown/index.html', data: 'v1' }, { path: 'plain/index.html', data: 'p' }], { listed: ['shown', 'nothere'] });
  assert.equal(fs.readFileSync(mark, 'utf8'), '');
  assert.ok(!fs.existsSync(path.join(root, 'nothere')), 'a slug with no files was created for its marker');
  assert.deepEqual((await manifest()).listed, ['shown']);
  assert.ok(!(await manifest()).files.some((f) => f.path.includes('.searchable')));
  // A sync that says nothing about it, with new content, keeps it.
  const again = await fullSync([{ path: 'shown/index.html', data: 'v2' }, { path: 'plain/index.html', data: 'p' }]);
  assert.ok(!again.start.extraneous.some((p) => p.includes('.searchable')));
  assert.ok(fs.existsSync(mark));
  await fullSync([{ path: 'shown/index.html', data: 'v2' }, { path: 'plain/index.html', data: 'p' }], { unlisted: ['shown'] });
  assert.ok(!fs.existsSync(mark));
  assert.deepEqual((await manifest()).listed, []);
});

test('removing a whole slug removes its search marker and its folder', async () => {
  await fullSync([{ path: 'shown/index.html', data: 'v1' }, { path: 'plain/index.html', data: 'p' }], { listed: ['shown'] });
  assert.ok(fs.existsSync(path.join(root, 'shown', '.searchable')));
  await fullSync([{ path: 'plain/index.html', data: 'p' }]);
  assert.ok(!fs.existsSync(path.join(root, 'shown')), 'an emptied slug kept its folder for the marker');
});

test('unlisting something that is not a docklet folder changes nothing and breaks nothing', async () => {
  const files = [{ path: 'rootfile', data: 'root page' }, { path: 'plain/index.html', data: 'p' }];
  // "rootfile" is a file at the root and "nothere" does not exist: neither has a marker to touch.
  const r = await fullSync(files, { unlisted: ['rootfile', 'nothere'], listed: ['rootfile'] });
  assert.equal(r.ok, true);
  assert.equal(fs.readFileSync(path.join(root, 'rootfile'), 'utf8'), 'root page');
  // The session ended cleanly: the next one starts.
  assert.equal((await fullSync(files)).ok, true);
});

test('listed and unlisted take slugs only', async () => {
  for (const extra of [{ listed: 'shown' }, { listed: ['a/b'] }, { unlisted: ['../x'] }, { listed: ['.hidden'] }, { unlisted: [7] }]) {
    assert.equal((await api('POST', '/sync/start', { body: { files: [], ...extra } })).status, 400, JSON.stringify(extra));
  }
});

const entry = (p, data = 'x') => ({ path: p, size: Buffer.byteLength(data), sha256: createHash('sha256').update(data).digest('hex') });
const alive = async () => (await fetch(base + '/healthz')).status === 200;

test('a file name too long for the disk is refused at start', async () => {
  const long = 'a'.repeat(253);
  for (const p of [long, `site/${long}`, `${'b'.repeat(251)}/index.html`]) {
    const r = await api('POST', '/sync/start', { body: { files: [entry(p)] } });
    assert.equal(r.status, 400, p.slice(0, 12));
  }
  // A long path made of ordinary names is fine.
  const deep = Array.from({ length: 8 }, (_, i) => `part-${i}-${'c'.repeat(100)}`).join('/');
  const ok = await api('POST', '/sync/start', { body: { files: [entry(deep)] } });
  assert.equal(ok.status, 200);
  await api('POST', '/sync/abort', { body: { session: (await ok.json()).session } });
  assert.ok(await alive());
});

test('a path that is both a file and a folder is refused at start', async () => {
  for (const files of [[entry('a'), entry('a/b')], [entry('site/x/y'), entry('site/x')]]) {
    assert.equal((await api('POST', '/sync/start', { body: { files } })).status, 400);
  }
  assert.ok(await alive());
});

test('an upload that cannot be stored fails that request and nothing else', async () => {
  const start = await api('POST', '/sync/start', { body: { files: [entry('gone/file.txt', 'hello')] } });
  const { session } = await start.json();
  // The session is aborted (its staging folder removed) while the upload is still arriving.
  const u = new URL(base);
  const http = await import('node:http');
  const result = await new Promise((resolve) => {
    const req = http.request({ host: u.hostname, port: u.port, method: 'PUT', path: `/sync/file?session=${session}&path=${encodeURIComponent('gone/file.txt')}`,
      headers: { authorization: `Bearer ${TOKEN}`, 'content-length': 5 } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', () => resolve('closed'));
    req.write('he');
    setTimeout(async () => {
      await api('POST', '/sync/abort', { body: { session } });
      req.end('llo');
    }, 150);
  });
  assert.notEqual(result, 200);
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(await alive(), 'the receiver exited');
  assert.equal((await fullSync([{ path: 'plain/index.html', data: 'p' }])).ok, true);
});

test('an access file too large to be a policy is refused at start', async () => {
  const big = { path: 'draft/access.json', size: 70_000, sha256: 'a'.repeat(64) };
  assert.equal((await api('POST', '/sync/start', { body: { files: [entry('draft/index.html'), big] } })).status, 400);
  // The same name deeper in a docklet is an ordinary file.
  const deep = await api('POST', '/sync/start', { body: { files: [{ ...big, path: 'draft/data/access.json' }] } });
  assert.equal(deep.status, 200);
  await api('POST', '/sync/abort', { body: { session: (await deep.json()).session } });
});

test('slug lists are bounded, and search lists take real slugs', async () => {
  const many = Array.from({ length: 1001 }, (_, i) => `s${i}`);
  for (const extra of [{ unlisted: many }, { listed: many }, { public: many }, { listed: ['My_Page'] }, { unlisted: ['UPPER'] }]) {
    assert.equal((await api('POST', '/sync/start', { body: { files: [], ...extra } })).status, 400, Object.keys(extra)[0]);
  }
  const ok = await api('POST', '/sync/start', { body: { files: [entry('plain/index.html', 'p')], unlisted: many.slice(0, 1000) } });
  assert.equal(ok.status, 200);
  await api('POST', '/sync/abort', { body: { session: (await ok.json()).session } });
});

test('healthz advertises access support', async () => {
  const h = await (await fetch(base + '/healthz')).json();
  assert.ok(h.features.includes('access'));
});

test('a sync that omits a slug\'s access.json keeps the slug private', async () => {
  await fullSync([{ path: 'draft/index.html', data: 'v1' }, { path: 'draft/access.json', data: '{"v":1}' }]);
  const s = await fullSync([{ path: 'draft/index.html', data: 'v2' }]);
  assert.deepEqual(s.start.kept, ['draft/access.json']);
  assert.ok(!s.start.extraneous.includes('draft/access.json'));
  assert.equal(s.deleted, 0);
  assert.equal(fs.readFileSync(path.join(root, 'draft', 'access.json'), 'utf8'), '{"v":1}');
  assert.equal(fs.readFileSync(path.join(root, 'draft', 'index.html'), 'utf8'), 'v2');
});

test('only an explicit public list removes a kept access.json', async () => {
  await fullSync([{ path: 'draft/index.html', data: 'v1' }, { path: 'draft/access.json', data: '{"v":1}' }]);
  const s = await fullSync([{ path: 'draft/index.html', data: 'v1' }], { public: ['draft'] });
  assert.deepEqual(s.start.kept, []);
  assert.ok(s.start.extraneous.includes('draft/access.json'));
  assert.ok(!fs.existsSync(path.join(root, 'draft', 'access.json')));
});

test('removing a whole slug removes its access.json with it', async () => {
  await fullSync([{ path: 'draft/index.html', data: 'v1' }, { path: 'draft/access.json', data: '{"v":1}' }]);
  const s = await fullSync([{ path: 'other.txt', data: 'x' }]);
  assert.deepEqual(s.start.kept, []);
  assert.ok(!fs.existsSync(path.join(root, 'draft')));
});

test('an access.json deeper than the slug top is an ordinary file', async () => {
  await fullSync([{ path: 'site/index.html', data: 'v1' }, { path: 'site/api/access.json', data: '{}' }]);
  const s = await fullSync([{ path: 'site/index.html', data: 'v1' }]);
  assert.deepEqual(s.start.kept, []);
  assert.ok(!fs.existsSync(path.join(root, 'site', 'api', 'access.json')));
});

test('an access.json that appears during a session survives its finish', async () => {
  await fullSync([{ path: 'late/index.html', data: 'v1' }]);
  const data = 'v2';
  const start = await api('POST', '/sync/start', { body: { files: [
    { path: 'late/index.html', size: 2, sha256: createHash('sha256').update(data).digest('hex') }] } });
  const { session } = await start.json();
  fs.writeFileSync(path.join(root, 'late', 'access.json'), '{"v":1}');
  await api('PUT', `/sync/file?session=${session}&path=${encodeURIComponent('late/index.html')}`, { raw: data });
  const fin = await api('POST', '/sync/finish', { body: { session } });
  assert.equal(fin.status, 200);
  assert.equal(fs.readFileSync(path.join(root, 'late', 'access.json'), 'utf8'), '{"v":1}');
});

test('start rejects a malformed public list', async () => {
  for (const pub of ['draft', ['../x'], ['a/b'], [''], [5], ['.hidden']]) {
    const r = await api('POST', '/sync/start', { body: { files: [], public: pub } });
    assert.equal(r.status, 400, JSON.stringify(pub));
  }
});

test('finish applies the mirror: adds, updates, deletes, prunes empty dirs', async () => {
  let s = await fullSync([
    { path: 'index.html', data: 'v1' },
    { path: 'notes/a.md', data: 'note a' },
    { path: 'notes/deep/b.md', data: 'note b' },
  ]);
  assert.equal(s.added, 3);
  assert.equal(fs.readFileSync(path.join(root, 'index.html'), 'utf8'), 'v1');

  s = await fullSync([
    { path: 'index.html', data: 'v2 changed' },
    { path: 'notes/a.md', data: 'note a' },
  ]);
  assert.equal(s.updated, 1);
  assert.equal(s.deleted, 1);
  assert.equal(fs.readFileSync(path.join(root, 'index.html'), 'utf8'), 'v2 changed');
  assert.ok(!fs.existsSync(path.join(root, 'notes', 'deep')), 'empty dir not pruned');
  assert.ok(!fs.existsSync(path.join(root, '.sync-lock')), 'lock left behind');
  assert.equal(fs.readdirSync(root).filter((e) => e.startsWith('.staging-')).length, 0);
});

test('mirror delete never touches dot-entries or the status dashboard', async () => {
  fs.mkdirSync(path.join(root, '.gateway'), { recursive: true });
  fs.writeFileSync(path.join(root, '.gateway', 'keep'), 'x');
  fs.mkdirSync(path.join(root, 'status'), { recursive: true });
  fs.writeFileSync(path.join(root, 'status', 'index.html'), 'dash');
  await fullSync([{ path: 'only.txt', data: 'only' }]);
  assert.ok(fs.existsSync(path.join(root, '.gateway', 'keep')));
  assert.ok(fs.existsSync(path.join(root, 'status', 'index.html')));
});

// A volume root carries the filesystem's lost+found, and fsck recreates it
// root-only (0700) when a volume is re-attached: the receiver never reads,
// lists, writes, or prunes it.
test('lost+found at the root is never walked, listed, or pruned', async () => {
  const lf = path.join(root, 'lost+found');
  fs.mkdirSync(lf);
  fs.chmodSync(lf, 0o000);
  try {
    const m = await api('GET', '/sync/manifest');
    assert.equal(m.status, 200);
    assert.ok(!(await m.json()).files.some((f) => f.path.startsWith('lost+found')));
    await fullSync([{ path: 'only.txt', data: 'only' }]);
    assert.ok(fs.existsSync(lf), 'finish pruned lost+found');
    const bad = [{ path: 'lost+found/x', size: 1, sha256: 'a'.repeat(64) }];
    assert.equal((await api('POST', '/sync/start', { body: { files: bad } })).status, 400);
  } finally {
    fs.chmodSync(lf, 0o755);
    fs.rmSync(lf, { recursive: true, force: true });
  }
});

test('finish with missing uploads is refused; abort discards staging', async () => {
  const start = await api('POST', '/sync/start', { body: { files: [
    { path: 'x.txt', size: 1, sha256: createHash('sha256').update('x').digest('hex') },
  ] } });
  const { session } = await start.json();
  const fin = await api('POST', '/sync/finish', { body: { session } });
  assert.equal(fin.status, 409);
  assert.deepEqual((await fin.json()).missing, ['x.txt']);
  assert.equal((await api('POST', '/sync/abort', { body: { session } })).status, 200);
  assert.equal(fs.readdirSync(root).filter((e) => e.startsWith('.staging-')).length, 0);
  assert.ok(fs.existsSync(path.join(root, 'only.txt')), 'abort touched the live tree');
});

test('manifest and file reads describe the live tree, never dot-entries or status', async () => {
  await fullSync([
    { path: 'site/index.html', data: '<h1>hi</h1>' },
    { path: 'note.txt', data: 'hosted note' },
  ]);
  fs.writeFileSync(path.join(root, '.hidden'), 'h');
  const m = await api('GET', '/sync/manifest');
  assert.equal(m.status, 200);
  assert.deepEqual(await m.json(), { files: [
    { path: 'note.txt', size: 11, sha256: sha('hosted note') },
    { path: 'site/index.html', size: 11, sha256: sha('<h1>hi</h1>') },
  ], listed: [] });

  const f = await api('GET', '/sync/file?path=note.txt');
  assert.equal(f.status, 200);
  assert.equal(f.headers.get('content-type'), 'application/octet-stream');
  assert.equal(f.headers.get('content-length'), '11');
  assert.equal(await f.text(), 'hosted note');
  for (const p of ['.hidden', 'status/index.html', '../x', '']) {
    assert.equal((await api('GET', `/sync/file?path=${encodeURIComponent(p)}`)).status, 400, p);
  }
  for (const p of ['site', 'missing.txt']) {
    assert.equal((await api('GET', `/sync/file?path=${encodeURIComponent(p)}`)).status, 404, p);
  }
  assert.equal((await fetch(base + '/sync/manifest')).status, 401);
  assert.equal((await fetch(base + '/sync/file?path=note.txt')).status, 401);
});

test('two concurrent starts yield one session and one 409', async () => {
  const files = [
    { path: 'note.txt', size: 11, sha256: sha('hosted note') },
    { path: 'site/index.html', size: 11, sha256: sha('<h1>hi</h1>') },
    { path: 'new.txt', size: 3, sha256: sha('new') },
  ];
  const [a, b] = await Promise.all([
    api('POST', '/sync/start', { body: { files } }),
    api('POST', '/sync/start', { body: { files } }),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  const { session, need } = await (a.status === 200 ? a : b).json();
  assert.deepEqual(need, ['new.txt']);
  assert.equal((await api('PUT', `/sync/file?session=${session}&path=new.txt`, { raw: 'new' })).status, 200);
  assert.equal((await api('POST', '/sync/finish', { body: { session } })).status, 200);
});

test('extra hash files: any line of any readable file authorizes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-recv2-'));
  const primary = tmpFile(`${hashOf(TOKEN)}\n\n  ${hashOf('second-in-primary')}  \n`);
  const extra = tmpFile(hashOf('extra-token') + '\n');
  const missing = path.join(os.tmpdir(), `dk-hash-missing-${process.pid}`);
  const { proc, url } = await spawnReceiver({
    DOCKLETS_ROOT: dir, DOCKLETS_SYNC_TOKEN_HASH_FILE: primary,
    DOCKLETS_SYNC_TOKEN_HASH_FILES: `${missing}:${extra}`,
  });
  try {
    const status = async (token) => (await fetch(url + '/sync/manifest', {
      headers: { authorization: `Bearer ${token}` } })).status;
    assert.equal(await status(TOKEN), 200);
    assert.equal(await status('second-in-primary'), 200);
    assert.equal(await status('extra-token'), 200);
    assert.equal(await status('nope'), 401);
  } finally { proc.kill(); }
});

test('an unreadable primary hash file fails closed even with extras', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-recv3-'));
  const extra = tmpFile(hashOf('extra-token') + '\n');
  const { proc, url } = await spawnReceiver({
    DOCKLETS_ROOT: dir, DOCKLETS_SYNC_TOKEN_HASH_FILE: path.join(dir, 'absent'),
    DOCKLETS_SYNC_TOKEN_HASH_FILES: extra,
  });
  try {
    const r = await fetch(url + '/sync/manifest', { headers: { authorization: 'Bearer extra-token' } });
    assert.equal(r.status, 503);
  } finally { proc.kill(); }
});

test('finish marks worker slugs with .worker and clears the mark when the manifest changes', async () => {
  const worker = JSON.stringify({ runtime: 'worker', entry: 'worker.js' });
  await fullSync([{ path: 'api/app.json', data: worker }, { path: 'api/worker.js', data: '// w' }]);
  assert.ok(fs.existsSync(path.join(root, 'api', '.worker')), 'worker slug not marked after finish');
  // The mark is a dot-entry: never listed, never readable, never deleted by a mirror.
  const m = await (await api('GET', '/sync/manifest')).json();
  assert.deepEqual(m.files.map((f) => f.path), ['api/app.json', 'api/worker.js']);
  assert.equal((await api('GET', '/sync/file?path=api/.worker')).status, 400);
  const again = await fullSync([{ path: 'api/app.json', data: worker }, { path: 'api/worker.js', data: '// w2' }]);
  assert.equal(again.deleted, 0);
  assert.ok(fs.existsSync(path.join(root, 'api', '.worker')));
  // Back to a node manifest: the mark goes with the next finish.
  await fullSync([{ path: 'api/app.json', data: JSON.stringify({ runtime: 'node', entry: 'worker.js', port: 3000 }) }, { path: 'api/worker.js', data: '// w' }]);
  assert.equal(fs.existsSync(path.join(root, 'api', '.worker')), false, 'mark survived a manifest change');
  await fullSync([{ path: 'other.txt', data: 'x' }]);
  assert.equal(fs.existsSync(path.join(root, 'api')), false);
});

test('a receiver marks worker slugs already on disk when it starts', async () => {
  const r2 = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-recv2-'));
  fs.mkdirSync(path.join(r2, 'api'));
  fs.writeFileSync(path.join(r2, 'api', 'app.json'), JSON.stringify({ runtime: 'worker', entry: 'w.js' }));
  fs.mkdirSync(path.join(r2, 'stale'));
  fs.writeFileSync(path.join(r2, 'stale', '.worker'), '');
  const { proc } = await spawnReceiver({ DOCKLETS_ROOT: r2, DOCKLETS_SYNC_TOKEN_HASH_FILE: tmpFile(hashOf(TOKEN) + '\n') });
  try {
    assert.ok(fs.existsSync(path.join(r2, 'api', '.worker')), 'worker slug not marked at start');
    assert.equal(fs.existsSync(path.join(r2, 'stale', '.worker')), false, 'stale mark kept at start');
  } finally { proc.kill(); }
});

test('a path through a linked folder is neither read nor written', async () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-outside-'));
  fs.writeFileSync(path.join(outside, 'x.txt'), 'elsewhere');
  fs.symlinkSync(outside, path.join(root, 'linked'));
  try {
    assert.equal((await api('GET', '/sync/file?path=linked%2Fx.txt')).status, 404);
    const start = await api('POST', '/sync/start', { body: { files: [{ path: 'linked/new.txt', size: 1, sha256: sha('n') }] } });
    assert.equal(start.status, 400);
    assert.match((await start.json()).error, /link/);
    const marks = await api('POST', '/sync/start', { body: { files: [], listed: ['linked'], unlisted: ['linked'] } });
    assert.equal(marks.status, 200);
    fs.writeFileSync(path.join(outside, '.searchable'), '');
    assert.equal((await api('POST', '/sync/finish', { body: { session: (await marks.json()).session } })).status, 200);
    // The mirror removes the link itself, and nothing it points at.
    assert.equal(fs.existsSync(path.join(root, 'linked')), false);
    assert.deepEqual(fs.readdirSync(outside).sort(), ['.searchable', 'x.txt']);
  } finally {
    try { fs.unlinkSync(path.join(root, 'linked')); } catch {}
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('a finish that fails part way never leaves a private docklet open', async () => {
  // The live tree holds a folder where the session wants a file, so the
  // finish stops there. Whatever it had moved by then must be closed.
  fs.mkdirSync(path.join(root, 'zz', 'blocker'), { recursive: true });
  fs.writeFileSync(path.join(root, 'zz', 'blocker', '.keep'), '');
  const files = [
    { path: 'priv/0.txt', data: 'secret' },
    { path: 'zz/blocker', data: 'b' },
    { path: 'priv/access.json', data: JSON.stringify({ v: 1, links: [] }) },
  ];
  const start = await api('POST', '/sync/start', { body: { files: files.map((f) => ({ path: f.path, size: Buffer.byteLength(f.data), sha256: sha(f.data) })) } });
  assert.equal(start.status, 200);
  const { session } = await start.json();
  for (const f of files) {
    assert.equal((await api('PUT', `/sync/file?session=${session}&path=${encodeURIComponent(f.path)}`, { raw: f.data })).status, 200, f.path);
  }
  try {
    const fin = await api('POST', '/sync/finish', { body: { session } });
    assert.notEqual(fin.status, 200);
    if (fs.existsSync(path.join(root, 'priv', '0.txt'))) {
      assert.ok(fs.existsSync(path.join(root, 'priv', 'access.json')), 'a private file went live before its access.json');
    }
  } finally {
    await api('POST', '/sync/abort', { body: { session } });
    fs.rmSync(path.join(root, 'zz'), { recursive: true, force: true });
    await fullSync([]);
  }
});

test('removing a private docklet takes its access.json last', async () => {
  await fullSync([
    { path: 'gone/access.json', data: JSON.stringify({ v: 1, links: [] }) },
    { path: 'gone/sub/file.txt', data: 'secret' },
  ]);
  // A file that cannot be deleted stops the finish; the docklet must still be closed.
  fs.chmodSync(path.join(root, 'gone', 'sub'), 0o555);
  let session;
  try {
    const start = await api('POST', '/sync/start', { body: { files: [] } });
    ({ session } = await start.json());
    await api('POST', '/sync/finish', { body: { session } });
    if (fs.existsSync(path.join(root, 'gone', 'sub', 'file.txt'))) {
      assert.ok(fs.existsSync(path.join(root, 'gone', 'access.json')), 'access.json was removed while a private file remained');
    }
  } finally {
    fs.chmodSync(path.join(root, 'gone', 'sub'), 0o755);
    await api('POST', '/sync/abort', { body: { session } });
    await fullSync([]);
  }
});

test('a folder that became a link during a session stops the finish before anything moves', async () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-outside-'));
  const files = [{ path: 'late/a.txt', data: 'a' }, { path: 'other/b.txt', data: 'b' }];
  const start = await api('POST', '/sync/start', { body: { files: files.map((f) => ({ path: f.path, size: 1, sha256: sha(f.data) })) } });
  assert.equal(start.status, 200);
  const { session } = await start.json();
  for (const f of files) await api('PUT', `/sync/file?session=${session}&path=${encodeURIComponent(f.path)}`, { raw: f.data });
  fs.symlinkSync(outside, path.join(root, 'late'));
  try {
    const fin = await api('POST', '/sync/finish', { body: { session } });
    assert.equal(fin.status, 409);
    assert.match((await fin.json()).error, /link/);
    assert.deepEqual(fs.readdirSync(outside), [], 'a file was written through the link');
    assert.equal(fs.existsSync(path.join(root, 'other', 'b.txt')), false, 'part of the session went live');
  } finally {
    try { fs.unlinkSync(path.join(root, 'late')); } catch {}
    await api('POST', '/sync/abort', { body: { session } });
    fs.rmSync(outside, { recursive: true, force: true });
    await fullSync([]);
  }
});
