// Only the CX-020 Actions push job may run this suite. Prerequisites: the
// pinned checkout, npm ci, hosted Ubuntu with Python 3/libpq, and the job's
// disposable loopback service. Repeat via a rerun of that exact workflow SHA:
// node --conditions=react-server --test --test-reporter=tap tests/cx-020-reference-integration.mjs
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import test from "node:test";
import { drizzle } from "drizzle-orm/pg-proxy";

import { readCurrentCreativeReferences } from "../src/server/ai/creative-reference-reader.ts";
import { readCreativeReferenceTechniques } from "../src/server/ai/creative-reference-snapshot.ts";
import { inspectCreativeMaterial } from "../src/server/ai/creative-references.ts";

const env = process.env;
const reconciliation = env.GITHUB_REF === "refs/heads/feature/cx-023-reference-decision-reconciliation";
const persistence = reconciliation || env.GITHUB_REF === "refs/heads/feature/cx-022-reference-decision-persistence";
const migration = "drizzle/0008_creative_reference_storage.sql";
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();

function preflight() {
  assert.ok(process.platform === "linux" && env.GITHUB_ACTIONS === "true" && env.CI === "true");
  assert.equal(env.RUNNER_ENVIRONMENT, "github-hosted");
  assert.equal(env.GITHUB_EVENT_NAME, "push");
  assert.equal(env.GITHUB_JOB, "snapshot");
  assert.equal(env.GITHUB_REPOSITORY, "tayken05/cloud-engineering-agent");
  if (!persistence) assert.equal(env.GITHUB_REF, "refs/heads/feature/cx-020-actions-reference-integration");
  assert.equal(env.CX020_ENDPOINT, "127.0.0.1:55432");
  assert.ok(/^[a-f0-9]{64}$/.test(env.POSTGRES_PASSWORD ?? ""));
  assert.equal(git("rev-parse", "HEAD"), env.GITHUB_SHA);
  const blob = "50e47c4800dd40dd7acdb26775f1b850644503aa";
  assert.equal(git("rev-parse", "HEAD:" + migration), blob);
  assert.equal(git("hash-object", migration), blob);
  const bytes = readFileSync(migration);
  assert.equal(createHash("sha256").update(bytes).digest("hex"),
    "8c3a17cc592402d15b7a67597f70dedaa26f967d763daba2ca3f5022a6d3c980");
  return bytes.toString("utf8").split("--> statement-breakpoint").filter((part) => part.trim());
}

// Requests are sequential, with two independent backend sessions. The bridge
// receives neither the runner environment nor connection strings from callers.
async function withSessions(work, token) {
  const child = spawn("/usr/bin/python3", ["-I", "-B", "-u", "tests/cx-020-libpq.py"], {
    env: { CX020_BRIDGE: "hosted", RUNNER_ENVIRONMENT: env.RUNNER_ENVIRONMENT,
      GITHUB_REPOSITORY: env.GITHUB_REPOSITORY, GITHUB_REF: env.GITHUB_REF, CX020_ENDPOINT: env.CX020_ENDPOINT }, stdio: ["pipe", "pipe", "ignore"], timeout: 90000,
  });
  const closed = once(child, "close");
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  child.stdin.write(token + "\n");
  const session = (id) => async (sql, params = []) => {
    child.stdin.write(JSON.stringify([id, sql, params]) + "\n");
    const line = await lines.next();
    assert.ok(!line.done, "libpq session unavailable");
    const response = JSON.parse(line.value);
    if (response.error) throw new Error("SQLSTATE " + response.error);
    return response.rows;
  };
  try {
    await work(session(0), session(1));
  } finally {
    child.stdin.end();
    const [code] = await closed;
    assert.equal(code, 0, "bridge or transaction cleanup failed");
    console.log("Both sessions idle and closed");
  }
}

const heads = "creative_reference_heads";
const revisions = "creative_reference_revisions";
const reviews = "creative_reference_reviews";
const binding = "owner_id,source_id,revision,project,purpose,policy_revision,fingerprint,rights,effective_at,expires_at";
const owner = "fixtureA";
const other = "fixtureB";
const key = "shared";
const until = Date.now() + 3600000;

async function seed(write, id, source, version, expiry = until) {
  const ocr = "Synthetic scene " + id + version;
  const { fingerprint } = inspectCreativeMaterial({ ocr });
  await write(`INSERT INTO ${revisions} (${binding},ocr,quarantined)
    VALUES ($1,$2,$3,'cloud-x','creative-inspiration',3,$4,'observation-only',1,$5,$6,false)`,
    [id, source, version, fingerprint, expiry, ocr]);
  await write(`INSERT INTO ${heads} VALUES ($1,$2,$3)
    ON CONFLICT (owner_id,source_id) DO UPDATE SET revision=excluded.revision`, [id, source, version]);
}

async function approve(write, id, source, version, label) {
  await write(`INSERT INTO ${reviews} (${binding},decision,observation)
    SELECT ${binding},'approved',$4 FROM ${revisions} WHERE owner_id=$1 AND source_id=$2 AND revision=$3`,
    [id, source, version, label]);
}

// Check completion and raw positional fields OUTSIDE the adapter's catch.
// Never emit the underlying material or the SQL parameter values.
async function check(read, id, labels, size, inspect = () => {}) {
  let calls = 0;
  let result;
  const db = drizzle(async (sql, params, method) => {
    calls++;
    assert.ok(method === "all" && params.length === 2 && params[0] === id && params[1] === 101);
    result = await read(sql, params);
    return { rows: result };
  });
  const actual = await readCreativeReferenceTechniques(db, id, 3, Date.now());
  assert.equal(calls, 1);
  assert.equal(result?.length, size, "real parameterised SELECT must complete");
  for (const row of result) {
    assert.equal(row.length, 34);
    assert.ok(row[0] === id && row[3] === id && row[1] === row[4] && row[2] === row[5]);
    if (row[22] !== null) assert.ok(row[22] === id && row[23] === row[1] && row[24] === row[2]);
    inspect(row);
  }
  assert.deepEqual(actual, labels);
}

async function verifyDatabase(session) {
  const [[pid, expected, empty, version]] = await session(`SELECT pg_backend_pid(),
    current_database()='cx_snapshot' AND current_user='cx_fixture' AND session_user=current_user
      AND inet_server_port()=5432 AND current_setting('server_version_num')::int=160016,
    NOT EXISTS (SELECT FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname NOT LIKE 'pg_%' AND n.nspname <> 'information_schema'),
    current_setting('server_version')`);
  assert.ok(expected && empty);
  console.log("Fresh PostgreSQL", version);
  return pid;
}

async function authorization(read) {
  const tables = [heads, revisions, reviews];
  await read("CREATE ROLE cx_unprivileged NOLOGIN NOSUPERUSER NOBYPASSRLS");
  for (const table of tables) {
    const [[secure]] = await read(`SELECT relrowsecurity AND relowner=current_user::regrole
      AND NOT EXISTS (SELECT FROM pg_policy WHERE polrelid=c.oid)
      AND NOT has_table_privilege('cx_unprivileged',c.oid,'SELECT')
      AND NOT EXISTS (SELECT FROM aclexplode(coalesce(relacl,acldefault('r',relowner))) a
                      WHERE a.grantee<>relowner)
      FROM pg_class c WHERE c.oid=$1::regclass`, [table]);
    assert.ok(secure);
  }
  await read("SET ROLE cx_unprivileged");
  try {
    for (const table of tables) await assert.rejects(read("SELECT 1 FROM " + table), /SQLSTATE 42501/);
  } finally {
    await read("RESET ROLE");
  }

  // Built-in read access without BYPASSRLS separates default denial from
  // missing table privileges. No GRANT or policy change is needed.
  await read("SET ROLE pg_read_all_data");
  try {
    for (const table of tables) {
      const [[restricted]] = await read(`SELECT NOT rolsuper AND NOT rolbypassrls
        AND row_security_active($1::regclass) AND has_table_privilege($1::regclass,'SELECT')
        FROM pg_roles WHERE rolname=current_user`, [table]);
      assert.ok(restricted);
      assert.equal((await read("SELECT 1 FROM " + table)).length, 0);
    }
    await check(read, owner, [], 0);
  } finally {
    await read("RESET ROLE");
  }
}

async function concurrency(read, write) {
  const old = (row) => assert.ok(row[2] === 1 && row[24] === 1 && row[12] === row[31]);
  const advanced = (row) => assert.ok(row[2] === 2 && row.slice(22).every((field) => field === null));

  // Each awaited response is a barrier. First check ordinary READ COMMITTED
  // during an open write. Then pin a reader snapshot across the writer commit.
  await write("BEGIN");
  await seed(write, owner, key, 2);
  await check(write, owner, [], 1, advanced);
  await check(read, owner, ["callback"], 1, old);
  await read("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  await check(read, owner, ["callback"], 1, old);
  await write("COMMIT");
  await check(read, owner, ["callback"], 1, old);
  await read("COMMIT");
  await check(read, owner, [], 1, advanced);
  await approve(write, owner, key, 2, "quiet_ending");
  await check(read, owner, ["quiet_ending"], 1, (row) => {
    assert.ok(row[2] === 2 && row[24] === 2 && row[12] === row[31]);
  });
  await write("BEGIN");
  await write(`UPDATE ${reviews} SET decision='withdrawn', observation=NULL WHERE owner_id=$1 AND revision=2`, [owner]);
  await check(read, owner, ["quiet_ending"], 1);
  await write("COMMIT");
  await check(read, owner, [], 1, (row) => assert.ok(row[32] === "withdrawn" && row[33] === null));
}

const enabled = env.CX020_OPT_IN === "hosted-only";
test("CX-020 PostgreSQL snapshot", { skip: !enabled, timeout: 105000 }, async (t) => {
  const statements = preflight();
  assert.equal(statements.length, 8);
  assert.equal(await readCurrentCreativeReferences(owner), null);
  console.log("Verified pushed checkout and pinned migration blob and SHA-256");
  const token = env.POSTGRES_PASSWORD;
  delete env.POSTGRES_PASSWORD;
  await withSessions(async (read, write) => {
    const reader = await verifyDatabase(read);
    const writer = await verifyDatabase(write);
    assert.notEqual(reader, writer);
    await write("BEGIN");
    for (const statement of statements) await write(statement);
    await write("COMMIT");

    console.log("Applied eight reviewed statements to the empty database");
    await seed(write, owner, key, 1);
    await seed(write, other, key, 1);
    await approve(write, owner, key, 1, "callback");
    await approve(write, other, key, 1, "visual_contrast");

    await t.test("privileged fixture owner: real bigint, boolean, nullable fields and owner filtering", async () => {
      await check(read, owner, ["callback"], 1, (row) => {
        assert.ok(row[10] === "1" && row[11] === String(until));
        assert.ok(row[13] === null && typeof row[16] === "string");
        assert.ok(row.slice(19, 22).every((value) => value === false));
      });
      await check(read, other, ["visual_contrast"], 1);
    });

    await t.test("no grants to outsiders, no policies and default denial even with read privileges", async () => {
      await authorization(read);
      await check(read, owner, ["callback"], 1);
    });

    await t.test("foreign keys reject cross-owner and wrong-revision approval bindings", async () => {
      for (const change of ["owner_id='absent'", "revision=7"]) {
        await assert.rejects(write(`UPDATE ${reviews} SET ${change} WHERE owner_id=$1`, [owner]), /SQLSTATE 23503/);
      }
      await assert.rejects(write(`UPDATE ${reviews} SET fingerprint=(
        SELECT fingerprint FROM ${revisions} WHERE owner_id=$1) WHERE owner_id=$2`, [other, owner]), /SQLSTATE 23503/);
      await check(read, "absent", [], 0);
      await check(read, other, ["visual_contrast"], 1);
    });

    await t.test("two backends: uncommitted advance, stable snapshot, fresh approval and withdrawal", async () => {
      await concurrency(read, write);
    });

    await t.test("revoked, deleted and expired grants cannot produce labels", async () => {
      for (const flag of ["revoked", "deleted"]) {
        await seed(write, flag, key, 1);
        await approve(write, flag, key, 1, "callback");
        await check(read, flag, ["callback"], 1);
        await write(`UPDATE ${revisions} SET ${flag}=true, ocr=NULL WHERE owner_id=$1`, [flag]);
        await check(read, flag, [], 1, (row) => assert.ok(row[16] === null && row[flag === "revoked" ? 19 : 20]));
      }
      await seed(write, "expired", key, 1, 2);
      await approve(write, "expired", key, 1, "callback");
      await check(read, "expired", [], 1, (row) => assert.ok(row[11] === "2" && row[32] === "approved"));
    });

    await t.test("100 actual rows accepted and 101 rejected without truncation", async () => {
      await write("BEGIN");
      for (let i = 0; i < 100; i++) await seed(write, "boundary", String(i), 1);
      await approve(write, "boundary", "0", 1, "callback");
      await write("COMMIT");
      await check(read, "boundary", ["callback"], 100);
      await seed(write, "boundary", "overflow", 1);
      await check(read, "boundary", [], 101);
    });

    if (persistence) {
      // A second bridge lets a blocked backend wait while the holder
      // independently observes the lock and commits.
      const { testPersistence } = await import("./cx-022-reference-integration.mjs");
      await withSessions(async (rival) => {
        await testPersistence(t, { read, write, rival, seed, check, until, reconciliation });
      }, token);
    }
  }, token);
});
