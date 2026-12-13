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
      { host: "grpc.biliapi.net", method: "POST", path: "/bilibili.main.community.reply.v1.Reply/MainList", statuses: [200], responseMode: "binary", allowedRequestProtobufFields: [1] },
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

  // 16. Minimum-projection request filtering before Egern storage (protobuf/gRPC allowlist + JSON/form field allowlist)
  const protoStorage = createMockStorage();
  const protoEndpoints = [
    {
      host: "grpc.biliapi.net",
      method: "POST",
      path: "/bilibili.subtitle.Subtitle/SubtitleView",
      statuses: [200],
      responseMode: "binary",
      allowedRequestProtobufFields: [1, 2],
    },
    {
      host: "grpc.biliapi.net",
      method: "POST",
      path: "/bilibili.app.interface.v1.History/CursorV2",
      statuses: [200],
      responseMode: "binary",
    },
    {
      host: "api.bilibili.com",
      method: "POST",
      path: "/x/community/cosmo/interface/simple_action",
      statuses: [200],
      allowedRequestFields: ["action", "entity.type.biz", "entity.object_id_str"],
    },
    {
      host: "api.bilibili.com",
      method: "POST",
      path: "/x/v2/reply/action",
      statuses: [200],
      allowedRequestFields: ["rpid", "oid", "type", "action"],
    },
  ];
  const protoEnv = { BRIDGE_TOKEN: token, ENDPOINTS_JSON: JSON.stringify(protoEndpoints) };
  // Minimal gRPC frame with field 1 = 123 (0x08 0x7b), field 2 = 45 (0x10 0x2d), field 4 = "SECRET_GRPC" (0x22 0x0b ...)
  const secretStr = Buffer.from("SECRET_GRPC", "utf8");
  const pbPayload = Buffer.concat([Buffer.from([0x08, 0x7b, 0x10, 0x2d, 0x22, secretStr.length]), secretStr]);
  const grpcReq = Buffer.concat([Buffer.from([0, 0, 0, 0, pbPayload.length]), pbPayload]);
  const grpcRespBytes = Buffer.from([0, 0, 0, 0, 2, 0x08, 0x01]);

  // 16a: Allowlisted gRPC endpoint keeps ONLY fields [1, 2] and strips field 4 before storage
  await callBridge({
    storage: protoStorage,
    env: protoEnv,
    request: {
      method: "POST",
      url: "https://grpc.biliapi.net/bilibili.subtitle.Subtitle/SubtitleView",
      headers: makeHeaders({ "Content-Type": "application/grpc" }),
      async bytes() { return new Uint8Array(grpcReq); },
    },
    response: {
      status: 200,
      headers: makeHeaders({ "Content-Type": "application/grpc" }),
      async bytes() { return new Uint8Array(grpcRespBytes); },
    },
  });
  // 16b: Unallowlisted gRPC endpoint omits postData completely
  await callBridge({
    storage: protoStorage,
    env: protoEnv,
    request: {
      method: "POST",
      url: "https://grpc.biliapi.net/bilibili.app.interface.v1.History/CursorV2",
      headers: makeHeaders({ "Content-Type": "application/grpc" }),
      async bytes() { return new Uint8Array(grpcReq); },
    },
    response: {
      status: 200,
      headers: makeHeaders({ "Content-Type": "application/grpc" }),
      async bytes() { return new Uint8Array(grpcRespBytes); },
    },
  });
  // 16c: Allowlisted JSON endpoint drops unrelated private fields before storage
  await callBridge(makeResponseCtx(protoStorage, protoEnv, {
    method: "POST",
    url: "https://api.bilibili.com/x/community/cosmo/interface/simple_action",
    reqContentType: "application/json",
    reqBody: JSON.stringify({
      action: 1,
      private_device_fp: "UNRELATED_PRIVATE_JSON",
      entity: { type: { biz: 3, extra: "DROP_ME" }, object_id_str: "1021972036", note: "PRIVATE_NOTE" },
    }),
    body: { code: 0 },
  }));
  // 16d: Allowlisted form endpoint drops unrelated private fields before storage
  await callBridge(makeResponseCtx(protoStorage, protoEnv, {
    method: "POST",
    url: "https://api.bilibili.com/x/v2/reply/action",
    reqContentType: "application/x-www-form-urlencoded",
    reqBody: "rpid=999&oid=123&type=1&action=1&private_fp=UNRELATED_PRIVATE_FORM&access_key=SECRET_AK",
    body: { code: 0 },
  }));

  const protoDrain = JSON.parse((await callBridge(makeControlCtx(protoStorage, protoEnv, {
    url: "https://bridge.seeko.internal/v1/drain?limit=10", token,
  }))).body);
  assert.equal(protoDrain.entries.length, 4);
  const rawStorageDump = JSON.stringify([...protoStorage._map.values()]);
  assert.ok(!rawStorageDump.includes("SECRET_GRPC"), "Non-allowlisted protobuf fields must never enter Egern storage");
  assert.ok(!rawStorageDump.includes("UNRELATED_PRIVATE_JSON"), "Non-allowlisted JSON fields must never enter Egern storage");
  assert.ok(!rawStorageDump.includes("UNRELATED_PRIVATE_FORM"), "Non-allowlisted form fields must never enter Egern storage");
  assert.ok(!rawStorageDump.includes("PRIVATE_NOTE"), "Non-allowlisted nested JSON fields must never enter Egern storage");
  const expectedFilteredGRPC = Buffer.from([0, 0, 0, 0, 4, 0x08, 0x7b, 0x10, 0x2d]).toString("base64");
  assert.equal(protoDrain.entries[0].request.postData?.text, expectedFilteredGRPC);
  assert.equal(protoDrain.entries[1].request.postData, undefined, "Unallowlisted gRPC route must omit postData");
  assert.deepEqual(JSON.parse(protoDrain.entries[2].request.postData.text), {
    action: 1,
    entity: { type: { biz: 3 }, object_id_str: "1021972036" },
  });
  assert.equal(protoDrain.entries[3].request.postData.text, "rpid=999&oid=123&type=1&action=1");

  // 16e: Invalid allowlist in POST /v1/config fails closed with 400 (never drops allowlist to widen capture)
  const badAllowlistPush = await callBridge(makeControlCtx(protoStorage, protoEnv, {
    method: "POST",
    url: "https://bridge.seeko.internal/v1/config",
    token,
    body: {
      endpoints: [{
        host: "api.bilibili.com",
        method: "POST",
        path: "/x/v2/reply/action",
        statuses: [200],
        allowedRequestFields: ["__proto__"],
      }],
    },
  }));
  assert.equal(badAllowlistPush.status, 400);

  // 16f: Static empty allowedRequestFields omits postData (fail-closed) & out-of-range protobuf tag (>5 bytes) is rejected
  const failClosedStorage = createMockStorage();
  const failClosedEnv = {
    BRIDGE_TOKEN: token,
    ENDPOINTS_JSON: JSON.stringify([
      { host: "api.bilibili.com", method: "POST", path: "/x/v2/reply/action", statuses: [200], allowedRequestFields: [] },
      { host: "grpc.biliapi.net", method: "POST", path: "/bilibili.subtitle.Subtitle/SubtitleView", statuses: [200], responseMode: "binary", allowedRequestProtobufFields: [1] },
    ]),
  };
  await callBridge(makeResponseCtx(failClosedStorage, failClosedEnv, {
    method: "POST",
    url: "https://api.bilibili.com/x/v2/reply/action",
    reqContentType: "application/x-www-form-urlencoded",
    reqBody: "rpid=999&private=LEAK",
    body: { code: 0 },
  }));
  // 6-byte out-of-range tag varint (0x88 0x80 0x80 0x80 0x80 0x01) followed by scalar 1
  const badTagPayload = Buffer.from([0x88, 0x80, 0x80, 0x80, 0x80, 0x01, 0x01]);
  const badTagGRPC = Buffer.concat([Buffer.from([0, 0, 0, 0, badTagPayload.length]), badTagPayload]);
  await callBridge({
    storage: failClosedStorage,
    env: failClosedEnv,
    request: {
      method: "POST",
      url: "https://grpc.biliapi.net/bilibili.subtitle.Subtitle/SubtitleView",
      headers: makeHeaders({ "Content-Type": "application/grpc" }),
      async bytes() { return new Uint8Array(badTagGRPC); },
    },
    response: {
      status: 200,
      headers: makeHeaders({ "Content-Type": "application/grpc" }),
      async bytes() { return new Uint8Array(grpcRespBytes); },
    },
  });
  const fcDrain = JSON.parse((await callBridge(makeControlCtx(failClosedStorage, failClosedEnv, {
    url: "https://bridge.seeko.internal/v1/drain?limit=10", token,
  }))).body);
  assert.equal(fcDrain.entries.length, 2);
  assert.equal(fcDrain.entries[0].request.postData, undefined, "Empty allowedRequestFields must omit postData instead of falling back");
  assert.equal(fcDrain.entries[1].request.postData, undefined, "Out-of-range protobuf tag varint must fail closed");

  // 16g: Malformed gzip & >16 KiB gzip-bomb gRPC requests fail closed with zero unhandled rejections
  let unhandledCount = 0;
  const onUnhandled = () => { unhandledCount += 1; };
  process.on("unhandledRejection", onUnhandled);
  try {
    const gzFailStorage = createMockStorage();
    const { gzipSync } = await import("node:zlib");
    const badGzip = Buffer.from(gzipSync(Buffer.from([0x08, 0x01])));
    badGzip[badGzip.length - 5] ^= 0xff;
    const badGzipFrame = Buffer.concat([Buffer.from([1, 0, 0, (badGzip.length >> 8) & 0xff, badGzip.length & 0xff]), badGzip]);
    const bigGzip = gzipSync(Buffer.alloc(24_000, 0x41));
    const bigGzipFrame = Buffer.concat([Buffer.from([1, 0, 0, (bigGzip.length >> 8) & 0xff, bigGzip.length & 0xff]), bigGzip]);
    for (const frame of [badGzipFrame, bigGzipFrame]) {
      await callBridge({
        storage: gzFailStorage,
        env: failClosedEnv,
        request: {
          method: "POST",
          url: "https://grpc.biliapi.net/bilibili.subtitle.Subtitle/SubtitleView",
          headers: makeHeaders({ "Content-Type": "application/grpc" }),
          async bytes() { return new Uint8Array(frame); },
        },
        response: {
          status: 200,
          headers: makeHeaders({ "Content-Type": "application/grpc" }),
          async bytes() { return new Uint8Array(grpcRespBytes); },
        },
      });
    }
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(unhandledCount, 0, "Malformed/oversized gzip gRPC requests must not emit unhandledRejection");
    const gzFailDrain = JSON.parse((await callBridge(makeControlCtx(gzFailStorage, failClosedEnv, {
      url: "https://bridge.seeko.internal/v1/drain?limit=10", token,
    }))).body);
    assert.equal(gzFailDrain.entries.length, 2);
    assert.equal(gzFailDrain.entries[0].request.postData, undefined, "Corrupt gzip gRPC request must fail closed");
    assert.equal(gzFailDrain.entries[1].request.postData, undefined, "Oversized gzip gRPC request must fail closed");
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }

  // 16h: Allowlisted protobuf field carrying length-delimited opaque bytes (wireType 2) fails closed
  const wireTypeStorage = createMockStorage();
  const opaqueWire2 = Buffer.from([0x0a, 0x06, 0x53, 0x45, 0x43, 0x52, 0x45, 0x54]); // field 1, wireType 2, "SECRET"
  const opaqueWire2GRPC = Buffer.concat([Buffer.from([0, 0, 0, 0, opaqueWire2.length]), opaqueWire2]);
  await callBridge({
    storage: wireTypeStorage,
    env: failClosedEnv,
    request: {
      method: "POST",
      url: "https://grpc.biliapi.net/bilibili.subtitle.Subtitle/SubtitleView",
      headers: makeHeaders({ "Content-Type": "application/grpc" }),
      async bytes() { return new Uint8Array(opaqueWire2GRPC); },
    },
    response: {
      status: 200,
      headers: makeHeaders({ "Content-Type": "application/grpc" }),
      async bytes() { return new Uint8Array(grpcRespBytes); },
    },
  });
  const wtDrain = JSON.parse((await callBridge(makeControlCtx(wireTypeStorage, failClosedEnv, {
    url: "https://bridge.seeko.internal/v1/drain?limit=10", token,
  }))).body);
  assert.equal(wtDrain.entries.length, 1);
  assert.equal(wtDrain.entries[0].request.postData, undefined, "Length-delimited wireType 2 on allowlisted protobuf ID field must fail closed");

  // 16i: Dynamic /v1/config rejects non-integer protobuf allowlist values (e.g. boolean `true` or string `"1"`)
  const boolProtoPush = await callBridge(makeControlCtx(dynStorage, dynEnv, {
    method: "POST",
    url: "https://bridge.seeko.internal/v1/config",
    token,
    body: {
      configVersion: "cfg-bad-bool-proto",
      endpoints: [{
        host: "grpc.biliapi.net",
        method: "POST",
        path: "/bilibili.subtitle.Subtitle/SubtitleView",
        statuses: [200],
        responseMode: "binary",
        allowedRequestProtobufFields: [true],
      }],
    },
  }));
  assert.equal(boolProtoPush.status, 400, "Boolean `true` must not coerce to protobuf field 1");

  // 16j: Overlapping broad + specific endpoints resolve request allowlists regardless of rule order
  const overlapStorage = createMockStorage();
  const overlapEnv = {
    BRIDGE_TOKEN: token,
    ENDPOINTS_JSON: JSON.stringify([
      // Broad rule FIRST (no allowlists)
      { host: "api.overlap.test", method: "POST", pathPrefix: "/v1/", statuses: [200], responseMode: "json" },
      // Specific rule SECOND (strict JSON field allowlist)
      { host: "api.overlap.test", method: "POST", path: "/v1/action", statuses: [200], responseMode: "json", allowedRequestFields: ["target_id"] },
      // Broad binary rule FIRST (no protobuf allowlist)
      { host: "grpc.overlap.test", method: "POST", pathPrefix: "/svc/", statuses: [200], responseMode: "binary" },
      // Specific binary rule SECOND (authorizes field 1)
      { host: "grpc.overlap.test", method: "POST", path: "/svc/Sub", statuses: [200], responseMode: "binary", allowedRequestProtobufFields: [1] },
    ]),
  };
  await callBridge(makeResponseCtx(overlapStorage, overlapEnv, {
    method: "POST",
    url: "https://api.overlap.test/v1/action",
    reqContentType: "application/json",
    reqBody: JSON.stringify({ target_id: "T99", unrelated_private: "DROP_ME" }),
    body: { ok: true },
  }));
  const validVarint1 = Buffer.from([0, 0, 0, 0, 2, 0x08, 0x2a]);
  await callBridge({
    storage: overlapStorage,
    env: overlapEnv,
    request: {
      method: "POST",
      url: "https://grpc.overlap.test/svc/Sub",
      headers: makeHeaders({ "Content-Type": "application/grpc" }),
      async bytes() { return new Uint8Array(validVarint1); },
    },
    response: {
      status: 200,
      headers: makeHeaders({ "Content-Type": "application/grpc" }),
      async bytes() { return new Uint8Array(grpcRespBytes); },
    },
  });
  const overlapDrain = JSON.parse((await callBridge(makeControlCtx(overlapStorage, overlapEnv, {
    url: "https://bridge.seeko.internal/v1/drain?limit=10", token,
  }))).body);
  assert.equal(overlapDrain.entries.length, 2);
  const overlapJSON = JSON.parse(overlapDrain.entries[0].request.postData.text);
  assert.equal(overlapJSON.target_id, "T99");
  assert.equal(overlapJSON.unrelated_private, undefined, "Specific rule allowlist must win over earlier broad rule");
  assert.deepEqual(
    Array.from(Buffer.from(overlapDrain.entries[1].request.postData.text, "base64")),
    Array.from(validVarint1),
    "Specific protobuf allowlist must still apply when preceded by broader binary rule"
  );

  // 19. Surface enforcement before buffering (`allowedSurfaces`) + privacy-preserving `_surface` hint (R01-C-02 / Codex R2 P1)
  const surfStorage = createMockStorage();
  const surfEnv = {
    BRIDGE_TOKEN: token,
    ENDPOINTS_JSON: JSON.stringify([
      {
        host: "api.shared.example",
        method: "POST",
        path: "/v1/shared",
        statuses: [200],
        allowedSurfaces: ["ios_app"],
        allowedRequestFields: ["note_id"],
      },
      {
        host: "api.mp.example",
        method: "GET",
        path: "/v1/mp",
        statuses: [200],
        allowedSurfaces: ["wechat_mp", "web_h5"],
      },
    ]),
  };
  let mpBodyRead = false;
  await callBridge({
    env: surfEnv,
    storage: surfStorage,
    request: {
      method: "POST",
      url: "https://api.shared.example/v1/shared",
      headers: makeHeaders({
        "User-Agent": "MicroMessenger/8.0",
        "Referer": "https://servicewechat.com/wx123456/1/page-frame.html",
        "Content-Type": "application/json",
      }),
      async text() {
        mpBodyRead = true;
        return '{"note_id":"n1"}';
      },
    },
    response: {
      status: 200,
      headers: makeHeaders({ "Content-Type": "application/json" }),
      async text() {
        mpBodyRead = true;
        return '{"ok":true}';
      },
    },
  });
  assert.equal(mpBodyRead, false, "Opted-out wechat_mp surface must be dropped BEFORE reading response/request bodies");

  // Allowed ios_app on same shared endpoint IS captured with `_surface: "ios_app"`
  await callBridge({
    env: surfEnv,
    storage: surfStorage,
    request: {
      method: "POST",
      url: "https://api.shared.example/v1/shared",
      headers: makeHeaders({ "User-Agent": "SeekoApp/1.0 (iPhone; iOS 18.2)", "Content-Type": "application/json" }),
      async text() { return '{"note_id":"n2","extra":"drop"}'; },
    },
    response: {
      status: 200,
      headers: makeHeaders({ "Content-Type": "application/json" }),
      async text() { return '{"ok":true}'; },
    },
  });
  // Unrecognized CLI / desktop HTTP clients classify as unknown and are blocked by ios_app-only endpoints
  for (const cliUA of ["curl/8.4.0", "axios/1.7.0", "python-requests/2.31.0"]) {
    await callBridge({
      env: surfEnv,
      storage: surfStorage,
      request: {
        method: "POST",
        url: "https://api.shared.example/v1/shared",
        headers: makeHeaders({ "User-Agent": cliUA, "Content-Type": "application/json" }),
        async text() { return '{"note_id":"blocked"}'; },
      },
      response: {
        status: 200,
        headers: makeHeaders({ "Content-Type": "application/json" }),
        async text() { return '{"blocked":true}'; },
      },
    });
  }
  // WeChat MP on allowed endpoint emits `_surface: "wechat_mp"` without storing Referer;
  // spoofed query-param Referer on Safari UA classifies as `web_h5` (not `wechat_mp`)
  await callBridge({
    env: surfEnv,
    storage: surfStorage,
    request: {
      method: "GET",
      url: "https://api.mp.example/v1/mp",
      headers: makeHeaders({
        "User-Agent": "MicroMessenger/8.0",
        "Referer": "https://servicewechat.com/wx123456/1/page-frame.html",
      }),
    },
    response: {
      status: 200,
      headers: makeHeaders({ "Content-Type": "application/json" }),
      async text() { return '{"from":"mp"}'; },
    },
  });
  await callBridge({
    env: surfEnv,
    storage: surfStorage,
    request: {
      method: "GET",
      url: "https://api.mp.example/v1/mp",
      headers: makeHeaders({
        "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1",
        "Referer": "https://evil.example/share?from=servicewechat.com",
      }),
    },
    response: {
      status: 200,
      headers: makeHeaders({ "Content-Type": "application/json" }),
      async text() { return '{"from":"safari"}'; },
    },
  });
  const surfDrain = JSON.parse((await callBridge(makeControlCtx(surfStorage, surfEnv, {
    url: "https://bridge.seeko.internal/v1/drain?limit=10", token,
  }))).body);
  assert.equal(surfDrain.entries.length, 3);
  assert.equal(surfDrain.entries[0]._surface, "ios_app");
  assert.equal(surfDrain.entries[1]._surface, "wechat_mp");
  assert.equal(
    (surfDrain.entries[1].request.headers || []).some((h) => h.name.toLowerCase() === "referer"),
    false,
    "Raw Referer must never be persisted"
  );
  assert.equal(surfDrain.entries[2]._surface, "web_h5");
  const surfStatus = JSON.parse((await callBridge(makeControlCtx(surfStorage, surfEnv, {
    url: "https://bridge.seeko.internal/v1/status", token,
  }))).body);
  assert.equal(surfStatus.supportsSurfaceFiltering, true);
  assert.equal(surfStatus.supportsConjunctivePaths, true);
  assert.equal(surfStatus.supportsAnyStatus, true);

  // 19. R10-C-04: anyStatus: true accepts non-200 status codes (e.g. 201) matching Native NE semantics
  const anyStatusStorage = createMockStorage();
  const anyStatusEnv = { BRIDGE_TOKEN: token };
  const anyPush = await callBridge(makeControlCtx(anyStatusStorage, anyStatusEnv, {
    method: "POST",
    url: "https://bridge.seeko.internal/v1/config",
    token,
    body: {
      configVersion: "cfg-any-status",
      endpoints: [
        { host: "api.any.example", method: "POST", path: "/v1/create", statuses: [], anyStatus: true },
        { host: "api.any.example", method: "GET", pathTemplate: "/v1/{kind}/items", pathPrefix: "/v1/public/", statuses: [200] },
      ],
    },
  }));
  assert.equal(anyPush.status, 200);
  const anyPushBody = JSON.parse(anyPush.body);
  assert.equal(anyPushBody.supportsConjunctivePaths, true);
  assert.equal(anyPushBody.supportsAnyStatus, true);
  await callBridge(makeResponseCtx(anyStatusStorage, anyStatusEnv, {
    method: "POST",
    url: "https://api.any.example/v1/create",
    status: 201,
    body: { ok: true },
  }));
  // Conjunctive pathTemplate + pathPrefix rejects /v1/private/items and admits /v1/public/items
  await callBridge(makeResponseCtx(anyStatusStorage, anyStatusEnv, {
    method: "GET",
    url: "https://api.any.example/v1/private/items",
    status: 200,
    body: { secret: true },
  }));
  await callBridge(makeResponseCtx(anyStatusStorage, anyStatusEnv, {
    method: "GET",
    url: "https://api.any.example/v1/public/items",
    status: 200,
    body: { public: true },
  }));
  const anyDrain = JSON.parse((await callBridge(makeControlCtx(anyStatusStorage, anyStatusEnv, {
    url: "https://bridge.seeko.internal/v1/drain?limit=10", token,
  }))).body);
  assert.equal(anyDrain.entries.length, 2);
  assert.equal(anyDrain.entries[0].response.status, 201);
  assert.ok(anyDrain.entries[1].request.url.endsWith("/v1/public/items"));

  // 20. /v1/config/v2 rejects unsupported requiredCapabilities BEFORE writing storage
  const capStorage = createMockStorage();
  const capEnv = { BRIDGE_TOKEN: token };
  const badCapPush = await callBridge(makeControlCtx(capStorage, capEnv, {
    method: "POST",
    url: "https://bridge.seeko.internal/v1/config/v2",
    token,
    body: {
      configVersion: "cfg-future-cap",
      requiredCapabilities: ["surfaceFiltering", "futureCapabilityV99"],
      endpoints: [{ host: "api.future.example", method: "GET", path: "/v1/feed", statuses: [200] }],
    },
  }));
  assert.equal(badCapPush.status, 422);
  assert.equal(capStorage.get("seeko_bridge_dynamic_config_v1"), null, "Unsupported capabilities must be rejected before writing storage");

  const okCapPush = await callBridge(makeControlCtx(capStorage, capEnv, {
    method: "POST",
    url: "https://bridge.seeko.internal/v1/config/v2",
    token,
    body: {
      configVersion: "cfg-v2-ok",
      requiredCapabilities: ["surfaceFiltering", "conjunctivePaths", "anyStatus"],
      endpoints: [{ host: "api.v2.example", method: "GET", path: "/v1/feed", statuses: [], anyStatus: true, allowedSurfaces: ["ios_app"] }],
    },
  }));
  assert.equal(okCapPush.status, 200);
  assert.equal(JSON.parse(okCapPush.body).appliedEndpoints, 1);

  // 21. Explicit empty ENDPOINTS_JSON and inert RFC-2606 sentinel never fall back to DEFAULT_ENDPOINTS
  for (const staticEnvJSON of [
    "[]",
    JSON.stringify([{ host: "disabled.seeko.invalid", method: "HEAD", path: "/__disabled__", statuses: [599] }]),
  ]) {
    const emptyStaticStorage = createMockStorage();
    const emptyStaticEnv = { BRIDGE_TOKEN: token, ENDPOINTS_JSON: staticEnvJSON };
    await callBridge(makeResponseCtx(emptyStaticStorage, emptyStaticEnv, {
      method: "GET",
      url: "https://rec.xiaohongshu.com/api/sns/v6/homefeed",
      body: { data: { items: [{ id: "should-not-capture" }] } },
    }));
    const emptyStaticStatus = JSON.parse((await callBridge(makeControlCtx(emptyStaticStorage, emptyStaticEnv, {
      url: "https://bridge.seeko.internal/v1/status", token,
    }))).body);
    assert.equal(emptyStaticStatus.queuedCount, 0, "Empty or sentinel ENDPOINTS_JSON must never fall back to DEFAULT_ENDPOINTS");
  }

  // 22. R23-C-02: Lossless 64-bit integer preservation across ALL 6 JSON parse/stringify paths + malformed rejection
  const bigStorage = createMockStorage();
  const bigEnv = {
    BRIDGE_TOKEN: token,
    MAX_ENTRY_BYTES: "16384",
    ENDPOINTS_JSON: JSON.stringify([
      { host: "api.big.test", method: "GET", path: "/v1/small", statuses: [200] },
      { host: "api.big.test", method: "GET", path: "/v1/prune", statuses: [200] },
      { host: "edith.xiaohongshu.com", method: "GET", path: "/api/sns/v5/note/comment/list", statuses: [200] },
      { host: "api.big.test", method: "POST", path: "/v1/sse", statuses: [200], responseMode: "text", streamFramer: "sse.events" },
      { host: "api.big.test", method: "POST", path: "/v1/post-sanitize", statuses: [200] },
      { host: "api.big.test", method: "POST", path: "/v1/post-allow", statuses: [200], allowedRequestFields: ["rpid", "oid", "nested.neg"] },
    ]),
  };
  const POS_I64 = "9007199254740993";
  const NEG_I64 = "-9007199254740993";
  const U64_MAX = "18446744073709551615";
  const SAFE_MAX = "9007199254740991";

  // Path (1): prepareJSONBodies normal verbatim fast path (plus floats, sci notation, escaped strings)
  const smallBigRaw = `{"id":${POS_I64},"neg":${NEG_I64},"u64":${U64_MAX},"safe":${SAFE_MAX},"flt":1.5,"bigFlt":9007199254740993.5,"sci":1e20,"bigSci":9007199254740993e1,"str":"keep \\"9007199254740993\\" and \\\\","9007199254740993":"key"}`;
  await callBridge(makeResponseCtx(bigStorage, bigEnv, {
    url: "https://api.big.test/v1/small",
    body: smallBigRaw,
  }));

  // Path (2): prepareJSONBodies prune path (> maxEntryBytes with prunable ads_info)
  const pruneBigRaw = `{"review_id":${POS_I64},"neg_id":${NEG_I64},"flt":1.5,"sci":1e20,"ads_info":"${"a".repeat(20000)}"}`;
  await callBridge(makeResponseCtx(bigStorage, bigEnv, {
    url: "https://api.big.test/v1/prune",
    body: pruneBigRaw,
  }));

  // Path (3): prepareCommentBodies (XHS comment list with 64-bit numeric IDs)
  const commentBigRaw = `{"data":{"comments":[{"id":${POS_I64},"note_id":${U64_MAX},"content":"评论","pictures":[{"id":9007199254740999,"url":"https://sns-img.xhscdn.com/pic1"}],"sub_comments":[{"id":${NEG_I64},"content":"回复"}]}]}}`;
  await callBridge(makeResponseCtx(bigStorage, bigEnv, {
    url: "https://edith.xiaohongshu.com/api/sns/v5/note/comment/list?note_id=big1",
    body: commentBigRaw,
  }));

  // Path (4): prepareSSEBodies.compactBlock (oversized JSON data: block requiring tracking-key pruning)
  const sseBigBlock = `data:{"auctionNumId":${POS_I64},"negId":${NEG_I64},"flt":2.5,"ads_info":"${"z".repeat(20000)}"}\n\n`;
  await callBridge({
    storage: bigStorage,
    env: bigEnv,
    request: { method: "POST", url: "https://api.big.test/v1/sse", headers: makeHeaders({}) },
    response: {
      status: 200,
      headers: makeHeaders({ "Content-Type": "text/event-stream" }),
      async text() { return sseBigBlock; },
    },
  });

  // Path (5): sanitizeJsonBody (POST JSON body without field allowlist)
  await callBridge(makeResponseCtx(bigStorage, bigEnv, {
    method: "POST",
    url: "https://api.big.test/v1/post-sanitize",
    reqContentType: "application/json",
    reqBody: `{"goods_id":${POS_I64},"neg":${NEG_I64},"token":"SECRET_DROP","flt":1.5,"arr":[${U64_MAX},-9007199254740995]}`,
    body: '{"ok":true}',
  }));

  // Path (6): filterJsonByAllowedFields (POST JSON body with explicit field allowlist)
  await callBridge(makeResponseCtx(bigStorage, bigEnv, {
    method: "POST",
    url: "https://api.big.test/v1/post-allow",
    reqContentType: "application/json",
    reqBody: `{"rpid":${POS_I64},"oid":${U64_MAX},"nested":{"neg":${NEG_I64},"secret":"DROP"},"private_fp":"DROP"}`,
    body: '{"ok":true}',
  }));

  const bigDrain = JSON.parse((await callBridge(makeControlCtx(bigStorage, bigEnv, {
    url: "https://bridge.seeko.internal/v1/drain?limit=20", token,
  }))).body);
  assert.equal(bigDrain.entries.length, 6, "All 6 bigint paths must capture cleanly");

  // Verify Path (1): verbatim fast path preserves exact raw string & 64-bit ints
  assert.equal(bigDrain.entries[0].response.content.text, smallBigRaw);

  // Verify Path (2): pruned response preserves bare 64-bit ints, floats, sci, and strips ads_info
  const prunedText = bigDrain.entries[1].response.content.text;
  assert.ok(prunedText.includes(`"review_id":${POS_I64}`), "prune path must preserve positive >53-bit integer");
  assert.ok(prunedText.includes(`"neg_id":${NEG_I64}`), "prune path must preserve negative >53-bit integer");
  assert.ok(prunedText.includes('"flt":1.5'), "prune path must preserve floats");
  assert.ok(!prunedText.includes("ads_info"), "prune path must strip ads_info");
  assert.equal(bigDrain.entries[1]._trimmedByBridge, true);

  // Verify Path (3): comment compaction preserves bare 64-bit ints
  const commentBigText = bigDrain.entries[2].response.content.text;
  assert.ok(commentBigText.includes(`"id":${POS_I64}`), "comment path must preserve comment id");
  assert.ok(commentBigText.includes(`"note_id":${U64_MAX}`), "comment path must preserve note_id");
  assert.ok(commentBigText.includes('"id":9007199254740999'), "comment path must preserve picture id");
  assert.ok(commentBigText.includes(`"id":${NEG_I64}`), "comment path must preserve negative sub_comment id");

  // Verify Path (4): SSE compactBlock preserves bare 64-bit ints and strips ads_info
  const sseBigText = bigDrain.entries[3].response.content.text;
  assert.ok(sseBigText.includes(`"auctionNumId":${POS_I64}`), "SSE compactBlock must preserve positive 64-bit int");
  assert.ok(sseBigText.includes(`"negId":${NEG_I64}`), "SSE compactBlock must preserve negative 64-bit int");
  assert.ok(sseBigText.includes('"flt":2.5'), "SSE compactBlock must preserve floats");
  assert.ok(!sseBigText.includes("ads_info"), "SSE compactBlock must prune ads_info");

  // Verify Path (5): sanitizeJsonBody preserves bare 64-bit ints and strips sensitive keys
  const sanitizedReqText = bigDrain.entries[4].request.postData.text;
  assert.ok(sanitizedReqText.includes(`"goods_id":${POS_I64}`));
  assert.ok(sanitizedReqText.includes(`"neg":${NEG_I64}`));
  assert.ok(sanitizedReqText.includes(`[${U64_MAX},-9007199254740995]`));
  assert.ok(!sanitizedReqText.includes("SECRET_DROP"));

  // Verify Path (6): filterJsonByAllowedFields preserves bare 64-bit ints and strips non-allowlisted fields
  const filteredReqText = bigDrain.entries[5].request.postData.text;
  assert.ok(filteredReqText.includes(`"rpid":${POS_I64}`));
  assert.ok(filteredReqText.includes(`"oid":${U64_MAX}`));
  assert.ok(filteredReqText.includes(`"neg":${NEG_I64}`));
  assert.ok(!filteredReqText.includes("DROP"));

  // Malformed JSON containing >53-bit integers must STILL be rejected as invalid_json
  const badBigStorage = createMockStorage();
  for (const malformed of [
    `{"id":0${POS_I64}}`,
    `{${POS_I64}:1}`,
    `{"a":1,${POS_I64} : 2}`,
    `{"id":${POS_I64}abc}`,
    `${POS_I64}`,
  ]) {
    await callBridge(makeResponseCtx(badBigStorage, bigEnv, {
      url: "https://api.big.test/v1/small",
      body: malformed,
    }));
  }
  const badBigStatus = JSON.parse((await callBridge(makeControlCtx(badBigStorage, bigEnv, {
    url: "https://bridge.seeko.internal/v1/status", token,
  }))).body);
  assert.equal(badBigStatus.queuedCount, 0, "Malformed JSON with bigints must never be enqueued");
  assert.equal(badBigStatus.rejectedCount, 5);
  assert.equal(badBigStatus.lastRejectionReason, "invalid_json");

  // 23. R04-C-03 + R23-C-01: SSE tail fidelity (no synthetic \n\n on unterminated tail) + _partition batch metadata
  const ssePartStorage = createMockStorage();
  const ssePartEnv = {
    BRIDGE_TOKEN: token,
    MAX_ENTRY_BYTES: "16384",
    ENDPOINTS_JSON: JSON.stringify([
      { host: "stream.example.test", method: "POST", path: "/sse", statuses: [200], responseMode: "text", streamFramer: "sse.events" },
    ]),
  };
  // 23a: Oversized SSE with UNTERMINATED trailing event (no trailing blank line)
  const unterminatedEv1 = `data:{"seq":1,"pad":"${"a".repeat(10000)}"}\r\n\r\n`;
  const unterminatedEv2 = `data:{"seq":2,"pad":"${"b".repeat(10000)}"}`;
  await callBridge({
    storage: ssePartStorage,
    env: ssePartEnv,
    request: { method: "POST", url: "https://stream.example.test/sse", headers: makeHeaders({}) },
    response: {
      status: 200,
      headers: makeHeaders({ "Content-Type": "text/event-stream" }),
      async text() { return unterminatedEv1 + unterminatedEv2; },
    },
  });
  // 23b: Oversized SSE with single trailing \n (still NOT a blank-line event boundary)
  const singleLFEv1 = `data:{"seq":3,"pad":"${"c".repeat(10000)}"}\n\n`;
  const singleLFEv2 = `data:{"seq":4,"pad":"${"d".repeat(10000)}"}\n`;
  await callBridge({
    storage: ssePartStorage,
    env: ssePartEnv,
    request: { method: "POST", url: "https://stream.example.test/sse", headers: makeHeaders({}) },
    response: {
      status: 200,
      headers: makeHeaders({ "Content-Type": "text/event-stream" }),
      async text() { return singleLFEv1 + singleLFEv2; },
    },
  });
  // 23c: Small single-chunk SSE must NOT attach _partition
  await callBridge({
    storage: ssePartStorage,
    env: ssePartEnv,
    request: { method: "POST", url: "https://stream.example.test/sse", headers: makeHeaders({}) },
    response: {
      status: 200,
      headers: makeHeaders({ "Content-Type": "text/event-stream" }),
      async text() { return 'data:{"single":true}\n\n'; },
    },
  });
  const ssePartLegacyDrain = JSON.parse((await callBridge(makeControlCtx(ssePartStorage, ssePartEnv, {
    url: "https://bridge.seeko.internal/v1/drain?limit=10", token,
  }))).body);
  assert.equal(ssePartLegacyDrain.entries.length, 5);
  assert.equal(ssePartLegacyDrain.entries[0]._partition, undefined, "Legacy /v1/drain without partitions=1 must omit _partition");

  const ssePartDrain = JSON.parse((await callBridge(makeControlCtx(ssePartStorage, ssePartEnv, {
    url: "https://bridge.seeko.internal/v1/drain?limit=10&partitions=1", token,
  }))).body);
  assert.equal(ssePartDrain.entries.length, 5);
  // Check 23a pair
  const pA0 = ssePartDrain.entries[0];
  const pA1 = ssePartDrain.entries[1];
  assert.ok(pA0.response.content.text.endsWith("\n\n"), "Complete first SSE block keeps \\n\\n terminator");
  assert.ok(!pA1.response.content.text.endsWith("\n\n"), "Unterminated trailing SSE event must NOT get synthetic \\n\\n");
  assert.equal(pA0.response.content.text + pA1.response.content.text, unterminatedEv1.replace(/\r\n/g, "\n") + unterminatedEv2);
  assert.equal(typeof pA0._partition?.id, "string");
  assert.equal(pA0._partition.id, pA1._partition.id);
  assert.deepEqual([pA0._partition.index, pA0._partition.total], [0, 2]);
  assert.deepEqual([pA1._partition.index, pA1._partition.total], [1, 2]);
  // Check 23b pair (single \n tail stays unterminated, distinct partition id from 23a)
  const pB0 = ssePartDrain.entries[2];
  const pB1 = ssePartDrain.entries[3];
  assert.ok(pB0.response.content.text.endsWith("\n\n"));
  assert.ok(!pB1.response.content.text.endsWith("\n\n"), "Single trailing \\n must NOT become \\n\\n");
  assert.equal(pB0.response.content.text + pB1.response.content.text, singleLFEv1 + singleLFEv2);
  assert.notEqual(pB0._partition.id, pA0._partition.id);
  assert.equal(pB0._partition.id, pB1._partition.id);
  assert.deepEqual([pB0._partition.index, pB0._partition.total], [0, 2]);
  assert.deepEqual([pB1._partition.index, pB1._partition.total], [1, 2]);
  // Check 23c single chunk has no _partition
  assert.equal(ssePartDrain.entries[4]._partition, undefined, "Single-chunk SSE must not attach _partition");
  // Multi-chunk JSON comment partitions must NOT attach _partition
  assert.equal(prepared.entries[0]._partition, undefined, "JSON comment partitions must not attach SSE _partition");

  // 24. R36-C-01: Trailing-slash normalization on XHS comment endpoints triggers comment compaction & partitioning
  const slashCommentStorage = createMockStorage();
  const slashCommentEnv = { BRIDGE_TOKEN: token, MAX_ENTRY_BYTES: "240000" };
  const slashComments = Array.from({ length: 50 }, (_, i) => ({
    id: `sc${i}`,
    note_id: "note-slash",
    content: `Slash ${i} ` + "评".repeat(2000),
    sub_comments: [],
  }));
  await callBridge(makeResponseCtx(slashCommentStorage, slashCommentEnv, {
    url: "https://edith.xiaohongshu.com/api/sns/v5/note/comment/list/?note_id=note-slash",
    body: { data: { comments: slashComments } },
  }));
  await callBridge(makeResponseCtx(slashCommentStorage, slashCommentEnv, {
    url: "https://edith.xiaohongshu.com/api/sns/v3/note/comment/sub_comments/?comment_id=sc0",
    body: { data: { comments: Array.from({ length: 45 }, (_, i) => ({ id: `ss${i}`, content: "子".repeat(2000) })) } },
  }));
  const slashDrain = JSON.parse((await callBridge(makeControlCtx(slashCommentStorage, slashCommentEnv, {
    url: "https://bridge.seeko.internal/v1/drain?limit=20", token,
  }))).body);
  assert.ok(slashDrain.entries.length >= 4, "Trailing-slash /comment/list/ and /sub_comments/ must partition instead of failing body_too_large");
  assert.equal(slashDrain.droppedCount, 0);

  // 25. R36-C-02: Selective video_info_v2 duration retention during pruning
  const videoStorage = createMockStorage();
  const videoEnv = { BRIDGE_TOKEN: token, MAX_ENTRY_BYTES: "16384" };
  await callBridge(makeResponseCtx(videoStorage, videoEnv, {
    url: "https://rec.xiaohongshu.com/api/sns/v4/note/videofeed",
    body: {
      data: [
        {
          id: "vid1",
          video_info_v2: {
            capa: { duration: 42, huge_capa_meta: "c".repeat(12000) },
            media: {
              stream: { h264: [{ master_url: "https://cdn.example/huge.mp4", blob: "s".repeat(12000) }] },
              video: { duration: 42000, bitrate: 2048000, codec: "h264" },
            },
            image: { first_frame: "https://cdn.example/frame.jpg" },
          },
        },
        {
          id: "vid2",
          video_info_v2: {
            capa: { duration: "18.5" },
            media: { stream: { h265: ["drop"] } },
          },
        },
        {
          id: "vid3",
          video_info_v2: {
            capa: { duration: "" },
            media: { video: { duration: "not-a-number" }, stream: { h264: ["drop"] } },
          },
        },
      ],
    },
  }));
  const videoDrain = JSON.parse((await callBridge(makeControlCtx(videoStorage, videoEnv, {
    url: "https://bridge.seeko.internal/v1/drain?limit=10", token,
  }))).body);
  assert.equal(videoDrain.entries.length, 1);
  assert.equal(videoDrain.entries[0]._trimmedByBridge, true);
  const videoJson = JSON.parse(videoDrain.entries[0].response.content.text);
  assert.deepEqual(videoJson.data[0].video_info_v2, {
    capa: { duration: 42 },
    media: { video: { duration: 42000 } },
  });
  assert.deepEqual(videoJson.data[1].video_info_v2, {
    capa: { duration: "18.5" },
  });
  assert.equal(videoJson.data[2].video_info_v2, undefined, "video_info_v2 without finite duration must be omitted");

  // 26. R45-C-02 residuals: text/event-stream beats binary; streamFramer="sse.events" beats json on text/plain; binary stays binary
  const r45Storage = createMockStorage();
  const r45Env = { BRIDGE_TOKEN: token, MAX_ENTRY_BYTES: "16384" };
  const r45Push = await callBridge(makeControlCtx(r45Storage, r45Env, {
    method: "POST",
    url: "https://bridge.seeko.internal/v1/config",
    token,
    body: {
      configVersion: "cfg-r45",
      endpoints: [
        // Broad binary rule + specific text rule (no streamFramer) -> text/event-stream must pick text
        { host: "api.r45.test", method: "POST", pathPrefix: "/bin-overlap/", statuses: [200], responseMode: "binary" },
        { host: "api.r45.test", method: "POST", path: "/bin-overlap/stream", statuses: [200], responseMode: "text" },
        // Broad JSON rule + specific SSE rule with streamFramer -> text/plain SSE must pick text, not json
        { host: "api.r45.test", method: "POST", pathPrefix: "/json-overlap/", statuses: [200], responseMode: "json" },
        { host: "api.r45.test", method: "POST", path: "/json-overlap/detail", statuses: [200], responseMode: "text", streamFramer: "sse.events" },
        // Broad binary rule + specific SSE rule -> application/octet-stream must still pick binary
        { host: "api.r45.test", method: "POST", pathPrefix: "/mixed/", statuses: [200], responseMode: "binary" },
        { host: "api.r45.test", method: "POST", path: "/mixed/ep", statuses: [200], responseMode: "text", streamFramer: "sse.events" },
      ],
    },
  }));
  assert.equal(r45Push.status, 200);
  // Invalid non-string streamFramer fails closed with 400
  const badFramerPush = await callBridge(makeControlCtx(r45Storage, r45Env, {
    method: "POST",
    url: "https://bridge.seeko.internal/v1/config",
    token,
    body: {
      endpoints: [{ host: "api.r45.test", method: "POST", path: "/bad", statuses: [200], streamFramer: 123 }],
    },
  }));
  assert.equal(badFramerPush.status, 400);

  // 26a: binary + text overlap with text/event-stream (> maxEntryBytes to confirm 4x SSE budget & splitting!)
  const r45SseA = `data:{"k":1,"p":"${"a".repeat(9000)}"}\n\n`;
  const r45SseB = `data:{"k":2,"p":"${"b".repeat(9000)}"}\n\n`;
  await callBridge({
    storage: r45Storage,
    env: r45Env,
    request: { method: "POST", url: "https://api.r45.test/bin-overlap/stream", headers: makeHeaders({}) },
    response: {
      status: 200,
      headers: makeHeaders({ "Content-Type": "text/event-stream; charset=utf-8" }),
      async text() { return r45SseA + r45SseB; },
    },
  });
  // 26b: json + streamFramer="sse.events" overlap with text/plain SSE
  await callBridge({
    storage: r45Storage,
    env: r45Env,
    request: { method: "POST", url: "https://api.r45.test/json-overlap/detail", headers: makeHeaders({}) },
    response: {
      status: 200,
      headers: makeHeaders({ "Content-Type": "text/plain; charset=utf-8" }),
      async text() { return 'data:{"item":1}\n\n'; },
    },
  });
  // 26c: binary + streamFramer="sse.events" overlap with binary octet-stream -> stays binary
  const rawBin = new Uint8Array([0x01, 0x02, 0x03, 0x04]);
  await callBridge({
    storage: r45Storage,
    env: r45Env,
    request: { method: "POST", url: "https://api.r45.test/mixed/ep", headers: makeHeaders({}) },
    response: {
      status: 200,
      headers: makeHeaders({ "Content-Type": "application/octet-stream" }),
      async bytes() { return rawBin; },
    },
  });
  const r45Drain = JSON.parse((await callBridge(makeControlCtx(r45Storage, r45Env, {
    url: "https://bridge.seeko.internal/v1/drain?limit=10&partitions=1", token,
  }))).body);
  assert.equal(r45Drain.entries.length, 4, "2 split SSE chunks + 1 text/plain SSE + 1 binary");
  assert.equal(r45Drain.entries[0].response.content.encoding, undefined, "text/event-stream must NOT fall into binary");
  assert.equal(r45Drain.entries[0].response.content.mimeType, "text/event-stream");
  assert.equal(r45Drain.entries[0]._partition.total, 2);
  assert.equal(r45Drain.entries[2].response.content.text, 'data:{"item":1}\n\n', "streamFramer SSE on text/plain must NOT fail invalid_json");
  assert.equal(r45Drain.entries[3].response.content.encoding, "base64", "Binary octet-stream must remain binary");

  // 27. R12-C-04 (wildcard-covers-wildcard) + R01-C-05 (MODULE_ENDPOINTS static path coverage)
  const covStorage = createMockStorage();
  const covEnv = {
    BRIDGE_TOKEN: token,
    MODULE_HOSTS: JSON.stringify(["api*.example.com", "*.sub.example.org", "edith.xiaohongshu.com"]),
    MODULE_ENDPOINTS: JSON.stringify([
      { host: "api*.example.com", path: "/v1/feed" },
      { host: "api*.example.com", pathTemplate: "/questions/{id}/feeds" },
      { host: "api*.example.com", pathTemplate: "/items/{id}-{slug}" },
      { host: "api*.example.com", pathTemplate: "/union/{id}" },
      { host: "api*.example.com", pathPrefix: "/union/123/" },
      { host: "api*.example.com", pathPrefix: "/v1/public/" },
      { host: "api*.example.com", pathPrefix: "/v1/strict/", pathTemplate: "/v1/strict/{id}" },
      { host: "*.sub.example.org", pathPrefix: "/api/" },
      { host: "edith.xiaohongshu.com", path: "/api/sns/v1/note/imagefeed" },
    ]),
  };
  const covPreStatus = JSON.parse((await callBridge(makeControlCtx(covStorage, covEnv, {
    url: "https://bridge.seeko.internal/v1/status", token,
  }))).body);
  assert.equal(Array.isArray(covPreStatus.moduleEndpoints), true);
  assert.equal(covPreStatus.moduleEndpoints.length, 9);
  assert.deepEqual(covPreStatus.missingEndpoints, [], "Status before dynamic push reports empty missingEndpoints");

  const covPush = await callBridge(makeControlCtx(covStorage, covEnv, {
    method: "POST",
    url: "https://bridge.seeko.internal/v1/config/v2",
    token,
    body: {
      configVersion: "cfg-cov",
      requiredCapabilities: ["surfaceFiltering", "conjunctivePaths", "anyStatus"],
      endpoints: [
        // Covered hosts & paths (including exact path covered by union of template + trailing-slash prefix):
        { host: "api1*.example.com", method: "GET", path: "/v1/feed/", statuses: [200] },
        { host: "api9.example.com", method: "GET", path: "/questions/123/feeds", pathTemplate: "/questions/{id}/feeds", statuses: [200] },
        { host: "api1.example.com", method: "GET", path: "/union/123", statuses: [200] },
        { host: "api1*.example.com", method: "GET", pathTemplate: "/questions/{questionID}/feeds", statuses: [200] },
        { host: "api1.example.com", method: "GET", pathPrefix: "/v1/public/items/", statuses: [200] },
        { host: "api1.example.com", method: "GET", pathTemplate: "/v1/{kind}/items", pathPrefix: "/v1/public/", statuses: [200] },
        { host: "edge*.sub.example.org", method: "GET", path: "/api/v2/list", statuses: [200] },
        // Missing hosts (wildcard widening / extra label / prefix mismatch):
        { host: "*.example.com", method: "GET", path: "/v1/feed", statuses: [200] },
        { host: "api1*.deep.example.com", method: "GET", path: "/v1/feed", statuses: [200] },
        { host: "other*.example.com", method: "GET", path: "/v1/feed", statuses: [200] },
        // Covered host, MISSING paths (including pure exact path whose trailing-slash spelling is missed by static pathTemplate,
        // and compound-literal template `/items/{id}-{slug}` must NOT cover unconstrained `/items/{id}`):
        { host: "api9.example.com", method: "GET", path: "/questions/999/feeds", statuses: [200] },
        { host: "api1.example.com", method: "GET", pathTemplate: "/items/{id}", statuses: [200] },
        { host: "edith.xiaohongshu.com", method: "GET", path: "/api/sns/v9/new-endpoint", statuses: [200] },
        { host: "api1.example.com", method: "GET", path: "/v1/public", statuses: [200] },
        { host: "api1.example.com", method: "GET", pathTemplate: "/v1/{kind}/other", statuses: [200] },
        { host: "api1.example.com", method: "GET", pathPrefix: "/v2/", statuses: [200] },
      ],
    },
  }));
  assert.equal(covPush.status, 200);
  const covPushBody = JSON.parse(covPush.body);
  assert.deepEqual(
    covPushBody.missingHosts,
    ["*.example.com", "api1*.deep.example.com", "other*.example.com"],
    "Wildcard-covers-wildcard must accept api1*.example.com and edge*.sub.example.org while rejecting wider/mismatched patterns"
  );
  assert.deepEqual(covPushBody.missingEndpoints, [
    "*.example.com/v1/feed",
    "api1*.deep.example.com/v1/feed",
    "api1.example.com/items/{id}",
    "api1.example.com/v1/public",
    "api1.example.com/v1/{kind}/other",
    "api1.example.com/v2/*",
    "api9.example.com/questions/999/feeds",
    "edith.xiaohongshu.com/api/sns/v9/new-endpoint",
    "other*.example.com/v1/feed",
  ]);
  const covPostStatus = JSON.parse((await callBridge(makeControlCtx(covStorage, covEnv, {
    url: "https://bridge.seeko.internal/v1/status", token,
  }))).body);
  assert.deepEqual(covPostStatus.missingEndpoints, covPushBody.missingEndpoints);
  // Legacy env without MODULE_ENDPOINTS omits moduleEndpoints & missingEndpoints
  assert.equal(preStatus.moduleEndpoints, undefined);
  assert.equal(preStatus.missingEndpoints, undefined);

  // 28. WeChat iOS Official Account article WebView (`mp.weixin.qq.com` only) -> ios_app;
  // unrelated hosts in WeChat's iOS browser stay `web_h5` (respecting web_h5 opt-out!)
  const wxStorage = createMockStorage();
  const wxEnv = {
    BRIDGE_TOKEN: token,
    ENDPOINTS_JSON: JSON.stringify([
      { host: "mp.weixin.qq.com", method: "POST", path: "/mp/getainfo", statuses: [200], allowedSurfaces: ["ios_app", "unknown"] },
      { host: "www.zhihu.com", method: "GET", path: "/api/v4/questions/1", statuses: [200], allowedSurfaces: ["ios_app", "unknown"] },
    ]),
  };
  const wxIOSUA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.56 Safari/604.1";
  await callBridge({
    env: wxEnv,
    storage: wxStorage,
    request: {
      method: "POST",
      url: "https://mp.weixin.qq.com/mp/getainfo",
      headers: makeHeaders({ "User-Agent": wxIOSUA }),
    },
    response: {
      status: 200,
      headers: makeHeaders({ "Content-Type": "application/json" }),
      async text() { return '{"ainfos":[{"title":"公众号文章"}]}'; },
    },
  });
  await callBridge({
    env: wxEnv,
    storage: wxStorage,
    request: {
      method: "GET",
      url: "https://www.zhihu.com/api/v4/questions/1",
      headers: makeHeaders({ "User-Agent": wxIOSUA }),
    },
    response: {
      status: 200,
      headers: makeHeaders({ "Content-Type": "application/json" }),
      async text() { return '{"id":1}'; },
    },
  });
  await callBridge({
    env: wxEnv,
    storage: wxStorage,
    request: {
      method: "POST",
      url: "https://mp.weixin.qq.com/mp/getainfo",
      headers: makeHeaders({
        "User-Agent": "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Mobile Safari/537.36 MicroMessenger/8.0.56",
      }),
    },
    response: {
      status: 200,
      headers: makeHeaders({ "Content-Type": "application/json" }),
      async text() { return '{"ainfos":[{"title":"Android webview"}]}'; },
    },
  });
  const wxDrain = JSON.parse((await callBridge(makeControlCtx(wxStorage, wxEnv, {
    url: "https://bridge.seeko.internal/v1/drain?limit=10", token,
  }))).body);
  assert.equal(wxDrain.entries.length, 1, "Only mp.weixin.qq.com in WeChat iOS browser is ios_app; third-party hosts & Android stay web_h5");
  assert.equal(wxDrain.entries[0]._surface, "ios_app");

  // 29. JSON + SSE overlap inspects body once for both text/plain and application/json
  const overlapBodyStorage = createMockStorage();
  const overlapBodyEnv = {
    BRIDGE_TOKEN: token,
    MAX_ENTRY_BYTES: "400",
    ENDPOINTS_JSON: JSON.stringify([
      { host: "api.ambig.test", method: "POST", path: "/v1/data", statuses: [200] },
      { host: "api.ambig.test", method: "POST", path: "/v1/data", statuses: [200], responseMode: "text", streamFramer: "sse.events" },
    ]),
  };
  await callBridge({
    env: overlapBodyEnv,
    storage: overlapBodyStorage,
    request: { method: "POST", url: "https://api.ambig.test/v1/data", headers: makeHeaders({ "User-Agent": "App/1.0 CFNetwork/1498" }) },
    response: {
      status: 200,
      headers: makeHeaders({ "Content-Type": "text/plain; charset=utf-8" }),
      async text() {
        return JSON.stringify({ data: { title: "ok", trace_id: "t".repeat(350), log_pb: "l".repeat(350) } });
      },
    },
  });
  await callBridge({
    env: overlapBodyEnv,
    storage: overlapBodyStorage,
    request: { method: "POST", url: "https://api.ambig.test/v1/data", headers: makeHeaders({ "User-Agent": "App/1.0 CFNetwork/1498" }) },
    response: {
      status: 200,
      headers: makeHeaders({ "Content-Type": "application/json; charset=utf-8" }),
      async text() { return 'data:{"stream":1}\n\n'; },
    },
  });
  const overlapBodyDrain = JSON.parse((await callBridge(makeControlCtx(overlapBodyStorage, overlapBodyEnv, {
    url: "https://bridge.seeko.internal/v1/drain?limit=10", token,
  }))).body);
  assert.equal(overlapBodyDrain.entries.length, 2, "Both valid JSON (compacted) and SSE body under application/json must succeed");
  assert.equal(overlapBodyDrain.entries[0].response.content.mimeType, "application/json");
  assert.equal(overlapBodyDrain.entries[1].response.content.text, 'data:{"stream":1}\n\n');

  // Nested JSON-in-form allowedRequestFields projection (`data.keyword`, `data.pageNumber`):
  // must strip unrelated keys and credentials inside JSON-encoded `data` before staging!
  const nestedFormStorage = createMockStorage();
  const nestedFormEnv = { BRIDGE_TOKEN: token };
  await callBridge(makeControlCtx(nestedFormStorage, nestedFormEnv, {
    method: "POST",
    url: "https://bridge.seeko.internal/v1/config",
    token,
    body: {
      version: 1,
      endpoints: [
        {
          host: "g-acs.m.goofish.com",
          method: "POST",
          path: "/gw/mtop.taobao.idlemtopsearch.search/1.0",
          status: [200],
          allowedRequestFields: ["data.keyword", "data.pageNumber"],
        },
      ],
    },
  }));
  await callBridge({
    env: nestedFormEnv,
    storage: nestedFormStorage,
    request: {
      method: "POST",
      url: "https://g-acs.m.goofish.com/gw/mtop.taobao.idlemtopsearch.search/1.0",
      headers: makeHeaders({
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": "IdleFish/7.0 CFNetwork/1498",
      }),
      async text() {
        return `data=${encodeURIComponent(JSON.stringify({
          keyword: "相机",
          pageNumber: 2,
          utdid: "secret-device",
          token: "secret-tok",
          address: "private-home",
        }))}&sign=secret-sign`;
      },
    },
    response: {
      status: 200,
      headers: makeHeaders({ "Content-Type": "application/json" }),
      async text() { return JSON.stringify({ data: { resultList: [] } }); },
    },
  });
  const nestedFormDrain = JSON.parse((await callBridge(makeControlCtx(nestedFormStorage, nestedFormEnv, {
    url: "https://bridge.seeko.internal/v1/drain?limit=10", token,
  }))).body);
  assert.equal(nestedFormDrain.entries.length, 1);
  const postedForm = nestedFormDrain.entries[0].request.postData.text;
  assert.ok(!postedForm.includes("secret-device") && !postedForm.includes("secret-tok") && !postedForm.includes("secret-sign") && !postedForm.includes("private-home"),
    "Nested JSON-in-form projection must strip unrelated/credential keys before staging");
  const parsedProjected = JSON.parse(decodeURIComponent(postedForm.split("=")[1]));
  assert.deepEqual(parsedProjected, { keyword: "相机", pageNumber: 2 });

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
