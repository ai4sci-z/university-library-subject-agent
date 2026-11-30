const BEIJING_OFFSET_MS = 8 * 60 * 60_000;
export const FRONTIER_PUBLISHED_AT_MIN = "1000-01-01T08:00:00";
export const FRONTIER_PUBLISHED_AT_MAX = "9999-12-31T23:59:59";

// Match the existing admin Beijing clock: fixed UTC+08:00, never the browser's timezone.
export function frontierPublishedAtInput(value: Date | string | null): string {
  if (value === null || (typeof value === "string" && !/(?:Z|[+-]\d{2}:\d{2})$/.test(value))) return "";
  const shifted = new Date(new Date(value).getTime() + BEIJING_OFFSET_MS);
  if (!Number.isFinite(shifted.getTime())) return "";
  const input = shifted.toISOString().slice(0, 19);
  return /^\d{4}-/.test(input) ? input : "";
}

export function parseFrontierPublishedAt(value: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/.test(value)) return null;
  const normalized = value.length === 16 ? `${value}:00` : value;
  if (normalized < FRONTIER_PUBLISHED_AT_MIN || normalized > FRONTIER_PUBLISHED_AT_MAX) return null;
  const date = new Date(`${normalized}+08:00`);
  // Date normalizes impossible days (e.g. February 30); require an exact round trip.
  return frontierPublishedAtInput(date) === normalized ? date : null;
}
