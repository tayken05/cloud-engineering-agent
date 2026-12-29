import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { drizzle } from "drizzle-orm/pg-proxy";
import { generateDraft, generateIdeaBatch, preparePost } from "../src/features/ai-content/service.ts";
import { readAiRuntimeConfig } from "../src/server/ai/config.ts";

// Only the SDK and transaction boundary are replaced. No credentials or database.
const hooks = registerHooks({
  resolve(name, context, next) {
    if (name.startsWith("@/") && name !== "@/server/db/transaction") {
      return next(new URL("../src/" + name.slice(2) + ".ts", import.meta.url).href, context);
    }
    const mock =
      name === "@/server/db/transaction"
        ? "export const withDatabaseTransaction = fn => fn(globalThis.testTx)"
        : name === "openai"
          ? "export default globalThis.TestClient"
          : null;
    return mock ? { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(mock) } : next(name, context);
  },
});
let answer, attempts;
globalThis.TestClient = class {
  static APIConnectionTimeoutError = class extends Error {};
  constructor(options) {
    this.responses = {
      create: async (_, request) => {
        attempts.push([options.maxRetries, request.maxRetries]);
        if (answer instanceof Error) throw answer;
        return answer;
      },
    };
  }
};
const { createOpenAiProvider } = await import("../src/server/ai/openai-provider.ts");
const { PostgresAiRunStore, getAiMonthlyCommittedMicrousd } = await import("../src/server/ai/repository.ts");
hooks.deregister();

const config = readAiRuntimeConfig({ AI_GENERATION_ENABLED: "true", AI_MONTHLY_BUDGET_USD: "1", AI_MAX_RETRIES: "2" });
const ownerId = "fixture-owner";
const idempotencyKey = "fixture-key-123456789";
const usage = { input_tokens: 400, output_tokens: 600, total_tokens: 1000 };
const pass = {
  worthPublishing: false,
  candidates: [],
  selectedCandidateIndex: null,
  selectionRationale: "No supported opportunity.",
  idea: null,
  draft: null,
};
const response = { id: "resp_fixture", status: "completed", usage, output_text: JSON.stringify(pass) };

function fixture(value = response) {
  answer = value;
  attempts = [];
  const store = {
    receipts: [],
    completed: [],
    failed: [],
    async begin(input) {
      const duplicate = !!this.started;
      if (!duplicate) this.hold = input.reservationMicrousd;
      this.started = input;
      return { duplicate, runId: "fixture-run" };
    },
    get committed() {
      return this.receipts[0]?.estimatedCostMicrousd ?? this.hold;
    },
    async recordReceipt(input) {
      this.receipts.push(input);
    },
    async complete(input) {
      this.completed.push(input);
    },
    async fail(input) {
      this.failed.push(input);
      if (input.noDispatch) this.hold = 0;
    },
  };
  return {
    config,
    ownerId,
    store,
    provider: createOpenAiProvider(config, "fixture"),
    evidence: [],
    creativeMemory: [],
    existingSubjects: [],
    existingContent: [],
    angle: "",
    subject: "",
    idea: null,
    draft: {
      formatId: "threads-learning-series",
      caption: "",
      explanation: "",
      moderatorNotes: "",
      pollOptions: [],
      threadPosts: [],
    },
    intent: "develop_current",
    idempotencyKey,
    request: {
      idempotencyKey,
      direction: "",
      audience: null,
      batchSize: 3,
      contentObjective: "Teach",
      formatId: null,
      researchPath: "news",
      topic: "systems",
    },
  };
}

for (const generate of [generateIdeaBatch, preparePost, generateDraft]) {
  test(generate.name + " accounts before malformed JSON, incomplete and editorial rejection", async () => {
    for (const changes of [{ output_text: "{" }, { status: "incomplete", incomplete_details: {} }, { output_text: "{}" }]) {
      const input = fixture({ ...response, ...changes });
      await assert.rejects(generate(input));
      assert.deepEqual(input.store.receipts, [
        {
          ownerId,
          runId: "fixture-run",
          responseId: response.id,
          inputTokens: 400,
          outputTokens: 600,
          estimatedCostMicrousd: 170,
        },
      ]);
      assert.equal(input.store.committed, 170);
      assert.equal(input.store.completed.length, 0);
      assert.equal(input.store.failed.length, 1);
      assert.equal((await generate(input)).duplicate, true);
      assert.deepEqual(attempts, [[0, 0]]);
    }
  });
}

test("abstention, missing and inconsistent usage keep success separate from settlement", async () => {
  for (const measured of [usage, undefined, { ...usage, total_tokens: 999 }, { ...usage, input_tokens: -1 }]) {
    const input = fixture({ ...response, usage: measured });
    assert.equal((await preparePost(input)).output.worthPublishing, false);
    assert.equal(input.store.completed.length, 1);
    assert.equal(input.store.committed, measured === usage ? 170 : input.store.started.reservationMicrousd);
    assert.equal(input.store.receipts[0].responseId, response.id);
    assert.equal(input.store.receipts[0].estimatedCostMicrousd, measured === usage ? 170 : null);
    assert.deepEqual(attempts, [[0, 0]]);
  }
});

test("timeout, persistence failure, interruption after receipt and definite local failure", async () => {
  const timeout = fixture(new globalThis.TestClient.APIConnectionTimeoutError());
  await assert.rejects(preparePost(timeout), { code: "provider_timeout" });
  assert.deepEqual(attempts, [[0, 0]]);
  assert.ok(!timeout.store.failed[0].noDispatch);
  assert.equal(timeout.store.receipts.length, 0);
  assert.equal(timeout.store.committed, timeout.store.started.reservationMicrousd);
  assert.ok(timeout.store.committed > 170);
  console.log("Prepared text fixture hold (micro-USD)", timeout.store.committed);
  for (const stage of ["recordReceipt", "complete"]) {
    const input = fixture();
    input.store[stage] = async () => {
      throw Error("interrupted");
    };
    await assert.rejects(preparePost(input));
    assert.ok(!input.store.failed[0].noDispatch);
    assert.equal(input.store.committed, stage === "complete" ? 170 : timeout.store.committed);
    assert.equal(input.store.receipts.length, stage === "complete" ? 1 : 0);
    assert.equal((await preparePost(input)).duplicate, true);
    assert.equal(attempts.length, 1);
  }
  const local = fixture();
  await assert.rejects(preparePost({ ...local, config: { ...config, requestTimeoutMs: -1 } }));
  assert.equal(attempts.length, 0);
  assert.equal(local.store.failed[0].noDispatch, true);
  assert.equal(local.store.committed, 0);
});

// Compile the real Drizzle statements. Return synthetic rows, never execute SQL.
function capture(rows = [], updated = true, saved = []) {
  const queries = [];
  globalThis.testTx = drizzle(async (sql, params) => {
    queries.push({ sql, params });
    if (sql.includes("sum(")) {
      // Mock the aggregate using the actual owner and UTC cutoff bindings.
      const [, owner, cutoff] = params;
      const total = rows.reduce((sum, row) => {
        if (row.owner !== owner) return sum;
        if (row.kind === "image") return sum + (row.start >= cutoff ? row.cost : 0);
        if (row.cost === null) return sum + row.hold;
        return sum + (row.start >= cutoff ? row.cost : 0);
      }, 0);
      return { rows: [[total]] };
    }
    if (sql.startsWith("select") && sql.includes("provider_response_id")) return { rows: saved };
    return { rows: updated && sql.includes("returning") ? [["fixture-run"]] : [] };
  });
  return queries;
}

test("owner-scoped late settlement cannot overwrite or revive a run", async () => {
  const store = new PostgresAiRunStore();
  const receipt = {
    ownerId,
    runId: "fixture-run",
    responseId: response.id,
    inputTokens: 400,
    outputTokens: 600,
    estimatedCostMicrousd: 170,
  };
  const queries = capture();
  await store.recordReceipt(receipt);
  const update = queries.find((q) => q.sql.startsWith("update"));
  assert.ok(update.params.includes(ownerId) && update.params.includes(receipt.runId));
  assert.match(update.sql, /estimated_cost_microusd" is null/i);
  assert.match(update.sql, /reserved_cost_microusd" > /);
  assert.doesNotMatch(update.sql, /set .*"status" =/);
  assert.match(update.sql, /provider_response_id" is null/i);
  assert.match(update.sql, /owner_id" = .*"id" = /);
  assert.ok(update.params.includes(170) && update.params.includes(0));
  capture([], false, [[response.id, 170, 400, 600]]);
  await store.recordReceipt(receipt);
  await assert.rejects(store.recordReceipt({ ...receipt, estimatedCostMicrousd: 1 }));
  const unknown = capture();
  await store.recordReceipt({ ...receipt, estimatedCostMicrousd: null, inputTokens: null, outputTokens: null });
  assert.doesNotMatch(unknown[0].sql.split(" where ")[0], /reserved_cost_microusd/);
  capture([], false);
  await assert.rejects(store.recordReceipt({ ...receipt, ownerId: "other" }));
});

test("admission and display share the monthly sum including expired and prior text holds", async () => {
  const store = new PostgresAiRunStore();
  const queries = capture(monthRows(new Date().toISOString()));
  assert.equal(await getAiMonthlyCommittedMicrousd(ownerId), 31300);
  await assert.rejects(store.begin({ ownerId, idempotencyKey, monthlyBudgetMicrousd: 31300, reservationMicrousd: 1 }), {
    code: "budget_exhausted",
  });
  assert.match(queries[1].sql, /pg_advisory_xact_lock/);
  const sums = queries.filter((q) => q.sql.includes("sum("));
  assert.equal(sums.length, 2);
  assert.equal(sums[0].sql, sums[1].sql);
  assert.match(sums[0].sql, /kind" <> 'image' then coalesce\("estimated_cost_microusd", "reserved_cost_microusd"\)/);
  assert.match(sums[0].sql, /estimated_cost_microusd" is null/i);
  assert.match(sums[0].sql, /started_at".* or /is);
  const expiry = queries.find((q) => q.sql.startsWith("update"));
  assert.match(expiry.sql, /case when .*kind.*image/is);
  await store.fail({ ownerId, runId: "fixture-run", errorCode: "provider_timeout" });
  assert.match(queries.at(-1).sql, /case when .*kind.*image/is);
});

test("a simultaneous submission cannot dispatch twice or parse before the durable receipt", async () => {
  const input = fixture({
    ...response,
    get output_text() {
      assert.equal(input.store.receipts.length, 1);
      return response.output_text;
    },
  });
  const results = await Promise.all([preparePost(input), preparePost(input)]);
  assert.equal(results.filter((r) => r.duplicate).length, 1);
  assert.equal(attempts.length, 1);
  assert.equal(input.store.committed, 170);
  assert.equal(input.store.completed.length, 1);
});

test("text completion cannot clear the hold or succeed after expiry", async () => {
  const store = new PostgresAiRunStore();
  const queries = capture([], false);
  await assert.rejects(store.complete({ text: true, ownerId, runId: "fixture-run", suggestions: [] }));
  assert.match(queries[0].sql, /lease_expires_at" > /);
  assert.doesNotMatch(queries[0].sql, /reserved_cost|estimated_cost|input_tokens|output_tokens/);
  assert.equal(queries.length, 1);
  const images = capture();
  await store.complete({
    ownerId,
    runId: "image",
    responseId: null,
    inputTokens: 5,
    outputTokens: 1,
    estimatedCostMicrousd: 30000,
    suggestions: [],
  });
  assert.ok(images[0].params.includes(30000) && images[0].params.includes(0));
});

function monthRows(start) {
  return [
    { owner: ownerId, start, kind: "draft", status: "failed", cost: 170, hold: 0 },
    { owner: ownerId, start, kind: "image", status: "succeeded", cost: 30000, hold: 0 },
    { owner: ownerId, start, kind: "draft", status: "succeeded", cost: 230, hold: 0 },
    { owner: "another-owner", start, kind: "draft", status: "failed", cost: null, hold: 800 },
    { owner: ownerId, start, kind: "idea_batch", status: "failed", cost: null, hold: 900 },
  ];
}

test("UTC rollover keeps prior text holds only until measured settlement", async () => {
  const old = new Date("2026-12-31T23:59:59Z");
  const next = new Date("2027-01-01T00:00:00Z");
  const rows = monthRows(old.toISOString());
  const queries = capture(rows);
  assert.equal(await getAiMonthlyCommittedMicrousd(ownerId, old), 31300);
  assert.equal(await getAiMonthlyCommittedMicrousd(ownerId, next), 900);
  const { sql, params } = queries[1];
  assert.ok(params.includes(ownerId) && params.includes("2027-01-01T00:00:00.000Z"));
  assert.match(sql, /started_at" >= .* or .*kind" <> .*estimated_cost_microusd" is null.*reserved_cost_microusd" > /is);
  assert.ok(params.includes("image") && params.includes(0));
  await new PostgresAiRunStore().recordReceipt({
    ownerId,
    runId: "fixture-run",
    responseId: response.id,
    inputTokens: 400,
    outputTokens: 600,
    estimatedCostMicrousd: 170,
  });
  const update = queries.at(-1);
  assert.ok(update.params.includes(170) && update.params.includes(0));
  Object.assign(rows.at(-1), { cost: 170, hold: 0 });
  assert.equal(await getAiMonthlyCommittedMicrousd(ownerId, old), 30570);
  assert.equal(await getAiMonthlyCommittedMicrousd(ownerId, next), 0);
});
