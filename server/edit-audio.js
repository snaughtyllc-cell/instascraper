const { analysisProcess } = require('./react-analysis-media');
const { resolveFfmpegThreads } = require('./react-ffmpeg');

const SAMPLE_RATE = 8000, MAX_SECONDS = 30;

function fft(real, imaginary, inverse = false) {
  const n = real.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [real[i], real[j]] = [real[j], real[i]];
      [imaginary[i], imaginary[j]] = [imaginary[j], imaginary[i]];
    }
  }
  for (let length = 2; length <= n; length *= 2) {
    const angle = (inverse ? 2 : -2) * Math.PI / length;
    const stepReal = Math.cos(angle), stepImaginary = Math.sin(angle);
    for (let start = 0; start < n; start += length) {
      let wr = 1, wi = 0;
      for (let j = 0; j < length / 2; j++) {
        const a = start + j, b = a + length / 2;
        const br = real[b] * wr - imaginary[b] * wi, bi = real[b] * wi + imaginary[b] * wr;
        real[b] = real[a] - br; imaginary[b] = imaginary[a] - bi;
        real[a] += br; imaginary[a] += bi;
        const next = wr * stepReal - wi * stepImaginary;
        wi = wr * stepImaginary + wi * stepReal; wr = next;
      }
    }
  }
  if (inverse) for (let i = 0; i < n; i++) { real[i] /= n; imaginary[i] /= n; }
}

// Correlate actual PCM, not an amplitude envelope: short/quiet unrelated takes
// should not acquire a plausible-looking song alignment. Positive = delay song.
function detectAudioOffset(take, reference, sampleRate = SAMPLE_RATE) {
  const maximum = Math.min(take.length, reference.length, sampleRate * MAX_SECONDS);
  if (maximum < sampleRate / 2) return 0;
  const a = take.slice(0, maximum), b = reference.slice(0, maximum);
  if (!a.every(Number.isFinite) || !b.every(Number.isFinite)) return 0;
  let size = 1;
  while (size < a.length + b.length) size *= 2;
  const ar = new Float64Array(size), ai = new Float64Array(size);
  const br = new Float64Array(size), bi = new Float64Array(size);
  const ap = new Float64Array(a.length + 1), bp = new Float64Array(b.length + 1);
  for (let i = 0; i < a.length; i++) { ar[i] = a[i]; ap[i + 1] = ap[i] + a[i] ** 2; }
  for (let i = 0; i < b.length; i++) { br[i] = b[i]; bp[i + 1] = bp[i] + b[i] ** 2; }
  if (ap.at(-1) < 1e-6 || bp.at(-1) < 1e-6) return 0;
  fft(ar, ai); fft(br, bi);
  for (let i = 0; i < size; i++) {
    const real = ar[i] * br[i] + ai[i] * bi[i];
    ai[i] = ai[i] * br[i] - ar[i] * bi[i]; ar[i] = real;
  }
  fft(ar, ai, true);
  let best = 0, offset = 0;
  const window = Math.min(sampleRate * 5, maximum - Math.ceil(sampleRate / 2));
  for (let lag = -window; lag <= window; lag++) {
    const startA = Math.max(0, lag), startB = Math.max(0, -lag);
    const length = Math.min(a.length - startA, b.length - startB);
    const energy = Math.sqrt((ap[startA + length] - ap[startA]) * (bp[startB + length] - bp[startB]));
    const score = energy > 1e-6 ? ar[lag < 0 ? size + lag : lag] / energy : 0;
    if (score > best) { best = score; offset = lag / sampleRate; }
  }
  return best >= 0.2 ? Math.round(offset * 1000) / 1000 : 0;
}

function decodeSamples(value) {
  if (typeof value !== 'string' || value.length > SAMPLE_RATE * MAX_SECONDS * 4 * 4 / 3 + 4
    || value.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return null;
  const bytes = Buffer.from(value, 'base64');
  if (!bytes.length || bytes.length % 4 || bytes.length > SAMPLE_RATE * MAX_SECONDS * 4
    || bytes.toString('base64') !== value) return null;
  const samples = new Float32Array(bytes.length / 4);
  for (let i = 0; i < samples.length; i++) {
    samples[i] = bytes.readFloatLE(i * 4);
    if (!Number.isFinite(samples[i]) || Math.abs(samples[i]) > 1) return null;
  }
  return samples;
}

async function extractAudioSamples(filePath, options = {}) {
  const env = options.env || process.env;
  const { stdout } = await analysisProcess(['-hide_banner', '-loglevel', 'error', '-nostdin',
    '-threads', String(resolveFfmpegThreads(env.REACT_FFMPEG_THREADS)),
    '-protocol_whitelist', 'file,pipe', '-i', filePath, '-t', String(MAX_SECONDS),
    '-vn', '-ac', '1', '-ar', String(SAMPLE_RATE), '-f', 'f32le', 'pipe:1'],
  { env, timeoutMs: 30000, maxBytes: SAMPLE_RATE * MAX_SECONDS * 4, ...options });
  const samples = new Float32Array(stdout.length / 4);
  for (let i = 0; i < samples.length; i++) samples[i] = stdout.readFloatLE(i * 4);
  return samples;
}

module.exports = { SAMPLE_RATE, MAX_SECONDS, detectAudioOffset, decodeSamples, extractAudioSamples };
