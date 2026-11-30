import { PersonAvatar } from "./PersonAvatar";

export function ExpertAvatar(props: { name: string; avatarUrl?: string; className?: string }) {
  return <PersonAvatar
    name={props.name}
    imageUrl={props.avatarUrl}
    className={["expert-photo", props.className].filter(Boolean).join(" ")}
    testId="expert-avatar"
  />;
}
