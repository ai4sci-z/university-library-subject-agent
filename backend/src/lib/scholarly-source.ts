import { createHash } from "node:crypto";

export const CROSSREF_PARSER_VERSION = "crossref-metadata.v1";
export const CROSSREF_METADATA_LICENSE = "Crossref metadata; field-level third-party rights may apply";

export interface ScholarlyAuthor {
  name: string;
  orcid: string | null;
  affiliations: string[];
}

export interface ScholarlySourceRecord {
  provider: "crossref";
  externalId: string;
  canonicalType: "doi";
  canonicalKey: string;
  doi: string;
  title: string;
  sourceType: string;
  url: string;
  authors: ScholarlyAuthor[];
  publicationYear: number | null;
  license: string | null;
  metadata: {
    containerTitle: string | null;
    publisher: string | null;
    subjects: string[];
    citationCount: number | null;
  };
  snapshot: {
    provider: "crossref";
    sourceUrl: string;
    license: string;
    parserVersion: string;
    contentHash: string;
    payload: Record<string, unknown>;
  };
}

type CrossrefWork = {
  DOI?: unknown;
  URL?: unknown;
  title?: unknown;
  type?: unknown;
  author?: unknown;
  published?: unknown;
  "published-print"?: unknown;
  "published-online"?: unknown;
  "container-title"?: unknown;
  publisher?: unknown;
  subject?: unknown;
  license?: unknown;
  "is-referenced-by-count"?: unknown;
};

function stringValue(value: unknown, max = 500): string | null {
  if (typeof value !== "string") return null;
  const clean = value.replace(/\s+/g, " ").trim();
  return clean ? clean.slice(0, max) : null;
}

function stringList(value: unknown, maxItems = 20, maxLength = 255): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => stringValue(item, maxLength)).filter((item): item is string => Boolean(item)).slice(0, maxItems);
}

export function normalizeDoi(input: string) {
  const decoded = (() => {
    try { return decodeURIComponent(input); } catch { return input; }
  })();
  const normalized = decoded.trim().replace(/^doi:\s*/i, "").replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "").replace(/[\s.,;]+$/g, "").toLowerCase();
  if (!/^10\.\d{4,9}\/\S+$/.test(normalized) || normalized.length > 191) {
    throw new Error("DOI 格式无效");
  }
  return normalized;
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, entry]) => [key, stableValue(entry)]));
  }
  return value;
}

export function stableJson(value: unknown) {
  return JSON.stringify(stableValue(value));
}

export function contentHash(value: unknown) {
  return createHash("sha256").update(stableJson(value)).digest("hex");
}

function publicationYear(work: CrossrefWork) {
  for (const key of ["published", "published-print", "published-online"] as const) {
    const parts = (work[key] as { "date-parts"?: unknown } | undefined)?.["date-parts"];
    const year = Array.isArray(parts) && Array.isArray(parts[0]) ? Number(parts[0][0]) : NaN;
    if (Number.isInteger(year) && year >= 1000 && year <= 3000) return year;
  }
  return null;
}

function authors(work: CrossrefWork): ScholarlyAuthor[] {
  if (!Array.isArray(work.author)) return [];
  return work.author.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const row = entry as Record<string, unknown>;
    const given = stringValue(row.given, 120);
    const family = stringValue(row.family, 120);
    const literal = stringValue(row.name, 240);
    const name = [given, family].filter(Boolean).join(" ").trim() || literal;
    if (!name) return [];
    const affiliations = Array.isArray(row.affiliation)
      ? row.affiliation.flatMap((item) => item && typeof item === "object" ? [stringValue((item as Record<string, unknown>).name, 240)].filter((value): value is string => Boolean(value)) : [])
      : [];
    const rawOrcid = stringValue(row.ORCID, 80);
    const orcid = rawOrcid?.replace(/^https?:\/\/orcid\.org\//i, "") ?? null;
    return [{ name, orcid, affiliations }];
  }).slice(0, 100);
}

export function normalizeCrossrefWork(raw: unknown, requestedDoi?: string): ScholarlySourceRecord {
  if (!raw || typeof raw !== "object") throw new Error("Crossref 返回不是对象");
  const work = raw as CrossrefWork;
  const doi = normalizeDoi(stringValue(work.DOI, 191) ?? requestedDoi ?? "");
  const title = stringList(work.title, 1, 500)[0];
  if (!title) throw new Error("Crossref 记录缺少题名");
  const sourceUrl = `https://api.crossref.org/works/${encodeURIComponent(doi)}`;
  const link = stringValue(work.URL, 500) ?? `https://doi.org/${doi}`;
  const authorRows = authors(work);
  const containerTitle = stringList(work["container-title"], 1, 255)[0] ?? null;
  const publisher = stringValue(work.publisher, 255);
  const subjects = stringList(work.subject, 20, 120);
  const citationCount = Number.isFinite(Number(work["is-referenced-by-count"])) ? Number(work["is-referenced-by-count"]) : null;
  const licenses = Array.isArray(work.license)
    ? work.license.flatMap((item) => item && typeof item === "object" ? [stringValue((item as Record<string, unknown>).URL, 500)].filter((value): value is string => Boolean(value)) : [])
    : [];
  const payload = {
    DOI: doi,
    URL: link,
    title: [title],
    type: stringValue(work.type, 80),
    author: authorRows,
    publicationYear: publicationYear(work),
    containerTitle,
    publisher,
    subjects,
    licenses,
    citationCount
  };
  return {
    provider: "crossref",
    externalId: doi,
    canonicalType: "doi",
    canonicalKey: `doi:${doi}`,
    doi,
    title,
    sourceType: stringValue(work.type, 40) ?? "article",
    url: link,
    authors: authorRows,
    publicationYear: publicationYear(work),
    license: licenses[0] ?? null,
    metadata: { containerTitle, publisher, subjects, citationCount },
    snapshot: {
      provider: "crossref",
      sourceUrl,
      license: CROSSREF_METADATA_LICENSE,
      parserVersion: CROSSREF_PARSER_VERSION,
      contentHash: contentHash(payload),
      payload
    }
  };
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

function retryDelay(attempt: number, retryAfter: string | null) {
  const seconds = retryAfter === null ? NaN : Number(retryAfter);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(30_000, seconds * 1000);
  return Math.min(8_000, 400 * (2 ** attempt)) + Math.floor(Math.random() * 250);
}

export async function fetchCrossrefWork(doiInput: string, options: {
  fetchImpl?: FetchLike;
  retries?: number;
  timeoutMs?: number;
  sleep?: (milliseconds: number) => Promise<void>;
} = {}) {
  const doi = normalizeDoi(doiInput);
  const contact = process.env.CROSSREF_CONTACT_EMAIL?.trim();
  const endpoint = new URL(`https://api.crossref.org/works/${encodeURIComponent(doi)}`);
  if (contact) endpoint.searchParams.set("mailto", contact);
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? ((milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  const retries = options.retries ?? 3;
  for (let attempt = 0; attempt < retries; attempt += 1) {
    let response: Response;
    try {
      response = await fetchImpl(endpoint, {
        headers: { "user-agent": `university-library-subject-agent/1.0${contact ? ` (mailto:${contact})` : ""}` },
        signal: AbortSignal.timeout(options.timeoutMs ?? 10_000)
      });
    } catch (error) {
      if (attempt + 1 >= retries) throw new Error(`Crossref 网络请求失败：${error instanceof Error ? error.message : "未知错误"}`);
      await sleep(retryDelay(attempt, null));
      continue;
    }
    if (response.ok) {
      const body = await response.json() as { message?: unknown };
      return normalizeCrossrefWork(body.message, doi);
    }
    if (response.status === 404) throw new Error("Crossref 未找到该 DOI");
    if (response.status !== 429 && response.status < 500) throw new Error(`Crossref 请求失败（HTTP ${response.status}）`);
    if (attempt + 1 >= retries) throw new Error(`Crossref 暂时不可用（HTTP ${response.status}）`);
    await sleep(retryDelay(attempt, response.headers.get("retry-after")));
  }
  throw new Error("Crossref 暂时不可用");
}
