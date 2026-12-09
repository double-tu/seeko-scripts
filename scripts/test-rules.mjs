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

  // Verify every JS expression parses cleanly
  const exprs = collectExpressions(pkg.rules);
  assert.ok(exprs.length > 0, `${entry.id} has no expressions`);
  for (const expr of exprs) {
    assert.doesNotThrow(() => new Function("input", "vars", "index", "n", "g", "c", "r", "a", "ref", "x", "p", "s", "d", "f", "it", "o", "b", "row", "noteID", "pageContextRow", `return (${expr});`),
      `Invalid JS expr in ${entry.id}: ${expr.slice(0, 80)}`);
  }

  // Verify canonical attribute naming (prevent alias drift like attribute.region -> attribute.ipLocation)
  const DEPRECATED_ATTR_ALIASES = {
    "attribute.region": "attribute.ipLocation",
    "attribute.reposts": "attribute.shares",
    "attribute.favorites": "attribute.collects",
    "attribute.salesTip": "attribute.sales",
    "attribute.shopName": "attribute.shop",
    "attribute.seller": "attribute.shop",
    "attribute.foodSpec": "attribute.sku",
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
    const ruleVarsExprs = Object.entries(rule.vars || {}).map(([k, v]) => [k, v?.expr || ""]);
    for (const [varName, varExpr] of ruleVarsExprs) {
      assert.ok(
        !/\|\|\s*['"]unknown['"]/.test(varExpr),
        `${entry.id}/${rule.id} vars.${varName} must not fall back to literal 'unknown' (use undefined instead)`
      );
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
      assert.equal(rule.match.host, tc.request.host);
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

console.log(`RULE_TESTS_PASSED (${packagesById.size} packages validated)`);
