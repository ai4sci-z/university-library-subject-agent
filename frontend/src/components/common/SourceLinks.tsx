import { Link } from "react-router";
import { citationHref, type Citation } from "@/lib/citation-links";

export function SourceLinks({ citations }: { citations: Citation[] }) {
  return <small className="chat-citations">引用来源：{citations.map((citation, index) => {
    const href = citationHref(citation);
    const label = `[${index + 1}]《${citation.title}》`;
    return <span key={`${citation.sourceId ?? citation.title}-${index}`}>{href
      ? href.startsWith("/") ? <Link to={href}>{label}</Link> : <a href={href} target="_blank" rel="noopener noreferrer">{label}</a>
      : <span>{label}（来源不可用）</span>}{" "}</span>;
  })}</small>;
}
