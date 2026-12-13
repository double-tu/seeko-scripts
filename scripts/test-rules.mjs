#!/usr/bin/env node
/**
 * Validates compiled rule packages, `registry/index.json` SHA256/byte budgets,
 * JS expression syntax across all rules, and sanitized fixture smoke cases.
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  profileIdentity,
  derivedResponseMode,
  extractEndpoints,
  buildEgernModuleYAML,
} from "./build-rules.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const MAXIMUM_PACKAGE_BYTES = 524_288;

function sha256Hex(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function collectExpressions(node, out = []) {
  if (!node || typeof node !== "object") return out;
  if (typeof node.expr === "string") out.push(node.expr);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const item of value) collectExpressions(item, out);
    } else if (value && typeof value === "object") {
      collectExpressions(value, out);
    }
  }
  return out;
}

function extractLiteralPrefixes(expr) {
  const out = new Set();
  if (typeof expr !== "string") return out;
  const re = /['"]([A-Za-z0-9_-]+:)['"]\s*\+/g;
  let m;
  while ((m = re.exec(expr)) !== null) {
    out.add(m[1]);
  }
  return out;
}

function collectCollectionRuns(node, ruleId, out = []) {
  if (!node || typeof node !== "object") return out;
  if (node.type === "collectionRun") {
    out.push({ ruleId, emit: node });
  }
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const item of value) collectCollectionRuns(item, ruleId, out);
    } else if (value && typeof value === "object") {
      collectCollectionRuns(value, ruleId, out);
    }
  }
  return out;
}

function collectEntityEmits(node, ruleId, out = []) {
  if (!node || typeof node !== "object") return out;
  if (node.type === "entity") {
    out.push({ ruleId, emit: node });
  }
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const item of value) collectEntityEmits(item, ruleId, out);
    } else if (value && typeof value === "object") {
      collectEntityEmits(value, ruleId, out);
    }
  }
  return out;
}

function collectEmitsByType(node, ruleId, targetType, out = []) {
  if (!node || typeof node !== "object") return out;
  if (node.type === targetType) {
    out.push({ ruleId, emit: node });
  }
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const item of value) collectEmitsByType(item, ruleId, targetType, out);
    } else if (value && typeof value === "object") {
      collectEmitsByType(value, ruleId, targetType, out);
    }
  }
  return out;
}

// 1. Ensure compiled rules/*.json, registry/index.json, and registry/schema-lock.json match modular src/
execFileSync(process.execPath, [path.join(__dirname, "build-rules.mjs"), "--check"], {
  stdio: "inherit",
});

// 1b. Ensure registry/schema-lock.json is strictly append-only relative to git HEAD
const lockPath = path.join(repoRoot, "registry", "schema-lock.json");
assert.ok(fs.existsSync(lockPath), "Missing registry/schema-lock.json");
const currentLock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
assert.equal(currentLock.format, "seeko.schema-lock/1", "Unexpected schema-lock format");
try {
  const headLockRaw = execFileSync("git", ["-C", repoRoot, "show", "HEAD:registry/schema-lock.json"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  const headLock = JSON.parse(headLockRaw);
  for (const [k, v] of Object.entries(headLock.revisions || {})) {
    assert.equal(currentLock.revisions?.[k], v, `schema-lock.json must never alter or remove historical revision ${k}`);
  }
  for (const [k, v] of Object.entries(headLock.models || {})) {
    assert.deepEqual(currentLock.models?.[k], v, `schema-lock.json must never alter or remove historical model ${k}`);
  }
} catch (err) {
  if (err?.code === "ERR_ASSERTION") throw err;
  // First commit introducing schema-lock.json has no HEAD:registry/schema-lock.json yet.
}

// 2. Validate registry/index.json and each compiled rule package
const registryPath = path.join(repoRoot, "registry", "index.json");
const registry = JSON.parse(fs.readFileSync(registryPath, "utf8"));
assert.equal(registry.format, "seeko.registry/1", "Unexpected registry format");
assert.ok(Array.isArray(registry.packages) && registry.packages.length > 0, "Registry must list at least one package");

const packagesById = new Map();
for (const entry of registry.packages) {
  const rulePath = path.join(repoRoot, "rules", `${entry.id}.json`);
  assert.ok(fs.existsSync(rulePath), `Missing compiled rule file: ${rulePath}`);
  const buf = fs.readFileSync(rulePath);
  assert.ok(buf.length <= MAXIMUM_PACKAGE_BYTES, `${entry.id} exceeds ${MAXIMUM_PACKAGE_BYTES} bytes (${buf.length})`);
  assert.equal(entry.byteSize, buf.length, `byteSize mismatch for ${entry.id}`);
  assert.equal(entry.sha256, sha256Hex(buf), `sha256 mismatch for ${entry.id}`);
  assert.ok(entry.downloadURL.startsWith("https://"), `downloadURL must be HTTPS for ${entry.id}`);

  const pkg = JSON.parse(buf.toString("utf8"));
  assert.ok(["seeko.mapping/1", "seeko.mapping/2"].includes(pkg.format), `Unexpected format for ${entry.id}: ${pkg.format}`);
  assert.equal(pkg.id, entry.id);
  assert.equal(pkg.revision, entry.revision);
  assert.ok(Array.isArray(pkg.rules) && pkg.rules.length > 0 && pkg.rules.length <= 64);

  // Verify every JS expression parses cleanly and stays within Swift SourceMappingEngine's 4096-byte UTF-8 limit
  const exprs = collectExpressions(pkg.rules);
  assert.ok(exprs.length > 0, `${entry.id} has no expressions`);
  for (const expr of exprs) {
    const utf8Bytes = Buffer.byteLength(expr, "utf8");
    assert.ok(
      utf8Bytes <= 4096,
      `${entry.id} expression exceeds 4096 UTF-8 bytes (${utf8Bytes}): ${expr.slice(0, 80)}`
    );
    assert.doesNotThrow(() => new Function("input", "vars", "index", "n", "g", "c", "r", "a", "ref", "x", "p", "s", "d", "f", "it", "o", "b", "row", "noteID", "pageContextRow", `return (${expr});`),
      `Invalid JS expr in ${entry.id}: ${expr.slice(0, 80)}`);
  }

  // Verify canonical attribute naming (aligned with RuleFactory canonical_attributes.json & Swift CanonicalAttributeNormalizer)
  const DEPRECATED_ATTR_ALIASES = {
    "attribute.region": "attribute.ipLocation",
    "attribute.ipRegion": "attribute.ipLocation",
    "attribute.ip_location": "attribute.ipLocation",
    "attribute.location_ip": "attribute.ipLocation",
    "attribute.userId": "attribute.authorUserID",
    "attribute.authorId": "attribute.authorUserID",
    "attribute.uid": "attribute.authorUserID",
    "attribute.likeCount": "attribute.likes",
    "attribute.likedCount": "attribute.likes",
    "attribute.attitudesCount": "attribute.likes",
    "attribute.upvotes": "attribute.likes",
    "attribute.diggCount": "attribute.likes",
    "attribute.praiseCount": "attribute.likes",
    "attribute.commentCount": "attribute.comments",
    "attribute.commentsCount": "attribute.comments",
    "attribute.replyCount": "attribute.comments",
    "attribute.replies": "attribute.comments",
    "attribute.reposts": "attribute.shares",
    "attribute.repostCount": "attribute.shares",
    "attribute.shareCount": "attribute.shares",
    "attribute.sharedCount": "attribute.shares",
    "attribute.forwards": "attribute.shares",
    "attribute.favorites": "attribute.collects",
    "attribute.favCount": "attribute.collects",
    "attribute.collectCount": "attribute.collects",
    "attribute.collectedCount": "attribute.collects",
    "attribute.bookmarks": "attribute.collects",
    "attribute.viewCount": "attribute.views",
    "attribute.plays": "attribute.views",
    "attribute.playCount": "attribute.views",
    "attribute.reads": "attribute.views",
    "attribute.danmakuCount": "attribute.danmaku",
    "attribute.bulletCount": "attribute.danmaku",
    "attribute.videoDuration": "attribute.duration",
    "attribute.currentPrice": "attribute.price",
    "attribute.salePrice": "attribute.price",
    "attribute.marketPrice": "attribute.originalPrice",
    "attribute.linePrice": "attribute.originalPrice",
    "attribute.originPrice": "attribute.originalPrice",
    "attribute.rating": "attribute.score",
    "attribute.stars": "attribute.score",
    "attribute.rate": "attribute.score",
    "attribute.shopName": "attribute.shop",
    "attribute.seller": "attribute.shop",
    "attribute.storeName": "attribute.shop",
    "attribute.merchant": "attribute.shop",
    "attribute.salesTip": "attribute.sales",
    "attribute.soldText": "attribute.sales",
    "attribute.spec": "attribute.sku",
    "attribute.foodSpec": "attribute.sku",
    "attribute.specification": "attribute.sku",
    "attribute.poiAddress": "attribute.address",
    "attribute.channel": "attribute.category",
    "attribute.section": "attribute.category",
    "attribute.wantCount": "attribute.wants",
    "attribute.clientSource": "attribute.device",
    "attribute.keyword": "attribute.searchQuery",
    "attribute.query": "attribute.searchQuery",
  };
  for (const [mName, mSpec] of Object.entries(pkg.models || {})) {
    for (const fKey of Object.keys(mSpec?.fields || {})) {
      if (DEPRECATED_ATTR_ALIASES[fKey]) {
        assert.fail(
          `${entry.id}/models.${mName} uses deprecated attribute alias "${fKey}" (use canonical "${DEPRECATED_ATTR_ALIASES[fKey]}")`
        );
      }
    }
  }

  // Verify comment/entity parent integrity hygiene & cross-rule ID prefix consistency across all rules
  const emittedPrefixesByModel = new Map();
  const allEntityEmits = [];
  for (const rule of pkg.rules) {
    if (rule.match && rule.match.allowedRequestProtobufFields !== undefined) {
      const fields = rule.match.allowedRequestProtobufFields;
      assert.ok(
        Array.isArray(fields) && fields.length > 0 && fields.length <= 32,
        `${entry.id}/${rule.id} allowedRequestProtobufFields must be a non-empty array of <= 32 field numbers`
      );
      assert.equal(
        rule.match.requestCodec?.structuredDecoder?.id,
        "protobuf.wire",
        `${entry.id}/${rule.id} allowedRequestProtobufFields requires requestCodec.structuredDecoder.id === "protobuf.wire"`
      );
      const seenFields = new Set();
      for (const f of fields) {
        assert.ok(
          Number.isInteger(f) && f >= 1 && f <= 536870911 && !seenFields.has(f),
          `${entry.id}/${rule.id} invalid or duplicate allowedRequestProtobufFields entry: ${f}`
        );
        seenFields.add(f);
      }
    }
    if (rule.match && rule.match.allowedRequestFields !== undefined) {
      const fields = rule.match.allowedRequestFields;
      assert.ok(
        Array.isArray(fields) && fields.length > 0 && fields.length <= 32,
        `${entry.id}/${rule.id} allowedRequestFields must be a non-empty array of <= 32 field paths`
      );
      const seenPaths = new Set();
      for (const fp of fields) {
        assert.ok(
          typeof fp === "string" &&
            fp.length >= 1 &&
            fp.length <= 128 &&
            /^[A-Za-z0-9_.-]+$/.test(fp) &&
            !fp.startsWith(".") &&
            !fp.endsWith(".") &&
            !fp.includes("..") &&
            !fp.split(".").some((seg) => seg === "__proto__" || seg === "prototype" || seg === "constructor") &&
            !seenPaths.has(fp),
          `${entry.id}/${rule.id} invalid or duplicate allowedRequestFields entry: ${fp}`
        );
        seenPaths.add(fp);
      }
    }
    const varsObj = rule.vars || {};
    const ruleVarsExprs = Object.entries(varsObj).map(([k, v]) => [k, v?.expr || ""]);
    for (const [varName, varExpr] of ruleVarsExprs) {
      assert.ok(
        !/\|\|\s*['"]unknown['"]/.test(varExpr),
        `${entry.id}/${rule.id} vars.${varName} must not fall back to literal 'unknown' (use undefined instead)`
      );
    }
    // Check vars forward references under BOTH insertion order and alphabetical order (P0-03).
    const varNames = Object.keys(varsObj);
    for (const [orderLabel, orderedKeys] of [["insertion", varNames], ["sorted", [...varNames].sort()]]) {
      const seen = new Set();
      for (const varName of orderedKeys) {
        const expr = varsObj[varName]?.expr || "";
        const refRe = /\bvars\.([A-Za-z_$][A-Za-z0-9_$]*)/g;
        let m;
        while ((m = refRe.exec(expr)) !== null) {
          const ref = m[1];
          if (ref !== varName && Object.prototype.hasOwnProperty.call(varsObj, ref) && !seen.has(ref)) {
            assert.fail(
              `${entry.id}/${rule.id} vars.${varName} forward-references vars.${ref} under ${orderLabel} evaluation order`
            );
          }
        }
        seen.add(varName);
      }
    }
    // Verify collectionRun pageContext contracts (P0-05 + active search/profile guardrails).
    const activeProfileRe = /(browsing[_-]?history|profile|space|user[_-]?(posted|liked|faved|comments|collection|moments)|collection[_-]?contents)/i;
    const rulePathText = String(rule.match?.path || rule.match?.pathPrefix || "");
    for (const { emit: cr } of collectCollectionRuns(rule, rule.id)) {
      const colModel = cr.collection?.model;
      const pc = cr.pageContext;
      if (colModel === "search") {
        assert.equal(
          pc?.kind,
          "search",
          `${entry.id}/${rule.id} collectionRun model="search" must declare pageContext.kind="search"`
        );
      } else if (cr.queryText && !pc) {
        assert.fail(`${entry.id}/${rule.id} collectionRun with queryText must declare pageContext`);
      }
      if (colModel === "profile" || colModel === "space") {
        assert.equal(
          pc?.kind,
          "profile",
          `${entry.id}/${rule.id} collectionRun model="${colModel}" must declare pageContext.kind="profile"`
        );
      }
      if (pc && ["profile", "comments", "replies", "detail"].includes(pc.kind)) {
        assert.ok(
          pc.subject && typeof pc.subject.model === "string" && typeof pc.subject.id?.expr === "string" && pc.subject.id.expr.trim().length > 0,
          `${entry.id}/${rule.id} collectionRun pageContext.kind="${pc.kind}" must declare a non-empty subject`
        );
      }
      if (pc?.kind === "home" && (activeProfileRe.test(String(rule.id || "")) || activeProfileRe.test(rulePathText))) {
        assert.fail(
          `${entry.id}/${rule.id} active profile/history endpoint must not use pageContext.kind="home"`
        );
      }
    }
    const entityEmits = collectEntityEmits(rule, rule.id);
    for (const item of entityEmits) {
      allEntityEmits.push(item);
      const { emit } = item;
      const modelSpec = pkg.models?.[emit.model];
      assert.ok(modelSpec, `${entry.id}/${rule.id} emits unknown model "${emit.model}"`);
      if (!emittedPrefixesByModel.has(emit.model)) emittedPrefixesByModel.set(emit.model, new Set());
      for (const pfx of extractLiteralPrefixes(emit.id?.expr)) {
        emittedPrefixesByModel.get(emit.model).add(pfx);
      }
      if (modelSpec.kind === "core.comment") {
        assert.ok(
          emit.parent && typeof emit.parent.model === "string" && typeof emit.parent.id?.expr === "string" && emit.parent.id.expr.trim().length > 0,
          `${entry.id}/${rule.id} emits core.comment without a parent link`
        );
        assert.ok(
          !/rootidstr/.test(emit.parent.id.expr),
          `${entry.id}/${rule.id} must not use rootidstr as comment parent (causes self-referencing parent ID)`
        );
      }
      if (emit.parent) {
        assert.ok(
          pkg.models?.[emit.parent.model],
          `${entry.id}/${rule.id} parent references unknown model "${emit.parent.model}"`
        );
        assert.ok(
          !/['"]unknown['"]/.test(emit.parent.id?.expr || ""),
          `${entry.id}/${rule.id} parent.id.expr must not contain literal 'unknown'`
        );
      }
    }
    const ALLOWED_SUPP_KEYS = new Set(["type", "target", "textID", "role", "text", "startMs", "endMs", "language"]);
    const ALLOWED_SUPP_ROLES = new Set(["transcript", "danmaku_window", "ai_summary", "summary", "detail"]);
    for (const { emit } of collectEmitsByType(rule, rule.id, "supplementalText")) {
      for (const k of Object.keys(emit)) {
        assert.ok(ALLOWED_SUPP_KEYS.has(k), `${entry.id}/${rule.id} supplementalText has unsupported key "${k}"`);
      }
      assert.ok(emit.target && typeof emit.target === "object", `${entry.id}/${rule.id} supplementalText must declare target`);
      if (typeof emit.target.model === "string") {
        assert.ok(pkg.models?.[emit.target.model], `${entry.id}/${rule.id} supplementalText target references unknown model "${emit.target.model}"`);
      }
      assert.ok(emit.textID !== undefined, `${entry.id}/${rule.id} supplementalText must declare textID`);
      assert.ok(emit.text !== undefined, `${entry.id}/${rule.id} supplementalText must declare text`);
      assert.ok(emit.role !== undefined, `${entry.id}/${rule.id} supplementalText must declare role`);
      if (typeof emit.role === "string") {
        assert.notEqual(emit.role, "recognized_text", `${entry.id}/${rule.id} supplementalText must never emit role="recognized_text" (OCR-only)`);
        assert.ok(ALLOWED_SUPP_ROLES.has(emit.role), `${entry.id}/${rule.id} supplementalText has invalid role "${emit.role}"`);
      } else if (typeof emit.role?.expr === "string") {
        assert.ok(!/['"]recognized_text['"]/.test(emit.role.expr), `${entry.id}/${rule.id} supplementalText role.expr must not reference 'recognized_text'`);
      }
    }
    const ALLOWED_LINK_KEYS = new Set(["type", "target", "url", "host", "path", "queryKeys", "kind", "language", "label"]);
    for (const { emit } of collectEmitsByType(rule, rule.id, "resourceLink")) {
      for (const k of Object.keys(emit)) {
        assert.ok(ALLOWED_LINK_KEYS.has(k), `${entry.id}/${rule.id} resourceLink has unsupported key "${k}"`);
      }
      assert.ok(emit.target && typeof emit.target === "object", `${entry.id}/${rule.id} resourceLink must declare target`);
      if (typeof emit.target.model === "string") {
        assert.ok(pkg.models?.[emit.target.model], `${entry.id}/${rule.id} resourceLink target references unknown model "${emit.target.model}"`);
      }
      assert.ok(emit.kind !== undefined, `${entry.id}/${rule.id} resourceLink must declare kind`);
      const hasUrl = emit.url !== undefined;
      const hasHostPath = emit.host !== undefined && emit.path !== undefined;
      assert.ok(hasUrl !== hasHostPath, `${entry.id}/${rule.id} resourceLink must declare either url or host+path`);
    }
  }
  for (const { ruleId, emit } of allEntityEmits) {
    if (!emit.parent) continue;
    const known = emittedPrefixesByModel.get(emit.parent.model);
    if (!known || known.size === 0) continue;
    for (const pfx of extractLiteralPrefixes(emit.parent.id?.expr)) {
      assert.ok(
        known.has(pfx),
        `${entry.id}/${ruleId} parent.id uses prefix "${pfx}" for model "${emit.parent.model}", which is never emitted by any "${emit.parent.model}" rule (emitted: ${[...known].sort().join(", ")})`
      );
    }
  }
  packagesById.set(entry.id, pkg);
}

// 3. Evaluate sanitized fixture smoke cases
const fixturesRoot = path.join(repoRoot, "fixtures");
if (fs.existsSync(fixturesRoot)) {
  for (const dir of fs.readdirSync(fixturesRoot)) {
    const smokePath = path.join(fixturesRoot, dir, "smoke.json");
    if (!fs.existsSync(smokePath)) continue;
    const smoke = JSON.parse(fs.readFileSync(smokePath, "utf8"));
    const pkg = packagesById.get(smoke.packageId);
    assert.ok(pkg, `Fixture references unknown package ${smoke.packageId}`);

    for (const tc of smoke.cases) {
      const rule = pkg.rules.find((r) => r.id === tc.ruleId);
      assert.ok(rule, `Missing rule ${tc.ruleId} for fixture case ${tc.name}`);
      if (rule.match.host) {
        assert.equal(rule.match.host, tc.request.host);
      } else if (Array.isArray(rule.match.hosts)) {
        assert.ok(rule.match.hosts.includes(tc.request.host), `${tc.name}: host mismatch`);
      }
      if (rule.match.path) {
        assert.equal(rule.match.path, tc.request.path);
      } else if (rule.match.pathPrefix) {
        assert.ok(tc.request.path.startsWith(rule.match.pathPrefix), `${tc.name}: pathPrefix mismatch`);
      } else if (rule.match.pathTemplate) {
        const re = new RegExp("^" + rule.match.pathTemplate.replace(/\{[^/]+\}/g, "[^/]+") + "$");
        assert.ok(re.test(tc.request.path), `${tc.name}: pathTemplate mismatch`);
      }
      assert.equal(rule.match.method, tc.request.method);
      assert.ok(rule.match.status.includes(tc.response.status));

      const input = {
        endpoint: { method: tc.request.method, host: tc.request.host, path: tc.request.path },
        request: tc.request,
        response: tc.response,
        context: { sourceRecordId: "fixture-rec-1" },
      };
      const vars = {};
      for (const [k, def] of Object.entries(rule.vars || {})) {
        const fn = new Function("input", "vars", `return (${def.expr});`);
        vars[k] = fn(input, vars);
      }

      if (tc.expect.entryKind !== undefined) {
        assert.equal(vars.entry.kind, tc.expect.entryKind, `${tc.name}: entryKind`);
      }
      if (tc.expect.entryKeyword !== undefined) {
        assert.equal(vars.entry.keyword, tc.expect.entryKeyword, `${tc.name}: entryKeyword`);
      }
      if (tc.expect.noteID !== undefined) {
        assert.equal(vars.noteID, tc.expect.noteID, `${tc.name}: noteID`);
      }
      if (tc.expect.parentPostID !== undefined) {
        assert.equal(vars.parentPostID, tc.expect.parentPostID, `${tc.name}: parentPostID`);
      }
      if (tc.expect.itemCount !== undefined) {
        assert.equal((vars.item || vars.items || []).length, tc.expect.itemCount, `${tc.name}: itemCount`);
      }
      if (tc.expect.noteCount !== undefined) {
        const groups = tc.response.json.data || [];
        const notes = groups.flatMap((g) => g.note_list || []);
        assert.equal(notes.length, tc.expect.noteCount, `${tc.name}: noteCount`);
      }
      if (tc.expect.commentCount !== undefined) {
        const comments = tc.response.json.data?.comments || [];
        assert.equal(comments.length, tc.expect.commentCount, `${tc.name}: commentCount`);
      }
    }
  }
}

// 4. Unit tests for build-rules.mjs generator parity (R05-C-05, R10-C-03, R10-C-04, R12-C-01..03, R45-C-02, R01-C-05)
// R05-C-05: disjoint escaped profileIdentity
assert.equal(profileIdentity("xhs", "post"), "mapping.xhs.post");
assert.equal(profileIdentity("shop.order", "item"), "mapping/shop%2Eorder/item");
assert.equal(profileIdentity("shop", "order.item"), "mapping/shop/order%2Eitem");
assert.notEqual(profileIdentity("shop.order", "item"), profileIdentity("shop", "order.item"));
assert.equal(profileIdentity("a%b", "c/d"), "mapping/a%25b/c%2Fd");

// R12-C-03: form.urlencoded maps to text unless byteStages present
assert.equal(derivedResponseMode({ responseCodec: { structuredDecoder: { id: "form.urlencoded" } } }), "text");
assert.equal(
  derivedResponseMode({ responseCodec: { byteStages: [{ id: "gzip" }], structuredDecoder: { id: "form.urlencoded" } } }),
  "binary"
);
assert.equal(derivedResponseMode({ responseCodec: { streamFramer: { id: "sse.events" } } }), "text");

// R10-C-03, R10-C-04, R12-C-01, R12-C-02, R45-C-02, R01-C-05: extractEndpoints + YAML generation
const syntheticPkg = {
  id: "synthetic-parity",
  sourceNamespace: "synthetic",
  rules: [
    // R10-C-03 + R10-C-04: host with omitted path predicates -> pathPrefix="/"; omitted status -> anyStatus:true
    { id: "r-wildcard-path-status", match: { input: "http.json", host: "api.syn.test", method: "GET" } },
    // R10-C-04: explicit empty status: [] skips rule
    { id: "r-empty-status", match: { input: "http.json", host: "api.syn.test", path: "/skipped", status: [] } },
    // R12-C-02: queryEquals delimiter collision resistance
    { id: "r-qe-1", match: { input: "http.json", host: "api.syn.test", path: "/q", status: [200], queryEquals: { mode: "full&sort=hot" } } },
    { id: "r-qe-2", match: { input: "http.json", host: "api.syn.test", path: "/q", status: [200], queryEquals: { mode: "full", sort: "hot" } } },
    // R12-C-01: conjunctive pathPrefix + pathTemplate
    { id: "r-conj", match: { input: "http.json", host: "api.syn.test", pathPrefix: "/v1/public/", pathTemplate: "/v1/{kind}/items", status: [200] } },
    // R45-C-02 + R12-C-03: streamFramer + form.urlencoded
    {
      id: "r-sse",
      match: {
        input: "http.canonical",
        host: "api.syn.test",
        path: "/sse",
        status: [200],
        responseCodec: { streamFramer: { id: "sse.events" }, structuredDecoder: { id: "json" } },
      },
    },
    {
      id: "r-form",
      match: {
        input: "http.canonical",
        host: "api.syn.test",
        path: "/form",
        status: [200],
        responseCodec: { structuredDecoder: { id: "form.urlencoded" } },
      },
    },
  ],
};
const synEps = extractEndpoints([syntheticPkg]);
assert.equal(synEps.length, 6, "Expected 6 rules (empty status skipped; both colliding queryEquals retained)");
assert.equal(synEps[0].pathPrefix, "/");
assert.deepEqual(synEps[0].statuses, []);
assert.equal(synEps[0].anyStatus, true);
assert.equal(synEps.filter((e) => e.path === "/q").length, 2, "Structured dedup must not collide queryEquals");
const sseEp = synEps.find((e) => e.path === "/sse");
assert.equal(sseEp.responseMode, "text");
assert.equal(sseEp.streamFramer, "sse.events");
const formEp = synEps.find((e) => e.path === "/form");
assert.equal(formEp.responseMode, "text");

const synYamlText = buildEgernModuleYAML([
  {
    id: "conj-only",
    sourceNamespace: "conj",
    rules: [
      { id: "c1", match: { input: "http.json", host: "api.conj.test", pathPrefix: "/v1/public/", pathTemplate: "/v1/{kind}/items", status: [200] } },
    ],
  },
], "https://example.test");
const synYaml = JSON.parse(execFileSync("ruby", ["-ryaml", "-rjson", "-e",
  "puts JSON.generate(YAML.safe_load(STDIN.read))"], { input: synYamlText, encoding: "utf8" }));
const synResp = synYaml.scriptings.find((s) => s.http_response).http_response;
const synReq = synYaml.scriptings.find((s) => s.http_request).http_request;
const conjRe = new RegExp(synResp.match);
assert.ok(conjRe.test("https://api.conj.test/v1/public/items"), "Conjunctive YAML regex must match /v1/public/items");
assert.ok(!conjRe.test("https://api.conj.test/v1/private/items"), "Conjunctive YAML regex must reject /v1/private/items");
assert.deepEqual(
  JSON.parse(synReq.env.MODULE_ENDPOINTS),
  [{ host: "api.conj.test", pathPrefix: "/v1/public/", pathTemplate: "/v1/{kind}/items" }]
);
assert.equal(synReq.env.MODULE_ENDPOINTS, synResp.env.MODULE_ENDPOINTS);

console.log(`RULE_TESTS_PASSED (${packagesById.size} packages validated)`);
