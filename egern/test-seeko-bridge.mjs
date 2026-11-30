import assert from "node:assert/strict";
import bridgeHandler from "./seeko-bridge.js";

function createMockStorage() {
  const map = new Map();
  return {
    _map: map,
    get(key) {
      return map.has(key) ? map.get(key) : null;
    },
    set(key, value) {
      map.set(key, String(value));
    },
    getJSON(key) {
      if (!map.has(key)) return null;
      return JSON.parse(map.get(key));
    },
    setJSON(key, value) {
      map.set(key, JSON.stringify(value));
    },
    delete(key) {
      map.delete(key);
    },
  };
}

function makeHeaders(obj = {}) {
  const lower = new Map(Object.entries(obj).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    get(key) {
      return lower.get(String(key).toLowerCase()) ?? null;
    },
  };
}

function makeResponseCtx(storage, env, { method = "GET", url, status = 200, body, reqBody, reqContentType = "" }) {
  return {
    env,
    storage,
    request: {
      method,
      url,
      headers: makeHeaders(reqContentType ? { "Content-Type": reqContentType } : {}),
      async text() {
        return reqBody || "";
      },
    },
    response: {
      status,
      headers: makeHeaders({ "Content-Type": "application/json; charset=utf-8" }),
      async text() {
        return typeof body === "string" ? body : JSON.stringify(body);
      },
    },
  };
}

function makeControlCtx(storage, env, { method = "GET", url, token, body }) {
  const headers = {};
  if (token !== undefined) headers["X-Seeko-Token"] = token;
  return {
    env,
    storage,
    respond(response) { return { directResponse: true, response }; },
    request: {
      method,
      url,
      headers: makeHeaders(headers),
      async text() {
        return body ? JSON.stringify(body) : "";
      },
      async json() {
        return body ?? {};
      },
    },
  };
}

async function callBridge(ctx) {
  const result = await bridgeHandler(ctx);
  if (!ctx.response) {
    assert.equal(result?.directResponse, true, "control endpoint must use Egern ctx.respond");
    return result.response;
  }
  return result;
}

async function runTests() {
  const storage = createMockStorage();
  const token = "test-pairing-token-0123456789abcdef";
  const env = {
    BRIDGE_TOKEN: token,
    MAX_ITEMS: "10",
    MAX_TOTAL_BYTES: "260000",
    MAX_ENTRY_BYTES: "240000",
  };

  // 1. Unauthorized control request is rejected with 401 and no permissive CORS
  const unauth = await callBridge(
    makeControlCtx(storage, env, { url: "https://bridge.seeko.internal/v1/status", token: "wrong" })
  );
  assert.equal(unauth.status, 401);
  assert.equal(unauth.headers["Access-Control-Allow-Origin"], undefined);

  for (const unconfigured of [undefined, "", "  ", "REPLACE_WITH_SEEKO_PAIRING_TOKEN"]) {
    const result = await callBridge(makeControlCtx(storage, { ...env, BRIDGE_TOKEN: unconfigured }, {
      url: "https://bridge.seeko.internal/v1/status", token: unconfigured,
    }));
    assert.equal(result.status, 503);
    assert.equal(JSON.parse(result.body).error, "bridge_token_not_configured");
  }

  // 2. Non-whitelisted URL is ignored and returns undefined (passthrough)
  const ignored = await callBridge(
    makeResponseCtx(storage, env, {
      url: "https://api.unrelated.example/v1/secret",
      body: { ok: true },
    })
  );
  assert.equal(ignored, undefined);

  // 3. Matching Xiaohongshu response is captured, sensitive query params stripped, passthrough preserved
  const captured = await callBridge(
    makeResponseCtx(storage, env, {
      url: "https://edith.xiaohongshu.com/api/sns/v1/note/imagefeed?note_id=n1&sign=SECRET_SIG&token=SECRET_TOK&source=explore",
      body: { data: [{ note_list: [{ id: "n1", title: "京都散步", desc: "沿鸭川慢慢走" }] }] },
    })
  );
  assert.equal(captured, undefined);

  // 4. POST interaction captures small JSON postData
  await callBridge(
    makeResponseCtx(storage, env, {
      method: "POST",
      url: "https://edith.xiaohongshu.com/api/sns/v1/note/like",
      reqContentType: "application/json",
      reqBody: JSON.stringify({ note_id: "n1" }),
      body: { code: 0, success: true },
    })
  );

  // 5. Status reports exact queue counts
  const statusRes = await callBridge(
    makeControlCtx(storage, env, { url: "https://bridge.seeko.internal/v1/status", token })
  );
  assert.equal(statusRes.status, 200);
  const statusJson = JSON.parse(statusRes.body);
  assert.equal(statusJson.protocol, "seeko.bridge/1");
  assert.equal(statusJson.provider, "egern");
  assert.equal(statusJson.queuedCount, 2);
  assert.equal(statusJson.oldestSeq, 1);
  assert.equal(statusJson.newestSeq, 2);

  // 6. Drain returns sanitized URL & HAR-compatible entries with pagination
  const drainPage1 = await callBridge(
    makeControlCtx(storage, env, { url: "https://bridge.seeko.internal/v1/drain?limit=1", token })
  );
  const p1 = JSON.parse(drainPage1.body);
  assert.equal(p1.entries.length, 1);
  assert.equal(p1.hasMore, true);
  assert.equal(p1.nextCursor, 1);
  assert.ok(!p1.entries[0].request.url.includes("SECRET_SIG"));
  assert.ok(!p1.entries[0].request.url.includes("SECRET_TOK"));
  assert.ok(p1.entries[0].request.url.includes("note_id=n1"));

  const drainPage2 = await callBridge(
    makeControlCtx(storage, env, { url: "https://bridge.seeko.internal/v1/drain?after=1&limit=10", token })
  );
  const p2 = JSON.parse(drainPage2.body);
  assert.equal(p2.entries.length, 1);
  assert.equal(p2.hasMore, false);
  assert.equal(p2.nextCursor, 2);
  assert.equal(p2.entries[0].request.postData.mimeType, "application/json");

  // 7. Ack removes only <= upToSeq items
  const ackRes = await callBridge(
    makeControlCtx(storage, env, {
      method: "POST",
      url: "https://bridge.seeko.internal/v1/ack",
      token,
      body: { upToSeq: 1 },
    })
  );
  const ackJson = JSON.parse(ackRes.body);
  assert.equal(ackJson.acknowledged, 1);
  assert.equal(ackJson.remainingCount, 1);
  assert.equal(storage.get("seeko_bridge_item_v1_1"), null);
  assert.notEqual(storage.get("seeko_bridge_item_v1_2"), null);

  // 8. Ring buffer enforces MAX_ITEMS=10 by evicting oldest entries
  for (let i = 0; i < 12; i += 1) {
    await callBridge(
      makeResponseCtx(storage, env, {
        url: `https://rec.xiaohongshu.com/api/sns/v6/homefeed?refresh_type=2&idx=${i}`,
        body: { data: [{ id: `p${i}`, model_type: "note", title: `Post ${i}` }] },
      })
    );
  }
  const ringStatus = JSON.parse(
    (await callBridge(makeControlCtx(storage, env, { url: "https://bridge.seeko.internal/v1/status", token }))).body
  );
  assert.equal(ringStatus.queuedCount, 10);
  assert.equal(ringStatus.droppedCount, 3); // 1 remaining + 12 added = 13 -> 3 evicted

  // 9. Clear empties everything cleanly
  const clearRes = JSON.parse(
    (
      await callBridge(
        makeControlCtx(storage, env, { method: "POST", url: "https://bridge.seeko.internal/v1/clear", token })
      )
    ).body
  );
  assert.equal(clearRes.cleared, 10);
  assert.equal(clearRes.remainingCount, 0);
  assert.equal(storage._map.size, 1); // only meta key remains

  const malformedAck = await callBridge(makeControlCtx(storage, env, {
    method: "POST", url: "https://bridge.seeko.internal/v1/ack", token, body: { upToSeq: -1 },
  }));
  assert.equal(malformedAck.status, 400);
  const unknown = await callBridge(makeControlCtx(storage, env, {
    url: "https://bridge.seeko.internal/v1/unknown", token,
  }));
  assert.equal(unknown.status, 404);
  console.log("ALL_EGERN_BRIDGE_JS_TESTS_PASSED");
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
