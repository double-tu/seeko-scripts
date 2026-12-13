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
    assert.doesNotThrow(() => new Function("input", "vars", "index", "n", "g", "c", "r", "a", "ref", "x", "p", "s", "d", "f", "it", "o", "b", "row", "noteID", "pageContextRow", "lk", `return (${expr});`),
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
    const ALLOWED_METRIC_KEYS = new Set(["type", "subject", "name", "value", "unit", "precision"]);
    const ALLOWED_METRIC_PRECISIONS = new Set(["exact", "approximate"]);
    for (const { emit } of collectEmitsByType(rule, rule.id, "metricSample")) {
      for (const k of Object.keys(emit)) {
        assert.ok(ALLOWED_METRIC_KEYS.has(k), `${entry.id}/${rule.id} metricSample has unsupported key "${k}"`);
      }
      assert.ok(emit.subject && typeof emit.subject === "object", `${entry.id}/${rule.id} metricSample must declare subject`);
      const subjectModel = pkg.models?.[emit.subject.model];
      assert.ok(subjectModel, `${entry.id}/${rule.id} metricSample subject references unknown model "${emit.subject.model}"`);
      assert.ok(
        emit.subject.id !== undefined && (typeof emit.subject.id === "string" || typeof emit.subject.id?.expr === "string"),
        `${entry.id}/${rule.id} metricSample subject must declare id`
      );
      assert.ok(typeof emit.name === "string" && emit.name.length > 0, `${entry.id}/${rule.id} metricSample must declare non-empty string name`);
      const metricDef = subjectModel.fields?.[`metric.${emit.name}`];
      assert.ok(
        metricDef,
        `${entry.id}/${rule.id} metricSample references undeclared field "metric.${emit.name}" on model "${emit.subject.model}"`
      );
      assert.equal(
        emit.unit,
        metricDef.unit,
        `${entry.id}/${rule.id} metricSample unit "${emit.unit}" must match models.${emit.subject.model}.fields["metric.${emit.name}"].unit "${metricDef.unit}"`
      );
      assert.ok(
        ALLOWED_METRIC_PRECISIONS.has(emit.precision),
        `${entry.id}/${rule.id} metricSample precision must be "exact" or "approximate" (got "${emit.precision}")`
      );
      if (metricDef.kind === "decimal") {
        assert.notEqual(
          emit.precision,
          "exact",
          `${entry.id}/${rule.id} metricSample for decimal metric.${emit.name} must not use precision="exact"`
        );
      }
      assert.ok(emit.value !== undefined, `${entry.id}/${rule.id} metricSample must declare value`);
    }
    // Flag push-based loops assigning cover by raw loop index instead of output array length
    // (pre-filtered `kept.map((m, j) => ({ ..., role: j === 0 ? 'cover' : 'inline' }))` is safe).
    const rawIndexPushCoverRoleRe = /\.push\(\s*\{[^{}]*\brole\s*:\s*[A-Za-z_$][A-Za-z0-9_$]*\s*===?\s*0\s*\?\s*['"]cover['"]\s*:\s*['"]inline['"]/;
    for (const expr of collectExpressions(rule)) {
      assert.ok(
        !rawIndexPushCoverRoleRe.test(expr),
        `${entry.id}/${rule.id} must assign media cover role by filtered output array length (e.g. media.length === 0), not loop index === 0 (R34-C-01)`
      );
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

// 5. Batch 13D regression smoke tests (wechat-mp-ios, dianping-ios, weibo-ios, pinduoduo-ios)
function evalRuleRecords(pkg, ruleId, request, response) {
  const rule = pkg.rules.find((r) => r.id === ruleId);
  assert.ok(rule, `Missing rule ${pkg.id}/${ruleId}`);
  const input = {
    type: rule.match?.input || "http.canonical",
    endpoint: {
      method: request.method || rule.match?.method || "GET",
      host: request.host || rule.match?.host || rule.match?.hosts?.[0] || "example.test",
      path: request.path || rule.match?.path || "/",
    },
    request: { query: {}, form: {}, ...request },
    response: { status: 200, ...response },
    context: { sourceRecordId: "smoke-rec-1" },
  };
  function evalExpr(source, scope) {
    const keys = Object.keys(scope);
    const vals = keys.map((k) => scope[k]);
    return new Function(...keys, `return (${source});`)(...vals);
  }
  function resolveValue(raw, scope) {
    if (raw && typeof raw === "object" && !Array.isArray(raw) && Object.hasOwn(raw, "expr")) {
      return evalExpr(raw.expr, scope);
    }
    if (Array.isArray(raw)) return raw.map((x) => resolveValue(x, scope));
    if (raw && typeof raw === "object") {
      const out = {};
      for (const [k, v] of Object.entries(raw)) {
        const rv = resolveValue(v, scope);
        if (rv !== undefined) out[k] = rv;
      }
      return out;
    }
    return raw;
  }
  const records = [];
  function walk(node, parentScope) {
    const scope = { ...parentScope, vars: { ...(parentScope.vars || {}) } };
    for (const [k, def] of Object.entries(node.vars || {})) {
      scope.vars[k] = resolveValue(def, scope);
    }
    for (const raw of node.emit || []) {
      const rec = {};
      for (const [k, v] of Object.entries(raw)) {
        if (k === "fields") {
          const fields = {};
          for (const [fk, fv] of Object.entries(v || {})) {
            const resolved = resolveValue(fv, scope);
            if (resolved !== undefined) fields[fk] = resolved;
          }
          rec.fields = fields;
        } else if (k !== "references") {
          rec[k] = resolveValue(v, scope);
        }
      }
      records.push(rec);
    }
    for (const child of node.each || []) {
      const rows = resolveValue(child.from, scope);
      if (!Array.isArray(rows)) continue;
      for (let i = 0; i < rows.length; i++) {
        walk(child, { ...scope, [child.as]: rows[i], index: i });
      }
    }
  }
  walk(rule, { input, vars: {} });
  return records;
}

// 5a. wechat-mp-ios: R53-C-02 (dots inside account name) & R66-C-01 (appmsgid on ai.url)
{
  const wxmpPkg = packagesById.get("wechat-mp-ios");
  assert.ok(wxmpPkg, "Missing wechat-mp-ios package");
  const lyricRecs = evalRuleRecords(
    wxmpPkg,
    "audiolyrics-article-body",
    { query: { __biz: "MzA3", appmsgid: "2650001", idx: "1" } },
    {
      json: {
        audio_lyrics: {
          sentence_lyrics: [
            { text: "大模型工程实践。公众号：科技 2.0。" },
            { node_id: 1, text: "正文第一段。" },
          ],
        },
      },
    }
  );
  const lyricEntity = lyricRecs.find((r) => r.type === "entity");
  assert.ok(lyricEntity, "wechat-mp-ios audiolyrics-article-body should emit entity");
  assert.equal(lyricEntity.fields.title, "大模型工程实践");
  assert.equal(lyricEntity.fields.authorName, "科技 2.0");

  const ttsRecs = evalRuleRecords(
    wxmpPkg,
    "tts-article-meta",
    { query: { action: "getttslistenitem" } },
    {
      json: {
        tts_listenitem: {
          article_info: {
            url: "https://mp.weixin.qq.com/s?__biz=MzA3&appmsgid=2650009999&idx=1&sn=abc123",
            title: "文章标题",
            author: "AI.Lab",
          },
        },
      },
    }
  );
  const ttsEntity = ttsRecs.find((r) => r.type === "entity");
  assert.ok(ttsEntity, "wechat-mp-ios tts-article-meta must extract appmsgid from ai.url");
  assert.equal(ttsEntity.id, "appmsg:MzA3:2650009999:1");
}

// 5b. dianping-ios: R20-C-02 (anchored noteid), R52-C-01 (mixed price string), R21-C-01, R02-A-01, R48-C-02
{
  const dpPkg = packagesById.get("dianping-ios");
  assert.ok(dpPkg, "Missing dianping-ios package");
  const guideRecs = evalRuleRecords(
    dpPkg,
    "shop-guidelines",
    { query: { shopuuid: "  shopA  " } },
    {
      json: {
        "0xef84": {
          shopGuideLines: [
            {
              title: "探店攻略",
              content: "必点招牌菜",
              schema: "dianping://feed?shopid=20001&noteid=30001",
              feedPraiseInfo: { praiseCnt: 42 },
            },
          ],
        },
      },
    }
  );
  const guideEntity = guideRecs.find((r) => r.type === "entity");
  assert.equal(guideEntity?.id, "note:30001", "shop-guidelines must not match id= inside shopid=");
  const guideMetric = guideRecs.find((r) => r.type === "metricSample");
  assert.deepEqual(guideMetric, {
    type: "metricSample",
    subject: { model: "post", id: "note:30001" },
    name: "likes",
    value: 42,
    unit: "count",
    precision: "exact",
  });
  const guideRun = guideRecs.find((r) => r.type === "collectionRun");
  assert.equal(guideRun?.collection?.id, "guidelines:shopA");

  const catRecs = evalRuleRecords(
    dpPkg,
    "wxmp-category-list",
    {},
    {
      json: {
        cardList: [
          {
            shopCard: {
              shopBase: { shopUuid: "s1", shopName: "川菜馆" },
              content: [{ subContent: [{ text: "856条点评 · ¥128/人" }] }],
            },
          },
          {
            shopCard: {
              shopBase: { shopUuid: "s2", shopName: "异常价门店" },
              content: [{ subContent: [{ text: "856条点评 · -¥128/人" }] }],
            },
          },
        ],
      },
    }
  );
  const catEntities = catRecs.filter((r) => r.type === "entity");
  assert.equal(catEntities[0]?.fields["attribute.price"], "128", "wxmp-category-list must extract ¥128, not 856");
  assert.equal(catEntities[1]?.fields["attribute.price"], undefined, "wxmp-category-list must reject negative -¥128");

  const dishRecs = evalRuleRecords(
    dpPkg,
    "recommend-dishes",
    { query: { shopuuid: "shopA" } },
    {
      json: {
        "0xef84": {
          recommendTagList: [{ tagId: "d1", tagName: "水煮鱼", recommendCount: 35, price: "-12" }],
        },
      },
    }
  );
  const dishEntity = dishRecs.find((r) => r.type === "entity");
  assert.ok(dishEntity?.fields.body.includes("35人推荐"));
  assert.equal(dishEntity?.fields["attribute.sales"], undefined, "recommend-dishes must not map recommendCount to attribute.sales");
  assert.equal(dishEntity?.fields["attribute.price"], undefined, "_dec must reject negative string price");
}

// 5c. weibo-ios: R22-C-01 (preserve < > in plaintext) & R04-C-04 (status-like business error vs success)
{
  const wbPkg = packagesById.get("weibo-ios");
  assert.ok(wbPkg, "Missing weibo-ios package");
  const detailRecs = evalRuleRecords(
    wbPkg,
    "status-detail",
    {},
    {
      json: {
        detailInfo: {
          status: {
            idstr: "501234567890",
            longText: { longTextContent: "气温 < 0℃ 或 > 35℃" },
            text: "气温 < 0℃ 或 > 35℃<a href=\"https://t.cn/x\">全文</a>",
            attitudes_count: 88,
          },
        },
      },
    }
  );
  const detailEntity = detailRecs.find((r) => r.type === "entity");
  assert.equal(detailEntity?.fields.body, "气温 < 0℃ 或 > 35℃", "weibo status-detail must preserve < > in plaintext longTextContent");
  const detailMetric = detailRecs.find((r) => r.type === "metricSample");
  assert.deepEqual(detailMetric, {
    type: "metricSample",
    subject: { model: "post", id: "status:501234567890" },
    name: "likes",
    value: 88,
    unit: "count",
    precision: "exact",
  });

  const likeErrRecs = evalRuleRecords(
    wbPkg,
    "status-like",
    { form: { id: "501234567890" } },
    { json: { error_code: 20101, error: "target weibo does not exist" } }
  );
  assert.equal(likeErrRecs.length, 1);
  assert.equal(likeErrRecs[0].type, "actionEvent");
  assert.equal(likeErrRecs[0].outcome, "failed", "status-like must emit outcome='failed' on explicit business error");

  const likeEmptyRecs = evalRuleRecords(
    wbPkg,
    "status-like",
    { form: { id: "501234567890" } },
    { json: {} }
  );
  assert.equal(likeEmptyRecs.length, 0, "status-like must not emit confirmed on ambiguous empty response");

  const likeOkRecs = evalRuleRecords(
    wbPkg,
    "status-like",
    { form: { id: "501234567890" } },
    { json: { ok: 1 } }
  );
  assert.equal(likeOkRecs.length, 1);
  assert.equal(likeOkRecs[0].outcome, "confirmed");
  assert.deepEqual(likeOkRecs[0].target, { model: "post", id: "status:501234567890" });
}

// 5d. pinduoduo-ios: R52-C-02 (mall-reviews JSON specs), R14-C-02 (goods-detail market_price separation), R47-C-02
{
  const pddPkg = packagesById.get("pinduoduo-ios");
  assert.ok(pddPkg, "Missing pinduoduo-ios package");
  const mallRecs = evalRuleRecords(
    pddPkg,
    "mall-reviews",
    { query: { mall_id: "  9001  " } },
    {
      json: {
        comment_result: {
          mall_name: "官方旗舰店",
          data: [
            {
              review_id: "rev1",
              comment: "尺码合适",
              specs: '[{"spec_key":"颜色","spec_value":"蓝色"},{"spec_key":"尺码","spec_value":"大号"}]',
              favor_count: 15,
              goods_info: { goods_id: "g100", goods_name: "纯棉T恤", price: "39.9", price_original: "-10" },
            },
          ],
        },
      },
    }
  );
  const mallComment = mallRecs.find((r) => r.type === "entity" && r.model === "comment");
  assert.equal(mallComment?.fields["attribute.sku"], "蓝色 / 大号", "mall-reviews must parse JSON specs array");
  const mallPost = mallRecs.find((r) => r.type === "entity" && r.model === "post");
  assert.equal(mallPost?.fields["attribute.originalPrice"], undefined, "mall-reviews parseDec must reject negative string");
  const mallMetric = mallRecs.find((r) => r.type === "metricSample");
  assert.deepEqual(mallMetric, {
    type: "metricSample",
    subject: { model: "comment", id: "rev1" },
    name: "likes",
    value: 15,
    unit: "count",
    precision: "exact",
  });
  const mallRun = mallRecs.find((r) => r.type === "collectionRun");
  assert.equal(mallRun?.collection?.id, "mall-reviews:9001");

  const detailMarketOnly = evalRuleRecords(
    pddPkg,
    "goods-detail",
    {},
    {
      json: {
        goods: { goods_id: "g200", goods_name: "测试商品", market_price: 9900 },
        price: {},
      },
    }
  );
  const detailMarketEnt = detailMarketOnly.find((r) => r.type === "entity");
  assert.equal(detailMarketEnt?.fields["attribute.price"], undefined, "goods-detail must never map market_price to attribute.price");
  assert.equal(detailMarketEnt?.fields["attribute.originalPrice"], "99");
  assert.ok(!detailMarketEnt?.fields.body.includes("拼单价"));

  const detailNormalOnly = evalRuleRecords(
    pddPkg,
    "goods-detail",
    {},
    {
      json: {
        goods: { goods_id: "g201", goods_name: "测试商品2", market_price: 9900 },
        price: { min_normal_price: 4990 },
      },
    }
  );
  const detailNormalEnt = detailNormalOnly.find((r) => r.type === "entity");
  assert.equal(detailNormalEnt?.fields["attribute.price"], "49.9");
  assert.equal(detailNormalEnt?.fields["attribute.originalPrice"], "99");
  assert.ok(detailNormalEnt?.fields.body.includes("单买价 ¥49.9"));
  assert.ok(!detailNormalEnt?.fields.body.includes("拼单价"));
}

// 5e. Batch 13 R2 regressions: mixed-currency hotel range, atomic flight fare pairing, wechat-mp Latin trailing dot, zhihu metricSample dedup & 200-item budget
{
  const ctripPkg = packagesById.get("ctrip-ios");
  assert.ok(ctripPkg, "Missing ctrip-ios package");
  const roomRecs = evalRuleRecords(
    ctripPkg,
    "wxmp-hotel-rooms",
    { json: { masterHotelId: "1001" } },
    {
      json: {
        data: {
          hotelBasicInfo: { masterHotelId: "1001", cityName: "香港" },
          calendarInfo: { checkInInfo: { date: "2026-12-20" }, checkOutInfo: { date: "2026-12-21" } },
          physicRoomMap: {
            "201": { baseRoomId: "201", name: "海景大床房" },
            "202": { baseRoomId: "202", name: "标准双床房", price: { roomPriceText: "US$120" } },
          },
          saleRoomMap: {
            s1: { physicalRoomId: "201", name: "含早", price: { roomPriceText: "HK$500", currency: "HKD" } },
            s2: { physicalRoomId: "201", name: "不含早", price: { roomPriceText: "¥600", currency: "CNY" } },
            s3: { physicalRoomId: "202", name: "钟点房 连住4小时", price: { roomPriceText: "¥180", currency: "CNY" } },
          },
        },
      },
    }
  );
  const room201 = roomRecs.find((r) => r.type === "entity" && r.id === "1001-201");
  assert.ok(room201?.fields.body.includes("HKD 500起"), "Mixed-currency room offers must not compute cross-currency min~max range");
  assert.ok(!room201?.fields.body.includes("~HKD 600"), "CNY offer must never be rendered as HKD maxP");
  const room202 = roomRecs.find((r) => r.type === "entity" && r.id === "1001-202");
  assert.equal(room202?.fields["attribute.currency"], "USD", "US$120 must parse as USD, never SGD");
  assert.equal(room202?.fields["attribute.schedule"], "2026-12-20 → 2026-12-21", "Nightly fallback price must preserve nightly schedule even when hourly offer exists");
  assert.ok(room202?.fields.body.includes("USD 120起") && room202?.fields.body.includes("钟点房 ¥180"));

  const flightRecs = evalRuleRecords(
    ctripPkg,
    "flight-search-sse",
    {},
    {
      json: {
        events: [
          {
            data: {
              itineraryList: [{
                journeyList: [{
                  duration: 120,
                  transSectionList: [{
                    flightInfo: { flightNo: "CA101", airlineCode: "CA" },
                    departDateTime: "2026-12-20 08:00",
                    arriveDateTime: "2026-12-20 10:00",
                    departPoint: { cityName: "北京", airportCode: "PEK" },
                    arrivePoint: { cityName: "上海", airportCode: "SHA" },
                  }],
                }],
                policies: [
                  { price: { adult: { totalPrice: "US$100" } } },
                  { price: { adult: { totalPrice: 500 }, currency: "CNY" } },
                ],
              }],
            },
          },
          {
            data: {
              itineraryList: [{
                journeyList: [{
                  duration: 120,
                  transSectionList: [{
                    flightInfo: { flightNo: "CA101", airlineCode: "CA" },
                    departDateTime: "2026-12-20 08:00",
                    arriveDateTime: "2026-12-20 10:00",
                    departPoint: { cityName: "北京", airportCode: "PEK" },
                    arrivePoint: { cityName: "上海", airportCode: "SHA" },
                  }],
                }],
                policies: [{ price: { adult: { totalPrice: 900, tax: 120 }, currency: "CNY" } }],
              }],
            },
          },
          {
            data: {
              itineraryList: [{
                journeyList: [{
                  duration: 120,
                  transSectionList: [{
                    flightInfo: { flightNo: "CA101", airlineCode: "CA" },
                    departDateTime: "2026-12-20 08:00",
                    arriveDateTime: "2026-12-20 10:00",
                    departPoint: { cityName: "北京", airportCode: "PEK" },
                    arrivePoint: { cityName: "上海", airportCode: "SHA" },
                  }],
                }],
                policies: [{ price: { adult: { totalPrice: 500, tax: 50 }, currency: "USD" } }],
              }],
            },
          },
        ],
      },
    }
  );
  const flightEnt = flightRecs.find((r) => r.type === "entity" && r.model === "post");
  assert.equal(flightEnt?.fields["attribute.price"], "500", "CNY 500 must not be beaten by USD 100");
  assert.equal(flightEnt?.fields["attribute.currency"], "CNY");
  assert.ok(!flightEnt?.fields.body.includes("税费"), "Neither more-expensive CNY tax nor equal-amount USD tax may be grafted onto CNY 500");

  const wechatPkg = packagesById.get("wechat-mp-ios");
  assert.ok(wechatPkg, "Missing wechat-mp-ios package");
  const wxLatinRecs = evalRuleRecords(
    wechatPkg,
    "audiolyrics-article-body",
    { query: { __biz: "MzA=", appmsgid: "1001", idx: "1" } },
    {
      json: {
        audio_lyrics: {
          sentence_lyrics: [
            { text: "Release notes 2.0. 公众号：AI.Lab." },
            { node_id: "1", text: "正文内容" },
          ],
        },
      },
    }
  );
  const wxLatinEnt = wxLatinRecs.find((r) => r.type === "entity");
  assert.equal(wxLatinEnt?.fields.title, "Release notes 2.0");
  assert.equal(wxLatinEnt?.fields.authorName, "AI.Lab");

  const zhihuPkg = packagesById.get("zhihu-ios");
  assert.ok(zhihuPkg, "Missing zhihu-ios package");
  const searchDupRecs = evalRuleRecords(
    zhihuPkg,
    "search-v3",
    { query: { q: "test" } },
    {
      json: {
        data: [
          { type: "search_result", object: { id: "99", type: "answer", title: "Q1", excerpt: "A1", voteup_count: 10 } },
          { type: "search_result", object: { id: "99", type: "answer", title: "Q1", excerpt: "A1", voteup_count: 12 } },
        ],
      },
    }
  );
  const dupOccurrences = searchDupRecs.filter((r) => r.type === "memberOccurrence");
  const dupMetrics = searchDupRecs.filter((r) => r.type === "metricSample");
  assert.equal(dupOccurrences.length, 2, "Duplicate search-v3 positions must preserve both memberOccurrences");
  assert.equal(dupMetrics.length, 1, "Duplicate search-v3 entity must emit at most one metricSample");

  const topstory200 = evalRuleRecords(
    zhihuPkg,
    "topstory-recommend",
    {},
    {
      json: {
        dataV1: Array.from({ length: 200 }, (_, i) => ({
          unify_content: {
            content_info: {
              content_type: "answer",
              content_token: String(1000 + i),
              detail: { title: `T${i}`, summary: `S${i}` },
            },
            statistics: { up_vote_count: i + 1 },
          },
        })),
      },
    }
  );
  assert.ok(topstory200.length <= 490, `200-item topstory-recommend must stay <= 490 records, got ${topstory200.length}`);
  assert.equal(topstory200.filter((r) => r.type === "entity").length, 200);
  // Batch 13 R4 regressions: unpriced policy replaced by USD fare, cheaper fare replaces cabin/tags, numeric hourly stays CNY, long JD query bounded collection ID
  const roomNumericHourRecs = evalRuleRecords(
    ctripPkg,
    "wxmp-hotel-rooms",
    { json: { masterHotelId: "1002" } },
    {
      json: {
        data: {
          hotelBasicInfo: { masterHotelId: "1002", cityName: "东京" },
          physicRoomMap: {
            "301": { baseRoomId: "301", name: "大床房", price: { roomPriceText: "US$200" } },
            "302": { baseRoomId: "302", name: "特惠房" },
          },
          saleRoomMap: {
            s1: { physicalRoomId: "301", name: "钟点房 连住4小时", price: 180 },
            s2: { physicalRoomId: "302", name: "钟点房 连住4小时", price: 180 },
            s3: { physicalRoomId: "302", name: "钟点房", price: 100 },
          },
        },
      },
    }
  );
  const room301 = roomNumericHourRecs.find((r) => r.type === "entity" && r.id === "1002-301");
  assert.ok(room301?.fields.body.includes("USD 200起") && room301?.fields.body.includes("钟点房 ¥180") && !room301?.fields.body.includes("钟点房 USD 180"));
  const room302 = roomNumericHourRecs.find((r) => r.type === "entity" && r.id === "1002-302");
  assert.ok(room302?.fields.body.includes("钟点房 ¥100") && !room302?.fields.body.includes("连住4小时"), "Cheaper hourly offer without duration must not inherit losing offer's stay term");

  const flightTieRecs = evalRuleRecords(
    ctripPkg,
    "flight-search-sse",
    {},
    {
      json: {
        events: [
          {
            data: {
              itineraryList: [{
                journeyList: [{ transSectionList: [{ flightInfo: { flightNo: "MU501" } }] }],
                policies: [{ price: { totalPrice: 500 }, gradeInfoList: [{ gradeMultilingual: "经济舱" }] }],
              }],
            },
          },
          {
            data: {
              itineraryList: [{
                journeyList: [{ transSectionList: [{ flightInfo: { flightNo: "MU501" } }] }],
                policies: [{ price: { totalPrice: 500, totalTax: 80 }, gradeInfoList: [{ gradeMultilingual: "公务舱" }] }],
              }],
            },
          },
        ],
      },
    }
  );
  const flightMU = flightTieRecs.find((r) => r.type === "entity" && r.model === "post");
  assert.ok(flightMU?.fields.body.includes("经济舱") && !flightMU?.fields.body.includes("税费"), "Equal-price tie must not copy tax from another fare class");

  const flightUnpricedAndLabelRecs = evalRuleRecords(
    ctripPkg,
    "flight-search-sse",
    {},
    {
      json: {
        events: [
          {
            data: {
              itineraryList: [{
                journeyList: [{
                  duration: 120,
                  transSectionList: [{
                    flightInfo: { flightNo: "UA202", airlineCode: "UA" },
                    departDateTime: "2026-12-20 08:00",
                    arriveDateTime: "2026-12-20 10:00",
                    departPoint: { cityName: "上海", airportCode: "PVG" },
                    arrivePoint: { cityName: "旧金山", airportCode: "SFO" },
                  }],
                }],
                policies: [
                  { price: {}, gradeInfoList: [{ gradeMultilingual: "空政策" }] },
                  { price: { adult: { totalPrice: "US$800" } }, gradeInfoList: [{ gradeMultilingual: "公务舱" }], tagList: [{ content: "退改无忧" }] },
                ],
              }],
            },
          },
          {
            data: {
              itineraryList: [{
                journeyList: [{
                  duration: 120,
                  transSectionList: [{
                    flightInfo: { flightNo: "UA202", airlineCode: "UA" },
                    departDateTime: "2026-12-20 08:00",
                    arriveDateTime: "2026-12-20 10:00",
                    departPoint: { cityName: "上海", airportCode: "PVG" },
                    arrivePoint: { cityName: "旧金山", airportCode: "SFO" },
                  }],
                }],
                policies: [
                  { price: { adult: { totalPrice: "US$500" } } },
                ],
              }],
            },
          },
        ],
      },
    }
  );
  const flightUA = flightUnpricedAndLabelRecs.find((r) => r.type === "entity" && r.model === "post");
  assert.equal(flightUA?.fields["attribute.currency"], "USD");
  assert.ok(flightUA?.fields.title.includes("USD 500"), "Priced USD fare must replace unpriced policy and cheaper USD fare must win");
  assert.ok(!flightUA?.fields.body.includes("公务舱") && !flightUA?.fields.body.includes("退改无忧"), "Cheaper unlabeled fare must clear prior losing fare cabin/tags");

  const jdPkg = packagesById.get("jd-ios");
  assert.ok(jdPkg, "Missing jd-ios package");
  const longQuery = "超长搜索词测试".repeat(30); // 210 CJK chars = 630 UTF-8 bytes
  const jdLongRecs = evalRuleRecords(
    jdPkg,
    "client-action-wares",
    { query: { functionId: "search", keyword: longQuery } },
    { json: { result: { wareInfo: [{ wareId: "12345", wname: "测试商品" }] } } }
  );
  const jdLongRun = jdLongRecs.find((r) => r.type === "collectionRun");
  assert.equal(jdLongRun?.queryText, longQuery, "Full keyword must be preserved in queryText");
  assert.ok(Buffer.byteLength("search:" + (jdLongRun?.collection?.id || ""), "utf8") <= 512, "JD search collection ID must stay <= 512 UTF-8 bytes");
}

console.log(`RULE_TESTS_PASSED (${packagesById.size} packages validated)`);
