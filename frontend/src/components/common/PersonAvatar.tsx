import { useState } from "react";

function initial(name: string): string {
  return Array.from(name.trim())[0] ?? "用";
}

export function PersonAvatar(props: {
  name: string;
  imageUrl?: string | null;
  className?: string;
  testId?: string;
}) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const showImage = Boolean(props.imageUrl && failedUrl !== props.imageUrl);

  return <span
    className={["person-photo", props.className].filter(Boolean).join(" ")}
    data-avatar-state={showImage ? "image" : "fallback"}
    data-testid={props.testId ?? "person-avatar"}
    {...(!showImage ? { role: "img", "aria-label": `${props.name}的头像（姓名首字）` } : {})}
  >
    {showImage ? <img
      src={props.imageUrl ?? undefined}
      alt={`${props.name}的头像`}
      decoding="async"
      loading="lazy"
      onError={() => setFailedUrl(props.imageUrl ?? null)}
    /> : <span aria-hidden="true">{initial(props.name)}</span>}
  </span>;
}
