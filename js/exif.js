import { fetchData } from './site.js';

const JPEG_MARKER = {
  SOI: 0xffd8,
  SOS: 0xda,
  EOI: 0xd9,
  APP1: 0xe1,
  TEM: 0x01,
  RST0: 0xd0,
  RST7: 0xd7,
};

const TIFF_MAGIC = 42;
const TIFF_TYPE = {
  ASCII: 2,
  SHORT: 3,
  LONG: 4,
  RATIONAL: 5,
  SRATIONAL: 10,
};

const TYPE_SIZES = new Map([
  [TIFF_TYPE.ASCII, 1],
  [TIFF_TYPE.SHORT, 2],
  [TIFF_TYPE.LONG, 4],
  [TIFF_TYPE.RATIONAL, 8],
  [TIFF_TYPE.SRATIONAL, 8],
]);

const IFD0_TAGS = new Map([
  [0x010f, 'make'],
  [0x0110, 'model'],
  [0x8769, 'exifPointer'],
]);

const EXIF_TAGS = new Map([
  [0x829a, 'exposureTime'],
  [0x829d, 'fNumber'],
  [0x8827, 'iso'],
  [0x9003, 'dateTimeOriginal'],
  [0x920a, 'focalLength'],
  [0xa434, 'lensModel'],
]);

const LENS_ALIASES = new Map([
  ['AF 15/1.7 XF', 'Viltrox Air 15mm f/1.7'],
  ['AF 56/1.7 XF', 'Viltrox Air 56mm f/1.7'],
]);

const utf8Decoder = new TextDecoder('utf-8');
const exifCache = new Map();

function decodeAscii(bytes, offset, length) {
  if (offset < 0 || offset + length > bytes.length) return '';
  return utf8Decoder.decode(bytes.subarray(offset, offset + length)).replace(/\0+$/, '').trim();
}

function readTagValue(view, bytes, baseOffset, entryOffset, type, count, littleEndian) {
  const unitSize = TYPE_SIZES.get(type);
  if (!unitSize || count <= 0) return null;

  const byteLength = unitSize * count;
  const valueOffset = byteLength <= 4
    ? entryOffset + 8
    : baseOffset + view.getUint32(entryOffset + 8, littleEndian);

  if (valueOffset < baseOffset || valueOffset + byteLength > view.byteLength) {
    return null;
  }

  if (type === TIFF_TYPE.ASCII) return decodeAscii(bytes, valueOffset, count);
  if (type === TIFF_TYPE.SHORT) return view.getUint16(valueOffset, littleEndian);
  if (type === TIFF_TYPE.LONG) return view.getUint32(valueOffset, littleEndian);

  if (type === TIFF_TYPE.RATIONAL || type === TIFF_TYPE.SRATIONAL) {
    const readInt = type === TIFF_TYPE.RATIONAL ? view.getUint32.bind(view) : view.getInt32.bind(view);
    const denominator = readInt(valueOffset + 4, littleEndian);
    return denominator === 0 ? null : readInt(valueOffset, littleEndian) / denominator;
  }

  return null;
}

function readIfd(view, bytes, tiffStart, ifdOffset, tagMap, littleEndian) {
  const result = {};
  const absOffset = tiffStart + ifdOffset;
  if (ifdOffset < 0 || absOffset + 2 > view.byteLength) return result;

  const entryCount = view.getUint16(absOffset, littleEndian);
  for (let i = 0; i < entryCount; i += 1) {
    const entryOffset = absOffset + 2 + i * 12;
    if (entryOffset + 12 > view.byteLength) break;

    const tagName = tagMap.get(view.getUint16(entryOffset, littleEndian));
    if (!tagName) continue;

    const type = view.getUint16(entryOffset + 2, littleEndian);
    const count = view.getUint32(entryOffset + 4, littleEndian);
    const value = readTagValue(view, bytes, tiffStart, entryOffset, type, count, littleEndian);
    if (value !== null && value !== '') {
      result[tagName] = value;
    }
  }
  return result;
}

function formatPositiveNumber(value, prefix = '', suffix = '') {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  const formatted = Number.isInteger(value) ? String(value) : value.toFixed(1).replace(/\.0$/, '');
  return `${prefix}${formatted}${suffix}`;
}

function formatExposure(seconds) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return null;
  if (seconds >= 1) {
    const rounded = Number.isInteger(seconds) ? seconds : Number(seconds.toFixed(1));
    return `${rounded}s`;
  }
  return `1/${Math.round(1 / seconds)}s`;
}

function formatExifDate(rawDate) {
  if (typeof rawDate !== 'string') return null;
  const match = rawDate.match(/^(\d{4}):(\d{2}):(\d{2})(?:\s+(\d{2}):(\d{2}):(\d{2}))?/);
  if (!match) return rawDate;
  const datePart = `${match[1]}-${match[2]}-${match[3]}`;
  return match[4] ? `${datePart}T${match[4]}:${match[5]}:${match[6]}` : datePart;
}

function combineCameraName(make, model) {
  if (!make) return model || null;
  if (!model) return make;
  return model.toLowerCase().startsWith(make.toLowerCase()) ? model : `${make} ${model}`;
}

function normalizeExif(exif) {
  if (exif.focalLength === '21mm' || exif.lens === '21.0 mm') {
    return { ...exif, focalLength: '35mm', lens: 'Brightin Star 35mm f/0.95' };
  }
  if (exif.lens && LENS_ALIASES.has(exif.lens)) {
    return { ...exif, lens: LENS_ALIASES.get(exif.lens) };
  }
  return exif;
}

/**
 * Parse EXIF metadata directly from a JPEG ArrayBuffer using DataView.
 */
export function parseExifFromBuffer(arrayBuffer) {
  if (!(arrayBuffer instanceof ArrayBuffer) || arrayBuffer.byteLength < 12) return null;

  const view = new DataView(arrayBuffer);
  const bytes = new Uint8Array(arrayBuffer);
  if (view.getUint16(0, false) !== JPEG_MARKER.SOI) return null;

  let offset = 2;
  while (offset + 4 <= view.byteLength && bytes[offset] === 0xff) {
    const marker = bytes[offset + 1];
    if (marker === JPEG_MARKER.SOS || marker === JPEG_MARKER.EOI) break;
    if (marker === JPEG_MARKER.TEM || (marker >= JPEG_MARKER.RST0 && marker <= JPEG_MARKER.RST7)) {
      offset += 2;
      continue;
    }

    const segmentLength = view.getUint16(offset + 2, false);
    if (segmentLength < 2) break;

    if (marker === JPEG_MARKER.APP1 && offset + 10 <= view.byteLength && decodeAscii(bytes, offset + 4, 6) === 'Exif') {
      const tiffStart = offset + 10;
      if (tiffStart + 8 > view.byteLength) return null;

      const byteOrder = decodeAscii(bytes, tiffStart, 2);
      if (byteOrder !== 'II' && byteOrder !== 'MM') return null;

      const littleEndian = byteOrder === 'II';
      if (view.getUint16(tiffStart + 2, littleEndian) !== TIFF_MAGIC) return null;

      const ifd0Offset = view.getUint32(tiffStart + 4, littleEndian);
      const ifd0 = readIfd(view, bytes, tiffStart, ifd0Offset, IFD0_TAGS, littleEndian);
      const subIfd = typeof ifd0.exifPointer === 'number'
        ? readIfd(view, bytes, tiffStart, ifd0.exifPointer, EXIF_TAGS, littleEndian)
        : {};

      const dateTime = formatExifDate(subIfd.dateTimeOriginal);
      return normalizeExif({
        camera: combineCameraName(ifd0.make, ifd0.model),
        lens: subIfd.lensModel ?? null,
        focalLength: formatPositiveNumber(subIfd.focalLength, '', 'mm'),
        aperture: formatPositiveNumber(subIfd.fNumber, 'f/'),
        shutterSpeed: formatExposure(subIfd.exposureTime),
        iso: typeof subIfd.iso === 'number' ? `ISO ${subIfd.iso}` : null,
        date: dateTime ? dateTime.slice(0, 10) : null,
        dateTime,
      });
    }

    offset += 2 + segmentLength;
  }

  return null;
}

/**
 * Fetch only the initial 64 KB of a JPEG via HTTP Range and parse its EXIF tags.
 */
export async function readExif(url, { signal } = {}) {
  if (exifCache.has(url)) return exifCache.get(url);

  try {
    const buffer = await fetchData(url, 'arrayBuffer', {
      signal,
      headers: { Range: 'bytes=0-65535' },
    });
    const parsed = parseExifFromBuffer(buffer);
    exifCache.set(url, parsed);
    return parsed;
  } catch (err) {
    if (err.cause instanceof DOMException && (err.cause.name === 'AbortError' || err.cause.name === 'TimeoutError')) {
      return null;
    }
    throw err;
  }
}
