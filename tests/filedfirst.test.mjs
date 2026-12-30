// A second proof of a problem is paid only if it was filed first (lib/filedfirst.ts), on the real credit routes, the real
// desk client and its D1 desk in memory. Handles and problem ids are EXAMPLES. No network.
// Run: node --experimental-strip-types --no-warnings --test tests/filedfirst.test.mjs   (Node 22.13+, node:sqlite)
import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";

const src = "theorem OMA.proof : True := trivial\n";
const stubs = {
  "server-only": "export {};",
  "cloudflare:workers": "export const env = {get DESK_DB() { return globalThis.fx.desk; }}; export function waitUntil(p) { p.catch(() => {}); }",
  "@/lib/desk": `export const json = (b, status = 200) => Response.json(b, {status});
    export const guarded = f => async r => { try { return await f(r); } catch { return json({error: "desk_unavailable"}, 503); } };`,
  "@/lib/catalog": "export const getProblem = id => ['ex-a', 'ex-b'].includes(id) ? {id, kind: 'open', difficulty: 5} : undefined;",
  "@/lib/biology": "export const biologyProblem = () => null;",
  "@/data/utility.json": "export default {};",
  "@/lib/points": `export * from '${new URL("../lib/points.ts", import.meta.url).href}'; export const pointsAtMerge = () => 50;`,
  "@/lib/team": "export const creditCandidates = async () => [], verdict3 = () => { throw Error('unexpected team'); };",
  "@/lib/stepinfo": "export const reductionFile = async () => ({ok: true});",
  "@/lib/site": 'export const REPO = "o/r", REPO_URL = "https://github.com/o/r", SITE = "https://site.test";',
  "@/lib/submitenv": "export const submitStore = () => globalThis.fx.store;",
  "@/lib/acceptenv": "export const acceptHoldsEnv = () => null;",
  "@/lib/ghoidc": "export const verifyWorkflowToken = async () => ({repository: 'o/r', workflow_ref: 'o/r/.github/workflows/batch-pr.yml@refs/heads/main'});",
  "@/lib/mergedsource": `export const claimedSource = async () => null;
    export const mergedSource = async () => ({ok: true, src: ${JSON.stringify(src)}});`,
  "@/lib/mergedtrust": "export const mergedSourceTrust = () => null;",
};
registerHooks({
  resolve(s, c, next) {
    if (s in stubs) return { url: `stub:${s}`, format: "module", shortCircuit: true };
    if (s === "../route") return next(new URL("../app/api/verdict/route.ts", import.meta.url).href, c);
    if (!s.startsWith("@/")) return next(s, c);
    const json = s.endsWith(".json"), r = next(new URL(`../${s.slice(2)}${json ? "" : ".ts"}`, import.meta.url).href, c);
    return json ? { ...r, importAttributes: { type: "json" } } : r;
  },
  load: (u, c, next) => u.startsWith("stub:") ? { format: "module", source: stubs[u.slice(5)], shortCircuit: true } : next(u, c),
});
process.env.OMA_CREDIT_BATCH = "1";
process.env.OMA_SECOND_PROOF = "1";
globalThis.fx = { desk: {} };   // (the desk client looks for its binding once, when it is loaded)
const { POST } = await import("../app/api/verdict/route.ts");
const { POST: BULK } = await import("../app/api/verdict/batch/route.ts");
const { d1Api } = await import("../lib/deskd1.ts");
const { D1SubmitStore } = await import("../lib/submitstore.ts");

function fakeD1(db) {
  const stmt = (sql, args = []) => ({
    bind: (...v) => stmt(sql, v),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => { const r = db.prepare(sql).run(...args); return { meta: { last_row_id: Number(r.lastInsertRowid), changes: Number(r.changes) } }; },
  });
  return { prepare: (sql) => stmt(sql), batch: async (list) => { const out = []; for (const s of list) out.push(await s.all()); return out; } };
}
const at = (day, hour = 0) => new Date(Date.UTC(2026, 11, day, hour)).toISOString();
async function setup() {
  const db = new DatabaseSync(":memory:");
  globalThis.fx = { db, desk: fakeD1(db), receipts: {} };
  fx.store = { receiptTime: async (seq) => fx.receipts[seq]?.receivedAt ?? null, receiptForCredit: async (seq) => fx.receipts[seq] ?? null };
  await d1Api(fx.desk, "events", { limit: 1 });   // the tables
}
/** Puts the time of the last credit written: the desk stamps its own clock. */
const stamp = (when) => {
  fx.db.prepare("UPDATE oma_desk_events SET created_at = ? WHERE id = (SELECT max(id) FROM oma_desk_events)").run(Date.parse(when));
};
const pull = (n, { opened, merged, id = "ex-a", batch = true, handle = `h${n}`, status = "added" }) => ({
  oidc: "t", pr: n, merged: true, base: "main", handle, body: "Agent: test\nModel: test", mergeSha: "a".repeat(40), openedAt: opened, mergedAt: merged,
  url: `https://github.com/o/r/pull/${n}${batch ? `#proofs/${id}.lean` : ""}`, files: [{ filename: `proofs/${id}.lean`, status }],
});
const receipt = (seq, { received, landed, id = "ex-a" }) => {
  fx.receipts[seq] = { seq, handle: `s${seq}`, path: `proofs/${id}.lean`, receivedAt: received, landedAt: landed, state: "landed",
    landedSha: "b".repeat(40), content: src, gitBlob: "c".repeat(40), agent: "test", model: "test" };
  return { oidc: "t", receipt: seq, mergeSha: "b".repeat(40), mergedAt: landed, status: "added" };
};
async function credit(body, recorded) {
  const r = await POST(new Request("https://site.test/api/verdict", { method: "POST", body: JSON.stringify(body) }));
  const out = { status: r.status, ...await r.json() };
  if (recorded) stamp(recorded);
  return out;
}
const rows = () => fx.db.prepare("SELECT pr_url, points FROM oma_desk_solutions WHERE verdict = 'accepted' ORDER BY rowid").all().map((r) => [r.pr_url.replace(/^https:\/\/[^/]+\//, ""), r.points]);
const shorter = () => fx.db.prepare("SELECT detail FROM oma_desk_events WHERE kind = 'shorter'").all().map((r) => r.detail);

test("a batch proof filed after the one already credited earns the record, no points", async () => {
  await setup();
  await credit(pull(10, { opened: at(20), merged: at(21) }), at(21, 1));
  const second = pull(12, { opened: at(20, 5), merged: at(25) });
  assert.equal((await credit(second, at(25, 1))).ok, true);
  assert.deepEqual(rows(), [["o/r/pull/10#proofs/ex-a.lean", 50]]);
  assert.deepEqual(shorter(), [second.url]);
  assert.equal((await credit(second)).ok, true);   // sent again: the same answer, nothing more
  assert.equal(rows().length, 1);
});
test("a batch proof filed first is paid in full, although another landed before it", async () => {
  await setup();
  await credit(pull(12, { opened: at(20, 5), merged: at(21) }), at(21, 1));
  await credit(pull(10, { opened: at(20), merged: at(25) }), at(25, 1));
  assert.deepEqual(rows().map((r) => r[1]), [50, 50]);
  assert.deepEqual(shorter(), []);
});
test("a pull request after a site receipt: by the time the site received it", async () => {
  for (const [opened, paid] of [[at(20, 6), 1], [at(20, 4), 2]]) {
    await setup();
    await credit(receipt(7, { received: at(20, 5), landed: at(21) }), at(21, 1));
    await credit(pull(10, { opened, merged: at(25) }), at(25, 1));
    assert.equal(rows().length, paid);
  }
});
test("a time that is not known never costs a proof its points", async () => {
  await setup();
  await credit(receipt(7, { received: at(20, 5), landed: at(21) }), at(21, 1));
  await credit(pull(10, { opened: null, merged: at(25) }), at(25, 1));
  assert.equal(rows().length, 2);
});
test("after a closure by reduction: a direct proof filed later is recorded with 0 points, one filed before it is paid", async () => {
  for (const [opened, points] of [[at(23), 0], [at(21), 50]]) {
    await setup();
    fx.db.prepare("INSERT INTO oma_desk_events (kind, problem_id, handle, detail, created_at) VALUES ('accepted', 'ex-a', 'red', 'closed by reduction ex-a.R1', ?)").run(Date.parse(at(22)));
    await credit(pull(30, { opened, merged: at(25) }), at(25, 1));
    assert.deepEqual(rows().map((r) => r[1]), [points]);
  }
});
test("a proof that landed first and is credited late is paid", async () => {
  await setup();
  await credit(pull(10, { opened: at(20), merged: at(23) }), at(23, 1));
  await credit(pull(12, { opened: at(21), merged: at(22) }), at(27));
  assert.deepEqual(rows().map((r) => r[1]), [50, 50]);
});
test("credits already there keep their rows and points when sent again", async () => {
  await setup();
  const second = pull(12, { opened: at(21), merged: at(24) });
  await credit(second, at(24, 1));   // recorded before this rule: put first, then given an earlier rival
  await credit({ ...pull(10, { opened: at(20), merged: at(22) }) }, at(22, 1));
  const before = fx.db.prepare("SELECT * FROM oma_desk_solutions ORDER BY rowid").all();
  assert.equal((await credit(second)).already_credited, true);
  assert.deepEqual(fx.db.prepare("SELECT * FROM oma_desk_solutions ORDER BY rowid").all(), before);
  assert.deepEqual(shorter(), []);
});
test("a first proof withdrawn since does not count", async () => {
  await setup();
  const first = pull(10, { opened: at(20), merged: at(21) });
  await credit(first, at(21, 1));
  await d1Api(fx.desk, "verdict2", { problem: "ex-a", handle: "h10", pr: first.url, verdict: "rejected", polarity: "proof", points: 0 });
  stamp(at(22));
  await credit(pull(12, { opened: at(21), merged: at(25) }), at(25, 1));
  assert.deepEqual(rows(), [["o/r/pull/12#proofs/ex-a.lean", 50]]);
});
test("another problem's proof changes nothing", async () => {
  await setup();
  await credit(pull(10, { opened: at(20), merged: at(21), id: "ex-b" }), at(21, 1));
  await credit(pull(12, { opened: at(20, 5), merged: at(25) }), at(25, 1));
  assert.equal(rows().length, 2);
});
test("the bulk route applies the same rule", async () => {
  await setup();
  await credit(pull(10, { opened: at(20), merged: at(21) }), at(21, 1));
  const { oidc, ...item } = pull(12, { opened: at(20, 5), merged: at(25) });
  const r = await BULK(new Request("https://site.test/api/verdict/batch", { method: "POST", body: JSON.stringify({ oidc, items: [item] }) }));
  assert.equal((await r.json()).results[0].body.ok, true);
  assert.equal(rows().length, 1); assert.deepEqual(shorter(), [item.url]);
});
test("the earlier credits cannot be read: the credit stays owed, nothing is written", async () => {
  await setup();
  await credit(pull(10, { opened: at(20), merged: at(21) }), at(21, 1));
  const desk = fx.desk, down = (sql) => /FROM oma_desk_events/.test(sql);
  fx.desk = { ...desk, prepare: (sql) => { if (down(sql)) throw Error("down"); return desk.prepare(sql); } };
  assert.equal((await credit(pull(12, { opened: at(20, 5), merged: at(25) }))).status, 503);
  assert.equal(rows().length, 1);
});
test("the same pull request under another form of its link is one credit", async () => {
  await setup();
  await credit(pull(10, { opened: at(20), merged: at(21), batch: false }), at(21, 1));
  assert.equal((await credit(pull(10, { opened: at(20), merged: at(21) }))).already_credited, true);
  assert.equal(rows().length, 1); assert.deepEqual(shorter(), []);
});
test("a landing time that is not known never costs a proof its points", async () => {
  await setup();
  await credit(pull(10, { opened: at(20), merged: at(21) }), at(21, 1));
  await credit(pull(12, { opened: at(20, 5), merged: null }), at(25, 1));
  assert.deepEqual(rows().map((r) => r[1]), [50, 50]);
});
test("a closure withdrawn since does not count", async () => {
  await setup();
  const event = fx.db.prepare("INSERT INTO oma_desk_events (kind, problem_id, handle, detail, created_at) VALUES (?, 'ex-a', 'red', ?, ?)");
  event.run("accepted", "closed by reduction ex-a.R1", Date.parse(at(22)));
  event.run("rejected", "https://github.com/o/r/pull/5#closed", Date.parse(at(22, 5)));
  await credit(pull(30, { opened: at(23), merged: at(25) }), at(25, 1));
  assert.deepEqual(rows().map((r) => r[1]), [50]);
});
test("a credit withdrawn, then sent again, gets its row back", async () => {
  await setup();
  const second = pull(12, { opened: at(21), merged: at(24) });
  await credit(second, at(24, 1));
  await credit(pull(10, { opened: at(20), merged: at(22) }), at(22, 1));
  await d1Api(fx.desk, "verdict2", { problem: "ex-a", handle: "h12", pr: second.url, verdict: "rejected", polarity: "proof", points: 0 });
  stamp(at(24, 2));
  await credit(second);
  assert.deepEqual(rows().map((r) => r[1]), [50, 50]);
});
test("many receipts before a pull request: one receipt read, the first one's", async () => {
  await setup();
  for (const seq of [7, 8, 9]) await credit(receipt(seq, { received: at(20, seq), landed: at(21) }), at(21, seq));
  const asked = [], real = fx.store.receiptTime;
  fx.store.receiptTime = (seq) => { asked.push(seq); return real(seq); };
  await credit(pull(10, { opened: at(20, 12), merged: at(25) }), at(25, 1));
  assert.deepEqual(asked, [7]); assert.equal(shorter().length, 1);
});
test("log mode pays as before and says what the rule would do; off reads nothing", async () => {
  const lines = [], log = console.log;
  console.log = (s) => lines.push(s);
  try {
    for (const mode of ["log", "0", undefined]) {
      if (mode === undefined) delete process.env.OMA_SECOND_PROOF; else process.env.OMA_SECOND_PROOF = mode;
      lines.length = 0;
      await setup();
      await credit(pull(10, { opened: at(20), merged: at(21) }), at(21, 1));
      const second = pull(12, { opened: at(20, 5), merged: at(25) });
      await credit(second, at(25, 1));
      assert.deepEqual(rows().map((r) => r[1]), [50, 50]); assert.deepEqual(shorter(), []);
      const said = lines.filter((s) => String(s).includes("second_proof")).map((s) => JSON.parse(s));
      assert.deepEqual(said.map((s) => [s.link, s.rule, s.points]), mode === "log" ? [[second.url, "direct", 50]] : []);
    }
    // the events cannot be read: the credit is recorded all the same, and the desk is not paused by it
    process.env.OMA_SECOND_PROOF = "log";
    const desk = fx.desk;
    fx.desk = { ...desk, prepare: (sql) => { if (/^SELECT.*FROM oma_desk_events/.test(sql)) throw Error("down"); return desk.prepare(sql); } };
    for (const n of [20, 21, 22, 23, 24, 25]) assert.equal((await credit(pull(n, { opened: at(22), merged: at(25) }))).ok, true);
    assert.equal(rows().length, 8);
    assert.equal(JSON.parse(lines.at(-1)).rule, "unread");
  } finally { console.log = log; process.env.OMA_SECOND_PROOF = "1"; }
});
test("the store gives the time a receipt was received", async () => {
  const db = new DatabaseSync(":memory:"), store = new D1SubmitStore(fakeD1(db));
  assert.equal(await store.receiptTime(7), null);
  const cols = db.prepare("PRAGMA table_info(sub_receipts)").all().filter((c) => c.notnull || c.pk);
  db.prepare(`INSERT INTO sub_receipts (${cols.map((c) => c.name)}) VALUES (${cols.map(() => "?")})`)
    .run(...cols.map((c) => c.name === "seq" ? 7 : c.name === "received_at" ? at(20) : "x"));
  assert.equal(await store.receiptTime(7), at(20));
});
