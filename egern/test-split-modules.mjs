import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

function loadYAML(relativePath) {
  const fullPath = fileURLToPath(new URL(relativePath, import.meta.url));
  return JSON.parse(execFileSync("ruby", ["-ryaml", "-rjson", "-e",
    "puts JSON.generate(YAML.safe_load(File.read(ARGV[0])))", fullPath], { encoding: "utf8" }));
}

const core = loadYAML("./seeko-bridge-core.yaml");
assert.deepEqual(core.dns?.hosts, { "bridge.seeko.internal": "192.0.2.1" });
assert.deepEqual(core.mitm?.hostnames, ["bridge.seeko.internal"]);
assert.deepEqual(core.rules, [{ domain: { match: "bridge.seeko.internal", policy: "DIRECT" } }]);
assert.equal(core.scriptings.length, 1);
assert.ok(core.scriptings[0].http_request);
assert.equal(
  core.scriptings[0].http_request.script_url,
  "https://raw.githubusercontent.com/double-tu/seeko-scripts/main/egern/seeko-bridge.js"
);

const xhs = loadYAML("./sources/xiaohongshu.yaml");
const expectedHosts = ["rec.xiaohongshu.com", "edith.xiaohongshu.com", "so.xiaohongshu.com"];
assert.deepEqual(xhs.mitm?.hostnames, expectedHosts);
assert.equal(xhs.env_schema, undefined, "Source module must not duplicate BRIDGE_TOKEN config");
assert.deepEqual(xhs.rules, expectedHosts.map(host => ({
  and: {
    match: [
      { domain: { match: host } },
      { protocol: { match: "udp" } },
      { dest_port: { match: "443" } },
    ],
    policy: "REJECT",
  },
})));
assert.equal(xhs.header_rewrites?.length, 1);
assert.equal(xhs.header_rewrites[0].delete?.name, "Alt-Svc");
assert.equal(xhs.header_rewrites[0].delete?.type, "response");
assert.equal(xhs.scriptings.length, 1);
assert.ok(xhs.scriptings[0].http_response);
assert.equal(
  xhs.scriptings[0].http_response.script_url,
  "https://raw.githubusercontent.com/double-tu/seeko-scripts/main/egern/seeko-bridge.js"
);
const matchRegex = new RegExp(xhs.scriptings[0].http_response.match);
assert.ok(matchRegex.test("https://edith.xiaohongshu.com/api/sns/v5/note/comment/list?note_id=1"));
assert.ok(matchRegex.test("https://edith.xiaohongshu.com:443/api/sns/v5/note/comment/list?note_id=1"));
assert.ok(matchRegex.test("https://edith.xiaohongshu.com/api/sns/v3/note/comment/sub_comments?comment_id=1"));
assert.ok(!matchRegex.test("https://example.com/api/sns/v5/note/comment/list"));

// Verify published Xiaohongshu rule package JSON is valid seeko.mapping/1 rev >= 14.
const rulePkg = JSON.parse(fs.readFileSync(fileURLToPath(new URL("../rules/xiaohongshu-ios.json", import.meta.url)), "utf8"));
assert.equal(rulePkg.format, "seeko.mapping/1");
assert.equal(rulePkg.id, "xiaohongshu-ios");
assert.ok(rulePkg.revision >= 14);
assert.ok(Array.isArray(rulePkg.rules) && rulePkg.rules.length >= 11);

console.log("EGERN_SPLIT_MODULES_AND_RULES_PASSED");
