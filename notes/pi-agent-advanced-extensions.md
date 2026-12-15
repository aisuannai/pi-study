# pi Agent 高级扩展清单（SDK 1.6.1）

> 记录日期：2026-12-15
> 适用版本：`@earendil-works/pi-coding-agent` 1.6.1
> 定位：**基础篇学完再回来按单领货**。每条只给「解决什么问题 / 关键契约 / 怎么验收 / 状态」，不代写完整实现。
> 已写过的四类（工具护栏 `tool_call`/`tool_result`、输入改写 `input`、上下文注入 `context`、按角色改 system `context_with_system`）不在此清单，见：
> - `src/tools/inspection-guard.ts` + `src/kecheng/dynamic-user-extension.ts`
> - `src/tools/inspection-policy.ts` + `src/kecheng/dynamic-user-policy.ts`

## 相关笔记

- [[pi-agent-events]] —— 事件流基础笔记：41 个事件里基础篇常看的时序、stopReason 分支、订阅模板（本文假设你已经读过它）。
- [[stage1-events]] —— 一次真实运行的事件时序与体积实测（SDK 1.5.0）。

## 0. 先划界：什么算「高级」

基础篇（会话 / 模型 / 工具 / loader / 多用户 / 会话文件 / SSE）覆盖日常 90% 的代码。剩下的扩展分成四块，都是「横切面」或「平台化」：

| 块 | 什么时候需要 | 优先级 |
|---|---|---|
| 1. 记忆与生命周期 | 会话变长要压缩、空闲要续跑、审计要落盘 | 高（紧接着基础篇学） |
| 2. 入口与命令 | 把 `/role` `/报告` 从 CLI 手写搬进扩展、主动触发 | 高 |
| 3. 可观测与计费 | 多租户平台、云 Agent 按用户算账 | 中高 |
| 4. 接入与隔离 | 接本地模型/MCP、按租户给资源、CLI/TUI 专属能力 | 用到再做 |

规矩不变：**扩展只放横切关注点（权限、审计、上下文、生命周期），业务逻辑留给工具和服务端。**

---

## 1. 记忆与生命周期

### 1.1 `session_before_compact` / `session_compact` / `session_compact_failed`

- **解决什么问题**：会话太长要压缩。SDK 自己会摘，但往往要保留业务关键状态（当前任务号、用户偏好）；也要知道压缩何时发生、是否失败。
- **关键契约**：
  - `session_before_compact`：`event.preparation`、`event.branchEntries`、`event.reason`（`manual` / `threshold` / `overflow`）、`event.willRetry`、`event.signal`；返回 `{ cancel?: boolean, compaction?: CompactionResult }`——可以叫停，也可以直接给出自己的摘要。
  - `session_compact`：`compactionEntry`、`fromExtension`、`reason`、`willRetry`。
  - `session_compact_failed`：`errorMessage?`（非中止原因）、`aborted`、`willRetry`、`fromExtension`。
  - 压缩落盘是**追加**一条 `compaction` 条目（带 `firstKeptEntryId`），老行不删（`session-manager.js:905`）。
- **验收实验**：长对话把上下文撑到阈值 → JSONL 多出一条 `compaction`；`firstKeptEntryId` 之前的老消息还在文件里；压缩前后打印消息条数对照。
- **状态**：⏳ 待写（高级篇第一顺位）

### 1.2 `appendEntry(customType, data)`

- **解决什么问题**：落盘但不进模型上下文。审计流水、业务状态、埋点。
- **关键契约**：写入 JSONL 的 `type: "custom"` 条目；**不会自动喂回模型**，要读出来得自己用 `sessionManager` 或 `read` 拿。
- **验收实验**：调一次 `appendEntry` → `/state` 看不到它出现在模型消息里，但 JSONL 里有 `custom` 行。
- **状态**：⏳ 待写

### 1.3 `agent_before_settle` / `agent_settled`

- **解决什么问题**：
  - `agent_settled { aborted }`：这一轮**真正结束**（无重试、无压缩、无排队）——用来判断“空闲”，SSE 关流、触发下一步都靠它。
  - `agent_before_settle`：结束前最后一次机会，返回 `{ entries?, continue? }`——`continue: true` 可以再要一次模型请求。
- **关键契约**：`agent_settled` 只观察（返回值忽略）；`agent_before_settle` 读 `BoundaryResult`。
- **验收实验**：`abort()` 后 `agent_settled.aborted === true`；在 `before_settle` 返回 `continue: true` 一次，看是否多一次请求（注意别造成死循环）。
- **状态**：⏳ 待写

### 1.4 `turn_end` / `message_end`（收尾改写）

- **解决什么问题**：统一输出格式、脱敏、给最终回答记用量。
- **关键契约**：`turn_end` 读 `BoundaryResult`；`message_end` 返回 `{ message }` 可替换最终消息（必须保持原 role，否则报扩展错误并忽略）。替换会**原地改这条消息并跟着落盘**（`agent-session.js` 的 `_replaceMessageInPlace`），所以下一轮历史里有。
- **验收实验**：在 `message_end` 把 assistant 文本末尾加标记，看下一轮历史里是否带标记（会持久化——这就是与 `context` 的区别）。
- **状态**：🅿️ 用到再写

### 1.5 会话树/切换：`session_before_switch` / `session_before_fork` / `session_before_tree` / `session_tree` / `session_shutdown`

- **解决什么问题**：产品有“会话列表 / 分叉 / 回退到某条消息”时，控制是否允许、给分支摘要、清理资源。
- **关键契约**：`before_*` 返回 `{ cancel?: boolean, ... }`；`session_before_tree` 可覆盖摘要与说明。
- **验收实验**：有会话管理 UI 后再做；SDK 自建场景基本用不到。
- **状态**：🅿️ 可选

---

## 2. 入口与命令

### 2.1 `registerCommand` + `ExtensionCommandContext`

- **解决什么问题**：把 `/role`、`/报告` 从 CLI 手写拦截变成正式扩展命令；命令里能做会话操作。
- **关键契约**：`pi.registerCommand(name, { description?, getArgumentCompletions?, handler(args, ctx) })`；`ctx` 额外有 `waitForIdle()`、`newSession()`、`fork()`、`navigateTree()`、`switchSession()`、`reload()`。
- **和 `input` 的先后**：以 `/` 开头先查扩展命令（`agent-session.js:1713`），没命中才进 `input`（`:1744`）。
- **验收实验**：注册 `/role`，`session.prompt("/role 审核员")` 被命令吃掉、不产生模型请求；`/policy` 能看到角色变了。
- **状态**：⏳ 待写（把现有 CLI 手写命令搬进来就是最好练习）

### 2.2 `registerFlag` / `getFlag`

- **解决什么问题**：CLI 开关，比如 `--readonly`、`--debug`。
- **关键契约**：`boolean` 或 `string` 两种；注册后 `pi.getFlag("name")` 读值。
- **验收实验**：加 `--debug` 后钩子里多打印调试行。
- **状态**：🅿️ 可选（Web 产品用配置项，不用 CLI flag）

### 2.3 `sendMessage` / `sendUserMessage`

- **解决什么问题**：**让 Agent 主动开口**——定时任务、告警触发、命令执行后触发下一轮。
- **关键契约**：
  - `pi.sendMessage({ customType, content, display?, details? }, { triggerTurn?, deliverAs? })`：发自定义消息，可选触发一轮。
  - `pi.sendUserMessage(content, { deliverAs?: "steer"|"followUp", expandPromptTemplates? })`：以用户身份发，**必定触发一轮**；流式中要指定 `deliverAs`。
- **验收实验**：命令里 `await ctx.waitForIdle()` 后 `sendUserMessage("再总结一下")`，看是否自动开始新一轮；配合 `agent_settled` 做“完成后再跑一次”。
- **状态**：⏳ 待写（数字员工/自动化的关键）

### 2.4 `before_agent_start`

- **解决什么问题**：每次运行开始注入一条一次性自定义消息、或**只对本次运行**临时替换 system prompt。
- **关键契约**：返回 `{ message?, systemPrompt? }`；`systemPrompt` 只影响这次运行、不写回会话。
- **验收实验**：注入一条“本轮只读”消息，看它是否出现在 `message_start` 且只出现一次（对比 `context` 每次请求都跑）。
- **状态**：⏳ 待写（比 `context_with_system` 更轻的一次性场景）

---

## 3. 可观测与计费（云 Agent 底座）

### 3.1 `before_provider_headers`

- **解决什么问题**：给真实 HTTP 请求注入租户 ID、trace ID；删掉不该发的头。
- **关键契约**：**原地改 `event.headers`**，返回值忽略；值为 `null` 删除该头。
- **验收实验**：注入 `x-tenant: zhangsan`，用本地 mock/代理抓请求头验证。
- **状态**：⏳ 待写

### 3.2 `before_provider_request`

- **解决什么问题**：审计“最终到底发了什么”、按租户改模型参数/温度、算 token 预算。
- **关键契约**：`event.payload`；返回值非 `undefined` 就**整体替换** payload（返回 `undefined` 表示不改）。
- **验收实验**：打印 payload 里的 model、messages 条数、tools 名，和 `/state` 对照。
- **状态**：⏳ 待写（教程 advanced J.5 已有 dump 示例，可先用）

### 3.3 `after_provider_response`

- **解决什么问题**：记录每次响应状态码、耗时、失败重试；配 `before_provider_request` 做成本/可用性监控。
- **关键契约**：`{ status, headers }`；**每个 HTTP 响应都触发**（含错误响应和重试）。
- **验收实验**：故意配错 key 或断网，看错误响应也触发。
- **状态**：⏳ 待写

### 3.4 `provider_stream_event` / `cache_warming_decision`

- **解决什么问题**：调试模型流式输出的原始事件；控制 prompt 缓存预热决策。
- **关键契约**：`provider_stream_event` 只观察（`provider`/`api`/`model`/`data`）；`cache_warming_decision` 返回决策结果。
- **状态**：🅿️ 可选（排障用）

---

## 4. 工具、模型接入与权限收放

### 4.1 `setActiveTools` / `getActiveTools` + 工具 `exposure`

- **解决什么问题**：按角色/租户**真正**收放工具（不是只改提示词）。当前 `/role` 只换规则文本，工具集仍是登录用户的——这就是下一步。
- **关键契约**：
  - `pi.setActiveTools(names)`：影响“声明给模型看的工具集”（未知/隐藏工具被忽略）。
  - `defineTool` 可设 `exposure`: `direct`（默认，声明并可调）/ `model-only`（声明但只给编排）/ `codemode` / `deferred` / `hidden`。
- **验收实验**：切换到审核员时 `setActiveTools(["generate_inspection_report"])`，让模型试调 `run_inspection_task` → 它看不到这个工具。
- **状态**：⏳ 待写（和已有 `/role` 直接衔接）

### 4.2 `registerTool`

- **解决什么问题**：由扩展动态注册工具（按租户/开关决定装不装），区别于 session 创建时传 `customTools`。
- **关键契约**：`pi.registerTool(defineTool({...}))`；加载期注册即可用（同名冲突/替换由扩展自身的 `replaceable`、`hidden` 字段控制，不是 `registerTool` 的参数）。
- **验收实验**：只在某角色下注册某工具，`/tools` 列表随角色变化。
- **状态**：🅿️ 用到再写（现有 `customTools` 已够学习用）

### 4.3 `registerProvider` / `registerVirtualModel`

- **解决什么问题**：接本地模型（如你机器上的 llama.cpp）、代理网关、OAuth；一个虚拟模型名按请求路由到不同物理模型。
- **关键契约**：`registerProvider(name, { baseUrl, apiKey, api, models, oauth?, streamSimple? })`；`unregisterProvider` 恢复内置；虚拟模型 `route(request, ctx)`。
- **验收实验**：用教程 advanced 里的本地 mock 或真实本地模型跑通一次 `getModel`；看 `model_change` 条目。
- **状态**：🅿️ 可选（需要接私有模型时再做）

### 4.4 `registerMcpServer` / `getMcpServers`

- **解决什么问题**：会话内动态挂 MCP server（不落 `mcp.json`）。
- **关键契约**：加载期注册在 `session_start` 连接；同名 `mcp.json` 优先；`unregisterMcpServer` 关闭连接。
- **状态**：🅿️ 可选（多数场景改 `mcp.json` 更简单）

---

## 5. 资源隔离、协作与 CLI/TUI 专属

### 5.1 `resources_discover`

- **解决什么问题**：多租户按用户追加 skill / prompt template / theme 路径。
- **关键契约**：`session_start` 之后触发；返回 `{ skillPaths?, promptPaths?, themePaths? }`。
- **验收实验**：给某用户额外目录，`loader.getSkills()` 里多出对应 skill。
- **状态**：🅿️ 可选（做企业隔离时再做）

### 5.2 `events`（扩展间事件总线）

- **解决什么问题**：扩展超过 3 个、需要互相通知（例如策略扩展通知审计扩展）。
- **关键契约**：`pi.events.emit(channel, data)` / `pi.events.on(channel, handler)`（返回取消订阅）。
- **状态**：🅿️ 可选

### 5.3 `project_trust` / `user_bash`

- **解决什么问题**：`project_trust` 决定项目本地扩展/资源是否可信；`user_bash` 拦截用户手动 `!cmd`（CLI 专属）。
- **状态**：🅿️ CLI/企业场景再说

### 5.4 渲染与交互（只对 TUI / RPC 模式有意义）

`registerMessageRenderer`、`registerEntryRenderer`、`registerMarkdownTransformer`、`registerToolRenderer`、`registerShortcut`、`ctx.ui.select/confirm/input/notify/setStatus/setWidget/editor/custom`。

- **提醒**：SDK 自建 CLI/Web 没有 TUI，`ctx.ui` 不可用或需要自己桥接；**Web 产品跳过整块**。
- **状态**：❌ 不学（除非你做终端产品）

---

## 6. 建议攻关顺序与验收标准

| 顺序 | 内容 | 验收一句话 | 状态 |
|---|---|---|---|
| 1 | `session_before_compact` + `session_compact` + `appendEntry` | 长对话压缩后 JSONL 出现 `compaction`，老消息没删；审计条目落盘但不进模型 | ⏳ |
| 2 | `registerCommand` + `sendUserMessage` + `before_agent_start` | `/role` 走注册命令不花 token；命令能驱动新一轮；开场消息只出现一次 | ⏳ |
| 3 | `before_provider_headers` + `before_provider_request` + `after_provider_response` | 真实请求带租户头；能打印最终 payload；错误响应也有记录 | ⏳ |
| 4 | `setActiveTools` 按角色收工具 | 审核员看不见 `run_inspection_task` | ⏳ |
| 5 | 其余（provider / mcp / resources_discover / events） | 有真实需求再按单领 | 🅿️ |

每个都遵守四问：**谁调用它、什么时机、返回值谁读、失败了会怎样**；没有可复现实验不算过。

## 7. 源码锚点（1.6.1，便于复核）

- `dist/core/extensions/types.d.ts:1236` `ExtensionAPI`：41 个 `on(...)` + 注册/控制 API
- `dist/core/extensions/types.d.ts:626` `SessionBeforeCompactEvent`；`:638` `SessionCompactEvent`
- `dist/core/extensions/types.d.ts:814` `BoundaryState` / `:820` `BoundaryResult`；`:829` `AgentSettledEvent`
- `dist/core/extensions/types.d.ts:1221` `RegisteredCommand`；`:311` `ExtensionCommandContext`
- `dist/core/extensions/types.d.ts:727` `before_provider_headers`；`:735` `after_provider_response`
- `dist/core/extensions/types.d.ts:577` `resources_discover`
- `dist/core/event-bus.d.ts` `EventBus`（`emit` / `on`）
- `dist/core/session-manager.js:905` `appendCompaction`（追加摘要，带 `firstKeptEntryId`）
- `dist/core/agent-session.js:1713` 扩展命令先于 input；`:1744` input 钩子
- `dist/core/extensions/runner.js:1020` `emitContext`（克隆、过滤 system、恢复 system）
- `dist/extensions/index.js` 内置扩展：`llama.cpp`、`codemode`、`tool-search`、`mcp`

## 8. 注意事项

- 真实调用模型会产生费用；多轮/压缩/取消类实验优先用免费档模型（企鹅4）跑流程。
- `data/` 是运行产物，不要提交；`data/users/<code>/sessions/*.jsonl` 是会话纪要（append-only）。
- 决策/转换类钩子会阻塞主流程（`context`、`tool_call`、`input` 等），别在里面做慢网络或慢查询。
- 升级 pi SDK 后必跑 `npm run verify:symbols`，并对照 `node_modules` 复核行号。
