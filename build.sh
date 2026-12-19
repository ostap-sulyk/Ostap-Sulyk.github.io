#!/bin/bash
# Makes index.html from the Apps Script page, so the website and the Apps Script page share one source.
set -euo pipefail
cd "$(dirname "$0")"
node - <<'JS'
const fs = require('fs');
let page = fs.readFileSync('../charts-page/Page.html', 'utf8');
const swap = (from, to) => { if (!page.includes(from)) throw new Error('Page.html changed: no ' + from); page = page.replace(from, to); };
// Apps Script adds these two through doGet().
swap('<meta charset="utf-8">', '<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">\n<title>Charts</title>');
swap('<base target="_top">\n', '');
swap('<script src="https://cdn.jsdelivr.net/npm/gridstack', '<script src="config.js"></script>\n<script src="sheets.js"></script>\n<script src="https://cdn.jsdelivr.net/npm/gridstack');
fs.writeFileSync('index.html', page);
JS
echo "Built index.html"
