#!/usr/bin/env python3
"""Fail-closed structural and LibreOffice render gate for a Word artifact."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
import zipfile
from pathlib import Path

from docx import Document
from lxml import etree
from PIL import Image, ImageChops
import pdfplumber

W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
CP_NS = "http://schemas.openxmlformats.org/package/2006/metadata/core-properties"
DC_NS = "http://purl.org/dc/elements/1.1/"
NS = {"w": W_NS, "cp": CP_NS, "dc": DC_NS}
REQUIRED_PARTS = {
    "[Content_Types].xml",
    "_rels/.rels",
    "docProps/core.xml",
    "docProps/app.xml",
    "word/document.xml",
    "word/styles.xml",
    "word/numbering.xml",
    "word/_rels/document.xml.rels",
    "word/header1.xml",
    "word/footer1.xml",
    "word/footnotes.xml",
    "word/endnotes.xml",
}


class GateFailure(RuntimeError):
    pass


def require(condition: bool, message: str) -> None:
    if not condition:
        raise GateFailure(message)


def parse_xml(parts: dict[str, bytes], name: str) -> etree._Element:
    try:
        return etree.fromstring(parts[name])
    except Exception as error:
        raise GateFailure(f"OOXML part cannot be parsed: {name}: {error}") from error


def paragraph_texts(root: etree._Element) -> list[str]:
    return ["".join(node.xpath(".//w:t/text()", namespaces=NS)) for node in root.xpath(".//w:p", namespaces=NS)]


def verify_structure(path: Path, expected_sha: str | None) -> dict[str, object]:
    require(path.is_file() and path.stat().st_size > 10_000, "DOCX is missing or unexpectedly small")
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    if expected_sha:
        require(digest == expected_sha, f"fixture SHA drift: expected {expected_sha}, got {digest}")
    try:
        with zipfile.ZipFile(path) as archive:
            corrupt = archive.testzip()
            require(corrupt is None, f"DOCX ZIP contains corrupt member: {corrupt}")
            names = set(archive.namelist())
            missing = sorted(REQUIRED_PARTS - names)
            require(not missing, f"DOCX required OOXML parts missing: {missing}")
            parts = {name: archive.read(name) for name in names}
    except zipfile.BadZipFile as error:
        raise GateFailure(f"DOCX is not a valid ZIP package: {error}") from error

    try:
        reopened = Document(path)
    except Exception as error:
        raise GateFailure(f"python-docx reopen failed: {error}") from error
    require(len(reopened.paragraphs) >= 20, "reopened document lost expected paragraphs")
    require(len(reopened.tables) == 1, "reopened document must contain exactly one acceptance table")
    document = parse_xml(parts, "word/document.xml")
    styles = parse_xml(parts, "word/styles.xml")
    numbering = parse_xml(parts, "word/numbering.xml")
    texts = paragraph_texts(document)
    combined_text = "\n".join(texts)
    for sentinel in (
        "科研写作智能体 Word 交付验收报告",
        "1 研究内容与结构",
        "2 数据表与代码文本",
        "3 讨论与限制",
        "参考文献",
        "ISO/IEC 29500-1:2016",
        "def evidence_score",
    ):
        require(sentinel in combined_text, f"required content sentinel missing: {sentinel}")

    style_ids = document.xpath(".//w:pPr/w:pStyle/@w:val", namespaces=NS)
    require(style_ids.count("Heading1") >= 4, "Heading 1 hierarchy is incomplete")
    require(style_ids.count("Heading2") >= 3, "Heading 2 hierarchy is incomplete")
    require("CodeBlock" in style_ids, "code block is not represented by a real paragraph style")
    code_style = styles.xpath(".//w:style[@w:styleId='CodeBlock']", namespaces=NS)
    require(len(code_style) == 1, "Code Block style definition is missing")
    code_fonts = code_style[0].xpath(".//w:rFonts/@w:ascii", namespaces=NS)
    require(code_fonts == ["Courier New"], "Code Block style must use a monospaced font")
    normal_east_asia = styles.xpath(".//w:style[@w:styleId='Normal']//w:rFonts/@w:eastAsia", namespaces=NS)
    require(normal_east_asia == ["Hiragino Sans GB"], "Normal style must declare the Chinese font explicitly")

    list_styles = [style for style in ("ListBullet", "ListNumber") if style in style_ids]
    require(len(list_styles) == 2, "bullet and numbered paragraphs must use real list styles")
    for style_id in list_styles:
        style_nodes = styles.xpath(f".//w:style[@w:styleId='{style_id}']", namespaces=NS)
        require(style_nodes and style_nodes[0].xpath(".//w:numPr/w:numId", namespaces=NS),
                f"list style {style_id} is not bound to Word numbering")
    require(len(numbering.xpath(".//w:abstractNum", namespaces=NS)) >= 2, "numbering definitions are missing")
    require(len(numbering.xpath(".//w:num", namespaces=NS)) >= 2, "numbering instances are missing")

    tables = document.xpath(".//w:tbl", namespaces=NS)
    require(len(tables) == 1, "OOXML must contain exactly one table")
    table = tables[0]
    attr = lambda name: f"{{{W_NS}}}{name}"
    table_width = table.find("w:tblPr/w:tblW", NS)
    table_indent = table.find("w:tblPr/w:tblInd", NS)
    grid = [int(node.get(attr("w"), "0")) for node in table.findall("w:tblGrid/w:gridCol", NS)]
    require(table_width is not None and table_width.get(attr("type")) == "dxa" and int(table_width.get(attr("w"), "0")) == 9360,
            "table width must be fixed at 9360 DXA")
    require(table_indent is not None and table_indent.get(attr("type")) == "dxa" and int(table_indent.get(attr("w"), "0")) == 120,
            "table indent must be 120 DXA")
    require(grid == [1800, 4860, 2700], f"unexpected table grid: {grid}")
    for row in table.findall("w:tr", NS):
        widths = [int(cell.find("w:tcPr/w:tcW", NS).get(attr("w"), "0")) for cell in row.findall("w:tc", NS)]
        require(widths == grid, f"cell widths do not match table grid: {widths}")
        require(row.find("w:trPr/w:trHeight", NS) is None, "fixed row heights may clip table text")

    for kind in ("footnote", "endnote"):
        note_part = parse_xml(parts, f"word/{kind}s.xml")
        paragraph_style = "FootnoteText" if kind == "footnote" else "EndnoteText"
        reference_style = "FootnoteReference" if kind == "footnote" else "EndnoteReference"
        references = document.xpath(f".//w:{kind}Reference/@w:id", namespaces=NS)
        note_ids = note_part.xpath(f".//w:{kind}/@w:id", namespaces=NS)
        require(references == ["2"], f"body must contain exactly one true {kind} reference")
        require({"-1", "0", "2"}.issubset(set(note_ids)), f"{kind} separators or note id are missing")
        require(
            note_part.xpath(f".//w:{kind}[@w:id='-1']/@w:type", namespaces=NS) == ["separator"]
            and note_part.xpath(f".//w:{kind}[@w:id='0']/@w:type", namespaces=NS) == ["continuationSeparator"],
            f"{kind} separator entries are not typed",
        )
        require("金标" in "".join(note_part.xpath(".//w:t/text()", namespaces=NS)), f"{kind} content missing")
        require(
            note_part.xpath(f".//w:{kind}[@w:id='2']/w:p/w:pPr/w:pStyle/@w:val", namespaces=NS) == [paragraph_style],
            f"{kind} content is not bound to its paragraph style",
        )
        require(
            styles.xpath(f".//w:style[@w:styleId='{paragraph_style}']", namespaces=NS)
            and styles.xpath(f".//w:style[@w:styleId='{reference_style}']", namespaces=NS),
            f"{kind} text/reference styles are missing",
        )

    header = parse_xml(parts, "word/header1.xml")
    footer = parse_xml(parts, "word/footer1.xml")
    require("科研 Word Artifact 验收基线" in "".join(header.xpath(".//w:t/text()", namespaces=NS)), "header text missing")
    require(any("PAGE" in value for value in footer.xpath(".//w:instrText/text()", namespaces=NS)), "footer PAGE field missing")

    core = parse_xml(parts, "docProps/core.xml")
    creators = core.xpath(".//dc:creator/text()", namespaces=NS)
    modifiers = core.xpath(".//cp:lastModifiedBy/text()", namespaces=NS)
    require(not creators or all(not value.strip() for value in creators), "creator metadata must be empty")
    require(not modifiers or all(not value.strip() for value in modifiers), "lastModifiedBy metadata must be empty")
    require("docProps/custom.xml" not in parts, "custom properties must not be shipped")
    story_names = [name for name in parts if name == "word/document.xml" or re.fullmatch(r"word/(header|footer)\d+\.xml", name)
                   or name in {"word/footnotes.xml", "word/endnotes.xml"}]
    for name in story_names:
        root = parse_xml(parts, name)
        leaked = [attribute for element in root.iter() for attribute in element.attrib if attribute.startswith(f"{{{W_NS}}}rsid")]
        require(not leaked, f"privacy metadata leaked in {name}: rsid attributes present")
    require("/Users/" not in combined_text and "@example" not in combined_text, "fixture contains machine path or email metadata")
    return {
        "sha256": digest,
        "zipPartCount": len(parts),
        "paragraphCount": len(reopened.paragraphs),
        "heading1Count": style_ids.count("Heading1"),
        "heading2Count": style_ids.count("Heading2"),
        "tableCount": len(reopened.tables),
        "listParagraphCount": sum(style_ids.count(style) for style in list_styles),
        "footnoteCount": 1,
        "endnoteCount": 1,
        "privacyMetadataClean": True,
    }


def require_tool(name: str) -> str:
    executable = shutil.which(name)
    if not executable:
        raise GateFailure(f"required render dependency is missing from PATH: {name}")
    return executable


def run_checked(command: list[str], *, environment: dict[str, str] | None = None, timeout: int = 90) -> subprocess.CompletedProcess[str]:
    try:
        result = subprocess.run(command, text=True, capture_output=True, timeout=timeout, env=environment, check=False)
    except subprocess.TimeoutExpired as error:
        raise GateFailure(f"render command timed out: {command[0]}") from error
    if result.returncode != 0:
        stderr = result.stderr.strip()[-2_000:]
        raise GateFailure(f"render command failed ({result.returncode}): {' '.join(command[:3])}: {stderr}")
    return result


def render_environment(output: Path) -> dict[str, str]:
    """Build an isolated render environment without embedding workstation paths."""
    environment = dict(os.environ)
    environment.setdefault("TMPDIR", tempfile.gettempdir())
    configured_dirs = [Path(item).expanduser().resolve() for item in os.environ.get("WORD_QA_FONT_DIRS", "").split(os.pathsep) if item]
    missing_dirs = [str(path) for path in configured_dirs if not path.is_dir()]
    require(not missing_dirs, f"WORD_QA_FONT_DIRS contains missing directories: {missing_dirs}")
    if configured_dirs and not environment.get("FONTCONFIG_FILE"):
        fontconfig_directory = output / ".fontconfig"
        cache_directory = fontconfig_directory / "cache"
        fontconfig_directory.mkdir(parents=True, exist_ok=True)
        cache_directory.mkdir(parents=True, exist_ok=True)
        root = etree.Element("fontconfig")
        for directory in configured_dirs:
            etree.SubElement(root, "dir").text = str(directory)
        etree.SubElement(root, "cachedir").text = str(cache_directory)
        config = fontconfig_directory / "fonts.conf"
        config.write_bytes(etree.tostring(root, xml_declaration=True, encoding="UTF-8", pretty_print=True))
        environment["FONTCONFIG_FILE"] = str(config)
    return environment


def render(path: Path, output: Path, renderer: Path | None) -> tuple[Path, list[Path]]:
    output.mkdir(parents=True, exist_ok=True)
    python = Path(os.environ.get("WORD_QA_PYTHON", "")) if os.environ.get("WORD_QA_PYTHON") else Path(os.sys.executable)
    environment = render_environment(output)
    if renderer:
        require(renderer.is_file(), f"configured render_docx.py does not exist: {renderer}")
        run_checked([str(python), str(renderer), str(path), "--output_dir", str(output), "--emit_pdf"], environment=environment)
        pdf = output / f"{path.stem}.pdf"
        pages = sorted(output.glob("page-*.png"))
        require(pdf.is_file() and pdf.stat().st_size > 1_000, "canonical renderer did not produce a non-empty PDF")
        require(pages, "canonical renderer did not produce page PNGs")
        return pdf, pages

    soffice = require_tool("soffice")
    pdftoppm = require_tool("pdftoppm")
    with tempfile.TemporaryDirectory(prefix="word-qa-profile-") as profile_directory:
        profile = Path(profile_directory)
        environment.update({"HOME": str(profile), "TMPDIR": tempfile.gettempdir()})
        run_checked([
            soffice, "--headless", f"-env:UserInstallation=file://{profile}",
            "--convert-to", "pdf", "--outdir", str(output), str(path)
        ], environment=environment)
    pdf = output / f"{path.stem}.pdf"
    require(pdf.is_file() and pdf.stat().st_size > 1_000, "LibreOffice did not produce a non-empty PDF")
    prefix = output / "page"
    run_checked([pdftoppm, "-png", "-r", "110", str(pdf), str(prefix)])
    pages = sorted(output.glob("page-*.png"))
    require(pages, "pdftoppm did not produce page PNGs")
    return pdf, pages


def verify_render(path: Path, output: Path, renderer: Path | None) -> dict[str, object]:
    pdfinfo = require_tool("pdfinfo")
    pdf, pages = render(path, output, renderer)
    info = run_checked([pdfinfo, str(pdf)]).stdout
    match = re.search(r"^Pages:\s+(\d+)$", info, re.MULTILINE)
    require(match is not None, "pdfinfo did not report a page count")
    page_count = int(match.group(1))
    # LibreOffice 24/25 在 Letter 页面上的字体度量会让同一确定性 OOXML 在
    # 第 3 页末或第 4 页初换页。页数范围 + 每页非空 + 文本锚点比写死单一
    # LibreOffice 版本的分页更能捕获截断、空白页和渲染回归。
    require(3 <= page_count <= 4, f"fixture must render to 3–4 pages, got {page_count}")
    require(len(pages) == page_count, f"PNG page count {len(pages)} does not match PDF {page_count}")
    with pdfplumber.open(pdf) as document:
        rendered_text = "\n".join(page.extract_text() or "" for page in document.pages)
    normalized_rendered_text = re.sub(r"\s+", "", rendered_text)
    for sentinel in ("科研写作智能体", "研究内容与结构", "讨论与限制", "参考文献", "脚注金标", "尾注金标"):
        require(
            sentinel in normalized_rendered_text,
            f"rendered PDF lost Chinese glyphs/text: {sentinel}; configure WORD_QA_FONT_DIRS with a redistributable CJK font directory",
        )
    page_reports = []
    for index, page in enumerate(pages, start=1):
        require(page.stat().st_size > 5_000, f"rendered page {index} is unexpectedly small")
        with Image.open(page) as image:
            rgb = image.convert("RGB")
            require(rgb.width >= 800 and rgb.height >= 1_000, f"rendered page {index} resolution is too small")
            white = Image.new("RGB", rgb.size, "white")
            difference = ImageChops.difference(rgb, white).convert("L")
            bbox = difference.point(lambda value: 255 if value > 12 else 0).getbbox()
            require(bbox is not None, f"rendered page {index} is blank")
            left, top, right, bottom = bbox
            safe_margin = 8
            require(left > safe_margin and top > safe_margin and right < rgb.width - safe_margin and bottom < rgb.height - safe_margin,
                    f"rendered page {index} has non-white pixels touching the page edge: {bbox}")
            histogram = difference.histogram()
            dark_pixels = sum(histogram[20:])
            ratio = dark_pixels / (rgb.width * rgb.height)
            require(ratio > 0.0015, f"rendered page {index} is effectively empty ({ratio:.5f})")
            page_reports.append({"page": index, "width": rgb.width, "height": rgb.height,
                                 "contentBounds": [left, top, right, bottom], "nonWhiteRatio": round(ratio, 6)})
    return {"pdfBytes": pdf.stat().st_size, "pageCount": page_count, "textExtractionPassed": True, "pages": page_reports}


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("docx", type=Path)
    parser.add_argument("--expected-sha")
    parser.add_argument("--render-dir", type=Path, required=True)
    parser.add_argument("--renderer", type=Path, default=Path(os.environ["WORD_QA_RENDERER"]) if os.environ.get("WORD_QA_RENDERER") else None)
    parser.add_argument("--report-json", type=Path)
    args = parser.parse_args()
    try:
        report = {
            "schemaVersion": 1,
            "structure": verify_structure(args.docx.resolve(), args.expected_sha),
            "render": verify_render(args.docx.resolve(), args.render_dir.resolve(), args.renderer.resolve() if args.renderer else None),
            "passed": True,
        }
    except GateFailure as error:
        print(f"WORD_ARTIFACT_GATE_FAILED: {error}", file=os.sys.stderr)
        raise SystemExit(1) from error
    serialized = json.dumps(report, ensure_ascii=False, sort_keys=True, indent=2)
    if args.report_json:
        args.report_json.parent.mkdir(parents=True, exist_ok=True)
        args.report_json.write_text(serialized + "\n", encoding="utf-8")
    print(serialized)


if __name__ == "__main__":
    main()
