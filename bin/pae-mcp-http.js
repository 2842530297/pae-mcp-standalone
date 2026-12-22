#!/usr/bin/env node
/* pae-mcp-http.js — Streamable HTTP /mcp 入口（默认绑定 127.0.0.1:8787，强制 Bearer）。 */
import { startHttpServer } from "../src/http-server.js";

let instance = null;
let shuttingDown = false;

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  process.stderr.write(`pae-mcp-http 收到 ${signal}，正在关闭会话与服务器\n`);
  try {
    if (instance) await instance.close();
  } catch (error) {
    process.stderr.write(`pae-mcp-http 关闭失败：${error && error.message ? error.message : error}\n`);
    process.exit(1);
  }
  process.exit(0);
}

process.on("SIGTERM", () => { void shutdown("SIGTERM"); });
process.on("SIGINT", () => { void shutdown("SIGINT"); });

startHttpServer()
  .then((server) => {
    instance = server;
    process.stderr.write(`pae-mcp-http 已启动 ${server.url} 会话上限=${server.config.maxSessions}\n`);
  })
  .catch((error) => {
    process.stderr.write(`pae-mcp-http 启动失败：${error && error.message ? error.message : error}\n`);
    process.exit(1);
  });
