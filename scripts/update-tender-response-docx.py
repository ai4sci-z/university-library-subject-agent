#!/usr/bin/env python3
"""Refresh response-material DOCX files from the checked-in clause/status records."""

from __future__ import annotations

import argparse
import re
import subprocess
import tempfile
from datetime import date
from pathlib import Path

from docx import Document
from docx.enum.section import WD_SECTION
from docx.enum.style import WD_STYLE_TYPE
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Cm, Pt, RGBColor


ROOT = Path(__file__).resolve().parents[1]
MATERIALS = ROOT / "docs/投标准备/第五部分响应证明材料_逐项文件夹版_0915"
TARGETS = {
    "SW-02": "2.2_SW-02_多源数据接入",
    "SW-04": "2.4_SW-04_数据预处理",
    "SW-06": "2.6_SW-06_元数据治理",
    "SW-07": "2.7_SW-07_质量校验与回溯",
    "SW-11": "2.11_SW-11_知识图谱",
    "SW-16": "2.16_SW-16_数据导出",
    "SW-20": "2.20_SW-20_接口与兼容性",
    "SW-25": "2.25_SW-25_运行过程数据导出与系统对接",
}


def set_run_font(run, name="STHeiti", size=10.5, bold=False, color=None):
    run.font.name = name
    run.font.size = Pt(size)
    run.bold = bold
    rpr = run._element.get_or_add_rPr()
    east_asia = rpr.rFonts
    if east_asia is None:
        east_asia = OxmlElement("w:rFonts")
        rpr.insert(0, east_asia)
    east_asia.set(qn("w:ascii"), name)
    east_asia.set(qn("w:hAnsi"), name)
    east_asia.set(qn("w:eastAsia"), name)
    east_asia.set(qn("w:cs"), name)
    if color:
        run.font.color.rgb = RGBColor(*color)


def set_paragraph_spacing(paragraph, before=0, after=6, line=1.15):
    fmt = paragraph.paragraph_format
    fmt.space_before = Pt(before)
    fmt.space_after = Pt(after)
    fmt.line_spacing = line


def clean_markdown(text: str) -> str:
    text = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", text)
    text = re.sub(r"`([^`]+)`", r"\1", text)
    text = text.replace("**", "").replace("__", "")
    return text.strip()


def section_between(text: str, start: str, stops: tuple[str, ...]) -> str:
    match = re.search(rf"^##\s+{re.escape(start)}\s*$", text, re.MULTILINE)
    if not match:
        return ""
    tail = text[match.end():]
    positions = [tail.find(stop) for stop in stops if tail.find(stop) >= 0]
    end = min(positions) if positions else len(tail)
    return tail[:end].strip()


def clause_line(original: str, label: str) -> str:
    match = re.search(rf"^\d+\.\d+\.\d+\s+{re.escape(label)}：(.+)$", original, re.MULTILINE)
    return clean_markdown(match.group(1)) if match else "未从原条款索引中解析到该字段。"


def add_body(document: Document, text: str, bullet=False):
    paragraph = document.add_paragraph(style="List Bullet" if bullet else "Normal")
    paragraph.add_run(clean_markdown(text))
    set_paragraph_spacing(paragraph)
    return paragraph


def add_markdown_body(document: Document, text: str, max_lines=180):
    count = 0
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line == "---" or re.fullmatch(r"\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)+\|?", line):
            continue
        if line.startswith("#"):
            heading = re.sub(r"^#+\s*", "", line)
            paragraph = document.add_paragraph(style="Heading 3")
            paragraph.add_run(clean_markdown(heading))
            set_paragraph_spacing(paragraph, before=5, after=3)
        elif line.startswith("-") or re.match(r"^\d+\.\s", line):
            add_body(document, re.sub(r"^(?:-|\d+\.)\s*", "", line), bullet=True)
        elif line.startswith("|"):
            cells = [clean_markdown(cell.strip()) for cell in line.strip("|").split("|")]
            add_body(document, "；".join(cell for cell in cells if cell))
        else:
            add_body(document, line)
        count += 1
        if count >= max_lines:
            add_body(document, "（状态说明其余内容见同目录 01_当前实现与补证状态.md，未在此重复展开。）")
            break


def set_document_defaults(document: Document):
    section = document.sections[0]
    section.top_margin = Cm(1.8)
    section.bottom_margin = Cm(1.7)
    section.left_margin = Cm(2.0)
    section.right_margin = Cm(2.0)
    styles = document.styles
    normal = styles["Normal"]
    normal.font.name = "STHeiti"
    normal.font.size = Pt(10.5)
    normal._element.rPr.rFonts.set(qn("w:eastAsia"), "STHeiti")
    for style_name, size in (("Title", 18), ("Heading 1", 13), ("Heading 2", 11.5), ("Heading 3", 10.5)):
        style = styles[style_name]
        style.font.name = "STHeiti"
        style.font.size = Pt(size)
        style.font.bold = True
        style.font.color.rgb = RGBColor(0, 0, 0)
        style._element.rPr.rFonts.set(qn("w:eastAsia"), "STHeiti")
    if "Meta" not in styles:
        meta = styles.add_style("Meta", WD_STYLE_TYPE.PARAGRAPH)
        meta.font.name = "STHeiti"
        meta.font.size = Pt(9)
        meta.font.color.rgb = RGBColor(90, 90, 90)
        meta._element.rPr.rFonts.set(qn("w:eastAsia"), "STHeiti")


def add_heading(document: Document, text: str, level=1):
    paragraph = document.add_paragraph(style=f"Heading {level}")
    run = paragraph.add_run(text)
    set_run_font(run, size={1: 13, 2: 11.5, 3: 10.5}.get(level, 10.5), bold=True)
    set_paragraph_spacing(paragraph, before=8 if level == 1 else 5, after=4)
    return paragraph


def build_docx(identifier: str, directory: Path):
    original_file = directory / "00_原条款与材料清单.md"
    status_file = directory / "01_当前实现与补证状态.md"
    original = original_file.read_text(encoding="utf-8")
    status = status_file.read_text(encoding="utf-8")
    title_match = re.search(r"^#\s+(.+)$", original, re.MULTILINE)
    title = clean_markdown(title_match.group(1)) if title_match else identifier
    document = Document()
    set_document_defaults(document)

    heading = document.add_paragraph(style="Title")
    heading.alignment = WD_ALIGN_PARAGRAPH.LEFT
    set_run_font(heading.add_run(title), size=18, bold=True)
    set_paragraph_spacing(heading, after=3)

    meta = document.add_paragraph(style="Meta")
    meta.add_run(f"响应证明材料　更新日期：{date.today().isoformat()}　材料状态：本地开发证据已归集，现场/甲方条件按说明保留")
    set_paragraph_spacing(meta, after=12)

    intro = document.add_paragraph()
    intro.add_run("阅读说明：").bold = True
    intro.add_run("本文件把采购条款、投标方应提交的证明、当前实现和待补条件放在同一份材料中。fixture、历史记录和本地测试只证明对应范围，不替代采购人真实数据、授权、指定环境或现场验收。")
    for run in intro.runs:
        set_run_font(run, size=10.5, bold=run.bold)
    set_paragraph_spacing(intro, after=10)

    add_heading(document, "一 原始要求", 1)
    add_body(document, clause_line(original, "采购要求"))

    add_heading(document, "二 我们须提交", 1)
    add_body(document, clause_line(original, "响应证明材料"))

    add_heading(document, "三 当前证明说明", 1)
    # Keep the current status source visible while avoiding a second, separately
    # maintained narrative that can drift from the checked-in status file.
    first_conclusion = re.search(r"\*\*当前结论：(.+?)\*\*", status, re.DOTALL)
    if first_conclusion:
        add_body(document, first_conclusion.group(1).replace("\n", " "))
    add_markdown_body(document, section_between(status, "0.", ("## 1.", "## 2.")) or status, max_lines=72)
    if identifier in {"SW-02", "SW-04", "SW-06", "SW-07"}:
        add_body(document, "2026-10-04本地联合预验：隔离 MySQL 上 API + CSV fixture 贯穿映射、四类质量规则、父子修正、入库、复导、统一分页检索、CSV/JSON导出和审计对账，npm run test:d02:local 结果为 6/6 通过、0 失败、0 跳过。该结果不替代两类真实业务源和采购人签认。")

    add_heading(document, "四 已整理附件", 1)
    attachments = section_between(original, "本项已整理文件", ("## 待补材料与待确认事项", "## 使用说明"))
    if attachments:
        add_markdown_body(document, attachments, max_lines=24)
    else:
        add_body(document, "以本目录同名文件夹中的 technical、runtime 和 unit-proof 文件为准；每个附件的用途和边界见当前状态说明。")
    if identifier in {"SW-02", "SW-04", "SW-06", "SW-07"}:
        add_body(document, "新增证据索引：qa/evidence/d02-local-joint-acceptance-20261004/README.md；该目录记录本地联合预验的执行条件、结果和证据边界。")

    add_heading(document, "五 缺件与条件", 1)
    missing = section_between(original, "待补材料与待确认事项", ("## 使用说明",))
    add_markdown_body(document, missing or "具体缺件以当前实现与补证状态说明为准。", max_lines=36)

    add_heading(document, "六 核验/验收方式", 1)
    add_body(document, clause_line(original, "核验/验收方式"))
    add_body(document, "正式验收时应记录执行人、时间、候选版本、输入样本、实际结果、证据路径和问题关闭情况；未取得外部条件时保留“待补”结论，不以本文件自行宣布采购验收通过。")

    add_heading(document, "七 证据来源与版本边界", 1)
    add_body(document, f"当前状态源文件：{status_file.relative_to(ROOT)}。响应材料由该状态文件和同目录原条款清单生成；如状态文件再次变化，应重新生成本 DOCX 并更新材料包校验清单。")
    try:
        commit = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
    except Exception:
        commit = "工作区未绑定可提交版本"
    add_body(document, f"生成时源码提交锚点：{commit}。工作区如有未提交改动，以最终冻结提交重新生成和验收。")

    footer = document.sections[0].footer.paragraphs[0]
    footer.alignment = WD_ALIGN_PARAGRAPH.CENTER
    set_run_font(footer.add_run(f"{identifier} 响应证明材料"), size=8.5, color=(100, 100, 100))

    output = directory / f"{identifier}_响应证明材料.docx"
    with tempfile.NamedTemporaryFile(prefix=f"{identifier}-", suffix=".docx", dir=directory, delete=False) as tmp:
        temporary = Path(tmp.name)
    document.save(temporary)
    temporary.replace(output)
    return output


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--ids", default=",".join(TARGETS), help="comma-separated SW identifiers")
    args = parser.parse_args()
    identifiers = [value.strip().upper() for value in args.ids.split(",") if value.strip()]
    unknown = [value for value in identifiers if value not in TARGETS]
    if unknown:
        raise SystemExit(f"unknown identifiers: {', '.join(unknown)}")
    for identifier in identifiers:
        output = build_docx(identifier, MATERIALS / TARGETS[identifier])
        print(output.relative_to(ROOT))


if __name__ == "__main__":
    main()
