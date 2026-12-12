/**
 * 第 07 课练习 · 在 dynamic-user-tool.ts 上接一道“扩展护栏”
 *
 * 对比原版（dynamic-user-tool.ts）只多两件事：
 *   1. 用 src/tools/inspection-guard.ts 里的扩展工厂（pi.on("tool_call") + pi.on("tool_result")）
 *   2. 调 createUserSpace 时把工厂放进第二个参数 extensions
 *
 * 机制主线（谁在什么时机调用什么）：
 *   createUserSpace(user, [inspectionGuard]) 内部 new DefaultResourceLoader({ extensionFactories })
 *     → await loader.reload() 时逐个调用工厂：inspectionGuard(pi)
 *     → 工厂里用 pi.on(...) 注册钩子，挂在这次 loader 的扩展运行时上
 *     → createAgentSession 复用这个 loader，钩子随会话生效
 *     → 模型发起工具调用时，SDK 先跑 tool_call 钩子；返回 { block: true } 就跳过 execute()
 *   工厂状态（闭包/模块变量）就是这个 loader 的护栏状态，reload() 会重新执行工厂。
 *
 * 口语记忆：subscribe 是“看直播”，返回值没人收；pi.on 是“关卡”，SDK 会读约定返回值。
 */
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import {
  users,
  createUserSpace,
} from "../common/common.ts";
// 扩展的“规则”单独放在 src/tools/inspection-guard.ts，这里只负责把它接进会话
import { inspectionGuard, guardStats } from "../tools/inspection-guard.ts";

import {
  createAgentSession,
  ModelRuntime,
} from "@earendil-works/pi-coding-agent";

/** 输入 user_code 选一个用户；也支持输入列表里的序号 */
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

  // 第二个参数就是扩展入口：不传 = 和原版一模一样，没有任何护栏
  const space = await createUserSpace(user, [inspectionGuard]);

  const { session } = await createAgentSession({
    model,
    modelRuntime,
    resourceLoader: space.loader,
    cwd: space.workspace,
    sessionManager: space.sessionManager,
    customTools: user.role.tools,
    tools: user.role.tools.map((item) => item.name),
  });

  // 注意：这里仍然是“观察通道”，回调的返回值会被忽略。
  // 下面这些打印只是让时间线看得见，不能在这里拦截工具。
  const unsubscribe = session.subscribe((event) => {
    try {
      if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
        process.stdout.write(event.assistantMessageEvent.delta);
      }
      if (event.type === "tool_execution_start") {
        console.log(`\n[start] ${event.toolName} 参数=${JSON.stringify(event.args)}`);
      }
      if (event.type === "tool_execution_end") {
        console.log(
          `[end]   ${event.toolName} 结果=${JSON.stringify(event.result)} 失败=${event.isError ? "是" : "否"} 耗时=${event.durationMs}ms`,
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
        "  /quit  退出",
        "  /tools 查看当前角色的工具",
        "  /guard 查看护栏拦截统计",
        "",
        "试一试：",
        "  1) 帮我创建一个巡视任务，名字叫“夜间巡视”，不要填区域   → 看扩展自动补全 area",
        "  2) 创建一个名字超过 20 个字的任务                        → 看 tool_call 拦截",
        "  被拦截时你会看到 [start] 和 [end] 都出现了、end 里失败=是，但工具业务代码没有执行。",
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

      if (human_input === "/guard") {
        console.log(
          `护栏统计：拦截 ${guardStats.blocked} 次，放行 ${guardStats.passed} 次，自动补全 ${guardStats.autoFilled} 次`,
        );
        continue;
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
 * 踩坑实验（想做时把这段挪进 session.subscribe 试试）：
 *
 *   session.subscribe((event) => {
 *     if (event.type === "tool_execution_start" && event.toolName === "run_inspection_task") {
 *       return { block: true, reason: "超限" };
 *     }
 *   });
 *
 * 结果：工具照跑。subscribe 是观察通道，SDK 不收集它的返回值；
 * 只有扩展里的 tool_call 钩子，返回值才会被 beforeToolCall 读取。
 */
