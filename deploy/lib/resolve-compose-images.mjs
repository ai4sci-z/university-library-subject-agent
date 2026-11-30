import { pathToFileURL } from "node:url";

export const requiredImageServices = ["mysql", "redis", "searxng", "image-sanitizer", "backend", "ingestion-worker", "index-worker",
  "summary-worker", "revision-worker", "eval-worker", "graph-update-worker", "word-worker", "image-worker", "frontend", "backup", "migrate", "ops"];

export function resolveComposeImages(value) {
  const services = value?.services;
  if (!services || typeof services !== "object" || Array.isArray(services)) throw Error("invalid_compose_services");
  return requiredImageServices.map(service => {
    const image = services[service]?.image;
    if (typeof image !== "string" || image.length > 512 || !/^[a-zA-Z0-9][a-zA-Z0-9_./:@-]*$/.test(image)) {
      throw Error("explicit_service_image_required");
    }
    return `${service} ${image}`;
  }).join("\n") + "\n";
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    let input = "";
    for await (const chunk of process.stdin) {
      input += chunk.toString();
      if (input.length > 8 * 1024 * 1024) throw Error("config_limit");
    }
    process.stdout.write(resolveComposeImages(JSON.parse(input)));
  } catch {
    // Compose JSON contains environment values; parse errors must not echo input.
    process.stderr.write("Unable to resolve exact Compose image references\n");
    process.exitCode = 1;
  }
}
