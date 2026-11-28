#!/usr/bin/env node
/**
 * Generate crisp anti-aliased PNG PWA icons (180x180, 192x192, 512x512) with zero dependencies.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function sdRoundBox(px, py, cx, cy, hx, hy, r) {
  const qx = Math.abs(px - cx) - hx + r;
  const qy = Math.abs(py - cy) - hy + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

function sdSegment(px, py, ax, ay, bx, by, radius) {
  const pax = px - ax;
  const pay = py - ay;
  const bax = bx - ax;
  const bay = by - ay;
  const h = Math.max(0, Math.min(1, (pax * bax + pay * bay) / (bax * bax + bay * bay)));
  return Math.hypot(pax - bax * h, pay - bay * h) - radius;
}

/**
 * Signed distance for clean geometric "En" mark in normalized [-1, 1] coordinates.
 */
function sdEnMark(x, y) {
  const sw = 0.068; // stroke radius

  // Letter "E" (left side: x in [-0.52, -0.08], y in [-0.36, 0.36])
  let d = sdSegment(x, y, -0.46, -0.34, -0.46, 0.34, sw); // stem
  d = Math.min(d, sdSegment(x, y, -0.46, -0.34, -0.10, -0.34, sw)); // top bar
  d = Math.min(d, sdSegment(x, y, -0.46, 0.0, -0.15, 0.0, sw)); // middle bar
  d = Math.min(d, sdSegment(x, y, -0.46, 0.34, -0.10, 0.34, sw)); // bottom bar

  // Letter "n" (right side: x in [0.10, 0.52], y in [-0.14, 0.36])
  d = Math.min(d, sdSegment(x, y, 0.14, -0.10, 0.14, 0.34, sw)); // left stem
  d = Math.min(d, sdSegment(x, y, 0.50, 0.06, 0.50, 0.34, sw)); // right leg

  // Smooth circular arch connecting left stem top to right leg
  const cx = 0.32;
  const cy = 0.06;
  const archR = 0.18;
  const distToArchCenter = Math.hypot(x - cx, y - cy);
  if (y <= cy) {
    d = Math.min(d, Math.abs(distToArchCenter - archR) - sw);
  }

  return d;
}

function createIconPng(size) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  const aa = 2.2 / size;

  for (let py = 0; py < size; py += 1) {
    const rowStart = py * (size * 4 + 1);
    raw[rowStart] = 0;

    for (let px = 0; px < size; px += 1) {
      const idx = rowStart + 1 + px * 4;
      const u = (px + 0.5) / size;
      const v = (py + 0.5) / size;
      const nx = u * 2 - 1;
      const ny = v * 2 - 1;

      // Rich modern blue-indigo gradient (#3b82f6 -> #1d4ed8)
      const t = Math.min(1, Math.max(0, u * 0.45 + v * 0.55));
      let r = 59 + (29 - 59) * t;
      let g = 130 + (78 - 130) * t;
      let b = 246 + (216 - 246) * t;

      // Subtle inner glow card accent
      const cardD = sdRoundBox(nx, ny, 0, 0, 0.84, 0.84, 0.24);
      if (cardD < 0) {
        r = Math.min(255, r + 6);
        g = Math.min(255, g + 6);
        b = Math.min(255, b + 6);
      }

      // Smooth anti-aliased white "En" mark
      const d = sdEnMark(nx, ny);
      const alpha = Math.max(0, Math.min(1, 0.5 - d / aa));
      if (alpha > 0) {
        r = r * (1 - alpha) + 255 * alpha;
        g = g * (1 - alpha) + 255 * alpha;
        b = b * (1 - alpha) + 255 * alpha;
      }

      raw[idx] = Math.round(r);
      raw[idx + 1] = Math.round(g);
      raw[idx + 2] = Math.round(b);
      raw[idx + 3] = 255;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    signature,
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const outDir = path.resolve('apps/mobile-web/public/icons');
fs.mkdirSync(outDir, { recursive: true });

for (const [name, size] of [
  ['apple-touch-icon.png', 180],
  ['icon-192.png', 192],
  ['icon-512.png', 512],
]) {
  fs.writeFileSync(path.join(outDir, name), createIconPng(size));
}

console.log('Generated anti-aliased PWA PNG icons in', outDir);
