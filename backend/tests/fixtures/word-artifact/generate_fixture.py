#!/usr/bin/env python3
"""Generate the deterministic, redistributable P0-07 Word acceptance fixture."""

from __future__ import annotations

import argparse
import hashlib
import re
import tempfile
import zipfile
from datetime import datetime, timezone
from pathlib import Path

from docx import Document
from docx.enum.section import WD_SECTION
from docx.enum.style import WD_STYLE_TYPE
from docx.enum.table import WD_CELL_VERTICAL_ALIGNMENT, WD_TABLE_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Inches, Pt, RGBColor, Twips
from lxml import etree

W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
PKGREL_NS = "http://schemas.openxmlformats.org/package/2006/relationships"
CT_NS = "http://schemas.openxmlformats.org/package/2006/content-types"
CP_NS = "http://schemas.openxmlformats.org/package/2006/metadata/core-properties"
DC_NS = "http://purl.org/dc/elements/1.1/"

FIXED_ZIP_TIME = (2026, 1, 1, 0, 0, 0)
FIXED_DOC_TIME = datetime(2026, 1, 1, tzinfo=timezone.utc)
CONTENT_WIDTH_DXA = 9360
TABLE_INDENT_DXA = 120
CELL_MARGINS_DXA = {"top": 80, "bottom": 80, "start": 120, "end": 120}


def set_run_font(run, name: str, size: float, *, bold: bool | None = None, color: str | None = None) -> None:
    run.font.name = name
    run._element.get_or_add_rPr().get_or_add_rFonts().set(qn("w:ascii"), name)
    run._element.get_or_add_rPr().get_or_add_rFonts().set(qn("w:hAnsi"), name)
    run._element.get_or_add_rPr().get_or_add_rFonts().set(qn("w:eastAsia"), "Hiragino Sans GB")
    run.font.size = Pt(size)
    if bold is not None:
        run.bold = bold
    if color:
        run.font.color.rgb = RGBColor.from_string(color)


def configure_styles(doc: Document) -> None:
    normal = doc.styles["Normal"]
    normal.font.name = "Arial"
    normal.element.get_or_add_rPr().get_or_add_rFonts().set(qn("w:eastAsia"), "Hiragino Sans GB")
    normal.font.size = Pt(11)
    normal.paragraph_format.space_after = Pt(8)
    normal.paragraph_format.line_spacing = 1.25
    for style_name, size, color, before, after in (
        ("Heading 1", 16, "2E74B5", 16, 8),
        ("Heading 2", 13, "2E74B5", 12, 6),
        ("Heading 3", 12, "1F4D78", 8, 4),
    ):
        style = doc.styles[style_name]
        style.font.name = "Arial"
        style.element.get_or_add_rPr().get_or_add_rFonts().set(qn("w:eastAsia"), "Hiragino Sans GB")
        style.font.size = Pt(size)
        style.font.bold = True
        style.font.color.rgb = RGBColor.from_string(color)
        style.paragraph_format.space_before = Pt(before)
        style.paragraph_format.space_after = Pt(after)
        style.paragraph_format.keep_with_next = True
    code = doc.styles.add_style("Code Block", WD_STYLE_TYPE.PARAGRAPH)
    code.font.name = "Courier New"
    code.element.get_or_add_rPr().get_or_add_rFonts().set(qn("w:eastAsia"), "Hiragino Sans GB")
    code.font.size = Pt(9.5)
    code.paragraph_format.left_indent = Inches(0.22)
    code.paragraph_format.right_indent = Inches(0.22)
    code.paragraph_format.space_before = Pt(4)
    code.paragraph_format.space_after = Pt(8)
    code.paragraph_format.line_spacing = 1.05
    code_ppr = code.element.get_or_add_pPr()
    shade = OxmlElement("w:shd")
    shade.set(qn("w:fill"), "F2F4F7")
    code_ppr.append(shade)
    references = doc.styles.add_style("Research Reference", WD_STYLE_TYPE.PARAGRAPH)
    references.font.name = "Arial"
    references.element.get_or_add_rPr().get_or_add_rFonts().set(qn("w:eastAsia"), "Hiragino Sans GB")
    references.font.size = Pt(10)
    references.paragraph_format.left_indent = Inches(0.3)
    references.paragraph_format.first_line_indent = Inches(-0.3)
    references.paragraph_format.space_after = Pt(5)


def ensure_child(parent, tag: str):
    child = parent.find(qn(tag))
    if child is None:
        child = OxmlElement(tag)
        parent.append(child)
    return child


def set_width(parent, tag: str, width: int) -> None:
    element = ensure_child(parent, tag)
    element.set(qn("w:type"), "dxa")
    element.set(qn("w:w"), str(width))


def apply_table_geometry(table, widths: list[int]) -> None:
    if sum(widths) != CONTENT_WIDTH_DXA:
        raise ValueError("table widths must total 9360 DXA")
    table.autofit = False
    table.alignment = WD_TABLE_ALIGNMENT.LEFT
    tbl_pr = table._tbl.tblPr
    set_width(tbl_pr, "w:tblW", CONTENT_WIDTH_DXA)
    indent = ensure_child(tbl_pr, "w:tblInd")
    indent.set(qn("w:type"), "dxa")
    indent.set(qn("w:w"), str(TABLE_INDENT_DXA))
    layout = ensure_child(tbl_pr, "w:tblLayout")
    layout.set(qn("w:type"), "fixed")
    grid = table._tbl.tblGrid
    for child in list(grid):
        grid.remove(child)
    for width in widths:
        column = OxmlElement("w:gridCol")
        column.set(qn("w:w"), str(width))
        grid.append(column)
    for row in table.rows:
        row.height = None
        for index, cell in enumerate(row.cells):
            cell.width = Twips(widths[index])
            cell.vertical_alignment = WD_CELL_VERTICAL_ALIGNMENT.CENTER
            tc_pr = cell._tc.get_or_add_tcPr()
            set_width(tc_pr, "w:tcW", widths[index])
            margins = ensure_child(tc_pr, "w:tcMar")
            for side, value in CELL_MARGINS_DXA.items():
                margin = ensure_child(margins, f"w:{side}")
                margin.set(qn("w:w"), str(value))
                margin.set(qn("w:type"), "dxa")


def add_page_field(paragraph) -> None:
    paragraph.alignment = WD_ALIGN_PARAGRAPH.RIGHT
    run = paragraph.add_run("第 ")
    set_run_font(run, "Arial", 9, color="666666")
    begin = OxmlElement("w:fldChar")
    begin.set(qn("w:fldCharType"), "begin")
    instr = OxmlElement("w:instrText")
    instr.set(qn("xml:space"), "preserve")
    instr.text = " PAGE "
    separate = OxmlElement("w:fldChar")
    separate.set(qn("w:fldCharType"), "separate")
    text = OxmlElement("w:t")
    text.text = "1"
    end = OxmlElement("w:fldChar")
    end.set(qn("w:fldCharType"), "end")
    field_run = paragraph.add_run()._r
    field_run.extend([begin, instr, separate, text, end])
    suffix = paragraph.add_run(" 页")
    set_run_font(suffix, "Arial", 9, color="666666")


def build_base_doc(path: Path) -> None:
    doc = Document()
    configure_styles(doc)
    props = doc.core_properties
    props.title = "科研 Word Artifact 综合验收金标"
    props.subject = "P0-07 deterministic fixture"
    props.creator = ""
    props.last_modified_by = ""
    props.created = FIXED_DOC_TIME
    props.modified = FIXED_DOC_TIME
    props.revision = 1
    section = doc.sections[0]
    section.page_width = Inches(8.5)
    section.page_height = Inches(11)
    section.top_margin = Inches(1)
    section.bottom_margin = Inches(1)
    section.left_margin = Inches(1)
    section.right_margin = Inches(1)
    section.header_distance = Inches(0.492)
    section.footer_distance = Inches(0.492)
    header = section.header.paragraphs[0]
    header.text = "学科智能体｜科研 Word Artifact 验收基线"
    set_run_font(header.runs[0], "Arial", 9, color="666666")
    add_page_field(section.footer.paragraphs[0])

    title = doc.add_paragraph()
    title.alignment = WD_ALIGN_PARAGRAPH.CENTER
    title.paragraph_format.space_before = Pt(72)
    title.paragraph_format.space_after = Pt(10)
    set_run_font(title.add_run("科研写作智能体 Word 交付验收报告"), "Arial", 26, bold=True, color="203748")
    subtitle = doc.add_paragraph()
    subtitle.alignment = WD_ALIGN_PARAGRAPH.CENTER
    subtitle.paragraph_format.space_after = Pt(20)
    set_run_font(subtitle.add_run("固定内容、固定结构、固定 SHA 的综合 OOXML 金标"), "Arial", 13, color="4F6573")
    lead = doc.add_paragraph()
    lead.alignment = WD_ALIGN_PARAGRAPH.CENTER
    lead.paragraph_format.space_before = Pt(24)
    lead.paragraph_format.space_after = Pt(12)
    set_run_font(lead.add_run("适用于 reopen、结构、隐私、LibreOffice 渲染与视觉门禁"), "Arial", 11, color="666666")
    doc.add_page_break()

    doc.add_heading("1 研究内容与结构", level=1)
    doc.add_paragraph(
        "本固定样例验证科研智能体产出的 Word 文档能够被重新打开，并保留中文段落、标题层级、真实列表、"
        "表格、代码文本、注释、参考文献及页眉页脚。所有事实仅用于测试，不代表真实研究结论。"
    )
    doc.add_heading("1.1 验收目标", level=2)
    doc.add_paragraph("结构化验收覆盖以下项目：", style=None)
    for item in (
        "DOCX ZIP 关键部件完整，且 python-docx 可以重新打开。",
        "列表使用 Word numbering 定义，不以 Unicode 符号伪造。",
        "表格采用固定 DXA 网格并允许单元格自然换行。",
        "脚注与尾注使用真正的 OOXML note part 与 reference。",
    ):
        doc.add_paragraph(item, style="List Bullet")
    doc.add_heading("1.2 可复现实验步骤", level=2)
    for item in (
        "生成固定样例并核对 SHA-256。",
        "重新打开并执行结构、隐私与关系部件检查。",
        "通过 LibreOffice 转换，再逐页检查 PNG。",
    ):
        doc.add_paragraph(item, style="List Number")

    doc.add_heading("2 数据表与代码文本", level=1)
    table = doc.add_table(rows=1, cols=3)
    table.style = "Table Grid"
    headers = ("验收域", "固定断言", "预期")
    for cell, value in zip(table.rows[0].cells, headers):
        cell.text = value
        for run in cell.paragraphs[0].runs:
            set_run_font(run, "Arial", 10, bold=True, color="203748")
        shade = OxmlElement("w:shd")
        shade.set(qn("w:fill"), "E8EEF5")
        cell._tc.get_or_add_tcPr().append(shade)
    rows = (
        ("结构", "标题、段落、列表、表格、代码块", "全部存在"),
        ("证据", "脚注、尾注、参考文献", "可定位"),
        ("渲染", "四页 PNG 非空且正文不触边", "通过"),
    )
    for values in rows:
        cells = table.add_row().cells
        for cell, value in zip(cells, values):
            cell.text = value
            for run in cell.paragraphs[0].runs:
                set_run_font(run, "Arial", 10)
    apply_table_geometry(table, [1800, 4860, 2700])
    caption = doc.add_paragraph("表 1  Word Artifact 自动验收矩阵（固定测试数据）")
    caption.alignment = WD_ALIGN_PARAGRAPH.CENTER
    caption.paragraph_format.space_before = Pt(4)
    caption.paragraph_format.space_after = Pt(8)
    set_run_font(caption.runs[0], "Arial", 9, color="666666")
    doc.add_paragraph(
        "下面的代码仅作为可执行代码文本交付样例；门禁不会执行它。其依赖、输入和输出均在注释中声明。",
    )
    code = doc.add_paragraph(style="Code Block")
    code.add_run(
        "# language: Python 3.12; dependency: standard library\n"
        "# input: evidence_count (int); output: normalized score (float)\n"
        "def evidence_score(evidence_count: int) -> float:\n"
        "    return min(max(evidence_count, 0), 10) / 10.0"
    )
    note_para = doc.add_paragraph("证据定位应保留正文位置[[FN]]，重要补充材料可在文末以尾注呈现[[EN]]。")
    note_para.paragraph_format.keep_together = True
    doc.add_page_break()

    doc.add_heading("3 讨论与限制", level=1)
    doc.add_paragraph(
        "自动结构检查不能替代完整的人眼校对。LibreOffice 与 Microsoft Word 的分页可能存在微小差异，因此本门禁"
        "只阻断明显空白页、内容触边、关键部件缺失和结构降级；正式论文模板仍需在目标 Word 版本中抽检。"
    )
    doc.add_heading("3.1 交付边界", level=2)
    doc.add_paragraph(
        "验收样例不包含真实账号、绝对路径、电子邮箱、用户提示词或生产论文正文。核心属性中的创建者与最后修改者为空，"
        "并移除 Word revision session 标识。"
    )
    doc.add_heading("参考文献", level=1)
    doc.add_paragraph(
        "[1] ISO/IEC 29500-1:2016. Office Open XML File Formats — Fundamentals and Markup Language Reference.",
        style="Research Reference",
    )
    doc.add_paragraph(
        "[2] Microsoft. WordprocessingML documentation. 固定样例仅用于格式与互操作性测试。",
        style="Research Reference",
    )
    doc.add_paragraph("文档结束。", style=None)
    doc.save(path)


def xml_bytes(root: etree._Element) -> bytes:
    return etree.tostring(root, xml_declaration=True, encoding="UTF-8", standalone="yes")


def next_rid(rels: etree._Element) -> str:
    numbers = []
    for rel in rels.findall(f"{{{PKGREL_NS}}}Relationship"):
        match = re.fullmatch(r"rId(\d+)", rel.get("Id") or "")
        if match:
            numbers.append(int(match.group(1)))
    return f"rId{max(numbers, default=0) + 1}"


def ensure_note_styles(parts: dict[str, bytes], kind: str) -> tuple[str, str]:
    paragraph_style = "FootnoteText" if kind == "footnote" else "EndnoteText"
    reference_style = "FootnoteReference" if kind == "footnote" else "EndnoteReference"
    styles = etree.fromstring(parts["word/styles.xml"])

    def child(parent: etree._Element, tag: str, **attributes: str) -> etree._Element:
        element = etree.SubElement(parent, f"{{{W_NS}}}{tag}")
        for name, value in attributes.items():
            element.set(f"{{{W_NS}}}{name}", value)
        return element

    if not styles.xpath(f".//w:style[@w:styleId='{paragraph_style}']", namespaces={"w": W_NS}):
        style = child(styles, "style", type="paragraph", styleId=paragraph_style)
        child(style, "name", val=f"{kind} text")
        child(style, "basedOn", val="Normal")
        child(style, "uiPriority", val="99")
        child(style, "semiHidden")
        child(style, "unhideWhenUsed")
        paragraph_properties = child(style, "pPr")
        child(paragraph_properties, "spacing", after="0", line="240", lineRule="auto")
        run_properties = child(style, "rPr")
        child(run_properties, "sz", val="20")
        child(run_properties, "szCs", val="20")
    if not styles.xpath(f".//w:style[@w:styleId='{reference_style}']", namespaces={"w": W_NS}):
        style = child(styles, "style", type="character", styleId=reference_style)
        child(style, "name", val=f"{kind} reference")
        child(style, "basedOn", val="DefaultParagraphFont")
        child(style, "uiPriority", val="99")
        child(style, "semiHidden")
        child(style, "unhideWhenUsed")
        run_properties = child(style, "rPr")
        child(run_properties, "vertAlign", val="superscript")
    parts["word/styles.xml"] = xml_bytes(styles)
    return paragraph_style, reference_style


def patch_note(parts: dict[str, bytes], kind: str, marker: str, note_text: str) -> None:
    paragraph_style, reference_style = ensure_note_styles(parts, kind)
    document = etree.fromstring(parts["word/document.xml"])
    reference_tag = "footnoteReference" if kind == "footnote" else "endnoteReference"
    marker_node = next((node for node in document.xpath(".//w:t", namespaces={"w": W_NS}) if marker in (node.text or "")), None)
    if marker_node is None:
        raise RuntimeError(f"missing note marker {marker}")
    marker_node.text = marker_node.text.replace(marker, "")
    run = marker_node.getparent()
    new_run = etree.Element(f"{{{W_NS}}}r")
    run_properties = etree.SubElement(new_run, f"{{{W_NS}}}rPr")
    run_style = etree.SubElement(run_properties, f"{{{W_NS}}}rStyle")
    run_style.set(f"{{{W_NS}}}val", reference_style)
    reference = etree.SubElement(new_run, f"{{{W_NS}}}{reference_tag}")
    # LibreOffice reserves internal note IDs 0/1 while Word uses -1/0 for the
    # separator entries. ID 2 interoperates with both; the displayed citation
    # still starts at 1.
    reference.set(f"{{{W_NS}}}id", "2")
    run.getparent().insert(run.getparent().index(run) + 1, new_run)
    parts["word/document.xml"] = xml_bytes(document)

    root = etree.Element(f"{{{W_NS}}}{kind}s", nsmap={"w": W_NS, "r": R_NS})
    for note_id, separator_tag in (("-1", "separator"), ("0", "continuationSeparator")):
        note = etree.SubElement(root, f"{{{W_NS}}}{kind}")
        note.set(f"{{{W_NS}}}id", note_id)
        note.set(f"{{{W_NS}}}type", separator_tag)
        paragraph = etree.SubElement(note, f"{{{W_NS}}}p")
        note_run = etree.SubElement(paragraph, f"{{{W_NS}}}r")
        etree.SubElement(note_run, f"{{{W_NS}}}{separator_tag}")
    note = etree.SubElement(root, f"{{{W_NS}}}{kind}")
    note.set(f"{{{W_NS}}}id", "2")
    paragraph = etree.SubElement(note, f"{{{W_NS}}}p")
    paragraph_properties = etree.SubElement(paragraph, f"{{{W_NS}}}pPr")
    style = etree.SubElement(paragraph_properties, f"{{{W_NS}}}pStyle")
    style.set(f"{{{W_NS}}}val", paragraph_style)
    note_run = etree.SubElement(paragraph, f"{{{W_NS}}}r")
    note_run_properties = etree.SubElement(note_run, f"{{{W_NS}}}rPr")
    note_run_style = etree.SubElement(note_run_properties, f"{{{W_NS}}}rStyle")
    note_run_style.set(f"{{{W_NS}}}val", reference_style)
    etree.SubElement(note_run, f"{{{W_NS}}}{'footnoteRef' if kind == 'footnote' else 'endnoteRef'}")
    text_run = etree.SubElement(paragraph, f"{{{W_NS}}}r")
    text_properties = etree.SubElement(text_run, f"{{{W_NS}}}rPr")
    fonts = etree.SubElement(text_properties, f"{{{W_NS}}}rFonts")
    fonts.set(f"{{{W_NS}}}ascii", "Arial")
    fonts.set(f"{{{W_NS}}}hAnsi", "Arial")
    fonts.set(f"{{{W_NS}}}eastAsia", "Hiragino Sans GB")
    text = etree.SubElement(text_run, f"{{{W_NS}}}t")
    text.set("{http://www.w3.org/XML/1998/namespace}space", "preserve")
    text.text = " " + note_text
    part_name = f"word/{kind}s.xml"
    parts[part_name] = xml_bytes(root)

    rels = etree.fromstring(parts["word/_rels/document.xml.rels"])
    relationship = etree.SubElement(rels, f"{{{PKGREL_NS}}}Relationship")
    relationship.set("Id", next_rid(rels))
    relationship.set("Type", f"http://schemas.openxmlformats.org/officeDocument/2006/relationships/{kind}s")
    relationship.set("Target", f"{kind}s.xml")
    parts["word/_rels/document.xml.rels"] = xml_bytes(rels)

    content_types = etree.fromstring(parts["[Content_Types].xml"])
    override = etree.SubElement(content_types, f"{{{CT_NS}}}Override")
    override.set("PartName", f"/word/{kind}s.xml")
    override.set("ContentType", f"application/vnd.openxmlformats-officedocument.wordprocessingml.{kind}s+xml")
    parts["[Content_Types].xml"] = xml_bytes(content_types)


def scrub_and_normalize(source: Path, destination: Path) -> str:
    with zipfile.ZipFile(source) as archive:
        parts = {name: archive.read(name) for name in archive.namelist()}
    patch_note(parts, "footnote", "[[FN]]", "脚注金标：该证据位置来自固定测试正文第 2 页。")
    patch_note(parts, "endnote", "[[EN]]", "尾注金标：本条仅验证 OOXML endnotes part 与引用关系。")
    core = etree.fromstring(parts["docProps/core.xml"])
    for node in core.xpath(".//dc:creator|.//cp:lastModifiedBy", namespaces={"dc": DC_NS, "cp": CP_NS}):
        node.text = ""
    parts["docProps/core.xml"] = xml_bytes(core)
    parts.pop("docProps/custom.xml", None)
    for name, value in list(parts.items()):
        if name == "word/document.xml" or re.fullmatch(r"word/(header|footer)\d+\.xml", name) or name in {
            "word/footnotes.xml", "word/endnotes.xml"
        }:
            root = etree.fromstring(value)
            for element in root.iter():
                for attribute in list(element.attrib):
                    if attribute.startswith(f"{{{W_NS}}}rsid"):
                        del element.attrib[attribute]
            parts[name] = xml_bytes(root)
    destination.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(destination, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
        for name in sorted(parts):
            info = zipfile.ZipInfo(name, FIXED_ZIP_TIME)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o600 << 16
            archive.writestr(info, parts[name], compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
    return hashlib.sha256(destination.read_bytes()).hexdigest()


def generate(output: Path) -> str:
    with tempfile.TemporaryDirectory(prefix="research-word-fixture-") as directory:
        draft = Path(directory) / "draft.docx"
        build_base_doc(draft)
        return scrub_and_normalize(draft, output)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    digest = generate(args.out.resolve())
    print(f"WORD_FIXTURE_SHA256={digest}")


if __name__ == "__main__":
    main()
