import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

const root = resolve(import.meta.dirname, "../..");
const library = join(root, "deploy/lib/publication-safety.sh");

function runHelper(body: string, values: string[] = [], environment: NodeJS.ProcessEnv = {}) {
  const directory = mkdtempSync(join(tmpdir(), "deploy-publication-safety-"));
  const trace = join(directory, "calls");
  try {
    const result = spawnSync("bash", ["-c", `set -euo pipefail
record() { printf '%s\\n' "$*" >> "$PUBLICATION_TEST_TRACE"; }
docker() { record "UNEXPECTED docker $*"; return 97; }
compose() { record "UNEXPECTED compose $*"; return 97; }
source "$1"
shift
${body}
`, "publication-test", library, ...values], {
      cwd: root, encoding: "utf8", timeout: 5_000,
      env: { PATH: process.env.PATH, TMPDIR: directory, PUBLICATION_TEST_TRACE: trace,
        PUBLICATION_TEST_SQL: join(directory, "query.sql"), PUBLICATION_TEST_STDIN: join(directory, "probe.mjs"), ...environment }
    });
    let calls: string[] = [];
    try { calls = readFileSync(trace, "utf8").trim().split("\n").filter(Boolean); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    assert.equal(result.error, undefined, result.error?.message);
    assert.equal(result.signal, null, "The shell harness must finish without timing out");
    assert.ok(!calls.some((call) => call.startsWith("UNEXPECTED")), calls.join("\n"));
    const artifact = (name: string) => {
      try { return readFileSync(join(directory, name), "utf8"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; return ""; }
    };
    return { ...result, calls, sql: artifact("query.sql"), probe: artifact("probe.mjs"), rollbackFailure: artifact("rollback-failed") };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function compatible(capability: string, state: string) {
  return runHelper('publication_rollback_is_compatible "$1" "$2"', [capability, state]);
}

test("publication rollback permits absent/legacy data and only V1 may read publication markers", () => {
  for (const capability of ["V1", "LEGACY"]) {
    for (const state of ["ABSENT", "0:0:0:0", "12:0:0:0", "999999999999:0:0:0"]) {
      const result = compatible(capability, state);
      assert.equal(result.status, 0, `${capability} ${state}: ${result.stderr}`);
    }
  }
  for (const state of ["0:1:0:0", "0:0:1:0", "3:2:4:0", "0:999999999999:0:0"]) {
    assert.equal(compatible("V1", state).status, 0, state);
    assert.notEqual(compatible("LEGACY", state).status, 0, `Legacy must reject even ready or terminal markers: ${state}`);
  }
  for (const capability of ["V1", "LEGACY"]) {
    assert.notEqual(compatible(capability, "0:0:0:1").status, 0);
    assert.notEqual(compatible(capability, "100:20:30:1").status, 0);
  }
});

test("publication compatibility rejects unknown capabilities and malformed aggregate output", () => {
  for (const capability of ["", "UNKNOWN", "v1", "V2", "V1\nLEGACY", "V1 "]) {
    for (const state of ["ABSENT", "0:0:0:0"]) assert.notEqual(compatible(capability, state).status, 0);
  }
  const malformed = ["", "unknown", "absent", "0:0:0", "0:0:0:0:0", "0::0:0", "00:0:0:0",
    "0:01:0:0", "0:0:00:0", "0:0:0:00", "-1:0:0:0", "+1:0:0:0", "1.0:0:0:0", "1e2:0:0:0",
    "1000000000000:0:0:0", "0:1000000000000:0:0", "0:0:1000000000000:0", "0:0:0:1000000000000",
    " 0:0:0:0", "0:0:0:0 ", "0:0:0:0\n0:0:0:0", "0:0:0:0\r", "0:0:0:$(false)"];
  for (const capability of ["V1", "LEGACY"]) {
    for (const state of malformed) {
      assert.notEqual(compatible(capability, state).status, 0, `${capability} must reject ${JSON.stringify(state)}`);
    }
  }
});

const stopHarness = `
compose() {
  local service="\${@: -1}"
  case "$1" in
    stop)
      record "stop $service"
      [ "$#" -eq 2 ] || return 96
      [ "$service" != "$TEST_STOP_FAIL" ] ;;
    ps)
      record "ps $service"
      [ "$service" != "$TEST_PS_FAIL" ] || return 95
      if [ "$service" != "$TEST_ABSENT" ]; then printf '%s' "fixture-$service"; fi ;;
    *) record "UNEXPECTED compose $*"; return 97 ;;
  esac
}
docker() {
  local container="\${@: -1}" service
  service="\${container#fixture-}"
  [ "$1" = inspect ] || { record "UNEXPECTED docker $*"; return 97; }
  record "inspect $service"
  [ "$service" != "$TEST_INSPECT_FAIL" ] || return 94
  if [ "$service" = "$TEST_STATE_SERVICE" ]; then printf '%s' "$TEST_STATE"; else printf exited; fi
}
if quiesce_publication_writers; then
  record boundary-complete
else
  exit 1
fi
`;

function quiesce(overrides: NodeJS.ProcessEnv = {}) {
  return runHelper(stopHarness, [], { TEST_STOP_FAIL: "", TEST_PS_FAIL: "", TEST_INSPECT_FAIL: "",
    TEST_ABSENT: "", TEST_STATE_SERVICE: "", TEST_STATE: "exited", ...overrides });
}

const services = ["frontend", "backend", "ingestion-worker"];
const stoppedCalls = services.flatMap((service) => [`stop ${service}`, `ps ${service}`, `inspect ${service}`]);

test("publication quiesce drains and verifies frontend, API, then ingestion worker in order", () => {
  const result = quiesce();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls, [...stoppedCalls, "boundary-complete"]);
});

test("publication quiesce stops at each command/list/inspect failure without crossing the boundary", () => {
  for (const [index, service] of services.entries()) {
    for (const [kind, variable] of [["stop", "TEST_STOP_FAIL"], ["ps", "TEST_PS_FAIL"], ["inspect", "TEST_INSPECT_FAIL"]]) {
      const result = quiesce({ [variable!]: service });
      assert.notEqual(result.status, 0, `${kind} ${service} must fail`);
      const lastCall = index * 3 + ["stop", "ps", "inspect"].indexOf(kind!);
      assert.deepEqual(result.calls, stoppedCalls.slice(0, lastCall + 1));
    }
  }
});

test("publication quiesce rejects running/restarting/paused and unknown container states", () => {
  for (const service of services) {
    for (const state of ["running", "restarting", "paused", "removing", "unknown", "", "exited\nrunning"]) {
      const result = quiesce({ TEST_STATE_SERVICE: service, TEST_STATE: state });
      assert.notEqual(result.status, 0, `${service} ${JSON.stringify(state)} cannot prove a stopped writer`);
      assert.deepEqual(result.calls, stoppedCalls.slice(0, (services.indexOf(service) + 1) * 3));
    }
  }
});

test("publication quiesce accepts a proven absent service without trying to inspect an empty ID", () => {
  for (const service of services) {
    const result = quiesce({ TEST_ABSENT: service });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.calls, [...stoppedCalls.filter((call) => call !== `inspect ${service}`), "boundary-complete"]);
  }
});

const databaseHarness = `
compose() {
  [ "$1" = exec ] && [ "$2" = -T ] && [ "$3" = mysql ] || { record "UNEXPECTED compose $*"; return 97; }
  local query="\${@: -1}" stage
  case "$query" in
    *information_schema.tables*) stage=table ;;
    *information_schema.columns*) stage=columns ;;
    *) stage=aggregate; printf '%s' "$query" > "$PUBLICATION_TEST_SQL" ;;
  esac
  record "$stage"
  [ "$stage" != "$TEST_QUERY_FAIL" ] || return 93
  case "$stage" in
    table) printf '%s' "$TEST_TABLE_SHAPE" ;;
    columns) printf '%s' "$TEST_COLUMN_SHAPE" ;;
    aggregate) printf '%s' "$TEST_AGGREGATE" ;;
  esac
}
if state="$(publication_database_state_strict)"; then
  printf '%s' "$state"
else
  exit 1
fi
`;

function databaseState(overrides: NodeJS.ProcessEnv = {}) {
  return runHelper(databaseHarness, [], { TEST_TABLE_SHAPE: "1:1", TEST_COLUMN_SHAPE: "2",
    TEST_AGGREGATE: "5:2:3:0", TEST_QUERY_FAIL: "", ...overrides });
}

test("publication DB scan reports ABSENT only after proving table absence", () => {
  const absent = databaseState({ TEST_TABLE_SHAPE: "0:0" });
  assert.equal(absent.status, 0, absent.stderr);
  assert.equal(absent.stdout, "ABSENT");
  assert.deepEqual(absent.calls, ["table"]);
  for (const shape of ["", "0", "1:0", "0:1", "2:2", "00:0", "unknown", "0:0\n1:1"]) {
    const result = databaseState({ TEST_TABLE_SHAPE: shape });
    assert.notEqual(result.status, 0, JSON.stringify(shape));
    assert.equal(result.stdout, "");
    assert.deepEqual(result.calls, ["table"]);
  }
});

test("publication DB scan rejects schema or query failures without using an empty/partial count", () => {
  for (const stage of ["table", "columns", "aggregate"]) {
    const result = databaseState({ TEST_QUERY_FAIL: stage });
    assert.notEqual(result.status, 0, stage);
    assert.equal(result.stdout, "");
    assert.deepEqual(result.calls, ["table", "columns", "aggregate"].slice(0, ["table", "columns", "aggregate"].indexOf(stage) + 1));
  }
  for (const shape of ["", "0", "1", "3", "02", "unknown", "2\n2"]) {
    const result = databaseState({ TEST_COLUMN_SHAPE: shape });
    assert.notEqual(result.status, 0, JSON.stringify(shape));
    assert.deepEqual(result.calls, ["table", "columns"]);
  }
});

test("publication DB aggregate remains read-only and scans terminal rows under a bounded table lock", () => {
  const result = databaseState();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "5:2:3:0");
  assert.deepEqual(result.calls, ["table", "columns", "aggregate"]);
  const sql = result.sql.toLowerCase();
  assert.match(sql, /set session lock_wait_timeout\s*=\s*15\s*;/);
  assert.match(sql, /set session innodb_lock_wait_timeout\s*=\s*15\s*;/);
  const lock = sql.indexOf("lock tables research_ingestion_jobs read;");
  const select = sql.indexOf("select concat(");
  const unlock = sql.indexOf("unlock tables;");
  assert.ok(lock >= 0 && lock < select && select < unlock, "The aggregate must execute between LOCK/UNLOCK in one connection");
  assert.doesNotMatch(sql, /\b(?:insert|update|delete|replace|alter|drop|truncate|limit|where)\b/);
  assert.match(sql, /when checkpoint is null then 'legacy'/);
  assert.match(sql, /json_type\(checkpoint\)\s*<>\s*'object' then 'invalid'/);
  assert.match(sql, /json_contains_path\(checkpoint, 'one', '\$\.publication'\)=0 then 'legacy'/);
  assert.match(sql, /else 'invalid'/);
  for (const [field, type] of [["schemaVersion", "INTEGER"], ["status", "STRING"], ["objectSha256", "STRING"], ["inputHash", "STRING"]]) {
    assert.ok(result.sql.includes(`JSON_TYPE(JSON_EXTRACT(checkpoint, '$.publication.${field}'))='${type}'`), field);
  }
  assert.match(sql, /binary json_unquote\(json_extract\(checkpoint, '\$\.publication\.status'\)\) in \('pending','ready'\)/);
  assert.equal((result.sql.match(/'\^\[0-9a-f\]\{64\}\$', 'c'/g) ?? []).length, 2);
  assert.match(sql, /binary json_unquote\(json_extract\(checkpoint, '\$\.publication\.inputhash'\)\)=binary input_hash/);
});

test("publication DB scan accepts canonical aggregate counts and rejects truncation, overflow and mixed output", () => {
  for (const value of ["0:0:0:0", "1:2:3:4", "999999999999:0:0:0"]) {
    const result = databaseState({ TEST_AGGREGATE: value });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, value);
  }
  for (const value of ["", "ABSENT", "NULL:0:0:0", "0:0:0", "0:0:0:0:0", "00:0:0:0", "-1:0:0:0",
    "1000000000000:0:0:0", "0:0:0:0\n0:0:0:0", "warning\n0:0:0:0"]) {
    const result = databaseState({ TEST_AGGREGATE: value });
    assert.notEqual(result.status, 0, JSON.stringify(value));
    assert.equal(result.stdout, "");
  }
});

const imageId = `sha256:${"a".repeat(64)}`;
const alternateImageId = `sha256:${"b".repeat(64)}`;
const backendId = "1".repeat(64);
const workerId = "2".repeat(64);
const backendCommand = ["node", "backend/dist/boot.js"];
const workerCommand = ["node", "backend/dist/ingest-worker.js"];
const launchTuple = (command: unknown, entrypoint: unknown = ["docker-entrypoint.sh"], directory = "/app") =>
  `${JSON.stringify(entrypoint)}|${JSON.stringify(command)}|${directory}`;

const stagedDefaults = {
  TEST_BACKEND_ID: backendId, TEST_WORKER_ID: workerId, TEST_STAGED_FAIL: "",
  TEST_BACKEND_STAGED_STATE: "created", TEST_WORKER_STAGED_STATE: "created",
  TEST_BACKEND_STAGED_IMAGE: imageId, TEST_WORKER_STAGED_IMAGE: imageId,
  TEST_BACKEND_LAUNCH: launchTuple(backendCommand), TEST_WORKER_LAUNCH: launchTuple(workerCommand),
  TEST_BACKEND_MOUNTS: "/data/research-objects\n/tmp", TEST_WORKER_MOUNTS: "/data/research-objects"
};

const stagedInspect = `
staged_inspect() {
  local id="\${@: -1}" kind prefix
  case "$3" in
    *State.Status*) kind=state ;;
    *Image*) kind=image ;;
    *Mounts*) kind=mounts ;;
    *Config.Entrypoint*) kind=launch ;;
    *) record "UNEXPECTED docker $*"; return 97 ;;
  esac
  record "staged-$kind $id"
  [ "$TEST_STAGED_FAIL" != "$kind-$id" ] || return 82
  if [ "$id" = "$TEST_BACKEND_ID" ]; then prefix=TEST_BACKEND; else prefix=TEST_WORKER; fi
  case "$kind" in
    state) prefix="\${prefix}_STAGED_STATE" ;;
    image) prefix="\${prefix}_STAGED_IMAGE" ;;
    mounts) prefix="\${prefix}_MOUNTS" ;;
    launch) prefix="\${prefix}_LAUNCH" ;;
  esac
  printf '%s' "\${!prefix}"
}
`;

const stagedCalls = [["backend", backendId], ["ingestion-worker", workerId]].flatMap(([service, id]) =>
  [`staged-ps ${service}`, `staged-image ${id}`, `staged-state ${id}`, `staged-launch ${id}`, `staged-mounts ${id}`]);

function stagedPair(overrides: NodeJS.ProcessEnv = {}, expected = imageId) {
  return runHelper(`${stagedInspect}
compose() {
  [ "$1 $2 $3" = 'ps -a -q' ] || { record "UNEXPECTED compose $*"; return 97; }
  local service="\${@: -1}"
  record "staged-ps $service"
  [ "$TEST_STAGED_FAIL" != "ps-$service" ] || return 81
  case "$service" in backend) printf '%s' "$TEST_BACKEND_ID" ;; ingestion-worker) printf '%s' "$TEST_WORKER_ID" ;; esac
}
docker() { [ "$1" = inspect ] || { record "UNEXPECTED docker $*"; return 97; }; staged_inspect "$@"; }
if publication_staged_pair_is_bound "$1"; then record staged-bound; else exit 1; fi
`, [expected], { ...stagedDefaults, ...overrides });
}

test("staged pair permits only stopped containers bound to the expected image and unaffected dist", () => {
  for (const state of ["created", "exited"]) {
    const result = stagedPair({ TEST_BACKEND_STAGED_STATE: state, TEST_WORKER_STAGED_STATE: state });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.calls.at(-1), "staged-bound");
    for (const id of [backendId, workerId]) {
      for (const kind of ["state", "image", "launch", "mounts"]) assert.ok(result.calls.includes(`staged-${kind} ${id}`));
    }
  }
});

test("staged pair rejects wrong images, running/paused/restarting and unknown states", () => {
  for (const prefix of ["TEST_BACKEND", "TEST_WORKER"]) {
    for (const state of ["running", "paused", "restarting", "dead", "removing", "unknown", ""]) {
      assert.notEqual(stagedPair({ [`${prefix}_STAGED_STATE`]: state }).status, 0, `${prefix} ${state}`);
    }
    assert.notEqual(stagedPair({ [`${prefix}_STAGED_IMAGE`]: alternateImageId }).status, 0);
  }
  for (const expected of ["", "fixture:latest", imageId.toUpperCase()]) {
    const result = stagedPair({}, expected);
    assert.notEqual(result.status, 0);
    assert.deepEqual(result.calls, []);
  }
});

const conflictingMounts = ["/", "/app", "/app/backend", "/app/backend/dist", "/app/backend/dist/boot.js",
  "/app/backend/dist/ingest-worker.js", "/app/backend/dist/nested/module.js", "/app/package.json",
  "/app/backend/package.json", "/app/backend/legacy.cjs", "/app/backend/scripts", "/app/node_modules",
  "/app/backend/node_modules", "/app/backend/dist-cache", "/app/"];
const unknownMounts = ["/usr/local/bin/docker-entrypoint.sh", "/usr/local/bin/node", "/usr/local/bin/npm",
  "/usr/local/lib/node_modules/npm", "/usr/lib", "/home/.npmrc", "/home/node/.npmrc", "/fixture-data",
  "/application", "/application/data", "/app-data", "/data", "/data/research-objects-other", "/tmp-other", "relative/path"];

test("staged pair rejects mounts replacing any app metadata, scripts, bundles or dependencies", () => {
  for (const variable of ["TEST_BACKEND_MOUNTS", "TEST_WORKER_MOUNTS"]) {
    for (const destination of conflictingMounts) {
      const result = stagedPair({ [variable]: `/data/research-objects\n${destination}\n/tmp` });
      assert.notEqual(result.status, 0, `${variable}: ${destination}`);
      assert.ok(!result.calls.includes("staged-bound"));
    }
    for (const destinations of ["", "/data/research-objects\n/tmp", "/data/research-objects/sha256\n/tmp/work",
      "/data/research-objects/\n/tmp/", "/tmp/work cache"]) {
      const result = stagedPair({ [variable]: destinations });
      assert.equal(result.status, 0, result.stderr);
    }
  }
});

test("staged pair rejects every mount destination outside object data and temporary directories", () => {
  for (const variable of ["TEST_BACKEND_MOUNTS", "TEST_WORKER_MOUNTS"]) {
    for (const destination of unknownMounts) {
      const result = stagedPair({ [variable]: `/data/research-objects\n${destination}\n/tmp` });
      assert.notEqual(result.status, 0, `${variable}: ${destination}`);
      assert.ok(!result.calls.includes("staged-bound"));
    }
  }
});

const invalidLaunches = (command: string[]) => ["", "null|null|/app", launchTuple(command, []), launchTuple(command, null),
  launchTuple(command, ["sh", "-c"]), launchTuple(["node", "/legacy/worker.js"]),
  launchTuple([...command, "--extra-argument"]), launchTuple(command.join(" ")),
  launchTuple(command, ["docker-entrypoint.sh"], "/tmp"), launchTuple(command, ["docker-entrypoint.sh"], "/app/backend")];

test("staged pair rejects overridden entrypoint, command and working directory for either service", () => {
  for (const [variable, command] of [["TEST_BACKEND_LAUNCH", backendCommand], ["TEST_WORKER_LAUNCH", workerCommand]] as const) {
    for (const tuple of invalidLaunches(command)) {
      const result = stagedPair({ [variable]: tuple });
      assert.notEqual(result.status, 0, `${variable}: ${tuple}`);
      assert.ok(!result.calls.includes("staged-bound"));
    }
  }
  assert.notEqual(stagedPair({ TEST_BACKEND_LAUNCH: launchTuple(workerCommand) }).status, 0);
  assert.notEqual(stagedPair({ TEST_WORKER_LAUNCH: launchTuple(backendCommand) }).status, 0);
});

test("staged pair rejects package metadata mounts that replace the npm worker entrypoint", () => {
  const directory = mkdtempSync(join(tmpdir(), "publication-npm-entrypoint-"));
  try {
    writeFileSync(join(directory, "package.json"), JSON.stringify({ name: "publication-entrypoint-fixture", private: true,
      scripts: { "ingestion:worker": "node legacy.cjs" } }));
    writeFileSync(join(directory, "legacy.cjs"), 'process.stdout.write("fixture-old-entrypoint\\n");\n');
    const executed = spawnSync("npm", ["--prefix", directory, "run", "ingestion:worker"], {
      cwd: directory, encoding: "utf8", timeout: 5_000,
      env: { PATH: process.env.PATH, npm_config_cache: join(directory, "cache"),
        npm_config_userconfig: join(directory, "fixture-user.npmrc"), npm_config_globalconfig: join(directory, "fixture-global.npmrc") }
    });
    assert.equal(executed.status, 0, executed.stderr);
    assert.match(executed.stdout, /fixture-old-entrypoint/);
    const result = stagedPair({ TEST_WORKER_MOUNTS: "/app/backend/package.json\n/app/backend/legacy.cjs" });
    assert.notEqual(result.status, 0, "Unchanged dist bytes do not attest a mounted npm script");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("staged pair rejects a mount replacing the executable named by an otherwise exact entrypoint", () => {
  for (const variable of ["TEST_BACKEND_MOUNTS", "TEST_WORKER_MOUNTS"]) {
    const result = stagedPair({ [variable]: "/usr/local/bin/docker-entrypoint.sh" });
    assert.notEqual(result.status, 0, "Exact command metadata must not attest a replaced entrypoint executable");
    assert.ok(!result.calls.includes("staged-bound"));
  }
});

test("staged pair rejects missing/ambiguous IDs and every ps/state/image/mount inspection failure", () => {
  for (const variable of ["TEST_BACKEND_ID", "TEST_WORKER_ID"]) {
    for (const id of ["", "unknown", `${backendId}\n${workerId}`]) assert.notEqual(stagedPair({ [variable]: id }).status, 0);
  }
  for (const failure of ["ps-backend", "ps-ingestion-worker", ...[backendId, workerId].flatMap((id) =>
    ["state", "image", "launch", "mounts"].map((kind) => `${kind}-${id}`))]) {
    const result = stagedPair({ TEST_STAGED_FAIL: failure });
    assert.notEqual(result.status, 0, failure);
    assert.ok(!result.calls.includes("staged-bound"));
  }
});

const pairHarness = `
compose() {
  [ "$1" = ps ] || { record "UNEXPECTED compose $*"; return 97; }
  local service="\${@: -1}"
  record "ps $service"
  [ "$TEST_PAIR_FAIL" != "ps-$service" ] || return 92
  case "$service" in backend) printf '%s' "$TEST_BACKEND_ID" ;; ingestion-worker) printf '%s' "$TEST_WORKER_ID" ;; esac
}
docker() {
  [ "$1" = inspect ] || { record "UNEXPECTED docker $*"; return 97; }
  local id="\${@: -1}"
  record "image $id"
  [ "$TEST_PAIR_FAIL" != "inspect-$id" ] || return 91
  if [ "$id" = "$TEST_BACKEND_ID" ]; then printf '%s' "$TEST_BACKEND_IMAGE"; else printf '%s' "$TEST_WORKER_IMAGE"; fi
}
publication_protocol_for_container() {
  record "probe $1"
  [ "$TEST_PAIR_FAIL" != "probe-$1" ] || return 90
  if [ "$1" = "$TEST_BACKEND_ID" ]; then printf '%s' "$TEST_BACKEND_CAPABILITY"; else printf '%s' "$TEST_WORKER_CAPABILITY"; fi
}
if verify_publication_runtime_pair "$1" "$2"; then record expose-frontend; else exit 1; fi
`;

function runtimePair(overrides: NodeJS.ProcessEnv = {}, expected = imageId, capability = "V1") {
  return runHelper(pairHarness, [expected, capability], { TEST_BACKEND_ID: backendId, TEST_WORKER_ID: workerId,
    TEST_BACKEND_IMAGE: imageId, TEST_WORKER_IMAGE: imageId, TEST_PAIR_FAIL: "",
    TEST_BACKEND_CAPABILITY: "V1", TEST_WORKER_CAPABILITY: "V1", ...overrides });
}

const pairCalls = [`ps backend`, `image ${backendId}`, `probe ${backendId}`,
  `ps ingestion-worker`, `image ${workerId}`, `probe ${workerId}`];

test("runtime pair requires matching immutable images and separate V1 probes before frontend exposure", () => {
  const result = runtimePair();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls, [...pairCalls, "expose-frontend"]);
});

test("runtime pair short-circuits service/identity/probe failures before frontend exposure", () => {
  for (const [index, failure] of ["ps-backend", `inspect-${backendId}`, `probe-${backendId}`,
    "ps-ingestion-worker", `inspect-${workerId}`, `probe-${workerId}`].entries()) {
    const result = runtimePair({ TEST_PAIR_FAIL: failure });
    assert.notEqual(result.status, 0, failure);
    assert.deepEqual(result.calls, pairCalls.slice(0, index + 1));
  }
  for (const variable of ["TEST_BACKEND_IMAGE", "TEST_WORKER_IMAGE"]) {
    const result = runtimePair({ [variable]: alternateImageId });
    assert.notEqual(result.status, 0, variable);
    assert.ok(!result.calls.includes("expose-frontend"));
    assert.ok(!result.calls.includes(`probe ${variable === "TEST_BACKEND_IMAGE" ? backendId : workerId}`));
  }
  for (const variable of ["TEST_BACKEND_CAPABILITY", "TEST_WORKER_CAPABILITY"]) {
    for (const capability of ["LEGACY", "UNKNOWN", "", "V1\nLEGACY"]) {
      const result = runtimePair({ [variable]: capability });
      assert.notEqual(result.status, 0, `${variable}: ${capability}`);
      assert.ok(!result.calls.includes("expose-frontend"));
    }
  }
});

test("runtime pair rejects tags/unknown expected identities and absent/ambiguous actual containers", () => {
  for (const expected of ["", "fixture:latest", alternateImageId.toUpperCase(), "sha256:1234"]) {
    const result = runtimePair({}, expected);
    assert.notEqual(result.status, 0, expected);
    assert.deepEqual(result.calls, []);
  }
  for (const variable of ["TEST_BACKEND_ID", "TEST_WORKER_ID"]) {
    for (const id of ["", `${backendId}\n${workerId}`, "not-a-container"]) {
      const result = runtimePair({ [variable]: id });
      assert.notEqual(result.status, 0, `${variable}: ${JSON.stringify(id)}`);
      assert.ok(!result.calls.includes("expose-frontend"));
    }
  }
});

test("runtime pair allows an explicit LEGACY rollback but never mixes API and worker protocols", () => {
  const legacy = { TEST_BACKEND_CAPABILITY: "LEGACY", TEST_WORKER_CAPABILITY: "LEGACY" };
  assert.equal(runtimePair(legacy, imageId, "LEGACY").status, 0);
  assert.notEqual(runtimePair(legacy).status, 0, "New deployments must still require V1");
  assert.notEqual(runtimePair({}, imageId, "LEGACY").status, 0);
  for (const variable of ["TEST_BACKEND_CAPABILITY", "TEST_WORKER_CAPABILITY"]) {
    assert.notEqual(runtimePair({ ...legacy, [variable]: "V1" }, imageId, "LEGACY").status, 0);
  }
  for (const capability of ["", "UNKNOWN", "V2"]) {
    const result = runtimePair({}, imageId, capability);
    // An omitted/empty second argument intentionally retains the V1 default.
    if (capability === "") assert.equal(result.status, 0);
    else { assert.notEqual(result.status, 0); assert.deepEqual(result.calls, []); }
  }
});

const deployScript = readFileSync(join(root, "deploy/一键部署.sh"), "utf8");

function deployFunction(name: string) {
  const source = deployScript.match(new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?^\\}`, "m"))?.[0];
  assert.ok(source, `Deployment function ${name} must exist`);
  return source;
}

function rollback(overrides: NodeJS.ProcessEnv = {}) {
  // Execute production rollback functions, never source the deploy entrypoint.
  return runHelper(`
source deploy/lib/release-safety.sh
${stagedInspect}
TEST_INTERNAL_STARTED=0
# Wrap the real guards only to trace their call sites; preserve each decision.
eval "$(declare -f rollback_database_is_unchanged | sed '1s/rollback_database_is_unchanged/actual_rollback_database_is_unchanged/')"
eval "$(declare -f classify_application_rollback_scope | sed '1s/classify_application_rollback_scope/actual_classify_application_rollback_scope/')"
eval "$(declare -f publication_rollback_is_compatible | sed '1s/publication_rollback_is_compatible/actual_publication_rollback_is_compatible/')"
rollback_database_is_unchanged() { record guard-migration; actual_rollback_database_is_unchanged "$@"; }
classify_application_rollback_scope() { record guard-product; actual_classify_application_rollback_scope "$@"; }
publication_rollback_is_compatible() { record guard-publication; actual_publication_rollback_is_compatible "$@"; }
ROLLBACK_DONE=0
ROLLBACK_BACKEND=fixture-backend-rollback
ROLLBACK_FRONTEND=fixture-frontend-rollback
ROLLBACK_WORD_WORKER=""
ROLLBACK_IMAGE_SANITIZER=""
ROLLBACK_SEARXNG_SETTINGS=""
ROLLBACK_STATE_DIR="$TMPDIR"
ROLLBACK_EVAL_IDENTITY_VALID=0
ROLLBACK_MIGRATION_LEDGER_COUNT=57
ROLLBACK_MIGRATION_WINDOW_ENTERED=1
ROLLBACK_PREEXISTING_PARTIAL=0
ROLLBACK_PENDING_MIGRATIONS="$TEST_PENDING_MIGRATIONS"
ROLLBACK_PRODUCT_BATCH_RUN_COUNT=0
ROLLBACK_NEW_APPLICATION_STARTED=1
BACKEND_IMAGE=fixture-backend-current
FRONTEND_IMAGE=fixture-frontend-current
warn() { :; }
sleep() { record unexpected-health-wait; return 1; }
publication_service_is_stopped() { record "verify-stop $1"; [ "$1" != "$TEST_VERIFY_STOP_FAIL" ]; }
publication_database_state_strict() { record scan-publication; [ "$TEST_SCAN_FAIL" = 0 ] || return 89; printf '%s' "$TEST_DB_STATE"; }
publication_protocol_for_image() { record "target-probe $1"; printf '%s' "$TEST_TARGET_CAPABILITY"; }
publication_protocol_for_container() {
  record "runtime-probe $1"
  if [ "$TEST_RUNTIME_FAIL" = "$1" ]; then return 88; fi
  printf '%s' "$TEST_TARGET_CAPABILITY"
}
migration_ledger_count_strict() { record scan-migration; printf '%s' "$TEST_LEDGER"; }
product_batch_run_count_strict() { record scan-product; printf '%s' "$TEST_PRODUCT_COUNT"; }
persist_forward_fix_evidence() { record evidence; }
rollback_startup_failed() { record startup-failed; actual_rollback_startup_failed; }
compose() {
  local service="\${@: -1}"
  case "$1" in
    stop) record "stop $service"; [ "$service" != "$TEST_STOP_FAIL" ] ;;
    up)
      record "up $*"
      case " $* " in *" --no-deps "*) ;; *) return 87 ;; esac
      case " $* " in
        *" frontend "*) [ "$TEST_START_FAIL" != frontend ] ;;
        *)
          case " $* " in *" --no-start "*) ;; *) return 80 ;; esac
          [ "$TEST_CREATE_FAIL" = 0 ] ;;
      esac ;;
    start)
      record "start $*"
      TEST_INTERNAL_STARTED=1
      [ "$TEST_START_FAIL" != internal ] ;;
    ps)
      if [ "$2" = -a ]; then
        record "staged-ps $service"
        [ "$TEST_STAGED_FAIL" != "ps-$service" ] || return 81
      fi
      case "$service" in backend) printf '%s' "$TEST_BACKEND_ID" ;; ingestion-worker) printf '%s' "$TEST_WORKER_ID" ;; *) printf '%s' "$TEST_FRONTEND_ID" ;; esac ;;
    exec) record public-health; printf '%s' '{"ok":true}' ;;
    *) record "UNEXPECTED compose $*"; return 97 ;;
  esac
}
docker() {
  case "$1" in
    image) record target-image; printf '%s' "$TEST_IMAGE" ;;
    tag) record "tag $2" ;;
    run) record optional-worker-probe; return 1 ;;
    inspect)
      if [ "$TEST_INTERNAL_STARTED" = 0 ]; then staged_inspect "$@"; return $?; fi
      case "$3" in
        *State.Status*) printf running ;;
        *State.Health*) printf healthy ;;
        *Image*) record "runtime-image \${@: -1}"; printf '%s' "$TEST_IMAGE" ;;
        *) record "UNEXPECTED docker $*"; return 97 ;;
      esac ;;
    *) record "UNEXPECTED docker $*"; return 97 ;;
  esac
}
${deployFunction("stop_application_services_fail_closed")}
${deployFunction("rollback_startup_failed").replace(/^rollback_startup_failed/, "actual_rollback_startup_failed")}
${deployFunction("restore_rollback_images")}
if restore_rollback_images; then
  printf '%s' "$ROLLBACK_APPLICATION_SCOPE"
else
  exit 1
fi
`, [], { ...stagedDefaults, TEST_IMAGE: imageId, TEST_FRONTEND_ID: "3".repeat(64),
    TEST_DB_STATE: "0:1:0:0", TEST_TARGET_CAPABILITY: "V1", TEST_STOP_FAIL: "", TEST_VERIFY_STOP_FAIL: "",
    TEST_SCAN_FAIL: "0", TEST_LEDGER: "57", TEST_PENDING_MIGRATIONS: "0", TEST_PRODUCT_COUNT: "0",
    TEST_RUNTIME_FAIL: "", TEST_START_FAIL: "", TEST_CREATE_FAIL: "0", ...overrides });
}

const allServices = [...services, "index-worker", "summary-worker", "revision-worker", "eval-worker",
  "graph-update-worker", "word-worker", "image-worker", "image-sanitizer"];
const rollbackStops = allServices.flatMap((service) => [`stop ${service}`, `verify-stop ${service}`]);

test("actual rollback freezes every writer before DB inspection and attests internal services before frontend", () => {
  for (const [capability, state] of [["V1", "0:1:0:0"], ["LEGACY", "5:0:0:0"]]) {
    const result = rollback({ TEST_TARGET_CAPABILITY: capability, TEST_DB_STATE: state });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "FULL");
    const beforeStartup = [...rollbackStops, "scan-publication", "target-image", `target-probe ${imageId}`,
      "scan-migration", "guard-migration", "scan-product", "guard-product", "guard-publication",
      "tag fixture-backend-rollback", "tag fixture-frontend-rollback"];
    assert.deepEqual(result.calls.slice(0, beforeStartup.length), beforeStartup);
    const starts = result.calls.filter((call) => call.startsWith("up "));
    assert.equal(starts.length, 2);
    assert.match(starts[0]!, /--no-start/);
    assert.doesNotMatch(starts[0]!, /\bfrontend\b/);
    assert.match(starts[0]!, /\bbackend ingestion-worker\b/);
    assert.match(starts[1]!, /--no-deps.*\bfrontend$/);
    const startCalls = result.calls.filter((call) => call.startsWith("start "));
    assert.deepEqual(startCalls, ["start start backend ingestion-worker"]);
    assert.deepEqual(result.calls.slice(result.calls.indexOf(starts[0]!) + 1, result.calls.indexOf(startCalls[0]!)), stagedCalls);
    assert.ok(result.calls.indexOf(startCalls[0]!) < result.calls.indexOf(`runtime-probe ${backendId}`));
    assert.ok(result.calls.indexOf(`runtime-probe ${workerId}`) < result.calls.indexOf(starts[1]!));
    assert.ok(!result.calls.includes("startup-failed"));
  }
});

test("actual rollback attempts all stops after one failure but never scans DB, probes targets or starts images", () => {
  for (const variable of ["TEST_STOP_FAIL", "TEST_VERIFY_STOP_FAIL"]) {
    for (const service of ["frontend", "backend", "ingestion-worker", "image-sanitizer"]) {
      const result = rollback({ [variable]: service });
      assert.notEqual(result.status, 0, `${variable} ${service}`);
      assert.deepEqual(result.calls, [...rollbackStops, "evidence", "startup-failed", ...rollbackStops]);
      assert.match(result.rollbackFailure, /^rollback_failed_at=/);
    }
  }
});

test("actual rollback combines publication, migration and product gates without retagging or restarting on rejection", () => {
  const rejected: NodeJS.ProcessEnv[] = [
    { TEST_TARGET_CAPABILITY: "LEGACY", TEST_DB_STATE: "0:1:0:0" },
    { TEST_TARGET_CAPABILITY: "LEGACY", TEST_DB_STATE: "0:0:1:0" },
    { TEST_DB_STATE: "0:0:0:1" }, { TEST_DB_STATE: "" }, { TEST_DB_STATE: "0:0:0:0\n0:0:0:0" },
    { TEST_TARGET_CAPABILITY: "UNKNOWN" }, { TEST_SCAN_FAIL: "1" },
    { TEST_LEDGER: "58" }, { TEST_LEDGER: "", TEST_PENDING_MIGRATIONS: "1" },
    { TEST_PENDING_MIGRATIONS: "1" }, { TEST_PRODUCT_COUNT: "1" }, { TEST_PRODUCT_COUNT: "unknown" }
  ];
  for (const fixture of rejected) {
    const result = rollback(fixture);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "FAIL_CLOSED", JSON.stringify(fixture));
    assert.deepEqual(result.calls.slice(0, rollbackStops.length), rollbackStops);
    assert.ok(result.calls.includes("evidence"));
    assert.ok(!result.calls.some((call) => /^(?:tag|up|start|runtime-probe) /.test(call)), result.calls.join("\n"));
  }
});

test("actual rollback refuses frontend exposure after internal startup or either runtime attestation fails", () => {
  for (const fixture of [{ TEST_START_FAIL: "internal" }, { TEST_RUNTIME_FAIL: backendId }, { TEST_RUNTIME_FAIL: workerId }]) {
    const result = rollback(fixture);
    assert.notEqual(result.status, 0, JSON.stringify(fixture));
    assert.ok(result.calls.includes("startup-failed"));
    assert.deepEqual(result.calls.slice(result.calls.indexOf("startup-failed") + 1), rollbackStops);
    assert.match(result.rollbackFailure, /^rollback_failed_at=/);
    assert.ok(!result.calls.some((call) => call.startsWith("up ") && /\bfrontend\b/.test(call)));
    assert.ok(!result.calls.includes("public-health"));
  }
});

const protocolHarness = `
docker() {
  case "$1" in
    image)
      record "resolve \${@: -1}"
      [ "$TEST_RESOLVE_FAIL" = 0 ] || return 86
      printf '%s' "$TEST_IMAGE" ;;
    run|exec)
      record "$*"
      cat > "$PUBLICATION_TEST_STDIN"
      [ "$TEST_PROBE_FAIL" = 0 ] || return 85
      printf '%s' "$TEST_CAPABILITY" ;;
    *) record "UNEXPECTED docker $*"; return 97 ;;
  esac
}
if capability="$("$1" "$2")"; then printf '%s' "$capability"; else exit 1; fi
`;

function probe(mode: "image" | "container", overrides: NodeJS.ProcessEnv = {}) {
  return runHelper(protocolHarness, [`publication_protocol_for_${mode}`, mode === "image" ? "fixture:mutable" : backendId], {
    TEST_IMAGE: imageId, TEST_RESOLVE_FAIL: "0", TEST_PROBE_FAIL: "0", TEST_CAPABILITY: "V1", ...overrides });
}

test("target image probe resolves immutable SHA and supplies trusted host source without volumes/network", () => {
  const result = probe("image");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "V1");
  assert.equal(result.calls[0], "resolve fixture:mutable");
  const run = result.calls[1]!;
  assert.match(run, /--pull never --network none --read-only/);
  assert.match(run, /--user 1000:1000 --cap-drop ALL --security-opt no-new-privileges/);
  assert.match(run, /--entrypoint node sha256:[0-9a-f]{64} --input-type=module - \/app\/backend\/dist$/);
  assert.ok(run.includes(imageId));
  assert.doesNotMatch(run, /fixture:mutable|--env|--volume|--mount|\s-[ev]\s/);
  assert.equal(result.probe, readFileSync(join(root, "backend/scripts/probe-publication-protocol.mjs"), "utf8"));
});

test("runtime container probe supplies the same trusted source against actual dist", () => {
  const result = probe("container");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "V1");
  assert.deepEqual(result.calls, [`exec -i ${backendId} node --input-type=module - /app/backend/dist`]);
  assert.equal(result.probe, readFileSync(join(root, "backend/scripts/probe-publication-protocol.mjs"), "utf8"));
});

test("image/container probe rejects failures and unknown output without falling back to LEGACY", () => {
  for (const mode of ["image", "container"] as const) {
    assert.equal(probe(mode, { TEST_CAPABILITY: "LEGACY" }).stdout, "LEGACY");
    for (const capability of ["", "UNKNOWN", "V2", "v1", "V1\nLEGACY", "warning\nV1", "V1 "]) {
      const result = probe(mode, { TEST_CAPABILITY: capability });
      assert.notEqual(result.status, 0, `${mode} ${JSON.stringify(capability)}`);
      assert.equal(result.stdout, "");
    }
    const failed = probe(mode, { TEST_PROBE_FAIL: "1" });
    assert.notEqual(failed.status, 0);
    assert.equal(failed.stdout, "");
  }
  for (const fixture of [{ TEST_RESOLVE_FAIL: "1" }, { TEST_IMAGE: "" }, { TEST_IMAGE: "fixture:latest" },
    { TEST_IMAGE: imageId.toUpperCase() }, { TEST_IMAGE: `${imageId}\n${alternateImageId}` }]) {
    const result = probe("image", fixture);
    assert.notEqual(result.status, 0);
    assert.deepEqual(result.calls, ["resolve fixture:mutable"]);
  }
});

function deploySection(start: string, end: string) {
  const from = deployScript.indexOf(start);
  const to = deployScript.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, "Production deployment section must exist");
  return deployScript.slice(from, to);
}

function newStartup(overrides: NodeJS.ProcessEnv = {}) {
  const stubs = pairHarness.slice(0, pairHarness.indexOf('if verify_publication_runtime_pair'));
  return runHelper(`${stubs}
${stagedInspect}
TEST_INTERNAL_STARTED=0
eval "$(declare -f docker | sed '1s/docker/runtime_docker/')"
docker() {
  if [ "$TEST_INTERNAL_STARTED" = 0 ]; then staged_inspect "$@"; else runtime_docker "$@"; fi
}
RESEARCH_EVAL_RUNTIME_IMAGE_DIGEST="$1"
compose() {
  local service="\${@: -1}"
  case "$1" in
    up)
      record "up $*"
      case " $* " in
        *" frontend "*) [ "$TEST_START_FAIL" != frontend ] ;;
        *)
          case " $* " in *" --no-start "*) ;; *) return 80 ;; esac
          [ "$TEST_CREATE_FAIL" = 0 ] ;;
      esac ;;
    start)
      record "start $*"
      TEST_INTERNAL_STARTED=1
      [ "$TEST_START_FAIL" != internal ] ;;
    ps)
      if [ "$2" = -a ]; then
        record "staged-ps $service"
        [ "$TEST_STAGED_FAIL" != "ps-$service" ] || return 81
      else
        record "ps $service"
        [ "$TEST_PAIR_FAIL" != "ps-$service" ] || return 92
      fi
      case "$service" in backend) printf '%s' "$TEST_BACKEND_ID" ;; ingestion-worker) printf '%s' "$TEST_WORKER_ID" ;; esac ;;
    *) record "UNEXPECTED compose $*"; return 97 ;;
  esac
}
die() { record rejected; exit 84; }
restore_rollback_images() { record rollback; ROLLBACK_APPLICATION_SCOPE=FULL; }
${deploySection("application_internal_services=(", "# Shell ")}
record startup-complete
`, [imageId], { ...stagedDefaults, TEST_BACKEND_IMAGE: imageId,
    TEST_WORKER_IMAGE: imageId, TEST_BACKEND_CAPABILITY: "V1", TEST_WORKER_CAPABILITY: "V1",
    TEST_PAIR_FAIL: "", TEST_START_FAIL: "", TEST_CREATE_FAIL: "0", ...overrides });
}

test("actual new-release startup exposes frontend with no dependencies only after both internal attestations", () => {
  const result = newStartup();
  assert.equal(result.status, 0, result.stderr);
  const starts = result.calls.filter((call) => call.startsWith("up "));
  assert.equal(starts.length, 2);
  assert.match(starts[0]!, /--no-start/);
  assert.doesNotMatch(starts[0]!, /\bfrontend\b/);
  assert.match(starts[1]!, /--no-deps.*\bfrontend$/);
  const startCalls = result.calls.filter((call) => call.startsWith("start "));
  assert.equal(startCalls.length, 1);
  assert.deepEqual(result.calls, [starts[0], ...stagedCalls, startCalls[0], ...pairCalls, starts[1], "startup-complete"]);
});

test("actual new-release startup never opens frontend after internal start or identity/capability failure", () => {
  for (const fixture of [{ TEST_START_FAIL: "internal" }, { TEST_BACKEND_IMAGE: alternateImageId },
    { TEST_WORKER_IMAGE: alternateImageId }, { TEST_BACKEND_CAPABILITY: "LEGACY" },
    { TEST_WORKER_CAPABILITY: "UNKNOWN" }, { TEST_PAIR_FAIL: `probe-${workerId}` }]) {
    const result = newStartup(fixture);
    assert.notEqual(result.status, 0, JSON.stringify(fixture));
    assert.ok(result.calls.includes("rejected"));
    assert.ok(!result.calls.some((call) => call.startsWith("up ") && /\bfrontend\b/.test(call)));
    assert.ok(!result.calls.includes("startup-complete"));
  }
  const frontendFailure = newStartup({ TEST_START_FAIL: "frontend" });
  assert.notEqual(frontendFailure.status, 0);
  assert.ok(frontendFailure.calls.includes("rejected"));
  assert.ok(!frontendFailure.calls.includes("startup-complete"));
});

const stagedStartupFaults: NodeJS.ProcessEnv[] = [
  { TEST_CREATE_FAIL: "1" },
  ...["TEST_BACKEND", "TEST_WORKER"].flatMap((prefix) => [
    { [`${prefix}_ID`]: "" }, { [`${prefix}_ID`]: `${backendId}\n${workerId}` },
    { [`${prefix}_STAGED_IMAGE`]: alternateImageId },
    ...["running", "paused", "restarting"].map((state) => ({ [`${prefix}_STAGED_STATE`]: state })),
    ...invalidLaunches(prefix === "TEST_BACKEND" ? backendCommand : workerCommand).map((tuple) => ({ [`${prefix}_LAUNCH`]: tuple })),
    ...[...conflictingMounts, ...unknownMounts].map((mount) => ({ [`${prefix}_MOUNTS`]: mount }))
  ]),
  ...["ps-backend", "ps-ingestion-worker", ...[backendId, workerId].flatMap((id) =>
    ["state", "image", "launch", "mounts"].map((kind) => `${kind}-${id}`))].map((failure) => ({ TEST_STAGED_FAIL: failure }))
];

test("actual forward deployment never starts either writer after staging creation or staged gate failure", () => {
  for (const fixture of stagedStartupFaults) {
    const result = newStartup(fixture);
    assert.notEqual(result.status, 0, JSON.stringify(fixture));
    assert.ok(result.calls.includes("rejected"));
    assert.ok(!result.calls.some((call) => call.startsWith("start ")), result.calls.join("\n"));
    assert.ok(!result.calls.some((call) => call.startsWith("up ") && /\bfrontend\b/.test(call)));
    assert.ok(!result.calls.some((call) => call.startsWith("probe ")));
  }
});

test("actual rollback never starts either writer after staging creation or staged gate failure", () => {
  for (const fixture of stagedStartupFaults) {
    const result = rollback(fixture);
    assert.notEqual(result.status, 0, JSON.stringify(fixture));
    assert.ok(result.calls.includes("startup-failed"));
    assert.deepEqual(result.calls.slice(result.calls.indexOf("startup-failed") + 1), rollbackStops);
    assert.ok(!result.calls.some((call) => call.startsWith("start ")), result.calls.join("\n"));
    assert.ok(!result.calls.some((call) => call.startsWith("up ") && /\bfrontend\b/.test(call)));
    assert.ok(!result.calls.some((call) => call.startsWith("runtime-probe ")));
  }
});

test("actual deployment quiesces publication writers for NOOP and PENDING before scanning their rows", () => {
  const stubs = stopHarness.slice(0, stopHarness.indexOf("if quiesce_publication_writers"));
  const section = deploySection("\nquiesce_publication_writers ", "\nWRITER_QUIESCE_SERVICES=");
  for (const migration of ["NOOP", "PENDING"]) {
    for (const failure of ["", "backend", "ingestion-worker"]) {
      const result = runHelper(`${stubs}
MIGRATION_PLAN="$1"
die() { record rejected; exit 83; }
publication_database_state_strict() { record scan-publication; printf '0:0:0:0'; }
${section}
record boundary-complete
`, [migration], { TEST_STOP_FAIL: failure, TEST_PS_FAIL: "", TEST_INSPECT_FAIL: "", TEST_ABSENT: "",
        TEST_STATE_SERVICE: "", TEST_STATE: "exited" });
      if (failure) {
        assert.notEqual(result.status, 0, `${migration} ${failure}`);
        assert.ok(!result.calls.includes("scan-publication"));
        assert.ok(!result.calls.includes("boundary-complete"));
      } else {
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(result.calls, [...stoppedCalls, "scan-publication", "boundary-complete"]);
      }
    }
  }
});
