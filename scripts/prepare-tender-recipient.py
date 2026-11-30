"""Build recipient response documents from the unchanged 0915 specification."""

import argparse
import csv
import hashlib
import json
import re
import shutil
from pathlib import Path

from docx import Document
from docx.oxml.ns import qn
from docx.shared import Cm, Pt, RGBColor


def clauses_from(source):
    clauses = {}
    current = None
    for paragraph in Document(source).element.body.iter(qn("w:p")):
        text = "".join(paragraph.xpath(".//w:t/text()"))
        header = re.match(r"^([23]\.\d+)\s+((?:SW|HW)-\d{2})\s+(.+)", text)
        if header:
            section, code, title = header.groups()
            if code in clauses:
                raise ValueError(f"Duplicate clause: {code}")
            current = {"section": section, "code": code, "title": title, "parts": []}
            clauses[code] = current
        elif current and re.match(rf"^{re.escape(current['section'])}\.[123]\s", text):
            current["parts"].append(text)
            if len(current["parts"]) == 3:
                current = None
    expected = {f"SW-{n:02}" for n in range(1, 26)} | {f"HW-{n:02}" for n in range(1, 9)}
    if set(clauses) != expected or any(len(x["parts"]) != 3 for x in clauses.values()):
        raise ValueError("Expected 33 complete technical clauses")
    return clauses


def document():
    doc = Document()
    section = doc.sections[0]
    section.page_width, section.page_height = Cm(21), Cm(29.7)
    section.top_margin = section.bottom_margin = Cm(1.8)
    section.left_margin = section.right_margin = Cm(2)
    for name, size in [("Normal", 10.5), ("Title", 18), ("Subtitle", 12), ("Heading 1", 12)]:
        style = doc.styles[name]
        style.font.name = "Songti SC"
        style.font.size = Pt(size)
        style.font.color.rgb = RGBColor(0, 0, 0)
        fonts = style.element.get_or_add_rPr().rFonts
        for key in list(fonts.attrib):
            if "theme" in key.lower():
                del fonts.attrib[key]
        fonts.set(qn("w:eastAsia"), "Songti SC")
        for border in style.element.xpath(".//w:pBdr"):
            border.getparent().remove(border)
        style.paragraph_format.space_after = Pt(5)
        style.paragraph_format.line_spacing = 1.12
    doc.styles["Heading 1"].paragraph_format.space_before = Pt(8)
    doc.core_properties.author = ""
    doc.core_properties.last_modified_by = ""
    doc.core_properties.comments = ""
    return doc


def fill_document(doc, item, notes, attachments):
    code = item["code"]
    title = re.sub(r"（[★▲]+）", "", item["title"])
    doc.add_paragraph(f"{code.replace('-', ' ')} {title}", "Title")
    doc.add_paragraph("响应证明材料", "Subtitle")
    doc.add_paragraph("本文件按0915采购需求说明本项技术响应、证明范围和附件位置，供编制技术应答文件使用。")
    doc.add_paragraph("采购要求", "Heading 1")
    doc.add_paragraph(item["parts"][0])
    doc.add_paragraph("响应证明材料要求", "Heading 1")
    doc.add_paragraph(item["parts"][1])
    doc.add_paragraph("技术响应", "Heading 1")
    doc.add_paragraph(notes[0])
    doc.add_paragraph(notes[1])
    doc.add_paragraph("附件与使用说明", "Heading 1")
    if attachments:
        names = [x["path"] for x in attachments]
        doc.add_paragraph("本项目录附件：" + "；".join(names[:5]) + ("。其余附件见附件索引.csv。" if len(names) > 5 else "。"))
    else:
        doc.add_paragraph("接口目录、字段字典、格式清单及测试摘要见包内 support 目录；具体配置在部署交接时填写。")
    if code.startswith("SW"):
        doc.add_paragraph("既有截图和样例用于说明功能与字段。最新浏览器实测记录见 support/browser-compatibility；各材料的来源与日期见附件索引.csv。技术承诺、偏离结论和签章由投标主体定稿。")
    else:
        doc.add_paragraph("请由设备供应方填写品牌型号、实配参数、资料出处和页码，附制造商资料；本说明及回填表不代替制造商证明。")
    doc.add_paragraph("核验与验收方式", "Heading 1")
    doc.add_paragraph(item["parts"][2])


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--materials", type=Path, required=True)
    parser.add_argument("--notes", type=Path, required=True)
    parser.add_argument("--commit", required=True)
    parser.add_argument("--preview", type=Path)
    args = parser.parse_args()
    clauses = clauses_from(args.source)
    notes = json.loads(args.notes.read_text())
    instructions = {
        "SW-05": "创建手动和定时图谱任务，分别查看执行状态、开始结束、处理数量和失败原因；对失败任务重试并核对历史记录。任务租约到期后由工作进程恢复处理。",
        "SW-08": "配置服务端embedding地址、模型和维度，导入语料并启动批量索引，再新增语料触发增量索引；核对索引状态、数量、失败原因和来源。更换模型或维度时重建对应空间，避免混用向量。",
        "SW-09": "准备同义表达与自然语言问题，指定有权限的项目及语料库，核对匹配片段、来源与实际模式；使用已有片段发起相似片段查询。关键词回退单独记录，不记为语义检索通过。",
        "SW-13": "先确认服务器、网络、数据规模、测试持续时间及脚本版本。使用80个独立登录会话按检索、筛选、标注、基础统计流程持续请求，记录各接口请求数、成功率、延迟、错误和CPU/内存/连接使用情况；成功率应不低于95%，核对无服务中断和数据错乱。批量导出和索引重建单独观察，不计普通交互响应时长。脚本位于源码包backend/scripts，执行方式见源码包测试说明。",
        "SW-15": "执行导入、标准化、索引、更新、检索和导出，按账号、时间及操作类型核对审计字段并导出。检查AUDIT_RETENTION_DAYS不少于180；备份保留天数与审计保留期限分别配置。",
        "SW-19": "备份采用数据库、对象和受控配置组成的manifest批次及SHA256校验。定时周期及保留天数由运维配置。恢复前先执行restore.sh的--verify-only，再在独立空数据库与空对象卷执行--restore，按说明恢复配置并启动应用和worker；核对登录、记录数、对象校验及检索，必要时重建索引。记录批次、版本、开始结束、结果及异常；含密钥配置的备份不得放入公开材料。具体容器命令见源码包部署与运维手册。",
        "SW-20": "代表性接口包括resources.list、resources.export及管理员audit.list/audit.export。query使用GET，mutation使用POST，认证会话按接口权限提供。校园认证对接需确认协议、校内唯一标识、回调地址、授权范围及角色映射；现有OAuth授权码/state/PKCE能力按学校规范适配，不默认宣称任意CAS/SAML即插即用。浏览器版本和实际结果见support/browser-compatibility。",
        "SW-25": "管理员runtimeExport.dispatch默认dryRun=true，生成标准请求信封；真实发送读取服务端RUNTIME_INTEGRATION_TARGET_URL、RUNTIME_INTEGRATION_AUTH_TOKEN和RUNTIME_INTEGRATION_FIELD_MAP_JSON，不接受浏览器任意目标地址。先固定四类对象的字段和权限，再验证映射、认证成功/失败、幂等、超时与错误处理。科研正文从项目成员授权的文稿出口提供，管理接口不绕过项目权限。学校接口具备后保存脱敏请求/响应、计数与联调记录。",
    }
    combined = document() if args.preview else None
    index = []
    for code, item in clauses.items():
        folders = list(args.materials.glob(f"*_{code}_*"))
        if len(folders) != 1:
            raise ValueError(f"Expected one folder: {code}")
        folder = folders[0]
        response = notes.get(code, [
            "设备品牌、型号和实际配置由设备供应方填写，并逐项对照本条采购参数提交制造商资料、配置清单和页码。",
            "采购要求中的数值为选型下限，不代表已供货或已现场核验。安装后按本条方式记录实配结果、序列号及核验人员。",
        ])
        # Old narrative documents described earlier implementations. Keep factual
        # attachments and regenerate prose against the final specification.
        for old in folder.glob("technical/*.md"):
            detail = instructions.get(code, "字段和格式以同目录结构化附件及交付源码接口定义为准。")
            old.write_text(f"# {old.stem}\n\n{response[0]}\n\n{response[1]}\n\n## 实施与核验\n\n{detail}\n\n接口目录、字段字典和测试记录见包内 support 目录；部署操作见源码交付包 docs/delivery。\n")
        for old in folder.glob("*.tap"):
            old.unlink()
        if code.startswith("HW"):
            (folder / "厂家原始材料待补.txt").write_text("由设备供应方提供本项实配参数、制造商公开资料及出处页码。填写厂家材料回填表.csv，随正式应答文件提交。\n")
        attachments = []
        for file in sorted(folder.rglob("*")):
            is_note = file.suffix == ".md" and file.parent.name == "technical"
            if not file.is_file() or file.suffix == ".docx" or (file.suffix == ".md" and not is_note) or file.name == "附件索引.csv":
                continue
            attachments.append({
                "path": file.relative_to(folder).as_posix(),
                "type": "配置或实施说明" if is_note else ("厂家填写表" if code.startswith("HW") else "既有截图或技术样例"),
                "capturedAt": "随交付版本编制" if is_note else "原附件未单独记录；不视为本次实测",
                "sourceCommit": args.commit,
                "sha256": hashlib.sha256(file.read_bytes()).hexdigest(),
            })
        with (folder / "附件索引.csv").open("w", encoding="utf-8-sig", newline="") as stream:
            writer = csv.DictWriter(stream, fieldnames=["path", "type", "capturedAt", "sourceCommit", "sha256"])
            writer.writeheader()
            writer.writerows(attachments)
        links = "\n".join(f"- [{x['path']}]({x['path']})" for x in attachments)
        (folder / "00_原条款与材料清单.md").write_text(
            f"# {item['section']} {code} {item['title']}\n\n"
            "原文依据：学科学术资源引擎需求0915.docx。本文件逐字保留三项条款。\n\n"
            + "\n\n".join(item["parts"])
            + f"\n\n## 附件\n\n{links or '参见包内 support 技术材料。'}\n\n"
            "附件来源、日期说明和校验值见附件索引.csv。最新测试记录单列于 support/browser-compatibility。\n"
        )
        (folder / "01_当前实现与补证状态.md").write_text(
            f"# {code} 技术响应说明\n\n## 实现与配置\n\n{response[0]}\n\n"
            f"## 适用范围\n\n{response[1]}\n\n"
            "## 材料使用\n\n本项Word可整合到正式技术应答文件。历史截图说明功能外观和样例字段，"
            "不替代本次测试或现场记录；厂家资料、目标地址和签章按实际供应与联调情况填写。\n"
        )
        doc = document()
        fill_document(doc, item, response, attachments)
        doc.save(folder / f"{code}_响应证明材料.docx")
        if combined:
            if index:
                combined.add_page_break()
            fill_document(combined, item, response, attachments)
        index.append([code, item["title"], folder.name, f"{folder.name}/{code}_响应证明材料.docx"])
    with (args.materials / "逐项目录.csv").open("w", encoding="utf-8-sig", newline="") as stream:
        writer = csv.writer(stream)
        writer.writerow(["编号", "标题", "目录", "响应文件"])
        writer.writerows(index)
    general = args.materials / "00_总说明与确认文件"
    shutil.rmtree(general, ignore_errors=True)
    general.mkdir()
    shutil.copy2(args.source, general / args.source.name)
    (general / "正式应答编排说明.md").write_text(
        "# 正式应答编排说明\n\n逐项技术响应以0915原件第五部分为依据，原件保持不变。"
        "定稿时需同步核对原件其他章节和评分表：其中元数据、语义检索、分类以及运行过程数据导出等表述可能仍沿用早期范围，"
        "应由采购文件编制方统一，避免与第五部分冲突。\n\n"
        "SW-20已有五种浏览器或内核的一版实测记录，未覆盖正式Safari及各浏览器近两个主要版本。"
        "硬件制造商资料、正式技术偏离结论、承诺及签章由投标主体填写；目标环境配置和联调记录在实施时形成。\n"
    )
    if combined:
        combined.save(args.preview)
    print(json.dumps({"software": 25, "hardware": 8, "sourceSha256": hashlib.sha256(args.source.read_bytes()).hexdigest()}))


if __name__ == "__main__":
    main()
