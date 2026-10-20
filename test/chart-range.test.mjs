// Chart ranges on /financial-digest, against the bundled Worker (npm test builds it) with a fake KV
// and a fake upstream fetch: no network, no Cloudflare account.
import assert from "node:assert/strict";

const worker = (await import("../dist/test-worker.mjs")).default;
const store = new Map();
const kv = {
  async get(key) { return store.get(key) ?? null; },
  async put(key, value) { store.set(key, value); },
};
const env = { API_CACHE: kv, ATLAS_PROXY_SECRET: "s3cret", FINNHUB_API_KEY: "k" };
const upstream = [];
globalThis.fetch = async (url) => {
  upstream.push(String(url));
  return new Response(JSON.stringify({ chart: { result: [{ meta: {} }] } }), { status: 200 });
};

async function call(query, secret = "s3cret") {
  const req = new Request(`https://proxy.example/financial-digest?${query}`, {
    headers: secret ? { "X-Atlas-Proxy-Secret": secret } : {},
  });
  const res = await worker.fetch(req, env);
  return { status: res.status, body: await res.text(), cache: res.headers.get("X-Cache-Status") };
}

// range=all asks Yahoo for every daily close by period window, never range=max.
const before = Math.floor(Date.now() / 1000);
let r = await call("type=chart&ticker=QQQ&range=all");
assert.equal(r.status, 200);
const all = new URL(upstream.at(-1));
assert.equal(all.pathname, "/v8/finance/chart/QQQ");
assert.equal(all.searchParams.get("period1"), "0");
assert.ok(Number(all.searchParams.get("period2")) >= before);
assert.equal(all.searchParams.get("interval"), "1d");
assert.equal(all.searchParams.get("range"), null);

// A second call is a cache hit; its key is not shared with the one-month window.
r = await call("type=chart&ticker=QQQ&range=all");
assert.equal(r.cache, "HIT");
assert.equal(upstream.length, 1);
r = await call("type=chart&ticker=QQQ&range=1mo");
assert.equal(r.cache, "MISS");
assert.equal(new URL(upstream.at(-1)).search, "?range=1mo&interval=1d");

// Earlier ranges and no range behave as before; index tickers still pass.
await call("type=chart&ticker=%5EGSPC&range=5d");
assert.equal(new URL(upstream.at(-1)).search, "?range=5d&interval=1d");
await call("type=chart&ticker=AMD");
assert.equal(new URL(upstream.at(-1)).search, "");

// Unknown ranges, including Yahoo's max, are refused before any upstream call.
for (const bad of ["max", "10y", "ALL", "all&x"]) {
  const n = upstream.length;
  r = await call(`type=chart&ticker=QQQ&range=${encodeURIComponent(bad)}`);
  assert.equal(r.status, 400, bad);
  assert.match(r.body, /range 5d, 1mo, 3mo or all/);
  assert.equal(upstream.length, n);
}

// The secret check still comes first.
r = await call("type=chart&ticker=QQQ&range=all", "");
assert.equal(r.status, 401);
r = await worker.fetch(new Request("https://proxy.example/financial-digest?type=chart&ticker=QQQ&range=all"),
                       { ...env, ATLAS_PROXY_SECRET: "" });
assert.equal(r.status, 500);

console.log("chart range checks passed");
