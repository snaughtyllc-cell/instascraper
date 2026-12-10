const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
// Imported production helpers must never open a developer database in tests.
process.env.SQLITE_PATH = ':memory:';
process.env.DATABASE_URL = '';
const { validEditSpec, cleanOverlays } = require('./edit-spec');
const { buildEditFfmpegArgs, renderEditVideo } = require('./edit-ffmpeg');
const { createReactRenderWorker, validateRenderRequest } = require('./react-render');
const { createReferenceOverlayWorker } = require('./reference-overlays');
const { makeSortDb } = require('./test-support/sort-db');
const { ensureFilmTables } = require('./film-migration');
const { attemptsToday } = require('./sort-runner');
const { registerFilmApi } = require('./film-api');
const { appRequest } = require('./test-support/app-request');
const express = require('express');

const layer = (extra = {}) => ({ text: 'A title', start_s: 0, end_s: 2, x: 0.5, y: 0.25, w: 0.8, size: 0.05,
  align: 'center', style: 'stroke', color: '#FFFFFF', box_color: '#000000', ...extra });
const spec = (layers = [layer()]) => ({ version: 1, duration_s: 2, layers });
const env = { HQ_PUBLIC_URL: 'https://hq.example', FILM_SERVICE_KEY: 'test-key' };
const request = extra => ({ jobId: 'aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb', output: 'edit', editSpec: spec(),
  rawUrl: 'https://hq.example/api/filming/edit/raw/a',
  callbackUrl: 'https://hq.example/api/filming/edit/callback',
  uploadUrl: 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=secret', ...extra });
async function setup(t) {
  const pool = await makeSortDb();
  await ensureFilmTables(pool, { isPg: false });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'film-edit-test-'));
  t.after(() => { pool.sqlite.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { pool, dir };
}

test('overlay validation clamps finite model values, drops bad entries, bounds count and text', () => {
  assert.deepEqual(cleanOverlays([layer({ x: -1, y: 2, start_s: -1, end_s: 9 })], 2),
    [layer({ x: 0, y: 1 })]);
  for (const bad of [layer({ text: '' }), layer({ text: 'x'.repeat(121) }), layer({ size: 0 }),
    layer({ color: 'red:movie=evil' }), layer({ end_s: 0 }), layer({ x: '0.5' }), layer({ x: Infinity }),
    layer({ style: 'evil' }), layer({ align: 'evil' }), layer({ text: 'bad\0text' })]) {
    assert.deepEqual(cleanOverlays([bad], 2), []);
    assert.equal(validEditSpec(spec([bad])), false);
  }
  assert.equal(cleanOverlays(Array.from({ length: 20 }, () => layer()), 2).length, 8);
  assert.equal(validEditSpec(spec([])), true);
  assert.equal(validEditSpec(spec(Array.from({ length: 9 }, () => layer()))), false);
});

test('actual Gemini path extracts only overlays, caches per shortcode and logs shared cost', async t => {
  const { pool, dir } = await setup(t);
  const filePath = path.join(dir, 'abcde.mp4'); fs.writeFileSync(filePath, 'video');
  let calls = 0;
  const client = { models: { generateContent: async input => {
    calls++;
    assert.match(input.contents[0].parts[1].text, /Do not transcribe speech unless/);
    assert.equal(input.config.responseJsonSchema.properties.overlays.maxItems, 8);
    return { text: JSON.stringify({ overlays: [layer({ y: 1.5 }), layer({ color: 'bad' })] }),
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10 } };
  } } };
  const worker = createReferenceOverlayWorker({ pool, env: { REACT_REF_DIR: dir, GEMINI_API_KEY: 'fake' }, client });
  assert.equal((await worker.request('abcde', { path: filePath, durationSec: 2 })).state, 'fetching');
  await worker.waitForIdle();
  assert.deepEqual(worker.getResult('abcde').overlays, [layer({ y: 1 })]);
  await worker.request('abcde');
  assert.equal(calls, 1);
  assert.equal(await attemptsToday(pool), 1);
  const restarted = createReferenceOverlayWorker({ pool, env: { REACT_REF_DIR: dir } });
  assert.deepEqual(restarted.getResult('abcde').overlays, [layer({ y: 1 })]);
});

test('safe ffmpeg command never interpolates quotes, percent, colons or newlines', () => {
  const text = "It's 100%: %{evil}\\\nnext";
  const args = buildEditFfmpegArgs({ rawPath: '/tmp/raw', outputPath: '/tmp/out', editSpec: spec([layer({ text })]),
    textFiles: [['/tmp/line-0', '/tmp/line-1']], rawHeight: 1920, threads: 1 });
  assert.ok(!args.join(' ').includes(text));
  const graph = args[args.indexOf('-vf') + 1];
  assert.match(graph, /expansion=none/); assert.match(graph, /textfile=/);
  assert.match(graph, /enable='between\(t,0,2\)'/);
  assert.equal(args[args.indexOf('-threads') + 1], '1');
  assert.ok(args.includes('0:a:0?')); assert.ok(args.includes('yuv420p')); assert.ok(args.includes('+faststart'));
});

test('non-cancellable overlay calls time out, unblock queue and cannot publish late', async t => {
  const { pool, dir } = await setup(t);
  const filePath = path.join(dir, 'abcde.mp4'); fs.writeFileSync(filePath, 'video');
  let finish;
  const hanging = new Promise(resolve => { finish = resolve; });
  const worker = createReferenceOverlayWorker({ pool,
    env: { REACT_REF_DIR: dir, GEMINI_API_KEY: 'fake', REACT_ANALYSIS_TIMEOUT_SEC: '0.01' },
    describe: async ({ filePath: file }) => file.endsWith('abcde.mp4') ? hanging : { overlays: [] } });
  await worker.request('abcde', { path: filePath, durationSec: 2 });
  const next = path.join(dir, 'fghij.mp4'); fs.writeFileSync(next, 'video');
  await worker.request('fghij', { path: next, durationSec: 2 });
  await worker.waitForIdle();
  assert.equal(worker.getResult('abcde').state, 'failed');
  assert.equal(worker.getResult('fghij').state, 'ready');
  finish({ overlays: [layer()] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fs.existsSync(path.join(dir, 'abcde.overlays.json')), false);
});

test('prefetch extracts pinned reference overlays and edit reference exposes cached result', async t => {
  const { pool, dir } = await setup(t);
  await pool.query('ALTER TABLE posts ADD COLUMN video_url TEXT');
  await pool.query('ALTER TABLE posts ADD COLUMN platform TEXT');
  const original = { FILM_SERVICE_KEY: process.env.FILM_SERVICE_KEY, FILM_MEDIA_SECRET: process.env.FILM_MEDIA_SECRET,
    REACT_REF_DIR: process.env.REACT_REF_DIR, PUBLIC_BASE_URL: process.env.PUBLIC_BASE_URL };
  Object.assign(process.env, { FILM_SERVICE_KEY: 'test-key', FILM_MEDIA_SECRET: 'test-media-secret',
    REACT_REF_DIR: dir, PUBLIC_BASE_URL: 'https://media.example' });
  t.after(() => { for (const [key, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  } });
  await pool.query('INSERT INTO posts(shortcode,platform) VALUES($1,$2)', ['abcde', 'instagram']);
  fs.writeFileSync(path.join(dir, 'abcde.mp4'), 'pinned video');
  let calls = 0;
  const overlayWorker = createReferenceOverlayWorker({ pool, env: { GEMINI_API_KEY: 'fake', REACT_REF_DIR: dir },
    probe: async () => ({ durationSec: 2 }), describe: async () => { calls++; return { overlays: [layer()] }; } });
  const app = express();
  registerFilmApi(app, { pool, reactWorker: {}, reactFetchWorker: {}, overlayWorker,
    reactAnalysisWorker: { request: async () => assert.fail('edit must not request speech analysis') } });
  const headers = { Authorization: 'Bearer test-key' };
  const prefetched = await appRequest(app, { method: 'POST', path: '/film/v1/react-prefetch', headers,
    body: { shortcodes: ['abcde'] } });
  assert.equal(prefetched.status, 202);
  await overlayWorker.waitForIdle();
  const response = await appRequest(app, { method: 'POST', path: '/film/v1/react-reference', headers,
    body: { shortcode: 'abcde', mode: 'edit' } });
  assert.equal(response.status, 200);
  assert.equal(response.body.overlaysState, 'ready');
  assert.equal(response.body.durationSec, 2, 'cached extraction supplies duration when the reference probe fails');
  assert.deepEqual(response.body.overlays, [layer()]);
  assert.equal(calls, 1);
  assert.match(response.body.videoUrl, /variant=original/);
});

test('edit renders share durable React queue, idempotency, callback and cleanup', async t => {
  const { pool, dir } = await setup(t); const callbacks = [], rendered = [];
  const worker = createReactRenderWorker({ pool, env, tempRoot: dir,
    download: async (_url, file) => fs.writeFileSync(file, 'raw'),
    probe: async () => ({ width: 180, height: 320, durationSec: 2, hasAudio: true }),
    editRender: async opts => { rendered.push(opts); fs.writeFileSync(opts.outputPath, 'edited'); },
    render: async () => assert.fail('edit must not use React renderer'),
    upload: async () => 'edited-drive-id', callback: async (_url, body) => callbacks.push(body) });
  assert.equal(validateRenderRequest(request(), env), null);
  assert.equal(validateRenderRequest(request({ rawUrl: 'https://evil.test/raw' }), env), 'invalid_raw_url');
  assert.equal(validateRenderRequest(request({ editSpec: spec([layer({ text: 'x'.repeat(121) })]) }), env), 'invalid_edit_spec');
  await Promise.all([worker.enqueue(request()), worker.enqueue(request())]); await worker.waitForIdle();
  assert.equal(rendered.length, 1);
  assert.deepEqual(callbacks, [{ jobId: request().jobId, state: 'done', driveFileId: 'edited-drive-id' }]);
  assert.equal(pool.sqlite.prepare('SELECT state FROM film_react_jobs').get().state, 'done');
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('edit worker failures preserve raw and callback only safe error codes', async t => {
  const { pool, dir } = await setup(t); const callbacks = [];
  const worker = createReactRenderWorker({ pool, env, tempRoot: dir,
    download: async (_url, file) => fs.writeFileSync(file, 'raw'),
    probe: async () => ({ width: 180, height: 320, durationSec: 2, hasAudio: true }),
    editRender: async () => { throw new Error('secret credentials'); },
    upload: async () => assert.fail('failed render must not upload'), callback: async (_url, body) => callbacks.push(body) });
  await worker.enqueue(request()); await worker.waitForIdle();
  assert.deepEqual(callbacks, [{ jobId: request().jobId, state: 'failed', error: 'render_failed' }]);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('a failed edit retries under a fresh job ID while its old callback is pending', async t => {
  const { pool, dir } = await setup(t);
  const first = request();
  const retry = request({ jobId: 'bbbbbbbb-1111-4222-8333-cccccccccccc',
    rawUrl: 'https://hq.example/api/filming/edit/raw/a?sig=fresh',
    uploadUrl: 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=fresh' });
  let releaseFailure, failedCallbackStarted, successfulCallback;
  const failurePending = new Promise(resolve => { releaseFailure = resolve; });
  t.after(() => releaseFailure());
  const failureStarted = new Promise(resolve => { failedCallbackStarted = resolve; });
  const retryDone = new Promise(resolve => { successfulCallback = resolve; });
  const downloads = [], uploads = [], callbacks = [];
  let renders = 0;
  const worker = createReactRenderWorker({ pool, env: { ...env, REACT_RENDER_CONCURRENCY: '2' }, tempRoot: dir,
    download: async (url, file) => { downloads.push(url); fs.writeFileSync(file, 'raw'); },
    probe: async () => ({ width: 180, height: 320, durationSec: 2, hasAudio: true }),
    editRender: async opts => {
      if (++renders === 1) throw new Error('ffmpeg_failed');
      fs.writeFileSync(opts.outputPath, 'edited');
    },
    upload: async url => { uploads.push(url); return 'retry-edited-drive-id'; },
    callback: async (_url, body) => {
      callbacks.push(body);
      if (body.jobId === first.jobId) { failedCallbackStarted(); await failurePending; }
      else successfulCallback();
    } });
  await worker.enqueue(first); await failureStarted;
  await Promise.all([worker.enqueue(retry), worker.enqueue(retry)]); await retryDone;
  const rows = pool.sqlite.prepare('SELECT job_id,state,payload_json FROM film_react_jobs ORDER BY job_id').all();
  assert.equal(rows.length, 2);
  assert.equal(rows[0].state, 'failed');
  assert.equal(rows[1].state, 'done');
  assert.equal(JSON.parse(rows[0].payload_json).jobId, first.jobId);
  releaseFailure(); await worker.waitForIdle();
  assert.equal(renders, 2);
  assert.deepEqual(downloads, [first.rawUrl, retry.rawUrl]);
  assert.deepEqual(uploads, [retry.uploadUrl]);
  assert.deepEqual(callbacks, [{ jobId: first.jobId, state: 'failed', error: 'ffmpeg_failed' },
    { jobId: retry.jobId, state: 'done', driveFileId: 'retry-edited-drive-id' }]);
  assert.ok(pool.sqlite.prepare('SELECT payload_json FROM film_react_jobs').all().every(row => row.payload_json === null));
  await worker.enqueue(retry); await worker.waitForIdle();
  assert.equal(renders, 2, 'a successful retry remains idempotent');
});

test('edit API validates service auth and sends accepted edit into shared queue', async t => {
  const oldKey = process.env.FILM_SERVICE_KEY, oldHq = process.env.HQ_PUBLIC_URL;
  process.env.FILM_SERVICE_KEY = env.FILM_SERVICE_KEY; process.env.HQ_PUBLIC_URL = env.HQ_PUBLIC_URL;
  t.after(() => { if (oldKey === undefined) delete process.env.FILM_SERVICE_KEY; else process.env.FILM_SERVICE_KEY = oldKey;
    if (oldHq === undefined) delete process.env.HQ_PUBLIC_URL; else process.env.HQ_PUBLIC_URL = oldHq; });
  const bodies = []; const app = express();
  registerFilmApi(app, { pool: {}, reactWorker: { enqueue: async body => bodies.push(body) },
    reactFetchWorker: {}, reactAnalysisWorker: {}, overlayWorker: {} });
  const body = request(); delete body.output;
  const send = headers => appRequest(app, { method: 'POST', path: '/film/v1/edit-render', headers, body });
  assert.equal((await send({})).status, 401);
  assert.equal((await send({ Authorization: 'Bearer test-key' })).status, 202);
  assert.equal(bodies[0].output, 'edit');
  const invalid = await appRequest(app, { method: 'POST', path: '/film/v1/edit-render',
    headers: { Authorization: 'Bearer test-key' }, body: { ...body, editSpec: spec([layer({ x: 2 })]) } });
  assert.equal(invalid.status, 400);
});

test('real ffmpeg burns a safe textfile overlay and preserves audio', async t => {
  const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
  try { if (!execFileSync(ffmpeg, ['-hide_banner', '-filters'], { encoding: 'utf8' }).includes('drawtext')) {
    t.skip('ffmpeg has no drawtext filter'); return;
  } } catch { t.skip('ffmpeg is not installed'); return; }
  const { dir } = await setup(t); const rawPath = path.join(dir, 'raw.mp4'), outputPath = path.join(dir, 'edited.mp4');
  execFileSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=180x320:r=5',
    '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '2', '-c:v', 'libx264', '-threads', '1', '-pix_fmt', 'yuv420p', '-c:a', 'aac', rawPath]);
  await renderEditVideo({ rawPath, outputPath, rawHeight: 320,
    editSpec: spec([layer({ text: "It's 100%: %{evil}\nNext line", size: 0.06 })]) }, { ffmpegPath: ffmpeg, threads: 1 });
  const { probeVideo } = require('./react-ffmpeg');
  const metadata = await probeVideo(outputPath);
  assert.equal(metadata.hasAudio, true); assert.equal(metadata.width, 180); assert.equal(metadata.height, 320);
  const frame = time => execFileSync(ffmpeg, ['-v', 'error', '-ss', String(time), '-i', outputPath,
    '-frames:v', '1', '-threads', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1']);
  assert.ok(frame(1).some(value => value > 100), 'overlay visibly changes black clip');
});
