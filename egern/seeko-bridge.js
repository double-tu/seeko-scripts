/**
 * Seeko Proxy Bridge for Egern (`seeko.bridge/1`)
 *
 * Dual-mode Egern ES Module script (`export default async function (ctx)`):
 * 1. `http_request` on `https?://bridge.seeko.internal/v1/...`:
 *    Serves local status/drain/ack/clear endpoints directly inside Egern's NE
 *    without touching any external server. Protected by `X-Seeko-Token`.
 * 2. `http_response` on whitelisted JSON endpoints:
 *    Redacts sensitive query parameters, trims oversized tracking subtrees if
 *    needed, and appends HAR-compatible entries into a sharded bounded ring
 *    buffer in `ctx.storage` (auto-evicting oldest items on overflow).
 *
 * Always fails open on `http_response` so normal browsing is never interrupted.
 */

const PROTOCOL = "seeko.bridge/1";
const PROVIDER = "egern";
const SCRIPT_VERSION = "2026-12-13.1";
let partitionSeqCounter = 0;
const BRIDGE_HOST = "bridge.seeko.internal";
const META_KEY = "seeko_bridge_meta_v1";
const ITEM_KEY_PREFIX = "seeko_bridge_item_v1_";
const CONFIG_KEY = "seeko_bridge_dynamic_config_v1";
const MAX_DYNAMIC_ENDPOINTS = 500;

const DEFAULT_MAX_ITEMS = 500;
const DEFAULT_MAX_TOTAL_BYTES = 12_000_000; // ~12 MB sharded in ctx.storage; only the compact META_KEY index lives in memory
const DEFAULT_MAX_ENTRY_BYTES = 850_000; // < Seeko HARArchive.maximumBodyBytes (1,048,576)
const DEFAULT_DRAIN_LIMIT = 50;
const MAX_DRAIN_LIMIT = 100;

/**
 * Default endpoint allowlist aligned with bundled `xiaohongshu-ios` & `zhihu-ios` packages.
 * Can be overridden by Seeko-generated module YAML via `ctx.env.ENDPOINTS_JSON`.
 */
const DEFAULT_ENDPOINTS = [
  { host: "rec.xiaohongshu.com", method: "GET", path: "/api/sns/v6/homefeed", statuses: [200] },
  { host: "rec.xiaohongshu.com", method: "GET", path: "/api/sns/v4/note/videofeed", statuses: [200] },
  { host: "edith.xiaohongshu.com", method: "GET", path: "/api/sns/v1/note/imagefeed", statuses: [200] },
  { host: "edith.xiaohongshu.com", method: "POST", path: "/api/sns/v1/note/detailfeed/preload", statuses: [200] },
  { host: "edith.xiaohongshu.com", method: "GET", path: "/api/sns/v4/note/user/posted", statuses: [200] },
  { host: "edith.xiaohongshu.com", method: "GET", path: "/api/sns/v5/note/comment/list", statuses: [200] },
  { host: "edith.xiaohongshu.com", method: "GET", path: "/api/sns/v3/note/comment/sub_comments", statuses: [200] },
  { host: "edith.xiaohongshu.com", method: "POST", path: "/api/sns/v1/note/like", statuses: [200] },
  { host: "edith.xiaohongshu.com", method: "POST", path: "/api/sns/v1/note/collect", statuses: [200] },
  { host: "edith.xiaohongshu.com", method: "GET", path: "/api/sns/agentspark/dot/messages/anchor", statuses: [200] },
  { host: "so.xiaohongshu.com", method: "GET", path: "/api/sns/v10/search/notes", statuses: [200] },
  { host: "api.zhihu.com", method: "GET", path: "/topstory/recommend", statuses: [200] },
  { host: "api.zhihu.com", method: "GET", path: "/moments_v3", statuses: [200] },
  { host: "api.zhihu.com", method: "GET", path: "/topstory/hot-lists/total", statuses: [200] },
  { host: "api.zhihu.com", method: "GET", path: "/v2/topstory/hot-lists/everyone-seeing", statuses: [200] },
  { host: "api.zhihu.com", method: "GET", pathPrefix: "/questions/", statuses: [200] },
  { host: "api.zhihu.com", method: "GET", pathPrefix: "/answers/v2/", statuses: [200] },
  { host: "api.zhihu.com", method: "GET", path: "/next-render", statuses: [200] },
  { host: "api.zhihu.com", method: "GET", pathPrefix: "/comment_v5/", statuses: [200] },
  { host: "page-info.zhihu.com", method: "GET", pathPrefix: "/answers/v2/", statuses: [200] },
  { host: "page-info.zhihu.com", method: "GET", pathPrefix: "/articles/v2/", statuses: [200] },
];

/**
 * Exact or camel/snake-delimited parameter/JSON keys that carry credentials/signatures
 * and must never be buffered (avoid substring-stripping business keys like goodsId/author/feedId/ticketType) (P1-09).
 */
const SENSITIVE_EXACT_KEYS = new Set([
  "auth",
  "sauth",
  "authorization",
  "sid",
  "did",
  "sig",
  "sign",
  "signature",
  "ticket",
  "ctok",
  "token",
  "cookie",
  "session",
  "secret",
  "password",
  "passwd",
  "credential",
  "apikey",
  "api_key",
  "access_key",
  "device_id",
  "x-s",
  "x-t",
  "x-b3",
  "x-sign",
]);

const SENSITIVE_SEGMENT_TOKENS = new Set([
  "auth",
  "sauth",
  "sid",
  "did",
  "sig",
  "sign",
  "ctok",
  "token",
  "cookie",
  "session",
  "secret",
  "password",
  "passwd",
  "credential",
  "signature",
  "apikey",
]);

const SENSITIVE_SUBSTRING_TOKENS = [
  "token",
  "cookie",
  "password",
  "passwd",
  "credential",
  "signature",
  "secret",
  "apikey",
  "api_key",
  "access_key",
  "device_id",
  "authorization",
  "sauth",
  "x-sign",
];

const SENSITIVE_HEADER_PREFIXES = ["x-s", "x-t", "x-b3", "x-sign"];

/**
 * Non-content telemetry/tracking keys pruned only when a response exceeds MAX_ENTRY_BYTES.
 */
const PRUNABLE_JSON_KEYS = new Set([
  "ads_info",
  "ad_info",
  "track_id",
  "trace_id",
  "xsec_token",
  "xsec_source",
  "debug_info",
  "ext_info",
  "extra_info",
  "log_extra",
  "rec_extra",
  "recommend_info",
  "widget_info",
  "live_info",
  "stream",
  "image_scene_list",
  "styles",
  "templates",
  "za",
  "actionlog",
  "mblog_feed_back_menus",
  "sub_menus",
  "wboxParam",
  "play_completion_actions",
  "serviceMap",
  "mblog_buttons",
  "mblog_menus",
]);

export default async function (ctx) {
  const rawUrl = String(ctx?.request?.url || "");
  const parsed = parseUrlSafe(rawUrl);
  if (!parsed) return;

  // 1. Bridge control endpoints (`http_request` on virtual host `bridge.seeko.internal`)
  if (parsed.host === BRIDGE_HOST && !ctx.response) {
    return ctx.respond(await handleBridgeRequest(ctx, parsed));
  }

  // 2. Passive capture path (`http_response` on whitelisted JSON endpoints)
  if (ctx.response) {
    try {
      await handleCaptureResponse(ctx, parsed);
    } catch (err) {
      // Fail-open, retaining only a bounded reason code/name rather than response/error content.
      const detail = err && typeof err === "object"
        ? String(err.name || err.code || "Error").slice(0, 48)
        : "Error";
      try { recordRejection(ctx.storage, "capture_error", parsed.host, detail); } catch (_) {}
    }
    return;
  }
}

// MARK: - Bridge Control Endpoints (`http_request`)

async function handleBridgeRequest(ctx, parsed) {
  const env = ctx?.env || {};
  const expectedToken = String(env.BRIDGE_TOKEN || "").trim();
  if (!expectedToken || expectedToken === "REPLACE_WITH_SEEKO_PAIRING_TOKEN") {
    return jsonResponse(503, {
      protocol: PROTOCOL,
      provider: PROVIDER,
      error: "bridge_token_not_configured",
      message: "Set BRIDGE_TOKEN in Egern module env before connecting from Seeko.",
    });
  }

  const providedToken = getHeader(ctx.request.headers, "x-seeko-token");
  if (!timingSafeEqual(providedToken, expectedToken)) {
    return jsonResponse(401, {
      protocol: PROTOCOL,
      provider: PROVIDER,
      error: "unauthorized",
    });
  }

  const method = String(ctx.request.method || "GET").toUpperCase();
  const path = parsed.path;
  const limits = readLimits(env);

  if (method === "GET" && path === "/v1/status") {
    const meta = loadMeta(ctx.storage);
    const dynamicConfig = loadDynamicConfig(ctx.storage);
    const moduleHosts = readModuleHosts(env);
    const moduleEndpoints = readModuleEndpoints(env);
    const configuredCount = parsePositiveInt(env?.ENDPOINTS_COUNT, 0);
    const liveEndpointCount = dynamicConfig
      ? dynamicConfig.endpoints.length
      : (configuredCount > 0
        ? configuredCount
        : (typeof env?.ENDPOINTS_JSON === "string" && env.ENDPOINTS_JSON.trim().length > 0
          ? readEndpoints(env).length
          : meta.endpointCount));
    const statusPayload = {
      protocol: PROTOCOL,
      provider: PROVIDER,
      scriptVersion: SCRIPT_VERSION,
      ready: true,
      supportsDynamicConfig: true,
      supportsSurfaceFiltering: true,
      supportsConjunctivePaths: true,
      supportsAnyStatus: true,
      supportsPartitionedSSE: true,
      dynamicConfigVersion: dynamicConfig ? dynamicConfig.configVersion : null,
      dynamicConfigUpdatedAt: dynamicConfig ? dynamicConfig.updatedAt : null,
      moduleHosts,
      queuedCount: meta.items.length,
      totalBytes: meta.totalBytes,
      droppedCount: meta.droppedCount,
      rejectedCount: meta.rejectedCount,
      lastRejectionReason: meta.lastRejectionReason,
      lastRejectionHost: meta.lastRejectionHost,
      lastRejectionDetail: meta.lastRejectionDetail,
      lastCapturedHost: meta.lastCapturedHost,
      endpointCount: liveEndpointCount,
      maxItems: limits.maxItems,
      maxTotalBytes: limits.maxTotalBytes,
      oldestSeq: meta.items.length > 0 ? meta.items[0].seq : null,
      newestSeq: meta.items.length > 0 ? meta.items[meta.items.length - 1].seq : null,
      updatedAt: meta.updatedAt,
    };
    if (moduleEndpoints !== null) {
      statusPayload.moduleEndpoints = moduleEndpoints;
      statusPayload.missingEndpoints = dynamicConfig
        ? computeMissingEndpoints(dynamicConfig.endpoints, moduleEndpoints)
        : [];
    }
    return jsonResponse(200, statusPayload);
  }

  if (method === "POST" && (path === "/v1/config" || path === "/v1/config/v2")) {
    let payload = null;
    try {
      payload = await readRequestJSON(ctx.request);
    } catch (_err) {
      return jsonResponse(400, {
        protocol: PROTOCOL,
        provider: PROVIDER,
        error: "invalid_json",
      });
    }
    if (!payload || !Array.isArray(payload.endpoints)) {
      return jsonResponse(400, {
        protocol: PROTOCOL,
        provider: PROVIDER,
        error: "invalid_endpoints",
      });
    }
    if (payload.requiredCapabilities !== undefined) {
      const supported = new Set(["surfaceFiltering", "conjunctivePaths", "anyStatus"]);
      if (!Array.isArray(payload.requiredCapabilities)) {
        return jsonResponse(400, {
          protocol: PROTOCOL,
          provider: PROVIDER,
          error: "invalid_required_capabilities",
        });
      }
      const unsupported = [];
      for (const cap of payload.requiredCapabilities) {
        if (typeof cap !== "string" || !supported.has(cap)) {
          unsupported.push(String(cap));
        }
      }
      if (unsupported.length > 0) {
        return jsonResponse(422, {
          protocol: PROTOCOL,
          provider: PROVIDER,
          scriptVersion: SCRIPT_VERSION,
          error: "unsupported_capabilities",
          unsupportedCapabilities: unsupported,
        });
      }
    }
    if (payload.endpoints.length > MAX_DYNAMIC_ENDPOINTS) {
      return jsonResponse(400, {
        protocol: PROTOCOL,
        provider: PROVIDER,
        error: "too_many_endpoints",
      });
    }
    const sanitized = [];
    for (const rawRule of payload.endpoints) {
      const rule = sanitizeEndpointRule(rawRule);
      if (!rule) {
        return jsonResponse(400, {
          protocol: PROTOCOL,
          provider: PROVIDER,
          error: "invalid_endpoint_rule",
        });
      }
      sanitized.push(rule);
    }
    const configVersion = typeof payload.configVersion === "string" && payload.configVersion.trim().length > 0
      ? payload.configVersion.trim().slice(0, 128)
      : null;
    const updatedAt = new Date().toISOString();
    saveDynamicConfig(ctx.storage, {
      endpoints: sanitized,
      configVersion,
      updatedAt,
    });
    const moduleHosts = readModuleHosts(env);
    const missingHosts = computeMissingHosts(sanitized, moduleHosts);
    const moduleEndpoints = readModuleEndpoints(env);
    const configPayload = {
      protocol: PROTOCOL,
      provider: PROVIDER,
      scriptVersion: SCRIPT_VERSION,
      supportsSurfaceFiltering: true,
      supportsConjunctivePaths: true,
      supportsAnyStatus: true,
      supportsPartitionedSSE: true,
      appliedEndpoints: sanitized.length,
      configVersion,
      updatedAt,
      moduleHosts,
      missingHosts,
    };
    if (moduleEndpoints !== null) {
      configPayload.moduleEndpoints = moduleEndpoints;
      configPayload.missingEndpoints = computeMissingEndpoints(sanitized, moduleEndpoints);
    }
    return jsonResponse(200, configPayload);
  }

  if (method === "GET" && path === "/v1/drain") {
    const meta = loadMeta(ctx.storage);
    const afterSeq = parseNonNegativeInt(parsed.query.get("after"), 0);
    const requestedLimit = parsePositiveInt(parsed.query.get("limit"), DEFAULT_DRAIN_LIMIT);
    const limit = Math.min(requestedLimit, MAX_DRAIN_LIMIT);
    const supportsPartitions = parsed.query.get("partitions") === "1";

    const eligible = meta.items.filter((item) => item.seq > afterSeq);
    const slice = eligible.slice(0, limit);
    const entries = [];
    let lastSeq = afterSeq;

    for (const ref of slice) {
      lastSeq = ref.seq;
      const stored = storageGetJSON(ctx.storage, ITEM_KEY_PREFIX + ref.seq);
      if (stored && stored.request && stored.response) {
        if (!supportsPartitions && stored._partition !== undefined) {
          const { _partition, ...legacyEntry } = stored;
          entries.push(legacyEntry);
        } else {
          entries.push(stored);
        }
      }
    }

    return jsonResponse(200, {
      protocol: PROTOCOL,
      provider: PROVIDER,
      entries,
      nextCursor: lastSeq,
      hasMore: eligible.length > slice.length,
      totalQueued: meta.items.length,
      droppedCount: meta.droppedCount,
    });
  }

  if (method === "POST" && path === "/v1/ack") {
    let payload = null;
    try {
      payload = await readRequestJSON(ctx.request);
    } catch (_err) {
      return jsonResponse(400, {
        protocol: PROTOCOL,
        provider: PROVIDER,
        error: "invalid_json",
      });
    }

    const upToSeq = Number(payload?.upToSeq);
    if (!Number.isInteger(upToSeq) || upToSeq < 0) {
      return jsonResponse(400, {
        protocol: PROTOCOL,
        provider: PROVIDER,
        error: "invalid_upToSeq",
      });
    }

    let acknowledged = 0;
    const kept = [];
    let remainingBytes = 0;
    // Reload after awaiting the body so captures queued during the read are not rolled back.
    const meta = loadMeta(ctx.storage);

    for (const ref of meta.items) {
      if (ref.seq <= upToSeq) {
        storageDelete(ctx.storage, ITEM_KEY_PREFIX + ref.seq);
        acknowledged += 1;
      } else {
        kept.push(ref);
        remainingBytes += ref.bytes;
      }
    }

    meta.items = kept;
    meta.totalBytes = remainingBytes;
    meta.updatedAt = new Date().toISOString();
    saveMeta(ctx.storage, meta);

    return jsonResponse(200, {
      protocol: PROTOCOL,
      provider: PROVIDER,
      acknowledged,
      remainingCount: meta.items.length,
      remainingBytes: meta.totalBytes,
    });
  }

  if (method === "POST" && path === "/v1/clear") {
    const meta = loadMeta(ctx.storage);
    const cleared = meta.items.length;
    for (const ref of meta.items) {
      storageDelete(ctx.storage, ITEM_KEY_PREFIX + ref.seq);
    }
    meta.items = [];
    meta.totalBytes = 0;
    meta.updatedAt = new Date().toISOString();
    saveMeta(ctx.storage, meta);

    return jsonResponse(200, {
      protocol: PROTOCOL,
      provider: PROVIDER,
      cleared,
      remainingCount: 0,
      remainingBytes: 0,
    });
  }

  return jsonResponse(404, {
    protocol: PROTOCOL,
    provider: PROVIDER,
    error: "not_found",
  });
}

// MARK: - Passive Response Capture (`http_response`)

async function handleCaptureResponse(ctx, parsed) {
  const env = ctx?.env || {};
  const method = String(ctx.request.method || "GET").toUpperCase();
  const status = Number(ctx.response.status || 0);
  const endpoints = readEffectiveEndpoints(ctx.storage, env);

  const matchedRules = findMatchingEndpoints(endpoints, method, parsed.host, parsed.path, status, parsed.query);
  if (matchedRules.length === 0) {
    return;
  }

  const rawContentType = getHeader(ctx.response.headers, "content-type");
  const contentType = rawContentType.toLowerCase();
  const mimeType = contentType ? contentType.split(";")[0].trim() : "";
  const rawUA = getHeader(ctx.request.headers, "user-agent").trim();
  const rawReferer = getHeader(ctx.request.headers, "referer").trim();
  const classifiedSurface = classifyRequestSurface(rawUA, rawReferer, rawContentType, parsed.host);

  const surfaceFilteredRules = matchedRules.filter((r) => {
    if (!Array.isArray(r.allowedSurfaces)) return true;
    return r.allowedSurfaces.includes(classifiedSurface);
  });
  if (surfaceFilteredRules.length === 0) {
    return;
  }

  const isJsonContentType = !contentType || contentType.includes("json") || contentType.includes("text/plain");
  const isEventStream = mimeType.includes("event-stream");
  const isLikelyBinaryContentType = Boolean(mimeType) &&
    !mimeType.startsWith("text/") &&
    !mimeType.includes("json") &&
    !mimeType.includes("event-stream") &&
    !mimeType.includes("x-www-form-urlencoded");
  const matchedModes = new Set(surfaceFilteredRules.map(resolveResponseMode));
  const hasSSEFramerRule = surfaceFilteredRules.some((r) => r.streamFramer === "sse.events");

  let responseMode = null;
  if (matchedModes.has("text") && (
    isEventStream ||
    (hasSSEFramerRule && !isLikelyBinaryContentType)
  )) {
    responseMode = "text";
  } else if (matchedModes.has("binary") && !isJsonContentType) {
    responseMode = "binary";
  } else if (matchedModes.has("text") && (!isJsonContentType || !matchedModes.has("json"))) {
    responseMode = "text";
  } else if (matchedModes.has("json") && isJsonContentType) {
    responseMode = "json";
  } else if (matchedModes.has("binary")) {
    responseMode = "binary";
  } else if (matchedModes.has("text")) {
    responseMode = "text";
  } else {
    return;
  }

  let effectiveRules = surfaceFilteredRules.filter((r) => {
    const m = resolveResponseMode(r);
    return responseMode === "json" ? true : m === responseMode;
  });

  const limits = readLimits(env);
  const normalizedPath = normalizeExactPath(parsed.path);
  const isComments = isCommentsPath(normalizedPath);
  const isSSEHint = responseMode === "text" && (
    isEventStream ||
    parsed.path.toLowerCase().includes("sse") ||
    effectiveRules.some((r) => r.streamFramer === "sse.events")
  );
  // Allow 4x maxEntryBytes raw pre-split budget for `text` responses (same as JSON) so
  // SSE endpoints whose path/content-type omit "sse"/"event-stream" (e.g. Taobao MTOP detail)
  // are still read and cleanly partitioned by `prepareSSEBodies`.
  const maxRawBytes = (responseMode === "json" || (matchedModes.has("json") && isComments))
    ? (isComments ? Math.max(limits.maxTotalBytes * 2, limits.maxEntryBytes * 8) : limits.maxEntryBytes * 4)
    : (responseMode === "text" ? limits.maxEntryBytes * 4 : limits.maxEntryBytes);
  const contentLengthHeader = getHeader(ctx.response.headers, "content-length");
  if (contentLengthHeader) {
    const declaredBytes = Number(contentLengthHeader);
    if (Number.isFinite(declaredBytes) && declaredBytes > maxRawBytes) {
      recordRejection(ctx.storage, "body_too_large", parsed.host, `${declaredBytes}B`);
      return;
    }
  }

  let responseContents;
  let trimmed = false;
  let isPartitionedSSE = false;

  if (responseMode === "binary") {
    const bytes = await readResponseBytes(ctx.response);
    if (!bytes || bytes.length === 0) {
      recordRejection(ctx.storage, "empty_body", parsed.host);
      return;
    }
    if (bytes.length > maxRawBytes) {
      recordRejection(ctx.storage, "body_too_large", parsed.host, `${bytes.length}B`);
      return;
    }
    responseContents = [{
      mimeType: mimeType || "application/octet-stream",
      encoding: "base64",
      text: encodeBase64Bytes(bytes),
    }];
  } else if (responseMode === "text") {
    const rawBody = await readResponseText(ctx.response);
    if (!rawBody || rawBody.trim().length === 0) {
      recordRejection(ctx.storage, "empty_body", parsed.host);
      return;
    }
    if (utf8ByteLength(rawBody) > maxRawBytes) {
      recordRejection(ctx.storage, "body_too_large", parsed.host, `${utf8ByteLength(rawBody)}B`);
      return;
    }
    const hasSSEFraming = /(?:^|\r?\n)data:/.test(rawBody.slice(0, 4096));
    if (!isEventStream && !hasSSEFraming && matchedModes.has("json") && isJsonContentType && isValidJSON(rawBody)) {
      effectiveRules = surfaceFilteredRules;
      const prepared = prepareJSONBodies(rawBody, limits, normalizedPath);
      if (prepared.reason) { recordRejection(ctx.storage, prepared.reason, parsed.host); return; }
      trimmed = Boolean(prepared.trimmed);
      responseContents = prepared.bodies.map((text) => ({
        mimeType: "application/json",
        text,
      }));
    } else if (isSSEHint || hasSSEFraming) {
      const prepared = prepareSSEBodies(rawBody, limits);
      if (prepared.reason) { recordRejection(ctx.storage, prepared.reason, parsed.host); return; }
      trimmed = Boolean(prepared.trimmed);
      isPartitionedSSE = prepared.bodies.length > 1;
      responseContents = prepared.bodies.map((text) => ({
        mimeType: mimeType || "text/event-stream",
        text,
      }));
    } else {
      if (utf8ByteLength(rawBody) > limits.maxEntryBytes) {
        recordRejection(ctx.storage, "body_too_large", parsed.host, `${utf8ByteLength(rawBody)}B`);
        return;
      }
      responseContents = [{
        mimeType: mimeType || "text/plain",
        text: rawBody,
      }];
    }
  } else {
    const rawBody = await readResponseText(ctx.response);
    if (typeof rawBody === "string" && rawBody.length > maxRawBytes) {
      recordRejection(ctx.storage, "body_too_large", parsed.host, `${rawBody.length}B`);
      return;
    }
    const prepared = prepareJSONBodies(rawBody, limits, normalizedPath);
    if (prepared.reason) { recordRejection(ctx.storage, prepared.reason, parsed.host); return; }
    trimmed = Boolean(prepared.trimmed);
    responseContents = prepared.bodies.map((text) => ({
      mimeType: "application/json",
      text,
    }));
  }

  const sanitizedUrl = sanitizeUrl(parsed);
  const requestObj = {
    method,
    url: sanitizedUrl,
  };
  const ua = rawUA;
  if (ua && ua.length <= 512) {
    requestObj.headers = [{ name: "User-Agent", value: ua }];
  }

  // Capture bounded sanitized POST/PUT/PATCH body (JSON, form-urlencoded, and gRPC/protobuf) for action & query rules.
  // Resolve request-body allowlists across all matching endpoints so capture never depends on rule order.
  // Guarded independently so an unreadable/consumed request stream in `http_response` never drops the response.
  if (method === "POST" || method === "PUT" || method === "PATCH") {
    try {
      const reqType = getHeader(ctx.request.headers, "content-type").toLowerCase();
      const reqMime = reqType ? reqType.split(";")[0].trim() : "";
      const hasExplicitFieldAllowlist = effectiveRules.some((r) => r.allowedRequestFields !== undefined);
      const resolvedAllowedFields = (() => {
        if (!hasExplicitFieldAllowlist) return null;
        const merged = new Set();
        for (const r of effectiveRules) {
          if (Array.isArray(r.allowedRequestFields)) {
            for (const fp of r.allowedRequestFields) {
              if (typeof fp === "string" && fp.length > 0) merged.add(fp);
            }
          }
        }
        const list = [...merged].sort();
        return list.length > 0 && list.length <= 128 ? list : [];
      })();
      const resolvedAllowedProtoFields = (() => {
        const merged = new Set();
        for (const r of effectiveRules) {
          if (Array.isArray(r.allowedRequestProtobufFields)) {
            for (const n of r.allowedRequestProtobufFields) {
              if (typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= 536870911) merged.add(n);
            }
          }
        }
        const list = [...merged].sort((a, b) => a - b);
        return list.length > 0 && list.length <= 128 ? list : null;
      })();

      if (reqType.includes("application/json")) {
        const reqText = await readRequestText(ctx.request);
        if (reqText && utf8ByteLength(reqText) <= 16_384) {
          let sanitizedJson = null;
          if (resolvedAllowedFields !== null) {
            if (resolvedAllowedFields.length > 0) {
              sanitizedJson = filterJsonByAllowedFields(reqText, resolvedAllowedFields);
            }
          } else {
            sanitizedJson = sanitizeJsonBody(reqText);
          }
          if (sanitizedJson) {
            requestObj.postData = {
              mimeType: "application/json",
              text: sanitizedJson,
            };
          }
        }
      } else if (reqType.includes("application/x-www-form-urlencoded")) {
        const reqText = await readRequestText(ctx.request);
        if (reqText && utf8ByteLength(reqText) <= 16_384) {
          let sanitizedForm = null;
          if (resolvedAllowedFields !== null) {
            if (resolvedAllowedFields.length > 0) {
              sanitizedForm = filterFormByAllowedFields(reqText, resolvedAllowedFields);
            }
          } else {
            sanitizedForm = sanitizeFormBody(reqText);
          }
          if (sanitizedForm) {
            requestObj.postData = {
              mimeType: "application/x-www-form-urlencoded",
              text: sanitizedForm,
            };
          }
        }
      } else if (
        reqMime.startsWith("application/grpc") ||
        reqMime === "application/x-protobuf" ||
        reqMime === "application/protobuf"
      ) {
        // Fail closed: omit protobuf/gRPC request bodies unless a matching endpoint explicitly declares
        // `allowedRequestProtobufFields`, and strip all non-allowlisted wire fields before bridge storage.
        if (resolvedAllowedProtoFields) {
          const reqBytes = await readResponseBytes(ctx.request);
          if (reqBytes && reqBytes.length > 0 && reqBytes.length <= 16_384) {
            const isGRPCFramed = reqMime.startsWith("application/grpc");
            const filteredBytes = await filterProtobufRequestBytes(reqBytes, isGRPCFramed, resolvedAllowedProtoFields);
            if (filteredBytes && filteredBytes.length > 0) {
              requestObj.postData = {
                mimeType: reqMime,
                encoding: "base64",
                text: encodeBase64Bytes(filteredBytes),
              };
            }
          }
        }
      }
    } catch (_reqErr) {
      // Request body is optional; keep the already-validated response payload.
    }
  }

  const baseEntry = {
    startedDateTime: new Date().toISOString(),
    request: requestObj,
    response: {
      status,
      content: null,
    },
  };
  if (classifiedSurface && classifiedSurface !== "unknown") {
    baseEntry._surface = classifiedSurface;
  }
  if (trimmed) {
    baseEntry._trimmedByBridge = true;
  }

  // Admit the whole response batch before evicting anything; partitions cannot evict each other.
  // Also enforce Seeko's 4 MiB reassembled streaming ceiling so an unimportable partition never evicts older captures.
  const MAX_STREAMING_REASSEMBLED_BYTES = 4 * 1024 * 1024;
  if (isPartitionedSSE && responseContents.reduce((n, c) => n + utf8ByteLength(c.text || ""), 0) > MAX_STREAMING_REASSEMBLED_BYTES) {
    recordRejection(ctx.storage, "body_too_large", parsed.host); return;
  }
  const partitionId = isPartitionedSSE ? makePartitionId() : null;
  const entries = responseContents.map((content, index) => {
    const entry = {
      ...baseEntry,
      response: { ...baseEntry.response, content },
    };
    if (partitionId) {
      entry._partition = {
        id: partitionId,
        index,
        total: responseContents.length,
      };
    }
    return entry;
  });
  if (entries.length > limits.maxItems || entries.reduce((n, value) => n + utf8ByteLength(JSON.stringify(value)) + 32, 0) > limits.maxTotalBytes) {
    recordRejection(ctx.storage, "partition_budget_exceeded", parsed.host); return;
  }
  for (const value of entries) enqueueEntry(ctx.storage, value, limits, parsed.host, endpoints.length);
}

// MARK: - Sharded Bounded Ring Buffer

function loadMeta(storage) {
  const raw = storageGetJSON(storage, META_KEY);
  if (
    raw &&
    typeof raw === "object" &&
    Number.isInteger(raw.nextSeq) &&
    Array.isArray(raw.items)
  ) {
    return {
      nextSeq: raw.nextSeq,
      totalBytes: Number.isFinite(raw.totalBytes) ? raw.totalBytes : 0,
      droppedCount: Number.isFinite(raw.droppedCount) ? raw.droppedCount : 0,
      rejectedCount: Number.isFinite(raw.rejectedCount) ? raw.rejectedCount : 0,
      lastRejectionReason: typeof raw.lastRejectionReason === "string" ? raw.lastRejectionReason : null,
      lastRejectionHost: typeof raw.lastRejectionHost === "string" ? raw.lastRejectionHost : null,
      lastRejectionDetail: typeof raw.lastRejectionDetail === "string" ? raw.lastRejectionDetail : null,
      lastCapturedHost: typeof raw.lastCapturedHost === "string" ? raw.lastCapturedHost : null,
      endpointCount: Number.isInteger(raw.endpointCount) ? raw.endpointCount : null,
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : null,
      items: raw.items,
    };
  }
  return {
    nextSeq: 1,
    totalBytes: 0,
    droppedCount: 0,
    rejectedCount: 0,
    lastRejectionReason: null,
    lastRejectionHost: null,
    lastRejectionDetail: null,
    lastCapturedHost: null,
    endpointCount: null,
    updatedAt: null,
    items: [],
  };
}

function saveMeta(storage, meta) {
  storageSetJSON(storage, META_KEY, meta);
}

function enqueueEntry(storage, entry, limits, capturedHost = null, endpointCount = null) {
  const meta = loadMeta(storage);
  if (typeof capturedHost === "string" && capturedHost) meta.lastCapturedHost = capturedHost.slice(0, 128);
  if (Number.isInteger(endpointCount) && endpointCount > 0) meta.endpointCount = endpointCount;
  const seq = meta.nextSeq;
  entry._seq = seq;

  const serialized = JSON.stringify(entry);
  const entryBytes = utf8ByteLength(serialized);
  if (entryBytes > limits.maxTotalBytes) {
    meta.droppedCount += 1;
    meta.updatedAt = new Date().toISOString();
    saveMeta(storage, meta);
    return;
  }

  // Evict oldest items until both count and total byte budgets are respected.
  while (
    meta.items.length > 0 &&
    (meta.items.length >= limits.maxItems || meta.totalBytes + entryBytes > limits.maxTotalBytes)
  ) {
    const oldest = meta.items.shift();
    if (oldest) {
      storageDelete(storage, ITEM_KEY_PREFIX + oldest.seq);
      meta.totalBytes = Math.max(0, meta.totalBytes - (oldest.bytes || 0));
      meta.droppedCount += 1;
    }
  }

  storageSetString(storage, ITEM_KEY_PREFIX + seq, serialized);
  meta.items.push({
    seq,
    bytes: entryBytes,
    ts: entry.startedDateTime,
  });
  meta.nextSeq = seq + 1;
  meta.totalBytes += entryBytes;
  meta.updatedAt = entry.startedDateTime;
  saveMeta(storage, meta);
}

// MARK: - Endpoint Matching, Sanitization & Trimming

function readEndpoints(env) {
  const raw = env?.ENDPOINTS_JSON;
  if (typeof raw === "string" && raw.trim().length > 0) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed;
      }
    } catch (_err) {
      // Fallback to built-in default allowlist.
    }
  }
  return DEFAULT_ENDPOINTS;
}

function loadDynamicConfig(storage) {
  const raw = storageGetJSON(storage, CONFIG_KEY);
  if (!raw || !Array.isArray(raw.endpoints)) return null;
  return {
    endpoints: raw.endpoints,
    configVersion: typeof raw.configVersion === "string" ? raw.configVersion : null,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : null,
  };
}

function saveDynamicConfig(storage, config) {
  storageSetJSON(storage, CONFIG_KEY, config);
}

function readEffectiveEndpoints(storage, env) {
  const dynamicConfig = loadDynamicConfig(storage);
  if (dynamicConfig) {
    return dynamicConfig.endpoints;
  }
  return readEndpoints(env);
}

function sanitizeEndpointRule(raw) {
  if (!raw || typeof raw !== "object") return null;
  const host = String(raw.host || "").trim().toLowerCase();
  if (!host || host === BRIDGE_HOST || host.length > 253) return null;
  const method = String(raw.method || "*").trim().toUpperCase() || "*";
  const path = typeof raw.path === "string" && raw.path.length > 0 ? raw.path : undefined;
  const pathPrefix = typeof raw.pathPrefix === "string" && raw.pathPrefix.length > 0 ? raw.pathPrefix : undefined;
  const pathTemplate = typeof raw.pathTemplate === "string" && raw.pathTemplate.length > 0 ? raw.pathTemplate : undefined;
  if (!path && !pathPrefix && !pathTemplate) return null;
  const anyStatus = raw.anyStatus === true;
  let statuses;
  if (anyStatus) {
    statuses = [];
  } else {
    statuses = Array.isArray(raw.statuses) && raw.statuses.length > 0
      ? raw.statuses.map((s) => Number(s)).filter((n) => Number.isInteger(n) && n >= 100 && n <= 599)
      : [200];
    if (statuses.length === 0) return null;
  }
  const out = { host, method, statuses };
  if (anyStatus) out.anyStatus = true;
  if (path) out.path = path;
  if (pathPrefix) out.pathPrefix = pathPrefix;
  if (pathTemplate) out.pathTemplate = pathTemplate;
  if (raw.queryEquals && typeof raw.queryEquals === "object" && !Array.isArray(raw.queryEquals)) {
    const qe = {};
    for (const [k, v] of Object.entries(raw.queryEquals)) {
      if (k && (typeof v === "string" || typeof v === "number" || typeof v === "boolean")) {
        qe[String(k)] = String(v);
      }
    }
    if (Object.keys(qe).length > 0) out.queryEquals = qe;
  }
  if (Array.isArray(raw.queryExists)) {
    const qx = raw.queryExists.map((k) => String(k || "").trim()).filter(Boolean);
    if (qx.length > 0) out.queryExists = qx;
  }
  if (typeof raw.responseMode === "string" && raw.responseMode.trim().length > 0) {
    out.responseMode = raw.responseMode.trim().toLowerCase();
  }
  if (raw.streamFramer !== undefined && raw.streamFramer !== null) {
    if (typeof raw.streamFramer !== "string") return null;
    const sf = raw.streamFramer.trim().toLowerCase();
    if (sf.length > 64) return null;
    if (sf.length > 0) out.streamFramer = sf;
  }
  if (raw.allowedRequestProtobufFields !== undefined) {
    if (!Array.isArray(raw.allowedRequestProtobufFields) || raw.allowedRequestProtobufFields.length === 0 || raw.allowedRequestProtobufFields.length > 128) {
      return null;
    }
    if (!raw.allowedRequestProtobufFields.every((x) => typeof x === "number" && Number.isInteger(x) && x >= 1 && x <= 536870911)) {
      return null;
    }
    const pf = [...new Set(raw.allowedRequestProtobufFields)].sort((a, b) => a - b);
    if (pf.length !== raw.allowedRequestProtobufFields.length) return null;
    out.allowedRequestProtobufFields = pf;
  }
  if (raw.allowedRequestFields !== undefined) {
    if (!Array.isArray(raw.allowedRequestFields) || raw.allowedRequestFields.length === 0 || raw.allowedRequestFields.length > 128) {
      return null;
    }
    const rf = [...new Set(raw.allowedRequestFields.filter((x) =>
      typeof x === "string" &&
      /^[A-Za-z0-9_.-]{1,128}$/.test(x) &&
      !x.startsWith(".") &&
      !x.endsWith(".") &&
      !x.includes("..") &&
      !x.split(".").some((seg) => seg === "__proto__" || seg === "prototype" || seg === "constructor")
    ))].sort();
    if (rf.length !== raw.allowedRequestFields.length) return null;
    out.allowedRequestFields = rf;
  }
  if (raw.allowedSurfaces !== undefined) {
    if (!Array.isArray(raw.allowedSurfaces) || raw.allowedSurfaces.length === 0 || raw.allowedSurfaces.length > 16) {
      return null;
    }
    const normalizedSurfaces = raw.allowedSurfaces.map((s) => (typeof s === "string" ? s.trim().toLowerCase() : ""));
    if (!normalizedSurfaces.every((s) => KNOWN_SURFACES.has(s))) {
      return null;
    }
    out.allowedSurfaces = [...new Set(normalizedSurfaces)].sort();
  }
  return out;
}

const KNOWN_SURFACES = new Set([
  "ios_app",
  "wechat_mp",
  "alipay_mp",
  "douyin_mp",
  "harmony_mp",
  "web_h5",
  "web_desktop",
  "unknown",
]);

function extractHTTPRefererHost(rawReferer) {
  if (typeof rawReferer !== "string") return "";
  const trimmed = rawReferer.trim();
  if (!trimmed) return "";
  const match = trimmed.match(/^(https?):\/\/([^/?#@\s]+)(?:[/?#]|$)/i);
  if (!match) return "";
  const authority = match[2];
  if (authority.startsWith("[")) return "";
  const colonIdx = authority.lastIndexOf(":");
  const host = (colonIdx > 0 ? authority.slice(0, colonIdx) : authority).toLowerCase();
  return host;
}

function refererHostMatchesDomain(refHost, domain) {
  return Boolean(refHost) && (refHost === domain || refHost.endsWith("." + domain));
}

function classifyRequestSurface(userAgent, referer, contentType, host) {
  const ua = String(userAgent || "").toLowerCase();
  const refHost = extractHTTPRefererHost(referer);
  const ct = String(contentType || "").toLowerCase();
  const h = String(host || "").toLowerCase();

  if (refererHostMatchesDomain(refHost, "servicewechat.com") || (ua.includes("micromessenger") && ua.includes("miniprogram"))) {
    return "wechat_mp";
  }
  if (refererHostMatchesDomain(refHost, "hybrid.alipay-eco.com") || (ua.includes("alipayclient") && ua.includes("miniprogram"))) {
    return "alipay_mp";
  }
  if (refererHostMatchesDomain(refHost, "tmaservice.developer.toutiao.com") || ua.includes("toutiaomicroapp") || ua.includes("bytedancewebview")) {
    return "douyin_mp";
  }
  if (ua.includes("openharmony") || ua.includes("arkweb")) {
    return "harmony_mp";
  }
  if (h === "mp.weixin.qq.com" && ua.includes("micromessenger") && hasRecognizableIOSAppSignal(ua)) {
    return "ios_app";
  }
  const isExplicitBrowserUA =
    ua.includes("safari/") ||
    ua.includes("chrome/") ||
    ua.includes("firefox/") ||
    ua.includes("crios/") ||
    ua.includes("fxios/") ||
    ua.includes("edgios/") ||
    ua.includes("edg/");
  if (ct.includes("text/html") || isExplicitBrowserUA) {
    if (ua.includes("iphone") || ua.includes("android") || ua.includes("mobile") || h.startsWith("m.") || h.startsWith("h5.")) {
      return "web_h5";
    }
    if (ua.includes("macintosh") || ua.includes("windows nt") || ua.includes("x11;")) {
      return "web_desktop";
    }
    return "web_h5";
  }
  if (hasRecognizableIOSAppSignal(ua)) {
    return "ios_app";
  }
  return "unknown";
}

function hasRecognizableIOSAppSignal(lowerUA) {
  const trimmed = String(lowerUA || "").trim();
  if (!trimmed) return false;
  const hasAppleMobileDevice =
    trimmed.includes("iphone") || trimmed.includes("ipad") || trimmed.includes("ipod");
  if (
    trimmed.includes("android") ||
    trimmed.includes("windows nt") ||
    trimmed.includes("macintosh") ||
    trimmed.includes("macos") ||
    trimmed.includes("x11;") ||
    trimmed.includes("linux") ||
    trimmed.includes("cros")
  ) {
    return false;
  }
  const hasIOSToken = /(?:^|[^a-z0-9])ios(?:[^a-z0-9]|$)/.test(trimmed);
  if (trimmed.includes("mac os x") && !hasAppleMobileDevice && !hasIOSToken) {
    return false;
  }
  return hasAppleMobileDevice || trimmed.includes("cfnetwork/") || hasIOSToken;
}

function readModuleHosts(env) {
  const raw = env?.MODULE_HOSTS;
  if (typeof raw !== "string" || raw.trim().length === 0) return null;
  let list = null;
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) list = parsed;
    } catch (_err) {
      return null;
    }
  } else {
    list = trimmed.split(",");
  }
  if (!Array.isArray(list)) return null;
  const normalized = new Set();
  for (const item of list) {
    const h = String(item || "").trim().toLowerCase();
    if (h && h !== BRIDGE_HOST) normalized.add(h);
  }
  return Array.from(normalized).sort();
}

function hostPatternCovers(coveringPattern, requiredPattern) {
  const cov = String(coveringPattern || "").trim().toLowerCase();
  const req = String(requiredPattern || "").trim().toLowerCase();
  if (!cov || !req) return false;
  if (cov === req) return true;
  if (!cov.includes("*")) return false;
  if (!req.includes("*")) {
    if (req.startsWith(".")) return false;
    return matchesHostPattern(cov, req);
  }
  const covDot = cov.indexOf(".");
  const reqDot = req.indexOf(".");
  if (covDot < 0 || reqDot < 0) return false;
  const covRest = cov.slice(covDot + 1);
  const reqRest = req.slice(reqDot + 1);
  if (!covRest || covRest !== reqRest || covRest.includes("*")) return false;
  const covFirst = cov.slice(0, covDot);
  const reqFirst = req.slice(0, reqDot);
  const covParts = covFirst.split("*");
  const reqParts = reqFirst.split("*");
  if (covParts.length !== 2 || reqParts.length !== 2) return false;
  const [covPrefix, covSuffix] = covParts;
  const [reqPrefix, reqSuffix] = reqParts;
  if (!/^[a-z0-9-]*$/.test(reqPrefix) || !/^[a-z0-9-]*$/.test(reqSuffix)) return false;
  return reqPrefix.startsWith(covPrefix) && reqSuffix.endsWith(covSuffix);
}

function hostCoveredByModuleHosts(requiredHost, moduleHosts) {
  const req = String(requiredHost || "").trim().toLowerCase();
  if (!req) return true;
  for (const mh of moduleHosts) {
    if (hostPatternCovers(mh, req)) return true;
  }
  return false;
}

function computeMissingHosts(endpoints, moduleHosts) {
  if (!Array.isArray(moduleHosts)) return [];
  const missing = new Set();
  for (const rule of endpoints) {
    const h = String(rule?.host || "").trim().toLowerCase();
    if (!h || h === BRIDGE_HOST) continue;
    if (!hostCoveredByModuleHosts(h, moduleHosts)) missing.add(h);
  }
  return Array.from(missing).sort();
}

function readModuleEndpoints(env) {
  const raw = env?.MODULE_ENDPOINTS;
  if (typeof raw !== "string" || raw.trim().length === 0) return null;
  let parsed;
  try {
    parsed = JSON.parse(raw.trim());
  } catch (_err) {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const out = [];
  const seen = new Set();
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    const host = String(item.host || "").trim().toLowerCase();
    if (!host || host === BRIDGE_HOST) continue;
    const path = typeof item.path === "string" && item.path.length > 0 ? item.path : undefined;
    const pathPrefix = typeof item.pathPrefix === "string" && item.pathPrefix.length > 0 ? item.pathPrefix : undefined;
    const pathTemplate = typeof item.pathTemplate === "string" && item.pathTemplate.length > 0 ? item.pathTemplate : undefined;
    if (!path && !pathPrefix && !pathTemplate) continue;
    const key = JSON.stringify([host, path ? normalizeExactPath(path) : null, pathPrefix ?? null, pathTemplate ?? null]);
    if (seen.has(key)) continue;
    seen.add(key);
    const entry = { host };
    if (path) entry.path = path;
    if (pathPrefix) entry.pathPrefix = pathPrefix;
    if (pathTemplate) entry.pathTemplate = pathTemplate;
    out.push(entry);
  }
  return out;
}

function splitPathTemplateSegments(template) {
  if (typeof template !== "string" || !template.startsWith("/")) return null;
  const parts = template.slice(1).split("/");
  const out = [];
  const seenParams = new Set();
  for (const seg of parts) {
    if (/^\{[A-Za-z_][A-Za-z0-9_]{0,31}\}$/.test(seg)) {
      const name = seg.slice(1, -1);
      if (seenParams.has(name)) return null;
      seenParams.add(name);
      out.push({ param: true, text: seg });
    } else if (seg.includes("{") || seg.includes("}")) {
      return null;
    } else {
      out.push({ param: false, text: seg });
    }
  }
  return out;
}

function pathTemplateCovers(covTemplate, reqTemplate) {
  if (covTemplate === reqTemplate) return true;
  const covSegs = splitPathTemplateSegments(covTemplate);
  const reqSegs = splitPathTemplateSegments(reqTemplate);
  if (!covSegs || !reqSegs || covSegs.length !== reqSegs.length) return false;
  for (let i = 0; i < covSegs.length; i += 1) {
    const c = covSegs[i];
    const r = reqSegs[i];
    if (c.param) {
      if (!r.param && r.text.length === 0) return false;
    } else if (r.param || c.text !== r.text) {
      return false;
    }
  }
  return true;
}

function runtimeExactPathSpellings(exactPath, rule) {
  const norm = normalizeExactPath(exactPath);
  const base = norm === "/" ? ["/"] : [norm, norm + "/"];
  const hasPrefix = typeof rule?.pathPrefix === "string" && rule.pathPrefix.length > 0;
  const hasTemplate = typeof rule?.pathTemplate === "string" && rule.pathTemplate.length > 0;
  return base.filter((sp) => {
    if (hasPrefix && !sp.startsWith(rule.pathPrefix)) return false;
    if (hasTemplate && !matchesPathTemplate(rule.pathTemplate, sp)) return false;
    return true;
  });
}

function moduleEndpointCoversRequired(mod, req) {
  if (!mod || !req) return false;
  if (!hostPatternCovers(mod.host, req.host)) return false;

  const modHasPath = typeof mod.path === "string" && mod.path.length > 0;
  const modHasTemplate = typeof mod.pathTemplate === "string" && mod.pathTemplate.length > 0;
  const modHasPrefix = typeof mod.pathPrefix === "string" && mod.pathPrefix.length > 0;
  if (!modHasPath && !modHasTemplate && !modHasPrefix) return false;

  const reqHasPath = typeof req.path === "string" && req.path.length > 0;
  const reqHasTemplate = typeof req.pathTemplate === "string" && req.pathTemplate.length > 0;
  const reqHasPrefix = typeof req.pathPrefix === "string" && req.pathPrefix.length > 0;
  if (!reqHasPath && !reqHasTemplate && !reqHasPrefix) return false;

  if (modHasPath) {
    if (!reqHasPath) return false;
    if (normalizeExactPath(req.path) !== normalizeExactPath(mod.path)) return false;
  }

  if (modHasTemplate) {
    let covered = false;
    if (reqHasPath) {
      const candidates = runtimeExactPathSpellings(req.path, req);
      if (candidates.length > 0 && candidates.every((sp) => matchesPathTemplate(mod.pathTemplate, sp))) {
        covered = true;
      }
    } else if (reqHasTemplate && pathTemplateCovers(mod.pathTemplate, req.pathTemplate)) {
      covered = true;
    }
    if (!covered) return false;
  }

  if (modHasPrefix) {
    let covered = false;
    if (reqHasPath) {
      const candidates = runtimeExactPathSpellings(req.path, req);
      if (candidates.length > 0 && candidates.every((sp) => sp.startsWith(mod.pathPrefix))) {
        covered = true;
      }
    } else if (mod.pathPrefix === "/") {
      covered = true;
    } else {
      if (reqHasPrefix && req.pathPrefix.startsWith(mod.pathPrefix)) {
        covered = true;
      }
      if (!covered && reqHasTemplate) {
        const braceIdx = req.pathTemplate.indexOf("{");
        const staticPrefix = braceIdx >= 0 ? req.pathTemplate.slice(0, braceIdx) : req.pathTemplate;
        if (staticPrefix.startsWith(mod.pathPrefix)) {
          covered = true;
        }
      }
    }
    if (!covered) return false;
  }

  return true;
}

function formatEndpointLabel(rule) {
  const host = String(rule?.host || "").trim().toLowerCase();
  if (typeof rule?.path === "string" && rule.path.length > 0) {
    return `${host}${normalizeExactPath(rule.path)}`;
  }
  if (typeof rule?.pathTemplate === "string" && rule.pathTemplate.length > 0) {
    return `${host}${rule.pathTemplate}`;
  }
  if (typeof rule?.pathPrefix === "string" && rule.pathPrefix.length > 0) {
    return `${host}${rule.pathPrefix}*`;
  }
  return `${host}/*`;
}

function moduleEndpointCoversExactSpelling(mod, reqHost, spelling) {
  if (!mod || !hostPatternCovers(mod.host, reqHost)) return false;
  const modHasPath = typeof mod.path === "string" && mod.path.length > 0;
  const modHasTemplate = typeof mod.pathTemplate === "string" && mod.pathTemplate.length > 0;
  const modHasPrefix = typeof mod.pathPrefix === "string" && mod.pathPrefix.length > 0;
  if (!modHasPath && !modHasTemplate && !modHasPrefix) return false;
  if (modHasPath && normalizeExactPath(spelling) !== normalizeExactPath(mod.path)) return false;
  if (modHasTemplate && !matchesPathTemplate(mod.pathTemplate, spelling)) return false;
  if (modHasPrefix && !spelling.startsWith(mod.pathPrefix)) return false;
  return true;
}

function computeMissingEndpoints(requiredEndpoints, moduleEndpoints) {
  if (!Array.isArray(moduleEndpoints)) return [];
  const missing = new Set();
  for (const req of requiredEndpoints || []) {
    const h = String(req?.host || "").trim().toLowerCase();
    if (!h || h === BRIDGE_HOST) continue;
    let covered = false;
    if (typeof req?.path === "string" && req.path.length > 0) {
      const candidates = runtimeExactPathSpellings(req.path, req);
      covered =
        candidates.length > 0 &&
        candidates.every((sp) => moduleEndpoints.some((mod) => moduleEndpointCoversExactSpelling(mod, h, sp)));
    } else {
      covered = moduleEndpoints.some((mod) => moduleEndpointCoversRequired(mod, req));
    }
    if (!covered) {
      missing.add(formatEndpointLabel(req));
    }
  }
  return Array.from(missing).sort();
}

function matchesHostPattern(pattern, host) {
  if (!pattern) return true;
  if (!pattern.includes("*")) return pattern === host;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[a-z0-9-]*");
  return new RegExp("^" + escaped + "$").test(host);
}

function matchesPathTemplate(template, path) {
  const escaped = template.replace(/[.+?^$()|[\]\\]/g, "\\$&").replace(/\{[^/]+\}/g, "[^/]+");
  return new RegExp("^" + escaped + "$").test(path);
}

function resolveResponseMode(rule) {
  const mode = String(rule?.responseMode || "").toLowerCase();
  if (mode === "binary" || mode === "text") return mode;
  if (mode === "json") return "json";
  if (typeof rule?.streamFramer === "string" && rule.streamFramer.trim().length > 0) return "text";
  return "json";
}

function isCommentsPath(path) {
  const normalized = normalizeExactPath(path);
  return normalized === "/api/sns/v5/note/comment/list" || normalized === "/api/sns/v3/note/comment/sub_comments";
}

function makePartitionId() {
  partitionSeqCounter = (partitionSeqCounter + 1) >>> 0;
  return `${Date.now().toString(36)}-${partitionSeqCounter}-${Math.random().toString(36).slice(2, 10)}`;
}

function normalizeExactPath(p) {
  if (typeof p !== "string") return "";
  return p.length > 1 && p.endsWith("/") ? p.slice(0, -1) : p;
}

function findMatchingEndpoints(endpoints, method, host, path, status, query = null) {
  const normalizedPath = normalizeExactPath(path);
  const matches = [];
  for (const rule of endpoints) {
    if (!rule || typeof rule !== "object") continue;
    const ruleHost = String(rule.host || "").toLowerCase();
    if (ruleHost && !matchesHostPattern(ruleHost, host)) continue;

    const ruleMethod = String(rule.method || "").toUpperCase();
    if (ruleMethod && ruleMethod !== "*" && ruleMethod !== method) continue;

    const hasPath = typeof rule.path === "string" && rule.path.length > 0;
    const hasPathTemplate = typeof rule.pathTemplate === "string" && rule.pathTemplate.length > 0;
    const hasPathPrefix = typeof rule.pathPrefix === "string" && rule.pathPrefix.length > 0;
    if (!hasPath && !hasPathTemplate && !hasPathPrefix) continue;
    if (hasPath && normalizedPath !== normalizeExactPath(rule.path)) continue;
    if (hasPathTemplate && !matchesPathTemplate(rule.pathTemplate, path)) continue;
    if (hasPathPrefix && !path.startsWith(rule.pathPrefix)) continue;

    if (rule.anyStatus === true) {
      if (!Number.isInteger(status) || status < 100 || status > 599) continue;
    } else if (Array.isArray(rule.statuses) && rule.statuses.length > 0) {
      if (!rule.statuses.includes(status)) continue;
    } else if (status !== 200) {
      continue;
    }

    if (rule.queryEquals && typeof rule.queryEquals === "object") {
      let queryOk = true;
      for (const [k, expected] of Object.entries(rule.queryEquals)) {
        if (!query || query.get(k) !== String(expected)) {
          queryOk = false;
          break;
        }
      }
      if (!queryOk) continue;
    }

    if (Array.isArray(rule.queryExists) && rule.queryExists.length > 0) {
      let existsOk = true;
      for (const k of rule.queryExists) {
        if (!query || !query.has(String(k))) {
          existsOk = false;
          break;
        }
      }
      if (!existsOk) continue;
    }

    matches.push(rule);
  }
  return matches;
}

function sanitizeJsonValue(value, depth = 0) {
  if (value === null || typeof value !== "object") return value;
  // Fail closed past max nesting depth instead of returning unsanitized nested objects (P1-09).
  if (depth > 24) return undefined;
  if (Array.isArray(value)) {
    const arr = [];
    for (const item of value) {
      const sanitized = sanitizeJsonValue(item, depth + 1);
      if (sanitized !== undefined) arr.push(sanitized);
    }
    return arr;
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (isSensitiveParam(k)) continue;
    const sanitized = sanitizeJsonValue(v, depth + 1);
    if (sanitized !== undefined) out[k] = sanitized;
  }
  return out;
}

function sanitizeJsonBody(rawJson) {
  try {
    const { value: parsed, sentinel } = parsePreservingBigInts(rawJson);
    return stringifyRestoringBigInts(sanitizeJsonValue(parsed, 0), sentinel);
  } catch (_err) {
    return null;
  }
}

function sanitizeFormBody(rawForm) {
  const kept = [];
  for (const pair of String(rawForm || "").split("&")) {
    if (!pair) continue;
    const idx = pair.indexOf("=");
    const rawKey = idx >= 0 ? pair.slice(0, idx) : pair;
    let decodedKey = rawKey;
    try { decodedKey = decodeURIComponent(rawKey.replace(/\+/g, " ")); } catch (_) {}
    if (isSensitiveParam(decodedKey)) continue;
    kept.push(pair);
  }
  return kept.join("&");
}

function filterFormByAllowedFields(rawForm, allowedFields) {
  const allowedTop = new Set();
  const nestedByTop = new Map();
  for (const fp of allowedFields) {
    if (typeof fp !== "string" || !fp || fp.length > 128) continue;
    const segs = fp.split(".");
    if (segs.length === 0 || segs.length > 8) continue;
    if (segs.some((s) => !s || s === "__proto__" || s === "prototype" || s === "constructor" || isSensitiveParam(s))) continue;
    if (segs.length === 1) {
      allowedTop.add(segs[0]);
    } else {
      const head = segs[0];
      const rest = segs.slice(1).join(".");
      let set = nestedByTop.get(head);
      if (!set) { set = new Set(); nestedByTop.set(head, set); }
      set.add(rest);
    }
  }
  if (allowedTop.size === 0 && nestedByTop.size === 0) return null;
  const kept = [];
  for (const pair of String(rawForm || "").split("&")) {
    if (!pair) continue;
    const idx = pair.indexOf("=");
    const rawKey = idx >= 0 ? pair.slice(0, idx) : pair;
    const rawVal = idx >= 0 ? pair.slice(idx + 1) : "";
    let decodedKey = rawKey;
    try { decodedKey = decodeURIComponent(rawKey.replace(/\+/g, " ")); } catch (_) {}
    if (isSensitiveParam(decodedKey)) continue;
    if (allowedTop.has(decodedKey)) {
      kept.push(pair);
    } else if (nestedByTop.has(decodedKey)) {
      let decodedVal = rawVal;
      try { decodedVal = decodeURIComponent(rawVal.replace(/\+/g, " ")); } catch (_) {}
      const projected = filterJsonByAllowedFields(decodedVal, [...nestedByTop.get(decodedKey)]);
      if (projected) {
        kept.push(`${encodeURIComponent(decodedKey)}=${encodeURIComponent(projected)}`);
      }
    }
  }
  return kept.length > 0 ? kept.join("&") : null;
}

function filterJsonByAllowedFields(rawJson, allowedFields) {
  let parsed, sentinel;
  try {
    ({ value: parsed, sentinel } = parsePreservingBigInts(rawJson));
  } catch (_err) {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const out = {};
  let keptAny = false;
  for (const fieldPath of allowedFields) {
    if (typeof fieldPath !== "string" || !fieldPath || fieldPath.length > 128) continue;
    const segs = fieldPath.split(".");
    if (segs.length === 0 || segs.length > 8) continue;
    if (segs.some((s) => !s || s === "__proto__" || s === "prototype" || s === "constructor" || isSensitiveParam(s))) continue;
    let cur = parsed;
    let found = true;
    for (const seg of segs) {
      if (cur && typeof cur === "object" && !Array.isArray(cur) && Object.prototype.hasOwnProperty.call(cur, seg)) {
        cur = cur[seg];
      } else {
        found = false;
        break;
      }
    }
    if (!found) continue;
    const sanitizedLeaf = sanitizeJsonValue(cur, 0);
    if (sanitizedLeaf === undefined) continue;
    let target = out;
    for (let i = 0; i < segs.length - 1; i++) {
      const seg = segs[i];
      if (!Object.prototype.hasOwnProperty.call(target, seg) || typeof target[seg] !== "object" || target[seg] === null || Array.isArray(target[seg])) {
        target[seg] = {};
      }
      target = target[seg];
    }
    target[segs[segs.length - 1]] = sanitizedLeaf;
    keptAny = true;
  }
  if (!keptAny) return null;
  try {
    return stringifyRestoringBigInts(out, sentinel);
  } catch (_err) {
    return null;
  }
}

async function gunzipBoundedBytes(compressed, maxOutputBytes) {
  if (!(compressed instanceof Uint8Array) || compressed.length < 10 || compressed[0] !== 0x1f || compressed[1] !== 0x8b) {
    return null;
  }
  if (typeof DecompressionStream !== "function") return null;
  let writer = null;
  let reader = null;
  let writeFailed = false;
  let writePromise = null;
  try {
    const ds = new DecompressionStream("gzip");
    writer = ds.writable.getWriter();
    reader = ds.readable.getReader();
    // Attach a rejection handler immediately so malformed/aborted gzip streams never leak unhandled rejections.
    writePromise = writer.write(compressed).then(() => writer.close()).catch(() => {
      writeFailed = true;
    });
    const chunks = [];
    let total = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.length > 0) {
        total += value.length;
        if (total > maxOutputBytes) {
          try { await reader.cancel(); } catch (_) {}
          try { await writer.abort(); } catch (_) {}
          await writePromise;
          return null;
        }
        chunks.push(value);
      }
    }
    await writePromise;
    if (writeFailed || total === 0) return null;
    const out = new Uint8Array(total);
    let pos = 0;
    for (const c of chunks) {
      out.set(c, pos);
      pos += c.length;
    }
    return out;
  } catch (_err) {
    if (reader) { try { await reader.cancel(); } catch (_) {} }
    if (writer) { try { await writer.abort(); } catch (_) {} }
    if (writePromise) { try { await writePromise; } catch (_) {} }
    return null;
  }
}

async function filterProtobufRequestBytes(bytes, isGRPCFramed, allowedFields) {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0 || bytes.length > 16_384) return null;
  const allowed = new Set(
    (Array.isArray(allowedFields) ? allowedFields : [])
      .filter((n) => typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= 536870911)
  );
  if (allowed.size === 0 || allowed.size > 128) return null;

  let protoBytes = bytes;
  if (isGRPCFramed) {
    if (bytes.length < 5) return null;
    const compressedFlag = bytes[0];
    if (compressedFlag !== 0 && compressedFlag !== 1) return null;
    const frameLen = (((bytes[1] << 24) >>> 0) | (bytes[2] << 16) | (bytes[3] << 8) | bytes[4]) >>> 0;
    if (frameLen === 0 || 5 + frameLen !== bytes.length) return null;
    const framePayload = bytes.subarray(5);
    if (compressedFlag === 1) {
      const expanded = await gunzipBoundedBytes(framePayload, 16_384);
      if (!expanded || expanded.length === 0) return null;
      protoBytes = expanded;
    } else {
      protoBytes = framePayload;
    }
  }

  let offset = 0;
  const protoEnd = protoBytes.length;

  // Strictly validate 32-bit unsigned varints for protobuf tags and length prefixes (at most 5 bytes, <= 0xffffffff).
  function readUInt32Varint() {
    let val = 0;
    let mult = 1;
    for (let i = 0; i < 5; i++) {
      if (offset >= protoEnd) return null;
      const b = protoBytes[offset++];
      if (i === 4 && (b > 0x0f)) return null;
      val += (b & 0x7f) * mult;
      if ((b & 0x80) === 0) return val;
      mult *= 128;
    }
    return null;
  }

  // Skip an arbitrary 64-bit scalar varint value (wire type 0, at most 10 bytes, 10th byte <= 1).
  function skipScalarVarint() {
    for (let i = 0; i < 10; i++) {
      if (offset >= protoEnd) return false;
      const b = protoBytes[offset++];
      if (i === 9 && b > 1) return false;
      if ((b & 0x80) === 0) return true;
    }
    return false;
  }

  const keptSlices = [];
  let keptTotal = 0;
  let fieldCount = 0;
  while (offset < protoEnd) {
    fieldCount += 1;
    if (fieldCount > 256) return null;
    const fieldStart = offset;
    const tag = readUInt32Varint();
    if (tag === null) return null;
    const fieldNumber = Math.floor(tag / 8);
    const wireType = tag & 7;
    if (fieldNumber < 1 || fieldNumber > 536870911) return null;
    if (wireType === 0) {
      if (!skipScalarVarint()) return null;
    } else if (wireType === 1) {
      if (offset + 8 > protoEnd) return null;
      offset += 8;
    } else if (wireType === 2) {
      const len = readUInt32Varint();
      if (len === null || len < 0 || offset + len > protoEnd) return null;
      // Protobuf request allowlists authorize numeric scalar identifiers (wire types 0/1/5) only;
      // fail closed if an allowlisted field number carries opaque length-delimited data.
      if (allowed.has(fieldNumber)) return null;
      offset += len;
    } else if (wireType === 5) {
      if (offset + 4 > protoEnd) return null;
      offset += 4;
    } else {
      return null;
    }
    if (allowed.has(fieldNumber)) {
      const slice = protoBytes.subarray(fieldStart, offset);
      keptSlices.push(slice);
      keptTotal += slice.length;
    }
  }
  if (keptTotal === 0 || keptTotal > 16_384 - (isGRPCFramed ? 5 : 0)) return null;
  const out = new Uint8Array((isGRPCFramed ? 5 : 0) + keptTotal);
  let pos = 0;
  if (isGRPCFramed) {
    out[0] = 0;
    out[1] = (keptTotal >>> 24) & 0xff;
    out[2] = (keptTotal >>> 16) & 0xff;
    out[3] = (keptTotal >>> 8) & 0xff;
    out[4] = keptTotal & 0xff;
    pos = 5;
  }
  for (const s of keptSlices) {
    out.set(s, pos);
    pos += s.length;
  }
  return out;
}

function sanitizeUrl(parsed) {
  const kept = [];
  for (const [k, v] of parsed.query.entries()) {
    if (isSensitiveParam(k)) continue;
    kept.push(encodeURIComponent(k) + "=" + encodeURIComponent(v));
  }
  const qs = kept.length > 0 ? "?" + kept.join("&") : "";
  return `${parsed.scheme}://${parsed.host}${parsed.port ? ":" + parsed.port : ""}${parsed.path}${qs}`;
}

function isSensitiveParam(name) {
  const raw = String(name || "").trim();
  if (!raw) return false;
  const lower = raw.toLowerCase();
  if (SENSITIVE_EXACT_KEYS.has(lower)) return true;
  for (const prefix of SENSITIVE_HEADER_PREFIXES) {
    if (lower === prefix || lower.startsWith(prefix + "-") || lower.startsWith(prefix + "_")) return true;
  }
  for (const sub of SENSITIVE_SUBSTRING_TOKENS) {
    if (lower.includes(sub)) return true;
  }
  // Split snake_case, kebab-case, and camelCase into atomic segments so `user_sid`/`authCode` match
  // while `goodsId` (`goods`,`id`), `author` (`author`), `feedId` (`feed`,`id`), and `ticketType` (`ticket`,`type`) pass safely.
  const segments = raw
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  for (const seg of segments) {
    if (SENSITIVE_SEGMENT_TOKENS.has(seg)) return true;
  }
  return false;
}

function recordRejection(storage, reason, host = null, detail = null) {
  const meta = loadMeta(storage);
  meta.droppedCount = Math.min(Number.MAX_SAFE_INTEGER, meta.droppedCount + 1);
  meta.rejectedCount = Math.min(Number.MAX_SAFE_INTEGER, meta.rejectedCount + 1);
  meta.lastRejectionReason = reason;
  meta.lastRejectionHost = typeof host === "string" && host ? host.slice(0, 128) : null;
  meta.lastRejectionDetail = typeof detail === "string" && detail ? detail.slice(0, 64) : null;
  meta.updatedAt = new Date().toISOString();
  saveMeta(storage, meta);
}

function isJSONWhitespace(code) {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function isBigIntPrecedingChar(code) {
  return isJSONWhitespace(code) || code === 0x5b || code === 0x2c || code === 0x3a;
}

function isBigIntFollowingChar(code) {
  return code === 0x2c || code === 0x5d || code === 0x7d;
}

function makeBigIntSentinel(raw) {
  let nonce;
  do {
    nonce = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}${Math.random().toString(36).slice(2, 10)}`;
  } while (raw.includes(nonce));
  return `__SEEKO_I64_${nonce}:`;
}

function parsePreservingBigInts(raw) {
  if (typeof raw !== "string") {
    throw new SyntaxError("Expected JSON string");
  }
  const len = raw.length;
  let i = 0;
  let lastFlush = 0;
  let parts = null;
  let sentinel = null;

  while (i < len) {
    const ch = raw.charCodeAt(i);
    if (ch === 0x22) { // '"'
      i += 1;
      while (i < len) {
        const sc = raw.charCodeAt(i);
        if (sc === 0x5c) { // '\\'
          i += 2;
        } else if (sc === 0x22) { // '"'
          i += 1;
          break;
        } else {
          i += 1;
        }
      }
      continue;
    }

    if (ch === 0x2d || (ch >= 0x31 && ch <= 0x39)) {
      if (i === 0 || isBigIntPrecedingChar(raw.charCodeAt(i - 1))) {
        const start = i;
        let j = i;
        if (ch === 0x2d) j += 1;
        if (j < len) {
          const firstDigit = raw.charCodeAt(j);
          if (firstDigit >= 0x31 && firstDigit <= 0x39) {
            const digitsStart = j;
            j += 1;
            while (j < len) {
              const dc = raw.charCodeAt(j);
              if (dc >= 0x30 && dc <= 0x39) {
                j += 1;
              } else {
                break;
              }
            }
            const digitCount = j - digitsStart;
            if (digitCount >= 16) {
              let nextIdx = j;
              let validBoundary = true;
              if (nextIdx < len) {
                const immediate = raw.charCodeAt(nextIdx);
                if (immediate === 0x2e || immediate === 0x65 || immediate === 0x45) {
                  validBoundary = false;
                } else if (isJSONWhitespace(immediate)) {
                  while (nextIdx < len && isJSONWhitespace(raw.charCodeAt(nextIdx))) {
                    nextIdx += 1;
                  }
                  if (nextIdx < len && !isBigIntFollowingChar(raw.charCodeAt(nextIdx))) {
                    validBoundary = false;
                  }
                } else if (!isBigIntFollowingChar(immediate)) {
                  validBoundary = false;
                }
              }
              if (validBoundary) {
                const tok = raw.slice(start, j);
                if (!Number.isSafeInteger(Number(tok))) {
                  if (sentinel === null) {
                    sentinel = makeBigIntSentinel(raw);
                    parts = [];
                  }
                  parts.push(raw.slice(lastFlush, start), '"' + sentinel + tok + '__"');
                  lastFlush = j;
                }
              }
              i = nextIdx;
              continue;
            }
            i = j;
            continue;
          }
        }
      }
    }

    i += 1;
  }

  if (parts === null) {
    return { value: JSON.parse(raw), sentinel: null };
  }
  parts.push(raw.slice(lastFlush));
  return { value: JSON.parse(parts.join("")), sentinel };
}

function stringifyRestoringBigInts(value, sentinel) {
  const json = JSON.stringify(value);
  if (typeof json !== "string" || !sentinel) return json;
  const re = new RegExp(`"${sentinel}(-?[1-9][0-9]*)__"`, "g");
  return json.replace(re, "$1");
}

function prepareJSONBodies(rawText, limits, path) {
  const isComments = isCommentsPath(path);
  const maxRawBytes = isComments
    ? Math.max(limits.maxTotalBytes * 2, limits.maxEntryBytes * 8)
    : limits.maxEntryBytes * 4;
  if (typeof rawText !== "string") return { reason: "invalid_json" };
  const rawBytes = utf8ByteLength(rawText);
  if (rawText.length > maxRawBytes || rawBytes > maxRawBytes) {
    return { reason: "body_too_large" };
  }
  let parsed, sentinel;
  try {
    ({ value: parsed, sentinel } = parsePreservingBigInts(rawText));
  } catch (_err) {
    return { reason: "invalid_json" };
  }
  if (!parsed || typeof parsed !== "object") return { reason: "invalid_json" };
  if (isComments && Array.isArray(parsed.data?.comments)) {
    return prepareCommentBodies(parsed, limits, sentinel);
  }
  if (rawBytes <= limits.maxEntryBytes) {
    return { bodies: [rawText], trimmed: false };
  }
  const compact = stringifyRestoringBigInts(parsed, sentinel);
  if (utf8ByteLength(compact) <= limits.maxEntryBytes) {
    return { bodies: [compact], trimmed: false };
  }
  const prunedText = stringifyRestoringBigInts(pruneTrackingFields(parsed, 0), sentinel);
  return utf8ByteLength(prunedText) <= limits.maxEntryBytes
    ? { bodies: [prunedText], trimmed: true } : { reason: "body_too_large" };
}

function compactComment(comment) {
  if (!comment || typeof comment !== "object") return comment;
  const result = { ...comment };
  // Keep image identity/URL/dimensions used by mapping, never duplicate transport variants.
  for (const key of ["pictures", "images_list"]) {
    if (Array.isArray(result[key])) result[key] = result[key].map(image => {
      if (!image || typeof image !== "object") return image;
      const kept = {};
      for (const field of ["id", "fileid", "file_id", "url", "url_size_large", "width", "height"]) {
        if (image[field] !== undefined) kept[field] = image[field];
      }
      return kept;
    });
  }
  if (Array.isArray(result.sub_comments)) result.sub_comments = result.sub_comments.map(compactComment);
  return result;
}

function prepareCommentBodies(parsed, limits, sentinel = null) {
  const originalText = stringifyRestoringBigInts(parsed, sentinel);
  parsed = pruneTrackingFields(parsed, 0);
  const envelope = { ...parsed, data: { ...parsed.data, comments: [] } };
  const encode = rows => stringifyRestoringBigInts({ ...envelope, data: { ...envelope.data, comments: rows } }, sentinel);
  const unwrapSentinel = v => {
    if (sentinel && typeof v === "string" && v.startsWith(sentinel) && v.endsWith("__")) {
      return v.slice(sentinel.length, -2);
    }
    return v;
  };
  const count = row => 1 + (Array.isArray(row?.sub_comments) ? row.sub_comments.length : 0);
  const serializedIdentityBytes = image => {
    const values = [image?.fileid, image?.file_id, image?.id].map(unwrapSentinel);
    for (const url of [image?.url_size_large, image?.url]) {
      if (typeof url !== "string") continue;
      const path = url.split(/[?#]/, 1)[0];
      values.push(path.slice(path.lastIndexOf("/") + 1).split("!", 1)[0]);
    }
    return Math.max(0, ...values.filter(v => typeof v === "string" || typeof v === "number")
      .map(v => utf8ByteLength(JSON.stringify(String(v)))));
  };
  const mediaBytes = row => [row, ...(Array.isArray(row?.sub_comments) ? row.sub_comments : [])].reduce((n, value) => {
    const list = Array.isArray(value?.images_list) ? value.images_list : (Array.isArray(value?.pictures) ? value.pictures : []);
    return n + list.map(serializedIdentityBytes).sort((a, b) => b - a).slice(0, 32).reduce((sum, bytes) => sum + bytes, 0);
  }, 0);
  // shortcut: rev12 has 32 media/512-byte identities reserved as JSON bytes, recalculate if the mapper grows.
  const fits = (text, count, media) => {
    const rawBytes = utf8ByteLength(text);
    return rawBytes <= limits.maxEntryBytes && rawBytes + 8192 * count + media + 4096 <= 262144;
  };
  const bodies = [];
  let rows = [], nodes = 0, media = 0, bytes = 0;
  let reason = "comment_partition_unavailable";
  const append = row => {
    const size = count(row), imageBytes = mediaBytes(row);
    let text = encode([...rows, row]);
    if (rows.length && (nodes + size > 40 || !fits(text, nodes + size, media + imageBytes))) {
      const complete = encode(rows);
      bodies.push(complete); bytes += utf8ByteLength(complete);
      rows = []; nodes = 0; media = 0; text = encode([row]);
    }
    if (size > 40 || !fits(text, size, imageBytes)) return false;
    rows.push(row); nodes += size; media += imageBytes;
    if (bodies.length >= limits.maxItems || bytes + utf8ByteLength(text) > limits.maxTotalBytes) {
      reason = "partition_budget_exceeded"; return false;
    }
    return true;
  };
  const split = row => {
    if (count(row) <= 40 && fits(encode([row]), count(row), mediaBytes(row))) return append(row);
    const replies = row?.sub_comments;
    if (!Array.isArray(replies) || replies.length < 2) return false;
    const middle = Math.ceil(replies.length / 2);
    return split({ ...row, sub_comments: replies.slice(0, middle) })
      && split({ ...row, sub_comments: replies.slice(middle) });
  };
  for (const comment of parsed.data.comments) {
    if (!split(compactComment(comment))) return { reason };
  }
  const final = encode(rows);
  if (!fits(final, nodes, media)) return { reason: "body_too_large" };
  bodies.push(final);
  return { bodies, trimmed: bodies.length > 1 || bodies[0] !== originalText };
}

function prepareSSEBodies(rawBody, limits) {
  if (utf8ByteLength(rawBody) <= limits.maxEntryBytes) {
    return { bodies: [rawBody], trimmed: false };
  }
  // Normalize CRLF and CR-only line endings to match Swift SSEEventStreamFramer (P1-09).
  const normalized = rawBody.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const endsWithBoundary = /\n\n$/.test(normalized);
  const rawSegments = normalized.split(/\n\n+/);
  const blocks = [];
  for (let idx = 0; idx < rawSegments.length; idx += 1) {
    const isLastSegment = idx === rawSegments.length - 1;
    const seg = rawSegments[idx].replace(/^\n+/, "");
    if (!seg.trim()) continue;
    blocks.push({
      text: isLastSegment ? seg : seg.replace(/\n+$/, ""),
      terminated: !isLastSegment || endsWithBoundary,
    });
  }
  if (blocks.length === 0) return { reason: "empty_body" };
  const compactBlock = (block, maxPayloadBytes) => {
    if (utf8ByteLength(block) <= maxPayloadBytes) return block;
    // Prune tracking keys inside oversized JSON `data:` lines while preserving >53-bit integers.
    const lines = block.split("\n").map((line) => {
      if (!line.startsWith("data:")) return line;
      const payload = line.slice(5).trim();
      if (!payload.startsWith("{") && !payload.startsWith("[")) return line;
      try {
        const { value: parsed, sentinel } = parsePreservingBigInts(payload);
        return "data:" + stringifyRestoringBigInts(pruneTrackingFields(parsed, 0), sentinel);
      } catch (_err) {
        return line;
      }
    });
    return lines.join("\n");
  };
  const bodies = [];
  let current = "";
  let currentBytes = 0;
  let currentTerminated = true;
  for (const item of blocks) {
    const trailerBytes = item.terminated ? 2 : 0;
    const maxPayloadBytes = Math.max(0, limits.maxEntryBytes - trailerBytes);
    const block = compactBlock(item.text, maxPayloadBytes);
    const blockBytes = utf8ByteLength(block);
    if (blockBytes > maxPayloadBytes) {
      return { reason: "body_too_large" };
    }
    const sep = current ? "\n\n" : "";
    const sepBytes = sep.length;
    if (current && currentBytes + sepBytes + blockBytes + trailerBytes > limits.maxEntryBytes) {
      bodies.push(current + (currentTerminated ? "\n\n" : ""));
      current = block;
      currentBytes = blockBytes;
      currentTerminated = item.terminated;
    } else {
      current = current ? current + sep + block : block;
      currentBytes += sepBytes + blockBytes;
      currentTerminated = item.terminated;
    }
  }
  if (current) bodies.push(current + (currentTerminated ? "\n\n" : ""));
  if (bodies.length === 0) return { reason: "empty_body" };
  return { bodies, trimmed: bodies.length > 1 || bodies[0] !== rawBody };
}

function isFiniteDurationScalar(val) {
  if (typeof val === "number") {
    return Number.isFinite(val);
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed) return false;
    return Number.isFinite(Number(trimmed));
  }
  return false;
}

function compactVideoInfoV2(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const kept = {};
  const capaDur = v.capa && typeof v.capa === "object" && !Array.isArray(v.capa) ? v.capa.duration : undefined;
  if (isFiniteDurationScalar(capaDur)) {
    kept.capa = { duration: capaDur };
  }
  const videoDur =
    v.media && typeof v.media === "object" && !Array.isArray(v.media) &&
    v.media.video && typeof v.media.video === "object" && !Array.isArray(v.media.video)
      ? v.media.video.duration
      : undefined;
  if (isFiniteDurationScalar(videoDur)) {
    kept.media = { video: { duration: videoDur } };
  }
  return Object.keys(kept).length > 0 ? kept : undefined;
}

function pruneTrackingFields(value, depth) {
  if (depth > 16 || value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => pruneTrackingFields(item, depth + 1));
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === "video_info_v2") {
      const compacted = compactVideoInfoV2(v);
      if (compacted !== undefined) out[k] = compacted;
      continue;
    }
    if (PRUNABLE_JSON_KEYS.has(k)) continue;
    if (k === "uri" && typeof v === "string" && v.length > 512 && v.includes("player_preload=")) {
      out[k] = v
        .replace(/([?&])player_preload=[^&]*(&?)/g, (_, sep, trailing) => {
          if (sep === "?") return trailing ? "?" : "";
          return trailing ? "&" : "";
        })
        .replace(/[?&]+$/, "");
      continue;
    }
    out[k] = pruneTrackingFields(v, depth + 1);
  }
  return out;
}

// MARK: - Helpers

function readLimits(env) {
  return {
    maxItems: Math.min(2000, Math.max(10, parsePositiveInt(env?.MAX_ITEMS, DEFAULT_MAX_ITEMS))),
    maxTotalBytes: Math.min(32_000_000, Math.max(256_000, parsePositiveInt(env?.MAX_TOTAL_BYTES, DEFAULT_MAX_TOTAL_BYTES))),
    maxEntryBytes: Math.min(900_000, Math.max(16_384, parsePositiveInt(env?.MAX_ENTRY_BYTES, DEFAULT_MAX_ENTRY_BYTES))),
  };
}

function jsonResponse(status, bodyObject) {
  return {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Seeko-Bridge-Protocol": PROTOCOL,
    },
    body: JSON.stringify(bodyObject),
  };
}

function parseUrlSafe(urlText) {
  try {
    const match = String(urlText).match(/^(https?):\/\/([^/?#:]+)(?::(\d+))?([^?#]*)(?:\?([^#]*))?/i);
    if (!match) return null;
    const query = new Map();
    if (match[5]) {
      for (const pair of match[5].split("&")) {
        if (!pair) continue;
        const idx = pair.indexOf("=");
        const rawKey = idx >= 0 ? pair.slice(0, idx) : pair;
        const rawVal = idx >= 0 ? pair.slice(idx + 1) : "";
        try {
          const key = decodeURIComponent(rawKey.replace(/\+/g, " "));
          const val = decodeURIComponent(rawVal.replace(/\+/g, " "));
          if (!query.has(key)) query.set(key, val);
        } catch (_e) {
          if (!query.has(rawKey)) query.set(rawKey, rawVal);
        }
      }
    }
    return {
      scheme: match[1].toLowerCase(),
      host: match[2].toLowerCase(),
      port: match[3] || "",
      path: match[4] || "/",
      query,
    };
  } catch (_err) {
    return null;
  }
}

function getHeader(headers, name) {
  if (!headers) return "";
  if (typeof headers.get === "function") {
    return String(headers.get(name) || "");
  }
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      return Array.isArray(v) ? String(v[0] || "") : String(v || "");
    }
  }
  return "";
}

async function readResponseText(response) {
  if (!response) return "";
  if (typeof response.text === "function") {
    return String((await response.text()) || "");
  }
  if (typeof response.body === "string") {
    return response.body;
  }
  return "";
}

async function readResponseBytes(response) {
  if (!response) return null;
  if (typeof response.bytes === "function") {
    const raw = await response.bytes();
    return raw instanceof Uint8Array ? raw : (raw ? new Uint8Array(raw) : null);
  }
  if (typeof response.arrayBuffer === "function") {
    const buf = await response.arrayBuffer();
    return buf ? new Uint8Array(buf) : null;
  }
  if (response.body instanceof Uint8Array) {
    return response.body;
  }
  if (response.body instanceof ArrayBuffer) {
    return new Uint8Array(response.body);
  }
  if (typeof response.body === "string") {
    const out = new Uint8Array(response.body.length);
    for (let i = 0; i < response.body.length; i += 1) {
      out[i] = response.body.charCodeAt(i) & 0xff;
    }
    return out;
  }
  return null;
}

const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function encodeBase64Bytes(bytes) {
  let out = "";
  const len = bytes.length;
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i];
    const has1 = i + 1 < len;
    const has2 = i + 2 < len;
    const b1 = has1 ? bytes[i + 1] : 0;
    const b2 = has2 ? bytes[i + 2] : 0;
    const triplet = (b0 << 16) | (b1 << 8) | b2;
    out += B64_ALPHABET[(triplet >> 18) & 0x3f];
    out += B64_ALPHABET[(triplet >> 12) & 0x3f];
    out += has1 ? B64_ALPHABET[(triplet >> 6) & 0x3f] : "=";
    out += has2 ? B64_ALPHABET[triplet & 0x3f] : "=";
  }
  return out;
}

async function readRequestText(request) {
  if (!request) return "";
  if (typeof request.text === "function") {
    return String((await request.text()) || "");
  }
  if (typeof request.body === "string") {
    return request.body;
  }
  return "";
}

async function readRequestJSON(request) {
  if (typeof request.json === "function") {
    return await request.json();
  }
  const text = await readRequestText(request);
  return JSON.parse(text || "{}");
}

function isValidJSON(text) {
  try {
    JSON.parse(text);
    return true;
  } catch (_err) {
    return false;
  }
}

function storageGetJSON(storage, key) {
  if (typeof storage.getJSON === "function") {
    try {
      return storage.getJSON(key);
    } catch (_err) {
      return null;
    }
  }
  const raw = storage.get(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (_err) {
    return null;
  }
}

function storageSetJSON(storage, key, value) {
  if (typeof storage.setJSON === "function") {
    storage.setJSON(key, value);
    return;
  }
  storage.set(key, JSON.stringify(value));
}

function storageSetString(storage, key, value) {
  storage.set(key, value);
}

function storageDelete(storage, key) {
  if (typeof storage.delete === "function") {
    storage.delete(key);
  } else {
    storage.set(key, "");
  }
}

function timingSafeEqual(a, b) {
  const left = String(a || "");
  const right = String(b || "");
  if (left.length !== right.length || left.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) {
    diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  }
  return diff === 0;
}

function parsePositiveInt(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function parseNonNegativeInt(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

function utf8ByteLength(text) {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(text).length;
  }
  return unescape(encodeURIComponent(text)).length;
}
