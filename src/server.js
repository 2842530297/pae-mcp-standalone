import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { errorResult, safeErrorMessage, ToolError } from "./errors.js";
import { validateArgs } from "./validate.js";
import { TOOLS } from "./tools/definitions.js";
import { HANDLERS } from "./tools/handlers.js";
import { injectWebContext } from "./lib/web-context.js";
import { registerModelStructureResources } from "./tools/model-structure.js";

const toolByName = new Map(TOOLS.map((tool) => [tool.name, tool]));

function logError(context, error) {
  const code = error instanceof ToolError ? error.code : "internal_error";
  process.stderr.write(`pae-mcp error context=${context} code=${code} message=${safeErrorMessage(error)}\n`);
}

export async function callTool(name, rawArgs) {
  const tool = toolByName.get(name);
  if (!tool) {
    const error = new ToolError("unknown_tool", `未知工具：${name}`);
    return { isError: true, ...errorResult(error) };
  }
  try {
    const args = await injectWebContext(name, validateArgs(tool.inputSchema, rawArgs));
    const handler = HANDLERS[name];
    if (!handler) throw new ToolError("not_implemented", `工具 ${name} 尚未实现`);
    const result = await handler(args);
    return { isError: false, result };
  } catch (error) {
    logError(name, error);
    const mapped = errorResult(error);
    if (!(error instanceof ToolError)) {
      mapped.result.error.message = safeErrorMessage(error);
    }
    return { isError: true, ...mapped };
  }
}

function toCallResult(outcome) {
  const payload = outcome.result;
  const content = [{ type: "text", text: JSON.stringify(payload) }];
  if (payload.artifact) {
    const { uri, name, title, mimeType } = payload.artifact;
    content.push({ type: "resource_link", uri, name, title, mimeType });
  }
  return {
    content,
    structuredContent: payload,
    ...(outcome.isError ? { isError: true } : {}),
  };
}

export function createServer(workbenchUrl) {
  const instructions =
    "PAE 平台 MCP。涉及「当前 / 指代」网页内容时，先调用 get_web_context 获取配对状态与当前页面，再按需 activate_skill(id) / read_skill_file 后调用对应领域工具。"
    + "问「数据组里有什么 / 挂了哪些文件」时调用 get_workbench_mounts（即使数据根未登记，只要网页持有挂载信息就能返回清单与本地登记状态）。"
    + "问某个模型的结构、网络层或前向算子路径，直接调用 get_model_structure；无需数据根或网页配对。返回 text/html 资源链接，可经 resources/read 读取独立 HTML。"
    + "独立工作台使用 get_workbench 获得访问链接和当前挂载，manage_workbench 管理组，无需配对。"
    + "指定模型与芯片询问推理显存或 KV 容量，调用 get_memory_calculator 并读取 HTML 展示，无需网页配对。"
    + "需要交互式调度仿真、图表或基线对比时，调用 get_scheduler_simulator 并读取独立 HTML。"
    + "需要交互式负载分析、Profiling 分层结构或算子时间线时，调用 get_workload_analyzer 并读取独立 HTML。"
    + "需要交互式 Host 线程统计或 CPU 调度时间线时，调用 get_host_analyzer 并读取独立 HTML。"
    + "需要工作台的使用说明和图文案例时，调用 get_usage_guide 并读取 HTML。"
    + "试算与正式应用分离：simulate_scheduler / estimate_memory 只做本地 what-if、不改网页表单；"
    + "要让网页写入准确值并重新仿真，用 apply_scheduler_params / apply_memory_params，回执含实际应用值、done、preempts 与带单位 s 的 TTFT/TPOT 均值及 p50/p90/p99 尾延迟。"
    + "显存估算（estimate_memory）的 concurrency 区：effective 是受 KV 容量与 max_num_seqs 共同约束的有效并发，memory 是按 KV 容量可达的并发，"
    + "max_num_seqs 是配置的服务端批宽上限；concurrency.vllm / max_model_len_vllm 只是 vLLM 参考口径，不是有效上限。"
    + "未配对时先提示配对；只有显式传入 group 或计算参数时才脱离当前网页独立分析，避免静默默认本地数据。";
  const server = new Server(
    { name: "pae-mcp", version: "1.0.0" },
    { capabilities: { tools: { listChanged: false }, resources: {} }, instructions },
  );
  registerModelStructureResources(server);
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params || {};
    const outcome = await callTool(name, args);
    if (name === "get_workbench" && !outcome.isError && workbenchUrl) outcome.result.url = workbenchUrl;
    return toCallResult(outcome);
  });
  return server;
}
