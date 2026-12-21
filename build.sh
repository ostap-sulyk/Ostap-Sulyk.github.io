#!/bin/bash
# Makes index.html from the React app in ../charts-app, the same source as the Apps Script page.
set -euo pipefail
cd "$(dirname "$0")"
(cd ../charts-app && pnpm --silent build:site)
cp ../charts-app/out/site/index.html index.html
echo "Built index.html"
