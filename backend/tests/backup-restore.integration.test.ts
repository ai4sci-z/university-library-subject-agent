import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKUP_TEST_DATABASE_URL, BackupRestoreFixture } from "./fixtures/backup-restore-fixture.ts";

const enabled = process.env.DATABASE_URL === BACKUP_TEST_DATABASE_URL;

test("SW19 real MySQL backup/restore drill preserves configuration, objects, 62 migrations and authenticated research search", {
  skip: !enabled, concurrency: false, timeout: 300_000
}, async (t) => {
  const fixture = new BackupRestoreFixture();
  t.after(async () => { await fixture.cleanup(); });
  let failed = false;
  async function stage(name: string, run: () => Promise<unknown>) {
    await t.test(name, async () => {
      try { await run(); }
      catch (error) {
        failed = true;
        if (error instanceof assert.AssertionError) throw error;
        throw new Error("SW19 stage failed; private subprocess/SQL details withheld");
      }
    });
    assert.ok(!failed, "dependent SW19 stages cannot proceed after a failure");
  }
  try {
    await fixture.prepare();
    await stage("actual mysqldump backup publishes private v2 artifacts and sorted verified references", async () => {
      await fixture.backup();
    });
    assert.ok(fixture.manifestName, "backup is required for the restore drill");
    await stage("verify-only accepts complete artifacts without writing targets", async () => { await fixture.verifyOnly(); });
    for (const kind of ["database", "objects", "config", "references"] as const) {
      await stage(`corrupted ${kind} is rejected before target writes`, async () => { await fixture.rejectCorruptedArtifact(kind); });
    }
    await stage("hash-valid object archive with a missing reference is rejected before import", async () => {
      await fixture.rejectMissingReference();
    });
    await stage("actual mysql restore preserves every table fingerprint and referenced object/configuration bytes", async () => {
      await fixture.restore();
    });
    await stage("nonempty restored database is refused without any business changes", async () => {
      await fixture.rejectNonemptyDatabase();
    });
    await stage("restored HTTP login, keyword/vector search, ACL and image/avatar/Word downloads work", async () => {
      await fixture.verifyRestoredHttp();
    });
    await stage("SIGKILL releases real backup locks and resumes only synthetic-schema writes within the configured bound", async () => {
      await fixture.verifyCrashLockBound();
    });
    fixture.report.completed = true;
    await fixture.writeReport();
    t.diagnostic(`Redacted SW19 report: ${fixture.reportPath}`);
  } catch (error) {
    fixture.report.completed = false;
    await fixture.writeReport();
    // mysql/drizzle failures can contain statements and parameters. Never let
    // the test reporter serialize an arbitrary driver exception or its cause.
    if (error instanceof assert.AssertionError) throw error;
    throw new Error("SW19 integration drill failed; SQL, credentials and subprocess output withheld");
  }
});
