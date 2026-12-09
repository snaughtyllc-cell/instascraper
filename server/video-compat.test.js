const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { probeVideoCodec, needsTranscode, transcodeToH264, ensurePlayable } = require('./video-compat');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-compat-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'clip.mp4');
  fs.writeFileSync(file, 'original vp9');
  return { dir, file };
}

function fakeProcesses({ codec = 'vp9', pixFmt = 'yuv420p', fail = false, empty = false, onTranscode } = {}) {
  return (command, args, options, callback) => {
    assert.equal(options.killSignal, 'SIGKILL');
    assert.ok(options.timeout > 0);
    if (command === 'ffprobe') {
      callback(null, JSON.stringify({ streams: [{ codec_name: codec, pix_fmt: pixFmt }] }));
      return;
    }
    assert.equal(command, 'ffmpeg');
    const tmp = args.at(-1);
    assert.match(tmp, /\.tmp\.mp4$/);
    assert.equal(args[args.indexOf('-vf') + 1], "scale='min(1080,iw)':-2");
    fs.writeFileSync(tmp, empty ? '' : 'transcoded h264');
    onTranscode?.(args, options);
    callback(fail ? new Error('ffmpeg failed') : null, '');
  };
}

test('needsTranscode accepts only supported codec and pixel-format combinations', () => {
  for (const codec of ['h264', 'hevc', 'vp9', 'av1', undefined]) {
    for (const pixFmt of ['yuv420p', 'yuvj420p', 'yuv420p10le', 'yuv444p', undefined]) {
      assert.equal(needsTranscode({ codec, pixFmt }),
        !(['h264', 'hevc'].includes(codec) && ['yuv420p', 'yuvj420p'].includes(pixFmt)), `${codec}/${pixFmt}`);
    }
  }
  assert.equal(needsTranscode(null), false);
  assert.equal(needsTranscode(undefined), false);
});

test('probe uses configured binary, safe arguments, and a bounded timeout', async () => {
  const info = await probeVideoCodec('/tmp/video name;$(no).tmp', {
    env: { FFPROBE_PATH: '/tools/my ffprobe' }, probeTimeoutMs: 4321,
    execFile(command, args, options, callback) {
      assert.equal(command, '/tools/my ffprobe');
      assert.deepEqual(args, ['-v', 'error', '-protocol_whitelist', 'file,pipe', '-select_streams', 'v:0',
        '-show_entries', 'stream=codec_name,pix_fmt', '-of', 'json', '/tmp/video name;$(no).tmp']);
      assert.equal(options.timeout, 4321);
      assert.equal(options.shell, undefined);
      callback(null, '{"streams":[{"codec_name":"vp9","pix_fmt":"yuv420p"}]}');
    },
  });
  assert.deepEqual(info, { codec: 'vp9', pixFmt: 'yuv420p' });
});

test('probe failures and invalid output return null', async () => {
  for (const stdout of ['bad json', '{}', '{"streams":[]}', '{"streams":[{}]}']) {
    assert.equal(await probeVideoCodec('/tmp/x', { execFile: (_c, _a, _o, cb) => cb(null, stdout) }), null);
  }
  assert.equal(await probeVideoCodec('/tmp/x', { execFile: (_c, _a, _o, cb) => cb(new Error('timeout')) }), null);
});

test('ensurePlayable leaves h264 bytes untouched', async (t) => {
  const { dir, file } = fixture(t);
  const result = await ensurePlayable(file, { execFile: fakeProcesses({ codec: 'h264' }) });
  assert.deepEqual(result, { status: 'ok', codec: 'h264' });
  assert.equal(fs.readFileSync(file, 'utf8'), 'original vp9');
  assert.deepEqual(fs.readdirSync(dir), ['clip.mp4']);
});

test('ensurePlayable transcodes VP9 and only replaces original after success', async (t) => {
  const { dir, file } = fixture(t);
  const result = await ensurePlayable(file, { execFile: fakeProcesses({
    onTranscode(args, options) {
      assert.equal(fs.readFileSync(file, 'utf8'), 'original vp9');
      assert.equal(path.dirname(args.at(-1)), dir);
      assert.equal(options.timeout, 180000);
      for (const [flag, expected] of [['-c:v', 'libx264'], ['-preset', 'veryfast'], ['-crf', '23'],
        ['-profile:v', 'high'], ['-pix_fmt', 'yuv420p'], ['-c:a', 'aac'], ['-b:a', '128k'],
        ['-movflags', '+faststart'], ['-threads', '1'], ['-filter_threads', '1']]) {
        assert.equal(args[args.indexOf(flag) + 1], expected);
      }
      assert.ok(args.includes('0:a:0?'));
    },
  }) });
  assert.deepEqual(result, { status: 'transcoded', codec: 'vp9' });
  assert.equal(fs.readFileSync(file, 'utf8'), 'transcoded h264');
  assert.deepEqual(fs.readdirSync(dir), ['clip.mp4']);
});

test('ffmpeg failure or empty output preserves original and removes temp', async (t) => {
  const { dir, file } = fixture(t);
  for (const options of [{ fail: true }, { empty: true }]) {
    assert.deepEqual(await ensurePlayable(file, { execFile: fakeProcesses(options) }), { status: 'failed', codec: 'vp9' });
    assert.equal(fs.readFileSync(file, 'utf8'), 'original vp9');
    assert.deepEqual(fs.readdirSync(dir), ['clip.mp4']);
  }
});

test('probe failure never invokes transcode', async () => {
  for (const probe of [async () => null, async () => { throw new Error('broken'); }]) {
    const result = await ensurePlayable('/tmp/missing', {
      probeVideoCodec: probe, transcodeToH264: () => assert.fail('unexpected transcode'),
    });
    assert.deepEqual(result, { status: 'ok', codec: null });
  }
});

test('transcode serializes direct calls and queue continues after failure', async (t) => {
  const { dir, file } = fixture(t);
  const second = path.join(dir, 'second.mp4');
  fs.writeFileSync(second, 'other vp9');
  let running = 0, peak = 0, calls = 0;
  const deps = {
    execFile(_command, args, _options, callback) {
      running++;
      peak = Math.max(peak, running);
      const call = calls++;
      fs.writeFileSync(args.at(-1), 'h264');
      setTimeout(() => { running--; callback(call === 0 ? new Error('failed') : null, ''); }, 10);
    },
  };
  assert.deepEqual(await Promise.all([transcodeToH264(file, file, deps), transcodeToH264(second, second, deps)]), [false, true]);
  assert.equal(peak, 1);
  assert.equal(calls, 2);
  assert.equal(fs.readFileSync(file, 'utf8'), 'original vp9');
  assert.equal(fs.readFileSync(second, 'utf8'), 'h264');
});

test('ensurePlayable shares the transcode queue with direct calls', async t => {
  const { dir, file } = fixture(t);
  const second = path.join(dir, 'second.mp4');
  fs.writeFileSync(second, 'second vp9');
  let running = 0, peak = 0, calls = 0;
  const deps = {
    probeVideoCodec: async () => ({ codec: 'vp9', pixFmt: 'yuv420p' }),
    execFile(_command, args, _options, callback) {
      calls++;
      peak = Math.max(peak, ++running);
      fs.writeFileSync(args.at(-1), 'h264');
      setTimeout(() => { running--; callback(null, ''); }, 10);
    },
  };
  const results = await Promise.all([
    ensurePlayable(file, deps), transcodeToH264(second, second, deps),
  ]);
  assert.deepEqual(results, [{ status: 'transcoded', codec: 'vp9' }, true]);
  assert.equal(peak, 1);
  assert.equal(calls, 2);
});

test('ensurePlayable can inject the exported transcode helper without deadlocking', { timeout: 1000 }, async t => {
  const { file } = fixture(t);
  const result = await ensurePlayable(file, {
    transcodeToH264,
    execFile: fakeProcesses(),
  });
  assert.deepEqual(result, { status: 'transcoded', codec: 'vp9' });
});

test('transcode reports the exact output before resolving and ignores observer errors', async t => {
  const { file } = fixture(t);
  let observed;
  const result = await ensurePlayable(file, {
    execFile: fakeProcesses(),
    onTranscoded(output, stat) {
      assert.equal(output, file);
      assert.equal(fs.readFileSync(output, 'utf8'), 'transcoded h264');
      observed = stat;
      throw new Error('observer failed');
    },
  });
  assert.deepEqual(result, { status: 'transcoded', codec: 'vp9' });
  assert.equal(observed.ino, fs.statSync(file).ino);
  assert.equal(observed.mtimeMs, fs.statSync(file).mtimeMs);
});

test('transcode does not overwrite a replacement or resurrect a deleted source', async (t) => {
  const { dir, file } = fixture(t);
  for (const replace of [true, false]) {
    fs.writeFileSync(file, 'original vp9');
    const result = await ensurePlayable(file, { execFile: fakeProcesses({ onTranscode() {
      fs.unlinkSync(file);
      if (replace) fs.writeFileSync(file, 'fresh download');
    } }) });
    assert.deepEqual(result, { status: 'failed', codec: 'vp9' });
    if (replace) assert.equal(fs.readFileSync(file, 'utf8'), 'fresh download');
    else assert.equal(fs.existsSync(file), false);
    assert.deepEqual(fs.readdirSync(dir), replace ? ['clip.mp4'] : []);
  }
});

test('real ffmpeg converts a one-second VP9 MP4 to h264', async (t) => {
  for (const command of ['ffmpeg', 'ffprobe']) {
    const available = spawnSync(command, ['-version'], { encoding: 'utf8', timeout: 5000 });
    if (available.error?.code === 'ENOENT') { t.skip(`${command} is not on PATH`); return; }
    assert.equal(available.status, 0, available.stderr || String(available.error));
  }
  const { file } = fixture(t);
  const generated = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15', '-t', '1',
    '-filter_threads', '1', '-c:v', 'libvpx-vp9', '-threads', '1', file],
  { encoding: 'utf8', timeout: 30000 });
  assert.equal(generated.status, 0, generated.stderr || String(generated.error));
  const deps = { env: {} };
  assert.equal((await probeVideoCodec(file, deps)).codec, 'vp9');
  assert.deepEqual(await ensurePlayable(file, deps), { status: 'transcoded', codec: 'vp9' });
  assert.deepEqual(await probeVideoCodec(file, deps), { codec: 'h264', pixFmt: 'yuv420p' });
});
