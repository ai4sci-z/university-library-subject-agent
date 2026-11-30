#!/usr/bin/env python3
"""scan_interactive.py — 静态扫描交互元素，输出可疑"死按钮"名单。

静态结果是**怀疑名单**而不是结论：事件可能绑在祖先元素、由组件库注入、或通过
props 透传。confidence=high 的项基本可直接判定；medium 的必须用
audit_clickables.mjs 做运行时确认。

支持 .jsx/.tsx/.js/.ts/.vue/.svelte/.html

用法：
    python3 scan_interactive.py --root src -o qa/static-audit.json
    python3 scan_interactive.py --root src --print --min-confidence high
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
    "venv", ".venv", "__pycache__", "vendor", "target", ".turbo", ".svelte-kit",
    "storybook-static", "__snapshots__",
}
EXTS = {".jsx", ".tsx", ".js", ".ts", ".vue", ".svelte", ".html", ".htm"}

# 被视为交互元素的标签（含常见 UI 库组件名）
TAG_RE = re.compile(
    r"<(?P<tag>button|a|input|form|summary|"
    r"Button|IconButton|LinkButton|MenuItem|Link|NavLink|Pressable|TouchableOpacity|"
    r"el-button|a-button|van-button|n-button|t-button|Btn)\b",
)
CLICK_ATTRS = (
    "onClick", "onclick", "onPress", "onMouseDown", "onMouseUp", "onKeyDown", "onTap",
    "@click", "v-on:click", "@click.native", "@click.stop", "@click.prevent",
    "on:click", "onSubmit", "onsubmit", "@submit", "on:submit", "action",
)
HREF_ATTRS = ("href", "to", ":to", "routerLink")
PLACEHOLDER_HREF = re.compile(r"""^\s*['"]?\s*(#|javascript:\s*void\s*\(?0?\)?|javascript:;)\s*['"]?\s*$""", re.I)
EMPTY_HANDLER = re.compile(
    r"""=\s*\{?\s*(?:async\s+)?\(?\s*\w*\s*\)?\s*=>\s*\{?\s*\}?\s*\}?\s*$""",
)
TODO_RE = re.compile(r"TODO|FIXME|XXX|未实现|待实现|暂未|尚未|not implemented|coming soon", re.I)

EMPTY_CATCH_RE = re.compile(r"catch\s*(?:\([^)]*\))?\s*\{\s*\}")
CONSOLE_ONLY_HANDLER = re.compile(r"=\s*\{\s*\(?\s*\w*\s*\)?\s*=>\s*console\.\w+\([^)]*\)\s*\}")
LOADING_SET_RE = re.compile(r"\b(set(?:Is)?(?:Loading|Submitting|Saving|Pending|Busy)|loading\.value\s*=|this\.loading\s*=)\s*\(?\s*true")


def iter_files(root: Path):
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in IGNORE_DIRS and not d.startswith(".")]
        for fn in filenames:
            p = Path(dirpath) / fn
            if p.suffix in EXTS and not re.search(r"\.(test|spec|stories|d)\.", fn):
                try:
                    if p.stat().st_size > 1_500_000:
                        continue
                except OSError:
                    continue
                yield p


def extract_tag(text: str, start: int) -> tuple[str, int] | None:
    """从 `<` 位置向后扫描出完整开标签文本，正确处理引号与 {} 嵌套。"""
    i = start
    depth = 0
    quote = None
    n = len(text)
    while i < n:
        c = text[i]
        if quote:
            if c == quote and text[i - 1] != "\\":
                quote = None
        elif c in "\"'`":
            quote = c
        elif c == "{":
            depth += 1
        elif c == "}":
            depth = max(0, depth - 1)
        elif c == ">" and depth == 0:
            return text[start:i + 1], i + 1
        i += 1
        if i - start > 6000:      # 防御：未闭合标签
            return None
    return None


def get_attr(tagtext: str, name: str) -> str | None:
    """取属性原始值文本；属性存在但无值返回空串。"""
    m = re.search(r"(?<![\w:.@-])" + re.escape(name) + r"\s*(=|\s|/?>)", tagtext)
    if not m:
        return None
    if m.group(1) != "=":
        return ""
    i = m.end()
    n = len(tagtext)
    while i < n and tagtext[i] in " \t\n":
        i += 1
    if i >= n:
        return ""
    c = tagtext[i]
    if c in "\"'":
        j = tagtext.find(c, i + 1)
        return tagtext[i + 1:j] if j > 0 else tagtext[i + 1:]
    if c == "{":
        depth, j = 0, i
        while j < n:
            if tagtext[j] == "{":
                depth += 1
            elif tagtext[j] == "}":
                depth -= 1
                if depth == 0:
                    return tagtext[i + 1:j]
            j += 1
        return tagtext[i + 1:]
    m2 = re.match(r"[^\s>]+", tagtext[i:])
    return m2.group(0) if m2 else ""


def has_any_attr(tagtext: str, names) -> bool:
    return any(get_attr(tagtext, a) is not None for a in names)


def line_of(text: str, offset: int) -> int:
    return text.count("\n", 0, offset) + 1


def defined_in_file(text: str, ident: str) -> bool:
    """粗略判断标识符是否在本文件定义或导入。"""
    if not re.fullmatch(r"[A-Za-z_$][\w$]*", ident):
        return True                     # 复杂表达式不判断
    i = re.escape(ident)
    pats = [
        rf"\b(?:const|let|var|function|class)\s+{i}\b",                  # 声明
        rf"\b{i}\s*[:=]\s*(?:async\s*)?(?:function\b|\(|\w+\s*=>)",      # 赋值为函数
        rf"\bimport\b[^;\n]*\b{i}\b",                                    # 同行 import
        rf"\{{[^{{}}]*\b{i}\b[^{{}}]*\}}\s*(?:\)|=[^=>])",               # 参数解构 / 解构赋值
        rf"\b(?:methods|computed|setup|actions)\b[\s\S]{{0,4000}}?\b{i}\s*[(:]",   # Vue/Pinia
        rf"^\s*(?:async\s+)?{i}\s*\([^)]*\)\s*\{{",                      # 类/对象方法
    ]
    return any(re.search(p, text, re.MULTILINE) for p in pats)


def scan_file(path: Path, root: Path) -> tuple[list[dict], list[dict]]:
    text = path.read_text(encoding="utf-8", errors="replace")
    rel = str(path.relative_to(root))
    elements: list[dict] = []
    issues: list[dict] = []

    def add(kind, confidence, offset, note, snippet, severity="P2"):
        issues.append({
            "file": rel, "line": line_of(text, offset), "kind": kind,
            "confidence": confidence, "severity": severity, "note": note,
            "snippet": re.sub(r"\s+", " ", snippet)[:220],
        })

    # ---- 逐个交互元素
    form_spans: list[tuple[int, int]] = []
    for m in re.finditer(r"<form\b", text, re.I):
        end = text.lower().find("</form>", m.start())
        form_spans.append((m.start(), end if end > 0 else len(text)))

    def in_form(pos: int) -> bool:
        return any(a <= pos <= b for a, b in form_spans)

    for m in TAG_RE.finditer(text):
        got = extract_tag(text, m.start())
        if not got:
            continue
        tagtext, _ = got
        tag = m.group("tag")
        off = m.start()
        typ = get_attr(tagtext, "type") or ""
        elements.append({"file": rel, "line": line_of(text, off), "tag": tag,
                         "hasHandler": has_any_attr(tagtext, CLICK_ATTRS),
                         "hasHref": has_any_attr(tagtext, HREF_ATTRS)})

        if tag.lower() == "form":
            on_submit = get_attr(tagtext, "onSubmit") or get_attr(tagtext, "@submit") or get_attr(tagtext, "on:submit")
            if on_submit and "preventDefault" not in on_submit and ".prevent" not in tagtext:
                # handler 可能在别处定义，检查函数体
                fn = on_submit.strip().split("(")[0].lstrip("(").strip()
                body_has_prevent = bool(re.search(
                    rf"\b{re.escape(fn)}\b[\s\S]{{0,600}}?preventDefault", text)) if re.fullmatch(r"[\w$]+", fn) else False
                if not body_has_prevent:
                    add("form_missing_prevent_default", "medium", off,
                        "form 的提交处理未见 preventDefault，页面会刷新，用户观感是“点了没反应”",
                        tagtext, "P1")
            continue

        if tag.lower() == "input" and typ.lower() not in {"submit", "button", "reset", "image"}:
            continue

        # 1) 完全无 handler
        is_submit = typ.lower() == "submit" or (tag.lower() == "button" and in_form(off) and not typ)
        if not has_any_attr(tagtext, CLICK_ATTRS) and not has_any_attr(tagtext, HREF_ATTRS) and not is_submit:
            add("no_handler", "medium", off,
                "未见任何点击/提交处理属性，也无 href；若事件不是由祖先元素或组件库注入则为死按钮",
                tagtext, "P1")

        # 2) 空 handler / 仅 console
        for a in ("onClick", "@click", "on:click", "onclick", "onPress"):
            v = get_attr(tagtext, a)
            if v is None:
                continue
            vs = v.strip()
            if vs == "" or re.fullmatch(r"(?:async\s*)?\(?\s*\w*\s*\)?\s*=>\s*\{?\s*\}?", vs):
                add("empty_handler", "high", off, f"{a} 为空实现", tagtext, "P1")
            elif re.fullmatch(r"(?:async\s*)?\(?\s*\w*\s*\)?\s*=>\s*console\.\w+\([^)]*\)", vs):
                add("console_only_handler", "high", off, f"{a} 只打了日志，未实现功能", tagtext, "P1")
            elif TODO_RE.search(vs):
                add("todo_handler", "high", off, f"{a} 中标注了未实现", tagtext, "P1")
            else:
                ident = vs.split("(")[0].strip()
                if re.fullmatch(r"[A-Za-z_$][\w$.]*", ident) and "." not in ident and not defined_in_file(text, ident):
                    add("handler_not_found", "medium", off,
                        f"{a} 引用的 `{ident}` 在本文件与 import 中都未找到（可能拼写错误或来自 props）",
                        tagtext, "P1")

        # 3) 占位 href
        for a in ("href", "to"):
            v = get_attr(tagtext, a)
            if v is not None and PLACEHOLDER_HREF.match(v):
                if not has_any_attr(tagtext, ("onClick", "@click", "on:click", "onclick")):
                    add("placeholder_href_no_handler", "high", off,
                        f"{a}=\"{v.strip()}\" 且无点击处理，点击后什么都不会发生", tagtext, "P1")
                else:
                    add("placeholder_href", "low", off,
                        f"{a} 为占位值；建议改用 <button>，避免无障碍与右键新开页问题", tagtext, "P3")

        # 4) form 内 button 未声明 type
        if tag.lower() == "button" and in_form(off) and not typ:
            if has_any_attr(tagtext, ("onClick", "@click", "on:click")):
                add("button_in_form_without_type", "high", off,
                    "form 内的 button 默认 type=submit，会同时触发表单提交，常导致页面刷新或重复提交",
                    tagtext, "P1")

        # 5) 明显的禁用逻辑硬编码
        d = get_attr(tagtext, "disabled")
        if d is not None and d.strip() in {"true", "", "{true}"}:
            add("hardcoded_disabled", "high", off, "disabled 被硬编码为 true，按钮永久不可用", tagtext, "P2")

    # ---- 文件级模式
    for m in EMPTY_CATCH_RE.finditer(text):
        add("empty_catch", "high", m.start(),
            "空 catch 会吞掉异常，表现为“点了没反应且没有报错”，是静默失败的头号原因",
            m.group(0), "P1")

    # 任意标签上的空/占位 handler（<span onClick>、<div @click> 等，不在 TAG_RE 覆盖范围内）
    seen_offsets = {i["line"] for i in issues}
    for m in re.finditer(r"""(?:onClick|onclick|@click|on:click|onPress)\s*=\s*\{?\s*([^\n]{0,160})""", text):
        val = m.group(1)
        if line_of(text, m.start()) in seen_offsets:
            continue
        if re.match(r"^(?:async\s*)?\(?\s*\w*\s*\)?\s*=>\s*\{\s*\}", val):
            add("empty_handler", "high", m.start(), "点击处理为空实现（非按钮标签）", m.group(0), "P1")
        elif re.match(r"^(?:async\s*)?\(?\s*\w*\s*\)?\s*=>\s*\{?\s*(?:/[/*])?\s*(?:TODO|FIXME|未实现|待实现|暂未)", val, re.I):
            add("todo_handler", "high", m.start(), "点击处理标注为未实现", m.group(0), "P1")

    for m in LOADING_SET_RE.finditer(text):
        window = text[m.start():m.start() + 1200]
        if "finally" not in window:
            add("loading_without_finally", "medium", m.start(),
                "置位 loading 后未见 finally；异常路径不会复位，按钮会永久禁用",
                window.split("\n")[0], "P1")

    return elements, issues


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--root", default="src", help="前端源码目录")
    ap.add_argument("-o", "--out", default=None)
    ap.add_argument("--print", dest="do_print", action="store_true")
    ap.add_argument("--min-confidence", choices=["low", "medium", "high"], default="low")
    args = ap.parse_args()

    root = Path(args.root).resolve()
    if not root.is_dir():
        print(f"目录不存在: {root}", file=sys.stderr)
        return 2

    rank = {"low": 0, "medium": 1, "high": 2}
    all_elements: list[dict] = []
    all_issues: list[dict] = []
    nfiles = 0
    for f in iter_files(root):
        nfiles += 1
        try:
            els, iss = scan_file(f, root)
        except Exception as e:                       # 单文件失败不中断整体扫描
            print(f"跳过 {f}: {e}", file=sys.stderr)
            continue
        all_elements += els
        all_issues += iss

    all_issues = [i for i in all_issues if rank[i["confidence"]] >= rank[args.min_confidence]]
    all_issues.sort(key=lambda i: (-rank[i["confidence"]], i["severity"], i["file"], i["line"]))

    by_kind: dict[str, int] = {}
    for i in all_issues:
        by_kind[i["kind"]] = by_kind.get(i["kind"], 0) + 1

    result = {
        "root": str(root),
        "stats": {
            "filesScanned": nfiles,
            "interactiveElements": len(all_elements),
            "elementsWithoutHandler": sum(1 for e in all_elements if not e["hasHandler"] and not e["hasHref"]),
            "issues": len(all_issues),
            "byKind": dict(sorted(by_kind.items(), key=lambda kv: -kv[1])),
            "byConfidence": {c: sum(1 for i in all_issues if i["confidence"] == c) for c in ("high", "medium", "low")},
        },
        "issues": all_issues,
        "elements": all_elements,
    }

    if args.out:
        out = Path(args.out)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"已写入 {out}", file=sys.stderr)

    if args.do_print or not args.out:
        s = result["stats"]
        print(f"扫描 {s['filesScanned']} 个文件，交互元素 {s['interactiveElements']} 个，问题 {s['issues']} 条")
        print(f"置信度分布: {s['byConfidence']}")
        for k, v in s["byKind"].items():
            print(f"  {k}: {v}")
        print()
        for i in all_issues:
            print(f"[{i['confidence']:<6}][{i['severity']}] {i['file']}:{i['line']} {i['kind']}")
            print(f"        {i['note']}")
            print(f"        {i['snippet']}")
    return 1 if result["stats"]["byConfidence"]["high"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
