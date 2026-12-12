/**
 * 第 07 课配套 · 输入改写 + 上下文注入（扩展的第二、三类能力）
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
 *      返回值原样作为请求；下标 0 的 system 承载提示词和工具声明，删掉会报错。这里只观察不修改。
 *
 * 工厂带参数：createInspectionPolicy({...}) 用闭包把“当前用户/角色”放进钩子，
 * 这正好对上多用户场景——每个用户的 loader 拿到的策略里，身份是定死的。
 */
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";

export const policyStats = {
  /** 输入被改写的次数 */
  rewritten: 0,
  /** 请求模型的总次数（= context 钩子被调用次数） */
  contextCalls: 0,
  /** 实际注入了提醒的次数 */
  injected: 0,
};

/** 报告口令：/报告 task_1 */
const reportCommand = /^\/报告\s*(\S+)?$/;

export function createInspectionPolicy(who: {
  user_name: string;
  role_name: string;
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

      const reminder = {
        role: "user" as const,
        content: [
          {
            type: "text" as const,
            text: [
              "【本轮提醒】",
              `当前用户：${who.user_name}（${who.role_name}）`,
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

    // ---- 请求前最后一步：只观察完整上下文（含 system），不修改 ----
    pi.on("context_with_system", (event) => {
      const head = event.messages[0];
      const systemLength =
        head?.role === "system"
          ? typeof head.content === "string"
            ? head.content.length
            : "非字符串内容"
          : "（缺少 system 消息）";
      console.log(
        `[策略] context_with_system：共 ${event.messages.length} 条，首条=${head?.role ?? "空"}，system 长度=${systemLength}`,
      );
      // 不返回 = Pi 沿用当前列表原样发请求
    });
  };
}
