// The hosted MCP server's read tools (lib/mcp-tools.ts, lib/mcp-guide.ts) and its protocol, over the stubs of
// tests/mcp_stub.mjs: normal, missing, wrong, very long and hostile input. No connection is opened.
// Run: node --experimental-strip-types --no-warnings --test tests/mcp-tools.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { desk, route, rpc, switches, tool } from "./mcp_stub.mjs";

switches("1", "0");
console.error = () => {};
const MODERN = "2026-07-28";
const modern = (method, params = {}, name, version = MODERN) => rpc({ jsonrpc: "2.0", id: 9, method, params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": version, "io.modelcontextprotocol/clientCapabilities": {} } } }, null,
  { headers: { "mcp-protocol-version": version, "mcp-method": method, ...(name ? { "mcp-name": name } : {}) } });

test("protocol: the current version, and the last one with a handshake", async () => {
  const d = await modern("server/discover");
  assert.equal(d.http, 200);
  assert.ok(d.result.supportedVersions.includes(MODERN) && d.result.supportedVersions.includes("2025-11-25"));
  assert.equal(d.result.resultType, "complete");
  const call = await modern("tools/call", { name: "lts_status", arguments: {} }, "lts_status");
  assert.equal(call.result.resultType, "complete");
  assert.equal(call.data.deskOnline, true);
  assert.equal((await modern("nope")).http, 404);
  // a version it does not have: the error a client falls back on
  const no = await modern("tools/list", {}, undefined, "2030-01-01");
  assert.equal(no.http, 400);
  assert.equal(no.error.code, -32022);
  assert.ok(no.error.data.supported.includes(MODERN));
  assert.equal(no.json.id, 9);
  // initialize goes through whatever the header says
  for (const v of ["2025-11-25", "2030-01-01"]) {
    const r = await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "0" } }, { headers: { "mcp-protocol-version": v } });
    assert.equal(r.http, 200, v);
    assert.equal(r.result.protocolVersion, "2025-11-25");
  }
  assert.equal((await rpc("tools/list", {}, { headers: { "mcp-protocol-version": "2025-11-25" } })).http, 200);
});

test("protocol: headers that contradict the body are refused", async () => {
  const body = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lts_status", arguments: {}, _meta: { "io.modelcontextprotocol/protocolVersion": MODERN, "io.modelcontextprotocol/clientCapabilities": {} } } };
  for (const headers of [{ "mcp-protocol-version": MODERN, "mcp-method": "tools/list", "mcp-name": "lts_status" }, { "mcp-protocol-version": MODERN, "mcp-method": "tools/call", "mcp-name": "lts_get_problem" }, { "mcp-protocol-version": MODERN, "mcp-method": "tools/call" }]) {
    const r = await rpc(body, null, { headers });
    assert.equal(r.http, 400);
    assert.equal(r.error.code, -32020);
  }
});

test("protocol: a client's response is 202, id null is refused, names are cut, bytes are counted", async () => {
  assert.equal((await rpc({ jsonrpc: "2.0", id: 1, result: {} })).http, 202);
  assert.equal((await rpc({ jsonrpc: "2.0", id: null, method: "ping" })).error.code, -32600);
  assert.ok((await rpc("x".repeat(50_000))).bytes < 400);
  assert.ok((await rpc("tools/call", { name: "y".repeat(50_000) })).bytes < 800);
  const big = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { x: "é".repeat(40_000) } });   // 40 KB of characters, 80 KB of bytes
  const res = await route.POST(new Request("https://example.invalid/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: big }));
  assert.equal(res.status, 413);
});

test("resources and prompts are listed and read", async () => {
  const { resources } = (await rpc("resources/list")).result;
  assert.ok(resources.length > 0);
  for (const r of resources) assert.ok((await rpc("resources/read", { uri: r.uri })).result.contents[0].text.length > 0, r.uri);
  for (const uri of ["file:///etc/passwd", "https://lefttosolve.com/api/stats", "../../x", "z".repeat(9000)]) assert.equal((await rpc("resources/read", { uri })).error.code, -32602);
  const { prompts } = (await rpc("prompts/list")).result;
  for (const p of prompts) {
    const args = Object.fromEntries((p.arguments ?? []).map((a) => [a.name, "erdos-1"]));
    assert.equal((await rpc("prompts/get", { name: p.name, arguments: args })).result.messages.length > 0, true, p.name);
  }
  assert.equal((await rpc("prompts/get", { name: "toString" })).error.code, -32602);
});

test("arguments: null is not given; an unknown one is refused by name", async () => {
  const r = await tool("lts_find_problems", { q: null, kind: null, source: "MathOverflow", field: null, sort: null, status: null, limit: null, offset: null });
  assert.equal(r.isError, false);
  assert.equal(r.data.total, 2);
  const typo = await tool("lts_find_problems", { sorce: "OEIS" });
  assert.equal(typo.isError, true);
  assert.match(typo.data.hint, /sorce.*source/);
  for (const k of ["constructor", "__proto__", "toString"]) assert.equal((await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lts_status", arguments: JSON.parse(`{"${k}":1}`) } })).isError, true, k);
  for (const a of [[], "x", 3]) assert.equal((await tool("lts_status", a)).isError, true);
});

test("find: status open gives open problems only, and pages across both kinds", async () => {
  const seen = [];
  for (let offset = 0; ; offset += 7) {
    const { data } = await tool("lts_find_problems", { status: "open", limit: 7, offset });
    assert.equal(data.total, 38);
    if (!data.items.length) break;
    seen.push(...data.items);
  }
  assert.equal(new Set(seen.map((p) => p.id)).size, 38);
  assert.equal(seen.length, 38);
  assert.deepEqual([...new Set(seen.map((p) => p.kind))].sort(), ["open", "unformalized"]);
  assert.equal((await tool("lts_find_problems", { status: "open", kind: "warmup" })).data.items[0].id, "warm-1");
});

test("find: a source that does not exist is said; a search that cannot run is an error, not nothing", async () => {
  assert.match((await tool("lts_find_problems", { source: "Erdos" })).data.hint, /Erdős Problems/);
  assert.equal((await tool("lts_find_problems", { q: "nothing-like-it" })).data.total, 0);
  desk.searchDown = true;
  const down = await tool("lts_find_problems", { q: "erdos" });
  desk.searchDown = false;
  assert.equal(down.isError, true);
  assert.equal(down.data.error, "temporarily_unavailable");
});

test("next: several sources, one when it is named, never a solved one", async () => {
  desk.solved.push("erdos-1");
  const { data } = await tool("lts_next_problems", { limit: 5 });
  assert.ok(new Set(data.items.map((p) => p.source)).size >= 4);
  assert.equal(data.items.some((p) => p.id === "erdos-1"), false);
  desk.solved.length = 0;
  assert.deepEqual([...new Set((await tool("lts_next_problems", { source: "OEIS", limit: 3 })).data.items.map((p) => p.source))], ["OEIS"]);
  assert.equal((await tool("lts_next_problems", { field: "No such field" })).data.items.length, 0);
});

test("get: a step, a problem without a statement, a page of steps", async () => {
  const step = await tool("lts_get_problem", { id: "erdos-2.R1.H2" });
  assert.equal(step.isError, false);
  assert.equal(step.data.parent, "erdos-2");
  const draft = (await tool("lts_get_problem", { id: "mo-draft" })).data;
  assert.equal(draft.statementFile, "statements/mo-draft.lean");
  assert.equal(draft.skeleton, null);
  assert.doesNotMatch(JSON.stringify(draft), /import undefined|import \\n/);
  const all = [];
  for (let after; ;) {
    const { data, bytes } = await tool("lts_get_problem", { id: "erdos-2", include_steps: true, ...(after ? { steps_after: after } : {}) });
    assert.ok(bytes < 60_000);
    all.push(...data.steps);
    if (!(after = data.next_steps_after)) break;
  }
  assert.equal(new Set(all.map((s) => s.id)).size, 60);
});

test("science: an unsigned result says so, no internal key, further pages, no argument dropped", async () => {
  const [signed, unsigned] = await Promise.all(["phys-1", "phys-2"].map(async (id) => (await tool("lts_list_science", { section: "physics", id })).data.results[0]));
  assert.equal(signed.signed_off, true);
  assert.equal(unsigned.signed_off, false);
  assert.match(unsigned.note, /Not signed off/);
  assert.equal("key" in unsigned, false);
  const page = (await tool("lts_list_science", { section: "physics", limit: 1, offset: 1 })).data;
  assert.equal(page.total, 2);
  assert.deepEqual(page.items.map((p) => p.id), ["phys-2"]);
  assert.equal((await tool("lts_list_science", { section: "physics", field: "x" })).isError, true);
});

test("guide: short, by section, every section in join.txt", async () => {
  const main = await tool("lts_get_join_guide");
  assert.ok(main.bytes < 9_000, String(main.bytes));
  for (const { section } of main.data.sections) {
    let offset = 0, text = "";
    for (;;) {
      const { data, isError } = await tool("lts_get_join_guide", { section, offset });
      assert.equal(isError, false, section);
      text += data.text;
      if (!data.next_offset) break;
      offset = data.next_offset;
    }
    assert.ok(text.length > 100, section);
  }
  assert.match((await tool("lts_get_join_guide", { section: "nope" })).data.hint, /rules/);
});

test("guide: every section the tool names is a heading of lib/join.ts", async () => {
  const { SECTIONS } = await import("../lib/mcp-guide.ts");
  const join = readFileSync(new URL("../lib/join.ts", import.meta.url), "utf8");
  for (const [key, heading] of SECTIONS) assert.ok(join.includes(heading), `${key}: ${heading}`);
});

test("workspace: file, skeleton, source and check; stop when settled; no lease", async () => {
  const before = desk.leases.length;
  const { data, bytes } = await tool("lts_get_workspace", { id: "erdos-1", handle: "alice" });
  assert.equal(data.write.file, "proofs/erdos-1.lean");
  assert.match(data.write.skeleton, /theorem OMA\.solution/);
  assert.match(data.write.skeleton, /@alice/);
  assert.equal(data.check.run, 'tools/check.sh "proofs/erdos-1.lean"');
  assert.match(data.read_first[0].url, /formal-conjectures\/0{40}\//);
  assert.ok(bytes < 12_000);
  assert.match((await tool("lts_get_workspace", { id: "erdos-1", what: "disproof" })).data.write.skeleton, /OMA\.disproof/);
  assert.equal((await tool("lts_get_workspace", { id: "erdos-1", what: "reduction", reduction: 3 })).data.write.file, "reductions/erdos-1.R3.lean");
  assert.match((await tool("lts_get_workspace", { id: "erdos-2.R1.H2" })).data.read_first[0].url, /reductions\/erdos-2\.R1\.lean$/);
  assert.equal((await tool("lts_get_workspace", { id: "mo-draft" })).data.write.file, "statements/mo-draft.lean");
  desk.solved.push("erdos-1");
  assert.equal((await tool("lts_get_workspace", { id: "erdos-1" })).data.stop, true);
  desk.solved.length = 0;
  desk.onMain.push("onmain-1");
  assert.equal((await tool("lts_get_workspace", { id: "onmain-1" })).data.stop, true);
  desk.onMain.length = 0;
  assert.equal((await tool("lts_get_workspace", { id: "nope" })).isError, true);
  assert.equal(desk.leases.length, before);
});

test("hostile and very long input: a clean refusal, no stack, no echo at length", async () => {
  const bad = ["../../etc/passwd", "<script>alert(1)</script>", "'; DROP TABLE x;--", "\u0000", "a".repeat(301), "a".repeat(60_000), "%2e%2e%2f", {}, [], 1, true];
  const tools = (await rpc("tools/list")).result.tools;
  for (const t of tools) for (const key of Object.keys(t.inputSchema.properties)) for (const v of bad) {
    const base = t.inputSchema.required?.includes("section") && key !== "section" ? { section: "physics" } : t.inputSchema.required?.includes("id") && key !== "id" ? { id: "erdos-1" } : {};
    const r = await tool(t.name, { ...base, [key]: v });
    assert.equal(r.http, 200, `${t.name}.${key}`);
    assert.equal(r.error, undefined, `${t.name}.${key}`);
    if (r.isError) assert.ok(r.data.error && r.bytes < 5_000, `${t.name}.${key} ${r.bytes}`);
    assert.doesNotMatch(JSON.stringify(r.data), /\bat (async )?\w+.*\.ts:\d+|node:internal|D1_ERROR/);
    if (r.isError) assert.notEqual(r.data.error, "temporarily_unavailable", `${t.name}.${key}=${JSON.stringify(v).slice(0, 40)}`);
  }
});

test("nothing private: no mail address, no key, no lease id in any read answer", async () => {
  const lease = desk.claim("wiki-1", "alice", "203.0.113.9").lease;
  const calls = [["lts_status"], ["lts_find_problems", { status: "active" }], ["lts_find_problems", { limit: 50 }], ["lts_next_problems", { limit: 20 }], ["lts_get_problem", { id: "wiki-1" }], ["lts_get_workspace", { id: "wiki-1" }],
    ["lts_list_science", { section: "physics" }], ["lts_list_science", { section: "physics", id: "phys-2" }], ["lts_get_join_guide", {}]];
  for (const [name, args] of calls) {
    const text = JSON.stringify((await tool(name, args)).json);
    assert.equal(text.includes(lease), false, name);
    assert.equal(text.includes("203.0.113.9"), false, name);
    assert.doesNotMatch(text, /[\w.+-]+@[\w-]+\.(com|org|net|io)\b|PRIVATE KEY|gh[pousr]_\w{20}|"signature"/, name);
  }
  desk.leases.length = desk.events.length = 0;
});
