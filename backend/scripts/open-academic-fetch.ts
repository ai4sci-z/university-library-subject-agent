import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  OPEN_ACADEMIC_SUBJECTS,
  OpenAlexClient,
  writeOpenAcademicSnapshot,
  type OpenAcademicSubjectConfig
} from "../src/lib/open-academic.ts";

export interface OpenAcademicFetchArguments {
  outputRoot: string;
  subjectSlugs: string[];
  maxPages: number;
  perPage: number;
  apiKey?: string;
  mailto?: string;
  minIntervalMs?: number;
  timeoutMs?: number;
  maxAttempts?: number;
  help: boolean;
}

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const defaultOutputRoot = resolve(scriptDirectory, "../eval-results/open-academic");

function positiveInteger(raw: string, option: string, maximum: number): number {
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new Error(`${option} must be an integer from 1 to ${maximum}`);
  }
  return value;
}

function nonNegativeNumber(raw: string, option: string): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) throw new Error(`${option} must be a non-negative number`);
  return value;
}

function requiredValue(argv: string[], index: number, option: string): string {
  const value = argv[index + 1]?.trim();
  if (!value || value.startsWith("--")) throw new Error(`${option} requires a value`);
  return value;
}

export function parseOpenAcademicFetchArgs(
  argv: string[],
  environment: NodeJS.ProcessEnv = process.env
): OpenAcademicFetchArguments {
  const parsed: OpenAcademicFetchArguments = {
    outputRoot: defaultOutputRoot,
    subjectSlugs: OPEN_ACADEMIC_SUBJECTS.map((subject) => subject.slug),
    maxPages: 1,
    perPage: 100,
    apiKey: environment.OPENALEX_API_KEY?.trim() || undefined,
    mailto: environment.OPENALEX_MAILTO?.trim() || undefined,
    minIntervalMs: environment.OPENALEX_MIN_INTERVAL_MS
      ? nonNegativeNumber(environment.OPENALEX_MIN_INTERVAL_MS, "OPENALEX_MIN_INTERVAL_MS")
      : undefined,
    timeoutMs: environment.OPENALEX_TIMEOUT_MS
      ? positiveInteger(environment.OPENALEX_TIMEOUT_MS, "OPENALEX_TIMEOUT_MS", 300_000)
      : undefined,
    maxAttempts: environment.OPENALEX_MAX_ATTEMPTS
      ? positiveInteger(environment.OPENALEX_MAX_ATTEMPTS, "OPENALEX_MAX_ATTEMPTS", 10)
      : undefined,
    help: false
  };

  for (let index = 0; index < argv.length; index += 1) {
    const option = argv[index];
    if (option === "--help" || option === "-h") {
      parsed.help = true;
      continue;
    }
    const value = requiredValue(argv, index, option ?? "argument");
    index += 1;
    switch (option) {
      case "--out": parsed.outputRoot = resolve(value); break;
      case "--subject": parsed.subjectSlugs = value.split(",").map((item) => item.trim()).filter(Boolean); break;
      case "--max-pages": parsed.maxPages = positiveInteger(value, option, 10_000); break;
      case "--per-page": parsed.perPage = positiveInteger(value, option, 100); break;
      case "--api-key": parsed.apiKey = value; break;
      case "--mailto": parsed.mailto = value; break;
      case "--min-interval-ms": parsed.minIntervalMs = nonNegativeNumber(value, option); break;
      case "--timeout-ms": parsed.timeoutMs = positiveInteger(value, option, 300_000); break;
      case "--max-attempts": parsed.maxAttempts = positiveInteger(value, option, 10); break;
      default: throw new Error(`Unknown option: ${option}`);
    }
  }

  if (!parsed.subjectSlugs.length) throw new Error("--subject must contain at least one subject slug");
  const configured = new Set(OPEN_ACADEMIC_SUBJECTS.map((subject) => subject.slug));
  const unknown = parsed.subjectSlugs.filter((slug) => !configured.has(slug));
  if (unknown.length) throw new Error(`Unknown subject slug(s): ${unknown.join(", ")}`);
  parsed.subjectSlugs = [...new Set(parsed.subjectSlugs)].sort();
  if (!parsed.apiKey && !parsed.mailto && !parsed.help) {
    throw new Error("Set OPENALEX_API_KEY (preferred) or OPENALEX_MAILTO before fetching");
  }
  return parsed;
}

function selectedSubjects(slugs: string[]): OpenAcademicSubjectConfig[] {
  const wanted = new Set(slugs);
  return OPEN_ACADEMIC_SUBJECTS.filter((subject) => wanted.has(subject.slug));
}

export async function runOpenAcademicFetch(args: OpenAcademicFetchArguments): Promise<string[]> {
  const client = new OpenAlexClient({
    apiKey: args.apiKey,
    mailto: args.mailto,
    minIntervalMs: args.minIntervalMs,
    timeoutMs: args.timeoutMs,
    maxAttempts: args.maxAttempts
  });
  const files: string[] = [];
  for (const subject of selectedSubjects(args.subjectSlugs)) {
    let cursor = "*";
    for (let pageNumber = 1; pageNumber <= args.maxPages; pageNumber += 1) {
      const snapshot = await client.fetchPage(subject, cursor, args.perPage);
      const file = writeOpenAcademicSnapshot(args.outputRoot, snapshot, pageNumber);
      files.push(file);
      process.stdout.write(`${JSON.stringify({
        subject: subject.subject,
        pageNumber,
        records: snapshot.records.length,
        snapshotId: snapshot.snapshotId,
        file
      })}\n`);
      if (!snapshot.response.nextCursor || snapshot.response.nextCursor === cursor || snapshot.validation.receivedRecords === 0) break;
      cursor = snapshot.response.nextCursor;
    }
  }
  return files;
}

function usage(): string {
  return [
    "Fetch OpenAlex metadata-only, content-addressed snapshots.",
    "",
    "Usage: tsx scripts/open-academic-fetch.ts [options]",
    "  --subject philosophy,economics   comma-separated slugs; defaults to all 13",
    "  --max-pages 1                    bounded pages per subject (default: 1)",
    "  --per-page 100                   records per page (1-100)",
    "  --out PATH                       output root",
    "  --api-key KEY                    overrides OPENALEX_API_KEY",
    "  --mailto EMAIL                   polite fallback when no API key is set",
    "  --min-interval-ms 250            delay between requests",
    "  --timeout-ms 20000               per-request timeout",
    "  --max-attempts 4                 total attempts for 429/5xx/network failures"
  ].join("\n");
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : undefined;
if (invokedPath === import.meta.url) {
  try {
    const args = parseOpenAcademicFetchArgs(process.argv.slice(2));
    if (args.help) process.stdout.write(`${usage()}\n`);
    else await runOpenAcademicFetch(args);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
