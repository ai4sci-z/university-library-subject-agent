#!/usr/bin/env python3
"""Regenerate the synthetic encrypted PDF fixtures; not used by the test suite."""

import argparse
import hashlib
from pathlib import Path

from pypdf import PdfReader, PdfWriter
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject


def generate(destination: Path) -> None:
    destination.mkdir(parents=True, exist_ok=True)
    for filename, password in [
        ("research-pdf-password.pdf", "fixture-user-password"),
        ("research-pdf-empty-password.pdf", ""),
    ]:
        writer = PdfWriter()
        page = writer.add_blank_page(width=612, height=792)
        font = DictionaryObject({
            NameObject("/Type"): NameObject("/Font"),
            NameObject("/Subtype"): NameObject("/Type1"),
            NameObject("/BaseFont"): NameObject("/Helvetica"),
        })
        page[NameObject("/Resources")] = DictionaryObject({
            NameObject("/Font"): DictionaryObject({NameObject("/F1"): writer._add_object(font)})
        })
        content = DecodedStreamObject()
        content.set_data(b"BT /F1 12 Tf 72 720 Td (Harmless encrypted PDF fixture) Tj ET")
        page[NameObject("/Contents")] = writer._add_object(content)
        writer.encrypt(password, owner_password="fixture-owner-password", algorithm="AES-256")
        path = destination / filename
        writer.write(path)

        reader = PdfReader(path, password=password)
        assert reader.is_encrypted
        assert reader.pages[0].extract_text() == "Harmless encrypted PDF fixture"
        print(f"{hashlib.sha256(path.read_bytes()).hexdigest()}  {filename}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output-dir", type=Path, default=Path(__file__).resolve().parent)
    generate(parser.parse_args().output_dir)
