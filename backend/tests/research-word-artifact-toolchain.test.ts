import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const FIXED_FIXTURE_SHA256 = "3be0e925a8526cab551a58f9aa2a6cee931fca1e0427907e61d9b078b873a096";
const fixtureDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures", "word-artifact");
const generator = join(fixtureDirectory, "generate_fixture.py");
const verifier = join(fixtureDirectory, "verify_fixture.py");

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function pythonWithWordQaDependencies(): string {
  // Codex desktop exposes a bundled document runtime; derive it from the current home
  // instead of persisting one developer's absolute path. Plain CI/甲方 environments
  // can still provide WORD_QA_PYTHON explicitly.
  const workspacePython = join(
    homedir(), ".cache", "codex-runtimes", "codex-primary-runtime", "dependencies", "python", "bin", "python3"
  );
  const candidates = [process.env.WORD_QA_PYTHON, workspacePython, "python3", "python"].filter(
    (candidate): candidate is string => Boolean(candidate?.trim()),
  );
  const failures: string[] = [];
  for (const candidate of candidates) {
    const probe = spawnSync(
      candidate,
      ["-c", "import docx, lxml, PIL, pdfplumber; print('WORD_QA_PYTHON_OK')"],
      { encoding: "utf8" },
    );
    if (!probe.error && probe.status === 0 && probe.stdout.includes("WORD_QA_PYTHON_OK")) return candidate;
    failures.push(`${candidate}: ${probe.error?.message ?? probe.stderr.trim() ?? `exit ${probe.status}`}`);
  }
  assert.fail(
    `P0-07 Word QA requires Python with python-docx, lxml, Pillow and pdfplumber. ` +
      `Set WORD_QA_PYTHON to the workspace dependency runtime. Probes: ${failures.join(" | ")}`,
  );
}

function requireExecutable(name: string): void {
  const probe = spawnSync(name, ["--help"], { encoding: "utf8" });
  assert.equal(
    probe.error?.message,
    undefined,
    `P0-07 Word QA requires ${name} on PATH; install the workspace document dependencies before running the gate`,
  );
}

function runPython(python: string, args: string[], environment: NodeJS.ProcessEnv): string {
  const result = spawnSync(python, args, {
    encoding: "utf8",
    env: environment,
    maxBuffer: 10 * 1024 * 1024,
  });
  assert.equal(
    result.status,
    0,
    `Word QA command failed: ${python} ${args.slice(0, 2).join(" ")}\n${result.stderr || result.stdout}`,
  );
  return result.stdout;
}

test("P0-07 deterministic DOCX fixture passes structural, privacy and LibreOffice render gates", async (context) => {
  assert.ok(existsSync(generator), `missing deterministic fixture generator: ${generator}`);
  assert.ok(existsSync(verifier), `missing Word artifact verifier: ${verifier}`);
  const python = pythonWithWordQaDependencies();
  for (const executable of ["soffice", "pdftoppm", "pdfinfo"]) requireExecutable(executable);

  const renderer = process.env.WORD_QA_RENDERER?.trim();
  if (renderer) assert.ok(existsSync(renderer), `configured WORD_QA_RENDERER does not exist: ${renderer}`);
  const directory = await mkdtemp(join(tmpdir(), "p0-07-word-artifact-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const first = join(directory, "gold-a.docx");
  const second = join(directory, "gold-b.docx");
  const reportPath = join(directory, "report.json");
  const renderDirectory = join(directory, "rendered");
  const systemFontDirectories = ["/System/Library/Fonts", "/System/Library/Fonts/Supplemental"]
    .filter((path) => existsSync(path));
  const environment = {
    ...process.env,
    WORD_QA_PYTHON: python,
    ...(process.env.WORD_QA_FONT_DIRS?.trim() || systemFontDirectories.length === 0
      ? {} : { WORD_QA_FONT_DIRS: systemFontDirectories.join(":") })
  };

  runPython(python, [generator, "--out", first], environment);
  runPython(python, [generator, "--out", second], environment);
  assert.equal(sha256(first), FIXED_FIXTURE_SHA256, "gold fixture SHA drifted; review and version intentional changes");
  assert.equal(sha256(second), FIXED_FIXTURE_SHA256, "second generation did not reproduce the fixed fixture SHA");
  assert.deepEqual(readFileSync(first), readFileSync(second), "fixture generation is not byte-for-byte deterministic");

  const verifyArguments = [
    verifier,
    first,
    "--expected-sha",
    FIXED_FIXTURE_SHA256,
    "--render-dir",
    renderDirectory,
    "--report-json",
    reportPath,
  ];
  if (renderer) verifyArguments.push("--renderer", renderer);
  runPython(python, verifyArguments, environment);

  const report = JSON.parse(readFileSync(reportPath, "utf8")) as {
    passed: boolean;
    structure: Record<string, unknown>;
    render: { pageCount: number; textExtractionPassed: boolean; pages: Array<{ nonWhiteRatio: number }> };
  };
  assert.equal(report.passed, true);
  assert.equal(report.structure.sha256, FIXED_FIXTURE_SHA256);
  assert.equal(report.structure.privacyMetadataClean, true);
  assert.equal(report.structure.footnoteCount, 1);
  assert.equal(report.structure.endnoteCount, 1);
  assert.ok(report.render.pageCount >= 3 && report.render.pageCount <= 4);
  assert.equal(report.render.textExtractionPassed, true);
  assert.equal(report.render.pages.length, report.render.pageCount);
  assert.ok(report.render.pages.every((page) => page.nonWhiteRatio > 0.0015));
});
