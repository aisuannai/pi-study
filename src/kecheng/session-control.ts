/**
 * 第 09 课 9.2 配套实验 · 运行中控制：steer / followUp / abort
 *
 * 用一个贴近业务的场景来演示：客服查订单。
 *   - 工具 query_order 模拟外部订单接口，查询大约要 2 秒；
 *   - 我们趁这次慢查询还没结束时，执行 steer / followUp / abort；
 *   - 控制台只打印关键节点，不刷逐字增量；想看原始事件可加 --verbose。
 *
 * 三个模式：
 *   node --env-file=.env src/kecheng/session-control.ts steer
 *   node --env-file=.env src/kecheng/session-control.ts followup
 *   node --env-file=.env src/kecheng/session-control.ts abort
 *
 * ── 三个机制总结（先看这一段，再看代码）────────────────────────
 *
 * 1. steer —— 插话：在“同一个任务”的下一次模型请求前加一句话
 *    - 时机：当前 assistant 回复和这一轮工具执行都结束之后、
 *            下一次模型请求之前；不会打断正在执行的工具。
 *    - 效果：模型在同一个任务的下一请求里，同时看到原问题、工具结果和这句补充，
 *            所以最终只产生一条“处理了原问题 + 补充要求”的回答。
 *    - 本例模型请求次数：2 次。
 *      第 1 次：模型决定调用 query_order；
 *      第 2 次：模型看到工具结果和插话，给出唯一一条最终回答。
 *    - 注意：已经流式输出的文字不会被撤回；steer 只影响后续请求。
 *
 * 2. followUp —— 追加：等“整个任务”结束后，另起一个任务
 *    - 时机：当前任务没有更多工具调用和插话、Agent 本来要停下来时。
 *    - 效果：原任务先产生自己的最终回答；追加消息进入后，再发一次模型请求，
 *            产生第二条最终回答。两条回答是先后发生的，不是合并成一次。
 *    - 本例模型请求次数：3 次。
 *      第 1 次：模型决定调用 query_order；
 *      第 2 次：原任务的最终回答（精简日志只显示“[模型] 回答完成”，不显示正文）；
 *      第 3 次：追加任务的最终回答（最后一条 [结果] 打印的就是它）。
 *
 * 3. abort —— 中止：只停当前这次运行，不结束会话
 *    - 时机：立即发出取消信号，然后 await 到会话空闲（内部等待 waitForIdle）。
 *    - 效果：当前 prompt/工具被取消，正在等待的工具收到 signal 后退出；
 *            会话对象仍然存在，之后还能继续 prompt。
 *    - 和 dispose 的区别：abort 是“这次别跑了”，dispose 是“这个会话运行时不要了”。
 *    - 本例：query_order 被取消 → agent_settled(aborted=true) →
 *            再用同一个 session 提一个问题，仍然能正常回答。
 *
 * 计数上的一个坑：
 *   “最终回答条数”不等于“assistant 消息条数”。
 *   模型决定调用工具的那一轮也会产生一条 assistant 消息（stopReason=toolUse），
 *   但它不是给用户的最终回答。上面的 1 条/2 条，说的都是“最终自然语言回答”。
 *   如果原任务需要多轮工具调用，模型请求次数会相应增加，但关系不变：
 *   steer 挤进当前任务，followUp 另起一个新任务。
 *
 * 观察重点：
 *   steer 模式：工具查询完成后，会看到一条“[插话] 用户消息进入上下文”；
 *               它出现在当前工具结束之后、下一次模型请求之前。
 *   followUp 模式：会先看到“[模型] 回答完成”（原任务），
 *                  再看到“[追加] 用户消息进入上下文”，然后出现追加任务的回答。
 *   abort 模式：会看到查询工具被取消、agent_settled(aborted=true)，
 *               随后再发一条普通 prompt，证明会话仍然可用。
 *
 * 注意：
 *   - 这个脚本会真实调用模型，产生费用；想跑再跑，不要顺手执行。
 *   - 会话用 SessionManager.inMemory()，不会在 data/ 下生成会话文件。
 *   - 模型优先读环境变量 AGENT_PROVIDER / AGENT_MODEL，没配就取本机第一个可用模型。
 *     如果模型报错，先检查凭据和模型名（例如 OpenCode Go 不包含某些免费模型）。
 */
import { Type } from "typebox";
import {
  createAgentSession,
  DefaultResourceLoader,
  defineTool,
  getAgentDir,
  ModelRuntime,
  SessionManager,
  type AgentSession,
  type AgentSessionEvent,
} from "@earendil-works/pi-coding-agent";

// ---------------------------------------------------------------------------
// 命令行参数
// ---------------------------------------------------------------------------

const args = process.argv.slice(2);
/** 默认只打印关键节点；加 --verbose 才打印原始事件 */
const VERBOSE = args.includes("--verbose");
/** 第一个不是 --xxx 的参数就是模式 */
const MODE = (args.find((arg) => !arg.startsWith("--")) ?? "").toLowerCase();

const USAGE = [
  "用法：",
  "  node --env-file=.env src/kecheng/session-control.ts steer      # 演示插话",
  "  node --env-file=.env src/kecheng/session-control.ts followup   # 演示任务结束后追加",
  "  node --env-file=.env src/kecheng/session-control.ts abort      # 演示中止并继续使用会话",
  "",
  "  加 --verbose 可以额外打印原始事件，例如：",
  "  node --env-file=.env src/kecheng/session-control.ts steer --verbose",
].join("\n");

/** 场景里的固定参数：订单号 */
const ORDER_ID = "A1001";

// ---------------------------------------------------------------------------
// 模拟业务工具：查询订单
// ---------------------------------------------------------------------------

/**
 * 模拟调用外部订单系统。
 * 故意等待约 2 秒，给“运行中控制”留出时间窗口；
 * abort 时 signal 会触发，这个等待会立刻结束并抛错。
 */
const queryOrder = defineTool({
  name: "query_order",
  label: "查询订单状态",
  description: "模拟调用外部订单系统查询订单状态。查询大约需要 2 秒；用户要求查订单时使用。",
  parameters: Type.Object({
    orderId: Type.String({ description: "订单号，例如 A1001" }),
    delayMs: Type.Optional(
      Type.Number({
        description: "模拟接口耗时，默认 2000 毫秒，范围 500~10000",
      }),
    ),
  }),
  async execute(_toolCallId, params, signal) {
    const delayMs = Math.min(Math.max(params.delayMs ?? 2000, 500), 10_000);

    // 等待要能被取消：abort 时 signal 会触发，这里立刻结束等待并抛错
    await new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error("订单查询已取消"));
        return;
      }

      const onAbort = () => {
        clearTimeout(timer);
        reject(new Error("订单查询已取消"));
      };

      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, delayMs);

      signal?.addEventListener("abort", onAbort, { once: true });
    });

    // 模拟外部系统返回：这里写死一个“已签收”的结果
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              orderId: params.orderId,
              status: "已签收",
              signedAt: "2026-12-15 09:30",
            },
            null,
            2,
          ),
        },
      ],
      details: { orderId: params.orderId, status: "已签收" },
    };
  },
});

// ---------------------------------------------------------------------------
// 控制台输出：默认只显示“业务语义节点”
// ---------------------------------------------------------------------------

/** 下一条用户消息在日志里的标签；用来区分任务、插话、追加、验证 */
let nextUserLabel = "任务";

function timestamp(startedAt: number): string {
  const elapsed = Date.now() - startedAt;
  return `[+${String(elapsed).padStart(5, " ")}ms]`;
}

/** 把消息内容压成一行，便于打印用户消息 */
function messageText(message: { content: unknown }): string {
  const content = message.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        part && typeof part === "object" && "text" in part
          ? String((part as { text: unknown }).text)
          : "",
      )
      .join(" ")
      .trim();
  }
  return "";
}

/** 太长的消息截断，避免刷屏 */
function shorten(text: string, max = 100): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/**
 * 事件订阅：默认只打印关键节点。
 * 为什么不再逐个打印 text_delta？
 *   因为逐字日志太细，看不出“插话/追加/停止”发生在流程的哪一步。
 *   这里改为只打印：用户消息进入上下文、工具开始/结束、模型回答结束、会话空闲。
 */
function logEvent(event: AgentSessionEvent, startedAt: number): void {
  const prefix = timestamp(startedAt);

  // --verbose 时额外打印原始事件；文字增量直接输出，不换行
  if (VERBOSE) {
    if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
      process.stdout.write(event.assistantMessageEvent.delta);
    } else {
      console.log(`${prefix} [verbose] ${event.type}`);
    }
  }

  switch (event.type) {
    case "message_start":
      // 用户消息真正进入 Agent 上下文的时刻。
      // steer / followUp 的成功证据，就是这里出现一条新的用户消息。
      if (event.message.role === "user") {
        console.log(
          `${prefix} [${nextUserLabel}] 用户消息进入上下文：${shorten(messageText(event.message))}`,
        );
        nextUserLabel = "用户";
      }
      break;

    case "tool_execution_start": {
      if (event.toolName === "query_order") {
        const eventArgs = event.args as { orderId?: unknown } | undefined;
        const orderId =
          eventArgs && typeof eventArgs.orderId === "string" ? ` ${eventArgs.orderId}` : "";
        console.log(`${prefix} [工具] 查询订单${orderId}（模拟外部接口，约 2 秒）`);
      } else {
        console.log(`${prefix} [工具] 开始：${event.toolName}`);
      }
      break;
    }

    case "tool_execution_end":
      if (event.toolName === "query_order") {
        console.log(`${prefix} [工具] 查询${event.isError ? "被取消" : "完成"}`);
      } else {
        console.log(
          `${prefix} [工具] 结束：${event.toolName}（${event.isError ? "失败" : "成功"}）`,
        );
      }
      break;

    case "message_end":
      // 只报告本轮真正的结束；toolUse 表示“还要继续调工具”，不打印以免噪音。
      // 注意 followUp：原任务的第一条最终回答也会走到这里，所以会先出现一次
      // “[模型] 回答完成”；但它的正文不会出现在精简日志里。
      // 最后 [结果] 用的是 session.getLastAssistantText()，只显示最后一条回答。
      if (event.message.role === "assistant" && event.message.stopReason !== "toolUse") {
        if (event.message.stopReason === "aborted") {
          console.log(`${prefix} [模型] 当前运行被中止`);
        } else if (event.message.stopReason === "error") {
          console.log(`${prefix} [模型] 本次回答失败`);
        } else {
          console.log(`${prefix} [模型] 回答完成`);
        }
      }
      break;

    case "auto_retry_start":
      console.log(`${prefix} [模型] 遇到临时错误，正在重试（第 ${event.attempt} 次）`);
      break;

    case "agent_settled":
      console.log(`${prefix} [会话] 已空闲（aborted=${event.aborted}）`);
      break;

    default:
      // 其他事件默认不打印，避免日志太细
      break;
  }
}

/** 等工具真正开始执行；超时就给出明确错误，避免脚本无限等待 */
function waitForToolStart(
  session: AgentSession,
  toolName: string,
  timeoutMs = 30_000,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      unsubscribe();
      reject(new Error(`等了 ${timeoutMs}ms，模型没有调用工具 ${toolName}`));
    }, timeoutMs);

    const unsubscribe = session.subscribe((event) => {
      if (event.type === "tool_execution_start" && event.toolName === toolName) {
        clearTimeout(timer);
        unsubscribe();
        resolve();
      }
    });
  });
}

/**
 * 打印最终回答。
 * getLastAssistantText() 只取最后一条有文本的 assistant 回复：
 *   - steer：就是那条同时处理原问题和插话的回答；
 *   - followUp：是追加任务的回答，原任务的第一条回答不会在这里显示；
 *   - abort：abort 后不打印旧回答，只在验证 prompt 成功后打印。
 */
function printFinal(session: AgentSession): void {
  console.log(`\n[结果] ${session.getLastAssistantText() ?? "（没有最终文本）"}`);
}

// ---------------------------------------------------------------------------
// 三个演示
// ---------------------------------------------------------------------------

/**
 * steer：客户在查询过程中补充要求。
 *
 * 时序：工具执行完 → 插入插话 → 同一个任务的下一次模型请求 →
 *       只产生一条最终回答（这条回答同时处理原问题和补充要求）。
 * 本例模型请求 2 次：一次决定调工具，一次给最终回答。
 */
async function runSteer(session: AgentSession): Promise<void> {
  console.log("\n=== 场景：客服查订单 · steer（插话）===");
  console.log("任务：客户要查订单 A1001 的状态。");
  console.log("观察：等工具查询结束后，插话才进入上下文，并且在下一次模型请求前生效。");
  console.log("预期：最终只有一条回答（原问题 + 插话一起处理）。\n");

  // 先挂监听，再发 prompt，避免错过工具开始事件
  const toolStarted = waitForToolStart(session, "query_order");
  const run = session.prompt(
    `请帮我查订单 ${ORDER_ID} 的状态。查询前必须先调用 query_order 工具。`,
  );

  await toolStarted;
  console.log("\n[操作] 查询进行中，调用 session.steer(...)");
  nextUserLabel = "插话";
  const disposition = await session.steer(
    "客户补充：只告诉我是否已经签收，不要展开物流细节。",
  );
  console.log(`[操作] steer 返回：${disposition}；等当前查询结束后生效…\n`);

  await run;
  printFinal(session);
}

/**
 * followUp：查询结束后再给客户拟一句回复。
 *
 * 时序：工具执行完 → 原任务先给出自己的最终回答 → 插入追加消息 →
 *       另起一轮模型请求 → 产生第二条最终回答。
 * 本例模型请求 3 次：调工具、原任务最终回答、追加任务回答。
 * 精简日志只打印“[模型] 回答完成”，所以第一段回答的正文看不到；
 * [结果] 也只显示最后一条（追加任务的回答）。
 */
async function runFollowUp(session: AgentSession): Promise<void> {
  console.log("\n=== 场景：客服查订单 · followUp（任务结束后追加）===");
  console.log("任务：客户要查订单 A1001 的状态。");
  console.log("观察：追加消息不会打断当前查询，要等整个任务结束才处理。");
  console.log("预期：原任务先回答一次，追加任务再回答一次，共两条最终回答。\n");

  const toolStarted = waitForToolStart(session, "query_order");
  const run = session.prompt(
    `请帮我查订单 ${ORDER_ID} 的状态。查询前必须先调用 query_order 工具。`,
  );

  await toolStarted;
  console.log("\n[操作] 查询进行中，调用 session.followUp(...)");
  nextUserLabel = "追加";
  const disposition = await session.followUp(
    "这次查询结束后，再帮客户拟一句简短回复。",
  );
  console.log(`[操作] followUp 返回：${disposition}；等当前任务全部结束后再处理…\n`);

  await run;
  printFinal(session);
}

/**
 * abort：客户点“停止”，然后验证会话还能继续用。
 *
 * 时序：工具执行中 → abort 发取消信号 → 工具因 signal 退出 →
 *       agent_settled(aborted=true) → 同一个 session 再 prompt 仍然成功。
 * 关键区别：abort 只停这一次运行；dispose 才是结束整个会话运行时。
 */
async function runAbort(session: AgentSession): Promise<void> {
  console.log("\n=== 场景：客服查订单 · abort（停止当前查询）===");
  console.log("任务：客户要查订单 A1001，但查询太慢，客户点了停止。");
  console.log("观察：停止只影响这一次运行，会话本身还能继续用。");
  console.log("预期：工具被取消，agent_settled(aborted=true)，再次提问仍能回答。\n");

  const toolStarted = waitForToolStart(session, "query_order");
  const run = session.prompt(
    `请帮我查订单 ${ORDER_ID} 的完整物流轨迹。查询前必须先调用 query_order 工具。`,
  );

  await toolStarted;
  console.log("\n[操作] 查询进行中，调用 session.abort()");
  await session.abort();
  console.log("[操作] abort() 已返回：当前运行停止，会话回到空闲");

  // 原 prompt 可能以 aborted 结束；这里只记录，不打印旧回答
  await run.catch((error: unknown) => {
    console.log(
      `[操作] 原 prompt 结束：${error instanceof Error ? error.message : String(error)}`,
    );
  });

  console.log("\n[验证] 用同一个 session 再发一条普通 prompt");
  nextUserLabel = "验证";
  await session.prompt("请只回答：会话仍然可用。");
  printFinal(session);
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  if (!["steer", "followup", "abort"].includes(MODE)) {
    console.log(USAGE);
    process.exitCode = 1;
    return;
  }

  // ① 准备模型：优先用环境变量指定，否则取本机第一个可用模型
  const modelRuntime = await ModelRuntime.create();
  const provider = process.env.AGENT_PROVIDER;
  const modelId = process.env.AGENT_MODEL;
  const model =
    (provider && modelId ? modelRuntime.getModel(provider, modelId) : undefined)
    ?? (await modelRuntime.getAvailable())[0];
  if (!model) {
    throw new Error("没有可用模型：请先配置 Provider 和凭据");
  }
  console.log(`使用模型：${model.provider}/${model.id}`);

  // ② 干净的资源加载器：不加载本仓库的 AGENTS.md、技能和磁盘扩展
  const loader = new DefaultResourceLoader({
    cwd: process.cwd(),
    agentDir: getAgentDir(),
    noContextFiles: true,
    noSkills: true,
    noExtensions: true,
    systemPrompt: [
      "你是客服助手。",
      "用户要求查订单时，必须先调用 query_order 工具，不能编造订单状态。",
      "回答尽量简短。",
    ].join("\n"),
  });
  await loader.reload();

  // ③ 只给这个会话一个业务工具：query_order；会话历史放内存
  const { session } = await createAgentSession({
    model,
    modelRuntime,
    resourceLoader: loader,
    customTools: [queryOrder],
    tools: ["query_order"],
    sessionManager: SessionManager.inMemory(),
  });

  const startedAt = Date.now();
  const unsubscribe = session.subscribe((event) => logEvent(event, startedAt));

  try {
    if (MODE === "steer") await runSteer(session);
    else if (MODE === "followup") await runFollowUp(session);
    else await runAbort(session);
  } finally {
    // 收尾：先取消事件订阅，再释放会话，最后等凭据写入完成
    unsubscribe();
    session.dispose();
    await modelRuntime.settleCredentialWrites();
  }
}

main().catch((error: unknown) => {
  console.error("实验失败：", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
