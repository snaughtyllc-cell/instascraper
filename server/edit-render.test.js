const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
// Imported production helpers must never open a developer database in tests.
process.env.SQLITE_PATH = ':memory:';
process.env.DATABASE_URL = '';
const { validEditSpec, cleanOverlays, cleanReferenceOverlays } = require('./edit-spec');
const { FONT, buildEditFfmpegArgs, buildEditAudioArgs, buildOriginalFfmpegArgs, renderEditVideo } = require('./edit-ffmpeg');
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
const referenceLayer = extra => layer({ style: 'plain', box_color: '#FFFFFF', ...extra });
const spec = (layers = [layer()]) => ({ version: 1, duration_s: 2, layers });
const env = { HQ_PUBLIC_URL: 'https://hq.example', FILM_SERVICE_KEY: 'test-key' };
const request = extra => ({ jobId: 'aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb', output: 'edit', editSpec: spec(),
  rawUrl: 'https://hq.example/api/filming/edit/raw/a',
  callbackUrl: 'https://hq.example/api/filming/edit/callback',
  originalUploadUrl: 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=original',
  uploadUrl: 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=secret', ...extra });
async function setup(t) {
  const pool = await makeSortDb();
  await ensureFilmTables(pool, { isPg: false });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'film-edit-test-'));
  t.after(() => { pool.sqlite.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { pool, dir };
}

function editFontMetrics() {
  const font = fs.readFileSync(FONT), tables = new Map();
  for (let index = 0; index < font.readUInt16BE(4); index++) {
    const entry = 12 + index * 16;
    tables.set(font.toString('ascii', entry, entry + 4), font.readUInt32BE(entry + 8));
  }
  const head = tables.get('head'), hhea = tables.get('hhea'), os2 = tables.get('OS/2');
  return { variable: tables.has('fvar'), units: font.readUInt16BE(head + 18),
    ascent: font.readInt16BE(hhea + 4), descent: font.readInt16BE(hhea + 6),
    weight: font.readUInt16BE(os2 + 4), capHeight: font.readInt16BE(os2 + 88) };
}

test('bundled edit font is static TikTok Sans Bold with the expected baseline metrics', () => {
  assert.deepEqual(editFontMetrics(), { variable: false, units: 1000, ascent: 1000, descent: -300, weight: 700, capHeight: 705 });
  assert.match(fs.readFileSync(path.join(path.dirname(FONT), 'AutoEdit-OFL.txt'), 'utf8'), /Copyright 2024 TikTok Inc/);
});

test('font selection is optional for old specs and validates both bundled fonts', () => {
  assert.equal(validEditSpec(spec([layer()])), true);
  for (const font of ['tiktok', 'inter']) {
    assert.equal(validEditSpec(spec([layer({ font })])), true);
    assert.equal(cleanOverlays([layer({ font })], 2)[0].font, font);
  }
  for (const font of ['url', '', null, 700]) assert.equal(validEditSpec(spec([layer({ font })])), false);
});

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

test('reference extraction always starts Normal white text without changing its geometry', () => {
  const geometry = { text: 'Keep this\nexact text', start_s: 0.2, end_s: 1.7, x: 0.35, y: 0.4, w: 0.6, size: 0.075, align: 'left' };
  for (const style of ['box', 'plain', 'stroke', 'misread', undefined]) {
    assert.deepEqual(cleanReferenceOverlays([layer({ ...geometry, style, color: '#000000', box_color: '#FFFFFF' })], 2),
      [referenceLayer(geometry)]);
  }
  const explicitBox = layer({ ...geometry, style: 'box', color: '#000000', box_color: '#FFFFFF' });
  assert.equal(validEditSpec(spec([explicitBox])), true, 'a user-selected Box remains a valid edit');
  assert.deepEqual(cleanOverlays([explicitBox], 2), [explicitBox], 'generic spec cleaning preserves explicit styling');
});

test('cached reference boxes become Normal without refetching or changing extracted placement', async t => {
  const { pool, dir } = await setup(t);
  const extracted = layer({ text: 'Previously boxed', start_s: 0.3, end_s: 1.5, x: 0.4, y: 0.65, w: 0.7, size: 0.08,
    style: 'box', color: '#000000', box_color: '#FFFFFF' });
  fs.writeFileSync(path.join(dir, 'abcde.overlays.json'), JSON.stringify({ version: 1, durationSec: 2, overlays: [extracted] }));
  const worker = createReferenceOverlayWorker({ pool, env: { REACT_REF_DIR: dir },
    describe: async () => assert.fail('existing overlays must not require another extraction') });
  assert.deepEqual(await worker.request('abcde'), { state: 'ready', durationSec: 2,
    overlays: [{ ...extracted, style: 'plain', color: '#FFFFFF', box_color: '#FFFFFF' }] });
});

test('actual Gemini path extracts only overlays, caches per shortcode and logs shared cost', async t => {
  const { pool, dir } = await setup(t);
  const filePath = path.join(dir, 'abcde.mp4'); fs.writeFileSync(filePath, 'video');
  let calls = 0;
  const client = { models: { generateContent: async input => {
    calls++;
    assert.match(input.contents[0].parts[1].text, /Do not transcribe speech unless/);
    assert.match(input.contents[0].parts[1].text, /Never infer or add a box background/);
    assert.equal(input.config.responseJsonSchema.properties.overlays.maxItems, 8);
    const fields = input.config.responseJsonSchema.properties.overlays.items.properties;
    assert.deepEqual(fields.style.enum, ['plain']);
    assert.deepEqual(fields.color.enum, ['#FFFFFF']);
    assert.deepEqual(fields.box_color.enum, ['#FFFFFF']);
    // Even an old/misbehaving model response cannot reintroduce a box.
    return { text: JSON.stringify({ overlays: [layer({ y: 1.5, style: 'box', color: '#000000', box_color: '#FFFFFF' }), layer({ x: null })] }),
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10 } };
  } } };
  const worker = createReferenceOverlayWorker({ pool, env: { REACT_REF_DIR: dir, GEMINI_API_KEY: 'fake' }, client });
  assert.equal((await worker.request('abcde', { path: filePath, durationSec: 2 })).state, 'fetching');
  await worker.waitForIdle();
  assert.deepEqual(worker.getResult('abcde').overlays, [referenceLayer({ y: 1 })]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'abcde.overlays.json'), 'utf8')).overlays, [referenceLayer({ y: 1 })]);
  await worker.request('abcde');
  assert.equal(calls, 1);
  assert.equal(await attemptsToday(pool), 1);
  const restarted = createReferenceOverlayWorker({ pool, env: { REACT_REF_DIR: dir } });
  assert.deepEqual(restarted.getResult('abcde').overlays, [referenceLayer({ y: 1 })]);
});

test('PNG overlay command keeps user text out of filters and preserves audio input indices', () => {
  const text = "It's 100%: %{evil}\\\nnext";
  const args = buildEditFfmpegArgs({ rawPath: '/tmp/raw', outputPath: '/tmp/out', editSpec: spec([layer({ text })]),
    layerImages: [{ path: '/tmp/layer-0.png', offsetX: -20, offsetY: -10 }], rawHeight: 1920, threads: 1 });
  assert.ok(!args.join(' ').includes(text));
  const graph = args[args.indexOf('-filter_complex') + 1];
  assert.match(graph, /overlay=x=main_w\*0.5\+-20:y=main_h\*0.25\+-10/); assert.ok(!graph.includes('drawtext'));
  const withAudio = buildEditFfmpegArgs({ rawPath: '/tmp/raw', outputPath: '/tmp/out', audioPath: '/tmp/audio.m4a', editSpec: spec(), layerImages: [{ path: '/tmp/layer.png', offsetX: 0, offsetY: 0 }] });
  assert.match(withAudio[withAudio.indexOf('-filter_complex') + 1], /\[2:v:0\]overlay/);
  assert.ok(withAudio.includes('1:a:0'));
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
  registerFilmApi(app, { pool, reactWorker: {}, reactFetchWorker: {}, overlayWorker, probeAudio: async () => ({ hasAudio: true }),
    reactAnalysisWorker: { request: async () => assert.fail('edit must not request speech analysis') } });
  const headers = { Authorization: 'Bearer test-key' };
  const prefetched = await appRequest(app, { method: 'POST', path: '/film/v1/react-prefetch', headers,
    body: { shortcodes: ['abcde'] } });
  assert.equal(prefetched.status, 202);
  await overlayWorker.waitForIdle();
  const response = await appRequest(app, { method: 'POST', path: '/film/v1/react-reference', headers,
    body: { shortcode: 'abcde', mode: 'edit' } });
  assert.equal(response.status, 200);
  assert.equal(response.body.audioAvailable, true);
  assert.equal(response.body.overlaysState, 'ready');
  assert.equal(response.body.durationSec, 2, 'cached extraction supplies duration when the reference probe fails');
  assert.deepEqual(response.body.overlays, [referenceLayer()]);
  assert.equal(calls, 1);
  assert.match(response.body.videoUrl, /variant=original/);
});

test('edit renders share durable React queue, idempotency, callback and cleanup', async t => {
  const { pool, dir } = await setup(t); const callbacks = [], rendered = [];
  const worker = createReactRenderWorker({ pool, env, tempRoot: dir,
    download: async (_url, file) => fs.writeFileSync(file, 'raw'),
    probe: async () => ({ width: 180, height: 320, durationSec: 2, hasAudio: true }),
    editRender: async opts => { rendered.push(opts); fs.writeFileSync(opts.outputPath, 'edited'); fs.writeFileSync(opts.originalPath, 'original'); },
    render: async () => assert.fail('edit must not use React renderer'),
    upload: async () => 'edited-drive-id', callback: async (_url, body) => callbacks.push(body) });
  assert.equal(validateRenderRequest(request(), env), null);
  const v2 = { ...spec(), version: 2, audio: { source: 'take', offset_s: 0, keep_voice: false } };
  assert.equal(validateRenderRequest(request({ editSpec: v2, originalUploadUrl: undefined }), env), 'invalid_original_upload_url');
  assert.equal(validateRenderRequest(request({ originalUploadUrl: request().uploadUrl }), env), 'invalid_original_upload_url');
  assert.equal(validateRenderRequest(request({ originalUploadUrl: undefined }), env), null, 'legacy v1 queue remains compatible');
  assert.equal(validateRenderRequest(request({ rawUrl: 'https://evil.test/raw' }), env), 'invalid_raw_url');
  assert.equal(validateRenderRequest(request({ editSpec: spec([layer({ text: 'x'.repeat(121) })]) }), env), 'invalid_edit_spec');
  await Promise.all([worker.enqueue(request()), worker.enqueue(request())]); await worker.waitForIdle();
  assert.equal(rendered.length, 1);
  assert.deepEqual(callbacks, [{ jobId: request().jobId, state: 'done', driveFileId: 'edited-drive-id', originalFileId: 'edited-drive-id' }]);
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
      fs.writeFileSync(opts.outputPath, 'edited'); fs.writeFileSync(opts.originalPath, 'original');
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
  assert.deepEqual(uploads, [retry.uploadUrl, retry.originalUploadUrl]);
  assert.deepEqual(callbacks, [{ jobId: first.jobId, state: 'failed', error: 'ffmpeg_failed' },
    { jobId: retry.jobId, state: 'done', driveFileId: 'retry-edited-drive-id', originalFileId: 'retry-edited-drive-id' }]);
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

test('real ffmpeg overlays transparent text PNGs with correct metrics and preserves audio', async t => {
  const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
  try { execFileSync(ffmpeg, ['-version'], { stdio: 'ignore' }); } catch { t.skip('ffmpeg is not installed'); return; }
  const { dir } = await setup(t); const rawPath = path.join(dir, 'raw.mp4'), outputPath = path.join(dir, 'edited.mp4');
  execFileSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=180x320:r=5',
    '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '2', '-c:v', 'libx264', '-threads', '1', '-pix_fmt', 'yuv420p', '-c:a', 'aac', rawPath]);
  const originalPath = path.join(dir, 'original.mp4');
  await renderEditVideo({ rawPath, outputPath, originalPath, rawDuration: 2, rawHasAudio: true, rawHeight: 320,
    editSpec: spec([layer({ text: "It's 100%: %{evil}\nNext line", size: 0.06 })]) }, { ffmpegPath: ffmpeg, threads: 1 });
  const { probeVideo } = require('./react-ffmpeg');
  const originalMetadata = await probeVideo(originalPath);
  const metadata = await probeVideo(outputPath);
  assert.ok(Math.abs(originalMetadata.durationSec - metadata.durationSec) < 0.05);
  const plainFrame = execFileSync(ffmpeg, ['-v', 'error', '-ss', '1', '-i', originalPath, '-frames:v', '1', '-threads', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1']);
  assert.ok(!plainFrame.some(value => value > 100), 'Original has no visual additions');
  assert.equal(metadata.hasAudio, true); assert.equal(metadata.width, 180); assert.equal(metadata.height, 320);
  const frame = time => execFileSync(ffmpeg, ['-v', 'error', '-ss', String(time), '-i', outputPath,
    '-frames:v', '1', '-threads', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1']);
  assert.ok(frame(1).some(value => value > 100), 'overlay visibly changes black clip');
  const audioHash = file => execFileSync(ffmpeg, ['-v', 'error', '-i', file, '-map', '0:a:0', '-threads', '1', '-f', 'md5', 'pipe:1'], { encoding: 'utf8' });
  assert.equal(audioHash(originalPath), audioHash(outputPath), 'visual layers leave the chosen audio identical');

  // Compare rasterized cap-height/baselines against the font metrics used by
  // the preview's centered CSS line boxes, rather than only checking for ink.
  const geometryPath = path.join(dir, 'geometry.mp4');
  const pixels = 32, center = 160, metrics = editFontMetrics();
  await renderEditVideo({ rawPath, outputPath: geometryPath, rawHeight: 320,
    editSpec: spec([layer({ text: 'HH\nHH', y: 0.5, size: pixels / 320, style: 'plain' })]) }, { ffmpegPath: ffmpeg, threads: 1 });
  const raster = execFileSync(ffmpeg, ['-v', 'error', '-ss', '1', '-i', geometryPath,
    '-frames:v', '1', '-threads', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1']);
  const runs = [];
  for (let y = 0; y < 320; y++) {
    if (!raster.subarray(y * 180, (y + 1) * 180).some(value => value > 128)) continue;
    if (runs.at(-1)?.end === y - 1) runs.at(-1).end = y;
    else runs.push({ start: y, end: y });
  }
  assert.equal(runs.length, 2, 'multiline text keeps two separate line boxes');
  const baselineInLine = (1.2 + (metrics.ascent + metrics.descent) / metrics.units) / 2;
  runs.forEach((run, index) => {
    const baseline = center + (index * 1.2 - 1.2 + baselineInLine) * pixels;
    assert.ok(Math.abs(run.start - (baseline - metrics.capHeight / metrics.units * pixels)) <= 2,
      `line ${index + 1} top matches the preview font metrics`);
    assert.ok(Math.abs(run.end - baseline) <= 2, `line ${index + 1} baseline matches the preview`);
  });
});

test('real Box render matches shared PNG geometry, rounds joined line corners and respects timing in both fonts', async t => {
  const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
  try { execFileSync(ffmpeg, ['-version'], { stdio: 'ignore' }); } catch { t.skip('ffmpeg is not installed'); return; }
  const { dir } = await setup(t), rawPath = path.join(dir, 'raw-box.mp4');
  execFileSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=180x320:r=10',
    '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '2', '-c:v', 'libx264', '-threads', '1', '-pix_fmt', 'yuv420p', '-c:a', 'aac', rawPath]);
  const { createCanvas, loadImage } = require('@napi-rs/canvas');
  const { rasterizeTextLayers } = require('./text-layer-png');
  const { probeVideo } = require('./react-ffmpeg');
  const frame = (file, time) => execFileSync(ffmpeg, ['-v', 'error', '-ss', String(time), '-i', file,
    '-frames:v', '1', '-threads', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1']);
  for (const font of ['tiktok', 'inter']) {
    const box = layer({ text: 'WIDE WORD\nHi\nWIDE WORD', x: 0.5, y: 0.5, size: 24 / 320,
      style: 'box', color: '#000000', box_color: '#FFFFFF', font, start_s: 0.5, end_s: 1.5 });
    const outputPath = path.join(dir, `box-${font}.mp4`), originalPath = path.join(dir, `original-${font}.mp4`);
    await renderEditVideo({ rawPath, outputPath, originalPath, rawHeight: 320, rawWidth: 180, rawDuration: 2, rawHasAudio: true,
      editSpec: spec([box]) }, { ffmpegPath: ffmpeg, threads: 1 });
    const [artwork] = await rasterizeTextLayers([box], dir, 320, 180);
    const image = await loadImage(artwork.path), canvas = createCanvas(180, 320), context = canvas.getContext('2d');
    context.fillStyle = '#000000'; context.fillRect(0, 0, 180, 320);
    const left = 90 + artwork.offsetX, top = 160 + artwork.offsetY;
    context.drawImage(image, left, top);
    const expected = context.getImageData(0, 0, 180, 320).data, actual = frame(outputPath, 1);
    let difference = 0;
    for (let index = 0; index < actual.length; index++) difference += Math.abs(actual[index] - expected[index * 4]);
    assert.ok(difference / actual.length < 2, `${font}: video matches the exact PNG used by the shared preview drawing`);
    const polygon = artwork.polygons[0], corner = polygon[0];
    const pixel = (x, y) => actual[Math.round(y) * 180 + Math.round(x)];
    assert.ok(pixel(left + corner[0] + 1, top + corner[1] + 1) < 50, 'outer rounded corner remains transparent');
    const narrow = artwork.lines[1], wide = artwork.lines[0];
    const notchX = left + (wide.x + narrow.x) / 2;
    const narrowY = top + narrow.y - artwork.fontPx * 0.35;
    assert.ok(pixel(notchX, narrowY) < 50, 'the middle background hugs its shorter line rather than filling a rectangle');
    const concave = polygon.filter((point, index) => {
      const before = polygon[(index + polygon.length - 1) % polygon.length], after = polygon[(index + 1) % polygon.length];
      return (point[0] - before[0]) * (after[1] - point[1]) - (point[1] - before[1]) * (after[0] - point[0]) < 0;
    });
    assert.ok(concave.length >= 2, 'joined line widths retain inward corners to round');
    const inward = concave[0], inwardIndex = polygon.indexOf(inward);
    const before = polygon[(inwardIndex + polygon.length - 1) % polygon.length], after = polygon[(inwardIndex + 1) % polygon.length];
    const incoming = Math.hypot(before[0] - inward[0], before[1] - inward[1]);
    const outgoing = Math.hypot(after[0] - inward[0], after[1] - inward[1]);
    const radius = Math.min(artwork.radius, incoming / 2, outgoing / 2);
    const curvedX = inward[0] + 0.15 * radius * ((before[0] - inward[0]) / incoming + (after[0] - inward[0]) / outgoing);
    const curvedY = inward[1] + 0.15 * radius * ((before[1] - inward[1]) / incoming + (after[1] - inward[1]) / outgoing);
    assert.ok(pixel(left + curvedX, top + curvedY) > 180, 'an inward corner curves smoothly into the otherwise square notch');
    assert.ok(frame(outputPath, 0.2).every(value => value < 50), 'Box is hidden before its start');
    assert.ok(frame(outputPath, 1.8).every(value => value < 50), 'Box is hidden after its end');
    assert.ok(frame(originalPath, 1).every(value => value < 50), 'Original stays visually untouched');
    assert.ok(Math.abs((await probeVideo(outputPath)).durationSec - 2) < 0.05, 'one PNG is held without truncating or extending the take');
    const audioHash = file => execFileSync(ffmpeg, ['-v', 'error', '-i', file, '-map', '0:a:0', '-threads', '1', '-f', 'md5', 'pipe:1'], { encoding: 'utf8' });
    assert.equal(audioHash(originalPath), audioHash(outputPath));
  }
});


test('sync API is service-authenticated, validates PCM and falls back without a reference', async t => {
  const { pool, dir } = await setup(t);
  const oldKey = process.env.FILM_SERVICE_KEY, oldRef = process.env.REACT_REF_DIR;
  process.env.FILM_SERVICE_KEY = 'sync-key'; process.env.REACT_REF_DIR = dir;
  t.after(() => { if (oldKey === undefined) delete process.env.FILM_SERVICE_KEY; else process.env.FILM_SERVICE_KEY = oldKey;
    if (oldRef === undefined) delete process.env.REACT_REF_DIR; else process.env.REACT_REF_DIR = oldRef; });
  const app = express();
  let seed = 9;
  const reference = Float32Array.from({ length: 16000 }, () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32 - 0.5; });
  const take = Float32Array.from(reference, (_, i) => reference[i - 1600] || 0);
  const bytes = Buffer.alloc(take.length * 4);
  take.forEach((value, i) => bytes.writeFloatLE(value, i * 4));
  const body = { reference: { shortcode: 'abcde' }, samples: bytes.toString('base64'), sampleRate: 8000 };
  registerFilmApi(app, { pool, reactWorker: {}, reactFetchWorker: {}, reactAnalysisWorker: {}, overlayWorker: {},
    audioSamples: async () => reference });
  const send = (value = body, auth = true) => appRequest(app, { method: 'POST', path: '/film/v1/edit-audio-sync',
    headers: auth ? { Authorization: 'Bearer sync-key' } : {}, body: value });
  assert.equal((await send(body, false)).status, 401);
  assert.equal((await send({ ...body, sampleRate: 16000 })).status, 400);
  assert.deepEqual((await send()).body, { offset_s: 0, available: false });
  await pool.query("INSERT INTO film_react_refs(shortcode,state) VALUES($1,$2)", ['abcde', 'ready']);
  fs.writeFileSync(path.join(dir, 'abcde.mp4'), 'pinned');
  assert.deepEqual((await send()).body, { offset_s: 0.2, available: true });
});

test('both edit result IDs survive callback failure and restart without another render/upload', async t => {
  const { pool, dir } = await setup(t);
  const callbacks = [];
  const worker = createReactRenderWorker({ pool, env, tempRoot: dir,
    download: async (_url, file) => fs.writeFileSync(file, 'raw'),
    probe: async () => ({ width: 180, height: 320, durationSec: 2, hasAudio: true }),
    editRender: async opts => { fs.writeFileSync(opts.outputPath, 'final'); fs.writeFileSync(opts.originalPath, 'original'); },
    upload: async url => url === request().originalUploadUrl ? 'original-drive-id' : 'final-drive-id',
    callback: async () => { throw new Error('network unavailable'); } });
  await worker.enqueue(request()); await worker.waitForIdle();
  const row = pool.sqlite.prepare('SELECT * FROM film_react_jobs').get();
  assert.equal(row.drive_file_id, 'final-drive-id'); assert.equal(row.original_file_id, 'original-drive-id');
  assert.ok(row.payload_json);
  const restarted = createReactRenderWorker({ pool, env, tempRoot: dir,
    editRender: async () => assert.fail('must not re-render completed job'),
    upload: async () => assert.fail('must not upload completed job'),
    callback: async (_url, body) => callbacks.push(body) });
  await restarted.waitForIdle();
  assert.deepEqual(callbacks, [{ jobId: request().jobId, state: 'done', driveFileId: 'final-drive-id', originalFileId: 'original-drive-id' }]);
  assert.equal(pool.sqlite.prepare('SELECT payload_json FROM film_react_jobs').get().payload_json, null);
});

test('reference retrieval and audio absence fall back to her sound without failing both uploads', async t => {
  const { pool, dir } = await setup(t);
  const rendered = [], callbacks = [], uploads = [];
  const worker = createReactRenderWorker({ pool, env, tempRoot: dir,
    download: async (_url, file) => fs.writeFileSync(file, 'raw'),
    probe: async () => ({ width: 180, height: 320, durationSec: 2, hasAudio: true }),
    ensureReference: async () => { throw new Error('reference unavailable'); },
    editRender: async opts => { rendered.push(opts); fs.writeFileSync(opts.outputPath, 'final'); fs.writeFileSync(opts.originalPath, 'original'); },
    upload: async url => { uploads.push(url); return url === request().originalUploadUrl ? 'original-drive-id' : 'final-drive-id'; },
    callback: async (_url, body) => callbacks.push(body) });
  await worker.enqueue(request({ reference: { shortcode: 'abcde' },
    editSpec: { ...spec(), version: 2, audio: { source: 'reference', offset_s: 0.2, keep_voice: true } } }));
  await worker.waitForIdle();
  assert.equal(rendered[0].referencePath, undefined); assert.equal(rendered[0].rawHasAudio, true);
  assert.equal(uploads.length, 2); assert.equal(callbacks[0].state, 'done');
});

test('real ffmpeg always writes Original/Final with matching duration and identical audio', async t => {
  const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
  try { execFileSync(ffmpeg, ['-version'], { stdio: 'ignore' }); }
  catch { t.skip('ffmpeg is not installed'); return; }
  const { dir } = await setup(t);
  const rawPath = path.join(dir, 'raw.mp4'), referencePath = path.join(dir, 'song.m4a');
  execFileSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=90x160:r=10',
    '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '1.2', '-c:v', 'libx264', '-threads', '1', '-pix_fmt', 'yuv420p', '-c:a', 'aac', rawPath]);
  execFileSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=880', '-t', '2', '-threads', '1', '-c:a', 'aac', referencePath]);
  const corrupt = path.join(dir, 'corrupt.m4a'); fs.writeFileSync(corrupt, 'not audio');
  const cases = [
    { source: 'take', offset_s: 0, keep_voice: false },
    { source: 'reference', offset_s: 0.2, keep_voice: false },
    { source: 'reference', offset_s: -0.2, keep_voice: false },
    { source: 'reference', offset_s: -5, keep_voice: false, silence: true },
    { source: 'reference', offset_s: 0, keep_voice: true },
    { source: 'reference', offset_s: 0, keep_voice: false, corrupt: true },
  ];
  const { probeVideo } = require('./react-ffmpeg');
  const pcm = file => execFileSync(ffmpeg, ['-v', 'error', '-i', file, '-map', '0:a:0', '-ac', '1', '-ar', '8000', '-threads', '1', '-f', 'f32le', 'pipe:1']);
  const magnitude = (bytes, frequency, start = 0.4, end = 0.8) => {
    let real = 0, imaginary = 0;
    for (let i = Math.floor(start * 8000); i < Math.floor(end * 8000); i++) {
      const value = bytes.readFloatLE(i * 4), phase = i * frequency * 2 * Math.PI / 8000;
      real += value * Math.cos(phase); imaginary += value * Math.sin(phase);
    }
    return Math.hypot(real, imaginary);
  };
  for (let i = 0; i < cases.length; i++) {
    const { corrupt: invalid, silence, ...audio } = cases[i];
    const outputPath = path.join(dir, `final-${i}.mp4`), originalPath = path.join(dir, `original-${i}.mp4`);
    await renderEditVideo({ rawPath, referencePath: invalid ? corrupt : referencePath, outputPath, originalPath,
      rawDuration: 1.2, rawHasAudio: true, referenceHasAudio: true, rawHeight: 160,
      editSpec: { version: 2, duration_s: 1.2, layers: [], audio } }, { ffmpegPath: ffmpeg, threads: 1 });
    const original = await probeVideo(originalPath), final = await probeVideo(outputPath);
    assert.ok(Math.abs(original.durationSec - final.durationSec) <= 0.05);
    assert.ok(Math.abs(original.durationSec - 1.2) <= 0.05);
    const originalPcm = pcm(originalPath), finalPcm = pcm(outputPath);
    assert.deepEqual(originalPcm, finalPcm, 'both versions use identical chosen audio');
    const takeSound = magnitude(originalPcm, 440), referenceSound = magnitude(originalPcm, 880);
    if (silence) assert.ok(takeSound < 0.001 && referenceSound < 0.001, 'trim beyond song end pads silence');
    else if (audio.source === 'take' || invalid) assert.ok(takeSound > referenceSound * 10, 'take/fallback audio stays her sound');
    else {
      assert.ok(referenceSound > takeSound * 2, 'reference is the chosen song');
      if (audio.keep_voice) assert.ok(takeSound > referenceSound * 0.1, 'her voice remains quietly mixed');
      if (audio.offset_s > 0) assert.ok(magnitude(originalPcm, 880, 0.02, 0.12) < referenceSound * 0.01, 'positive offset starts with silence');
    }
  }
});
