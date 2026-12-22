import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawnSync } from "node:child_process";
import fsp from "node:fs/promises";
import path from "node:path";
import { connectServer, callTool, BIN, TEST_HTTP_TOKEN } from "./helpers.mjs";
import {
  addCommunityGroup,
  makeTempRoot,
  removeTempRoot,
  writeManifest,
  COMMUNITY_STATE,
} from "./fixtures.mjs";

function numbersOf(data) {
  return (data.items || []).map((item) => item.number);
}

test("社区本地快照：模型/特性/分类/时间窗/含糊名与 Python 口径一致", async () => {
  const root = await makeTempRoot();
  await addCommunityGroup(root, "community");
  const { client, transport } = await connectServer({ env: { PAE_MCP_DATA_ROOT: root } });
  try {
    const byModel = await callTool(client, "search_community_prs", { group: "community", model: "GLM5.2" });
    assert.equal(byModel.result.isError, undefined, byModel.text);
    assert.equal(byModel.data.ok, true);
    assert.equal(byModel.data.source, "group_snapshot");
    assert.deepEqual(numbersOf(byModel.data), [20, 10]);
    const byNumber = new Map(byModel.data.items.map((item) => [item.number, item]));
    assert.equal(byNumber.get(10).categoryName, "功能");
    assert.ok(byNumber.get(10).features.some((item) => item.id === "mtp"));
    assert.equal(byNumber.get(20).category, "performance");
    assert.equal(byNumber.get(20).categoryName, "性能");
    assert.equal(byModel.data.items[0].merged, true);
    assert.equal(byModel.data.matched.model.id, "glm-5.2");
    assert.equal(byModel.data.window.start, "2026-09-24");
    assert.equal(byModel.data.window.end, "2026-10-23");
    assert.equal(byModel.data.window.days, 30);

    const ambiguous = await callTool(client, "search_community_prs", { group: "community", model: "GLM" });
    assert.equal(ambiguous.result.isError, undefined, ambiguous.text);
    assert.equal(ambiguous.data.ambiguous, true);
    assert.deepEqual(ambiguous.data.items, []);
    assert.deepEqual(ambiguous.data.candidates.map((item) => item.id).sort(), ["glm-5.2", "glm51"]);

    const byFeature = await callTool(client, "search_community_prs", { group: "community", feature: "mtp" });
    assert.deepEqual(numbersOf(byFeature.data), [10]);
    assert.equal(byFeature.data.matched.feature.id, "mtp");

    const intersection = await callTool(client, "search_community_prs", {
      group: "community", model: "Qwen3.5-27B", feature: "quant",
    });
    assert.deepEqual(numbersOf(intersection.data), [12]);

    const alias = await callTool(client, "search_community_prs", {
      group: "community", model: "GLM5.2", feature: "Performance",
    });
    assert.equal(alias.data.ambiguous, false);
    assert.deepEqual(alias.data.candidates, []);
    assert.equal(alias.data.matched.category, "performance");
    assert.equal(alias.data.matched.feature, null);
    assert.deepEqual(numbersOf(alias.data), [20]);

    const perf = await callTool(client, "search_community_prs", {
      group: "community", model: "GLM5.2", category: "性能",
    });
    assert.deepEqual(numbersOf(perf.data), [20]);
    assert.deepEqual(perf.data.relatedFeatures.map((item) => item.number), [10]);
    assert.equal(perf.data.relatedFeatures[0].categoryName, "功能");

    const missing = await callTool(client, "search_community_prs", { group: "community" });
    assert.equal(missing.result.isError, true);
    assert.equal(missing.data.error.code, "invalid_argument");

    const window = await callTool(client, "search_community_prs", {
      group: "community", feature: "mtp", days: 1,
    });
    assert.equal(window.data.window.start, "2026-10-23");
    assert.deepEqual(numbersOf(window.data), [10]);

    const extra = await callTool(client, "search_community_prs", {
      group: "community", model: "GLM5.2", url: "http://127.0.0.1:1",
    });
    assert.equal(extra.result.isError, true);
    assert.equal(extra.data.error.code, "invalid_argument");
    assert.match(extra.text, /不支持的参数/);
  } finally {
    await transport.close();
    await removeTempRoot(root);
  }
});

test("社区平台地址：成功来源、不可达回退与缺失原因区分", async () => {
  const root = await makeTempRoot();
  await addCommunityGroup(root, "withsnapshot");
  await writeManifest(root, "plain", { name: "无快照组" });
  const seen = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    seen.push({ pathname: url.pathname, model: url.searchParams.get("model"), days: url.searchParams.get("days") });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      generatedAt: "2026-10-22T23:00:15.146Z",
      window: { start: "2026-10-16", end: "2026-10-23", days: 7 },
      matched: { model: { id: "glm-5.2", name: "GLM-5.2", family: "GLM" }, feature: null, category: null },
      ambiguous: false,
      candidates: [],
      items: [{ number: 99, title: "platform item", titleZh: "", url: "https://example/99" }],
    }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const online = await connectServer({ env: { PAE_MCP_DATA_ROOT: root, PAE_MCP_COMMUNITY_URL: baseUrl } });
  try {
    const hit = await callTool(online.client, "search_community_prs", {
      group: "plain", model: "GLM5.2", days: 7,
    });
    assert.equal(hit.result.isError, undefined, hit.text);
    assert.equal(hit.data.source, "platform");
    assert.deepEqual(numbersOf(hit.data), [99]);
    assert.deepEqual(seen, [{ pathname: "/api/v1/community-daily/prs", model: "GLM5.2", days: "7" }]);

    const fallback = await callTool(online.client, "search_community_prs", {
      group: "withsnapshot", model: "GLM5.2",
    });
    assert.equal(fallback.data.source, "platform");
  } finally {
    await online.transport.close();
  }

  await new Promise((resolve) => server.close(resolve));
  const offline = await connectServer({ env: { PAE_MCP_DATA_ROOT: root, PAE_MCP_COMMUNITY_URL: baseUrl } });
  try {
    const fallback = await callTool(offline.client, "search_community_prs", {
      group: "withsnapshot", model: "GLM5.2",
    });
    assert.equal(fallback.result.isError, undefined, fallback.text);
    assert.equal(fallback.data.source, "snapshot_fallback");
    assert.ok(fallback.data.platformError, "应说明平台不可达原因");
    assert.deepEqual(numbersOf(fallback.data), [20, 10]);

    const unreachable = await callTool(offline.client, "search_community_prs", {
      group: "plain", model: "GLM5.2",
    });
    assert.equal(unreachable.result.isError, true);
    assert.equal(unreachable.data.error.code, "community_unreachable");
    assert.match(unreachable.data.error.message, /不可达/);
  } finally {
    await offline.transport.close();
  }

  const noSource = await connectServer({ env: { PAE_MCP_DATA_ROOT: root } });
  try {
    const none = await callTool(noSource.client, "search_community_prs", { group: "plain", model: "GLM5.2" });
    assert.equal(none.result.isError, true);
    assert.equal(none.data.error.code, "missing_data");
    assert.match(none.data.error.message, /未配置/);
  } finally {
    await noSource.transport.close();
    await removeTempRoot(root);
  }
});

test("社区快照异常与越界配置返回可读错误且不泄漏本地路径", async () => {
  const root = await makeTempRoot();
  const bad = await writeManifest(root, "badjson", {
    name: "坏快照",
    community: { path: "community/snapshot.json" },
  });
  await fsp.mkdir(path.join(bad, "community"), { recursive: true });
  await fsp.writeFile(path.join(bad, "community", "snapshot.json"), "{不是 JSON", "utf8");
  await writeManifest(root, "escape", { name: "越界", community: "../outside.json" });
  await fsp.writeFile(path.join(root, "outside.json"), JSON.stringify(COMMUNITY_STATE), "utf8");
  const { client, transport } = await connectServer({ env: { PAE_MCP_DATA_ROOT: root } });
  try {
    const invalid = await callTool(client, "search_community_prs", { group: "badjson", model: "GLM5.2" });
    assert.equal(invalid.result.isError, true);
    assert.equal(invalid.data.error.code, "invalid_snapshot");

    const escape = await callTool(client, "search_community_prs", { group: "escape", model: "GLM5.2" });
    assert.equal(escape.result.isError, true);
    assert.ok(["path_outside_root", "missing_data", "invalid_manifest"].includes(escape.data.error.code), escape.text);
    assert.equal(/[A-Za-z]:\\\\|outside\.json/.test(escape.text), false, escape.text);
  } finally {
    await transport.close();
    await removeTempRoot(root);
  }

  const badStartup = spawnSync(process.execPath, [BIN, "--community-url", "ftp://example.invalid"], {
    env: { ...process.env, PAE_MCP_COMMUNITY_URL: "", PAE_MCP_HTTP_TOKEN: TEST_HTTP_TOKEN },
    encoding: "utf8",
    timeout: 15000,
  });
  assert.notEqual(badStartup.status, 0);
  assert.match(badStartup.stderr, /只支持 http\/https/);
});

test("无数据组时仅配置平台地址或启动级快照也能查询，显式组仍校验", async (t) => {
  const root = await makeTempRoot();
  t.after(() => removeTempRoot(root));
  await addCommunityGroup(root, "withsnapshot");
  const startupSnapshot = path.join(root, "startup-snapshot.json");
  await fsp.writeFile(startupSnapshot, JSON.stringify(COMMUNITY_STATE), "utf8");
  let requests = 0;
  const server = http.createServer((req, res) => {
    requests += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      generatedAt: "2026-10-22T23:00:15.146Z",
      window: { start: "2026-10-16", end: "2026-10-23", days: 7 },
      matched: { model: { id: "glm-5.2", name: "GLM-5.2", family: "GLM" }, feature: null, category: null },
      ambiguous: false,
      candidates: [],
      items: [{ number: 77, title: "platform only", titleZh: "", url: "https://example/77" }],
    }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  let serverClosed = false;
  const closeServer = () => {
    if (serverClosed) return Promise.resolve();
    serverClosed = true;
    return new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(resolve);
    });
  };
  t.after(closeServer);
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const online = await connectServer({ env: { PAE_MCP_COMMUNITY_URL: baseUrl } });
  try {
    const hit = await callTool(online.client, "search_community_prs", { model: "GLM5.2", days: 7 });
    assert.equal(hit.result.isError, undefined, hit.text);
    assert.equal(hit.data.source, "platform");
    assert.equal(hit.data.group, undefined);
    assert.deepEqual(numbersOf(hit.data), [77]);
  } finally {
    await online.transport.close();
  }

  const startup = await connectServer({ env: { PAE_MCP_COMMUNITY_SNAPSHOT: startupSnapshot } });
  try {
    const snap = await callTool(startup.client, "search_community_prs", { model: "GLM5.2" });
    assert.equal(snap.result.isError, undefined, snap.text);
    assert.equal(snap.data.source, "startup_snapshot");
    assert.equal(snap.data.group, undefined);
    assert.deepEqual(numbersOf(snap.data), [20, 10]);
  } finally {
    await startup.transport.close();
  }

  const grouped = await connectServer({
    env: { PAE_MCP_DATA_ROOT: root, PAE_MCP_COMMUNITY_URL: baseUrl, PAE_MCP_COMMUNITY_SNAPSHOT: startupSnapshot },
  });
  try {
    const before = requests;
    const ghost = await callTool(grouped.client, "search_community_prs", { group: "ghost", model: "GLM5.2" });
    assert.equal(ghost.result.isError, true, ghost.text);
    assert.equal(ghost.data.error.code, "missing_group");
    assert.equal(requests, before, "显式组校验失败时不应访问平台");

    const preferred = await callTool(grouped.client, "search_community_prs", { group: "withsnapshot", model: "GLM5.2" });
    assert.equal(preferred.result.isError, undefined, preferred.text);
    assert.equal(preferred.data.source, "platform");
  } finally {
    await grouped.transport.close();
  }

  await closeServer();
  const offlineGrouped = await connectServer({
    env: { PAE_MCP_DATA_ROOT: root, PAE_MCP_COMMUNITY_URL: baseUrl, PAE_MCP_COMMUNITY_SNAPSHOT: startupSnapshot },
  });
  try {
    const preferred = await callTool(offlineGrouped.client, "search_community_prs", { group: "withsnapshot", model: "GLM5.2" });
    assert.equal(preferred.result.isError, undefined, preferred.text);
    assert.equal(preferred.data.source, "snapshot_fallback");
    assert.deepEqual(numbersOf(preferred.data), [20, 10]);
  } finally {
    await offlineGrouped.transport.close();
  }
});

test("平台响应超过字节上限（无 Content-Length）时拒绝并回退组快照", async (t) => {
  const root = await makeTempRoot();
  t.after(() => removeTempRoot(root));
  await addCommunityGroup(root, "withsnapshot");
  await writeManifest(root, "plain", { name: "无快照组" });
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json", "transfer-encoding": "chunked" });
    res.write("x".repeat(5 * 1024 * 1024));
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(resolve);
  }));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const { client, transport } = await connectServer({
    env: { PAE_MCP_DATA_ROOT: root, PAE_MCP_COMMUNITY_URL: baseUrl },
  });
  try {
    const fallback = await callTool(client, "search_community_prs", { group: "withsnapshot", model: "GLM5.2" });
    assert.equal(fallback.result.isError, undefined, fallback.text);
    assert.equal(fallback.data.source, "snapshot_fallback");
    assert.match(fallback.data.platformError, /大小上限/);
    assert.deepEqual(numbersOf(fallback.data), [20, 10]);

    const failed = await callTool(client, "search_community_prs", { group: "plain", model: "GLM5.2" });
    assert.equal(failed.result.isError, true, failed.text);
    assert.equal(failed.data.error.code, "community_unreachable");
    assert.match(failed.data.error.message, /大小上限/);
  } finally {
    await transport.close();
  }
});
