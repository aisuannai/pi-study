/**
 * 第 07 课练习 2 · 入口改写 + 上下文注入 + 按角色改 system（对应练习 1、2）
 *
 * 相对 dynamic-user-tool.ts，只多三件事：
 *   1. 引入 createInspectionPolicy，并把“当前用户身份”用闭包喂给它（角色传函数，可切换）
 *   2. createUserSpace 第二个参数传入扩展
 *   3. 多五个命令：/policy（策略统计）、/state（会话里存了什么）、/system（本次请求真正用的 system）、
 *      /role（切换角色）、/报告（触发 input 改写）
 *
 * 五个可复现实验：
 *   A. 输入 /报告 task_1        → input 钩子把它改写成完整指令；观察 [输入] 那行打印的是改写后的文本
 *   B. 同一轮里多次工具调用      → context 钩子每次请求都追加提醒，但 /state 里查不到这些提醒
 *   C. /system                 → 看到本次请求的 system 里已经贴了“当前角色”规则；再看 /state，历史里没有
 *   D. 换个用户（如 lisi=管理员）→ 同一套代码，system 里的角色规则自动换成管理员版
 *   E. 同一会话里 /role 审核员   → 下一请求规则立刻变；/state 历史一字未动（工具集不随角色变，见下方说明）
 */
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import {
  users,
  createUserSpace,
} from "../common/common.ts";
import { createInspectionPolicy, policyStats, policyDebug, policyRoleNames } from "../tools/inspection-policy.ts";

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

  // 登录时先按用户自带角色起跑；后面 /role 可以改这个变量
  let currentRole = user.role.role_name;

  // 为什么 /role 能生效：这里传的是**函数**，不是字符串。
  //   函数 = “怎么取”：每次被调用才去看 currentRole 的当前值（闭包捕获的是变量，不是值）；
  //   字符串 = “取到了什么”：赋值那一刻就定死，之后再改变量，扩展手里还是老角色。
  // 对比：
  //   role: () => currentRole    ✅ 每次请求现取 → /role 一切换，下一请求就变
  //   role_name: currentRole     ❌ 快照 → 后面怎么改变量都没用
  //   别写成 role: (() => currentRole)()，多一对括号就立刻求值成字符串。
  // 时机：扩展工厂只在 loader.reload() 时跑一次，钩子里保留的是这个函数本身；
  // 所以这是“拉”（每次干活前问一句），不是“推”（没有订阅、没有通知）。
  // 为什么不用模块级全局变量：多用户/多会话会互相串，测试也没法给不同 runner 喂不同角色。
  const policy = createInspectionPolicy({
    user_name: user.user_name,
    role: () => currentRole,
  });
  const space = await createUserSpace(user, [policy]);

  const { session } = await createAgentSession({
    model,
    modelRuntime,
    resourceLoader: space.loader,
    cwd: space.workspace,
    sessionManager: space.sessionManager,
    // 注意：工具集是登录用户定的，/role 只改“规则文本”，不会真的收工具。
    // 要连工具一起切，得用 pi.setActiveTools() 或重建会话。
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
        "  /role 审核员   切换角色（只改规则，下一请求生效，历史不动）",
        "  /system       看本次请求真正发给模型的 system（含角色规则）",
        "  /state        看会话历史里到底存了什么（提醒和角色便签都不该在这里）",
        "  /policy       看策略统计（改写、请求、注入、system 改写次数）",
        "  /tools        查看当前角色的工具",
        "  /quit         退出",
        "",
        "先试：/报告 task_1   然后 /system   再 /state   对比“模型看到的”和“会话里存的”。",
        "再试：/role 审核员   然后 /system   → 规则变了，历史没变。",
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

      if (human_input === "/role" || human_input.startsWith("/role ")) {
        const target = human_input.slice("/role".length).trim();
        if (!target) {
          console.log(`当前角色：${currentRole}；可切换：${policyRoleNames.join("、")}`);
          continue;
        }
        if (!policyRoleNames.includes(target)) {
          console.log(`不支持的角色：${target}；可选：${policyRoleNames.join("、")}`);
          continue;
        }
        currentRole = target;
        console.log(
          `已切到「${target}」。规则下一请求生效（/system 看得到），历史不动（/state 看得到）；工具集仍按登录用户。`,
        );
        continue;
      }

      if (human_input === "/policy") {
        console.log(
          `当前角色：${currentRole}；input 改写 ${policyStats.rewritten} 次；模型请求 ${policyStats.contextCalls} 次；上下文注入 ${policyStats.injected} 次；system 改写 ${policyStats.systemRewrites} 次`,
        );
        continue;
      }

      if (human_input === "/system") {
        // 大白话：/system 看的是“这次开会真正发下去的那张纸”，不是纪要。
        // 注意它是“改写后”的版本；关掉钩子或换角色，下一次请求就会变。
        if (!policyDebug.lastSystemText) {
          console.log("还没有发过请求：先随便问一句，再看这里。");
          continue;
        }
        const hasRoleRule = policyDebug.lastSystemText.includes("【当前角色：");
        console.log(
          `本次请求的 system（${policyDebug.lastRequestAt}，共 ${policyDebug.lastSystemText.length} 字，含角色规则：${hasRoleRule ? "是" : "否"}）：`,
        );
        console.log(policyDebug.lastSystemText);
        continue;
      }

      if (human_input === "/state") {
        // 大白话：/state 翻的是“会议纪要”；提醒和角色便签都写在“会前那张纸”上，当然查不到。
        // 这正是临时注入的好处：模型看到的是今天的最新情况，纪要里也不会留下会过期的假话。
        const messages = session.messages;
        const injected = messages.filter((message) => messageText(message).includes("【本轮提醒】"));
        const roleNote = messages.filter((message) => messageText(message).includes("【当前角色："));
        console.log(
          `会话历史：${messages.length} 条消息；含“本轮提醒”的 ${injected.length} 条、含“当前角色”的 ${roleNote.length} 条（期望都是 0）`,
        );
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
