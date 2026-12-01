/**
 * Zero-dependency PNG generator for assets/icon.png and assets/preview.png.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowOffset = y * (stride + 1);
    raw[rowOffset] = 0; // filter None
    rgba.copy(raw, rowOffset + 1, y * stride, (y + 1) * stride);
  }
  const compressed = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function createCanvas(width, height, bg) {
  const buf = Buffer.alloc(width * height * 4);
  const setPixel = (x, y, r, g, b, a = 255) => {
    const ix = Math.round(x);
    const iy = Math.round(y);
    if (ix < 0 || ix >= width || iy < 0 || iy >= height) return;
    const off = (iy * width + ix) * 4;
    if (a >= 255) {
      buf[off] = r;
      buf[off + 1] = g;
      buf[off + 2] = b;
      buf[off + 3] = 255;
      return;
    }
    const alpha = a / 255;
    const inv = 1 - alpha;
    buf[off] = Math.round(r * alpha + buf[off] * inv);
    buf[off + 1] = Math.round(g * alpha + buf[off + 1] * inv);
    buf[off + 2] = Math.round(b * alpha + buf[off + 2] * inv);
    buf[off + 3] = Math.min(255, Math.round(a + buf[off + 3] * inv));
  };

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      setPixel(x, y, bg[0], bg[1], bg[2], bg[3] ?? 255);
    }
  }

  const fillRect = (x, y, w, h, color) => {
    for (let py = Math.max(0, y); py < Math.min(height, y + h); py += 1) {
      for (let px = Math.max(0, x); px < Math.min(width, x + w); px += 1) {
        setPixel(px, py, color[0], color[1], color[2], color[3] ?? 255);
      }
    }
  };

  const fillRoundedRect = (x, y, w, h, r, color) => {
    for (let py = y; py < y + h; py += 1) {
      for (let px = x; px < x + w; px += 1) {
        let dx = 0;
        let dy = 0;
        if (px < x + r) dx = x + r - px;
        else if (px > x + w - 1 - r) dx = px - (x + w - 1 - r);
        if (py < y + r) dy = y + r - py;
        else if (py > y + h - 1 - r) dy = py - (y + h - 1 - r);
        const dist = Math.hypot(dx, dy);
        if (dist <= r + 0.5) {
          const edge = dist > r - 0.5 ? Math.max(0, Math.min(1, r + 0.5 - dist)) : 1;
          setPixel(px, py, color[0], color[1], color[2], Math.round((color[3] ?? 255) * edge));
        }
      }
    }
  };

  const fillCircle = (cx, cy, r, color) => {
    const minX = Math.max(0, Math.floor(cx - r - 1));
    const maxX = Math.min(width - 1, Math.ceil(cx + r + 1));
    const minY = Math.max(0, Math.floor(cy - r - 1));
    const maxY = Math.min(height - 1, Math.ceil(cy + r + 1));
    for (let py = minY; py <= maxY; py += 1) {
      for (let px = minX; px <= maxX; px += 1) {
        const dist = Math.hypot(px - cx, py - cy);
        if (dist <= r + 0.7) {
          const edge = dist > r - 0.7 ? Math.max(0, Math.min(1, (r + 0.7 - dist) / 1.4)) : 1;
          setPixel(px, py, color[0], color[1], color[2], Math.round((color[3] ?? 255) * edge));
        }
      }
    }
  };

  const drawThickLine = (x1, y1, x2, y2, thickness, color) => {
    const steps = Math.max(1, Math.ceil(Math.hypot(x2 - x1, y2 - y1) * 2));
    const r = thickness / 2;
    for (let i = 0; i <= steps; i += 1) {
      const t = i / steps;
      fillCircle(x1 + (x2 - x1) * t, y1 + (y2 - y1) * t, r, color);
    }
  };

  const drawCubicBezier = (p0, p1, p2, p3, thickness, color) => {
    const steps = 80;
    const r = thickness / 2;
    for (let i = 0; i <= steps; i += 1) {
      const t = i / steps;
      const mt = 1 - t;
      const x =
        mt * mt * mt * p0[0] +
        3 * mt * mt * t * p1[0] +
        3 * mt * t * t * p2[0] +
        t * t * t * p3[0];
      const y =
        mt * mt * mt * p0[1] +
        3 * mt * mt * t * p1[1] +
        3 * mt * t * t * p2[1] +
        t * t * t * p3[1];
      fillCircle(x, y, r, color);
    }
  };

  return { buf, fillRect, fillRoundedRect, fillCircle, drawThickLine, drawCubicBezier };
}

function generateIcon() {
  const size = 256;
  const c = createCanvas(size, size, [0, 0, 0, 0]);
  c.fillRoundedRect(8, 8, 240, 240, 48, [22, 24, 30, 255]);
  c.fillRoundedRect(14, 14, 228, 228, 42, [28, 31, 40, 255]);

  const amber = [245, 158, 11, 255];
  const sky = [56, 189, 248, 255];
  const emerald = [52, 211, 153, 255];
  const dark = [28, 31, 40, 255];

  // Main trunk
  c.drawThickLine(82, 64, 82, 192, 14, amber);
  // Branch 1 curve (sky)
  c.drawCubicBezier([174, 88], [174, 148], [120, 148], [82, 158], 12, sky);
  // Branch 2 curve (emerald)
  c.drawCubicBezier([134, 128], [134, 174], [108, 182], [82, 192], 11, emerald);

  // Nodes
  c.fillCircle(82, 64, 24, [245, 158, 11, 90]);
  c.fillCircle(82, 64, 16, amber);
  c.fillCircle(82, 64, 7, dark);

  c.fillCircle(174, 88, 15, sky);
  c.fillCircle(174, 88, 6, dark);

  c.fillCircle(134, 128, 14, emerald);
  c.fillCircle(134, 128, 5, dark);

  c.fillCircle(82, 192, 16, amber);

  return encodePng(size, size, c.buf);
}

function generatePreview() {
  const w = 800;
  const h = 500;
  const c = createCanvas(w, h, [18, 20, 26, 255]);

  // Header bar
  c.fillRect(0, 0, w, 64, [26, 29, 38, 255]);
  c.fillRect(0, 64, w, 1, [48, 53, 66, 255]);

  // Repo pill + tabs
  c.fillRoundedRect(20, 18, 130, 26, 8, [40, 44, 58, 255]);
  c.fillRoundedRect(160, 20, 86, 22, 11, [245, 158, 11, 60]);
  c.fillRoundedRect(640, 18, 68, 26, 6, [245, 158, 11, 70]);
  c.fillRoundedRect(716, 18, 64, 26, 6, [40, 44, 58, 255]);

  // Commit graph rows (top half)
  const amber = [245, 158, 11, 255];
  const sky = [56, 189, 248, 255];
  const violet = [167, 139, 250, 255];
  const emerald = [52, 211, 153, 255];

  c.fillRect(0, 102, w, 34, [245, 158, 11, 35]);

  // Graph lanes
  c.drawThickLine(38, 82, 38, 256, 3, amber);
  c.drawCubicBezier([38, 119], [68, 124], [68, 142], [68, 154], 3, sky);
  c.drawThickLine(68, 154, 68, 218, 3, sky);
  c.drawCubicBezier([68, 218], [68, 236], [38, 240], [38, 252], 3, sky);
  c.drawCubicBezier([68, 154], [96, 160], [96, 174], [96, 188], 3, emerald);
  c.drawCubicBezier([96, 188], [96, 210], [68, 216], [68, 222], 3, emerald);

  const rowDefs = [
    { y: 84, x: 38, col: amber, badge: amber, barW: 260 },
    { y: 119, x: 38, col: amber, badge: violet, barW: 310 },
    { y: 154, x: 68, col: sky, badge: sky, barW: 240 },
    { y: 188, x: 96, col: emerald, badge: null, barW: 290 },
    { y: 222, x: 68, col: sky, badge: null, barW: 220 },
    { y: 254, x: 38, col: amber, badge: null, barW: 270 },
  ];

  for (const r of rowDefs) {
    c.fillCircle(r.x, r.y, 6, r.col);
    let tx = 132;
    if (r.badge) {
      c.fillRoundedRect(tx, r.y - 8, 66, 16, 4, [r.badge[0], r.badge[1], r.badge[2], 70]);
      tx += 76;
    }
    c.fillRoundedRect(tx, r.y - 5, r.barW, 10, 4, [200, 208, 224, 150]);
    c.fillRoundedRect(710, r.y - 5, 64, 10, 4, [130, 140, 160, 110]);
  }

  // Split divider + Diff viewer (bottom half)
  c.fillRect(0, 276, w, 2, [56, 62, 78, 255]);
  c.fillRect(0, 278, w, 222, [14, 16, 21, 255]);

  // Diff hunk & lines
  c.fillRect(16, 294, w - 32, 22, [56, 189, 248, 36]);
  const diffLines = [
    { y: 322, bg: null, bar: [160, 170, 190, 120], len: 340 },
    { y: 346, bg: [244, 63, 94, 42], bar: [251, 113, 133, 190], len: 420 },
    { y: 370, bg: [34, 197, 94, 42], bar: [52, 211, 153, 200], len: 480 },
    { y: 394, bg: [34, 197, 94, 42], bar: [52, 211, 153, 200], len: 390 },
    { y: 418, bg: null, bar: [160, 170, 190, 120], len: 300 },
    { y: 442, bg: [34, 197, 94, 42], bar: [52, 211, 153, 200], len: 450 },
    { y: 466, bg: null, bar: [160, 170, 190, 120], len: 260 },
  ];
  for (const dl of diffLines) {
    if (dl.bg) c.fillRect(16, dl.y, w - 32, 20, dl.bg);
    c.fillRoundedRect(28, dl.y + 5, 24, 9, 3, [120, 130, 150, 100]);
    c.fillRoundedRect(60, dl.y + 5, 24, 9, 3, [120, 130, 150, 100]);
    c.fillRoundedRect(104, dl.y + 5, dl.len, 9, 3, dl.bar);
  }

  return encodePng(w, h, c.buf);
}

const assetsDir = resolve(ROOT, "assets");
mkdirSync(assetsDir, { recursive: true });

const iconPng = generateIcon();
writeFileSync(resolve(assetsDir, "icon.png"), iconPng);
console.log(`Generated assets/icon.png (${iconPng.length} bytes)`);

const previewPath = resolve(assetsDir, "preview.png");
if (!existsSync(previewPath) || process.argv.includes("--overwrite-preview")) {
  const previewPng = generatePreview();
  writeFileSync(previewPath, previewPng);
  console.log(`Generated assets/preview.png (${previewPng.length} bytes)`);
} else {
  console.log("Preserved existing assets/preview.png");
}
