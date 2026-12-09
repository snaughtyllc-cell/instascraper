const path = require('path');
const crypto = require('crypto');
const realFs = require('fs');
const { DEFAULT_VIDEO_DIR } = require('./videos');
const { probeVideoCodec, needsTranscode, ensurePlayable } = require('./video-compat');

const MARKER_NAME = '.compat-checked.json';
const backfillQueues = new Map();

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

function videoStat(fs, file) {
  try {
    const stat = fs.lstatSync(file);
    return stat.isFile() ? stat : null;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function readChecked(fs, marker) {
  try {
    const parsed = JSON.parse(fs.readFileSync(marker, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return Object.assign(Object.create(null), parsed);
    }
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
  return Object.create(null);
}

async function runBackfill({ limit = 25 }, deps, videoDir) {
  if (!Number.isInteger(limit) || limit < 0) throw new Error('invalid_backfill_limit');
  const fs = deps.fs || realFs;
  const probe = deps.probeVideoCodec || probeVideoCodec;
  const ensure = deps.ensurePlayable || ensurePlayable;
  const log = deps.log || console.log;
  const tally = { checked: 0, transcoded: 0, failed: 0, remaining: 0 };
  let names;
  try {
    names = fs.readdirSync(videoDir).filter(name => name.endsWith('.mp4') && !/(^|\.)tmp(\.|$)/.test(name)).sort();
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    log('[video-compat] backfill checked=0 transcoded=0 failed=0');
    return tally;
  }

  const marker = path.join(videoDir, MARKER_NAME);
  const checked = readChecked(fs, marker);
  let attempts = 0;
  for (const name of names) {
    const file = path.join(videoDir, name);
    const before = videoStat(fs, file);
    if (!before || checked[name] === before.mtimeMs) continue;
    // Once the conversion budget is exhausted, leave later files for the next
    // tick instead of probing incompatible files that cannot be handled yet.
    if (attempts >= limit) break;
    tally.checked++;
    let result;
    let convertedStat;
    try {
      const info = await probe(file, deps);
      const afterProbe = videoStat(fs, file);
      if (!afterProbe || !sameFile(before, afterProbe)) continue;
      if (!info) {
        tally.failed++;
      } else if (needsTranscode(info)) {
        attempts++;
        result = await ensure(file, {
          ...deps,
          probeVideoCodec: async () => info,
          onTranscoded: (destination, stat) => {
            if (path.resolve(destination) === file) convertedStat = stat;
          },
        });
        if (result.status === 'transcoded') tally.transcoded++;
        else if (result.status === 'failed') tally.failed++;
      }
    } catch {
      tally.failed++;
    }
    const after = videoStat(fs, file);
    // Capture conversion identity before its promise resolves: a newer download
    // can replace it before this continuation runs and must remain unchecked.
    const expected = result?.status === 'transcoded' ? convertedStat : before;
    if (after && expected && sameFile(expected, after)) {
      checked[name] = after.mtimeMs;
    }
  }

  const currentNames = new Set(names);
  for (const name of Object.keys(checked)) {
    if (!currentNames.has(name)) delete checked[name];
  }
  for (const name of names) {
    const stat = videoStat(fs, path.join(videoDir, name));
    if (!stat) delete checked[name];
    else if (checked[name] !== stat.mtimeMs) tally.remaining++;
  }

  const temp = `${marker}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(checked));
    fs.renameSync(temp, marker);
  } finally {
    try { fs.unlinkSync(temp); } catch { /* Already renamed or not created. */ }
  }
  log(`[video-compat] backfill checked=${tally.checked} transcoded=${tally.transcoded} failed=${tally.failed}`);
  return tally;
}

function backfillPlayableVideos(opts = {}, deps = {}) {
  const videoDir = path.resolve(deps.videoDir || DEFAULT_VIDEO_DIR);
  // Concurrent scheduler ticks must read the marker left by their predecessor,
  // rather than overwriting each other's progress with stale snapshots.
  const previous = backfillQueues.get(videoDir) || Promise.resolve();
  const job = previous.catch(() => {}).then(() => runBackfill(opts, deps, videoDir));
  backfillQueues.set(videoDir, job);
  const cleanup = () => {
    if (backfillQueues.get(videoDir) === job) backfillQueues.delete(videoDir);
  };
  job.then(cleanup, cleanup);
  return job;
}

module.exports = { backfillPlayableVideos };
