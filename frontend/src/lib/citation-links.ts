export type Citation = { title: string; sourceId?: string; url?: string; unavailable?: boolean };
export function citationHref(citation: Citation): string | null {
  if (citation.unavailable) return null;
  if (citation.sourceId) return /^[a-f0-9]{64}$/.test(citation.sourceId) ? `/chat/sources/${citation.sourceId}` : null;
  if (!citation.url) return null;
  try {
    const url = new URL(citation.url);
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password
      || !host.includes(".") || /[\[\]:]/.test(host) || /^[\d.]+$/.test(host)
      || /\.(localhost|local|internal)$/.test(host)) return null;
    return url.href;
  } catch { return null; }
}

export function isSourceDetailPath(value: string | undefined): value is string {
  return Boolean(value && /^\/(resources\/db-resource|experts\/db-expert|journals\/db-journal|events\/db-event|frontier\/db-frontier)-[1-9]\d{0,14}$/.test(value));
}
