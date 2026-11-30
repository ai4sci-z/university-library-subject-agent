import { createHash } from "node:crypto";

export interface CalendarEvent {
  id: number;
  title: string;
  startsAt: Date;
  endsAt: Date | null;
  location: string;
  description: string | null;
  officialUrl: string | null;
  changeNotice: string | null;
  createdAt: Date;
}

function utcDate(value: Date) {
  if (!Number.isFinite(value.getTime())) throw new Error("Invalid calendar date");
  return value.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

function text(value: string) {
  return value.replace(/\\/g, "\\\\").replace(/\r\n|\r|\n/g, "\\n")
    .replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
}

// RFC 5545 folds at 75 octets, including the continuation space, without splitting UTF-8.
function fold(line: string) {
  const lines: string[] = [];
  let part = "", bytes = 0;
  for (const character of line) {
    const length = Buffer.byteLength(character, "utf8");
    if (bytes + length > 75) { lines.push(part); part = " "; bytes = 1; }
    part += character;
    bytes += length;
  }
  lines.push(part);
  return lines.join("\r\n");
}

export function eventCalendar(event: CalendarEvent, revision: { sequence: number; modifiedAt: Date }) {
  if (!Number.isSafeInteger(event.id) || event.id < 1 || !Number.isSafeInteger(revision.sequence) || revision.sequence < 0)
    throw new Error("Invalid calendar identity");
  const created = utcDate(event.createdAt);
  const identity = createHash("sha256").update(created).digest("hex").slice(0, 16);
  const lines = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Subject Agent//Academic Events//ZH-CN", "CALSCALE:GREGORIAN",
    "BEGIN:VEVENT", `UID:event-${event.id}-${identity}@subject-agent.local`, `SEQUENCE:${revision.sequence}`,
    `DTSTAMP:${utcDate(revision.modifiedAt)}`, `CREATED:${created}`, `LAST-MODIFIED:${utcDate(revision.modifiedAt)}`,
    `DTSTART:${utcDate(event.startsAt)}`
  ];
  if (event.endsAt && event.endsAt > event.startsAt) lines.push(`DTEND:${utcDate(event.endsAt)}`);
  lines.push(`SUMMARY:${text(event.title)}`, `LOCATION:${text(event.location)}`);
  const description = [event.description, event.changeNotice].filter(Boolean).join("\n\n");
  if (description) lines.push(`DESCRIPTION:${text(description)}`);
  if (event.officialUrl) {
    try {
      const url = new URL(event.officialUrl);
      if (url.protocol === "https:" && !url.username && !url.password && !/[\r\n]/.test(event.officialUrl))
        lines.push(`URL:${url.href}`);
    } catch { /* Historical malformed links are not exported. */ }
  }
  lines.push("STATUS:CONFIRMED", "END:VEVENT", "END:VCALENDAR");
  return { filename: `academic-event-${event.id}.ics`, mimeType: "text/calendar;charset=utf-8" as const,
    content: `${lines.map(fold).join("\r\n")}\r\n` };
}
