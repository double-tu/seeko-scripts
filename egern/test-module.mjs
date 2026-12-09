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
const expectedHosts = [
  "rec.xiaohongshu.com",
  "edith.xiaohongshu.com",
  "so.xiaohongshu.com",
  "api.zhihu.com",
  "page-info.zhihu.com",
];
assert.deepEqual(yaml.rules, [
  { domain: { match: "bridge.seeko.internal", policy: "DIRECT" } },
  ...expectedHosts.map(host => ({
    and: {
      match: [
        { domain: { match: host } },
        { protocol: { match: "udp" } },
        { dest_port: { match: "443" } },
      ],
      policy: "REJECT",
    },
  })),
], "Only the bridge host uses DIRECT and captured MITM hosts reject UDP/443 (QUIC)");
assert.equal(yaml.header_rewrites?.length, 2);
assert.equal(yaml.header_rewrites[0].delete?.name, "Alt-Svc");
assert.equal(yaml.header_rewrites[0].delete?.type, "response");
assert.ok(new RegExp(yaml.header_rewrites[0].delete.match).test("https://edith.xiaohongshu.com/api/sns/v5/note/comment/list"));
assert.ok(new RegExp(yaml.header_rewrites[0].delete.match).test("https://api.zhihu.com/topstory/recommend"));
assert.ok(!new RegExp(yaml.header_rewrites[0].delete.match).test("https://example.com/api/sns/v5/note/comment/list"));
assert.equal(yaml.header_rewrites[1].replace?.name, "Accept-Encoding");
assert.equal(yaml.header_rewrites[1].replace?.value, "gzip, deflate");
assert.equal(yaml.header_rewrites[1].replace?.type, "request");
assert.ok(new RegExp(yaml.header_rewrites[1].replace.match).test("https://edith.xiaohongshu.com/api/sns/v5/note/comment/list"));
assert.ok(!new RegExp(yaml.header_rewrites[1].replace.match).test("https://example.com/api/sns/v5/note/comment/list"));
const request = yaml.scriptings.find(x => x.http_request).http_request;
const response = yaml.scriptings.find(x => x.http_response).http_response;
assert.equal(request.env.BRIDGE_TOKEN, "");
assert.equal(response.env.BRIDGE_TOKEN, "");
assert.equal(request.env.MAX_ITEMS, "500");
assert.equal(request.env.MAX_TOTAL_BYTES, "12000000");
assert.equal(request.env.MAX_ENTRY_BYTES, "850000");
assert.equal(response.max_size, 2097152);
assert.ok(new RegExp(request.match).test("https://bridge.seeko.internal/v1/status"));
assert.ok(new RegExp(request.match).test("http://bridge.seeko.internal/v1/drain?limit=2"));
assert.ok(!new RegExp(request.match).test("https://bridge.seeko.internal.evil.test/v1/status"));
assert.ok(new RegExp(response.match).test("https://rec.xiaohongshu.com/api/sns/v6/homefeed?refresh=1"));
assert.ok(new RegExp(response.match).test("https://edith.xiaohongshu.com:443/api/sns/v5/note/comment/list?note_id=1"));
assert.ok(new RegExp(response.match).test("https://api.zhihu.com/topstory/recommend?limit=8"));
assert.ok(new RegExp(response.match).test("https://api.zhihu.com/comment_v5/answers/12345/root_comment?order_by=score"));
assert.ok(new RegExp(response.match).test("https://page-info.zhihu.com/articles/v2/67890"));
assert.ok(!new RegExp(response.match).test("https://rec.xiaohongshu.com/api/sns/v6/other"));
assert.ok(!new RegExp(response.match).test("https://api.zhihu.com/ab/config"));
assert.equal(request.script_url, response.script_url);
assert.equal(request.body_required, true);
assert.equal(response.body_required, true);
// Module env overrides each script's env according to Egern's documented precedence.
const token = "synthetic-local-pairing-token";
const moduleEnv = { BRIDGE_TOKEN: token, MAX_ITEMS: "23" };
const result = await bridgeHandler({
  env: { ...request.env, ...moduleEnv },
  storage: { getJSON() { return null; } },
  request: { method: "GET", url: "https://bridge.seeko.internal/v1/status",
    headers: new Headers({ "X-Seeko-Token": token }) },
  respond(response) { return { directResponse: response }; },
});
assert.equal(result.directResponse.status, 200);
assert.equal(JSON.parse(result.directResponse.body).maxItems, 23);
console.log("EGERN_PARSED_MODULE_CONTRACT_PASSED");
