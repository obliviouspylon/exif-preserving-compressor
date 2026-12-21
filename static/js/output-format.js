// ---------------------------------
// OUTPUT FORMAT OF ONE IMAGE (PL02)
// ---------------------------------
// The output keeps the input format, unless the user chose to convert a PNG
// to JPEG or WebP: fileItem.convert = { target, background }. background is
// a "#rrggbb" colour for a transparent PNG converted to JPEG, else null.
// Pure functions: the report and the unit tests import this file in Node.
import { TARGETS, convertedName } from './png/convert.js';

const LABELS = { 'image/jpeg': 'JPEG', 'image/png': 'PNG', 'image/webp': 'WebP' };

export function outputType(fileItem) {
  return fileItem.convert ? fileItem.convert.target : fileItem.type;
}

export function formatLabel(type) {
  return LABELS[type] || type;
}

export function isConverted(fileItem) {
  return !!fileItem.convert;
}

// The background as [r, g, b], or null.
export function backgroundRgb(fileItem) {
  const hex = fileItem.convert && fileItem.convert.background;
  if (!hex || !/^#[0-9a-f]{6}$/i.test(hex)) return null;
  return [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
}

// The name the file gets in the ZIP before duplicates are numbered: the new
// extension only when the converted file was accepted.
export function outputName(fileItem) {
  if (fileItem.convert && fileItem.decision === 'accepted_compressed' && TARGETS[fileItem.convert.target]) {
    return convertedName(fileItem.name, fileItem.convert.target);
  }
  return fileItem.name;
}
