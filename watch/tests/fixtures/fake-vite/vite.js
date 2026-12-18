#!/usr/bin/env node
// Test stand-in for the vite binary. Copies index.html to dist/ so a watch
// test can run "npm run build -- --base=./" without downloading vite.
const fs = require("fs");
const path = require("path");
const root = process.cwd();
const dist = path.join(root, "dist");
fs.mkdirSync(dist, { recursive: true });
fs.copyFileSync(path.join(root, "index.html"), path.join(dist, "index.html"));
