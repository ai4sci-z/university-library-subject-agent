#!/usr/bin/env python3
"""crawl_routes.py — 从源码提取前端路由与后端接口清单。

不启动应用，纯静态扫描，用于建立"应该测多少个东西"的基线。
支持：React Router / Next.js(pages & app) / Vue Router / Nuxt /
      Express / Koa / Flask / FastAPI / Django / Spring(注解)

用法：
    python3 crawl_routes.py --root . -o qa/routes.json
    python3 crawl_routes.py --root . --print          # 只打印不写文件
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from pathlib import Path

IGNORE_DIRS = {
    "node_modules", ".git", "dist", "build", "out", ".next", ".nuxt", "coverage",
    "venv", ".venv", "env", "__pycache__", ".pytest_cache", "vendor", "target",
    ".idea", ".vscode", "migrations", "static", "public", ".turbo", ".svelte-kit",
}
FRONTEND_EXT = {".js", ".jsx", ".ts", ".tsx", ".vue", ".svelte", ".mjs", ".cjs"}
BACKEND_EXT = {".py", ".js", ".ts", ".mjs", ".cjs", ".java", ".go", ".rb", ".php"}

# ------------------------------------------------------------------ 前端

RE_JSX_ROUTE = re.compile(r"""<Route\b[^>]*?\bpath\s*=\s*[{"']+\s*([^"'}\s]+)""")
RE_ROUTE_OBJ = re.compile(r"""\bpath\s*:\s*["'`]([^"'`]+)["'`]""")
RE_TO_LINK = re.compile(r"""<(?:Link|NavLink|RouterLink|router-link)\b[^>]*?\b(?:to|href)\s*=\s*[{"']+\s*(/[^"'}\s`]*)""")
RE_NEXT_LINK = re.compile(r"""<Link\b[^>]*?\bhref\s*=\s*[{"']+\s*(/[^"'}\s`]*)""")

# ------------------------------------------------------------------ 后端

RE_EXPRESS = re.compile(
    r"""\b(?:app|router|server|api|r)\s*\.\s*(get|post|put|patch|delete|all|options|head)\s*\(\s*["'`]([^"'`]+)["'`]""",
    re.IGNORECASE,
)
RE_EXPRESS_ROUTE = re.compile(r"""\b(?:app|router)\s*\.\s*route\s*\(\s*["'`]([^"'`]+)["'`]""")
RE_FLASK = re.compile(
    r"""@\s*\w+\s*\.\s*(?:route)\s*\(\s*["']([^"']+)["'](?:\s*,\s*methods\s*=\s*\[([^\]]*)\])?""",
)
RE_FLASK_SHORTCUT = re.compile(r"""@\s*\w+\s*\.\s*(get|post|put|patch|delete)\s*\(\s*["']([^"']+)["']""")
RE_FASTAPI = re.compile(
    r"""@\s*(?:\w+)\s*\.\s*(get|post|put|patch|delete|options|head)\s*\(\s*["']([^"']+)["']""",
)
RE_DJANGO = re.compile(r"""\b(?:path|re_path|url)\s*\(\s*r?["']([^"']*)["']""")
RE_SPRING = re.compile(
    r"""@(Get|Post|Put|Patch|Delete|Request)Mapping\s*\(\s*(?:value\s*=\s*)?["']([^"']+)["']""",
)


def iter_files(root: Path, exts: set[str]):
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in IGNORE_DIRS and not d.startswith(".")]
        for fn in filenames:
            p = Path(dirpath) / fn
            if p.suffix in exts:
                try:
                    if p.stat().st_size > 2_000_000:
                        continue
                except OSError:
                    continue
                yield p


def read(p: Path) -> str:
    try:
        return p.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""


def norm(p: str) -> str:
    p = p.strip()
    if not p:
        return "/"
    if not p.startswith("/"):
        p = "/" + p
    p = re.sub(r"/{2,}", "/", p)
    if len(p) > 1:
        p = p.rstrip("/")
    return p or "/"


def next_file_route(p: Path, base: Path) -> str | None:
    """Next.js / Nuxt 文件路由转 URL 路径。"""
    rel = p.relative_to(base)
    parts = list(rel.parts)
    if not parts:
        return None
    stem = Path(parts[-1]).stem
    # app router: 只有 page.* 才是路由
    if base.name == "app":
        if stem not in {"page", "route"}:
            return None
        parts = parts[:-1]
    else:  # pages router
        if stem.startswith("_") or stem == "api":
            return None
        if stem == "index":
            parts = parts[:-1]
        else:
            parts[-1] = stem
    # 过滤 route group 与私有目录: (group) / _private / @slot
    parts = [x for x in parts if not (x.startswith("(") or x.startswith("_") or x.startswith("@"))]
    return norm("/" + "/".join(parts))


def scan_frontend(root: Path) -> tuple[list[dict], list[dict]]:
    routes: dict[str, dict] = {}
    links: dict[str, dict] = {}

    # 文件路由
    for d in list(root.rglob("app")) + list(root.rglob("pages")):
        if any(part in IGNORE_DIRS for part in d.parts):
            continue
        if not d.is_dir():
            continue
        for f in iter_files(d, FRONTEND_EXT):
            r = next_file_route(f, d)
            if r is not None:
                routes.setdefault(r, {"path": r, "kind": "file-router", "source": str(f.relative_to(root))})

    # 声明式路由
    for f in iter_files(root, FRONTEND_EXT):
        txt = read(f)
        rel = str(f.relative_to(root))
        for m in RE_JSX_ROUTE.finditer(txt):
            r = norm(m.group(1))
            routes.setdefault(r, {"path": r, "kind": "react-router", "source": rel})
        if re.search(r"createRouter|createBrowserRouter|VueRouter|routes\s*:\s*\[", txt):
            for m in RE_ROUTE_OBJ.finditer(txt):
                v = m.group(1)
                if v.startswith("/") or (v and not v.startswith("http")):
                    r = norm(v)
                    routes.setdefault(r, {"path": r, "kind": "route-config", "source": rel})
        for rx in (RE_TO_LINK, RE_NEXT_LINK):
            for m in rx.finditer(txt):
                r = norm(m.group(1))
                links.setdefault(r, {"path": r, "kind": "link", "source": rel})

    # 只在 links 里出现、routes 里没有的，很可能是死链或漏配路由
    dangling = [v for k, v in links.items() if k not in routes]
    return sorted(routes.values(), key=lambda x: x["path"]), sorted(dangling, key=lambda x: x["path"])


def scan_backend(root: Path) -> list[dict]:
    found: dict[tuple[str, str], dict] = {}

    def add(method: str, path: str, src: str, kind: str):
        p = norm(path)
        key = (method.upper(), p)
        found.setdefault(key, {"method": method.upper(), "path": p, "framework": kind, "source": src})

    for f in iter_files(root, BACKEND_EXT):
        txt = read(f)
        rel = str(f.relative_to(root))
        sfx = f.suffix

        if sfx in {".js", ".ts", ".mjs", ".cjs"}:
            for m in RE_EXPRESS.finditer(txt):
                add(m.group(1), m.group(2), rel, "express")
            for m in RE_EXPRESS_ROUTE.finditer(txt):
                add("ANY", m.group(1), rel, "express")

        if sfx == ".py":
            for m in RE_FLASK.finditer(txt):
                methods = m.group(2)
                ms = re.findall(r'[\'"]([A-Za-z]+)[\'"]', methods) if methods else ["GET"]
                for mm in ms:
                    add(mm, m.group(1), rel, "flask")
            for m in RE_FLASK_SHORTCUT.finditer(txt):
                add(m.group(1), m.group(2), rel, "flask/fastapi")
            for m in RE_FASTAPI.finditer(txt):
                add(m.group(1), m.group(2), rel, "fastapi")
            for m in RE_DJANGO.finditer(txt):
                add("ANY", m.group(1), rel, "django")

        if sfx == ".java":
            for m in RE_SPRING.finditer(txt):
                verb = m.group(1).upper()
                add("ANY" if verb == "REQUEST" else verb, m.group(2), rel, "spring")

    return sorted(found.values(), key=lambda x: (x["path"], x["method"]))


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--root", default=".", help="项目根目录")
    ap.add_argument("-o", "--out", default=None, help="输出 JSON 路径")
    ap.add_argument("--print", dest="do_print", action="store_true", help="打印摘要到 stdout")
    ap.add_argument("--frontend-only", action="store_true")
    ap.add_argument("--backend-only", action="store_true")
    args = ap.parse_args()

    root = Path(args.root).resolve()
    if not root.is_dir():
        print(f"目录不存在: {root}", file=sys.stderr)
        return 2

    frontend, dangling = ([], [])
    backend = []
    if not args.backend_only:
        frontend, dangling = scan_frontend(root)
    if not args.frontend_only:
        backend = scan_backend(root)

    result = {
        "root": str(root),
        "frontend": frontend,
        "danglingLinks": dangling,
        "backend": backend,
        "stats": {
            "frontendRoutes": len(frontend),
            "danglingLinks": len(dangling),
            "backendEndpoints": len(backend),
            "dynamicFrontendRoutes": sum(1 for r in frontend if re.search(r"[:\[*]", r["path"])),
        },
    }

    if args.out:
        out = Path(args.out)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"已写入 {out}", file=sys.stderr)

    if args.do_print or not args.out:
        print(f"前端路由 {len(frontend)}  后端接口 {len(backend)}  可疑悬空链接 {len(dangling)}")
        for r in frontend:
            print(f"  [FE] {r['path']:<40} {r['kind']:<14} {r['source']}")
        for r in dangling:
            print(f"  [!!] 链接指向未注册路由 {r['path']:<30} {r['source']}")
        for r in backend:
            print(f"  [BE] {r['method']:<7}{r['path']:<40} {r['framework']:<10} {r['source']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
