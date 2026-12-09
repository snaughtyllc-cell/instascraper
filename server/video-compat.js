const path = require('path');
const crypto = require('crypto');
const realFs = require('fs');
const { execFile } = require('child_process');

let transcodeQueue = Promise.resolve();

function enqueueTranscode(job) {
  const result = transcodeQueue.then(job);
  transcodeQueue = result.catch(() => {});
  return result;
}

function timeout(value, fallback) {
  return Number.isFinite(value) && value > 0 && value <= 2147483647 ? value : fallback;
}

function runProcess(command, args, timeoutMs, deps) {
  return new Promise((resolve, reject) => {
    // execFile invokes its callback after the child closes, including a timeout.
    // Waiting for that callback keeps the queue occupied until ffmpeg is gone.
    (deps.execFile || execFile)(command, args, {
      timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024,
      encoding: 'utf8', windowsHide: true,
    }, (error, stdout) => error ? reject(error) : resolve(stdout));
  });
}

async function probeVideoCodec(file, deps = {}) {
  const env = deps.env || process.env;
  try {
    const stdout = await runProcess(env.FFPROBE_PATH || 'ffprobe',
      ['-v', 'error', '-protocol_whitelist', 'file,pipe', '-select_streams', 'v:0',
        '-show_entries', 'stream=codec_name,pix_fmt', '-of', 'json', path.resolve(file)],
      timeout(deps.probeTimeoutMs, 30000), deps);
    const stream = JSON.parse(stdout)?.streams?.[0];
    if (typeof stream?.codec_name !== 'string' || !stream.codec_name ||
        typeof stream?.pix_fmt !== 'string' || !stream.pix_fmt) return null;
    return { codec: stream.codec_name, pixFmt: stream.pix_fmt };
  } catch {
    return null;
  }
}

function needsTranscode(info) {
  if (!info) return false;
  return !(['h264', 'hevc'].includes(info.codec) && ['yuv420p', 'yuvj420p'].includes(info.pixFmt));
}

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

async function transcodeToH264(input, output = input, deps = {}) {
  const fs = deps.fs || realFs;
  const env = deps.env || process.env;
  const source = path.resolve(input);
  const destination = path.resolve(output);
  let original;
  try {
    original = fs.statSync(source);
    if (!original.isFile()) return false;
  } catch {
    return false;
  }

  return enqueueTranscode(async () => {
    const tmp = path.join(path.dirname(destination),
      `.${path.basename(destination)}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}.tmp.mp4`);
    try {
      if (!sameFile(original, fs.statSync(source))) return false;
      await runProcess(env.FFMPEG_PATH || 'ffmpeg',
        ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
          '-protocol_whitelist', 'file,pipe', '-threads', '1', '-i', source,
          '-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'libx264', '-preset', 'veryfast',
          '-crf', '23', '-profile:v', 'high', '-pix_fmt', 'yuv420p',
          '-filter_threads', '1', '-vf', "scale='min(1080,iw)':-2",
          '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', '-threads', '1', tmp],
        timeout(deps.transcodeTimeoutMs, 180000), deps);
      const result = fs.statSync(tmp);
      if (!result.isFile() || result.size === 0 || !sameFile(original, fs.statSync(source))) return false;
      fs.renameSync(tmp, destination);
      // Let the backfill remember this exact output before another async writer
      // can publish a newer download at the same path.
      try { deps.onTranscoded?.(destination, fs.statSync(destination)); }
      catch { /* An observer cannot undo a successful replacement. */ }
      return true;
    } catch {
      return false;
    } finally {
      try { fs.unlinkSync(tmp); } catch { /* Already renamed or never created. */ }
    }
  });
}

async function ensurePlayable(file, deps = {}) {
  let info;
  try {
    info = await (deps.probeVideoCodec || probeVideoCodec)(file, deps);
  } catch {
    info = null;
  }
  const codec = info?.codec || null;
  if (!needsTranscode(info)) return { status: 'ok', codec };
  try {
    // The concrete helper owns the queue. Wrapping an injected helper here can
    // deadlock when that helper delegates to transcodeToH264 itself.
    const succeeded = await (deps.transcodeToH264 || transcodeToH264)(file, file, deps);
    return { status: succeeded ? 'transcoded' : 'failed', codec };
  } catch {
    return { status: 'failed', codec };
  }
}

module.exports = { probeVideoCodec, needsTranscode, transcodeToH264, ensurePlayable };
