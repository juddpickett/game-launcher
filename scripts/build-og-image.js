#!/usr/bin/env node
/* v1.1 link preview: renders img/og-image.png (1200×630) from the game icons in index.html,
 * in the launchpad's navy dock style. Run: node scripts/build-og-image.js
 * Needs puppeteer-core (NODE_PATH or ../node_modules) and Chrome (CHROME, default /usr/bin/google-chrome). */
"use strict";
const fs = require("fs");
const path = require("path");
const root = path.join(__dirname, "..");
const out = path.join(root, "img", "og-image.png");

const index = fs.readFileSync(path.join(root, "index.html"), "utf8");
const defs = index.match(/<defs>([\s\S]*?)<\/defs>/);
if (!defs) throw new Error("Could not find icon <defs> in index.html");

const games = [
  { id: "sprocket", name: "Sprocket" },
  { id: "2by2", name: "2-by-2" },
  { id: "wordduel", name: "Word Duel" },
  { id: "scroll", name: "Scroll Road" },
  { id: "mischief", name: "Mini Mischief" },
  { id: "reversal", name: "Reversal" },
  { id: "liquid", name: "Liquid Sort" }
];

const icons = games.map((g) =>
  `<div class="app"><svg viewBox="0 0 64 64" aria-hidden="true"><use href="#i-${g.id}"/></svg><span class="name">${g.name}</span></div>`
).join("");

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@500;600&display=swap">
<style>
html, body { margin: 0; width: 1200px; height: 630px; overflow: hidden; }
body {
  background: #1a2230;
  color: #f3f5f9;
  font-family: Inter, system-ui, -apple-system, "Segoe UI", sans-serif;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 36px;
}
h1 {
  margin: 0;
  font-size: 52px;
  font-weight: 600;
  letter-spacing: .02em;
  color: #f3f5f9;
}
.sub {
  margin: -20px 0 0;
  font-size: 22px;
  font-weight: 500;
  color: #a5afc2;
  letter-spacing: .01em;
}
.grid {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  width: 920px;
  gap: 28px 36px;
}
.app {
  width: 160px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  text-align: center;
}
.app svg {
  width: 120px;
  height: 120px;
  border-radius: 30px;
  box-shadow: 0 8px 24px rgba(0,0,0,.35);
}
.name { font-size: 20px; font-weight: 500; line-height: 1.2; color: #f3f5f9; }
</style>
</head>
<body>
<svg width="0" height="0" style="position:absolute" aria-hidden="true"><defs>${defs[1]}</defs></svg>
<h1>Game Launchpad</h1>
<p class="sub">Live and test games</p>
<div class="grid">${icons}</div>
</body>
</html>`;

const tmp = path.join(root, "scripts", ".og-render.html");
fs.writeFileSync(tmp, html);

function loadPuppeteer() {
  const candidates = [
    process.env.PUPPETEER_CORE,
    path.join("/workspace/tools-og/node_modules/puppeteer-core"),
    "puppeteer-core"
  ].filter(Boolean);
  for (const c of candidates) {
    try { return require(c); } catch (e) { /* try next */ }
  }
  throw new Error("puppeteer-core not found. Install it and retry.");
}

(async () => {
  const puppeteer = loadPuppeteer();
  const browser = await puppeteer.launch({
    executablePath: process.env.CHROME || "/usr/bin/google-chrome",
    headless: "new",
    args: ["--no-sandbox", "--disable-gpu", "--hide-scrollbars", "--font-render-hinting=none"]
  });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1200, height: 630, deviceScaleFactor: 1 });
    await page.goto("file://" + tmp, { waitUntil: "networkidle0", timeout: 30000 });
    await page.evaluate(() => document.fonts && document.fonts.ready);
    await new Promise((r) => setTimeout(r, 400));
    fs.mkdirSync(path.dirname(out), { recursive: true });
    await page.screenshot({ path: out, type: "png", clip: { x: 0, y: 0, width: 1200, height: 630 } });
  } finally {
    await browser.close();
    fs.rmSync(tmp, { force: true });
  }
  const buf = fs.readFileSync(out);
  if (buf.length >= 300 * 1024) throw new Error("og-image.png is " + buf.length + " bytes; must be under 300 KB");
  if (buf.readUInt32BE(16) !== 1200 || buf.readUInt32BE(20) !== 630) {
    throw new Error("og-image.png is not 1200×630");
  }
  console.log("wrote", out, buf.length, "bytes, 1200×630");
})().catch((err) => {
  fs.rmSync(tmp, { force: true });
  console.error(err);
  process.exit(1);
});
