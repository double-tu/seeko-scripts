#!/usr/bin/env node
/**
 * Compiles modular rule sources in `src/<app>/` into minified `rules/<id>.json`
 * artifacts and generates the unified catalog `registry/index.json`.
 *
 * Usage:
 *   node scripts/build-rules.mjs          # Build rules/*.json and registry/index.json
 *   node scripts/build-rules.mjs --check  # Fail if built outputs differ from committed files
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const srcRoot = path.join(repoRoot, "src");
const rulesOutRoot = path.join(repoRoot, "rules");
const registryOutPath = path.join(repoRoot, "registry", "index.json");
const schemaLockPath = path.join(repoRoot, "registry", "schema-lock.json");

function canonicalModel(model) {
  const fields = model?.fields || {};
  const sortedFields = {};
  for (const key of Object.keys(fields).sort()) {
    const def = fields[key];
    const sortedDef = {};
    for (const dk of Object.keys(def || {}).sort()) {
      sortedDef[dk] = def[dk];
    }
    sortedFields[key] = sortedDef;
  }
  return {
    fields: sortedFields,
    idPrefix: model.idPrefix,
    kind: model.kind,
    version: model.version ?? 1,
  };
}

function canonicalModelDigest(model) {
  const cm = canonicalModel(model);
  return {
    cm,
    sha256: sha256Hex(Buffer.from(JSON.stringify(cm), "utf8")),
    fields: Object.keys(cm.fields).sort(),
  };
}

function loadSchemaLock() {
  if (!fs.existsSync(schemaLockPath)) {
    return { format: "seeko.schema-lock/1", revisions: {}, models: {} };
  }
  return JSON.parse(fs.readFileSync(schemaLockPath, "utf8"));
}

const checkOnly = process.argv.includes("--check");
const baseRawURL =
  process.env.SEEKO_REGISTRY_BASE_URL ||
  "https://raw.githubusercontent.com/double-tu/seeko-scripts/main";

function sha256Hex(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function collectHosts(pkg) {
  const apiHosts = new Set();
  for (const rule of pkg.rules || []) {
    if (rule?.match?.host) apiHosts.add(String(rule.match.host).toLowerCase());
    if (Array.isArray(rule?.match?.hosts)) {
      for (const h of rule.match.hosts) apiHosts.add(String(h).toLowerCase());
    }
  }
  const mediaHosts = (pkg.media?.hosts || []).map((h) => String(h).toLowerCase());
  return {
    captureHosts: Array.from(apiHosts).sort(),
    mediaHosts: Array.from(new Set(mediaHosts)).sort(),
  };
}

async function loadPackageSource(dirPath) {
  const metaPath = path.join(dirPath, "meta.json");
  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  const rulesDir = path.join(dirPath, "rules");
  const ruleFiles = fs
    .readdirSync(rulesDir)
    .filter((f) => f.endsWith(".mjs") || f.endsWith(".json"))
    .sort();

  const rules = [];
  for (const file of ruleFiles) {
    const fullPath = path.join(rulesDir, file);
    if (file.endsWith(".json")) {
      rules.push(JSON.parse(fs.readFileSync(fullPath, "utf8")));
    } else {
      const mod = await import(pathToFileURL(fullPath).href);
      rules.push(mod.default);
    }
  }

  const artifact = {
    format: meta.format || "seeko.mapping/1",
    id: meta.id,
    name: meta.name,
    revision: meta.revision,
    sourceNamespace: meta.sourceNamespace,
  };
  if (meta.surface !== undefined) artifact.surface = meta.surface;
  if (meta.surfaces !== undefined) artifact.surfaces = meta.surfaces;
  if (meta.schemaVersion !== undefined) artifact.schemaVersion = meta.schemaVersion;
  if (meta.engine !== undefined) artifact.engine = meta.engine;
  if (meta.engineVersion !== undefined) artifact.engineVersion = meta.engineVersion;
  if (meta.media) artifact.media = meta.media;
  if (meta.captureDowngrade) artifact.captureDowngrade = meta.captureDowngrade;
  artifact.models = meta.models;
  artifact.rules = rules;

  return { meta, artifact };
}

async function main() {
  if (!fs.existsSync(srcRoot)) {
    throw new Error(`Missing source directory: ${srcRoot}`);
  }

  const appDirs = fs
    .readdirSync(srcRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();

  const expectedFiles = new Map();
  const registryPackages = [];
  const existingLock = loadSchemaLock();
  const nextLock = {
    format: "seeko.schema-lock/1",
    revisions: { ...(existingLock.revisions || {}) },
    models: { ...(existingLock.models || {}) },
  };
  const schemaErrors = [];

  for (const appDir of appDirs) {
    const { meta, artifact } = await loadPackageSource(path.join(srcRoot, appDir));
    const jsonText = JSON.stringify(artifact) + "\n";
    const jsonBuffer = Buffer.from(jsonText, "utf8");
    const relPath = `rules/${artifact.id}.json`;
    const outPath = path.join(repoRoot, relPath);
    expectedFiles.set(outPath, jsonText);

    const pkgSha = sha256Hex(jsonBuffer);
    const revKey = `${artifact.id}@${artifact.revision}`;
    if (nextLock.revisions[revKey] && nextLock.revisions[revKey] !== pkgSha) {
      schemaErrors.push(
        `Revision conflict for ${revKey}: compiled bytes changed without bumping revision (bump revision to ${artifact.revision + 1}).`
      );
    } else {
      nextLock.revisions[revKey] = pkgSha;
    }

    for (const [alias, model] of Object.entries(artifact.models || {})) {
      const { cm, sha256: modelSha, fields } = canonicalModelDigest(model);
      const modelKey = `mapping.${artifact.sourceNamespace}.${alias}@v${cm.version}`;
      const locked = nextLock.models[modelKey];
      if (locked && locked.sha256 !== modelSha) {
        schemaErrors.push(
          `Model schema conflict in ${artifact.id}: models.${alias} v${cm.version} changed (locked fields=[${(locked.fields || []).join(", ")}], new fields=[${fields.join(", ")}]). Bump models.${alias}.version to ${cm.version + 1} (and package revision)!`
        );
      } else if (!locked) {
        nextLock.models[modelKey] = { sha256: modelSha, fields };
      }
    }

    const { captureHosts, mediaHosts } = collectHosts(artifact);
    const regMeta = meta.registry || {};
    registryPackages.push({
      id: artifact.id,
      name: artifact.name,
      sourceNamespace: artifact.sourceNamespace,
      revision: artifact.revision,
      category: regMeta.category || "general",
      summary: regMeta.summary || `${artifact.name}内容解析规则包`,
      capabilities: regMeta.capabilities || ["post"],
      status: regMeta.status || "active",
      captureHosts,
      mediaHosts,
      byteSize: jsonBuffer.length,
      sha256: pkgSha,
      downloadURL: `${baseRawURL}/${relPath}`,
    });
  }

  if (schemaErrors.length > 0) {
    console.error("Schema immutability check FAILED:\n  - " + schemaErrors.join("\n  - "));
    process.exit(1);
  }

  const sortedLock = {
    format: "seeko.schema-lock/1",
    revisions: Object.fromEntries(Object.entries(nextLock.revisions).sort(([a], [b]) => a.localeCompare(b))),
    models: Object.fromEntries(Object.entries(nextLock.models).sort(([a], [b]) => a.localeCompare(b))),
  };
  expectedFiles.set(schemaLockPath, JSON.stringify(sortedLock, null, 2) + "\n");

  const registryDoc = {
    format: "seeko.registry/1",
    id: "seeko-official",
    name: "Seeko 官方规则库",
    packages: registryPackages,
  };
  const registryText = JSON.stringify(registryDoc, null, 2) + "\n";
  expectedFiles.set(registryOutPath, registryText);

  if (checkOnly) {
    const mismatches = [];
    for (const [filePath, expected] of expectedFiles.entries()) {
      if (!fs.existsSync(filePath)) {
        mismatches.push(`Missing: ${path.relative(repoRoot, filePath)}`);
        continue;
      }
      const actual = fs.readFileSync(filePath, "utf8");
      if (actual !== expected) {
        mismatches.push(`Out of date: ${path.relative(repoRoot, filePath)}`);
      }
    }
    if (mismatches.length > 0) {
      console.error("Rule build check failed:\n" + mismatches.join("\n"));
      console.error("Run `npm run build:rules` to regenerate.");
      process.exit(1);
    }
    console.log(`RULE_BUILD_CHECK_OK (${registryPackages.length} packages)`);
    return;
  }

  fs.mkdirSync(rulesOutRoot, { recursive: true });
  fs.mkdirSync(path.dirname(registryOutPath), { recursive: true });
  for (const [filePath, content] of expectedFiles.entries()) {
    fs.writeFileSync(filePath, content, "utf8");
    console.log(`Wrote ${path.relative(repoRoot, filePath)} (${Buffer.byteLength(content, "utf8")} bytes)`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
