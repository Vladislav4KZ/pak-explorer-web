import type { SprData, SprFrame } from '@/types';

const SPR_ID = 'IDSP';
const QUAKE_HEADER_SIZE = 36;
const GOLDSRC_HEADER_SIZE = 40;
const PALETTE_SIZE = 256;
const PALETTE_BYTES = PALETTE_SIZE * 3;
const MAX_TOP_LEVEL_FRAMES = 4096;
const MAX_GROUP_FRAMES = 4096;
const MAX_TOTAL_FRAMES = 16384;
const MAX_FRAME_PIXELS = 16 * 1024 * 1024;
const MAX_TOTAL_PIXELS = 32 * 1024 * 1024;

const spriteTypes: Record<number, string> = {
  0: 'vp_parallel_upright',
  1: 'facing_upright',
  2: 'vp_parallel',
  3: 'oriented',
  4: 'vp_parallel_oriented',
};

const textureFormats: Record<number, string> = {
  0: 'Normal',
  1: 'Additive',
  2: 'IndexAlpha',
  3: 'AlphaTest',
};

const syncTypes: Record<number, string> = { 0: 'sync', 1: 'rand' };

export interface ParseSprOptions {
  /** Quake's 768-byte RGB palette from gfx/palette.lmp. Required for SPR v1. */
  quakePalette?: Uint8Array;
}

function decodePalette(bytes: Uint8Array): [number, number, number][] {
  const palette: [number, number, number][] = [];
  for (let i = 0; i < PALETTE_SIZE; i++) {
    const base = i * 3;
    palette.push([bytes[base], bytes[base + 1], bytes[base + 2]]);
  }
  return palette;
}

/**
 * Parse Quake SPR v1, GoldSrc SPR v2, and Xash3D RGBA SPR v32 files.
 * Group intervals in SPR files are cumulative times in seconds.
 */
export function parseSpr(buffer: ArrayBuffer, options: ParseSprOptions = {}): SprData {
  const view = new DataView(buffer);
  if (buffer.byteLength < 8) throw new Error('SPR file is too small to contain its identifier and version.');

  const id = new TextDecoder('ascii').decode(new Uint8Array(buffer, 0, 4));
  if (id !== SPR_ID) throw new Error('Invalid SPR file identifier.');

  const version = view.getInt32(4, true);
  if (version !== 1 && version !== 2 && version !== 32) {
    throw new Error(`Unsupported SPR version: ${version}. Supported versions are Quake v1, GoldSrc v2, and Xash3D v32.`);
  }

  const headerSize = version === 2 ? GOLDSRC_HEADER_SIZE : QUAKE_HEADER_SIZE;
  if (buffer.byteLength < headerSize) throw new Error('SPR header is truncated.');

  const type = view.getInt32(8, true);
  // Quake v1 and Xash3D v32 use the 36-byte Quake header; GoldSrc v2
  // inserts texFormat after type and therefore uses the 40-byte header.
  const texFormat = version === 2 ? view.getInt32(12, true) : 1;
  const boundingRadius = view.getFloat32(version === 2 ? 16 : 12, true);
  const maxWidth = view.getInt32(version === 2 ? 20 : 16, true);
  const maxHeight = view.getInt32(version === 2 ? 24 : 20, true);
  const numFrames = view.getInt32(version === 2 ? 28 : 24, true);
  const beamLength = view.getFloat32(version === 2 ? 32 : 28, true);
  const syncType = view.getInt32(version === 2 ? 36 : 32, true);

  if (!(type in spriteTypes)) throw new Error(`Unsupported SPR orientation type: ${type}.`);
  if (!(texFormat in textureFormats)) throw new Error(`Unsupported SPR texture format: ${texFormat}.`);
  if (!(syncType in syncTypes)) throw new Error(`Unsupported SPR sync type: ${syncType}.`);
  if (!Number.isFinite(boundingRadius) || !Number.isFinite(beamLength)) {
    throw new Error('SPR header contains an invalid floating-point value.');
  }
  if (maxWidth <= 0 || maxHeight <= 0 || numFrames <= 0 || numFrames > MAX_TOP_LEVEL_FRAMES) {
    throw new Error('SPR header contains invalid dimensions or frame count.');
  }

  const pixelBytes = version === 32 ? 4 : 1;
  let palette: [number, number, number][] = [];
  let offset = headerSize;

  if (version === 2) {
    if (offset + 2 > buffer.byteLength) throw new Error('SPR palette count is truncated.');
    const paletteCount = view.getUint16(offset, true);
    offset += 2;
    if (paletteCount !== PALETTE_SIZE) {
      throw new Error(`Unexpected SPR palette size: ${paletteCount}. GoldSrc SPR v2 requires 256 colours.`);
    }
    if (offset + PALETTE_BYTES > buffer.byteLength) throw new Error('SPR palette is truncated.');
    palette = decodePalette(new Uint8Array(buffer, offset, PALETTE_BYTES));
    offset += PALETTE_BYTES;
  } else if (version === 1) {
    const quakePalette = options.quakePalette;
    if (!quakePalette || quakePalette.byteLength !== PALETTE_BYTES) {
      throw new Error('Quake SPR v1 requires the 768-byte gfx/palette.lmp file. Add it to the archive to preview this sprite.');
    }
    palette = decodePalette(quakePalette);
  }

  const frames: SprFrame[] = [];
  let totalPixels = 0;

  const readFrame = (group: number, groupFrame: number, duration: number, groupType: SprFrame['groupType']): void => {
    if (offset + 16 > buffer.byteLength) throw new Error('SPR frame header is truncated.');
    const originX = view.getInt32(offset, true);
    const originY = view.getInt32(offset + 4, true);
    const width = view.getInt32(offset + 8, true);
    const height = view.getInt32(offset + 12, true);
    offset += 16;

    if (width <= 0 || height <= 0 || width > maxWidth || height > maxHeight) {
      throw new Error(`SPR frame ${frames.length + 1} has invalid dimensions (${width}×${height}).`);
    }

    const pixelCount = width * height;
    const byteCount = pixelCount * pixelBytes;
    if (!Number.isSafeInteger(pixelCount) || !Number.isSafeInteger(byteCount)
      || pixelCount > MAX_FRAME_PIXELS || totalPixels + pixelCount > MAX_TOTAL_PIXELS
      || offset + byteCount > buffer.byteLength) {
      throw new Error(`SPR frame ${frames.length + 1} pixel data is invalid, too large, or truncated.`);
    }

    const imageData = new Uint8ClampedArray(pixelCount * 4);
    if (version === 32) {
      imageData.set(new Uint8Array(buffer, offset, byteCount));
    } else {
      for (let i = 0; i < pixelCount; i++) {
        const paletteIndex = view.getUint8(offset + i);
        const [r, g, b] = version === 2 && texFormat === 2
          ? palette[255]
          : palette[paletteIndex];
        const dest = i * 4;
        imageData[dest] = r;
        imageData[dest + 1] = g;
        imageData[dest + 2] = b;

        if (version === 1 || (version === 2 && texFormat === 3)) {
          imageData[dest + 3] = paletteIndex === 255 ? 0 : 255;
        } else if (version === 2 && texFormat === 2) {
          imageData[dest + 3] = paletteIndex;
        } else {
          imageData[dest + 3] = 255;
        }
      }
    }

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Could not create a canvas context to decode the SPR frame.');
    context.putImageData(new ImageData(imageData, width, height), 0, 0);

    frames.push({
      group,
      groupFrame,
      groupType,
      originX,
      originY,
      width,
      height,
      imageDataUrl: canvas.toDataURL('image/png'),
      size: pixelCount * pixelBytes,
      duration,
    });

    totalPixels += pixelCount;
    offset += byteCount;
  };

  for (let topLevelFrame = 0; topLevelFrame < numFrames; topLevelFrame++) {
    if (offset + 4 > buffer.byteLength) throw new Error('SPR frame type is truncated.');
    const frameType = view.getInt32(offset, true);
    offset += 4;

    if (frameType === 0) {
      readFrame(-1, 0, 0.1, 'single');
      continue;
    }

    // Xash3D's FRAME_ANGLED extension (2) uses the same on-disk payload as a group.
    if (frameType !== 1 && frameType !== 2) {
      throw new Error(`SPR frame ${topLevelFrame + 1} has unknown frame type ${frameType}.`);
    }
    if (offset + 4 > buffer.byteLength) throw new Error('SPR group header is truncated.');

    const groupFrameCount = view.getInt32(offset, true);
    offset += 4;
    const minimumGroupFrames = frameType === 2 ? 8 : 1;
    if (groupFrameCount < minimumGroupFrames || groupFrameCount > MAX_GROUP_FRAMES
      || frames.length + groupFrameCount > MAX_TOTAL_FRAMES
      || offset + groupFrameCount * 4 > buffer.byteLength) {
      throw new Error(`SPR group ${topLevelFrame + 1} has an invalid frame count or truncated interval table.`);
    }

    const cumulativeIntervals: number[] = [];
    let previousInterval = 0;
    for (let i = 0; i < groupFrameCount; i++) {
      const interval = view.getFloat32(offset, true);
      offset += 4;
      // Animated groups use cumulative timing values. Xash3D angled groups
      // carry the same-sized table but select frames by view direction instead.
      if (frameType === 1 && (!Number.isFinite(interval) || interval <= previousInterval)) {
        throw new Error(`SPR group ${topLevelFrame + 1} has non-positive or non-increasing frame intervals.`);
      }
      cumulativeIntervals.push(interval);
      previousInterval = interval;
    }

    for (let i = 0; i < groupFrameCount; i++) {
      const duration = frameType === 1
        ? cumulativeIntervals[i] - (i === 0 ? 0 : cumulativeIntervals[i - 1])
        : 0;
      readFrame(topLevelFrame, i, duration, frameType === 1 ? 'animated' : 'angled');
    }
  }

  return {
    version,
    type: spriteTypes[type],
    texFormat: version === 1 ? 'Quake AlphaTest' : textureFormats[texFormat],
    boundingRadius,
    maxWidth,
    maxHeight,
    numFrames,
    beamLength,
    syncType: syncTypes[syncType],
    palette,
    frames,
  };
}
