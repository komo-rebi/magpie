#!/usr/bin/env node
// 生成 build/icon.ico：Electron offscreen 渲染 SVG → 多尺寸 PNG → 合成 ICO 容器。
// 设计：深蓝圆角底 + 信号弧 + 接收点（「社媒采集」意象，项目 UI 同配色 #1d2733/#4a9eff）。
// 运行：npx electron scripts/generate-icon.mjs（在 desktop/ 下）
import { app, BrowserWindow } from 'electron';
import fs from 'node:fs';
import path from 'node:path';

// 环境实测：同进程第二个 BrowserWindow loadURL 必 ERR_FAILED（渲染限制）。
// 故每尺寸一个独立 electron 进程；本脚本一次只渲 SIZES[0]。多帧由外层循环调用。
const SIZES = process.env.ICON_SIZE ? [Number(process.env.ICON_SIZE)] : [256];
const OUT = path.resolve(import.meta.dirname, '..', 'build', `.icon-${SIZES[0]}.png`);

const SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#24384f"/>
      <stop offset="1" stop-color="#14243a"/>
    </linearGradient>
    <linearGradient id="dot" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#8ecdff"/>
      <stop offset="1" stop-color="#3d8fe0"/>
    </linearGradient>
  </defs>
  <rect width="256" height="256" rx="56" fill="url(#bg)"/>
  <g fill="none" stroke="#4a9eff" stroke-width="14" stroke-linecap="round">
    <path d="M 93 163 A 36 36 0 0 1 163 163" opacity="0.34"/>
    <path d="M 60 154 A 70 70 0 0 1 196 154" opacity="0.62"/>
    <path d="M 28 145 A 104 104 0 0 1 228 145"/>
  </g>
  <circle cx="128" cy="172" r="22" fill="url(#dot)"/>
</svg>`;

const svgUrl = 'file:///' + (() => {
  const p = path.resolve(import.meta.dirname, '..', 'build', '.icon-src.svg');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, SVG);
  return p.replace(/\\/g, '/');
})();

async function renderSize(size) {
  const win = new BrowserWindow({
    x: -32000, y: 0, // 屏幕外：窗口可见（保证渲染）但不可见。
    width: size,
    height: size,
    frame: false,
    useContentSize: true,
    show: true,
    skipTaskbar: true,
    focusable: false,
  });
  await win.loadURL(svgUrl);
  await new Promise((r) => setTimeout(r, 400));
  let img = await win.webContents.capturePage();
  for (let i = 0; i < 20 && (!img || img.isEmpty()); i++) {
    await new Promise((r) => setTimeout(r, 100));
    img = await win.webContents.capturePage();
  }
  win.destroy();
  if (!img || img.isEmpty()) throw new Error(`render ${size}px got empty frame`);
  return img;
}

app.whenReady().then(async () => {
  try {
    const pngs = [];
    for (const size of SIZES) {
      const img = await renderSize(size);
      pngs.push({ size, png: img.toPNG() });
      console.log(`✓ ${size}px`);
    }
    // 本进程只负责渲染：输出 PNG（合成 ICO 由 pack-ico.mjs 纯 node 完成）
    for (const { size, png } of pngs) {
      fs.writeFileSync(path.resolve(import.meta.dirname, '..', 'build', `.icon-${size}.png`), png);
    }
    app.exit(0);
  } catch (e) {
    console.error('✗', e.message ?? e);
    app.exit(1);
  }
});
