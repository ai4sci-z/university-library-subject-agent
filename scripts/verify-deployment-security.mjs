import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ContainerSecurityError, verifyContainerSecurity } from "../deploy/lib/container-security-policy.mjs";
import { requiredImageServices } from "../deploy/lib/resolve-compose-images.mjs";

export const requiredServices = requiredImageServices;

export async function verifyDeploymentSecurity(inventory, evidenceRoot, now = Date.now()) {
  if (typeof inventory !== "string" || inventory.length > 16 * 1024) throw new ContainerSecurityError("invalid_inventory");
  const lines = inventory.trim().split("\n");
  const services = new Map();
  const images = new Map();
  for (const line of lines) {
    const match = /^([a-z-]+) (sha256:[a-f0-9]{64}) (linux) ([a-z0-9_]+)$/.exec(line);
    if (!match || !requiredServices.includes(match[1]) || services.has(match[1])) throw new ContainerSecurityError("invalid_inventory");
    const [, service, imageId, os, architecture] = match;
    if (images.has(imageId) && images.get(imageId).architecture !== architecture) throw new ContainerSecurityError("platform_mismatch");
    services.set(service, imageId);
    images.set(imageId, { imageId, os, architecture });
  }
  if (services.size !== requiredServices.length) throw new ContainerSecurityError("incomplete_service_inventory");
  const results = [];
  for (const expected of images.values()) {
    results.push(await verifyContainerSecurity(join(evidenceRoot, expected.imageId.slice(7)), expected, now));
  }
  return { format: "subject-agent.deployment-security.v1", passed: true,
    checkedAt: new Date(now).toISOString(), services: Object.fromEntries(services), images: results };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let input = "";
  try {
    for await (const chunk of process.stdin) {
      input += chunk.toString();
      if (input.length > 16 * 1024) throw new ContainerSecurityError("invalid_inventory");
    }
    console.log(JSON.stringify(await verifyDeploymentSecurity(input, "/evidence")));
  } catch (error) {
    console.error(JSON.stringify({ passed: false, code: error instanceof ContainerSecurityError ? error.code : "verification_failed" }));
    process.exitCode = 1;
  }
}
