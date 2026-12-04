import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildSnapshot, planRestore, readSnapshot, writeSnapshot } from "../lib/recovery.js";
import { downloadFiles } from "../lib/utils.js";

const inTemp = async (fn) => {
  const root = await mkdtemp(join(tmpdir(), "cgps-recovery-"));
  try { await fn(root); } finally { await rm(root, { force: true, recursive: true }); }
};
const row = (id, n, items) => ({ id, name: `CGPS List - Chunk ${n}`, items });
const domain = (value, description = null) => ({ value, description });
const cli = fileURLToPath(new URL("../cf_list_restore_preview.js", import.meta.url));

test("snapshot is private, never overwritten, and rejects corrupted contents", () => inTemp(async root => {
  const before = buildSnapshot("test-account", [row("one", 1, [domain("before.example", "original")])]);
  const p = join(root, "before.json");
  await writeSnapshot(p, before);
  assert.equal((await stat(p)).mode & 0o777, 0o600);
  await assert.rejects(writeSnapshot(p, before), { code: "EEXIST" });
  assert.deepEqual(await readSnapshot(p), before);
  await writeFile(p, (await readFile(p, "utf8")).replace("before.example", "wrong.example"));
  await assert.rejects(readSnapshot(p), /checksum mismatch/);
}));

test("simulated recovery restores domains and original descriptions", () => {
  const snap = items => buildSnapshot("test-account", [row("one", 1, items)]);
  const before = snap([domain("removed.example", "original"), domain("same.example", "first")]);
  const current = snap([domain("added.example"), domain("same.example", "drift")]);
  const plan = planRestore(before, current);
  assert.equal(plan.requiresManualReview, false);
  assert.deepEqual(plan.changes[0].append, [domain("removed.example", "original")]);
  assert.deepEqual(plan.changes[0].remove, ["added.example"]);
  assert.deepEqual(plan.changes[0].descriptions, [domain("same.example", "first")]);
  const restored = new Map(current.lists[0].items.map(x => [x.value, x]));
  for (const value of plan.changes[0].remove) restored.delete(value);
  for (const item of [...plan.changes[0].append, ...plan.changes[0].descriptions]) restored.set(item.value, item);
  assert.deepEqual(snap([...restored.values()]), before);
});

test("does not silently recreate missing lists or accept another account", () => {
  const before = buildSnapshot("account-a", [row("one", 1, [domain("one.example")])]);
  const replacement = buildSnapshot("account-a", [row("different", 1, [domain("two.example")])]);
  const plan = planRestore(before, replacement);
  assert.deepEqual(plan.missingOrRenamed, ["CGPS List - Chunk 1"]);
  assert.deepEqual(plan.newLists, ["CGPS List - Chunk 1"]);
  assert.equal(plan.requiresManualReview, true);
  assert.deepEqual(plan.changes, []);
  assert.throws(() => planRestore(before, buildSnapshot("account-b", [])), /different accounts/);
});

test("recovery CLI emits a dry plan without ever fetching", () => inTemp(async root => {
  const before = buildSnapshot("account", [row("one", 1, [domain("before.example")])]);
  const current = buildSnapshot("account", [row("one", 1, [domain("after.example")])]);
  const a=join(root,"before.json"), b=join(root,"current.json"), mock=join(root,"no-network.mjs");
  await writeSnapshot(a, before);
  await writeSnapshot(b, current);
  await writeFile(mock,"globalThis.fetch=()=>{process.exit(47);};");
  const r=spawnSync(process.execPath,["--import",mock,cli,a,b],{encoding:"utf8"});
  assert.equal(r.status,0,r.stderr);
  assert.match(r.stdout,/Chunk 1: \+1 \/ -1/);
}));

test("failed download keeps the last known local file and hides URL queries", () => inTemp(async root => {
  const path = join(root, "blocklist.txt");
  await writeFile(path,"previous.example\n");
  const opts = { isDomainLine: line => line.endsWith(".example"),
    fetchSource: async url => url.includes("first")
      ? new Response("first.example") : new Response("failure",{status:503}) };
  await assert.rejects(downloadFiles(path,["https://first.example","https://second.example/path?secret=never-shown"],opts),
    e => /HTTP 503/.test(e.message) && !e.message.includes("secret"));
  assert.equal(await readFile(path,"utf8"),"previous.example\n");
}));

test("rejects empty/HTML sources and joins valid sources with a newline", () => inTemp(async root => {
  const path=join(root,"merged.txt");
  const isDomainLine=line => /^[a-z]+\.example$/.test(line);
  await assert.rejects(downloadFiles(path,["https://first.example"],{
    isDomainLine,fetchSource:async()=>new Response("# only a comment"),
  }),/no valid domains/);
  await assert.rejects(downloadFiles(path,["https://first.example"],{
    isDomainLine,fetchSource:async()=>new Response("spam.example",{headers:{"Content-Type":"text/html"}}),
  }),/not a plain-text list/);
  await downloadFiles(path,["https://first.example","https://second.example"],{
    isDomainLine,fetchSource:async url=>new Response(new URL(url).hostname),
  });
  assert.equal(await readFile(path,"utf8"),"first.example\nsecond.example\n");
}));
