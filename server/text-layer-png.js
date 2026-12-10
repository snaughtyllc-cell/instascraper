const fs = require('node:fs');
const path = require('node:path');

const FONT_PATHS = Object.freeze({ tiktok: path.join(__dirname, 'fonts', 'AutoEdit-Bold.ttf'), inter: path.join(__dirname, 'fonts', 'Inter-Bold.ttf') });
let registered = false;

async function rasterizeTextLayers(layers, directory, rawHeight, rawWidth) {
  if (!layers.length) return [];
  const { createCanvas, GlobalFonts } = require('@napi-rs/canvas');
  const { FONT_FAMILIES, layoutTextLayer, drawTextLayer } = await import('./text-layer-artwork.mjs');
  if (!registered) {
    for (const [font, file] of Object.entries(FONT_PATHS)) {
      if (!GlobalFonts.registerFromPath(file, FONT_FAMILIES[font])) throw new Error('edit_font_unavailable');
    }
    registered = true;
  }
  const measureContext = createCanvas(1, 1).getContext('2d');
  return layers.map((layer, index) => {
    const artwork = layoutTextLayer(layer, rawHeight, (text, pixels, family) => {
      measureContext.font = `700 ${pixels}px ${family}`;
      return measureContext.measureText(text).width;
    }, rawWidth);
    const canvas = createCanvas(artwork.width, artwork.height);
    drawTextLayer(canvas.getContext('2d'), artwork, layer);
    const file = path.join(directory, `layer-${index}.png`);
    fs.writeFileSync(file, canvas.toBuffer('image/png'), { mode: 0o600 });
    return { path: file, ...artwork };
  });
}

module.exports = { FONT_PATHS, rasterizeTextLayers };
