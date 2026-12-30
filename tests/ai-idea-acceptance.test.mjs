import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test, beforeEach, afterEach } from "node:test";
import { getTableName } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import ts from "typescript";

const id = "22222222-2222-4222-8222-222222222222",
  runId = "33333333-3333-4333-8333-333333333333",
  source = "11111111-1111-4111-8111-111111111111";
const payload = {
  title: "Understanding routing",
  technicalSubject: "Routing",
  audience: "intermediate",
  technicalCategory: "cloud_engineering",
  contentAngle: "Explain route selection",
  educationalObjective: "Teach routing limits",
  engagementStyle: "teach",
  whyUseful: "Diagnose connectivity",
  formatId: "beginner-friendly-education",
  recommendedPresentation: "standalone",
  reviewFlags: ["Check limits"],
  evidenceSourceItemIds: [source],
  verificationStatus: "evidence_backed",
  seriesKey: "routing",
  seriesPosition: 1,
  suggestedVisual: null,
};
const ownerId = "owner";
let db, owner, fault, calls, locks, opens, transactions;
beforeEach(() => {
  owner = ownerId;
  fault = "";
  calls = locks = transactions = 0;
  opens = [];
  globalThis.window = {
    open: (url) => {
      opens.push(url);
      return null;
    },
    prompt: () => null,
  };
  db = {
    ai_content_suggestions: [
      {
        id,
        ownerId,
        runId,
        payload: structuredClone(payload),
        ordinal: 0,
        kind: "idea_batch",
        editorialStatus: "proposed",
        verificationStatus: payload.verificationStatus,
        editorialFeedback: null,
        acceptedDraftId: null,
        acceptedIdeaId: null,
      },
    ],
    ai_generation_runs: [{ id: runId, ownerId, kind: "idea_batch", status: "succeeded", requestedCount: 3 }],
    ai_generation_evidence: [
      {
        id: source,
        ownerId,
        runId,
        title: "Routes",
        publisher: "Example",
        publishedAt: null,
        url: "https://example.org/routes",
      },
    ],
    content_ideas: [],
    content_drafts: [],
    content_idea_source_items: [],
    content_draft_source_items: [],
  };
});
afterEach(() => {
  delete globalThis.window;
  assert.equal(calls, 0);
});
const dialect = new PgDialect();
function matches(condition, row) {
  const { sql, params } = dialect.sqlToQuery(condition);
  return [...sql.matchAll(/"([a-z_]+)" = \$(\d+)/g)].every(
    ([, key, n]) => row[key.replace(/_([a-z])/g, (_, c) => c.toUpperCase())] === params[n - 1],
  );
}
// Serialize transaction snapshots to model row locking. Check the actual lock and decision SQL separately.
let tail = Promise.resolve();
function transaction(work) {
  transactions++;
  const task = tail.then(async () => {
    const copy = structuredClone(db);
    const result = await work({
      select: () => ({
        from(table) {
          let rows = copy[getTableName(table)];
          return {
            innerJoin() {
              return this;
            },
            where(condition) {
              rows = rows.filter((row) => matches(condition, row));
              return this;
            },
            limit(n) {
              rows = rows.slice(0, n);
              return this;
            },
            for(mode) {
              if (getTableName(table) === "ai_content_suggestions" && mode === "update") locks++;
              return this;
            },
            then(resolve) {
              resolve(rows);
            },
          };
        },
      }),
      insert: (table) => ({
        values(value) {
          const name = getTableName(table);
          if (name === fault) throw Error("interruption");
          if (value.id && copy[name].some((row) => row.id === value.id)) throw Error("duplicate");
          copy[name].push(...[value].flat());
        },
      }),
      update: (table) => ({
        set: (changes) => ({
          where: (condition) => ({
            returning() {
              const { sql, params } = dialect.sqlToQuery(condition);
              assert.ok(params.includes(ownerId) && params.includes(id) && params.includes("proposed"));
              if (changes.editorialStatus === "accepted") assert.equal((sql.match(/is null/gi) || []).length, 2);
              if (fault === "decision") return [];
              return copy[getTableName(table)]
                .filter((row) => matches(condition, row))
                .map((row) => Object.assign(row, changes));
            },
          }),
        }),
      }),
    });
    db = copy;
    if (fault === "lost") throw Error("response lost");
    return result;
  });
  tail = task.catch(() => {});
  return task;
}
globalThis.ideaMocks = {
  transaction,
  owner: () => owner,
  provider: () => {
    calls++;
    throw Error("provider");
  },
};
const mocks = {
  "next/cache": "export function revalidatePath(){}",
  "@/server/auth/owner": "export const getRequiredOwnerId=m.owner",
  "./config": "export const readAiRuntimeConfig=m.provider,readOpenAiApiKey=m.provider",
  "./openai-provider": "export const createOpenAiProvider=m.provider",
  "./status": "export const getOwnerAiStatus=()=>({})",
};
const hooks = registerHooks({
  resolve(name, context, next) {
    const code = /\/db\/transaction(\.ts)?$/.test(name) ? "export const withDatabaseTransaction=m.transaction" : mocks[name];
    if (code)
      return {
        shortCircuit: true,
        url: "data:text/javascript," + encodeURIComponent("const m=globalThis.ideaMocks;" + code),
      };
    if (name.startsWith("@/")) return next(new URL("../src/" + name.slice(2) + ".ts", import.meta.url).href, context);
    if (name.startsWith("./") && !name.endsWith(".ts") && context.parentURL?.endsWith("/ai/actions.ts"))
      return next(name + ".ts", context);
    return next(name, context);
  },
});
const actions = await import("../src/server/ai/actions.ts");
const formats = await import("../src/features/content-studio/content-formats.ts");
const workspace = await import("../src/features/content-studio/content-workspace.ts");
hooks.deregister();
const review = (decision = "accept", note = "") => actions.reviewAiIdeaAction(id, decision, note);
test("real action saves one private editable package with evidence and review context", async () => {
  const result = await review("accept", "remember");
  assert.equal(result.ok, true);
  assert.equal(transactions, 1);
  assert.equal(locks, 1);
  const [draft] = db.content_drafts,
    [idea] = db.content_ideas;
  assert.equal(draft.id, result.draftId);
  assert.equal(draft.ideaId, idea.id);
  assert.equal(draft.formatId, payload.formatId);
  assert.equal(draft.status, "draft");
  assert.equal(draft.caption, "");
  assert.equal(idea.status, "drafted");
  assert.match(idea.notes, /routing/);
  assert.match(draft.moderatorNotes, /Check limits/);
  assert.equal(db.ai_content_suggestions[0].editorialFeedback, "remember");
  for (const rows of [db.content_idea_source_items, db.content_draft_source_items])
    assert.equal(rows[0].sourceItemId, source);
});
test("concurrent tabs converge and stale accept/reject preserve edits and feedback", async () => {
  const [a, b] = await Promise.all([review("accept", "first"), review()]);
  assert.ok(a.draftId);
  assert.equal(a.draftId, b.draftId);
  assert.equal(locks, 2);
  assert.equal(db.content_drafts.length, 1);
  assert.equal(db.content_ideas.length, 1);
  Object.assign(db.content_drafts[0], { caption: "Owner edits", recordVersion: 4 });
  db.content_ideas[0].notes = "Owner notes";
  const saved = structuredClone(db);
  assert.equal((await review("reject")).ok, false);
  assert.equal((await review()).draftId, a.draftId);
  assert.deepEqual(db, saved);
});
test("rejection and stale open create nothing", async () => {
  assert.equal((await review("open")).ok, false);
  assert.ok((await review("reject", "skip")).ok);
  assert.equal((await review()).ok, false);
  assert.equal(db.content_ideas.length, 0);
  assert.equal(db.ai_content_suggestions[0].editorialFeedback, "skip");
});
test("rollback after partial writes or lost decision guard", async () => {
  const before = structuredClone(db);
  for (fault of ["content_drafts", "content_draft_source_items", "decision"]) {
    assert.equal((await review()).ok, false);
    assert.deepEqual(db, before);
  }
});
test("invalid ID, wrong owner, missing evidence and corrupt payload fail closed", async () => {
  assert.equal((await actions.reviewAiIdeaAction("-".repeat(36), "accept")).ok, false);
  assert.equal(transactions, 0);
  owner = "other";
  assert.equal((await review()).ok, false);
  owner = ownerId;
  db.ai_generation_evidence[0].ownerId = "other";
  assert.equal((await review()).ok, false);
  db.ai_generation_evidence[0].ownerId = ownerId;
  db.ai_content_suggestions[0].payload.title = "";
  assert.equal((await review()).ok, false);
  assert.equal(db.content_ideas.length, 0);
});
test("verified legacy link opens; missing, ambiguous or foreign links never recreate work", async () => {
  await review();
  db.content_drafts[0].id = "draft-" + source;
  assert.equal((await review("open")).draftId, "draft-" + source);
  const saved = structuredClone(db);
  for (const change of [
    () => (db.content_drafts[0].id = "draft-" + "-".repeat(36)),
    () => db.content_drafts.pop(),
    () => db.content_ideas.pop(),
    () => db.content_drafts.push({ ...db.content_drafts[0], id: "draft-" + runId }),
    () => (db.content_drafts[0].ownerId = "other"),
    () => (db.content_drafts[0].ideaId = "other"),
    () => (db.ai_content_suggestions[0].acceptedIdeaId = "idea-" + source),
  ]) {
    db = structuredClone(saved);
    change();
    const before = structuredClone(db);
    assert.equal((await review()).ok, false);
    assert.equal((await review("open")).ok, false);
    assert.deepEqual(db, before);
  }
});

// Run the actual component handlers and render branches without a browser or React DOM.
function component(file, name, props) {
  let index = 0;
  const slots = [];
  function useState(value) {
    const i = index++;
    if (!(i in slots)) slots[i] = value;
    return [slots[i], (v) => (slots[i] = typeof v === "function" ? v(slots[i]) : v)];
  }
  const jsx = (type, props) => ({ type, props });
  const modules = {
    "react/jsx-runtime": { jsx, jsxs: jsx },
    react: {
      useState,
      useRef: (v) => useState({ current: v })[0],
      useMemo: (f) => f(),
      useSyncExternalStore: (_s, _c, server) => server(),
    },
    "next/navigation": { useRouter: () => ({ refresh() {} }) },
    "@/server/ai/actions": actions,
    "@/features/content-studio/content-formats": formats,
    "@/features/content-studio/content-workspace": workspace,
    "@/features/ai-content/status-copy": { aiStatusLabel: () => "Offline", aiStatusMessage: () => "Offline" },
    "./content-workspace-store": { useContentWorkspace: (state) => ({ state }) },
  };
  const js = ts.transpileModule(
    readFileSync(new URL("../src/components/content/" + file + ".tsx", import.meta.url), "utf8"),
    { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  const exports = {};
  Function("require", "exports", js)((key) => modules[key] ?? {}, exports);
  function nodes(item) {
    if (Array.isArray(item)) return item.flatMap(nodes);
    return item?.props ? [item, ...nodes(item.props.children)] : [item];
  }
  return () => {
    index = 0;
    return nodes(exports[name](props));
  };
}
const ideas = () =>
  component("ai-idea-generator", "AiIdeaGenerator", {
    evidenceOptions: [],
    initialStatus: { available: false },
    initialSuggestions: structuredClone(db.ai_content_suggestions),
  });
const button = (render, label) => render().find((n) => n?.type === "button" && n.props.children === label).props;
test("double click, blocked tab fallback, refresh and exact Studio selection", async () => {
  const render = ideas();
  const click = button(render, "Accept idea").onClick;
  const pending = click();
  await click();
  assert.equal(button(render, "Accept idea").disabled, true);
  assert.equal(opens.length, 0);
  await pending;
  assert.equal(opens.length, 1);
  assert.equal(transactions, 1);
  const url = render().find((n) => n?.type === "a" && n.props.children === "Open draft").props.href;
  assert.equal(url, opens[0]);
  await button(ideas(), "Open draft").onClick();
  assert.equal(opens[1], url);
  const draft = db.content_drafts[0];
  assert.equal(url, "/studio?draft=" + draft.id);
  const current = {
    ...workspace.blankDraft(payload.formatId, new Date().toISOString(), draft.id),
    ideaId: draft.ideaId,
    title: draft.title,
  };
  const studio = (drafts) =>
    component("content-studio-workspace", "ContentStudioWorkspace", {
      initialState: { ideas: db.content_ideas, drafts },
      initialDraftId: new URL(url, "https://example.org").searchParams.get("draft"),
      initialMediaAssets: [],
      evidenceOptions: [],
      aiStatus: { available: false },
      imageStatus: { available: false },
    })();
  const other = { ...current, id: "draft-" + source };
  const result = studio([other, current]);
  assert.ok(result.some((n) => n?.type === "select" && n.props.value === draft.id));
  assert.ok(result.includes(payload.title));
  assert.match(result.filter((n) => typeof n === "string").join(" "), /no finished copy/i);
  assert.ok(!studio([other]).some((n) => n?.type === "select" && n.props.value === other.id));
});
test("cancel and lost response never announce a save or navigate prematurely; retry reuses the commit", async () => {
  const render = ideas();
  await button(render, "Reject").onClick();
  assert.equal(transactions, 0);
  fault = "lost";
  await button(render, "Accept idea").onClick();
  assert.equal(opens.length, 0);
  assert.ok(!render().includes("Open draft"));
  assert.equal(db.content_drafts.length, 1);
  fault = "";
  await button(render, "Accept idea").onClick();
  assert.equal(opens[0], "/studio?draft=" + db.content_drafts[0].id);
  assert.equal(db.content_drafts.length, 1);
});

test("wrong run, wrong kind or stale link blocks acceptance before writes", async () => {
  const original = structuredClone(db);
  for (const change of [
    () => (db.ai_generation_runs[0].status = "failed"),
    () => (db.ai_generation_runs[0].ownerId = "other"),
    () => (db.ai_content_suggestions[0].kind = "draft"),
    () => (db.ai_content_suggestions[0].acceptedDraftId = "draft-" + source),
  ]) {
    db = structuredClone(original);
    change();
    const before = structuredClone(db);
    assert.equal((await review()).ok, false);
    assert.deepEqual(db, before);
  }
});
test("evergreen idea preserves prior feedback and needs review without evidence", async () => {
  const row = db.ai_content_suggestions[0];
  row.editorialFeedback = "Existing feedback";
  row.verificationStatus = "needs_review";
  Object.assign(row.payload, {
    evidenceSourceItemIds: [],
    verificationStatus: "needs_review",
    formatId: "historical-first-principles",
  });
  assert.ok((await review("accept", "new feedback")).draftId);
  assert.equal(db.ai_content_suggestions[0].editorialFeedback, "Existing feedback");
  assert.equal(db.content_draft_source_items.length, 0);
  assert.match(db.content_drafts[0].moderatorNotes, /needs_review/);
});
