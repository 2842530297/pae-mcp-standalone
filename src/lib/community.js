import fsp from "node:fs/promises";
import fs from "node:fs";
import path from "node:path";
import { ToolError } from "../errors.js";
import { communityConfig } from "../config.js";
import { RUNTIME_ROOT } from "./runtime.js";
import { resolveGroupPath, safeReadGroupFile } from "../groups.js";

const FEATURES_PATH = path.join(RUNTIME_ROOT, "community-daily", "features.js");
const MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024;
const MAX_PLATFORM_BYTES = 4 * 1024 * 1024;
const CATEGORY_NAME = {
  bugfix: "修复",
  feature: "功能",
  performance: "性能",
  other: "其他",
};
const CATEGORY_ALIAS = {
  bugfix: "bugfix",
  bug: "bugfix",
  "修复": "bugfix",
  feature: "feature",
  "功能": "feature",
  performance: "performance",
  perf: "performance",
  "性能": "performance",
  other: "other",
  "其他": "other",
};

let featureCache = null;

export function loadFeatures() {
  if (featureCache) return featureCache;
  let text;
  try {
    text = fs.readFileSync(FEATURES_PATH, "utf8");
  } catch {
    throw new ToolError("feature_catalog_error", "读取特性目录失败");
  }
  featureCache = parseFeatures(text);
  return featureCache;
}

export function parseFeatures(src) {
  const calls = (src.match(/feature\(\s*"/g) || []).length;
  const re = /feature\(\s*"([^"]+)"\s*,\s*"([^"]*)"\s*,\s*"([^"]*)"\s*,\s*"(?:\\.|[^"\\])*"\s*,\s*.+?\s*,\s*\/((?:\\.|[^/])*)\/([a-z]*)/g;
  const found = [];
  let match;
  while ((match = re.exec(src)) !== null) found.push(match);
  if (calls === 0 || found.length !== calls) {
    throw new ToolError("feature_catalog_error", `特性目录解析不完整（${found.length}/${calls}）`);
  }
  const out = [];
  const seen = new Set();
  for (const [, id, title, english, pattern, flags] of found) {
    if (seen.has(id)) throw new ToolError("feature_catalog_error", `特性目录存在重复 id：${id}`);
    seen.add(id);
    const body = pattern.replace(/\\\//g, "/");
    let compiled;
    try {
      compiled = new RegExp(body, flags.includes("i") ? "i" : "");
    } catch (error) {
      throw new ToolError("feature_catalog_error", `特性 ${id} 的正则无法编译`);
    }
    out.push({
      id,
      title,
      english,
      pattern: compiled,
      public() { return { id, title, english }; },
    });
  }
  return out;
}

function todayOf(state) {
  const today = state && typeof state.today === "object" && state.today ? state.today : {};
  const day = typeof today.day === "string" ? today.day : "";
  if (day.length >= 10) return day.slice(0, 10);
  const stamp = state && typeof state.generatedAt === "string" ? state.generatedAt : "";
  return stamp.length >= 10 ? stamp.slice(0, 10) : "";
}

function dayShift(day, delta) {
  const [y, m, d] = day.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d + delta));
  return date.toISOString().slice(0, 10);
}

function normName(text) {
  return String(text || "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

function merged(item) {
  return Boolean(item.mergedAt || item.progressAction === "merged");
}

function labelsOf(item) {
  if (!Array.isArray(item.labels)) return [];
  return item.labels.filter((label) => typeof label === "string" && label.trim());
}

export function prCategory(title, titleZh, labels) {
  const text = `${title} ${titleZh} ${(labels || []).join(" ")}`;
  if (/【文档】|\[doc\]|documentation/i.test(text)) return "other";
  if (/【缺陷】|\[bug|bugfix|\bbug\b/i.test(text)) return "bugfix";
  if (/提问|咨询|\bquestion\b/i.test(text)) return "other";
  if (/性能|perf|optim|吞吐/i.test(text)) return "performance";
  if (/功能|feat|feature|enhancement|\brfc\b/i.test(text)) return "feature";
  return "other";
}

function collectRows(state) {
  const history = state.history && typeof state.history === "object" ? state.history : {};
  const groups = Array.isArray(history.groups) ? history.groups : [];
  const rows = new Map();
  for (const group of groups) {
    if (!group || typeof group !== "object") continue;
    const gid = String(group.id || "");
    const gname = String(group.name || "");
    const family = String(group.family || "");
    const days = Array.isArray(group.days) ? group.days : [];
    for (const bucket of days) {
      if (!bucket || typeof bucket !== "object") continue;
      const day = String(bucket.day || "");
      const items = Array.isArray(bucket.items) ? bucket.items : [];
      for (const item of items) {
        if (!item || typeof item !== "object" || item.kind !== "pr") continue;
        const number = Number(item.number);
        if (!Number.isFinite(number) || !Number.isInteger(number)) continue;
        let row = rows.get(number);
        if (!row) {
          row = {
            number,
            title: String(item.title || ""),
            titleZh: String(item.titleZh || ""),
            url: String(item.url || ""),
            day,
            merged: merged(item),
            labels: labelsOf(item),
            models: [],
            families: [],
            groups: new Set(),
          };
          rows.set(number, row);
        } else if (day && (!row.day || day > row.day)) {
          row.day = day;
          row.merged = row.merged || merged(item);
        } else {
          row.merged = row.merged || merged(item);
        }
        row.groups.add(gid);
        if (gid !== "platform" && gname && !row.models.includes(gname)) row.models.push(gname);
        if (gid !== "platform" && family && family !== "平台与通用" && !row.families.includes(family)) {
          row.families.push(family);
        }
      }
    }
  }
  return Array.from(rows.values());
}

function matchableGroups(state) {
  const history = state.history && typeof state.history === "object" ? state.history : {};
  const groups = Array.isArray(history.groups) ? history.groups : [];
  return groups.filter((item) => item && typeof item === "object" && String(item.id || "") !== "platform");
}

function groupKeys(group) {
  const keys = [];
  for (const raw of [group.id, group.name]) {
    const key = normName(raw);
    if (key && !keys.includes(key)) keys.push(key);
  }
  return keys;
}

function publicGroup(group) {
  return { id: String(group.id || ""), name: String(group.name || ""), family: String(group.family || "") };
}

function matchModel(groups, query) {
  const q = normName(query);
  if (!q) return { group: null, many: [] };
  const exact = groups.filter((group) => groupKeys(group).includes(q));
  if (exact.length === 1) return { group: exact[0], many: [] };
  if (exact.length > 1) return { group: null, many: exact };
  const longer = [];
  for (const group of groups) {
    const best = Math.max(0, ...groupKeys(group).filter((key) => q.startsWith(key)).map((key) => key.length));
    if (best) longer.push({ score: best, group });
  }
  if (longer.length) {
    const top = Math.max(...longer.map((item) => item.score));
    const chosen = longer.filter((item) => item.score === top).map((item) => item.group);
    if (chosen.length === 1) return { group: chosen[0], many: [] };
    return { group: null, many: chosen };
  }
  const broader = groups.filter((group) => groupKeys(group).some((key) => key.startsWith(q)));
  if (broader.length === 1) return { group: broader[0], many: [] };
  return { group: null, many: broader };
}

function matchFeature(features, query) {
  const q = query.trim().toLowerCase();
  const exact = features.filter((feat) => q === feat.id.toLowerCase() || q === feat.title.toLowerCase()
    || q === feat.english.toLowerCase());
  const chosen = exact.length ? exact : features.filter((feat) => feat.id.toLowerCase().includes(q)
    || feat.title.toLowerCase().includes(q) || feat.english.toLowerCase().includes(q));
  if (chosen.length === 1) return { feature: chosen[0], many: [] };
  return { feature: null, many: chosen };
}

function hitFeatures(row, catalog) {
  const text = `${row.title} ${row.titleZh}`;
  return catalog.filter((feat) => feat.pattern.test(text)).map((feat) => ({ id: feat.id, title: feat.title }));
}

function publicPr(row, catalog) {
  const category = prCategory(row.title, row.titleZh, row.labels);
  return {
    number: row.number,
    title: row.title,
    titleZh: row.titleZh,
    url: row.url,
    day: row.day,
    merged: Boolean(row.merged),
    category,
    categoryName: CATEGORY_NAME[category],
    features: hitFeatures(row, catalog),
    models: row.models.slice(),
    families: row.families.slice(),
  };
}

export function queryPrs(state, options = {}, featuresOverride) {
  const modelQ = String(options.model || "").trim();
  const featureInput = String(options.feature || "").trim();
  const categoryInput = String(options.category || "").trim();
  if (!modelQ && !featureInput && !categoryInput) {
    return { status: 400, body: { error: "model or feature is required" } };
  }
  const daysN = options.days === undefined || options.days === null ? 30 : Number(options.days);
  const limitN = options.limit === undefined || options.limit === null ? 10 : Number(options.limit);
  const days = daysN >= 1 && daysN <= 30 ? daysN : (daysN > 30 ? 30 : 1);
  const limit = limitN >= 1 && limitN <= 20 ? limitN : (limitN > 20 ? 20 : 1);
  const catalog = featuresOverride || loadFeatures();
  let featureQ = featureInput;
  let categoryQ = categoryInput;
  const today = todayOf(state);
  const start = today ? dayShift(today, -(days - 1)) : "";
  let rows = collectRows(state);
  if (start && today) rows = rows.filter((row) => row.day && start <= row.day && row.day <= today);
  if (featureQ && !categoryQ && CATEGORY_ALIAS[featureQ.toLowerCase()]) {
    categoryQ = featureQ;
    featureQ = "";
  }
  const matchedCategory = categoryQ ? (CATEGORY_ALIAS[categoryQ.toLowerCase()] || "") : "";
  let note = "";
  if (categoryQ && !matchedCategory) note = "没有这个分类。模型页上的词条是修复、功能、性能、其他。";
  let candidates = [];
  let ambiguous = false;
  let matchedModel = null;
  let matchedFeature = null;
  if (modelQ) {
    const result = matchModel(matchableGroups(state), modelQ);
    if (result.many.length) {
      ambiguous = true;
      candidates = result.many.map(publicGroup);
    } else if (!result.group) {
      rows = [];
    } else {
      matchedModel = publicGroup(result.group);
      rows = rows.filter((row) => row.groups.has(matchedModel.id));
    }
  }
  if (featureQ && !ambiguous) {
    const result = matchFeature(catalog, featureQ);
    if (!result.feature && result.many.length) {
      ambiguous = true;
      candidates = result.many.map((item) => item.public());
      rows = [];
    } else if (!result.feature) {
      note = "没有这个特性。功能、性能、修复是模型页上的分类，请用 category。";
      if (!matchedModel) rows = [];
    } else {
      matchedFeature = result.feature.public();
      const pattern = result.feature.pattern;
      rows = rows.filter((row) => pattern.test(`${row.title} ${row.titleZh}`));
    }
  }
  let scopedRows = rows.slice();
  if (matchedCategory && !ambiguous) {
    rows = rows.filter((row) => prCategory(row.title, row.titleZh, row.labels) === matchedCategory);
  }
  rows.sort((a, b) => (b.day > a.day ? 1 : b.day < a.day ? -1 : b.number - a.number));
  if (ambiguous) rows = [];
  const body = {
    generatedAt: state.generatedAt,
    window: { start, end: today, days },
    matched: { model: matchedModel, feature: matchedFeature, category: matchedCategory || null },
    ambiguous,
    candidates,
    items: rows.slice(0, limit).map((row) => publicPr(row, catalog)),
  };
  if (matchedCategory === "performance" && !matchedFeature && !ambiguous) {
    const related = scopedRows.filter((row) => prCategory(row.title, row.titleZh, row.labels) !== "performance"
      && hitFeatures(row, catalog).length > 0);
    related.sort((a, b) => (b.day > a.day ? 1 : b.day < a.day ? -1 : b.number - a.number));
    body.relatedFeatures = related.slice(0, limit).map((row) => publicPr(row, catalog));
  }
  if (note) body.note = note;
  return { status: 200, body };
}

function parseSnapshot(raw) {
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new ToolError("invalid_snapshot", "社区日报快照不是合法 JSON");
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new ToolError("invalid_snapshot", "社区日报快照格式不正确");
  }
  return data;
}

async function readGroupSnapshot(loaded, section) {
  if (typeof section === "string") {
    const file = await resolveGroupPath(loaded, section);
    const info = await safeReadGroupFile(loaded, file, MAX_SNAPSHOT_BYTES, "社区日报快照");
    return parseSnapshot(info.buffer.toString("utf8"));
  }
  if (section && typeof section === "object" && typeof section.path === "string") {
    const file = await resolveGroupPath(loaded, section.path);
    const info = await safeReadGroupFile(loaded, file, MAX_SNAPSHOT_BYTES, "社区日报快照");
    return parseSnapshot(info.buffer.toString("utf8"));
  }
  throw new ToolError("invalid_manifest", "community 配置必须是路径字符串或 {path,name}");
}

async function readStartupSnapshot(snapshotPath) {
  const abs = path.resolve(snapshotPath);
  let stat;
  try {
    stat = await fsp.stat(abs);
  } catch {
    throw new ToolError("missing_data", "配置的社区日报快照文件不存在");
  }
  if (!stat.isFile()) throw new ToolError("missing_data", "配置的社区日报快照不是文件");
  if (stat.size > MAX_SNAPSHOT_BYTES) throw new ToolError("input_too_large", "社区日报快照超过大小上限");
  return parseSnapshot(await fsp.readFile(abs, "utf8"));
}

async function queryPlatform(url, options) {
  let base;
  try {
    base = new URL(url);
  } catch {
    throw new ToolError("invalid_config", "社区服务地址不是合法 URL");
  }
  if (base.protocol !== "http:" && base.protocol !== "https:") {
    throw new ToolError("invalid_config", "社区服务地址只支持 http/https");
  }
  const endpoint = new URL("/api/v1/community-daily/prs", base);
  for (const key of ["model", "feature", "category", "days", "limit"]) {
    if (options[key] !== undefined && options[key] !== null && options[key] !== "") {
      endpoint.searchParams.set(key, String(options[key]));
    }
  }
  let response;
  try {
    response = await fetch(endpoint, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    throw new ToolError("community_unreachable", "社区服务不可达（连接失败或超时）");
  }
  if (!response.ok) {
    throw new ToolError("community_unreachable", `社区服务返回 HTTP ${response.status}`);
  }
  const data = await readLimitedJson(response, MAX_PLATFORM_BYTES);
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new ToolError("community_unreachable", "社区服务响应格式不正确");
  }
  return data;
}

async function readLimitedJson(response, limit) {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) {
    if (response.body) {
      try {
        await response.body.cancel();
      } catch {
        // 连接已关闭时取消失败无需处理
      }
    }
    throw new ToolError("community_unreachable", `社区服务响应超过大小上限（${limit} 字节）`);
  }
  if (!response.body) throw new ToolError("community_unreachable", "社区服务响应为空");
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        throw new ToolError("community_unreachable", `社区服务响应超过大小上限（${limit} 字节）`);
      }
      chunks.push(Buffer.from(value));
    }
  } catch (error) {
    if (error instanceof ToolError) throw error;
    throw new ToolError("community_unreachable", "读取社区服务响应失败或超时");
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new ToolError("community_unreachable", "社区服务响应不是合法 JSON");
  }
}

async function tryGroupSnapshot(loaded) {
  if (!loaded) return null;
  const section = loaded.manifest.community;
  if (!section) return null;
  return readGroupSnapshot(loaded, section);
}

export async function searchCommunityPrs(loaded, options) {
  const cfg = communityConfig();
  const groupName = loaded ? loaded.group : null;
  const wants = {
    model: options.model || undefined,
    feature: options.feature || undefined,
    category: options.category || undefined,
    days: options.days,
    limit: options.limit,
  };
  let platformError = null;
  if (cfg.url) {
    try {
      const body = await queryPlatform(cfg.url, wants);
      return { ok: true, ...(groupName ? { group: groupName } : {}), source: "platform", ...body };
    } catch (error) {
      if (!(error instanceof ToolError) || error.code !== "community_unreachable") throw error;
      platformError = error;
    }
  }
  const groupState = await tryGroupSnapshot(loaded);
  const state = groupState || (cfg.snapshot ? await readStartupSnapshot(cfg.snapshot) : null);
  if (state) {
    const result = queryPrs(state, options);
    if (result.status !== 200) {
      throw new ToolError("invalid_argument", result.body.error || "社区查询参数不合法");
    }
    const out = {
      ok: true,
      ...(groupName ? { group: groupName } : {}),
      source: platformError ? "snapshot_fallback" : (groupState ? "group_snapshot" : "startup_snapshot"),
      ...result.body,
    };
    if (platformError) out.platformError = platformError.message;
    return out;
  }
  if (platformError) throw platformError;
  throw new ToolError("missing_data", cfg.url
    ? "社区服务不可达，且没有配置本地同格式快照"
    : "未配置社区日报服务地址或本地同格式快照（community 清单 / PAE_MCP_COMMUNITY_SNAPSHOT / PAE_MCP_COMMUNITY_URL）");
}
