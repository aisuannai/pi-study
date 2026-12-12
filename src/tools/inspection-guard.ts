/**
 * 第 07 课配套 · 巡视工具的“扩展护栏”
 *
 * 为什么单独一个文件：
 *   扩展就是一段“注册钩子”的纯逻辑，和 CLI 交互无关。
 *   放在这里可以脱离模型单独测试（见课堂验证脚本），也方便别的入口复用。
 *
 * 这里只演示“拦下来 / 改参数 / 执行后观察”三件最小的事。
 * 真正的硬上限（比如一次最多创建几个任务）仍建议在工具 execute() 里再查一遍：
 * 扩展可能被禁用、可能被别的扩展覆盖，工具自身才是最后一道防线。
 */
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";

/** 护栏统计：模块级，供 /guard 命令查看（真实服务里应该按用户/会话分区） */
export const guardStats = {
  blocked: 0,
  passed: 0,
  autoFilled: 0,
};

/** 扩展工厂：只写规则，不写业务 */
export const inspectionGuard: ExtensionFactory = (pi) => {
  console.log("[扩展] inspectionGuard 已加载（每次 loader.reload() 都会重新跑一次工厂，这里只 reload 一次）");

  // ---- 关卡 1：工具执行之前（可以拦截、可以改参数）----
  pi.on("tool_call", (event) => {
    if (event.toolName !== "run_inspection_task") return;

    // tool_call 的 input 类型宽（内置工具各有各的字段），这里按自定义工具读
    const input = event.input as Record<string, unknown>;
    const taskName = String(input.task_name ?? "");

    // 规则 A：拦截。返回 { block: true }，SDK 就不会调用工具的 execute()
    if (taskName.length > 20) {
      guardStats.blocked += 1;
      return {
        block: true,
        reason: "扩展护栏：任务名称最长 20 个字，请缩短后重试。",
      };
    }

    // 规则 B：改参数。直接原地修改 event.input，而不是返回“新参数”
    if (!input.area) {
      input.area = "未指定区域（扩展自动补全）";
      guardStats.autoFilled += 1;
      console.log("[扩展] 发现 area 为空，已自动补全");
    }

    guardStats.passed += 1;
    return;
  });

  // ---- 关卡 2：工具执行之后（观察，不改变流程）----
  pi.on("tool_result", (event) => {
    if (event.toolName !== "run_inspection_task") return;
    console.log(
      `[扩展] 审计：run_inspection_task 已执行，isError=${event.isError}，参数=${JSON.stringify(event.input)}`,
    );
  });
};
