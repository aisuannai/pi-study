/**
 * 第 07 课配套 · 输入改写 + 上下文注入（扩展的第二、三类能力）
 *
 * ── 先讲大白话 ─────────────────────────────────────────────
 * 会话历史 = 会议纪要，写进去就擦不掉；请求上下文 = 每次开会前发的一张纸，用完就扔。
 * 这一张纸用完就扔，换来三件好事：
 *   1. 永远最新：权限被降、告警清掉了，下一张纸自然就是新状态，不用回头改纪要；
 *   2. 所见非所存：发给模型前把手机号打码，纪要里仍是原文，事后能查账；
 *   3. 可裁剪：上下文太长只带最近几页，纪要一页不少，回放和追责都不受影响。
 *
 * 典型场景（巡视系统里天天遇到）：
 *   上午张三是巡视员，能建任务；下午被降成只读。
 *   - 如果把“他能建任务”写进历史消息，下午模型还照旧说能建——历史是冻住的；
 *   - 写在 context 里，下午第一个请求就是“只读”，不用重建会话、不用清历史。
 *   反过来：
 *   - 要一直生效的（身份、安全底线、输出格式）→ 放 loader 的 systemPrompt；
 *   - 要跨会话记住的事实（“我叫张三”）→ 放正常消息或自己的存储；
 *   - 只给审计看的（埋点、状态流水）→ 放 appendEntry，落盘但不进模型。
 *   口诀：会变的放 context，不变的放 system，要留底的放历史/存储。
 *
 * 工程注意：
 *   - 钩子是“每次 LLM 调用”都跑，不是每轮对话一次。一轮查 3 次工具 = 注入 4 次，
 *     所以注入内容要短、要按需；别在钩子里做慢查询。
 *   - 动态内容追加在消息末尾、system 保持稳定，才能吃到 prompt cache；
 *     改 system 会让整段前缀缓存失效，成本和延迟一起涨。
 *
 * 和 inspection-guard.ts 的分工：
 *   - guard：工具执行前/后（控制“能做什么”）
 *   - policy：用户输入进模型前（控制“它听到什么、看到什么”）
 *
 * 两个钩子的契约差别（1.6.1）：
 *   1. input：用户消息进入 Agent 之前触发。
 *      返回 { action: "transform", text } 用新文本替换；{ action: "handled" } 表示吃掉、不产生回复。
 *      这是“改写用户话术”的唯一正确位置——subscribe 里改不了，因为那时消息已经进会话了。
 *   2. context：每次请求模型前触发，messages 是“不含 system”的克隆。
 *      返回值（或原地改 event.messages）只用于**本次请求**，不会写回会话历史。
 *      所以“每轮环境提醒”适合放这里：模型每次都看得到，会话里却不留垃圾。
 *   3. context_with_system：所有 context 处理完之后触发，拿到含 system 的完整列表，
 *      返回值原样作为请求；下标 0 的 system 承载提示词和工具声明，删掉会报错。
 *      本示例用它按角色“贴一张会变的便签”（只影响本次请求，不写回历史）。
 *
 * 工厂带参数：createInspectionPolicy({ user_name, role })
 *   - user_name 传字符串：身份在构造时固定；
 *   - role 传的是**函数**（() => string），每次请求现取。
 * 这就是“可切换角色”的关键：传函数能拿到最新值，传字符串只有当时的快照。
 */
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";

export const policyStats = {
  /** 输入被改写的次数 */
  rewritten: 0,
  /** 请求模型的总次数（= context 钩子被调用次数） */
  contextCalls: 0,
  /** 实际注入了提醒的次数 */
  injected: 0,
  /** system 被按角色改写的次数（每次请求都算一次） */
  systemRewrites: 0,
};

/** 给 /system 命令看的调试信息：最近一次请求真正发出去的 system 文本 */
export const policyDebug = {
  lastSystemText: "",
  lastRequestAt: "",
  lastRole: "",
};

/** 角色 → 追加到系统提示词里的规则（真实系统应从数据库/配置读，别写死） */
const roleRules: Record<string, string> = {
  巡视员:
    "【当前角色：巡视员】可以创建、查询任务并生成报告；创建前先向用户确认区域；数字必须来自工具结果，查不到就直说没有记录。",
  管理员:
    "【当前角色：管理员】可以查询任务、生成报告，但没有创建任务的权限；用户要创建时请让他找巡视员；进度以工具返回为准。",
  审核员:
    "【当前角色：审核员】只读审核：只生成报告，不创建、不修改任何数据；先给结论，再给依据；查不到就直说没有记录。",
};

const fallbackRoleRule = "【当前角色：未识别】只做只读查询，不创建、不修改任何数据。";

/** /role 可以切换的角色清单（就是上面规则的键，保证不会切到没有规则的角色） */
export const policyRoleNames = Object.keys(roleRules);

/** 把 system 消息的正文和所有 section 拼成一段文本（只用于打印/调试） */
function systemMessageText(message: {
  content?: unknown;
  sections?: Record<string, string | null>;
}): string {
  const base =
    typeof message.content === "string"
      ? message.content
      : Array.isArray(message.content)
        ? message.content
            .map((part) =>
              part && typeof part === "object" && "text" in part ? String(part.text) : "",
            )
            .join("\n")
        : "";
  const sections = Object.values(message.sections ?? {}).filter(
    (value): value is string => typeof value === "string",
  );
  return [base, ...sections].filter((part) => part.length > 0).join("\n\n");
}

/** 报告口令：/报告 task_1 */
const reportCommand = /^\/报告\s*(\S+)?$/;

export function createInspectionPolicy(who: {
  user_name: string;
  /** 传函数而不是字符串：每次请求现取，角色切换立即生效 */
  role: () => string;
}): ExtensionFactory {
  return (pi) => {
    // ---- 入口：改写用户输入 ----
    pi.on("input", (event) => {
      // 只认“/报告”，其它输入原样放行（返回 undefined = 不干预）
      const matched = event.text.match(reportCommand);
      if (!matched) return;

      const taskId = matched[1];
      const text = taskId
        ? `请先调用 get_inspection_task 查询任务 ${taskId} 的详情，再调用 generate_inspection_report 为它生成 markdown 报告。进度以工具返回为准，不要编造。`
        : "用户想生成巡视报告但没给任务 id。请告诉用户正确用法是 /报告 <任务id>（例如 /报告 task_1）。";

      policyStats.rewritten += 1;
      console.log(`[策略] input 改写：${event.text} → ${text.slice(0, 40)}…`);

      return { action: "transform", text };
    });

    // ---- 请求前：往本次上下文里塞一条“本轮提醒”（不写回会话） ----
    pi.on("context", (event) => {
      policyStats.contextCalls += 1;

      // 身份固定，角色现取：所以 /role 一切换，下一次请求的提醒就是新角色。
      // who.role() 每次调用才求值（闭包读变量）；扩展是“拉”，不是“推”。
      // 真实系统里“权限、未读数、告警数”同样应该在这里每次现查：
      // 用户下午被降成只读，下一个请求的提醒就该写“只读”，不用重建会话、不用清历史。
      const reminder = {
        role: "user" as const,
        content: [
          {
            type: "text" as const,
            text: [
              "【本轮提醒】",
              `当前用户：${who.user_name}（${who.role()}）`,
              `当前时间：${new Date().toLocaleString("zh-CN")}`,
              "规则：先查工具再回答；查不到就说明没有记录，不要编造。",
            ].join("\n"),
          },
        ],
        timestamp: Date.now(),
      };

      policyStats.injected += 1;
      console.log(
        `[策略] context 第 ${policyStats.contextCalls} 次请求：消息 ${event.messages.length} 条 → 追加提醒后 ${event.messages.length + 1} 条（只影响本次请求）`,
      );

      // 返回新数组；也可以 event.messages.push(reminder) 原地改
      return { messages: [...event.messages, reminder] };
    });

    // ---- 请求前最后一步：完整上下文（含 system）----
    // 大白话：上一张“会前纸”只写正文；这一张连“会议纪律”也摆在你面前——
    // system 消息里装着身份、规则和工具清单。而且你交回去什么，它就原样发什么，
    // 所以只有这里能改系统提示词。
    //
    // 什么时候用它：
    //   - 按租户/角色换系统提示（同一会话切到“审核员模式”，下一请求就换规则）；
    //   - 动态加/减工具（toolsAdded / toolsRemoved 就挂在 system 消息上）；
    //   - 审计“最终到底发了什么”（教程 J.5 在这里 dump 完整 payload）。
    //
    // 三条硬规矩：
    //   1. 下标 0 必须还是 system——提示词和初始工具声明都在里面。删了不会中断，
    //      Pi 只报一个扩展错误，然后真把“没有提示词、没有工具”的请求发出去；
    //   2. 和 context 一样只管本次请求：每次都是新克隆，不写回会话、不会累积；
    //   3. 改 system 会让 prompt cache 整段失效，又慢又贵。能放 context 的就别放这。
    //
    // 本示例做的事（对应上面第 1 种场景）：
    //   不覆盖 loader 写的底稿，只在 system 上“贴一张角色便签”——用 sections 机制，
    //   键名固定（“运行时角色规则”），所以每次请求都是替换同一张，不会越贴越多。
    //   角色规则本身应该来自数据库/配置；这里写死只是为了看得清楚。
    pi.on("context_with_system", (event) => {
      const head = event.messages[0];
      // 安全兜底：首条不是 system 就原样放行，别硬造一个消息出来
      if (!head || head.role !== "system") {
        console.log("[策略] context_with_system：首条不是 system，跳过改写");
        return;
      }

      // 关键：这里现取角色。传字符串是“开工时的快照”，传函数才是“此刻的身份”：
      // 函数捕获的是调用方的变量（闭包），这一行执行时才去读 currentRole。
      const role = who.role();
      const rule = roleRules[role] ?? fallbackRoleRule;
      const rewritten = {
        ...head,
        // 同一个键名 = 每次替换，不是追加；sections 会渲染在正文之后
        sections: { ...head.sections, 运行时角色规则: rule },
      };
      const messages = [rewritten, ...event.messages.slice(1)];

      policyStats.systemRewrites += 1;
      policyDebug.lastSystemText = systemMessageText(rewritten);
      policyDebug.lastRequestAt = new Date().toLocaleString("zh-CN");
      policyDebug.lastRole = role;
      console.log(
        `[策略] context_with_system：已给「${role}」贴上角色规则（只对本次请求），system 共 ${policyDebug.lastSystemText.length} 字`,
      );

      // 返回 = 原样作为本次请求；如果这里不返回，Pi 就沿用没贴便签的版本
      return { messages };
    });
  };
}
