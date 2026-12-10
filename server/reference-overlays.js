const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { sortConfig } = require('./sort-status');
const { attemptsToday, withSortLock } = require('./sort-runner');
const { describeReferenceOverlays, estimateCostUsd, makeGeminiClient } = require('./gemini-sort');
const { cleanReferenceOverlays } = require('./edit-spec');
const { referenceFile, usableFile, ensureReactReference } = require('./react-reference');
const { probeVideo } = require('./react-ffmpeg');

// Sidecars live beside the already durable pinned reference, keyed by shortcode.
// A single worker shares Gemini's budget ledger and bounds analysis CPU/network.
function createReferenceOverlayWorker({ pool, env = process.env, describe = describeReferenceOverlays,
  probe = probeVideo, now = Date.now, cfg = sortConfig(env), client: suppliedClient,
  ensureReference = (db, shortcode) => ensureReactReference(db, shortcode, { env }) } = {}) {
  const entries = new Map();
  let chain = Promise.resolve(), client = suppliedClient;
  const fileFor = shortcode => {
    const file = referenceFile(shortcode, env);
    return file && file.replace(/\.mp4$/, '.overlays.json');
  };
  function getResult(shortcode) {
    const file = fileFor(shortcode);
    if (!file) return { state: 'failed', overlays: [] };
    try {
      const cached = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (cached.version === 1 && Number.isFinite(cached.durationSec) && cached.durationSec > 0) {
        return { state: 'ready', durationSec: cached.durationSec,
          overlays: cleanReferenceOverlays(cached.overlays, cached.durationSec) };
      }
    } catch { /* Missing or invalid sidecar may be regenerated. */ }
    return { state: entries.get(shortcode) || 'failed', overlays: [] };
  }
  async function run(shortcode, reference) {
    const controller = new AbortController();
    const configuredTimeout = Number(env.REACT_ANALYSIS_TIMEOUT_SEC) * 1000;
    const timeoutMs = Number.isFinite(configuredTimeout) && configuredTimeout > 0 && configuredTimeout <= 2147483647
      ? configuredTimeout : 120000;
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    const expired = new Promise((_, reject) => controller.signal.addEventListener('abort',
      () => reject(new Error('overlay_timeout')), { once: true }));
    const work = async () => {
      const ref = reference || await ensureReference(pool, shortcode);
      if (!ref || !usableFile(ref.path)) throw new Error('reference_not_available');
      const durationSec = ref.durationSec || (await probe(ref.path, { env })).durationSec;
      const attemptId = await withSortLock(async () => {
        controller.signal.throwIfAborted();
        if (await attemptsToday(pool) >= cfg.dailyMax) throw new Error('gemini_daily_cap');
        const result = await pool.query(`INSERT INTO look_backfill_attempts(post_id,attempted_at,cost_usd)
          VALUES($1,$2,$3) RETURNING id`,
        [0, new Date(now()).toISOString(), estimateCostUsd({ inTokens: 3400, outTokens: 1600 }, cfg)]);
        return result.rows[0].id;
      });
      controller.signal.throwIfAborted();
      const result = await describe({ filePath: ref.path, durationSec },
        { client: client || (client = makeGeminiClient(env.GEMINI_API_KEY)), model: cfg.model, signal: controller.signal });
      if (result.usage) await pool.query('UPDATE look_backfill_attempts SET cost_usd=$1 WHERE id=$2',
        [estimateCostUsd(result.usage, cfg), attemptId]);
      controller.signal.throwIfAborted();
      const file = fileFor(shortcode), temporary = `${file}.${crypto.randomBytes(8).toString('hex')}.tmp`;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      try {
        fs.writeFileSync(temporary, JSON.stringify({ version: 1, durationSec, overlays: cleanReferenceOverlays(result.overlays, durationSec) }));
        fs.renameSync(temporary, file);
      } finally { fs.rmSync(temporary, { force: true }); }
    };
    try {
      await Promise.race([work(), expired]);
      entries.delete(shortcode);
    } catch {
      entries.set(shortcode, 'failed');
    } finally { clearTimeout(timeout); controller.abort(); }
  }
  async function request(shortcode, reference) {
    const cached = getResult(shortcode);
    if (cached.state === 'ready' || entries.has(shortcode) || !fileFor(shortcode)) return cached;
    if (!cfg.enabled) return { state: 'failed', overlays: [] };
    entries.set(shortcode, 'fetching');
    chain = chain.then(() => run(shortcode, reference));
    return { state: 'fetching', overlays: [] };
  }
  return { request, getResult, waitForIdle: () => chain };
}

module.exports = { createReferenceOverlayWorker };
