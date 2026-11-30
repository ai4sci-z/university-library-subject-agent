import path from "node:path";

// Keep the collector's standalone fault-contract tests in the root release gate.
await import(path.resolve(import.meta.dirname, "../../scripts/collect-container-security.test.mjs"));
