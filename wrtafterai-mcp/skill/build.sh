#!/bin/sh
# 打包多平台 Skill  zip + manifest（供 LuCI 下载区使用）
# 用法: ./build.sh [版本号，默认 0.2.0]
set -eu

cd "$(dirname "$0")"
VERSION="${1:-0.2.0}"
ZIP="wrtafterai-mcp-skill-${VERSION}.zip"
ROOT="wrtafterai-router"

export VERSION ZIP ROOT
python3 - <<'PY'
import hashlib
import json
import os
from pathlib import Path
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED

version = os.environ["VERSION"]
zip_name = os.environ["ZIP"]
root = os.environ["ROOT"]
src = Path("src")
out = Path(zip_name)

with ZipFile(out, "w", ZIP_DEFLATED) as z:
    for path in sorted(src.rglob("*")):
        if not path.is_file():
            continue
        rel = path.relative_to(src).as_posix()
        info = ZipInfo(f"{root}/{rel}")
        info.compress_type = ZIP_DEFLATED
        info.external_attr = (0o755 if rel == "scripts/configure.sh" else 0o644) << 16
        z.writestr(info, path.read_bytes())

sha = hashlib.sha256(out.read_bytes()).hexdigest()
manifest = {
    "version": version,
    "file": zip_name,
    "sha256": sha,
    "tools": 48,
    "platforms": ["WorkBuddy", "Claude Code", "Coze", "通用 MCP 客户端"],
}
Path("manifest.json").write_text(
    json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
)
print(f"built {zip_name} ({out.stat().st_size} bytes), sha256={sha[:16]}...")
PY
