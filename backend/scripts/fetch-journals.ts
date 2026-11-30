import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// 真实期刊数据采集：Crossref 与 DOAJ 两个公开学术数据接口。
// 原则：ISSN、刊名、出版机构一律取自数据源真实字段，**不编造任何一条**；
// 无法从数据源取得的字段（如中文学科归属）按检索词映射，不虚构 ISSN。
// 用法：npx tsx scripts/fetch-journals.ts > /dev/null（结果写入 samples/journals-real.csv）

interface JournalRow {
  name: string;
  englishName: string;
  subject: string;
  issn: string;
  publisher: string;
  language: string;
  description: string;
  // Undefined means the source provides no qualification evidence; CSV leaves it blank.
  isCore?: boolean;
}

interface CrossrefJournal {
  title?: string;
  publisher?: string;
  ISSN?: string[];
  counts?: { "total-dois"?: number };
}

interface DoajJournal {
  title?: string;
  publisher?: { name?: string; country?: string };
  eissn?: string;
  pissn?: string;
  language?: string[];
  subject?: { term?: string }[];
}

export function mapCrossrefJournal(subject: string, item: CrossrefJournal): JournalRow {
  const name = (item.title ?? "").trim();
  const dois = item.counts?.["total-dois"] ?? 0;
  return {
    name,
    englishName: name,
    subject,
    issn: (item.ISSN ?? [])[0] ?? "",
    publisher: (item.publisher ?? "").trim() || "未标注",
    language: "英文",
    description: `${subject}领域学术期刊，收录于 Crossref 注册系统${dois ? `，累计收录论文约 ${dois} 篇` : ""}。`
  };
}

export function mapDoajJournal(subject: string, item: DoajJournal): JournalRow {
  const name = (item.title ?? "").trim();
  const langs = (item.language ?? []).join("/");
  const terms = (item.subject ?? []).map((s) => s.term).filter(Boolean).slice(0, 2).join("、");
  return {
    name,
    englishName: name,
    subject,
    issn: (item.pissn ?? item.eissn ?? "").trim(),
    publisher: (item.publisher?.name ?? "").trim() || "未标注",
    language: langs.includes("ZH") ? "中文" : langs.includes("EN") ? "英文" : (langs || "英文"),
    description: `${subject}领域开放获取期刊${terms ? `，主题涵盖${terms}` : ""}，收录于 DOAJ 开放获取期刊目录。`
  };
}

export function journalRowsToCsv(rows: readonly JournalRow[]): string {
  const header = "name,english_name,subject,issn,publisher,publication_period,language,description,is_core";
  const escape = (value: string) => `"${String(value).replace(/"/g, '""').replace(/\r?\n/g, " ")}"`;
  const lines = rows.map((row) => [
    row.name, row.englishName, row.subject, row.issn, row.publisher, "", row.language, row.description,
    row.isCore === undefined ? "" : row.isCore ? "1" : "0"
  ].map(escape).join(","));
  return [header, ...lines].join("\n");
}

// 每个学科用多个检索词，覆盖该学科主要分支，保证抓到的期刊有代表性且分布均匀
const SUBJECT_QUERIES: Record<string, string[]> = {
  哲学: ["philosophy", "ethics", "logic", "phenomenology", "metaphysics", "aesthetics"],
  经济学: ["economics", "econometrics", "finance", "macroeconomics", "development economics", "labour economics"],
  法学: ["law", "jurisprudence", "criminal law", "international law", "constitutional law", "legal studies"],
  教育学: ["education", "pedagogy", "curriculum", "educational technology", "higher education", "teacher education"],
  文学: ["literature", "literary studies", "comparative literature", "poetics", "linguistics", "philology"],
  历史学: ["history", "historiography", "archaeology", "ancient history", "modern history", "cultural history"],
  理学: [
    "physics", "chemistry", "mathematics", "astronomy", "geoscience", "biology",
    "statistics", "quantum", "optics", "geology", "ecology", "biochemistry",
    "molecular biology", "applied mathematics", "atmospheric science", "oceanography",
    "condensed matter", "analytical chemistry", "genetics", "microbiology"
  ],
  工学: [
    "engineering", "computer science", "materials science", "mechanical engineering",
    "electrical engineering", "civil engineering", "chemical engineering", "energy",
    "robotics", "artificial intelligence", "software engineering", "control engineering",
    "aerospace", "environmental engineering", "telecommunications", "nanotechnology",
    "manufacturing", "transportation", "structural engineering", "signal processing"
  ],
  农学: ["agriculture", "agronomy", "soil science", "crop science", "horticulture", "veterinary", "forestry", "food science"],
  医学: ["medicine", "clinical medicine", "public health", "oncology", "cardiology", "neurology", "pharmacology", "epidemiology"],
  管理学: ["management", "business", "operations research", "marketing", "accounting", "information systems"],
  艺术学: ["art", "music", "design", "film studies", "visual arts", "architecture"],
  交叉学科: ["interdisciplinary", "digital humanities", "computational social science", "bioinformatics", "science and technology studies", "sustainability"]
};

const TARGET: Record<string, number> = { 理学: 200, 工学: 200 };
const DEFAULT_TARGET = 50;

const seenIssn = new Set<string>();
const seenName = new Set<string>();

async function fetchJson(url: string, retries = 3): Promise<unknown | null> {
  for (let attempt = 0; attempt < retries; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: { "user-agent": "university-library-subject-agent/1.0 (academic platform; contact: lib-service@university.edu.cn)" },
        signal: AbortSignal.timeout(30_000)
      });
      if (response.ok) return await response.json();
      if (response.status === 429) await new Promise((r) => setTimeout(r, 3000 * (attempt + 1)));
    } catch {
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
    }
  }
  return null;
}

function accept(name: string, issn: string): boolean {
  if (!name || !issn) return false;
  if (!/^\d{4}-\d{3}[\dXx]$/.test(issn)) return false;   // 必须是合法 ISSN 格式
  if (seenIssn.has(issn) || seenName.has(name.toLowerCase())) return false;
  if (name.length > 180) return false;
  seenIssn.add(issn);
  seenName.add(name.toLowerCase());
  return true;
}

async function fromCrossref(subject: string, query: string, rows: number): Promise<JournalRow[]> {
  const payload = await fetchJson(`https://api.crossref.org/journals?query=${encodeURIComponent(query)}&rows=${rows}`) as
    { message?: { items?: CrossrefJournal[] } } | null;
  const items = payload?.message?.items ?? [];
  const result: JournalRow[] = [];
  for (const item of items) {
    const name = (item.title ?? "").trim();
    const issn = (item.ISSN ?? [])[0] ?? "";
    if (!accept(name, issn)) continue;
    result.push(mapCrossrefJournal(subject, item));
  }
  return result;
}

async function fromDoaj(subject: string, query: string, pageSize: number): Promise<JournalRow[]> {
  const payload = await fetchJson(`https://doaj.org/api/search/journals/${encodeURIComponent(query)}?pageSize=${pageSize}`) as
    { results?: { bibjson?: DoajJournal }[] } | null;
  const results = payload?.results ?? [];
  const rows: JournalRow[] = [];
  for (const entry of results) {
    const b = entry.bibjson ?? {};
    const name = (b.title ?? "").trim();
    const issn = (b.pissn ?? b.eissn ?? "").trim();
    if (!accept(name, issn)) continue;
    rows.push(mapDoajJournal(subject, b));
  }
  return rows;
}

async function main() {
  const all: JournalRow[] = [];
  for (const [subject, queries] of Object.entries(SUBJECT_QUERIES)) {
    const target = TARGET[subject] ?? DEFAULT_TARGET;
    const collected: JournalRow[] = [];
    const perQuery = Math.ceil((target * 1.6) / queries.length);
    for (const query of queries) {
      if (collected.length >= target * 1.3) break;
      collected.push(...await fromCrossref(subject, query, Math.min(perQuery, 60)));
      if (collected.length < target) {
        collected.push(...await fromDoaj(subject, query, Math.min(perQuery, 50)));
      }
      await new Promise((r) => setTimeout(r, 400));   // 礼貌节流，避免给公开接口造成压力
    }
    const picked = collected.slice(0, Math.max(target, Math.min(collected.length, target)));
    all.push(...picked);
    console.log(`${subject}：采集 ${picked.length} 种（目标 ${target}）`);
  }

  writeFileSync("samples/journals-real.csv", journalRowsToCsv(all), "utf-8");
  console.log(JSON.stringify({ ok: true, total: all.length, file: "samples/journals-real.csv" }));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(error); process.exit(1); });
}
