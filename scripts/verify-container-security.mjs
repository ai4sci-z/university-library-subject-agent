import { pathToFileURL } from "node:url";
import { ContainerSecurityError, verifyContainerSecurity } from "../deploy/lib/container-security-policy.mjs";

export async function main(args) {
  if (args.length === 1 && args[0] === "--help") {
    console.log("Usage: node scripts/verify-container-security.mjs --evidence DIRECTORY --image-id sha256:ID --os linux --architecture ARCH");
    return;
  }
  const options = new Map();
  const allowed = new Set(["--evidence", "--image-id", "--os", "--architecture"]);
  for (let index = 0; index < args.length; index += 2) {
    if (!allowed.has(args[index]) || options.has(args[index]) || !args[index + 1]) throw new ContainerSecurityError("invalid_arguments");
    options.set(args[index], args[index + 1]);
  }
  if (options.size !== allowed.size) throw new ContainerSecurityError("invalid_arguments");
  const result = await verifyContainerSecurity(options.get("--evidence"), {
    imageId: options.get("--image-id"), os: options.get("--os"), architecture: options.get("--architecture")
  });
  console.log(JSON.stringify(result));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => {
    console.error(JSON.stringify({ passed: false, code: error instanceof ContainerSecurityError ? error.code : "verification_failed" }));
    process.exitCode = 1;
  });
}
