const COLOR = /^#[0-9a-f]{6}$/i;
const finite = value => typeof value === 'number' && Number.isFinite(value);
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));

function validLayer(layer, duration) {
  return !!layer && typeof layer.text === 'string' && !!layer.text.trim() && layer.text.length <= 120
    && !/[\x00-\x09\x0b-\x1f\x7f]/.test(layer.text)
    && ['start_s', 'end_s', 'x', 'y', 'w', 'size'].every(key => finite(layer[key]))
    && layer.start_s >= 0 && layer.end_s > layer.start_s && layer.end_s <= duration
    && ['x', 'y', 'w', 'size'].every(key => layer[key] >= 0 && layer[key] <= 1)
    && layer.w > 0 && layer.size > 0
    && ['left', 'center', 'right'].includes(layer.align)
    && ['plain', 'stroke', 'box'].includes(layer.style)
    && typeof layer.color === 'string' && COLOR.test(layer.color)
    && typeof layer.box_color === 'string' && COLOR.test(layer.box_color);
}

function validEditSpec(spec) {
  return !!spec && spec.version === 1 && finite(spec.duration_s) && spec.duration_s > 0 && spec.duration_s <= 600
    && Array.isArray(spec.layers) && spec.layers.length <= 8
    && spec.layers.every(layer => validLayer(layer, spec.duration_s));
}

// Model output is untrusted. Drop incomplete entries; clamp finite measurements.
function cleanOverlays(value, duration) {
  if (!Array.isArray(value) || !finite(duration) || duration <= 0) return [];
  return value.flatMap(layer => {
    if (!layer || !['start_s', 'end_s', 'x', 'y', 'w', 'size'].every(key => finite(layer[key]))) return [];
    const cleaned = { text: typeof layer.text === 'string' ? layer.text.replace(/\r\n?/g, '\n').trim() : '',
      start_s: clamp(layer.start_s, 0, duration), end_s: clamp(layer.end_s, 0, duration),
      x: clamp(layer.x, 0, 1), y: clamp(layer.y, 0, 1), w: clamp(layer.w, 0, 1), size: clamp(layer.size, 0, 1),
      align: layer.align, style: layer.style, color: layer.color, box_color: layer.box_color };
    return validLayer(cleaned, duration) ? [cleaned] : [];
  }).slice(0, 8);
}

module.exports = { validLayer, validEditSpec, cleanOverlays };
