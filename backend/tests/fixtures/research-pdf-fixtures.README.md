# Encrypted Research PDF Fixtures

These two 1,501-byte PDFs were authored for this repository, not downloaded or
derived from user documents. They contain one 612 x 792 point page with Helvetica
text: `Harmless encrypted PDF fixture`. They contain no scripts, attachments,
external resources, or private data. Both use the PDF Standard security handler,
AES-256 (revision 6).

| File | Public User Password | Public Owner Password | SHA256 of Checked-In Bytes |
| --- | --- | --- | --- |
| `research-pdf-password.pdf` | `fixture-user-password` | `fixture-owner-password` | `d1a5652169779f41429ce228b8fd97fafc3a717429182dd12c554b8b73fe5b7f` |
| `research-pdf-empty-password.pdf` | Empty string (`""`) | `fixture-owner-password` | `1149534e34c45e34a1f68d94f1785724465ab2229e90a28c51459d778f8c6863` |

All passwords above are intentional public test constants, not credentials.
The empty-user-password PDF opens without a prompt but is still encrypted and
must be rejected by the ingestion policy.

## Regeneration

The portable generator is `generate-research-pdf-fixtures.py` in this directory.
It records the same generation procedure used for the original binaries and
validates the generated page text and encryption. Generation was verified with
Python 3.12, `pypdf==6.10.0`, and `cryptography==50.0.1`. The private pypdf
`_add_object` helper is used only by this version-pinned fixture generator.

From the repository root, in an optional dedicated Python environment:

```sh
python3 -m venv /tmp/research-pdf-fixture-venv
/tmp/research-pdf-fixture-venv/bin/python -m pip install pypdf==6.10.0 cryptography==50.0.1
/tmp/research-pdf-fixture-venv/bin/python backend/tests/fixtures/generate-research-pdf-fixtures.py --output-dir /tmp/research-pdf-fixture-output
```

These paths are newly created examples, not dependencies on any existing local
or temporary file. The script defaults to its own directory when `--output-dir`
is omitted, overwriting the two fixture PDFs there.

AES-256 generates fresh keys, salts, and initialization vectors on each run.
Regeneration reproduces the content and encryption cases, not byte-identical
files. The generator prints the new SHA256 values; update the table above when
intentionally replacing the checked-in binaries. Do not replace secure randomness
with fixed entropy merely to preserve the hashes.

## Tests

Normal tests load the checked-in PDFs using Node.js and the existing PDF.js
dependency. They do not run Python, install packages, or use the network:

```sh
node --import tsx --test backend/tests/research-ingestion-parser.test.ts
shasum -a 256 backend/tests/fixtures/research-pdf-password.pdf backend/tests/fixtures/research-pdf-empty-password.pdf
```

The parser test independently opens each file with its public user password,
checks `EncryptFilterName === "Standard"`, and verifies the expected page text.
It then requires the production parser to reject the file as `encrypted_pdf`.
It also derives an in-memory variant using `/Encr#79pt` in the trailer. That
variant preserves xref offsets and demonstrates that rejection uses the parsed
encryption dictionary rather than a raw `/Encrypt` substring.
