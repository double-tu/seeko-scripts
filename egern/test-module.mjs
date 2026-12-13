import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import bridgeHandler from "./seeko-bridge.js";

const modulePath = fileURLToPath(new URL("./seeko-bridge.yaml", import.meta.url));
const yaml = JSON.parse(execFileSync("ruby", ["-ryaml", "-rjson", "-e",
  "puts JSON.generate(YAML.safe_load(File.read(ARGV[0])))", modulePath], { encoding: "utf8" }));

assert.ok(yaml.env_schema?.BRIDGE_TOKEN, "Egern must expose a local pairing control");
assert.notEqual(yaml.env_schema.BRIDGE_TOKEN.default_value, "REPLACE_WITH_SEEKO_PAIRING_TOKEN");
assert.deepEqual(yaml.dns?.hosts, { "bridge.seeko.internal": "192.0.2.1" },
  "The bridge must enter the tunnel instead of bypassing it through loopback");

// Must include bridge host + all active official rule capture hosts
const mitmHosts = new Set(yaml.mitm?.hostnames || []);
for (const expectedHost of [
  "bridge.seeko.internal",
  "rec.xiaohongshu.com",
  "edith.xiaohongshu.com",
  "so.xiaohongshu.com",
  "api.zhihu.com",
  "page-info.zhihu.com",
  "api.m.jd.com",
  "mp.weixin.qq.com",
  "trade-acs.m.taobao.com",
  "acs.m.goofish.com",
  "mapi.dianping.com",
]) {
  assert.ok(mitmHosts.has(expectedHost), `Missing expected MITM host: ${expectedHost}`);
}

// Verify bridge DIRECT rule + per-host QUIC reject + raw-IP-only QUIC reject + guarded opaque CIDRs
assert.deepEqual(yaml.rules[0], { domain: { match: "bridge.seeko.internal", policy: "DIRECT" } });
const globalQUIC = yaml.rules.filter((r) => r?.and?.policy === "REJECT" && r.and.match?.length === 2);
assert.equal(globalQUIC.length, 0, "Must never emit unconditional global UDP/443 REJECT");
const rawIPQUIC = yaml.rules.filter((r) => r?.and?.policy === "REJECT" && r.and.match?.length === 3 && r.and.match[2]?.not?.match?.domain_regex?.match === "[a-zA-Z]");
assert.equal(rawIPQUIC.length, 1, "Must include exactly one raw-IP-only UDP/443 REJECT rule");
const rawUnconditionalCIDR = yaml.rules.filter((r) => r?.ip_cidr?.policy === "REJECT");
assert.equal(rawUnconditionalCIDR.length, 0, "Must never emit unconditional ip_cidr REJECT");

// Header rewrites: Alt-Svc, Accept-Encoding, plus Dianping zstd-v/pragma-compress
assert.equal(yaml.header_rewrites?.length, 4);
assert.equal(yaml.header_rewrites[0].delete?.name, "Alt-Svc");
assert.equal(yaml.header_rewrites[0].delete?.type, "response");
assert.ok(new RegExp(yaml.header_rewrites[0].delete.match).test("https://edith.xiaohongshu.com/api/sns/v5/note/comment/list"));
assert.ok(new RegExp(yaml.header_rewrites[0].delete.match).test("https://api.zhihu.com/topstory/recommend"));
assert.ok(!new RegExp(yaml.header_rewrites[0].delete.match).test("https://example.com/api/sns/v5/note/comment/list"));
assert.equal(yaml.header_rewrites[1].replace?.name, "Accept-Encoding");
assert.equal(yaml.header_rewrites[1].replace?.value, "gzip, deflate");
assert.equal(yaml.header_rewrites[1].replace?.type, "request");
assert.ok(new RegExp(yaml.header_rewrites[1].replace.match).test("https://edith.xiaohongshu.com/api/sns/v5/note/comment/list?note_id=1"));
assert.ok(!new RegExp(yaml.header_rewrites[1].replace.match).test("https://edith.xiaohongshu.com/api/sns/v4/note/comment/post"),
  "Must NOT rewrite Accept-Encoding on uncaptured write endpoints like XHS comment/post");

const request = yaml.scriptings.find((x) => x.http_request).http_request;
const response = yaml.scriptings.find((x) => x.http_response).http_response;
assert.equal(request.env.BRIDGE_TOKEN, "");
assert.equal(response.env.BRIDGE_TOKEN, "");
assert.equal(request.env.MAX_ITEMS, "500");
assert.equal(request.env.MAX_TOTAL_BYTES, "12000000");
assert.equal(request.env.MAX_ENTRY_BYTES, "850000");
assert.equal(response.max_size, 2097152);
assert.ok(request.update_interval > 0 && request.update_interval <= 300);
assert.ok(response.update_interval > 0 && response.update_interval <= 300);

// Control API includes /v1/config and /v1/config/v2 for dynamic hot-push
assert.ok(new RegExp(request.match).test("https://bridge.seeko.internal/v1/status"));
assert.ok(new RegExp(request.match).test("http://bridge.seeko.internal/v1/drain?limit=2"));
assert.ok(new RegExp(request.match).test("https://bridge.seeko.internal/v1/config"));
assert.ok(new RegExp(request.match).test("https://bridge.seeko.internal/v1/config/v2"));
assert.ok(!new RegExp(request.match).test("https://bridge.seeko.internal.evil.test/v1/status"));

// Exact-endpoint response matcher only intercepts declared capture paths,
// never buffering or touching uncaptured write endpoints like XHS comment/post.
assert.ok(new RegExp(response.match).test("https://rec.xiaohongshu.com/api/sns/v6/homefeed?refresh=1"));
assert.ok(new RegExp(response.match).test("https://edith.xiaohongshu.com/api/sns/v5/note/comment/list?note_id=1"));
assert.ok(new RegExp(response.match).test("https://mp.weixin.qq.com/mp/getainfo?fasttmplajax=1"));
assert.ok(new RegExp(response.match).test("https://api.m.jd.com/client.action"));
assert.ok(!new RegExp(response.match).test("https://edith.xiaohongshu.com/api/sns/v4/note/comment/post"),
  "Must NOT intercept uncaptured XHS write endpoints with http_response body_required");
assert.ok(!new RegExp(response.match).test("https://mp.weixin.qq.com/s?__biz=123"));
assert.ok(!new RegExp(response.match).test("https://example.com/api/sns/v6/homefeed"));
// Subtitle CDN matches both http:// and https:// without widening other hosts to plain HTTP
assert.ok(new RegExp(response.match).test("http://aisubtitle.hdslb.com/bfs/ai_subtitle/prod/abc123?auth_key=1"));
assert.ok(new RegExp(response.match).test("https://aisubtitle.hdslb.com/bfs/ai_subtitle/prod/abc123?auth_key=1"));
assert.ok(!new RegExp(response.match).test("http://rec.xiaohongshu.com/api/sns/v6/homefeed"),
  "Non-subtitle endpoints must stay strictly https://");
assert.equal(request.script_url, response.script_url);
assert.equal(request.body_required, true);
assert.equal(response.body_required, true);

// MODULE_HOSTS must parse and match mitmHosts minus bridge host
const parsedModuleHosts = JSON.parse(request.env.MODULE_HOSTS);
assert.ok(Array.isArray(parsedModuleHosts) && parsedModuleHosts.includes("api.m.jd.com") && parsedModuleHosts.includes("mp.weixin.qq.com"));
assert.ok(!parsedModuleHosts.includes("bridge.seeko.internal"));

// MODULE_ENDPOINTS must be emitted on both scripts and match static response endpoints
const parsedReqModuleEndpoints = JSON.parse(request.env.MODULE_ENDPOINTS);
const parsedResModuleEndpoints = JSON.parse(response.env.MODULE_ENDPOINTS);
assert.ok(Array.isArray(parsedReqModuleEndpoints) && parsedReqModuleEndpoints.length > 0);
assert.deepEqual(parsedReqModuleEndpoints, parsedResModuleEndpoints);
const parsedEndpoints = JSON.parse(response.env.ENDPOINTS_JSON);
const sseEndpoints = parsedEndpoints.filter((ep) => ep.streamFramer === "sse.events");
assert.ok(sseEndpoints.length >= 2, "SSE endpoints must propagate streamFramer='sse.events'");

// Module env overrides each script's env according to Egern's documented precedence.
const token = "synthetic-local-pairing-token";
const moduleEnv = { BRIDGE_TOKEN: token, MAX_ITEMS: "23" };
const storageMap = new Map();
const mockStorage = {
  get(k) { return storageMap.has(k) ? storageMap.get(k) : null; },
  set(k, v) { storageMap.set(k, String(v)); },
  getJSON(k) { return storageMap.has(k) ? JSON.parse(storageMap.get(k)) : null; },
  setJSON(k, v) { storageMap.set(k, JSON.stringify(v)); },
  delete(k) { storageMap.delete(k); },
};
const result = await bridgeHandler({
  env: { ...request.env, ...moduleEnv },
  storage: mockStorage,
  request: { method: "GET", url: "https://bridge.seeko.internal/v1/status",
    headers: new Headers({ "X-Seeko-Token": token }) },
  respond(resp) { return { directResponse: resp }; },
});
assert.equal(result.directResponse.status, 200);
const statusBody = JSON.parse(result.directResponse.body);
assert.equal(statusBody.maxItems, 23);
assert.equal(statusBody.supportsDynamicConfig, true);
assert.ok(Array.isArray(statusBody.moduleHosts) && statusBody.moduleHosts.includes("api.m.jd.com"));
assert.deepEqual(statusBody.missingEndpoints, []);
assert.equal(statusBody.moduleEndpoints.length, parsedReqModuleEndpoints.length);

// Hot-pushing a new path on an existing host must flag missingEndpoints even when missingHosts is empty
const pushUncovered = await bridgeHandler({
  env: { ...request.env, ...moduleEnv },
  storage: mockStorage,
  request: {
    method: "POST",
    url: "https://bridge.seeko.internal/v1/config/v2",
    headers: new Headers({ "X-Seeko-Token": token }),
    async json() {
      return {
        configVersion: "cfg-module-check",
        requiredCapabilities: ["surfaceFiltering", "conjunctivePaths", "anyStatus"],
        endpoints: [
          { host: "edith.xiaohongshu.com", method: "GET", path: "/api/sns/v1/note/imagefeed", statuses: [200] },
          { host: "edith.xiaohongshu.com", method: "GET", path: "/api/sns/v99/uncovered", statuses: [200] },
        ],
      };
    },
  },
  respond(resp) { return { directResponse: resp }; },
});
assert.equal(pushUncovered.directResponse.status, 200);
const pushUncoveredBody = JSON.parse(pushUncovered.directResponse.body);
assert.deepEqual(pushUncoveredBody.missingHosts, []);
assert.deepEqual(pushUncoveredBody.missingEndpoints, ["edith.xiaohongshu.com/api/sns/v99/uncovered"]);

console.log("EGERN_PARSED_MODULE_CONTRACT_PASSED");
