const fs = require('node:fs');
const path = require('node:path');
const { validEditSpec } = require('./edit-spec');
const { resolveFfmpegThreads } = require('./react-ffmpeg');
const { analysisProcess } = require('./react-analysis-media');

const FONT = path.join(__dirname, 'fonts', 'AutoEdit-Bold.ttf');
const number = value => Number(value.toFixed(6));
// Filter paths receive two levels of ffmpeg escaping; user text never enters a filter.
const filterPath = value => value.replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, "'\\''");

function buildEditFfmpegArgs({ rawPath, outputPath, editSpec, textFiles, fontPath = FONT,
  threads: threadOption, rawHeight = 1920 }) {
  if (!validEditSpec(editSpec) || !Array.isArray(textFiles) || textFiles.length !== editSpec.layers.length
    || typeof rawPath !== 'string' || typeof outputPath !== 'string') throw new Error('invalid_edit_spec');
  const threads = String(resolveFfmpegThreads(threadOption));
  const filters = ['setpts=PTS-STARTPTS', 'scale=trunc(iw*sar/2)*2:trunc(ih/2)*2', 'setsar=1'];
  editSpec.layers.forEach((layer, index) => {
    const lines = layer.text.split('\n');
    if (!Array.isArray(textFiles[index]) || textFiles[index].length !== lines.length) throw new Error('invalid_text_files');
    const left = number(layer.x - layer.w / 2), width = number(layer.w);
    const anchor = layer.align === 'left' ? `w*${left}`
      : layer.align === 'right' ? `w*${number(left + width)}-text_w` : `w*${number(layer.x)}-text_w/2`;
    const fontPx = Math.max(1, Math.round(layer.size * rawHeight));
    lines.forEach((_line, line) => {
      // Font hhea metrics: ascender .968, descender -.251, line-height 1.2.
      const baseline = number((line * 1.2 - lines.length * 0.6 + 0.9585) * fontPx);
      filters.push(`drawtext=fontfile='${filterPath(fontPath)}':textfile='${filterPath(textFiles[index][line])}'`
        + `:expansion=none:fontcolor=${layer.color}:fontsize=${fontPx}`
        + `:x=${anchor}:y=h*${number(layer.y)}+${baseline}-ascent`
        + (layer.style === 'stroke' ? `:borderw=${Math.max(1, Math.round(fontPx * 0.06))}:bordercolor=black` : '')
        + (layer.style === 'box' ? `:box=1:boxcolor=${layer.box_color}:boxborderw=${Math.round(fontPx * 0.15)}` : '')
        + `:enable='between(t,${number(layer.start_s)},${number(layer.end_s)})'`);
    });
  });
  return ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-threads', threads,
    '-protocol_whitelist', 'file,pipe', '-i', rawPath, '-map', '0:v:0', '-map', '0:a:0?',
    '-vf', filters.join(','), '-filter_threads', threads, '-threads', threads,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', outputPath];
}

async function renderEditVideo(opts, options = {}) {
  const textFiles = opts.editSpec.layers.map((layer, index) => layer.text.split('\n').map((text, line) => {
    const file = path.join(path.dirname(opts.outputPath), `layer-${index}-${line}.txt`);
    fs.writeFileSync(file, text, { mode: 0o600 });
    return file;
  }));
  const env = { ...process.env, FFMPEG_PATH: options.ffmpegPath || 'ffmpeg', REACT_FFMPEG_NICE: options.nice };
  await analysisProcess(buildEditFfmpegArgs({ ...opts, textFiles, threads: options.threads }),
    { env, timeoutMs: options.timeoutMs || 900000 });
}

module.exports = { FONT, buildEditFfmpegArgs, renderEditVideo };
