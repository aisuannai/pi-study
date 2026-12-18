/**
 * 高级扩展攻关 #1 配套 · 压缩三件套 + appendEntry（扩展工厂）
 *
 * ── 先讲大白话 ─────────────────────────────────────────────
 * JSONL 会话文件 = 账本（append-only，写进去就擦不掉）；
 * 模型上下文 = 投影（每次请求从账本里“从某个起点往后”算出来的一段）。
 * 压缩做的事：在账本上**追加**一条 compaction 行（带 firstKeptEntryId），
 * 把投影起点挪到这条线；被越过的老行**一行不删**——回放、审计、恢复永远有全量历史。
 *
 * 手动压缩和自动压缩不是两套代码：
 *   /compact 命令、RPC、扩展调 session.compact() 走“manual”入口，
 *   上下文超阈值 / 溢出走 “threshold” / “overflow” 入口——
 *   两条路在 session_before_compact 钩子汇合，再共调底层 compact()
 *   （agent-session.d.ts:753 的文档注释原话）。
 *   所以实验不用撑长对话烧 token：手动触发就能复现整条钩子链，reason="manual"。
 *
 * 三个钩子的契约差别（1.6.1，dist/core/extensions/types.d.ts）：
 *   1. session_before_compact（:626，门控/替换）：
 *      preparation 里给了 firstKeptEntryId、messagesToSummarize（将被摘要的消息）；
 *      返回 { cancel: true } 叫停这次压缩；或返回 { compaction } 自带摘要、跳过模型调用。
 *   2. session_compact（:638，通知）：compactionEntry 是**落盘后**的成品
 *      （summary / firstKeptEntryId / tokensBefore），返回值被忽略。
 *   3. session_compact_failed（:648，通知）：aborted=true 表示被取消（含钩子叫停），
 *      errorMessage 是非中止原因的失败文本；willRetry 只在 overflow 恢复时为 true。
 *
 * appendEntry（ExtensionAPI，types.d.ts:1325）：
 *   落一条 type:"custom"（session-manager.d.ts:81）、带 customType 的账本行，**不进模型上下文**。
 *   想喂回模型要自己读出来再注入。这里在 session_compact 里顺手落一条审计——
 *   压缩天然是值得留痕的节点：什么时候压的、从哪条开始保留，产品排障全靠它。
 */
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";

/** 统计（驱动 /stats 打印用；模块级单例，同 policyStats 的做法） */
export const compactStats = {
  /** before_compact 触发次数（= 压缩尝试次数，含被叫停的） */
  beforeCompact: 0,
  /** 成功落盘 compaction 行的次数 */
  compacted: 0,
  /** 失败/被取消次数 */
  failed: 0,
  /** 其中被 /cancel on 主动叫停的次数 */
  cancelled: 0,
  /** appendEntry 落盘条数 */
  appended: 0,
};

/** 最近一次成功压缩的账本证据（驱动 /jsonl 对照用） */
export const compactDebug = {
  lastReason: "",
  lastFirstKeptEntryId: "",
  lastTokensBefore: 0,
  lastSummaryHead: "",
};

/**
 * 一次性开关：armed=true 时叫停**下一次**压缩，用完自动回弹。
 * 为什么做成一次性：{ cancel: true } 如果忘关，产品的自动压缩会被它一直杀掉——
 * 那是“压缩永远不发生”级别的故障，实验装置不能带这种枪走火。
 */
export const cancelNextCompaction = { armed: false };

export function createCompactionProbe(): ExtensionFactory {
  return (pi) => {
    // ---- 门控：压缩之前（唯一能叫停/替换摘要的位置） ----
    pi.on("session_before_compact", (event) => {
      compactStats.beforeCompact += 1;
      const preparation = event.preparation;
      console.log(
        `\n[压缩前] reason=${event.reason} willRetry=${event.willRetry} 待摘要=${preparation.messagesToSummarize.length} 条 切分轮=${preparation.isSplitTurn ? "是" : "否"} tokensBefore≈${preparation.tokensBefore}`,
      );

      if (cancelNextCompaction.armed) {
        cancelNextCompaction.armed = false;
        compactStats.cancelled += 1;
        console.log("[压缩前] 扩展返回 { cancel: true }，这次压缩被叫停");
        return { cancel: true };
      }
      // 返回 undefined = 不干预：让 SDK 调一次模型自己生成摘要
      //（这 1 次调用就是手动压缩的全部费用）。
      // 想省这次调用，可以返回 { compaction: { summary, firstKeptEntryId, tokensBefore } }
      // 完全自带摘要——产品里接自己的摘要服务就走这条路。本实验不启用，先看默认行为。
    });

    // ---- 通知：压缩成功（此时 compaction 行已经落盘） ----
    pi.on("session_compact", (event) => {
      compactStats.compacted += 1;
      const entry = event.compactionEntry;
      compactDebug.lastReason = event.reason;
      compactDebug.lastFirstKeptEntryId = entry.firstKeptEntryId;
      compactDebug.lastTokensBefore = entry.tokensBefore;
      compactDebug.lastSummaryHead = entry.summary.replace(/\s+/g, " ").slice(0, 60);
      console.log(
        `[压缩后] fromExtension=${event.fromExtension} firstKept=${entry.firstKeptEntryId.slice(0, 8)}… tokensBefore=${entry.tokensBefore} 摘要头=${compactDebug.lastSummaryHead}`,
      );

      // 顺手验证 appendEntry：落一条 custom 审计行——模型看不到（/state 查不到）、账本里有（/jsonl 有）。
      pi.appendEntry("compaction_audit", {
        at: new Date().toISOString(),
        reason: event.reason,
        firstKeptEntryId: entry.firstKeptEntryId,
      });
      compactStats.appended += 1;
      console.log('[审计] appendEntry("compaction_audit") 已落账本（不进模型上下文）');
    });

    // ---- 通知：压缩失败或被取消 ----
    pi.on("session_compact_failed", (event) => {
      compactStats.failed += 1;
      console.log(
        `[压缩失败] reason=${event.reason} aborted=${event.aborted} willRetry=${event.willRetry} errorMessage=${event.errorMessage ?? "（无）"}`,
      );
    });
  };
}
