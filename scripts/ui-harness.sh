#!/bin/sh
# Copia a UI para uma pasta de teste com o shim de dados reais e a MESMA CSP do app Tauri,
# para testar só o front no navegador. Uso: scripts/ui-harness.sh <pasta-destino> <shim.js>
set -e
cd "$(dirname "$0")/.."
DEST="$1"; SHIM="$2"
mkdir -p "$DEST"
cp -R apps/desktop/ui/. "$DEST/"
cp "$SHIM" "$DEST/shim.js"
CSP=$(python3 -I -c "import json;print(json.load(open('apps/desktop/tauri.conf.json'))['app']['security']['csp'])")
python3 -I - "$DEST/index.html" "$CSP" <<'PY'
import sys
p, csp = sys.argv[1], sys.argv[2]
s = open(p).read()
s = s.replace('<meta charset="utf-8">', f'<meta charset="utf-8">\n<meta http-equiv="Content-Security-Policy" content="{csp}">', 1)
s = s.replace('<script type="module" src="app.js"></script>', '<script src="shim.js"></script><script type="module" src="app.js"></script>', 1)
open(p, "w").write(s)
PY
echo "$DEST"
