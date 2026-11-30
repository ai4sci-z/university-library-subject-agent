import assert from "node:assert/strict";

// This helper is launched only by the isolated MySQL publication test. The parent
// kills it either before activation or after the actual filesystem link while
// activation still holds a transaction.
assert.equal(process.env.DATABASE_URL, "mysql://subject_agent:subject_agent_password@127.0.0.1:3307/subject_agent_test");
assert.ok(process.send, "Publication crash fixture requires a parent IPC channel");
globalThis.fetch = async () => { throw new Error("Publication crash fixture must stay offline"); };
const watchdog = setTimeout(() => process.exit(70), 25_000);

process.once("message", async (value) => {
  const input = value as { mode: "registered" | "published"; projectId: number; corpusId: number; actorId: number; requestKey: string; sourcePath: string; objectRoot: string };
  try {
    assert.ok(Number.isSafeInteger(input.projectId) && input.projectId > 0);
    assert.ok(Number.isSafeInteger(input.corpusId) && input.corpusId > 0);
    assert.ok(Number.isSafeInteger(input.actorId) && input.actorId > 0);
    assert.ok(input.mode === "registered" || input.mode === "published");
    const [{ LocalResearchObjectStore }, store] = await Promise.all([
      import("../../src/lib/research-object-store.ts"), import("../../src/lib/research-ingestion-store.ts")
    ]);
    const objectStore = new LocalResearchObjectStore(input.objectRoot);
    const prepared = await objectStore.prepareFile({ sourcePath: input.sourcePath, originalFilename: "fixture.md", declaredMimeType: "text/markdown" });
    const registration = await store.createOrReuseResearchIngestion({
      projectId: input.projectId, corpusId: input.corpusId, requestKey: input.requestKey,
      actor: { id: input.actorId, role: "user", name: "Publication crash fixture" },
      license: "fixture-owner-confirmed", deferPublication: true, stored: { ...prepared, created: false }
    });
    const waitForKill = async (stage: typeof input.mode): Promise<never> => {
      await new Promise<void>((resolve, reject) => process.send!({ stage, registration }, (error: Error | null) => error ? reject(error) : resolve()));
      // No return, throw or cleanup: only the parent's SIGKILL ends this boundary.
      return new Promise<never>(() => {});
    };
    if (input.mode === "registered") await waitForKill("registered");
    await store.activateResearchIngestionAfterPublication({
      projectId: input.projectId, corpusId: input.corpusId, jobId: registration.job.id,
      actorId: input.actorId, expectedVersion: registration.job.version,
      objectKey: prepared.objectKey, objectSha256: prepared.sha256,
      byteSize: prepared.byteSize, mediaType: prepared.mimeType,
      publish: async () => {
        await prepared.publish();
        return waitForKill("published");
      }
    });
    throw new Error("Parent failed to interrupt publication");
  } catch {
    clearTimeout(watchdog);
    process.send!({ stage: "error" }, () => process.exit(1));
  }
});
