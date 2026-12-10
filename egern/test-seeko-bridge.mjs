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

  // 7b. Ack reloads the queue after awaiting the body, so a capture that lands in
  // that gap keeps seq2 and the counters written by the capture are not rolled back.
  const raceStorage = createMockStorage();
  const raceURL = "https://rec.xiaohongshu.com/api/sns/v6/homefeed?refresh_type=2";
  await callBridge(makeResponseCtx(raceStorage, env, { url: `${raceURL}&idx=1`, body: { data: [{ id: "first" }] } }));
  let releaseAck, markAckReading;
  const ackGate = new Promise(resolve => { releaseAck = resolve; });
  const ackReading = new Promise(resolve => { markAckReading = resolve; });
  const pendingAckCtx = makeControlCtx(raceStorage, env, {
    method: "POST", url: "https://bridge.seeko.internal/v1/ack", token, body: { upToSeq: 1 },
  });
  pendingAckCtx.request.json = async () => { markAckReading(); await ackGate; return { upToSeq: 1 }; };
  const pendingAck = callBridge(pendingAckCtx);
  await ackReading;
  await callBridge(makeResponseCtx(raceStorage, env, { url: `${raceURL}&idx=2`, body: { data: [{ id: "second" }] } }));
  await callBridge(makeResponseCtx(raceStorage, env, { url: `${raceURL}&idx=bad`, body: "{invalid" }));
  releaseAck();
  const raceAck = JSON.parse((await pendingAck).body);
  assert.equal(raceAck.acknowledged, 1);
  assert.equal(raceAck.remainingCount, 1);
  const raceStatus = JSON.parse((await callBridge(makeControlCtx(raceStorage, env, {
    url: "https://bridge.seeko.internal/v1/status", token,
  }))).body);
  assert.equal(raceStatus.queuedCount, 1);
  assert.equal(raceStatus.oldestSeq, 2);
  assert.equal(raceStatus.newestSeq, 2);
  assert.equal(raceStatus.droppedCount, 1, "counters written while ack was reading must survive");
  assert.equal(raceStatus.rejectedCount, 1);
  assert.equal(raceAck.remainingBytes, raceStatus.totalBytes);
  assert.equal(raceStorage.get("seeko_bridge_item_v1_1"), null);
  assert.notEqual(raceStorage.get("seeko_bridge_item_v1_2"), null);
  await callBridge(makeResponseCtx(raceStorage, env, { url: `${raceURL}&idx=3`, body: { data: [{ id: "third" }] } }));
  assert.equal(JSON.parse((await callBridge(makeControlCtx(raceStorage, env, {
    url: "https://bridge.seeko.internal/v1/status", token,
  }))).body).newestSeq, 3, "acknowledged snapshot must not reuse a queued seq");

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
  // Comment preparation preserves long text, image identity and nested parents under fixed budgets.
  const commentStorage = createMockStorage();
  const commentEnv = { BRIDGE_TOKEN: token };
  const commentURL = "https://edith.xiaohongshu.com/api/sns/v5/note/comment/list?note_id=post&token=SECRET";
  const comments = Array.from({ length: 65 }, (_, i) => ({ id: `c${i}`, note_id: "post",
    content: i === 0 ? "long".repeat(10000) : `Text ${i} ` + "评".repeat(2000),
    pictures: [{ file_id: `image${i}`, url: `https://sns-img.xhscdn.com/image${i}`, info_list: [{ url: "x".repeat(15000) }] }],
    sub_comments: i === 1 ? Array.from({ length: 45 }, (_, j) => ({ id: `r${j}`, content: `Reply ${j}`, target_comment: { id: "c1" } })) : [] }));
  await callBridge(makeResponseCtx(commentStorage, commentEnv, { url: commentURL, body: { data: { comments } } }));
  const prepared = JSON.parse((await callBridge(makeControlCtx(commentStorage, commentEnv, {
    url: "https://bridge.seeko.internal/v1/drain?limit=100", token,
  }))).body);
  assert.ok(prepared.entries.length > 1, "oversized comments must be partitioned");
  const capturedComments = prepared.entries.flatMap(entry => {
    assert.ok(Buffer.byteLength(entry.response.content.text) <= 240000);
    assert.ok(!entry.request.url.includes("SECRET"));
    const rows = JSON.parse(entry.response.content.text).data.comments;
    assert.ok(rows.reduce((n, row) => n + 1 + row.sub_comments.length, 0) <= 40, "mapping batch stays below 100 emitted records");
    return rows;
  });
  assert.deepEqual([...new Set(capturedComments.map(c => c.id))].sort(), comments.map(c => c.id).sort());
  assert.equal(capturedComments.find(c => c.id === "c0").content, "long".repeat(10000), "long comment text is never pruned");
  assert.equal(capturedComments[0].pictures[0].file_id, "image0");
  assert.equal(capturedComments[0].pictures[0].info_list, undefined);
  const replies = capturedComments.flatMap(c => c.sub_comments);
  assert.deepEqual(replies.map(r => r.id).sort(), Array.from({ length: 45 }, (_, j) => `r${j}`).sort());
  assert.ok(replies.every(r => r.target_comment.id === "c1"));
  const preparedStatus = JSON.parse((await callBridge(makeControlCtx(commentStorage, commentEnv, {
    url: "https://bridge.seeko.internal/v1/status", token,
  }))).body);
  assert.equal(preparedStatus.droppedCount, 0);
  assert.ok(preparedStatus.totalBytes <= 3500000);

  const subStorage = createMockStorage();
  const subComments = Array.from({ length: 85 }, (_, i) => ({ id: `sub${i}`, content: `Reply ${i}`, target_comment: { id: "parent" } }));
  await callBridge(makeResponseCtx(subStorage, commentEnv, {
    url: "https://edith.xiaohongshu.com/api/sns/v3/note/comment/sub_comments?comment_id=parent", body: { data: { comments: subComments } },
  }));
  const subPage = JSON.parse((await callBridge(makeControlCtx(subStorage, commentEnv, {
    url: "https://bridge.seeko.internal/v1/drain?limit=100", token,
  }))).body);
  assert.equal(subPage.entries.length, 3);
  assert.deepEqual(subPage.entries.flatMap(e => JSON.parse(e.response.content.text).data.comments), subComments);

  const telemetryStorage = createMockStorage(), preservedText = "text".repeat(10000);
  await callBridge(makeResponseCtx(telemetryStorage, commentEnv, { url: commentURL, body: {
    debug_info: "d".repeat(250000), data: { ads_info: "a".repeat(250000), comments: [
      { id: "telemetry", content: preservedText, extra_info: "e".repeat(250000) },
    ] },
  } }));
  const telemetryPage = JSON.parse((await callBridge(makeControlCtx(telemetryStorage, commentEnv, {
    url: "https://bridge.seeko.internal/v1/drain?limit=100", token,
  }))).body);
  assert.equal(telemetryPage.entries.length, 1, "known tracking keys must not discard useful comments");
  const telemetryBody = JSON.parse(telemetryPage.entries[0].response.content.text);
  assert.equal(telemetryBody.data.comments[0].content, preservedText);
  assert.equal(telemetryBody.debug_info, undefined);
  assert.equal(telemetryBody.data.ads_info, undefined);
  assert.equal(telemetryBody.data.comments[0].extra_info, undefined);
  assert.equal(telemetryPage.droppedCount, 0);

  const budgetStorage = createMockStorage();
  const budgetEnv = { ...env, MAX_ENTRY_BYTES: "16384" };
  await callBridge(makeResponseCtx(budgetStorage, budgetEnv, { url: commentURL, body: { data: { comments: [{ id: "saved", content: "Keep me" }] } } }));
  await callBridge(makeResponseCtx(budgetStorage, budgetEnv, { url: commentURL, body: { data: { comments:
    Array.from({ length: 70 }, (_, i) => ({ id: `budget${i}`, content: "x".repeat(4000) })) } } }));
  const budgetStatus = JSON.parse((await callBridge(makeControlCtx(budgetStorage, budgetEnv, {
    url: "https://bridge.seeko.internal/v1/status", token,
  }))).body);
  assert.equal(budgetStatus.queuedCount, 1, "an inadmissible partition batch cannot partially replace saved work");
  assert.equal(budgetStatus.droppedCount, 1);
  assert.equal(budgetStatus.lastRejectionReason, "partition_budget_exceeded");
  assert.ok(budgetStatus.totalBytes <= 260000);

  // An unsplittable text, invalid or empty JSON report bounded reasons without replacing good entries.
  for (const body of [{ data: { comments: [{ id: "huge", content: "x".repeat(260000) }] } }, "{invalid", ""]) {
    await callBridge(makeResponseCtx(commentStorage, commentEnv, { url: commentURL, body }));
  }
  const rejected = JSON.parse((await callBridge(makeControlCtx(commentStorage, commentEnv, {
    url: "https://bridge.seeko.internal/v1/status", token,
  }))).body);
  assert.equal(rejected.droppedCount, 3);
  assert.equal(rejected.rejectedCount, 3);
  assert.equal(rejected.lastRejectionReason, "invalid_json");
  assert.equal(rejected.queuedCount, prepared.entries.length);
  const unreadable = makeResponseCtx(commentStorage, commentEnv, { url: commentURL, body: {} });
  unreadable.response.text = async () => { throw Error("SENSITIVE_ERROR_MUST_NOT_BE_STORED"); };
  await callBridge(unreadable);
  const failedRead = JSON.parse((await callBridge(makeControlCtx(commentStorage, commentEnv, {
    url: "https://bridge.seeko.internal/v1/status", token,
  }))).body);
  assert.equal(failedRead.rejectedCount, 4);
  assert.equal(failedRead.lastRejectionReason, "capture_error");
  assert.ok(!JSON.stringify([...commentStorage._map.values()]).includes("SENSITIVE_ERROR_MUST_NOT_BE_STORED"));

  // 10. Relaxed defaults & Zhihu SDUI styles/za pruning + large payload acceptance
  const zhihuStorage = createMockStorage();
  const zhihuDefaultStatus = JSON.parse((await callBridge(makeControlCtx(zhihuStorage, { BRIDGE_TOKEN: token }, {
    url: "https://bridge.seeko.internal/v1/status", token,
  }))).body);
  assert.equal(zhihuDefaultStatus.maxItems, 500);
  assert.equal(zhihuDefaultStatus.maxTotalBytes, 12000000);

  const highCapStatus = JSON.parse((await callBridge(makeControlCtx(zhihuStorage, {
    BRIDGE_TOKEN: token, MAX_ITEMS: "1500", MAX_TOTAL_BYTES: "24000000", MAX_ENTRY_BYTES: "800000",
  }, { url: "https://bridge.seeko.internal/v1/status", token }))).body);
  assert.equal(highCapStatus.maxItems, 1500);
  assert.equal(highCapStatus.maxTotalBytes, 24000000);

  // 450 KB Zhihu recommend payload passes directly under 850 KB default entry cap
  await callBridge(makeResponseCtx(zhihuStorage, { BRIDGE_TOKEN: token }, {
    url: "https://api.zhihu.com/topstory/recommend?limit=8",
    body: { dataV1: [{ id: "z1", content: "知".repeat(140000) }] },
  }));
  // 920 KB Zhihu SDUI payload shrinks below 850 KB after pruning styles/templates/za while preserving dataV1
  await callBridge(makeResponseCtx(zhihuStorage, { BRIDGE_TOKEN: token }, {
    url: "https://api.zhihu.com/moments_v3?limit=10",
    body: {
      styles: "s".repeat(500000),
      templates: { card: "t".repeat(300000) },
      data: [{ id: "m1", za: { track: "z".repeat(120000) }, extra: { content: "保留的知乎关注动态" } }],
    },
  }));
  const zhihuDrain = JSON.parse((await callBridge(makeControlCtx(zhihuStorage, { BRIDGE_TOKEN: token }, {
    url: "https://bridge.seeko.internal/v1/drain?limit=10", token,
  }))).body);
  assert.equal(zhihuDrain.entries.length, 2);
  assert.equal(zhihuDrain.droppedCount, 0);
  const prunedMoments = JSON.parse(zhihuDrain.entries[1].response.content.text);
  assert.equal(prunedMoments.styles, undefined);
  assert.equal(prunedMoments.templates, undefined);
  assert.equal(prunedMoments.data[0].za, undefined);
  assert.equal(prunedMoments.data[0].extra.content, "保留的知乎关注动态");

  // 13. Universal v2 rule-driven capture: binary (base64), SSE text, form-urlencoded POST, pathTemplate & User-Agent
  const v2Storage = createMockStorage();
  const v2Endpoints = [
    { host: "mapi.dianping.com", method: "GET", path: "/mapi/meishisearchshop.bin", statuses: [200], responseMode: "binary" },
    { host: "m.ctrip.com", method: "POST", path: "/restapi/soa2/27015/FlightListSearchSSE", statuses: [200], responseMode: "text" },
    { host: "edith.xiaohongshu.com", method: "POST", path: "/api/sns/v1/note/like", statuses: [200] },
    { host: "api.zhihu.com", method: "GET", pathTemplate: "/questions/{questionID}/feeds", statuses: [200] },
  ];
  const v2Env = { BRIDGE_TOKEN: token, ENDPOINTS_JSON: JSON.stringify(v2Endpoints) };

  // Binary payload (e.g. Dianping AES+Gzip+NVObject .bin)
  const sampleBytes = new Uint8Array([0x27, 0xcf, 0xd1, 0x03, 0xe5, 0xb1, 0x62, 0xf8]);
  await callBridge({
    env: v2Env,
    storage: v2Storage,
    request: { method: "GET", url: "https://mapi.dianping.com/mapi/meishisearchshop.bin?cityid=7&token=SECRET", headers: makeHeaders({ "User-Agent": "DPScope/11.0" }) },
    response: { status: 200, headers: makeHeaders({ "Content-Type": "application/binary;charset=UTF-8" }), async bytes() { return sampleBytes; } },
  });

  // SSE text payload (e.g. Ctrip FlightListSearchSSE)
  const sseBody = 'data:{"itineraryList":[{"flight":"NH814"}]}\n\ndata:{"done":true}\n\n';
  await callBridge({
    env: v2Env,
    storage: v2Storage,
    request: { method: "POST", url: "https://m.ctrip.com/restapi/soa2/27015/FlightListSearchSSE", headers: makeHeaders({ "Content-Type": "application/json" }), async text() { return '{"q":1}'; } },
    response: { status: 200, headers: makeHeaders({ "Content-Type": "text/event-stream; charset=UTF-8" }), async text() { return sseBody; } },
  });

  // Form-urlencoded POST body with sensitive param stripped (e.g. Xiaohongshu note/like)
  await callBridge(makeResponseCtx(v2Storage, v2Env, {
    method: "POST",
    url: "https://edith.xiaohongshu.com/api/sns/v1/note/like",
    reqContentType: "application/x-www-form-urlencoded; charset=utf-8",
    reqBody: "oid=discovery.6b113b6a&token=LEAKED&sign=LEAKED2&extra=ok",
    body: { code: 0, success: true },
  }));

  // pathTemplate exact segment match (must match /questions/123/feeds, ignore /questions/ai-message)
  await callBridge(makeResponseCtx(v2Storage, v2Env, {
    url: "https://api.zhihu.com/questions/ai-message",
    body: { ignored: true },
  }));
  await callBridge(makeResponseCtx(v2Storage, v2Env, {
    url: "https://api.zhihu.com/questions/12345/feeds",
    body: { data: [{ id: "a1" }] },
  }));

  const v2Drain = JSON.parse((await callBridge(makeControlCtx(v2Storage, v2Env, {
    url: "https://bridge.seeko.internal/v1/drain?limit=10", token,
  }))).body);
  assert.equal(v2Drain.entries.length, 4, "binary + SSE + form-POST + pathTemplate should all be captured");
  // Check binary base64 round-trip & UA header
  assert.equal(v2Drain.entries[0].response.content.encoding, "base64");
  assert.equal(v2Drain.entries[0].response.content.mimeType, "application/binary");
  assert.deepEqual(Array.from(Buffer.from(v2Drain.entries[0].response.content.text, "base64")), Array.from(sampleBytes));
  assert.equal(v2Drain.entries[0].request.headers?.[0]?.value, "DPScope/11.0");
  assert.ok(!v2Drain.entries[0].request.url.includes("SECRET"));
  // Check SSE text preserved verbatim
  assert.equal(v2Drain.entries[1].response.content.mimeType, "text/event-stream");
  assert.equal(v2Drain.entries[1].response.content.text, sseBody);
  // Check form-urlencoded postData sanitized
  assert.equal(v2Drain.entries[2].request.postData?.mimeType, "application/x-www-form-urlencoded");
  assert.equal(v2Drain.entries[2].request.postData?.text, "oid=discovery.6b113b6a&extra=ok");
  // Check pathTemplate matched only /questions/12345/feeds
  assert.ok(v2Drain.entries[3].request.url.endsWith("/questions/12345/feeds"));

  // 14. JSON POST body recursive sanitization + gRPC binary POST request body capture
  const v3Storage = createMockStorage();
  const v3Env = {
    BRIDGE_TOKEN: token,
    ENDPOINTS_JSON: JSON.stringify([
      { host: "m.ctrip.com", method: "POST", path: "/restapi/soa2/31454/fetchHotelInfoList", statuses: [200], responseMode: "json" },
      { host: "grpc.biliapi.net", method: "POST", path: "/bilibili.main.community.reply.v1.Reply/MainList", statuses: [200], responseMode: "binary" },
    ]),
  };
  await callBridge(makeResponseCtx(v3Storage, v3Env, {
    method: "POST",
    url: "https://m.ctrip.com/restapi/soa2/31454/fetchHotelInfoList",
    reqContentType: "application/json; charset=utf-8",
    reqBody: JSON.stringify({
      head: { cid: "123", auth: "LEAKED_AUTH", sauth: "LEAKED_SAUTH", ctok: "LEAKED_CTOK", sid: "LEAKED_SID" },
      searchInfo: { destinationInfo: { cityName: "深圳", destinationName: "深圳前海" } },
    }),
    body: { data: { hotelList: [{ hotelId: "1" }] } },
  }));
  const grpcReqBytes = new Uint8Array([0x00, 0x00, 0x00, 0x00, 0x03, 0x08, 0x96, 0x01]);
  const grpcResBytes = new Uint8Array([0x00, 0x00, 0x00, 0x00, 0x02, 0x08, 0x01]);
  await callBridge({
    storage: v3Storage,
    env: v3Env,
    request: {
      method: "POST",
      url: "https://grpc.biliapi.net/bilibili.main.community.reply.v1.Reply/MainList",
      headers: makeHeaders({ "Content-Type": "application/grpc" }),
      async bytes() { return grpcReqBytes; },
    },
    response: {
      status: 200,
      headers: makeHeaders({ "Content-Type": "application/grpc" }),
      async bytes() { return grpcResBytes; },
    },
  });
  const v3Drain = JSON.parse((await callBridge(makeControlCtx(v3Storage, v3Env, {
    url: "https://bridge.seeko.internal/v1/drain?limit=10", token,
  }))).body);
  assert.equal(v3Drain.entries.length, 2, "JSON POST + gRPC POST should both be captured");
  const parsedSanitizedReq = JSON.parse(v3Drain.entries[0].request.postData.text);
  assert.equal(parsedSanitizedReq.head.cid, "123");
  assert.equal(parsedSanitizedReq.head.auth, undefined);
  assert.equal(parsedSanitizedReq.head.sauth, undefined);
  assert.equal(parsedSanitizedReq.head.ctok, undefined);
  assert.equal(parsedSanitizedReq.head.sid, undefined);
  assert.equal(parsedSanitizedReq.searchInfo.destinationInfo.cityName, "深圳");
  assert.equal(v3Drain.entries[1].request.postData?.mimeType, "application/grpc");
  assert.equal(v3Drain.entries[1].request.postData?.encoding, "base64");
  assert.deepEqual(
    Array.from(Buffer.from(v3Drain.entries[1].request.postData.text, "base64")),
    Array.from(grpcReqBytes),
  );

  // 15. P0-07 queryEquals filtering + P1-09 segment-aware sanitization, depth>24 fail-closed & SSE framing
  const v4Storage = createMockStorage();
  const v4Env = {
    BRIDGE_TOKEN: token,
    MAX_ENTRY_BYTES: "16384",
    ENDPOINTS_JSON: JSON.stringify([
      { host: "api.m.jd.com", method: "POST", path: "/client.action", queryEquals: { functionId: "uniformRecommend9c" }, statuses: [200], responseMode: "json" },
      { host: "m.example.com", method: "POST", path: "/sse", statuses: [200], responseMode: "text" },
    ]),
  };
  // Wrong functionId must be ignored
  await callBridge(makeResponseCtx(v4Storage, v4Env, {
    method: "POST",
    url: "https://api.m.jd.com/client.action?functionId=basicConfig",
    body: { data: { noisy: true } },
  }));
  // Build nested object deeper than 24 containing a credential
  let deepObj = { token: "DEEP_SECRET", safe: 1 };
  for (let i = 0; i < 27; i += 1) deepObj = { wrap: deepObj };
  await callBridge(makeResponseCtx(v4Storage, v4Env, {
    method: "POST",
    url: "https://api.m.jd.com/client.action?functionId=uniformRecommend9c&goodsId=1001&author=alice&feedId=f9&ticketType=vip&sid=DROPME",
    reqContentType: "application/json",
    reqBody: JSON.stringify({
      goodsId: "1001",
      author: "alice",
      feedId: "f9",
      ticketType: "vip",
      keyword: "咖啡",
      sid: "DROPME",
      auth: "DROPME2",
      api_key: "DROPME3",
      deep: deepObj,
    }),
    body: { wareInfoList: [{ wareId: "1001", wname: "咖啡豆" }] },
  }));
  // Multi-block SSE with \r endings that must split cleanly <= maxEntryBytes (never +2)
  const sseChunkA = "event: result\rdata: {\"id\":1,\"text\":\"" + "a".repeat(10000) + "\"}\r\r";
  const sseChunkB = "event: result\rdata: {\"id\":2,\"text\":\"" + "b".repeat(10000) + "\"}\r\r";
  await callBridge({
    storage: v4Storage,
    env: v4Env,
    request: { method: "POST", url: "https://m.example.com/sse", headers: makeHeaders({}) },
    response: {
      status: 200,
      headers: makeHeaders({ "Content-Type": "text/event-stream" }),
      async text() { return sseChunkA + sseChunkB; },
    },
  });
  const v4Drain = JSON.parse((await callBridge(makeControlCtx(v4Storage, v4Env, {
    url: "https://bridge.seeko.internal/v1/drain?limit=10", token,
  }))).body);
  assert.equal(v4Drain.entries.length, 3, "Only matching functionId + 2 split SSE chunks should be enqueued");
  const jdReqUrl = v4Drain.entries[0].request.url;
  assert.ok(jdReqUrl.includes("goodsId=1001") && jdReqUrl.includes("author=alice") && jdReqUrl.includes("feedId=f9") && jdReqUrl.includes("ticketType=vip"));
  assert.ok(!jdReqUrl.includes("DROPME"));
  const jdReqJson = JSON.parse(v4Drain.entries[0].request.postData.text);
  assert.equal(jdReqJson.goodsId, "1001");
  assert.equal(jdReqJson.author, "alice");
  assert.equal(jdReqJson.feedId, "f9");
  assert.equal(jdReqJson.ticketType, "vip");
  assert.equal(jdReqJson.keyword, "咖啡");
  assert.equal(jdReqJson.sid, undefined);
  assert.equal(jdReqJson.auth, undefined);
  assert.equal(jdReqJson.api_key, undefined);
  assert.ok(!v4Drain.entries[0].request.postData.text.includes("DEEP_SECRET"), "Objects nested past depth 24 must fail closed");
  for (const sseEntry of v4Drain.entries.slice(1)) {
    assert.ok(Buffer.byteLength(sseEntry.response.content.text, "utf8") <= 16384, "SSE partition must not exceed maxEntryBytes");
    assert.ok(!sseEntry.response.content.text.includes("\r"), "CR line endings must be normalized");
    assert.ok(sseEntry.response.content.text.includes("event: result\ndata: "), "event: and data: must stay paired in one block");
  }

  // 15. Trailing-slash tolerant exact path matching + Taobao-style SSE without "sse" in path or event-stream MIME
  const mtopStorage = createMockStorage();
  const mtopEnv = {
    BRIDGE_TOKEN: token,
    MAX_ENTRY_BYTES: "16384",
    ENDPOINTS_JSON: JSON.stringify([
      { host: "trade-acs.m.taobao.com", method: "POST", path: "/gw/mtop.taobao.detail.data.get/1.0/", statuses: [200], responseMode: "text" },
      { host: "acs.m.goofish.com", method: "POST", path: "/gw/mtop.taobao.idle.awesome.detail.unit/1.0", statuses: [200] },
    ]),
  };
  const tbSseA = "data:{\"api\":\"mtop.taobao.detail.data.get\",\"data\":{\"item\":{\"itemId\":\"1\"},\"pad\":\"" + "x".repeat(9000) + "\"}}\n\n";
  const tbSseB = "data:{\"api\":\"mtop.taobao.detail.data.get\",\"data\":{\"item\":{\"itemId\":\"2\"},\"pad\":\"" + "y".repeat(9000) + "\"}}\n\n";
  await callBridge({
    storage: mtopStorage,
    env: mtopEnv,
    // Request omits trailing slash while rule has trailing slash; content-type is plain text (not event-stream)
    request: { method: "POST", url: "https://trade-acs.m.taobao.com/gw/mtop.taobao.detail.data.get/1.0", headers: makeHeaders({}) },
    response: {
      status: 200,
      headers: makeHeaders({ "Content-Type": "text/plain; charset=utf-8", "Content-Length": String(Buffer.byteLength(tbSseA + tbSseB, "utf8")) }),
      async text() { return tbSseA + tbSseB; },
    },
  });
  await callBridge(makeResponseCtx(mtopStorage, mtopEnv, {
    // Request includes trailing slash while rule omits trailing slash
    method: "POST",
    url: "https://acs.m.goofish.com/gw/mtop.taobao.idle.awesome.detail.unit/1.0/",
    body: { data: { flowData: { body: { sections: [] } } } },
  }));
  // Extra path segment must NOT falsely match
  await callBridge(makeResponseCtx(mtopStorage, mtopEnv, {
    method: "POST",
    url: "https://acs.m.goofish.com/gw/mtop.taobao.idle.awesome.detail.unit/1.0/extra",
    body: { data: { ignored: true } },
  }));
  const mtopDrain = JSON.parse((await callBridge(makeControlCtx(mtopStorage, mtopEnv, {
    url: "https://bridge.seeko.internal/v1/drain?limit=10", token,
  }))).body);
  assert.equal(mtopDrain.entries.length, 3, "Expected 2 split Taobao SSE chunks + 1 Xianyu JSON entry (extra segment excluded)");
  assert.ok(mtopDrain.entries[0].response.content.text.includes("\"itemId\":\"1\""));
  assert.ok(mtopDrain.entries[1].response.content.text.includes("\"itemId\":\"2\""));
  assert.ok(mtopDrain.entries[2].request.url.includes("mtop.taobao.idle.awesome.detail.unit/1.0/"));

  // Dynamic `/v1/config` hot-push + `MODULE_HOSTS` diff detection
  const dynStorage = createMockStorage();
  const dynEnv = {
    BRIDGE_TOKEN: token,
    MODULE_HOSTS: JSON.stringify(["mp.weixin.qq.com", "api.m.jd.com", "*.m.goofish.com"]),
  };
  const preStatus = JSON.parse((await callBridge(makeControlCtx(dynStorage, dynEnv, {
    url: "https://bridge.seeko.internal/v1/status", token,
  }))).body);
  assert.equal(preStatus.supportsDynamicConfig, true);
  assert.deepEqual(preStatus.moduleHosts, ["*.m.goofish.com", "api.m.jd.com", "mp.weixin.qq.com"]);
  assert.equal(preStatus.dynamicConfigVersion, null);

  // Push new endpoints including one covered by wildcard (`acs.m.goofish.com`), one exact (`mp.weixin.qq.com`), and one missing (`api.douban.com`)
  const pushResp = await callBridge(makeControlCtx(dynStorage, dynEnv, {
    method: "POST",
    url: "https://bridge.seeko.internal/v1/config",
    token,
    body: {
      configVersion: "cfg-v20261210",
      endpoints: [
        { host: "mp.weixin.qq.com", method: "POST", path: "/mp/getainfo", statuses: [200] },
        { host: "acs.m.goofish.com", method: "POST", path: "/gw/mtop.test/1.0/", statuses: [200] },
        { host: "api.douban.com", method: "GET", path: "/v2/movie", statuses: [200] },
      ],
    },
  }));
  assert.equal(pushResp.status, 200);
  const pushBody = JSON.parse(pushResp.body);
  assert.equal(pushBody.appliedEndpoints, 3);
  assert.equal(pushBody.configVersion, "cfg-v20261210");
  assert.deepEqual(pushBody.missingHosts, ["api.douban.com"]);

  const postStatus = JSON.parse((await callBridge(makeControlCtx(dynStorage, dynEnv, {
    url: "https://bridge.seeko.internal/v1/status", token,
  }))).body);
  assert.equal(postStatus.endpointCount, 3);
  assert.equal(postStatus.dynamicConfigVersion, "cfg-v20261210");

  // Newly pushed `/mp/getainfo` is captured immediately; non-whitelisted `/mp/jsmonitor` is ignored
  await callBridge(makeResponseCtx(dynStorage, dynEnv, {
    method: "POST",
    url: "https://mp.weixin.qq.com/mp/getainfo?fasttmplajax=1",
    body: { ainfos: [{ title: "测试文章" }] },
  }));
  await callBridge(makeResponseCtx(dynStorage, dynEnv, {
    method: "POST",
    url: "https://mp.weixin.qq.com/mp/jsmonitor?idkey=1",
    body: { ret: 0 },
  }));
  const dynDrain = JSON.parse((await callBridge(makeControlCtx(dynStorage, dynEnv, {
    url: "https://bridge.seeko.internal/v1/drain?limit=10", token,
  }))).body);
  assert.equal(dynDrain.entries.length, 1);
  assert.ok(dynDrain.entries[0].request.url.includes("/mp/getainfo"));

  // Empty endpoints array cleanly pauses capture without falling back to DEFAULT_ENDPOINTS
  const pauseResp = await callBridge(makeControlCtx(dynStorage, dynEnv, {
    method: "POST",
    url: "https://bridge.seeko.internal/v1/config",
    token,
    body: { configVersion: "cfg-empty", endpoints: [] },
  }));
  assert.equal(pauseResp.status, 200);
  await callBridge(makeResponseCtx(dynStorage, dynEnv, {
    method: "GET",
    url: "https://rec.xiaohongshu.com/api/sns/v6/homefeed",
    body: { data: { items: [] } },
  }));
  const afterPause = JSON.parse((await callBridge(makeControlCtx(dynStorage, dynEnv, {
    url: "https://bridge.seeko.internal/v1/status", token,
  }))).body);
  assert.equal(afterPause.endpointCount, 0);
  assert.equal(afterPause.queuedCount, 1, "Paused dynamic config must not buffer default XHS endpoint");

  // Invalid config payload fails closed with 400
  const badPush = await callBridge(makeControlCtx(dynStorage, dynEnv, {
    method: "POST",
    url: "https://bridge.seeko.internal/v1/config",
    token,
    body: { endpoints: [{ host: "bridge.seeko.internal", path: "/v1/status" }] },
  }));
  assert.equal(badPush.status, 400);

  // Corrupted storage.getJSON value must degrade cleanly instead of throwing SyntaxError capture_error
  const corruptStorage = createMockStorage();
  corruptStorage.set("seeko_bridge_dynamic_config_v1", "{truncated-json");
  await callBridge(makeResponseCtx(corruptStorage, env, {
    url: "https://edith.xiaohongshu.com/api/sns/v5/note/comment/list?note_id=corrupt1",
    body: { data: { comments: [{ id: "c1", content: "hello" }] } },
  }));
  const afterCorrupt = JSON.parse((await callBridge(makeControlCtx(corruptStorage, env, {
    url: "https://bridge.seeko.internal/v1/status", token,
  }))).body);
  assert.equal(afterCorrupt.rejectedCount, 0, "Corrupt storage.getJSON must not emit capture_error SyntaxError");
  assert.equal(afterCorrupt.queuedCount, 1, "Fallback to static endpoints must still capture comment list");

  console.log("ALL_EGERN_BRIDGE_JS_TESTS_PASSED");
}

async function mappingFixture() {
  const storage = createMockStorage(), token = "mapping-fixture-token", env = { BRIDGE_TOKEN: token };
  for (const prefix of ["c", "r"]) {
    const parent = (prefix === "c" ? "n" : "p").repeat(250);
    const comments = Array.from({ length: 40 }, (_, i) => ({
      id: prefix + String(i).padStart(3, "0") + "i".repeat(496),
      content: String(i).padStart(4, "0") + "x".repeat(5196),
      ...(prefix === "c" ? { note_id: parent } : { target_comment: { id: parent } }),
    }));
    const path = prefix === "c" ? `/api/sns/v5/note/comment/list?note_id=${parent}`
      : `/api/sns/v3/note/comment/sub_comments?comment_id=${parent}`;
    await callBridge(makeResponseCtx(storage, env, { url: "https://edith.xiaohongshu.com" + path, body: { data: { comments } } }));
  }
  const mediaComments = Array.from({ length: 2 }, (_, i) => ({ id: `media${i}`, content: "M".repeat(100000),
    pictures: Array.from({ length: 32 }, (_, j) => ({ url: "https://sns-img.xhscdn.com/" + String(j).padStart(3, "0") + "i".repeat(497) })),
  }));
  await callBridge(makeResponseCtx(storage, env, {
    url: "https://edith.xiaohongshu.com/api/sns/v5/note/comment/list?note_id=" + "m".repeat(250), body: { data: { comments: mediaComments } },
  }));
  const escapedComments = Array.from({ length: 2 }, (_, i) => ({ id: `escaped-media${i}`, content: "Q".repeat(70000),
    pictures: Array.from({ length: 32 }, (_, j) => ({ url: "https://sns-img.xhscdn.com/" + String(j).padStart(3, "0") + '"'.repeat(497) })),
  }));
  await callBridge(makeResponseCtx(storage, env, {
    url: "https://edith.xiaohongshu.com/api/sns/v5/note/comment/list?note_id=" + "e".repeat(250), body: { data: { comments: escapedComments } },
  }));
  const page = JSON.parse((await callBridge(makeControlCtx(storage, env, {
    url: "https://bridge.seeko.internal/v1/drain?limit=100", token,
  }))).body);
  assert.equal(page.droppedCount, 0);
  process.stdout.write(JSON.stringify({ log: { entries: page.entries } }));
}

(process.argv.includes("--mapping-fixture") ? mappingFixture() : runTests()).catch((err) => {
  console.error(err);
  process.exit(1);
});
