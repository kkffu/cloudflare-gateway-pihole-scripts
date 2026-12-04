import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { planZeroTrustListSync } from "../lib/api.js";

const script = fileURLToPath(new URL("../cf_list_create.js", import.meta.url));
const lists = [
  { id: "managed", name: "CGPS List - Chunk 4", type: "DOMAIN" },
  { id: "manual", name: "A manually maintained list" },
];
const mockRead = (domains, total = domains.length) => async (path) => {
  if (path === "/lists") return { result: lists };
  assert.equal(path, "/lists/managed/items?per_page=1000");
  return { result: domains.map(value => ({ value })), result_info: { total_count: total } };
};

test("plans additions, removals and ignores manually managed lists", async () => {
  const plan = await planZeroTrustListSync(["keep.example.com", "add.example.com"],
    mockRead(["keep.example.com", "remove.example.com"]));
  assert.equal(plan.additionCount, 1);
  assert.equal(plan.removalCount, 1);
  assert.deepEqual(plan.patches.managed.remove, ["remove.example.com"]);
  assert.deepEqual(plan.patches.managed.append.map(item => item.value), ["add.example.com"]);
  assert.match(plan.blockedReason, /Refusing to remove/);
});

test("identifies new chunks and rejects incomplete reads or empty input", async () => {
  const full = Array.from({ length: 1000 }, (_, i) => `sub${i}.example.com`);
  const plan = await planZeroTrustListSync([...full, "new.example.com"], mockRead(full));
  assert.equal(plan.nextListNumber, 5);
  assert.deepEqual(plan.newItems, ["new.example.com"]);
  assert.equal(plan.blockedReason, null);
  await assert.rejects(planZeroTrustListSync(["new.example.com"], mockRead(full, 1001)), /Could not read all/);
  await assert.rejects(planZeroTrustListSync([], () => assert.fail("must not read")), /empty blocklist/);
});

test("preview CLI displays exact changes, checks the limit and makes only GETs", () => {
  const cwd = mkdtempSync(join(tmpdir(), "gateway-preview-"));
  try {
    writeFileSync(join(cwd, "allowlist.txt"), "allowed.example.com\n");
    writeFileSync(join(cwd, "blocklist.txt"), "keep.example.com\nadd.example.com\n");
    const preload = join(cwd, "mock.mjs");
    writeFileSync(preload, `
      let calls = 0;
      process.on("exit", () => {
        if (calls !== 2) { console.error("unexpected calls", calls); process.exitCode = 1; }
      });
      globalThis.fetch = async (url, opts) => {
        ++calls;
        if (opts.method !== "GET" || new URL(url).hostname !== "api.cloudflare.com") {
          console.error("unexpected network request"); process.exit(41);
        }
        if (new URL(url).pathname.endsWith("/gateway/lists")) {
          return Response.json({success:true,result:${JSON.stringify(lists)}});
        }
        if (new URL(url).pathname.endsWith("/gateway/lists/managed/items")) {
          return Response.json({success:true,result:[{value:"keep.example.com"},{value:"remove.example.com"}],result_info:{total_count:2}});
        }
        console.error("unexpected URL"); process.exit(42);
      };
    `);
    const run = spawnSync(process.execPath, ["--import", preload, script, "--preview", "--details"], {
      cwd, encoding: "utf8", env: {
        ...process.env, CLOUDFLARE_ACCOUNT_ID: "test", CLOUDFLARE_API_TOKEN: "test",
        CGPS_MAX_REMOVAL_PERCENT: "20", DISCORD_WEBHOOK_URL: "https://example.invalid/webhook",
      },
    });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /Total: \+1 \/ -1/);
    assert.match(run.stdout, /Apply blocked/);
    assert.match(run.stdout, /\[update\] CGPS List - Chunk 4: \+1 \/ -1/);
    assert.match(run.stdout, /\+ "add\.example\.com"/);
    assert.match(run.stdout, /- "remove\.example\.com"/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("plans 64,000 existing domains without touching unaffected lists", async () => {
  const inventory = Array.from({ length: 64 }, (_, i) => ({
    id: `list-${i}`, name: `CGPS List - Chunk ${i + 1}`, type: "DOMAIN",
  }));
  const chunks = inventory.map((_, i) =>
    Array.from({ length: 1000 }, (_, j) => `d${i}-${j}.example.com`));
  const desired = [...chunks.flat().filter(domain => domain !== "d38-2.example.com"),
    "new.example.com"];
  let reads = 0;
  const plan = await planZeroTrustListSync(desired, async (path) => {
    reads++;
    if (path === "/lists") return { result: inventory, result_info: { total_count: 64 } };
    const index = Number(path.match(/list-(\d+)\/items/)[1]);
    return { result: chunks[index].map(value => ({ value })), result_info: { total_count: 1000 } };
  });
  assert.equal(reads, 65);
  assert.deepEqual(Object.keys(plan.patches), ["list-38"]);
  assert.deepEqual(plan.patches["list-38"].remove, ["d38-2.example.com"]);
  assert.deepEqual(plan.patches["list-38"].append.map(entry => entry.value), ["new.example.com"]);
  assert.equal(plan.blockedReason, null);
});

test("fails closed on a partial inventory or a managed-name collision", async () => {
  await assert.rejects(planZeroTrustListSync(["new.example.com"], async () => ({
    result: lists, result_info: { total_count: 3 },
  })), /did not return all lists/);
  await assert.rejects(planZeroTrustListSync(["new.example.com"], async () => ({
    result: [lists[0], { ...lists[0], id: "collision" }],
  })), /duplicate identifiers/);
});

test("reports all removal entries when the same domain is in two chunks", async () => {
  const other = { id: "other", name: "CGPS List - Chunk 5", type: "DOMAIN" };
  const plan = await planZeroTrustListSync(["keep.example.com"], async path =>
    path === "/lists"
      ? { result: [lists[0], other] }
      : { result: [{ value: "keep.example.com" }, { value: "remove.example.com" }],
          result_info: { total_count: 2 } });
  assert.equal(plan.removalCount, 2);
  assert.deepEqual(plan.patches.managed.remove, ["remove.example.com"]);
  assert.deepEqual(plan.patches.other.remove, ["remove.example.com"]);
  assert.match(plan.blockedReason, /Refusing to remove 2 of 4/);
});
