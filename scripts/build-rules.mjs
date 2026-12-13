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
const egernModuleOutPath = path.join(repoRoot, "egern", "seeko-bridge.yaml");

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

function yamlEscape(s) {
  return String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function regexEscape(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function regexForHostSelector(host) {
  return String(host)
    .split("*")
    .map(regexEscape)
    .join("[a-zA-Z0-9-]*");
}

function regexForPathTemplate(template) {
  const parts = [];
  let cursor = 0;
  const text = String(template);
  const re = /\{[^/]+\}/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m.index > cursor) parts.push(regexEscape(text.slice(cursor, m.index)));
    parts.push("[^/?#]+");
    cursor = m.index + m[0].length;
  }
  if (cursor < text.length) parts.push(regexEscape(text.slice(cursor)));
  return parts.join("");
}

function profileIdentity(sourceNamespace, alias) {
  const ns = String(sourceNamespace);
  const al = String(alias);
  if (!/[.%/]/.test(ns) && !/[.%/]/.test(al)) {
    return `mapping.${ns}.${al}`;
  }
  const escape = (value) =>
    value.replace(/%/g, "%25").replace(/\./g, "%2E").replace(/\//g, "%2F");
  return `mapping/${escape(ns)}/${escape(al)}`;
}

const ALL_SURFACES = [
  "ios_app",
  "wechat_mp",
  "alipay_mp",
  "douyin_mp",
  "harmony_mp",
  "web_h5",
  "web_desktop",
  "unknown",
];
const KNOWN_SURFACES = new Set(ALL_SURFACES);

function effectiveAllowedSurfaces(pkg, match) {
  const pkgSet = new Set();
  if (typeof pkg?.surface === "string") {
    const s = pkg.surface.trim().toLowerCase();
    if (KNOWN_SURFACES.has(s) && s !== "unknown") pkgSet.add(s);
  }
  if (Array.isArray(pkg?.surfaces)) {
    for (const raw of pkg.surfaces) {
      if (typeof raw !== "string") continue;
      const s = raw.trim().toLowerCase();
      if (KNOWN_SURFACES.has(s) && s !== "unknown") pkgSet.add(s);
    }
  }
  const hasPkgConstraint = pkgSet.size > 0;
  const ruleHasExplicitSurfaces = Array.isArray(match?.surfaces);
  let ruleSet = null;
  if (ruleHasExplicitSurfaces) {
    ruleSet = new Set();
    for (const raw of match.surfaces) {
      if (typeof raw !== "string") continue;
      const s = raw.trim().toLowerCase();
      if (KNOWN_SURFACES.has(s)) ruleSet.add(s);
    }
  }
  let remaining;
  if (hasPkgConstraint && ruleSet !== null) {
    remaining = new Set([...pkgSet].filter((s) => ruleSet.has(s)));
  } else if (hasPkgConstraint) {
    remaining = new Set(pkgSet);
  } else if (ruleSet !== null) {
    remaining = new Set(ruleSet);
  } else {
    remaining = new Set(ALL_SURFACES);
  }
  if (remaining.size === 0) return [];
  if (!ruleHasExplicitSurfaces && hasPkgConstraint) {
    remaining.add("unknown");
  }
  if (remaining.size === ALL_SURFACES.length) {
    return undefined;
  }
  return [...remaining].sort();
}

function normalizeExactPath(p) {
  if (typeof p !== "string") return "";
  return p.length > 1 && p.endsWith("/") ? p.slice(0, -1) : p;
}

function derivedResponseMode(match) {
  const codec = match?.responseCodec;
  if (!codec || typeof codec !== "object") return undefined;
  if (Array.isArray(codec.byteStages) && codec.byteStages.length > 0) return "binary";
  const decoderID = String(codec.structuredDecoder?.id || "json").toLowerCase();
  if (decoderID === "dianping.nvobject" || decoderID === "protobuf.wire") return "binary";
  if (codec.streamFramer || decoderID === "html.embeddedjson" || decoderID === "form.urlencoded") return "text";
  if (decoderID !== "json") return "binary";
  return undefined;
}

function extractEndpoints(artifacts) {
  const out = [];
  const seen = new Map();
  for (const pkg of artifacts) {
    for (const r of pkg.rules || []) {
      const m = r?.match || {};
      if (m.input !== undefined && m.input !== "http.json" && m.input !== "http.canonical") continue;
      const allowedSurfaces = effectiveAllowedSurfaces(pkg, m);
      if (Array.isArray(allowedSurfaces) && allowedSurfaces.length === 0) continue;
      const hosts = [];
      if (typeof m.host === "string" && m.host.trim()) hosts.push(m.host.trim().toLowerCase());
      if (Array.isArray(m.hosts)) {
        for (const h of m.hosts) {
          if (typeof h === "string" && h.trim()) hosts.push(h.trim().toLowerCase());
        }
      }
      if (hosts.length === 0) continue;
      const method = String(m.method || "*").toUpperCase();
      const p = typeof m.path === "string" && m.path.length > 0 ? m.path : undefined;
      const pathTemplate = typeof m.pathTemplate === "string" && m.pathTemplate.length > 0 ? m.pathTemplate : undefined;
      const explicitPathPrefix = typeof m.pathPrefix === "string" && m.pathPrefix.length > 0 ? m.pathPrefix : undefined;
      const pathPrefix = !p && !pathTemplate && !explicitPathPrefix ? "/" : explicitPathPrefix;
      let statuses;
      let anyStatus;
      if (Array.isArray(m.status)) {
        const parsedStatuses = [...new Set(m.status.map(Number).filter((n) => Number.isInteger(n) && n >= 100 && n <= 599))].sort((a, b) => a - b);
        if (parsedStatuses.length === 0) continue;
        statuses = parsedStatuses;
        anyStatus = undefined;
      } else {
        statuses = [];
        anyStatus = true;
      }
      let queryEquals;
      if (m.queryEquals && typeof m.queryEquals === "object") {
        const qe = {};
        for (const [k, v] of Object.entries(m.queryEquals)) {
          if (typeof v === "string") qe[k] = v;
        }
        if (Object.keys(qe).length > 0) queryEquals = qe;
      }
      const queryExists = Array.isArray(m.queryExists) && m.queryExists.length > 0
        ? [...new Set(m.queryExists.filter((x) => typeof x === "string" && x.length > 0))].sort()
        : undefined;
      const responseMode = derivedResponseMode(m);
      const streamFramer =
        typeof m.responseCodec?.streamFramer?.id === "string" &&
        m.responseCodec.streamFramer.id.trim().length > 0
          ? m.responseCodec.streamFramer.id.trim().toLowerCase()
          : undefined;
      const allowedRequestProtobufFields =
        m.requestCodec?.structuredDecoder?.id === "protobuf.wire" &&
        Array.isArray(m.allowedRequestProtobufFields) &&
        m.allowedRequestProtobufFields.length > 0
          ? [...new Set(m.allowedRequestProtobufFields.map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= 536870911))].sort((a, b) => a - b)
          : undefined;
      const allowedRequestFields =
        Array.isArray(m.allowedRequestFields) && m.allowedRequestFields.length > 0
          ? [...new Set(m.allowedRequestFields.filter((x) => typeof x === "string" && /^[A-Za-z0-9_.-]{1,128}$/.test(x) && !x.startsWith(".") && !x.endsWith(".") && !x.includes("..")))].sort()
          : undefined;
      const sortedQE = queryEquals
        ? Object.keys(queryEquals).sort().map((k) => [k, queryEquals[k]])
        : null;
      const sortedQX = queryExists ? [...queryExists].sort() : null;
      for (const host of hosts) {
        const key = JSON.stringify([
          method,
          host,
          p ?? null,
          pathTemplate ?? null,
          pathPrefix ?? null,
          anyStatus ? "*" : statuses,
          sortedQE,
          sortedQX,
          responseMode ?? "json",
          streamFramer ?? null,
          allowedSurfaces ?? "*",
        ]);
        if (seen.has(key)) {
          const existing = seen.get(key);
          if (allowedRequestProtobufFields?.length) {
            existing.allowedRequestProtobufFields = [...new Set([...(existing.allowedRequestProtobufFields || []), ...allowedRequestProtobufFields])].sort((a, b) => a - b);
          }
          if (allowedRequestFields?.length) {
            existing.allowedRequestFields = [...new Set([...(existing.allowedRequestFields || []), ...allowedRequestFields])].sort();
          }
          continue;
        }
        const ep = { host, method, statuses };
        if (anyStatus) ep.anyStatus = true;
        if (p) ep.path = p;
        if (pathPrefix) ep.pathPrefix = pathPrefix;
        if (pathTemplate) ep.pathTemplate = pathTemplate;
        if (queryEquals) ep.queryEquals = queryEquals;
        if (queryExists) ep.queryExists = queryExists;
        if (responseMode) ep.responseMode = responseMode;
        if (streamFramer) ep.streamFramer = streamFramer;
        if (allowedRequestProtobufFields?.length) ep.allowedRequestProtobufFields = allowedRequestProtobufFields;
        if (allowedRequestFields?.length) ep.allowedRequestFields = allowedRequestFields;
        if (allowedSurfaces) ep.allowedSurfaces = allowedSurfaces;
        seen.set(key, ep);
        out.push(ep);
      }
    }
  }
  return out;
}

function buildEgernModuleYAML(artifacts, rawBase) {
  const endpoints = extractEndpoints(artifacts);
  const captureHosts = [];
  const seenHosts = new Set();
  for (const ep of endpoints) {
    if (!seenHosts.has(ep.host)) {
      seenHosts.add(ep.host);
      captureHosts.push(ep.host);
    }
  }
  const hostnames = ["bridge.seeko.internal", ...captureHosts];
  const yamlHosts = hostnames.map((h) => `    - "${yamlEscape(h)}"`).join("\n");

  const blockRawIPQUIC = artifacts.some((p) => p?.captureDowngrade?.blockQUIC === true);
  const quicRules = captureHosts.map((host) => {
    const field = host.includes("*") ? "domain_regex" : "domain";
    const value = host.includes("*") ? `^${regexForHostSelector(host)}$` : host;
    return [
      "  - and:",
      "      match:",
      `        - ${field}:`,
      `            match: "${yamlEscape(value)}"`,
      "        - protocol:",
      "            match: udp",
      "        - dest_port:",
      '            match: "443"',
      "      policy: REJECT",
    ].join("\n");
  });
  if (blockRawIPQUIC) {
    quicRules.push([
      "  - and:",
      "      match:",
      "        - protocol:",
      "            match: udp",
      "        - dest_port:",
      '            match: "443"',
      "        - not:",
      "            match:",
      "              domain_regex:",
      '                match: "[a-zA-Z]"',
      "      policy: REJECT",
    ].join("\n"));
  }

  const rejectedHosts = [];
  const seenRejectedHosts = new Set();
  const rejectedOpaqueCIDRs = [];
  const seenCIDRs = new Set();
  const rejectedURLSubstrings = [];
  const seenURLSubs = new Set();
  for (const pkg of artifacts) {
    const dg = pkg?.captureDowngrade;
    if (!dg) continue;
    for (const h of dg.rejectedHosts || []) {
      const n = String(h || "").trim().toLowerCase();
      if (n && !seenRejectedHosts.has(n)) { seenRejectedHosts.add(n); rejectedHosts.push(n); }
    }
    for (const c of dg.rejectedOpaqueCIDRs || []) {
      const n = String(c || "").trim();
      if (n && !seenCIDRs.has(n)) { seenCIDRs.add(n); rejectedOpaqueCIDRs.push(n); }
    }
    for (const s of dg.rejectedURLSubstrings || []) {
      const n = String(s || "").trim();
      if (n && !seenURLSubs.has(n)) { seenURLSubs.add(n); rejectedURLSubstrings.push(n); }
    }
  }

  const downgradeHostRules = rejectedHosts.map((host) => {
    if (host.includes("*")) {
      return `  - domain_regex:\n      match: "${yamlEscape(`^${regexForHostSelector(host)}$`)}"\n      policy: REJECT`;
    }
    return `  - domain:\n      match: "${yamlEscape(host)}"\n      policy: REJECT`;
  });

  const downgradeOpaqueRule = rejectedOpaqueCIDRs.length > 0
    ? [
      "  - and:",
      "      match:",
      "        - or:",
      "            match:",
      ...rejectedOpaqueCIDRs.map((c) => `                - ip_cidr:\n                    match: "${yamlEscape(c)}"\n                    no_resolve: true`),
      "        - protocol:",
      "            match: tcp",
      "        - not:",
      "            match:",
      "              protocol:",
      "                match: https",
      "        - not:",
      "            match:",
      "              domain_regex:",
      '                match: "[a-zA-Z]"',
      "      policy: REJECT",
    ].join("\n")
    : "";

  const downgradeURLRules = rejectedURLSubstrings.map((sub) =>
    `  - url_regex:\n      match: "${yamlEscape(`(?i)${regexEscape(sub)}`)}"\n      policy: REJECT`
  );

  const rulesSection = [
    '  - domain:\n      match: "bridge.seeko.internal"\n      policy: DIRECT',
    ...quicRules,
    ...downgradeHostRules,
    downgradeOpaqueRule,
    ...downgradeURLRules,
  ].filter(Boolean).join("\n");

  const byHost = new Map();
  const moduleEndpoints = [];
  const seenModuleEndpoints = new Set();
  for (const ep of endpoints) {
    let pathPattern = null;
    if (ep.path) {
      const normalized = normalizeExactPath(ep.path);
      if (!ep.pathPrefix && !ep.pathTemplate) {
        pathPattern = normalized === "/" ? "/" : `${regexEscape(normalized)}/?`;
      } else {
        const spellings = normalized === "/" ? ["/"] : [normalized, `${normalized}/`];
        const templateRe = ep.pathTemplate ? new RegExp(`^${regexForPathTemplate(ep.pathTemplate)}$`) : null;
        const matchedSpellings = spellings.filter((sp) => {
          if (ep.pathPrefix && !sp.startsWith(ep.pathPrefix)) return false;
          if (templateRe && !templateRe.test(sp)) return false;
          return true;
        });
        if (matchedSpellings.length === 0) continue;
        pathPattern = matchedSpellings.length === 2
          ? `${regexEscape(normalized)}/?`
          : regexEscape(matchedSpellings[0]);
      }
    } else if (ep.pathTemplate && ep.pathPrefix) {
      pathPattern = `(?=${regexEscape(ep.pathPrefix)})${regexForPathTemplate(ep.pathTemplate)}`;
    } else if (ep.pathTemplate) {
      pathPattern = regexForPathTemplate(ep.pathTemplate);
    } else if (ep.pathPrefix) {
      pathPattern = `${regexEscape(ep.pathPrefix)}.*`;
    } else {
      pathPattern = "/.*";
    }
    if (!byHost.has(ep.host)) byHost.set(ep.host, new Set());
    byHost.get(ep.host).add(pathPattern);

    const normPath = ep.path ? normalizeExactPath(ep.path) : undefined;
    const modKey = JSON.stringify([ep.host, normPath ?? null, ep.pathPrefix ?? null, ep.pathTemplate ?? null]);
    if (!seenModuleEndpoints.has(modKey)) {
      seenModuleEndpoints.add(modKey);
      const descriptor = { host: ep.host };
      if (normPath) descriptor.path = normPath;
      if (ep.pathPrefix) descriptor.pathPrefix = ep.pathPrefix;
      if (ep.pathTemplate) descriptor.pathTemplate = ep.pathTemplate;
      moduleEndpoints.push(descriptor);
    }
  }
  moduleEndpoints.sort((a, b) =>
    JSON.stringify([a.host, a.path ?? "", a.pathPrefix ?? "", a.pathTemplate ?? ""])
      .localeCompare(JSON.stringify([b.host, b.path ?? "", b.pathPrefix ?? "", b.pathTemplate ?? ""]))
  );
  const HTTP_ALLOWED_HOSTS = new Set(["aisubtitle.hdslb.com"]);
  const httpsAlternatives = [];
  const httpOrHttpsAlternatives = [];
  for (const [host, paths] of byHost.entries()) {
    const list = [...paths];
    const pathClause = list.length === 1 ? list[0] : `(?:${list.join("|")})`;
    if (HTTP_ALLOWED_HOSTS.has(host)) {
      httpOrHttpsAlternatives.push(`${regexForHostSelector(host)}(?::(?:80|443))?${pathClause}`);
    } else {
      httpsAlternatives.push(`${regexForHostSelector(host)}(?::443)?${pathClause}`);
    }
  }
  const responseMatchRegex = httpOrHttpsAlternatives.length > 0 && httpsAlternatives.length > 0
    ? `^(?:https://(${httpsAlternatives.join("|")})|https?://(${httpOrHttpsAlternatives.join("|")}))(\\?.*)?$`
    : httpOrHttpsAlternatives.length > 0
      ? `^https?://(${httpOrHttpsAlternatives.join("|")})(\\?.*)?$`
      : `^https://(${httpsAlternatives.join("|")})(\\?.*)?$`;

  const escapedCaptureHosts = captureHosts.map(regexForHostSelector).join("|");
  const altSvcMatchRegex = `^https://(${escapedCaptureHosts})(?::443)?/.*`;
  const dianpingMapiHosts = captureHosts.filter((h) => h === "mapi.dianping.com" || h.endsWith(".dianping.com") || h === "*.dianping.com");
  const rewriteLines = [
    `  - delete:\n      match: "${yamlEscape(altSvcMatchRegex)}"\n      name: Alt-Svc\n      type: response`,
    `  - replace:\n      match: "${yamlEscape(responseMatchRegex)}"\n      name: Accept-Encoding\n      value: "gzip, deflate"\n      type: request`,
  ];
  if (dianpingMapiHosts.length > 0) {
    const dpRegex = `^https://(${dianpingMapiHosts.map(regexForHostSelector).join("|")})(?::443)?/.*`;
    rewriteLines.push(
      `  - delete:\n      match: "${yamlEscape(dpRegex)}"\n      name: zstd-v\n      type: request`,
      `  - replace:\n      match: "${yamlEscape(dpRegex)}"\n      name: pragma-compress\n      value: gzip\n      type: request`,
    );
  }

  const scriptURL = `${rawBase}/egern/seeko-bridge.js`;
  const moduleHostsJSON = JSON.stringify([...captureHosts].sort());
  const moduleEndpointsJSON = JSON.stringify(moduleEndpoints);
  const endpointsJSON = JSON.stringify(endpoints);

  return [
    "# Auto-generated by scripts/build-rules.mjs from all active rules/*.json.",
    "# Remote subscription module: pairing token is saved in Egern's local module env",
    "# and preserved automatically across remote updates (no need to delete old modules).",
    'name: "Seeko Bridge"',
    'description: "无感滑动缓存窗口，保持 Egern 正常代理并按需向 Seeko 热同步规则与已读内容（seeko.bridge/1）。"',
    'icon: "arrow.triangle.branch"',
    "",
    "env_schema:",
    "  BRIDGE_TOKEN:",
    '    name: "Seeko 配对密钥"',
    '    description: "从 Seeko 外部代理协同页复制一次即可；后续远程更新会自动保留，留空时无法访问桥接数据。"',
    '    default_value: ""',
    "  MAX_ITEMS:",
    '    name: "最多暂存条数"',
    '    default_value: "500"',
    "  MAX_TOTAL_BYTES:",
    '    name: "暂存总字节上限"',
    '    default_value: "12000000"',
    "  MAX_ENTRY_BYTES:",
    '    name: "单条字节上限"',
    '    default_value: "850000"',
    "",
    "# Use TEST-NET instead of loopback so TUN clients can reach the request script.",
    "dns:",
    "  hosts:",
    '    "bridge.seeko.internal": "192.0.2.1"',
    "",
    "rules:",
    rulesSection,
    "",
    "mitm:",
    "  hostnames:",
    yamlHosts,
    "",
    "# Strip Alt-Svc so apps do not cache HTTP/3 (QUIC) upgrade hints, and downgrade",
    "# Accept-Encoding away from zstd/zstd-d so Egern MITM always negotiates decodable bodies.",
    "header_rewrites:",
    rewriteLines.join("\n"),
    "",
    "scriptings:",
    "  - http_request:",
    '      name: "Seeko Bridge Control API"',
    '      match: "^https?://bridge\\\\.seeko\\\\.internal/v1/(status|drain|ack|clear|config(?:/v2)?)(\\\\?.*)?$"',
    `      script_url: "${yamlEscape(scriptURL)}"`,
    "      body_required: true",
    "      timeout: 10",
    "      update_interval: 300",
    "      env:",
    '        BRIDGE_TOKEN: ""',
    '        MAX_ITEMS: "500"',
    '        MAX_TOTAL_BYTES: "12000000"',
    '        MAX_ENTRY_BYTES: "850000"',
    `        ENDPOINTS_COUNT: "${endpoints.length}"`,
    `        MODULE_HOSTS: "${yamlEscape(moduleHostsJSON)}"`,
    `        MODULE_ENDPOINTS: "${yamlEscape(moduleEndpointsJSON)}"`,
    "",
    "  - http_response:",
    '      name: "Seeko Passive Buffer Capture"',
    `      match: "${yamlEscape(responseMatchRegex)}"`,
    `      script_url: "${yamlEscape(scriptURL)}"`,
    "      body_required: true",
    "      max_size: 2097152",
    "      timeout: 10",
    "      update_interval: 300",
    "      env:",
    '        BRIDGE_TOKEN: ""',
    '        MAX_ITEMS: "500"',
    '        MAX_TOTAL_BYTES: "12000000"',
    '        MAX_ENTRY_BYTES: "850000"',
    `        MODULE_HOSTS: "${yamlEscape(moduleHostsJSON)}"`,
    `        MODULE_ENDPOINTS: "${yamlEscape(moduleEndpointsJSON)}"`,
    `        ENDPOINTS_JSON: "${yamlEscape(endpointsJSON)}"`,
    "",
  ].join("\n");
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
  const activeArtifacts = [];
  const existingLock = loadSchemaLock();
  const nextLock = {
    format: "seeko.schema-lock/1",
    revisions: { ...(existingLock.revisions || {}) },
    models: { ...(existingLock.models || {}) },
  };
  const schemaErrors = [];

  for (const appDir of appDirs) {
    const { meta, artifact } = await loadPackageSource(path.join(srcRoot, appDir));
    if ((meta.registry?.status || "active") === "active") {
      activeArtifacts.push(artifact);
    }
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
      const modelKey = `${profileIdentity(artifact.sourceNamespace, alias)}@v${cm.version}`;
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
  expectedFiles.set(egernModuleOutPath, buildEgernModuleYAML(activeArtifacts, baseRawURL));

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

export { profileIdentity, derivedResponseMode, extractEndpoints, buildEgernModuleYAML };

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
