import test from "node:test";
import assert from "node:assert/strict";
import { fetchRetry } from "../lib/utils.js";

const testUrl = "https://api.cloudflare.com/test";
const fake = (t, http) => t.mock.method(globalThis, "fetch", http);
const fail = (status, headers) => new Response(null, { status, headers });

test("read retries transient failures with bounded exponential backoff", async (t) => {
  const fn = fake(t, async () => fail(500));
  const delays = [];
  await assert.rejects(fetchRetry(testUrl, {}, { sleep: async ms => delays.push(ms) }), /HTTP 500/);
  assert.equal(fn.mock.callCount(), 4);
  assert.deepEqual(delays, [1000, 2000, 4000]);
});

test("read respects Retry-After and does not retry permanent HTTP failures", async (t) => {
  let calls = 0;
  fake(t, async () => [fail(429, { "Retry-After": "7" }), fail(403)][calls++]);
  const delays = [];
  await assert.rejects(fetchRetry(testUrl, {}, { sleep: async ms => delays.push(ms) }), /HTTP 403/);
  assert.equal(calls, 2);
  assert.deepEqual(delays, [7000]);
});

test("Retry-After beyond the budget stops instead of retrying too early", async (t) => {
  const fn = fake(t, async () => fail(429, { "Retry-After": "180" }));
  await assert.rejects(fetchRetry(testUrl, {}, { sleep: () => assert.fail("unexpected retry") }), /HTTP 429/);
  assert.equal(fn.mock.callCount(), 1);
});

test("a network error on a read can recover, but a write is never replayed", async (t) => {
  let calls = 0;
  fake(t, async (_url, options) => {
    ++calls;
    if (calls !== 2) throw new TypeError("socket closed");
    assert.equal(options.method, "GET");
    return new Response("ok");
  });
  assert.equal(await (await fetchRetry(testUrl, {}, { sleep: async () => {} })).text(), "ok");
  await assert.rejects(fetchRetry(testUrl, { method: "PATCH" }, { sleep: () => assert.fail("unexpected retry") }), /network error/);
  assert.equal(calls, 3);
});

// No real Cloudflare credentials, requests, or webhook.
process.env.CLOUDFLARE_ACCOUNT_ID = "test";
process.env.CLOUDFLARE_API_TOKEN = "test";
delete process.env.DISCORD_WEBHOOK_URL;
delete process.env.WEBHOOK_URL;
process.env.CGPS_MAX_REMOVAL_PERCENT = "100";
const { synchronizeZeroTrustLists } = await import("../lib/api.js");

for (const recovered of [true, false]) {
  test(`write timeout ${recovered ? "confirmed by the next read" : "stops if not confirmed"}`, async (t) => {
    let values = ["old.example.com"];
    const methods = [];
    fake(t, async (url, options) => {
      const {pathname} = new URL(url);
      methods.push(options.method);
      if (pathname.endsWith("/gateway/lists"))
        return Response.json({ success: true, result: [{ id: "chunk", name: "CGPS List - Chunk 1", type: "DOMAIN" }] });
      if (pathname.endsWith("/chunk/items"))
        return Response.json({ success: true, result: values.map(value => ({ value })), result_info: { total_count: values.length } });
      assert.equal(options.method, "PATCH");
      if (recovered) values = ["new.example.com"];
      return fail(500);
    });
    if (recovered) await synchronizeZeroTrustLists(["new.example.com"]);
    else await assert.rejects(synchronizeZeroTrustLists(["new.example.com"]), /stopping without replaying/);
    assert.deepEqual(methods, ["GET", "GET", "PATCH", "GET"]);
  });
}

test("a create that succeeded before HTTP 502 is confirmed without a second POST", async (t) => {
  let created = false;
  const methods = [];
  fake(t, async (url, options) => {
    const {pathname} = new URL(url);
    methods.push(options.method);
    if (options.method === "POST") {
      created = true;
      return fail(502);
    }
    if (pathname.endsWith("/gateway/lists")) return Response.json({
      success: true, result: created ? [{ id: "new", name: "CGPS List - Chunk 1", type: "DOMAIN" }] : [],
    });
    assert(pathname.endsWith("/new/items"));
    return Response.json({ success: true, result: [{ value: "new.example.com" }], result_info: { total_count: 1 } });
  });
  await synchronizeZeroTrustLists(["new.example.com"]);
  assert.deepEqual(methods, ["GET", "POST", "GET", "GET"]);
});
