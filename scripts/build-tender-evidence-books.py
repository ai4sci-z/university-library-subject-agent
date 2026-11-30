#!/usr/bin/env python3
"""Build reader-facing tender evidence books from the checked-in evidence folders.

The source folders remain the authoritative evidence archive.  This script only
creates a navigable, illustrated DOCX for review and a hardware checklist; PDF
is produced from the DOCX by the repository's canonical renderer.
"""

from __future__ import annotations

import argparse
import csv
import json
import re
from pathlib import Path

from docx import Document
from docx.enum.section import WD_SECTION
from docx.enum.table import WD_CELL_VERTICAL_ALIGNMENT, WD_TABLE_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH, WD_BREAK, WD_LINE_SPACING
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Cm, Pt, RGBColor
from PIL import Image


FONT_NAME = "Hiragino Sans GB"


IMAGE_MAP = {
    "SW-01": [
        ("technical/architecture.png", "系统总体技术架构及组件关系"),
        ("technical/deployment.png", "本地化部署拓扑及模型服务边界"),
    ],
    "SW-03": [
        ("runtime/E02-resources.png", "统一资源检索及组合筛选界面"),
        ("runtime/E04-resource-detail.png", "检索结果详情及来源字段展示"),
    ],
    "SW-10": [("runtime/E02-resources.png", "按学科与资源类型组织和筛选资源")],
    "SW-11": [
        ("runtime/E07-graph.png", "知识图谱实体关系可视化工作台"),
        ("runtime/E24-graph-rag.png", "图谱证据检索及来源实体展示"),
    ],
    # SW-14 has no screenshot that proves the required teaching operations.
    "SW-15": [("runtime/E21-audit.png", "管理端审计日志查询、筛选及导出界面")],
    "SW-17": [
        ("runtime/E16-users.png", "用户账号、认证来源及角色管理界面"),
        ("runtime/E17-roles.png", "系统角色与权限范围说明"),
    ],
    # E13 proves the UI entry point only; E27 is an explicitly failed attempt.
    "SW-21": [("runtime/E13-chat.png", "智能问答功能入口及辅助模式界面")],
    "SW-22": [
        ("runtime/E05-journals.png", "期刊导航查询及学科筛选界面"),
        ("runtime/E19-journals-admin.png", "期刊导航后台维护界面"),
    ],
    "SW-23": [
        ("runtime/E06-frontier.png", "前沿动态分类、学科筛选及前台展示"),
        ("runtime/E20-frontier-admin.png", "前沿动态发布与后台维护界面"),
    ],
    "SW-24": [
        ("runtime/E15-dashboard.png", "管理端基础数据概览"),
        ("runtime/E22-analytics.png", "近30日访问、提问及学科热度分析"),
    ],
}

NON_IMAGE_PRIORITY = {
    "SW-02": ["technical/normalization-fixture-result.json", "technical/journal-import-template.csv"],
    "SW-04": ["technical/validation-anomaly-result.json", "technical/normalization-fixture-result.json"],
    "SW-05": ["technical/任务与更新说明.md"],
    "SW-06": ["technical/schema-fields.csv", "technical/subject-crosswalk.csv"],
    "SW-07": ["technical/validation-anomaly-result.json", "technical/schema-fields.csv"],
    "SW-08": ["technical/向量与模型配置说明.md"],
    "SW-09": ["technical/相似片段查询示例.json", "technical/向量与模型配置说明.md"],
    "SW-12": ["technical/任务与更新说明.md"],
    "SW-13": ["technical/课堂并发测试方案.md"],
    "SW-14": ["technical/角色权限矩阵.csv"],
    "SW-16": ["runtime/E03-resource-export.csv", "runtime/E08-graph.json", "technical/导出格式与范围.csv"],
    "SW-18": ["technical/安全设计与漏洞处置说明.md", "technical/dependency-licenses.csv", "npm-audit.json"],
    "SW-19": ["technical/备份恢复策略与演练方案.md"],
    "SW-20": ["technical/api-catalog.csv", "technical/接口与认证联调说明.md", "runtime/observations.json"],
    "SW-25": [
        "technical/runtime-export-dispatch.example.json",
        "technical/api-catalog.csv",
        "technical/schema-fields.csv",
        "technical/导出格式与范围.csv",
        "technical/接口与认证联调说明.md",
    ],
}

CAPTIONS = {
    "SW-01": "图示用于说明系统架构和本地化部署关系；服务器、模型服务与硬件选型以最终供货配置和部署记录为准。",
    "SW-03": "截图来自演示环境，用于说明检索界面和来源字段的展示路径。",
    "SW-10": "截图展示资源分类筛选的界面路径；分类目录与映射规则结合技术附件核验。",
    "SW-11": "截图用于说明图谱可视化和图谱证据展示路径；图谱数据来源和更新范围以结构化附件为准。",
    "SW-15": "截图用于说明审计日志查询界面；操作覆盖范围和留存期限仍按技术说明及正式核验记录确认。",
    "SW-17": "截图使用演示账号展示用户、认证来源和角色管理路径；账号信息按隐私与脱敏要求处理。",
    "SW-21": "截图展示问答功能入口和辅助模式界面；模型回答质量、引用正确性和多轮能力按约定问题集核验。",
    "SW-22": "截图来自演示数据；期刊或数据库访问许可状态应以正式授权材料和采购人确认结果为准。",
    "SW-23": "截图用于说明前台展示和后台维护路径，内容为演示环境数据。",
    "SW-24": "截图为演示环境统计界面，用于核验统计口径和展示路径，不作为学校现行业务量或正式性能结论。",
}

NON_IMAGE_BOUNDARIES = {
    "SW-02": "结构化样例证明接入适配和字段规范化形态，不替代两类真实授权数据源的接入记录。",
    "SW-04": "样例证明异常识别或规范化结果形态，不替代完整业务数据预处理验收。",
    "SW-05": "机制说明可作为实施依据；定时、手动、失败重试和任务留痕应在约定环境形成运行记录。",
    "SW-06": "字段清单和映射样例可作为模型材料，不等同于在线配置界面或采购人数据的完整治理结果。",
    "SW-07": "结构化异常样例只覆盖其中的校验路径，不能扩大为全部质量规则均已现场验证。",
    "SW-08": "配置说明描述向量化链路和边界；真实模型、索引状态和任务记录按最终模型环境核验。",
    "SW-09": "相似片段查询样例用于说明接口和返回结构；关键词回退不计为语义检索通过，语义质量需按约定问题集核验。",
    "SW-12": "更新策略说明用于编制测试；全量和增量更新的实际结果、数量和日志在验收时形成。",
    "SW-13": "测试方案定义80用户场景和记录口径，不是已经完成的80用户压力测试报告。",
    "SW-14": "角色矩阵用于说明用户、专家和管理员的权限边界；教学操作与账号隔离按约定场景核验。",
    "SW-16": "CSV/JSON样例证明已列对象的导出形态和字段；未承诺未实现的XLSX，完整范围按条款和权限核验。",
    "SW-18": "安全设计、许可和审计材料说明控制机制；正式候选镜像及运行时漏洞处置按交付版本复核。",
    "SW-19": "恢复策略和步骤可用于实施；方案文件不替代至少一次真实恢复演练记录。",
    "SW-20": "接口目录和兼容说明用于约定联调；校园认证协议和最终浏览器版本按采购人提供条件确认。",
    "SW-25": "dry-run信封、字段字典和接口目录说明受控导出范围；真实联调须在提供合法接口、网络和测试环境后形成记录。",
}

HARDWARE_FIELDS = {
    "HW-01": "整机品牌型号；CPU、内存、GPU、存储、网络、供电和配件BOM；产品彩页或制造商公开资料出处及页码。",
    "HW-02": "CPU品牌与精确型号；数量；单颗物理核心数；基础或标称主频；公开资料出处及页码。",
    "HW-03": "内存类型与纠错能力；单条容量；数量与总容量；已用和剩余插槽；公开资料出处及页码。",
    "HW-04": "SSD/HDD型号；介质数量和单盘容量；接口；阵列或等效保护方式；原始容量与可用容量计算。",
    "HW-05": "GPU型号与数量；显存；FP16算力口径；总算力计算表；驱动、框架和模型兼容资料。",
    "HW-06": "网卡型号；千兆/万兆端口数量和速率；模块与线缆型号、数量及兼容依据；隔离方案（如适用）。",
    "HW-07": "冗余热插拔电源型号和数量；阵列或等效保护；健康监测和故障告警功能资料。",
    "HW-08": "BMC或带外管理资料；远程控制和故障日志能力；内存、存储、PCIe/GPU槽位和剩余扩展能力。",
}


def set_cell_shading(cell, fill: str) -> None:
    tc_pr = cell._tc.get_or_add_tcPr()
    shd = tc_pr.find(qn("w:shd"))
    if shd is None:
        shd = OxmlElement("w:shd")
        tc_pr.append(shd)
    shd.set(qn("w:fill"), fill)


def set_cell_border(cell, color="D9E2F3", size="6") -> None:
    tc = cell._tc
    tc_pr = tc.get_or_add_tcPr()
    borders = tc_pr.first_child_found_in("w:tcBorders")
    if borders is None:
        borders = OxmlElement("w:tcBorders")
        tc_pr.append(borders)
    for edge in ("top", "left", "bottom", "right", "insideH", "insideV"):
        tag = f"w:{edge}"
        element = borders.find(qn(tag))
        if element is None:
            element = OxmlElement(tag)
            borders.append(element)
        element.set(qn("w:val"), "single")
        element.set(qn("w:sz"), size)
        element.set(qn("w:space"), "0")
        element.set(qn("w:color"), color)


def set_cell_margins(cell, top=90, start=120, bottom=90, end=120) -> None:
    tc = cell._tc
    tc_pr = tc.get_or_add_tcPr()
    margins = tc_pr.first_child_found_in("w:tcMar")
    if margins is None:
        margins = OxmlElement("w:tcMar")
        tc_pr.append(margins)
    for side, value in (("top", top), ("start", start), ("bottom", bottom), ("end", end)):
        node = margins.find(qn(f"w:{side}"))
        if node is None:
            node = OxmlElement(f"w:{side}")
            margins.append(node)
        node.set(qn("w:w"), str(value))
        node.set(qn("w:type"), "dxa")


def set_run_font(run, name=FONT_NAME, size=10.5, bold=False, color="202124") -> None:
    run.font.name = name
    run.font.size = Pt(size)
    run.font.bold = bold
    run.font.color.rgb = RGBColor.from_string(color)
    rpr = run._element.get_or_add_rPr()
    rfonts = rpr.rFonts
    if rfonts is None:
        rfonts = OxmlElement("w:rFonts")
        rpr.append(rfonts)
    rfonts.set(qn("w:ascii"), name)
    rfonts.set(qn("w:hAnsi"), name)
    rfonts.set(qn("w:eastAsia"), name)


def set_paragraph(paragraph, before=0, after=4, line=1.1, keep=False) -> None:
    fmt = paragraph.paragraph_format
    fmt.space_before = Pt(before)
    fmt.space_after = Pt(after)
    fmt.line_spacing = line
    if keep:
        fmt.keep_with_next = True


def add_page_field(paragraph) -> None:
    run = paragraph.add_run()
    fld_char1 = OxmlElement("w:fldChar")
    fld_char1.set(qn("w:fldCharType"), "begin")
    instr = OxmlElement("w:instrText")
    instr.set(qn("xml:space"), "preserve")
    instr.text = " PAGE "
    fld_char2 = OxmlElement("w:fldChar")
    fld_char2.set(qn("w:fldCharType"), "end")
    run._r.append(fld_char1)
    run._r.append(instr)
    run._r.append(fld_char2)
    set_run_font(run, size=8, color="6B7280")


def configure_document(doc: Document) -> None:
    section = doc.sections[0]
    section.page_width = Cm(21)
    section.page_height = Cm(29.7)
    section.top_margin = Cm(1.5)
    section.bottom_margin = Cm(1.4)
    section.left_margin = Cm(1.8)
    section.right_margin = Cm(1.8)
    section.header_distance = Cm(0.75)
    section.footer_distance = Cm(0.75)

    for style_name, size, bold, color in (
        ("Normal", 10.5, False, "202124"),
        ("Title", 21, True, "111827"),
        ("Subtitle", 12, False, "52606D"),
        ("Heading 1", 14, True, "123B5D"),
        ("Heading 2", 11.5, True, "1D5D8F"),
    ):
        style = doc.styles[style_name]
        style.font.name = FONT_NAME
        style.font.size = Pt(size)
        style.font.bold = bold
        style.font.color.rgb = RGBColor.from_string(color)
        rpr = style.element.get_or_add_rPr()
        rfonts = rpr.rFonts
        if rfonts is None:
            rfonts = OxmlElement("w:rFonts")
            rpr.append(rfonts)
            rfonts.set(qn("w:ascii"), FONT_NAME)
            rfonts.set(qn("w:hAnsi"), FONT_NAME)
            rfonts.set(qn("w:eastAsia"), FONT_NAME)
        style.paragraph_format.line_spacing = 1.1
        style.paragraph_format.space_after = Pt(4)

    doc.styles["Title"].paragraph_format.space_after = Pt(8)
    doc.styles["Heading 1"].paragraph_format.space_before = Pt(12)
    doc.styles["Heading 1"].paragraph_format.space_after = Pt(5)
    doc.styles["Heading 2"].paragraph_format.space_before = Pt(8)
    doc.styles["Heading 2"].paragraph_format.space_after = Pt(4)
    doc.core_properties.author = ""
    doc.core_properties.last_modified_by = ""
    doc.core_properties.comments = ""

    header = section.header.paragraphs[0]
    header.alignment = WD_ALIGN_PARAGRAPH.RIGHT
    run = header.add_run("高校图书馆学科智能体　技术响应证明材料")
    set_run_font(run, size=8, color="6B7280")
    footer = section.footer.paragraphs[0]
    footer.alignment = WD_ALIGN_PARAGRAPH.CENTER
    run = footer.add_run("第 ")
    set_run_font(run, size=8, color="6B7280")
    add_page_field(footer)
    run = footer.add_run(" 页")
    set_run_font(run, size=8, color="6B7280")


def add_text(doc: Document, text: str, *, bold_lead: str | None = None, style=None, after=4) -> None:
    p = doc.add_paragraph(style=style)
    set_paragraph(p, after=after)
    if bold_lead and text.startswith(bold_lead):
        lead = p.add_run(bold_lead)
        set_run_font(lead, bold=True)
        body = p.add_run(text[len(bold_lead):])
        set_run_font(body)
    else:
        run = p.add_run(text)
        set_run_font(run)


def add_heading(doc: Document, text: str, level=1) -> None:
    p = doc.add_paragraph(text, style=f"Heading {level}")
    set_paragraph(p, before=6 if level == 1 else 5, after=3, keep=True)
    for run in p.runs:
        set_run_font(run, size=14 if level == 1 else 11.5, bold=True, color="123B5D" if level == 1 else "1D5D8F")


def add_table(doc: Document, headers, rows, widths=None, font_size=9.2, *, compact=False):
    table = doc.add_table(rows=1, cols=len(headers))
    table.alignment = WD_TABLE_ALIGNMENT.CENTER
    table.autofit = True
    header_cells = table.rows[0].cells
    for i, label in enumerate(headers):
        cell = header_cells[i]
        set_cell_shading(cell, "1F4E79")
        set_cell_border(cell)
        if compact:
            set_cell_margins(cell, top=55, start=100, bottom=55, end=100)
        else:
            set_cell_margins(cell)
        cell.vertical_alignment = WD_CELL_VERTICAL_ALIGNMENT.CENTER
        p = cell.paragraphs[0]
        p.alignment = WD_ALIGN_PARAGRAPH.LEFT
        set_paragraph(p, after=0, line=1.0 if compact else 1.05)
        run = p.add_run(str(label))
        set_run_font(run, size=font_size, bold=True, color="FFFFFF")
        if widths:
            cell.width = Cm(widths[i])
    for row_index, row in enumerate(rows):
        cells = table.add_row().cells
        for i, value in enumerate(row):
            cell = cells[i]
            set_cell_border(cell)
            if compact:
                set_cell_margins(cell, top=55, start=100, bottom=55, end=100)
            else:
                set_cell_margins(cell)
            cell.vertical_alignment = WD_CELL_VERTICAL_ALIGNMENT.CENTER
            if row_index % 2:
                set_cell_shading(cell, "F4F7FA")
            p = cell.paragraphs[0]
            set_paragraph(p, after=0, line=1.0 if compact else 1.08)
            run = p.add_run(str(value))
            set_run_font(run, size=font_size)
            if widths:
                cell.width = Cm(widths[i])
    doc.add_paragraph().paragraph_format.space_after = Pt(0 if compact else 2)
    return table


def clean_inline(text: str) -> str:
    text = re.sub(r"\[([^\]]+)\]\([^\)]+\)", r"\1", text)
    text = text.replace("`", "")
    text = text.replace("**", "")
    text = text.replace("当前共享工作区", "本材料包对应版本")
    text = text.replace("当前工作树", "本材料包版本")
    text = text.replace("收口队列", "技术范围说明")
    text = text.replace("甲方", "采购人")
    text = text.replace("我们", "供应方")
    text = re.sub(r"\s+", " ", text).strip()
    return text


def clauses_from_docx(source: Path):
    clauses = {}
    current = None
    for paragraph in Document(source).element.body.iter(qn("w:p")):
        text = "".join(paragraph.xpath(".//w:t/text()"))
        header = re.match(r"^([23]\.\d+)\s+((?:SW|HW)-\d{2})\s+(.+)", text)
        if header:
            section, code, title = header.groups()
            current = {"section": section, "code": code, "title": clean_inline(title), "parts": []}
            clauses[code] = current
        elif current and re.match(rf"^{re.escape(current['section'])}\.[123]\s", text):
            current["parts"].append(clean_inline(text))
            if len(current["parts"]) == 3:
                current = None
    expected = {f"SW-{i:02d}" for i in range(1, 26)} | {f"HW-{i:02d}" for i in range(1, 9)}
    if set(clauses) != expected or any(len(item["parts"]) != 3 for item in clauses.values()):
        raise ValueError("0915正文未解析出33项完整技术条款")
    return clauses


def build_item(folder: Path, clause):
    code = clause["code"]
    status = (folder / "01_当前实现与补证状态.md").read_text(encoding="utf-8") if (folder / "01_当前实现与补证状态.md").exists() else ""
    return {
        "code": code,
        "title": clause["title"],
        "parts": clause["parts"],
        "status": status,
        "folder": folder,
    }


def extract_status_summary(status: str) -> str:
    match = re.search(r"\*\*当前结论：(.+?)\*\*", status, re.DOTALL)
    if match:
        return clean_inline(match.group(1))
    section = re.search(r"^##\s+1\..*?\n(.*?)(?=^##\s+2\.|\Z)", status, re.MULTILINE | re.DOTALL)
    if not section:
        return "当前实现说明以本项技术响应和附件为准。"
    lines = []
    for line in section.group(1).splitlines():
        line = line.strip()
        if not line or line.startswith("依据") or line.startswith("本次") or line.startswith("更新日期"):
            continue
        if line.startswith("|") or line.startswith("---"):
            continue
        lines.append(clean_inline(line.lstrip("- ")))
        if len(" ".join(lines)) > 240:
            break
    return " ".join(lines) or "当前实现说明以本项技术响应和附件为准。"


def relative_material_path(folder: Path, file: Path, materials_root: Path) -> str:
    return f"材料目录/{file.relative_to(materials_root).as_posix()}"


def select_non_images(item):
    folder = item["folder"]
    selected = []
    for relative in NON_IMAGE_PRIORITY.get(item["code"], []):
        file = folder / relative
        if file.is_file() and file not in selected:
            selected.append(file)
    if not selected:
        for file in sorted(folder.rglob("*")):
            if not file.is_file() or file.suffix.lower() in {".docx", ".png", ".jpg", ".jpeg", ".tap"}:
                continue
            if file.name in {"00_原条款与材料清单.md", "01_当前实现与补证状态.md", "附件索引.csv"}:
                continue
            selected.append(file)
            if len(selected) == 4:
                break
    return selected[:5]


def add_image(doc: Document, path: Path, caption: str, note: str, *, max_height=8.7) -> None:
    p = doc.add_paragraph()
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    set_paragraph(p, before=2, after=1, keep=True)
    with Image.open(path) as image:
        width, height = image.size
    max_width = 15.4
    scale = min(max_width / width, max_height / height)
    run = p.add_run()
    run.add_picture(str(path), width=Cm(width * scale), height=Cm(height * scale))
    cp = doc.add_paragraph()
    cp.alignment = WD_ALIGN_PARAGRAPH.CENTER
    set_paragraph(cp, after=1, line=1.0, keep=True)
    cr = cp.add_run(f"图：{caption}")
    set_run_font(cr, size=9, bold=True, color="334E68")
    np = doc.add_paragraph()
    set_paragraph(np, after=3, line=1.0)
    nr = np.add_run(note)
    set_run_font(nr, size=8.7, color="52606D")


def add_evidence_section(doc: Document, item, materials_root: Path) -> None:
    add_heading(doc, "五 已整理证明材料", 1)
    code = item["code"]
    images = []
    for relative, caption in IMAGE_MAP.get(code, []):
        path = item["folder"] / relative
        if path.is_file():
            images.append((path, caption))
    if images:
        image_max_height = 5.2 if code == "SW-21" else (6.2 if len(images) == 1 else 8.0)
        for path, caption in images:
            add_image(
                doc,
                path,
                caption,
                CAPTIONS.get(code, "截图来自本地演示环境，仅用于说明功能路径和界面形态。"),
                max_height=image_max_height,
            )
    else:
        add_text(doc, "本项采用结构化样例、接口说明或测试方案作为证明附件。", after=5)
    files = select_non_images(item)
    rows = []
    for file in files:
        relative = file.relative_to(item["folder"]).as_posix()
        suffix = file.suffix.lower()
        if suffix == ".csv":
            use = "字段、导出或权限结构样例"
        elif suffix == ".json":
            use = "接口、结果或测试样例"
        elif suffix == ".md":
            use = "实施说明、测试方案或边界说明"
        else:
            use = "结构化附件"
        rows.append((relative, use))
    if rows:
        if code in {"SW-21", "SW-25"}:
            attachment_list = "；".join(f"{relative}（{use}）" for relative, use in rows)
            add_text(doc, f"附件清单：{attachment_list}", bold_lead="附件清单：", after=3)
        else:
            add_table(doc, ["附件", "用途"], rows, widths=[9.0, 7.3], font_size=8.4, compact=True)
        boundary = NON_IMAGE_BOUNDARIES.get(code, "以附件所标明的范围为准。")
        add_text(doc, f"证明范围：{boundary}", bold_lead="证明范围：", after=3)
    else:
        add_text(doc, "当前项目文件夹未发现可独立列示的结构化附件；正式提交前应补入对应证明材料。", after=5)


def add_cover(doc: Document, materials_root: Path, items) -> None:
    p = doc.add_paragraph(style="Title")
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    set_paragraph(p, before=55, after=8, line=1.1)
    r = p.add_run("软件功能响应证明材料汇编")
    set_run_font(r, size=23, bold=True, color="111827")
    p = doc.add_paragraph()
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    set_paragraph(p, after=22)
    r = p.add_run("高校图书馆学科智能体　0915技术需求")
    set_run_font(r, size=13, color="52606D")
    add_table(doc, ["文件用途", "说明"], [
        ("PDF", "默认审阅版，由同一份DOCX生成；用于版式确认、归档或在平台要求时提交。"),
        ("DOCX", "可编辑母版，用于套用正式应答模板、补充签章和调整编排。"),
        ("原始附件", "截图、CSV、JSON、接口说明、测试方案等继续保留在逐项材料目录中。"),
    ], widths=[3.2, 13.1], font_size=9.2)
    add_heading(doc, "使用说明", 1)
    add_text(doc, "本册将SW-01至SW-25逐项整理为采购要求、响应证明材料要求、技术响应、证明边界、附件和核验方式，便于编制人员直接查阅。它是图文汇编，不替代招标文件规定的技术应答表、技术偏离表、承诺函或平台上传规则。")
    add_text(doc, "本册中的截图和结构化样例用于说明已整理的界面、字段和流程。演示数据、协议夹具和方案性材料的适用范围已在各条目中说明；真实授权数据、供货服务器、厂家资料、外部接口联调和正式验收记录按采购与实施阶段要求另行形成。")
    add_text(doc, "最终提交时，应以正式应答模板和电子招投标平台的文件格式、大小、签章及加密要求为准；平台要求PDF时提交PDF，要求可编辑Word时提交DOCX，要求两者时同时提交。", bold_lead="最终提交时，")
    doc.add_page_break()

    add_heading(doc, "目录", 1)
    add_text(doc, "本册编排软件条款SW-01至SW-25。硬件条款HW-01至HW-08的厂家品牌、型号、实配参数和产品资料另见《硬件厂家证明材料补充清单》。", after=5)
    rows = []
    for item in items:
        rows.append((item["code"], item["title"], "有截图" if IMAGE_MAP.get(item["code"]) else "结构化附件"))
    add_table(doc, ["编号", "条款名称", "证明形式"], rows[:13], widths=[2.2, 10.2, 3.9], font_size=9)
    doc.add_page_break()
    add_heading(doc, "目录（续）", 1)
    add_table(doc, ["编号", "条款名称", "证明形式"], rows[13:], widths=[2.2, 10.2, 3.9], font_size=9)
    doc.add_page_break()


def add_software_item(doc: Document, item, notes, materials_root: Path, index: int) -> None:
    code = item["code"]
    level_match = re.search(r"（([★▲]+)）", item["title"])
    level = level_match.group(1) if level_match else ""
    title = re.sub(r"\s*[（(][★▲]+[）)]", "", item["title"]).strip()
    p = doc.add_paragraph(style="Title")
    set_paragraph(p, before=2, after=2, keep=True)
    p.paragraph_format.page_break_before = index > 1
    r = p.add_run(f"{code}　{title}")
    set_run_font(r, size=18, bold=True, color="111827")
    meta = doc.add_paragraph()
    set_paragraph(meta, after=6, line=1.05)
    mr = meta.add_run(f"技术条款序号：2.{int(code[-2:])}　条款属性：{level or '一般条款'}　材料状态：已整理证明材料")
    set_run_font(mr, size=9, color="52606D")

    add_heading(doc, "一 采购要求", 1)
    add_text(doc, item["parts"][0])
    add_heading(doc, "二 响应证明材料要求", 1)
    add_text(doc, item["parts"][1])
    add_heading(doc, "三 技术响应", 1)
    response = notes.get(code, ["按采购要求提供相应功能和材料。", "证明范围以本项附件和正式验收记录为准。"])
    add_text(doc, clean_inline(response[0]))
    add_heading(doc, "四 证明范围与适用边界", 1)
    add_text(doc, clean_inline(response[1]))
    add_evidence_section(doc, item, materials_root)
    add_heading(doc, "六 核验/验收方式", 1)
    add_text(doc, item["parts"][2])


def build_software_book(materials_root: Path, notes_path: Path, output: Path) -> None:
    folders = sorted(materials_root.glob("2.*_SW-*/"), key=lambda p: int(re.search(r"SW-(\d+)", p.name).group(1)))
    clauses = clauses_from_docx(materials_root / "00_总说明与确认文件" / "学科学术资源引擎需求0915.docx")
    items = [build_item(folder, clauses[re.search(r"SW-\d{2}", folder.name).group(0)]) for folder in folders]
    if [item["code"] for item in items] != [f"SW-{i:02d}" for i in range(1, 26)]:
        raise ValueError("软件条款必须完整包含SW-01至SW-25")
    notes = json.loads(notes_path.read_text(encoding="utf-8"))
    doc = Document()
    configure_document(doc)
    add_cover(doc, materials_root, items)
    for index, item in enumerate(items, start=1):
        add_software_item(doc, item, notes, materials_root, index)
    output.parent.mkdir(parents=True, exist_ok=True)
    doc.save(output)


def add_hardware_item(doc: Document, item, index: int) -> None:
    code = item["code"]
    title = re.sub(r"\s*[（(][★▲]+[）)]", "", item["title"]).strip()
    p = doc.add_paragraph(style="Heading 1")
    set_paragraph(p, before=10, after=4, keep=True)
    r = p.add_run(f"{code}　{title}")
    set_run_font(r, size=14, bold=True, color="123B5D")
    add_table(doc, ["项目", "内容"], [
        ("采购要求", item["parts"][0]),
        ("响应证明材料要求", item["parts"][1]),
        ("建议回填字段", HARDWARE_FIELDS.get(code, "品牌型号、实配参数、公开资料出处及页码。")),
        ("核验/验收方式", item["parts"][2]),
    ], widths=[3.5, 13.1], font_size=9)
    add_text(doc, "提交口径：本项应以实际供货品牌、精确型号、制造商公开资料和现场核验记录为准；本清单不替代厂家证明，也不预填未经确认的参数。", after=5)
    if index < 8:
        doc.add_page_break()


def build_hardware_book(materials_root: Path, output: Path) -> None:
    folders = sorted(materials_root.glob("3.*_HW-*/"), key=lambda p: int(re.search(r"HW-(\d+)", p.name).group(1)))
    clauses = clauses_from_docx(materials_root / "00_总说明与确认文件" / "学科学术资源引擎需求0915.docx")
    items = [build_item(folder, clauses[re.search(r"HW-\d{2}", folder.name).group(0)]) for folder in folders]
    if [item["code"] for item in items] != [f"HW-{i:02d}" for i in range(1, 9)]:
        raise ValueError("硬件条款必须完整包含HW-01至HW-08")
    doc = Document()
    configure_document(doc)
    p = doc.add_paragraph(style="Title")
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    set_paragraph(p, before=50, after=8)
    r = p.add_run("硬件厂家证明材料补充清单")
    set_run_font(r, size=22, bold=True, color="111827")
    p = doc.add_paragraph()
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    set_paragraph(p, after=22)
    r = p.add_run("高校图书馆学科智能体　0915技术需求")
    set_run_font(r, size=13, color="52606D")
    add_text(doc, "本册用于向设备供应方收集HW-01至HW-08的品牌、型号、配置、公开资料和验收依据。软件汇编不替代硬件厂家证明，未确认的信息留空。")
    doc.add_page_break()
    add_heading(doc, "硬件材料提交总表", 1)
    add_table(doc, ["编号", "项目", "必须提供的核心材料"], [
        (item["code"], item["title"], HARDWARE_FIELDS[item["code"]]) for item in items
    ], widths=[2.2, 5.1, 9.3], font_size=8.7)
    doc.add_page_break()
    for index, item in enumerate(items, start=1):
        add_hardware_item(doc, item, index)
    output.parent.mkdir(parents=True, exist_ok=True)
    doc.save(output)


def write_readme(output_dir: Path) -> None:
    (output_dir / "README.md").write_text(
        """# 正式投标材料格式说明

本目录提供同源的 PDF 和 Word 两种版本。默认先审阅 PDF，需套用正式模板或调整签章分页时使用 DOCX：

- `软件功能响应证明材料汇编.pdf`：由上述 DOCX 生成的版式冻结版，适合审阅、归档和平台要求 PDF 的场景。
- `软件功能响应证明材料汇编.docx`：可编辑母版，适合套用正式应答模板、补充签章和调整分页。
- `硬件厂家证明材料补充清单.docx` 与 `.pdf`：用于收集厂家品牌、型号、实配参数、公开资料和验收依据。

0915技术需求正文只规定各项需要提供的证明内容，没有规定证明材料必须使用 Word 或 PDF。最终以正式应答模板和电子招投标平台的上传规则为准：平台要求 PDF 就提交 PDF，要求可编辑 Word 就提交 DOCX，要求两者就同时提交。截图、CSV、JSON、接口说明和测试方案等原始附件继续保留在逐项材料目录中。

## 推荐使用顺序

1. 当前内部审阅和对外确认优先发送 PDF，避免字体、分页和截图位置因办公软件不同而变化。
2. 正式应答模板下发后，以 DOCX 母版合并技术响应正文、签章页和附件目录，再生成最终 PDF。
3. 上传前核对投标人须知及电子投标平台要求，包括文件格式、单文件大小、是否要求电子签章、是否同时提交可编辑版、命名规则和加密方式；不得仅凭0915技术需求自行推断。

除非正式规则明确要求，不建议把 PDF 和 DOCX 两份同内容文件同时作为正式投标附件提交，以免产生版本歧义；工作目录中仍同时保留两种格式作为制作底稿。
""",
        encoding="utf-8",
    )


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--materials", type=Path, required=True)
    parser.add_argument("--notes", type=Path, required=True)
    parser.add_argument("--output-dir", type=Path, required=True)
    args = parser.parse_args()
    output_dir = args.output_dir
    output_dir.mkdir(parents=True, exist_ok=True)
    build_software_book(args.materials, args.notes, output_dir / "软件功能响应证明材料汇编.docx")
    build_hardware_book(args.materials, output_dir / "硬件厂家证明材料补充清单.docx")
    write_readme(output_dir)
    print(json.dumps({
        "software": str(output_dir / "软件功能响应证明材料汇编.docx"),
        "hardware": str(output_dir / "硬件厂家证明材料补充清单.docx"),
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
