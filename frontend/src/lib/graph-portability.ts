export type GraphNodeType = "subject" | "expert" | "journal" | "resource" | "event" | "news" | "area" | "institution";
export type GraphColorMode = "community" | "type";
export type GraphRagMode = "auto" | "local" | "global";

export interface GraphViewSnapshot {
  center: { type: GraphNodeType; id: string };
  depth: number;
  minDegree: number;
  activeTypes: GraphNodeType[];
  colorMode: GraphColorMode;
  hiddenCommunities: number[];
  ragMode: GraphRagMode;
}

export interface SavedGraphView extends GraphViewSnapshot {
  schemaVersion: 1;
  id: string;
  name: string;
  graphVersion: number | null;
  savedAt: string;
}

export const GRAPH_VIEW_STORAGE_KEY = "library-subject-agent-graph-views-v1";
export const MAX_SAVED_GRAPH_VIEWS = 20;

const NODE_TYPES = new Set<GraphNodeType>(["subject", "expert", "journal", "resource", "event", "news", "area", "institution"]);
const COLOR_MODES = new Set<GraphColorMode>(["community", "type"]);
const RAG_MODES = new Set<GraphRagMode>(["auto", "local", "global"]);

function isSavedGraphView(value: unknown): value is SavedGraphView {
  if (!value || typeof value !== "object") return false;
  const row = value as Partial<SavedGraphView>;
  return row.schemaVersion === 1
    && typeof row.id === "string" && row.id.length > 0 && row.id.length <= 100
    && typeof row.name === "string" && row.name.trim().length > 0 && row.name.length <= 40
    && typeof row.savedAt === "string" && Number.isFinite(Date.parse(row.savedAt))
    && (row.graphVersion === null || (Number.isInteger(row.graphVersion) && Number(row.graphVersion) > 0))
    && Boolean(row.center) && NODE_TYPES.has(row.center!.type) && typeof row.center!.id === "string" && row.center!.id.length > 0 && row.center!.id.length <= 191
    && Number.isInteger(row.depth) && Number(row.depth) >= 1 && Number(row.depth) <= 3
    && Number.isInteger(row.minDegree) && Number(row.minDegree) >= 1 && Number(row.minDegree) <= 10
    && Array.isArray(row.activeTypes) && row.activeTypes.every((type) => NODE_TYPES.has(type))
    && COLOR_MODES.has(row.colorMode as GraphColorMode)
    && Array.isArray(row.hiddenCommunities) && row.hiddenCommunities.every((id) => Number.isInteger(id) && id > 0)
    && RAG_MODES.has(row.ragMode as GraphRagMode);
}

/** Corrupt or legacy browser data must never prevent the graph page from opening. */
export function readSavedGraphViews(storage: Pick<Storage, "getItem"> = window.localStorage): SavedGraphView[] {
  try {
    const raw = storage.getItem(GRAPH_VIEW_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const ids = new Set<string>();
    return parsed.filter(isSavedGraphView).filter((view) => {
      if (ids.has(view.id)) return false;
      ids.add(view.id);
      return true;
    }).slice(0, MAX_SAVED_GRAPH_VIEWS);
  } catch {
    return [];
  }
}

export function writeSavedGraphViews(
  views: SavedGraphView[],
  storage: Pick<Storage, "setItem"> = window.localStorage
): void {
  storage.setItem(GRAPH_VIEW_STORAGE_KEY, JSON.stringify(views.slice(0, MAX_SAVED_GRAPH_VIEWS)));
}

/**
 * Spreadsheet programs execute cells beginning with =, +, -, @, tab or CR as
 * formulas. Prefixing an apostrophe keeps user/database text inert on open.
 */
export function csvCell(value: unknown): string {
  const text = value === null || value === undefined ? "" : String(value);
  const inert = /^\s*[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return `"${inert.replace(/"/g, '""')}"`;
}

export function createCsv(headers: string[], rows: unknown[][]): string {
  return `\uFEFF${[headers, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n")}\r\n`;
}

export function graphExportFilename(graphVersion: number | null | undefined, subject: string, extension: "json" | "csv"): string {
  const version = Number.isInteger(graphVersion) && Number(graphVersion) > 0 ? String(graphVersion) : "unknown";
  return `graph-v${version}-${subject}.${extension}`;
}

export function downloadTextFile(filename: string, content: string, mimeType: string): void {
  const blob = new Blob([content], { type: `${mimeType};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.hidden = true;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}
