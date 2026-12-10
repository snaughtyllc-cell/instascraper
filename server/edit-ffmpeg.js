const fs = require('node:fs');
const path = require('node:path');
const { validEditSpec, editAudio } = require('./edit-spec');
const { resolveFfmpegThreads } = require('./react-ffmpeg');
const { analysisProcess } = require('./react-analysis-media');

const FONT = path.join(__dirname, 'fonts', 'AutoEdit-Bold.ttf');
const number = value => Number(value.toFixed(6));
function buildEditFfmpegArgs({ rawPath, outputPath, editSpec, layerImages,
  threads: threadOption, rawHeight = 1920, rawWidth = rawHeight * 9 / 16, audioPath, rawDuration }) {
  if (!validEditSpec(editSpec) || !Array.isArray(layerImages) || layerImages.length !== editSpec.layers.length
    || typeof rawPath !== 'string' || typeof outputPath !== 'string') throw new Error('invalid_edit_spec');
  const threads = String(resolveFfmpegThreads(threadOption));
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-threads', threads,
    '-protocol_whitelist', 'file,pipe', '-i', rawPath];
  if (audioPath) args.push('-protocol_whitelist', 'file,pipe', '-i', audioPath);
  const firstLayerInput = audioPath ? 2 : 1;
  for (const image of layerImages) {
    if (!image || typeof image.path !== 'string' || !Number.isFinite(image.offsetX) || !Number.isFinite(image.offsetY)) throw new Error('invalid_layer_image');
    args.push('-threads', threads, '-protocol_whitelist', 'file,pipe', '-i', image.path);
  }
  const filters = ['[0:v:0]setpts=PTS-STARTPTS,scale=trunc(iw*sar/2)*2:trunc(ih/2)*2,setsar=1[base]'];
  editSpec.layers.forEach((layer, index) => {
    const image = layerImages[index], previous = index ? `layer${index - 1}` : 'base';
    const alignment = layer.align === 'left' ? -layer.w / 2 : layer.align === 'right' ? layer.w / 2 : 0;
    const x = `main_w*${number(layer.x + alignment)}+${number(image.offsetX - alignment * rawWidth)}`;
    const y = `main_h*${number(layer.y)}+${number(image.offsetY)}`;
    filters.push(`[${previous}][${firstLayerInput + index}:v:0]overlay=x=${x}:y=${y}:eof_action=repeat:repeatlast=1:shortest=0:format=auto:enable='between(t,${number(layer.start_s)},${number(layer.end_s)})'[layer${index}]`);
  });
  args.push('-filter_complex', filters.join(';'), '-filter_complex_threads', threads,
    '-map', editSpec.layers.length ? `[layer${editSpec.layers.length - 1}]` : '[base]', '-map', audioPath ? '1:a:0' : '0:a:0?',
    '-threads', threads, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p',
    '-c:a', audioPath ? 'copy' : 'aac', ...(audioPath ? [] : ['-b:a', '192k']),
    '-t', String(rawDuration || editSpec.duration_s), '-movflags', '+faststart', outputPath);
  return args;
}

function buildEditAudioArgs({ rawPath, referencePath, outputPath, editSpec, rawDuration, rawHasAudio = true,
  referenceHasAudio = true, threads: threadOption }) {
  if (!validEditSpec(editSpec) || !Number.isFinite(rawDuration) || rawDuration <= 0) throw new Error('invalid_edit_spec');
  const threads = String(resolveFfmpegThreads(threadOption));
  const audio = editAudio(editSpec), useReference = audio.source === 'reference' && referencePath && referenceHasAudio;
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-threads', threads,
    '-protocol_whitelist', 'file,pipe', '-i', rawPath];
  if (useReference) args.push('-protocol_whitelist', 'file,pipe', '-i', referencePath);
  const graph = [];
  if (useReference) {
    const offset = audio.offset_s;
    graph.push(`[1:a:0]asetpts=PTS-STARTPTS${offset < 0 ? `,atrim=start=${number(-offset)},asetpts=PTS-STARTPTS` : ''}`
      + `${offset > 0 ? `,adelay=${Math.round(offset * 1000)}:all=1` : ''},apad,atrim=duration=${number(rawDuration)}[song]`);
    if (audio.keep_voice && rawHasAudio) {
      graph.push('[0:a:0]asetpts=PTS-STARTPTS,volume=0.25[voice]');
      graph.push('[song][voice]amix=inputs=2:duration=first:normalize=0[mix]');
    }
  }
  const input = useReference ? audio.keep_voice && rawHasAudio ? '[mix]' : '[song]' : rawHasAudio ? '[0:a:0]' : null;
  const fade = useReference ? `,afade=t=out:st=${number(Math.max(0, rawDuration - 0.3))}:d=${number(Math.min(0.3, rawDuration))}` : '';
  graph.push(`${input || ''}${input ? 'asetpts=PTS-STARTPTS' : 'anullsrc=r=48000:cl=stereo'},apad,atrim=duration=${number(rawDuration)}`
    + `,loudnorm=I=-16:TP=-1.5:LRA=11${fade},aresample=48000[audio]`);
  args.push('-filter_complex', graph.join(';'), '-filter_complex_threads', threads, '-map', '[audio]', '-vn',
    '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2', '-threads', threads,
    '-t', String(rawDuration), outputPath);
  return args;
}

function buildOriginalFfmpegArgs({ rawPath, audioPath, outputPath, rawDuration, threads: threadOption, copyVideo = true }) {
  const threads = String(resolveFfmpegThreads(threadOption));
  return ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-threads', threads,
    '-protocol_whitelist', 'file,pipe', '-i', rawPath, '-protocol_whitelist', 'file,pipe', '-i', audioPath,
    '-map', '0:v:0', '-map', '1:a:0', '-map_metadata', '0', '-c:v', copyVideo ? 'copy' : 'libx264',
    ...(copyVideo ? [] : ['-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p']),
    '-c:a', 'copy', '-threads', threads, '-t', String(rawDuration), '-movflags', '+faststart', outputPath];
}

async function renderEditVideo(opts, options = {}) {
  const { rasterizeTextLayers } = require('./text-layer-png');
  const rawHeight = opts.rawHeight || 1920, rawWidth = opts.rawWidth || rawHeight * 9 / 16;
  const layerImages = await rasterizeTextLayers(opts.editSpec.layers, path.dirname(opts.outputPath), rawHeight, rawWidth);
  const env = { ...process.env, FFMPEG_PATH: options.ffmpegPath || 'ffmpeg', REACT_FFMPEG_NICE: options.nice };
  const processOptions = { env, timeoutMs: options.timeoutMs || 900000 };
  if (!opts.originalPath) {
    await analysisProcess(buildEditFfmpegArgs({ ...opts, rawHeight, rawWidth, layerImages, threads: options.threads }), processOptions);
    return;
  }
  const rawDuration = opts.rawDuration || opts.editSpec.duration_s;
  const audioPath = path.join(path.dirname(opts.outputPath), 'chosen-audio.m4a');
  const audioOptions = { ...opts, rawDuration, outputPath: audioPath, threads: options.threads };
  try { await analysisProcess(buildEditAudioArgs(audioOptions), processOptions); }
  catch (error) {
    if (editAudio(opts.editSpec).source !== 'reference' || !opts.referencePath) throw error;
    // A corrupt/missing reference is never allowed to fail the take's edit.
    await analysisProcess(buildEditAudioArgs({ ...audioOptions, referencePath: undefined }), processOptions);
  }
  const originalOptions = { ...opts, audioPath, rawDuration, outputPath: opts.originalPath, threads: options.threads };
  try { await analysisProcess(buildOriginalFfmpegArgs(originalOptions), processOptions); }
  catch { await analysisProcess(buildOriginalFfmpegArgs({ ...originalOptions, copyVideo: false }), processOptions); }
  if (opts.editSpec.layers.length) {
    await analysisProcess(buildEditFfmpegArgs({ ...opts, rawHeight, rawWidth, audioPath, rawDuration, layerImages, threads: options.threads }), processOptions);
  } else fs.copyFileSync(opts.originalPath, opts.outputPath);
}

module.exports = { FONT, buildEditFfmpegArgs, buildEditAudioArgs, buildOriginalFfmpegArgs, renderEditVideo };
