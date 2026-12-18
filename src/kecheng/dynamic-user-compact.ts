/**
 * 高级扩展攻关 #1 练习 · 压缩三件套 + appendEntry（驱动）
 *
 * 相对 dynamic-user-policy.ts，只换观测对象：
 *   扩展换成 src/tools/compaction-probe.ts（订阅 session_before_compact / session_compact /
 *   session_compact_failed，钩子里落 appendEntry 审计行），多五个命令。
 *
 * 六个可复现实验（每条都能肉眼对上）：
 *   A. 随便聊两三轮 → /jsonl 记住总行数（每一轮都会往账本追加行）
 *   B. /compact → 钩子按「压缩前 → 压缩后」打印；SDK 事件流里**没有** agent_start——
 *      手动压缩不是一次 agent run，它是一次独立的摘要请求
 *   C. /jsonl 再看 → 总行数只 +2（1 条 compaction + 1 条 custom 审计），老行一行没删
 *   D. /state → 投影明显变短，账本行数没少——这个剪刀差就是“账本 vs 投影”的全部含义
 *   E. /cancel on 再 /compact → 走 session_compact_failed（aborted=true），账本无新增
 *   F. /state 查 "compaction_audit" → 投影里 0 条：appendEntry 落账本但不进模型上下文
 *
 * 费用提醒：每句对话 1+ 次模型调用；每次 /compact 额外 1 次摘要调用。
 * 证据文件：data/users/<user_code>/sessions/ 下的 JSONL（运行产物，不提交）。
 */
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { readFileSync } from "node:fs";
import { users, createUserSpace } from "../common/common.ts";
import {
  createCompactionProbe,
  compactStats,
  compactDebug,
  cancelNextCompaction,
} from "../tools/compaction-probe.ts";

import { createAgentSession, ModelRuntime } from "@earendil-works/pi-coding-agent";

/** 只依赖“role + content”这两个字段，避免绑定 SDK 未导出的消息类型 */
type AnyMessage = { role: string; content?: unknown };

/** 把任意消息的文本内容压成一行，供打印用 */
function messageText(message: AnyMessage): string {
  const content = message.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === "object" && "text" in part ? String(part.text) : `[${String((part as { type?: string })?.type ?? "非文本")}]`))
      .join(" ");
  }
  return "";
}

/** 打印账本快照：总行数、各 type 的条数、compaction 行、custom 审计行、暗号行还在不在 */
function snapshotJsonl(file: string | undefined, marker: string) {
  if (!file) {
    console.log("还没有会话文件：先随便说一句话。");
    return;
  }
  let raw = "";
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    console.log("会话文件还没生成：先随便说一句话。");
    return;
  }
  const lines = raw.split("\n").filter((line) => line.trim().length > 0);
  const histogram = new Map<string, number>();
  const compactions: Array<{ firstKeptEntryId: string; tokensBefore: number }> = [];
  const customTypes = new Map<string, number>();
  for (const line of lines) {
    let entry: {
      type?: string;
      firstKeptEntryId?: string;
      tokensBefore?: number;
      customType?: string;
    };
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const type = String(entry.type ?? "未知");
    histogram.set(type, (histogram.get(type) ?? 0) + 1);
    if (type === "compaction") {
      compactions.push({
        firstKeptEntryId: String(entry.firstKeptEntryId),
        tokensBefore: Number(entry.tokensBefore ?? 0),
      });
    }
    if (type === "custom") {
      const customType = String(entry.customType ?? "无标记");
      customTypes.set(customType, (customTypes.get(customType) ?? 0) + 1);
    }
  }
  console.log(`账本：${file}`);
  console.log(`总行数：${lines.length}；按 type 分布：`);
  for (const [type, count] of histogram) {
    console.log(`  ${type} × ${count}`);
  }
  if (compactions.length > 0) {
    console.log(`compaction 行（${compactions.length} 条）：`);
    compactions.forEach((item, index) => {
      console.log(`  #${index + 1} firstKept=${item.firstKeptEntryId.slice(0, 8)}… tokensBefore=${item.tokensBefore}`);
    });
  } else {
    console.log("compaction 行：还没有（/compact 之后这里应该 +1）");
  }
  if (customTypes.size > 0) {
    console.log(`custom 审计行：${[...customTypes.entries()].map(([name, count]) => `${name} × ${count}`).join("、")}`);
  } else {
    console.log("custom 审计行：还没有（session_compact 钩子里 appendEntry 落的）");
  }
  if (marker) {
    console.log(`暗号「${marker.slice(0, 20)}…」还在账本里：${raw.includes(marker) ? "是（老行没删的直接证据）" : "否（异常！账本不该丢行）"}`);
  }
}

async function pickUserCode(ask: (question: string) => Promise<string | null>): Promise<string | null> {
  const fromArgv = process.argv[2]?.trim();
  if (fromArgv) return fromArgv;

  console.log("可用用户：");
  for (const [index, item] of users.entries()) {
    console.log(`  ${index + 1}. ${item.user_code}（${item.user_name} / ${item.role.role_name}）`);
  }
  return ask("输入 user_code 或序号：");
}

function findUser(inputCode: string) {
  const index = Number.parseInt(inputCode, 10);
  const byIndex = Number.isInteger(index) ? users[index - 1] : undefined;
  return byIndex ?? users.find((item) => item.user_code === inputCode);
}

const rl = createInterface({ input: stdin, output: stdout });

const ask = async (question: string): Promise<string | null> => {
  try {
    return (await rl.question(question)).trim();
  } catch {
    return null;
  }
};

try {
  const userCode = await pickUserCode(ask);
  if (!userCode) {
    throw new Error("没有选择用户：输入流已关闭");
  }
  const user = findUser(userCode);
  if (!user) {
    throw new Error(`用户编号:${userCode}不存在`);
  }

  const modelRuntime = await ModelRuntime.create();
  const model = modelRuntime.getModel(user.provider_id, user.model_id);
  if (!model) {
    throw new Error(`可用模型没有${user.model_name}`);
  }
  console.log(`用户${user.user_name} 选择了${user.model_name}模型`);

  const probe = createCompactionProbe();
  const space = await createUserSpace(user, [probe]);

  const { session } = await createAgentSession({
    model,
    modelRuntime,
    resourceLoader: space.loader,
    cwd: space.workspace,
    sessionManager: space.sessionManager,
    customTools: user.role.tools,
    tools: user.role.tools.map((item) => item.name),
  });

  // 本实验的验收证据就是 JSONL 本身，所以必须用文件版 SessionManager（createUserSpace 默认就是）。
  // 平时新练习默认 inMemory 是为了不让 ~/.pi 堆积；这里的账本落在 data/users/ 下，不提交。
  console.log(`会话账本：${session.sessionFile ?? "（还没生成，说第一句话后创建）"}`);

  // 第一句话作为“暗号”：压缩之后这条老消息必须还在账本里（append-only 的直接证据）。
  let markerText = "";

  const unsubscribe = session.subscribe((event) => {
    try {
      if (event.type === "message_start" && event.message.role === "user") {
        console.log(`\n[输入] ${messageText(event.message)}`);
      }
      if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
        process.stdout.write(event.assistantMessageEvent.delta);
      }
      if (
        event.type === "message_end"
        && event.message.role === "assistant"
        && event.message.stopReason === "error"
      ) {
        console.log(event.message.errorMessage);
      }
      // 下面三个是“run 边界”：手动压缩时你会看到 compaction_start/end 但没有 agent_start——
      // 压缩是一次独立的摘要请求，不是一次 agent run。
      if (event.type === "agent_start") {
        console.log("[run] agent_start");
      }
      if (event.type === "agent_end") {
        console.log(`[run] agent_end willRetry=${event.willRetry}`);
      }
      if (event.type === "agent_settled") {
        console.log(`[run] agent_settled aborted=${event.aborted}（真正空闲）`);
      }
      // SDK 视角的压缩事件（和扩展钩子是两条线：这条给宿主 UI 用，钩子给扩展用）
      if (event.type === "compaction_start") {
        console.log(`[SDK] compaction_start reason=${event.reason}`);
      }
      if (event.type === "compaction_end") {
        console.log(
          `[SDK] compaction_end aborted=${event.aborted} willRetry=${event.willRetry} firstKept=${event.result?.firstKeptEntryId.slice(0, 8) ?? "（无）"}…`,
        );
      }
      // 账本追加时刻：只挑 compaction / custom 打印，普通消息每轮都追加、太吵
      if (event.type === "entry_appended" && (event.entry.type === "compaction" || event.entry.type === "custom")) {
        const label = event.entry.type === "custom" ? `custom(${event.entry.customType})` : "compaction";
        console.log(`[账本] +1 ${label}`);
      }
    } catch (error) {
      console.error(error);
    }
  });

  try {
    console.log(
      [
        "\n开始实验：",
        "  1. 随便聊两三轮（每轮都落账本；第一句话会记为“暗号”）",
        "  2. /jsonl      记住当前总行数",
        "  3. /compact     手动压缩（钩子按 压缩前→压缩后 打印；注意没有 agent_start）",
        "  4. /jsonl      对比：总行数只 +2（1 条 compaction + 1 条审计 custom），老行全在",
        "  5. /state      投影变短了；再 /jsonl 看账本行数没少——剪刀差=账本 vs 投影",
        "  6. /cancel on 再 /compact → 被 { cancel: true } 叫停，走 session_compact_failed",
        "",
        "命令：/compact [说明] · /cancel on|off · /jsonl · /state · /stats · /quit",
        "费用：每句对话 1+ 次模型调用；每次 /compact 额外 1 次摘要调用。",
      ].join("\n"),
    );

    while (true) {
      const human_input = await ask("你> ");
      if (human_input === null) {
        console.log("\n输入结束，退出实验。");
        break;
      }
      if (!human_input) continue;
      if (human_input === "/quit") break;

      if (human_input === "/stats") {
        console.log(
          `压缩尝试 ${compactStats.beforeCompact} 次（被叫停 ${compactStats.cancelled}）；成功 ${compactStats.compacted}；失败 ${compactStats.failed}；审计落盘 ${compactStats.appended} 条`,
        );
        continue;
      }

      if (human_input === "/cancel" || human_input.startsWith("/cancel ")) {
        const arg = human_input.slice("/cancel".length).trim();
        if (arg === "on") {
          cancelNextCompaction.armed = true;
          console.log("已上膛：下一次压缩会被 { cancel: true } 叫停（一次性，用完自动回弹）。");
        } else if (arg === "off") {
          cancelNextCompaction.armed = false;
          console.log("已解除：压缩恢复正常。");
        } else {
          console.log(`当前开关：${cancelNextCompaction.armed ? "已上膛（下一次压缩会被叫停）" : "未上膛"}；用法 /cancel on|off`);
        }
        continue;
      }

      if (human_input === "/compact" || human_input.startsWith("/compact ")) {
        const instructions = human_input.slice("/compact".length).trim() || undefined;
        // 手动入口（agent-session.d.ts:753）：和自动 threshold/overflow 在
        // session_before_compact 钩子汇合；会先中止当前 agent 操作，所以别在流式中调。
        try {
          const result = await session.compact(instructions);
          console.log(
            `[compact() 返回] firstKept=${result.firstKeptEntryId.slice(0, 8)}… tokensBefore=${result.tokensBefore}（摘要长度 ${result.summary.length} 字）`,
          );
        } catch (error) {
          console.log(`[compact() 抛错] ${error instanceof Error ? error.message : String(error)}`);
          console.log("（如果对话太短，可能没有可压缩的内容——多聊几轮再试。）");
        }
        continue;
      }

      if (human_input === "/jsonl") {
        snapshotJsonl(session.sessionFile, markerText);
        continue;
      }

      if (human_input === "/state") {
        // 投影 = 每次请求发给模型的消息列表；账本 = JSONL 全量行。
        // 压缩改的是投影起点（从 compaction 行往后算），账本一行不删。
        const messages = session.messages;
        const leaked = messages.filter((message) => messageText(message).includes("compaction_audit")).length;
        console.log(
          `投影：${messages.length} 条消息；含 "compaction_audit" 的 ${leaked} 条（期望 0：appendEntry 落账本但不进投影）`,
        );
        for (const message of messages.slice(-3)) {
          const text = messageText(message).replace(/\s+/g, " ").slice(0, 60);
          console.log(`  - ${message.role}：${text}${text.length >= 60 ? "…" : ""}`);
        }
        if (compactDebug.lastFirstKeptEntryId) {
          console.log(`最近压缩：firstKept=${compactDebug.lastFirstKeptEntryId.slice(0, 8)}… tokensBefore=${compactDebug.lastTokensBefore}`);
        }
        continue;
      }

      if (!markerText) {
        markerText = human_input.slice(0, 40);
        console.log(`（已把这句话记为暗号：「${markerText}」，压缩后去 /jsonl 验证它还在）`);
      }
      await session.prompt(human_input);
      process.stdout.write("\n");
    }
  } finally {
    unsubscribe();
    session.dispose();
  }
} finally {
  rl.close();
}

/**
 * 想看“自动压缩”的路（reason="threshold"）的话：
 *   不停地聊，把上下文撑过模型阈值——SDK 会在下一次请求前自动压缩，
 *   钩子打印里 reason 会从 "manual" 变成 "threshold"，willRetry 分支同 overflow。
 *   这条路烧 token，本练习默认不跑；手动入口已覆盖同一条钩子链，机制上是汇合的。
 */
