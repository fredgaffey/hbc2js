// Moved verbatim from device.ts (device split D1); see device.ts for the overview.
import { inflateSync, deflateSync } from "node:zlib";

// --- pure: minimal PNG codec (no runtime dependency; T3b) ---------------------
//
// Decodes/encodes just enough PNG to classify a screencap/simctl frame and
// write a downscaled thumbnail: 8-bit, non-interlaced, colour type 2 (RGB) or
// 6 (RGBA) — what `adb exec-out screencap -p` and `xcrun simctl io screenshot`
// both produce. Anything else (16-bit, palette, interlaced) throws; that is a
// capture-classified-as-failure, never a silent guess.

export const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

export function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export interface Frame {
  width: number;
  height: number;
  pixels: Uint8Array;
}

/** Decode a PNG buffer into `{width, height, pixels}` (pixels: RGBA Uint8Array). */
export function decodePng(buf: Buffer | Uint8Array): Frame {
  if (!Buffer.isBuffer(buf) && !(buf instanceof Uint8Array)) {
    throw new Error("decodePng: expected a Buffer/Uint8Array");
  }
  const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (bytes.length < 8 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error("not a PNG (bad signature)");
  }
  let offset = 8;
  let width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
  const idatChunks: Buffer[] = [];
  while (offset + 8 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString("ascii", offset + 4, offset + 8);
    const dataStart = offset + 8;
    const data = bytes.subarray(dataStart, dataStart + length);
    offset = dataStart + length + 4; // skip data + CRC
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data.readUInt8(8);
      colorType = data.readUInt8(9);
      interlace = data.readUInt8(12);
    } else if (type === "IDAT") {
      idatChunks.push(data);
    } else if (type === "IEND") {
      break;
    }
  }
  if (bitDepth !== 8) throw new Error(`unsupported PNG bit depth ${bitDepth} (only 8-bit supported)`);
  if (interlace !== 0) throw new Error("unsupported PNG interlace mode (only non-interlaced supported)");
  if (colorType !== 2 && colorType !== 6) throw new Error(`unsupported PNG colour type ${colorType} (only RGB/RGBA supported)`);
  const channels = colorType === 6 ? 4 : 3;
  const raw = inflateSync(Buffer.concat(idatChunks));
  const stride = width * channels;
  const pixels = new Uint8Array(width * height * 4);
  const prevRow = new Uint8Array(stride);
  let rowStart = 0;
  for (let y = 0; y < height; y++) {
    const filterType = raw[rowStart] as number;
    const rowData = raw.subarray(rowStart + 1, rowStart + 1 + stride);
    const out = new Uint8Array(stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? (out[x - channels] as number) : 0;
      const b = prevRow[x] as number;
      const c = x >= channels ? (prevRow[x - channels] as number) : 0;
      const rawX = rowData[x] as number;
      let value: number;
      switch (filterType) {
        case 0: value = rawX; break;
        case 1: value = (rawX + a) & 0xff; break;
        case 2: value = (rawX + b) & 0xff; break;
        case 3: value = (rawX + Math.floor((a + b) / 2)) & 0xff; break;
        case 4: value = (rawX + paeth(a, b, c)) & 0xff; break;
        default: throw new Error(`unsupported PNG filter type ${filterType}`);
      }
      out[x] = value;
    }
    for (let x = 0; x < width; x++) {
      const si = x * channels;
      const di = (y * width + x) * 4;
      pixels[di] = out[si] as number;
      pixels[di + 1] = out[si + 1] as number;
      pixels[di + 2] = out[si + 2] as number;
      pixels[di + 3] = channels === 4 ? (out[si + 3] as number) : 255;
    }
    prevRow.set(out);
    rowStart += 1 + stride;
  }
  return { width, height, pixels };
}

export function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i] as number;
    for (let k = 0; k < 8; k++) {
      crc = (crc & 1) ? (crc >>> 1) ^ 0xedb88320 : (crc >>> 1);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

/** Encode `{width, height, pixels}` (RGBA) into a PNG buffer (colour type 6, filter none). */
export function encodePng(width: number, height: number, pixels: Uint8Array): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.writeUInt8(8, 8);
  ihdr.writeUInt8(6, 9);
  ihdr.writeUInt8(0, 10);
  ihdr.writeUInt8(0, 11);
  ihdr.writeUInt8(0, 12);
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    for (let x = 0; x < stride; x++) raw[y * (stride + 1) + 1 + x] = pixels[y * stride + x] as number;
  }
  const idatData = deflateSync(raw);
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idatData),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Nearest-neighbour downscale to `targetWidth`, preserving aspect ratio. */
export function downscale(frame: Frame, targetWidth: number): Frame {
  const { width, height, pixels } = frame;
  if (targetWidth >= width) return frame;
  const scale = targetWidth / width;
  const targetHeight = Math.max(1, Math.round(height * scale));
  const out = new Uint8Array(targetWidth * targetHeight * 4);
  for (let ty = 0; ty < targetHeight; ty++) {
    const sy = Math.min(height - 1, Math.floor(ty / scale));
    for (let tx = 0; tx < targetWidth; tx++) {
      const sx = Math.min(width - 1, Math.floor(tx / scale));
      const si = (sy * width + sx) * 4;
      const di = (ty * targetWidth + tx) * 4;
      out[di] = pixels[si] as number;
      out[di + 1] = pixels[si + 1] as number;
      out[di + 2] = pixels[si + 2] as number;
      out[di + 3] = pixels[si + 3] as number;
    }
  }
  return { width: targetWidth, height: targetHeight, pixels: out };
}
