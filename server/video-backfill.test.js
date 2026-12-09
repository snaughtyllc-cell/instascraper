const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { backfillPlayableVideos } = require('./video-backfill');

function fixture(t) {
  const videoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-backfill-'));
  t.after(() => fs.rmSync(videoDir, { recursive: true, force: true }));
  const calls = { probes: [], transcodes: [], logs: [] };
  const deps = {
    videoDir,
    log: line => calls.logs.push(line),
    probeVideoCodec: async file => {
      calls.probes.push(path.basename(file));
      return { codec: fs.readFileSync(file, 'utf8'), pixFmt: 'yuv420p' };
    },
    ensurePlayable: async (file, options) => {
      calls.transcodes.push(path.basename(file));
      // A conversion replaces the inode and changes mtime, just as ffmpeg's
      // atomic rename does. The marker must acknowledge the replacement.
      const temp = `${file}.tmp.mp4`;
      fs.writeFileSync(temp, 'h264');
      fs.utimesSync(temp, new Date(10000), new Date(10000));
      fs.renameSync(temp, file);
      options.onTranscoded(file, fs.statSync(file));
      return { status: 'transcoded', codec: 'vp9' };
    },
  };
  const write = (name, codec = 'vp9') => fs.writeFileSync(path.join(videoDir, name), codec);
  const marker = () => JSON.parse(fs.readFileSync(path.join(videoDir, '.compat-checked.json'), 'utf8'));
  return { videoDir, calls, deps, write, marker };
}

test('backfill limits conversions per tick and records post-transcode mtime', async t => {
  const f = fixture(t);
  f.write('a.mp4');
  f.write('b.mp4', 'h264');
  f.write('c.mp4');
  assert.deepEqual(await backfillPlayableVideos({ limit: 1 }, f.deps),
    { checked: 1, transcoded: 1, failed: 0, remaining: 2 });
  assert.deepEqual(f.calls.transcodes, ['a.mp4']);
  assert.equal(f.marker()['a.mp4'], fs.statSync(path.join(f.videoDir, 'a.mp4')).mtimeMs);
  assert.deepEqual(await backfillPlayableVideos({ limit: 1 }, f.deps),
    { checked: 2, transcoded: 1, failed: 0, remaining: 0 });
  assert.deepEqual(f.calls.probes, ['a.mp4', 'b.mp4', 'c.mp4']);
  assert.deepEqual(f.calls.logs, [
    '[video-compat] backfill checked=1 transcoded=1 failed=0',
    '[video-compat] backfill checked=2 transcoded=1 failed=0',
  ]);
});

test('backfill skips temporary files, directories, and symlinks', async t => {
  const f = fixture(t);
  f.write('a.mp4', 'h264');
  f.write('a.123.tmp');
  f.write('a.123.tmp.mp4');
  f.write('other.txt');
  fs.mkdirSync(path.join(f.videoDir, 'directory.mp4'));
  fs.symlinkSync(path.join(f.videoDir, 'a.mp4'), path.join(f.videoDir, 'link.mp4'));
  assert.deepEqual(await backfillPlayableVideos({}, f.deps),
    { checked: 1, transcoded: 0, failed: 0, remaining: 0 });
  assert.deepEqual(f.calls.probes, ['a.mp4']);
});

test('backfill skips checked files until their mtime changes', async t => {
  const f = fixture(t);
  f.write('a.mp4', 'h264');
  await backfillPlayableVideos({}, f.deps);
  assert.equal((await backfillPlayableVideos({}, f.deps)).checked, 0);
  const file = path.join(f.videoDir, 'a.mp4');
  const changed = new Date(fs.statSync(file).mtimeMs + 2000);
  fs.utimesSync(file, changed, changed);
  assert.equal((await backfillPlayableVideos({}, f.deps)).checked, 1);
  assert.deepEqual(f.calls.probes, ['a.mp4', 'a.mp4']);
});

test('backfill counts failed conversions toward the limit and does not retry unchanged failures', async t => {
  const f = fixture(t);
  for (const name of ['a.mp4', 'b.mp4', 'c.mp4']) f.write(name);
  f.deps.ensurePlayable = async () => ({ status: 'failed', codec: 'vp9' });
  assert.deepEqual(await backfillPlayableVideos({ limit: 2 }, f.deps),
    { checked: 2, transcoded: 0, failed: 2, remaining: 1 });
  assert.deepEqual(await backfillPlayableVideos({ limit: 2 }, f.deps),
    { checked: 1, transcoded: 0, failed: 1, remaining: 0 });
  assert.deepEqual(await backfillPlayableVideos({ limit: 2 }, f.deps),
    { checked: 0, transcoded: 0, failed: 0, remaining: 0 });
});

test('backfill records failed probes so broken files do not loop', async t => {
  const f = fixture(t);
  f.write('broken.mp4');
  f.deps.probeVideoCodec = async () => null;
  assert.deepEqual(await backfillPlayableVideos({}, f.deps),
    { checked: 1, transcoded: 0, failed: 1, remaining: 0 });
  assert.equal((await backfillPlayableVideos({}, f.deps)).checked, 0);
  assert.deepEqual(f.calls.transcodes, []);
});

test('concurrent backfills serialize marker updates and recover from malformed JSON', async t => {
  const f = fixture(t);
  f.write('a.mp4');
  f.write('b.mp4');
  fs.writeFileSync(path.join(f.videoDir, '.compat-checked.json'), '{broken');
  const convert = f.deps.ensurePlayable;
  let active = 0, peak = 0;
  f.deps.ensurePlayable = async (...args) => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    const result = await convert(...args);
    active--;
    return result;
  };
  const results = await Promise.all([
    backfillPlayableVideos({ limit: 1 }, f.deps),
    backfillPlayableVideos({ limit: 1 }, f.deps),
  ]);
  assert.equal(peak, 1);
  assert.equal(results[0].transcoded + results[1].transcoded, 2);
  assert.deepEqual(Object.keys(f.marker()), ['a.mp4', 'b.mp4']);
  assert.deepEqual(f.calls.probes, ['a.mp4', 'b.mp4']);
});

test('backfill leaves files replaced during probing unchecked', async t => {
  const f = fixture(t);
  f.write('a.mp4');
  f.deps.probeVideoCodec = async file => {
    fs.writeFileSync(`${file}.replacement`, 'h264');
    fs.renameSync(`${file}.replacement`, file);
    return { codec: 'vp9', pixFmt: 'yuv420p' };
  };
  assert.deepEqual(await backfillPlayableVideos({}, f.deps),
    { checked: 1, transcoded: 0, failed: 0, remaining: 1 });
  assert.deepEqual(f.marker(), {});
  assert.deepEqual(f.calls.transcodes, []);
  f.deps.probeVideoCodec = async () => ({ codec: 'h264', pixFmt: 'yuv420p' });
  assert.equal((await backfillPlayableVideos({}, f.deps)).remaining, 0);
});

test('backfill does not acknowledge a newer source after conversion fails', async t => {
  const f = fixture(t);
  f.write('a.mp4');
  f.deps.ensurePlayable = async file => {
    fs.writeFileSync(`${file}.replacement`, 'h264');
    fs.renameSync(`${file}.replacement`, file);
    return { status: 'failed', codec: 'vp9' };
  };
  assert.deepEqual(await backfillPlayableVideos({}, f.deps),
    { checked: 1, transcoded: 0, failed: 1, remaining: 1 });
  assert.deepEqual(f.marker(), {});
});

test('backfill handles a missing cache and rejects invalid limits', async t => {
  const f = fixture(t);
  fs.rmSync(f.videoDir, { recursive: true });
  assert.deepEqual(await backfillPlayableVideos({}, f.deps),
    { checked: 0, transcoded: 0, failed: 0, remaining: 0 });
  await assert.rejects(backfillPlayableVideos({ limit: -1 }, f.deps), /invalid_backfill_limit/);
});

test('backfill defaults to at most 25 conversion attempts', async t => {
  const f = fixture(t);
  for (let i = 0; i < 26; i++) f.write(`${String(i).padStart(2, '0')}.mp4`);
  assert.deepEqual(await backfillPlayableVideos({}, f.deps),
    { checked: 25, transcoded: 25, failed: 0, remaining: 1 });
  assert.equal(f.calls.transcodes.length, 25);
});

test('backfill leaves a newer source unchecked after conversion succeeds', async t => {
  const f = fixture(t);
  f.write('a.mp4');
  const convert = f.deps.ensurePlayable;
  f.deps.ensurePlayable = async (file, options) => {
    const result = await convert(file, options);
    fs.writeFileSync(`${file}.replacement`, 'vp9');
    fs.renameSync(`${file}.replacement`, file);
    return result;
  };
  assert.deepEqual(await backfillPlayableVideos({}, f.deps),
    { checked: 1, transcoded: 1, failed: 0, remaining: 1 });
  assert.deepEqual(f.marker(), {});
  assert.equal(fs.readFileSync(path.join(f.videoDir, 'a.mp4'), 'utf8'), 'vp9');
});

test('backfill requires observed output identity before acknowledging successful conversion', async t => {
  const f = fixture(t);
  f.write('a.mp4');
  f.deps.ensurePlayable = async () => ({ status: 'transcoded', codec: 'vp9' });
  assert.deepEqual(await backfillPlayableVideos({}, f.deps),
    { checked: 1, transcoded: 1, failed: 0, remaining: 1 });
  assert.deepEqual(f.marker(), {});
});

test('manual backfill drains successive batches and stops when no progress is possible', async () => {
  const original = Module._load;
  const scriptPath = require.resolve('./scripts/backfill-playable-videos');
  let results = [];
  let calls = 0;
  Module._load = function (request, parent, isMain) {
    if (request === '../video-backfill' && parent.filename === scriptPath) {
      return { backfillPlayableVideos: async options => {
        assert.deepEqual(options, { limit: 25 });
        calls++;
        assert.ok(results.length, 'must stop once all supplied batches finish');
        return results.shift();
      } };
    }
    return original.apply(this, arguments);
  };
  delete require.cache[scriptPath];
  try {
    const { main } = require(scriptPath);
    results = [{ checked: 25, remaining: 2 }, { checked: 2, remaining: 0 }];
    await main();
    assert.equal(calls, 2);
    results = [{ checked: 0, remaining: 1 }];
    await main();
    assert.equal(calls, 3);
  } finally {
    Module._load = original;
    delete require.cache[scriptPath];
  }
});
