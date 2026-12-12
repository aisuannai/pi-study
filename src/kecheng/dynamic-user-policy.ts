/**
 * 第 07 课练习 2 · 入口改写 + 上下文注入（对应练习 1、2）
 *
 * 相对 dynamic-user-tool.ts，只多三件事：
 *   1. 引入 createInspectionPolicy，并把“当前用户身份”用闭包喂给它
 *   2. createUserSpace 第二个参数传入扩展
 *   3. 多三个命令：/policy（策略统计）、/state（会话里到底存了什么）、/报告（触发 input 改写）
 *
 * 三个可复现实验：
 *   A. 输入 /报告 task_1        → input 钩子把它改写成完整指令；观察 [输入] 那行打印的是改写后的文本
 *   B. 同一轮里多次工具调用      → context 钩子每次请求都追加提醒，但 /state 里查不到这些提醒
 *   C. /state                  → 证明“提醒只影响本次请求，不进入会话历史”
 */
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import {
  users,
  createUserSpace,
} from "../common/common.ts";
import { createInspectionPolicy, policyStats } from "../tools/inspection-policy.ts";

import {
  createAgentSession,
  ModelRuntime,
} from "@earendil-works/pi-coding-agent";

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

  // 身份在扩展构造时就被闭包固定，属于“这个用户的策略”
  const policy = createInspectionPolicy({
    user_name: user.user_name,
    role_name: user.role.role_name,
  });
  const space = await createUserSpace(user, [policy]);

  const { session } = await createAgentSession({
    model,
    modelRuntime,
    resourceLoader: space.loader,
    cwd: space.workspace,
    sessionManager: space.sessionManager,
    customTools: user.role.tools,
    tools: user.role.tools.map((item) => item.name),
  });

  const unsubscribe = session.subscribe((event) => {
    try {
      if (event.type === "message_start" && event.message.role === "user") {
        // 这一行看到的是“经过 input 钩子之后”的文本，是改写生效的直接证据
        console.log(`\n[输入] ${messageText(event.message)}`);
      }
      if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
        process.stdout.write(event.assistantMessageEvent.delta);
      }
      if (event.type === "tool_execution_start") {
        console.log(`\n[start] ${event.toolName} 参数=${JSON.stringify(event.args)}`);
      }
      if (event.type === "tool_execution_end") {
        console.log(
          `[end]   ${event.toolName} 失败=${event.isError ? "是" : "否"} 耗时=${event.durationMs}ms`,
        );
      }
      if (
        event.type === "message_end"
        && event.message.role === "assistant"
        && event.message.stopReason === "error"
      ) {
        console.log(event.message.errorMessage);
      }
    } catch (e) {
      console.error(e);
    }
  });

  try {
    console.log(
      [
        "\n开始对话：",
        "  /报告 task_1  触发 input 改写（不带 id 也行，看提示逻辑）",
        "  /policy       看策略统计（改写次数、请求次数、注入次数）",
        "  /state        看会话历史里到底存了什么（提醒不该出现在这里）",
        "  /tools        查看当前角色的工具",
        "  /quit         退出",
        "",
        "先试：/报告 task_1   然后 /state   对比“模型看到的”和“会话里存的”。",
      ].join("\n"),
    );

    while (true) {
      const human_input = await ask("你> ");
      if (human_input === null) {
        console.log("\n输入结束，退出对话。");
        break;
      }
      if (!human_input) continue;
      if (human_input === "/quit") break;

      if (human_input === "/tools") {
        console.log(user.role.tools.map((tool) => `- ${tool.name}：${tool.description}`).join("\n"));
        continue;
      }

      if (human_input === "/policy") {
        console.log(
          `策略统计：input 改写 ${policyStats.rewritten} 次；模型请求 ${policyStats.contextCalls} 次；上下文注入 ${policyStats.injected} 次`,
        );
        continue;
      }

      if (human_input === "/state") {
        const messages = session.messages;
        const injected = messages.filter((message) => messageText(message).includes("【本轮提醒】"));
        console.log(`会话历史：${messages.length} 条消息；其中含“本轮提醒”的 ${injected.length} 条（期望为 0）`);
        for (const message of messages.slice(-3)) {
          const text = messageText(message).replace(/\s+/g, " ").slice(0, 60);
          console.log(`  - ${message.role}：${text}${text.length >= 60 ? "…" : ""}`);
        }
        continue;
      }

      // 注意：/报告 不在这里拦截，要交给 input 钩子处理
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
 * 想验证“subscribe 改不了用户输入”的话，把下面这段加进 subscribe：
 *
 *   if (event.type === "message_start" && event.message.role === "user") {
 *     event.message.content = "被 subscribe 改掉了";
 *   }
 *
 * 结果：日志里可能变了，但模型收到的还是原文——订阅发生在消息已入会话之后，
 * 而且它拿到的不是“送模型前的可变副本”。真正的入口在 pi.on("input")。
 */
