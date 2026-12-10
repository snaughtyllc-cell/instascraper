// Shared verbatim with Film: geometry and drawing stay identical on both sides.
export const DEFAULT_FONT = 'tiktok';
export const FONT_FAMILIES = Object.freeze({ tiktok: 'AutoEdit', inter: 'AutoEditInter' });
const FONT_METRICS = Object.freeze({ tiktok: { ascent: 1, descent: -0.3 }, inter: { ascent: 1984 / 2048, descent: -494 / 2048 } });
export function getFontFamily(font) { return FONT_FAMILIES[font] || FONT_FAMILIES[DEFAULT_FONT]; }

function tidyPolygon(points) {
  return points.filter((point, index) => {
    const before = points[(index + points.length - 1) % points.length], after = points[(index + 1) % points.length];
    return !(point[0] === before[0] && point[0] === after[0]) && !(point[1] === before[1] && point[1] === after[1]);
  });
}

// Adjacent line bands form one union, including the inward corners at width
// changes. Rounding this outline avoids overlapping rounded rectangles.
function joinedOutline(boxes) {
  const first = boxes[0], last = boxes.at(-1);
  const points = [[first.left, first.top], [first.right, first.top]];
  for (let index = 1; index < boxes.length; index++) {
    const above = boxes[index - 1], below = boxes[index];
    if (above.right !== below.right) {
      const y = below.right > above.right ? below.top : above.bottom;
      points.push([above.right, y], [below.right, y]);
    }
  }
  points.push([last.right, last.bottom], [last.left, last.bottom]);
  for (let index = boxes.length - 1; index > 0; index--) {
    const below = boxes[index], above = boxes[index - 1];
    if (above.left !== below.left) {
      const y = below.left < above.left ? below.top : above.bottom;
      points.push([below.left, y], [above.left, y]);
    }
  }
  return tidyPolygon(points);
}

export function layoutTextLayer(layer, rawHeight, measure, rawWidth = rawHeight * 9 / 16) {
  if (!(Number.isFinite(rawHeight) && rawHeight > 0 && Number.isFinite(rawWidth) && rawWidth > 0)) throw new Error('invalid_artwork_size');
  const fontPx = Math.max(1, Math.round(layer.size * rawHeight)), fontFamily = getFontFamily(layer.font);
  const metrics = FONT_METRICS[layer.font] || FONT_METRICS[DEFAULT_FONT];
  const sourceLines = layer.text.split('\n'), lineHeight = fontPx * 1.2;
  const blockTop = -sourceLines.length * lineHeight / 2;
  const baseline = (1.2 + metrics.ascent + metrics.descent) / 2 * fontPx;
  const allocatedWidth = layer.w * rawWidth;
  const lines = sourceLines.map((text, index) => {
    const width = measure(text, fontPx, fontFamily);
    if (!Number.isFinite(width) || width < 0) throw new Error('invalid_text_measurement');
    return { text, width, x: layer.align === 'left' ? -allocatedWidth / 2 : layer.align === 'right' ? allocatedWidth / 2 - width : -width / 2,
      y: blockTop + index * lineHeight + baseline };
  });
  const padX = fontPx * 0.18, padY = fontPx * 0.08;
  const strokeWidth = layer.style === 'stroke' ? Math.max(1, Math.round(fontPx * 0.06)) * 2 : 0;
  const margin = Math.max(2, Math.ceil(fontPx * 0.25), Math.ceil(strokeWidth / 2));
  const minX = Math.min(...lines.map(line => line.x - padX));
  const maxX = Math.max(...lines.map(line => line.x + line.width + padX));
  const offsetX = Math.floor(minX - margin), offsetY = Math.floor(blockTop - padY - margin);
  const width = Math.max(1, Math.ceil(maxX + margin) - offsetX);
  const height = Math.max(1, Math.ceil(-blockTop + padY + margin) - offsetY);
  if (width > 16384 || height > 16384 || width * height > 32 * 1024 * 1024) throw new Error('text_artwork_too_large');
  const polygons = [];
  let group = [];
  for (let index = 0; index <= lines.length; index++) {
    const line = lines[index];
    if (line?.text.trim()) {
      group.push({ left: line.x - padX, right: line.x + line.width + padX,
        top: blockTop + index * lineHeight - padY, bottom: blockTop + (index + 1) * lineHeight + padY });
    } else if (group.length) { polygons.push(joinedOutline(group)); group = []; }
  }
  return { width, height, offsetX, offsetY, fontPx, fontFamily, lineHeight, strokeWidth, radius: lineHeight * 0.4,
    lines: lines.map(line => ({ ...line, x: line.x - offsetX, y: line.y - offsetY })),
    polygons: polygons.map(points => points.map(([x, y]) => [x - offsetX, y - offsetY])) };
}

function roundedPolygon(ctx, points, radius) {
  ctx.beginPath();
  points.forEach((point, index) => {
    const before = points[(index + points.length - 1) % points.length], after = points[(index + 1) % points.length];
    const incoming = Math.hypot(point[0] - before[0], point[1] - before[1]);
    const outgoing = Math.hypot(after[0] - point[0], after[1] - point[1]);
    const r = Math.min(radius, incoming / 2, outgoing / 2);
    const from = [point[0] + (before[0] - point[0]) * r / incoming, point[1] + (before[1] - point[1]) * r / incoming];
    const to = [point[0] + (after[0] - point[0]) * r / outgoing, point[1] + (after[1] - point[1]) * r / outgoing];
    if (index === 0) ctx.moveTo(...from); else ctx.lineTo(...from);
    ctx.quadraticCurveTo(...point, ...to);
  });
  ctx.closePath();
  ctx.fill();
}

export function drawTextLayer(ctx, artwork, layer) {
  ctx.save();
  ctx.clearRect(0, 0, artwork.width, artwork.height);
  if (layer.style === 'box') {
    ctx.fillStyle = layer.box_color;
    for (const polygon of artwork.polygons) roundedPolygon(ctx, polygon, artwork.radius);
  }
  ctx.font = `700 ${artwork.fontPx}px ${artwork.fontFamily}`;
  ctx.textBaseline = 'alphabetic'; ctx.textAlign = 'left'; ctx.lineJoin = 'round';
  ctx.fillStyle = layer.color;
  ctx.strokeStyle = '#000000'; ctx.lineWidth = artwork.strokeWidth;
  for (const line of artwork.lines) {
    if (artwork.strokeWidth) ctx.strokeText(line.text, line.x, line.y);
    ctx.fillText(line.text, line.x, line.y);
  }
  ctx.restore();
}
