#!/usr/bin/env node
// 把 build/.icon-*.png 合成多帧 icon.ico（纯 node，ICO 容器内嵌 PNG 帧，Vista+ 全支持）
// 运行：node scripts/pack-ico.mjs
import fs from 'node:fs';
import path from 'node:path';

const B = path.resolve(import.meta.dirname, '..', 'build');
const SIZES = [16, 24, 32, 48, 64, 128, 256];

const frames = SIZES.filter((s) => fs.existsSync(path.join(B, `.icon-${s}.png`))).map((s) => ({
  size: s,
  png: fs.readFileSync(path.join(B, `.icon-${s}.png`)),
}));
if (!frames.length) {
  console.error('✗ 无 .icon-*.png，先跑 generate-icon.mjs');
  process.exit(1);
}

const header = Buffer.alloc(6);
header.writeUInt16LE(0, 0); // reserved
header.writeUInt16LE(1, 2); // type: icon
header.writeUInt16LE(frames.length, 4);
let offset = 6 + 16 * frames.length;
const entries = frames.map(({ size, png }) => {
  const e = Buffer.alloc(16);
  e.writeUInt8(size >= 256 ? 0 : size, 0); // 0 表示 256
  e.writeUInt8(size >= 256 ? 0 : size, 1);
  e.writeUInt8(0, 2); // palette
  e.writeUInt8(0, 3); // reserved
  e.writeUInt16LE(1, 4); // color planes
  e.writeUInt16LE(32, 6); // bpp
  e.writeUInt32LE(png.length, 8);
  e.writeUInt32LE(offset, 12);
  offset += png.length;
  return e;
});
const out = path.join(B, 'icon.ico');
fs.writeFileSync(out, Buffer.concat([header, ...entries, ...frames.map((f) => f.png)]));
fs.copyFileSync(path.join(B, '.icon-256.png'), path.join(B, 'icon-preview.png'));
console.log(`✓ ${out}（${(fs.statSync(out).size / 1024).toFixed(1)} KB，帧: ${frames.map((f) => f.size).join('/')}）`);
