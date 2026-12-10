const { test } = require('node:test');
const assert = require('node:assert/strict');
const { detectAudioOffset, decodeSamples } = require('./edit-audio');
const { validEditSpec } = require('./edit-spec');
const { buildEditAudioArgs, buildOriginalFfmpegArgs } = require('./edit-ffmpeg');

const audio = extra => ({ source: 'reference', offset_s: 0, keep_voice: false, ...extra });
const spec = extra => ({ version: 2, duration_s: 10, layers: [], audio: audio(extra) });
const base = { rawPath: '/tmp/raw.mp4', referencePath: '/tmp/song.mp4', outputPath: '/tmp/audio.m4a', rawDuration: 10, rawHasAudio: true, threads: 1 };
const graph = args => args[args.indexOf('-filter_complex') + 1];

test('v2 audio validation bounds all fields and v1 remains take audio', () => {
  assert.equal(validEditSpec(spec()), true);
  assert.equal(validEditSpec({ version: 1, duration_s: 10, layers: [] }), true);
  for (const update of [{ offset_s: 5.1 }, { offset_s: -5.1 }, { offset_s: Infinity }, { keep_voice: 1 }, { source: 'url' }]) {
    assert.equal(validEditSpec(spec(update)), false);
  }
  assert.equal(validEditSpec({ ...spec(), audio: undefined }), false);
});

test('synthetic positive and negative delays recover within 50ms; unrelated/silent audio uses zero', () => {
  const rate = 8000, length = rate * 3;
  let seed = 17;
  const reference = Float32Array.from({ length }, () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32 - 0.5; });
  for (const delay of [0.731, -0.416]) {
    const shift = Math.round(delay * rate);
    const take = Float32Array.from({ length }, (_, i) => (reference[i - shift] || 0) * 0.3);
    assert.ok(Math.abs(detectAudioOffset(take, reference, rate) - delay) <= 0.05);
  }
  assert.equal(detectAudioOffset(new Float32Array(length), reference), 0);
  const unrelated = Float32Array.from({ length }, () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32 - 0.5; });
  assert.equal(detectAudioOffset(unrelated, reference), 0);
});

test('sync PCM rejects invalid, nonfinite and oversized samples', () => {
  const value = Buffer.alloc(8); value.writeFloatLE(0.2, 0); value.writeFloatLE(-0.5, 4);
  assert.equal(decodeSamples(value.toString('base64')).length, 2);
  value.writeFloatLE(Infinity, 0);
  assert.equal(decodeSamples(value.toString('base64')), null);
  assert.equal(decodeSamples('!!!'), null);
  assert.equal(decodeSamples(Buffer.alloc(960004).toString('base64')), null);
});

test('audio builders delay/trim reference once, mix voice at25%, normalize and fade exact duration', () => {
  const positive = graph(buildEditAudioArgs({ ...base, editSpec: spec({ offset_s: 1.2 }) }));
  assert.match(positive, /adelay=1200:all=1/);
  assert.match(positive, /loudnorm=/); assert.match(positive, /afade=t=out:st=9.7:d=0.3/);
  assert.ok(!positive.includes('volume=0.25'));
  const negative = graph(buildEditAudioArgs({ ...base, editSpec: spec({ offset_s: -1.2, keep_voice: true }) }));
  assert.match(negative, /atrim=start=1.2/); assert.ok(!negative.includes('adelay'));
  assert.match(negative, /volume=0.25/); assert.match(negative, /amix=inputs=2:duration=first:normalize=0/);
  const fallback = graph(buildEditAudioArgs({ ...base, referenceHasAudio: false, editSpec: spec() }));
  assert.match(fallback, /^\[0:a:0\]/); assert.ok(!fallback.includes('[1:a'));
  const take = graph(buildEditAudioArgs({ ...base, editSpec: spec({ source: 'take' }) }));
  assert.match(take, /^\[0:a:0\]/);
  assert.match(graph(buildEditAudioArgs({ ...base, rawHasAudio: false, editSpec: spec({ source: 'take' }) })), /anullsrc=/);
  const original = buildOriginalFfmpegArgs({ ...base, audioPath: '/tmp/audio.m4a' });
  assert.equal(original[original.indexOf('-c:v') + 1], 'copy');
  assert.equal(original[original.indexOf('-c:a') + 1], 'copy');
  assert.ok(!original.join(' ').includes('drawtext'));
});
