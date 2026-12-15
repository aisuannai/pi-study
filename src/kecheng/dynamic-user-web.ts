/**
 * 第 08 课 · 多用户 → Web：把 for 循环里的「每用户一套会话」改成按请求路由
 *
 * ── 先看整体：这个文件到底在干什么？ ────────────────────────
 * 你可以把它想成一个“多用户聊天前台”：
 *   1. 浏览器先选一个用户登录（POST /login），前台发一张签过名的身份令牌（token）；
 *   2. 浏览器每次发消息（POST /chat），都带着这张令牌；
 *   3. 前台先验令牌（认证），从令牌里拿到 userId，再查这个用户在 users 配置里的资料；
 *   4. 按 userId 找到这个用户专属的会话对象（AgentSession）：
 *      - 第一次来：现建一套「模型运行时 + 工作区/配置/会话目录 + 会话」；
 *      - 之后再来：直接复用 Map 里缓存的那一套 → 所以多轮聊天有记忆；
 *   5. 调 session.prompt(消息)，同时订阅 Pi 发出的事件，把文字增量/工具状态转成 SSE 推回浏览器。
 *
 * ── 和 for 循环版本（src/kecheng/dynamic-user-workspace.ts）的区别 ──
 *   for 循环版：启动后把 users 里的每个用户都建一遍会话，每人只问一句就 dispose；
 *              它是“批量跑一遍”，不是按请求响应，也谈不上多轮。
 *   Web 版：不预建、不遍历，而是“谁发请求就建谁”（懒创建），并且把会话存进
 *          registry（Map<user_code, Promise<UserEntry>>）——这张 Map 就是“路由表”：
 *          同一个用户后续请求还走同一个会话（多轮记忆），
 *          不同用户永远落在不同 entry（历史、cwd、agentDir、角色工具、系统提示词各自隔离）。
 *
 * ── 启动方式（本地教学演示，会真实调用模型）──
 *   AUTH_SECRET=dev-secret node src/kecheng/dynamic-user-web.ts
 * 然后浏览器打开：http://localhost:18787
 *
 * ── 安全提醒（很重要，别直接照搬到线上）──
 *   - POST /login 只是本地演示用的“选一个已有用户就发令牌”，没有任何密码校验；
 *     生产环境必须换成真实登录 / IdP（统一身份认证），令牌也应换成真实会话凭证。
 *   - 角色工具（user.role.tools）只决定“模型能看到哪些工具”，不能代替数据权限；
 *     真正的权限校验必须写在工具的 execute() 里，按已认证用户检查能访问哪些数据。
 *   - 不要把原始异常、API Key 或其他用户的会话内容发回浏览器。
 */
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createAgentSession,
  ModelRuntime,
  type AgentSession,
  type AgentSessionEvent,
} from "@earendil-works/pi-coding-agent";
import { AuthError, authenticate, issueToken } from "../auth.ts";
import { createUserSpace, users, type User } from "../common/common.ts";

// ---------------------------------------------------------------------------
// 一、常量配置
// ---------------------------------------------------------------------------

/** 监听端口：优先读环境变量 PORT，没配就用 18787（五位数，避免和常见 8080 冲突） */
const PORT = Number.parseInt(process.env.PORT ?? "18787", 10);

/** 请求体最大字节数：防止有人塞一个超大 JSON 把内存撑爆 */
const MAX_BODY_BYTES = 100_000;

/** 同一个用户最多允许排队的请求数（包含正在执行的那条）；超过直接回 429 */
const MAX_QUEUED_REQUESTS = 5;

/**
 * 聊天页面 HTML 文件的位置。
 * import.meta.url 是当前 TS 文件自身的路径（file://...）；
 * dirname(fileURLToPath(...)) 把它转成本文件所在的目录，再拼上同目录的 html 文件名。
 */
const PAGE_FILE = join(dirname(fileURLToPath(import.meta.url)), "dynamic-user-web.html");

// ---------------------------------------------------------------------------
// 二、用户会话缓存（路由表）
// ---------------------------------------------------------------------------

/**
 * 一个用户在服务端手里的全部东西。
 * 可以理解成前台给每位用户保存的一个“工位”：
 */
type UserEntry = {
  /** 这个用户的配置：名字、模型、角色、提示词、三个目录路径等 */
  user: User;
  /**
   * 这个用户专属的模型运行时。
   * 它管“用哪个 provider / key / 模型目录”，和 loader 的 agentDir 是两条独立路径。
   */
  modelRuntime: ModelRuntime;
  /**
   * 这个用户的会话运行时对象。
   * 会话历史存在它内部的 SessionManager 里；连续调用同一个 session.prompt() 才是多轮对话。
   */
  session: AgentSession;
  /**
   * 该用户串行队列的队尾 Promise。
   * SDK 规定：同一个会话正在流式输出时，不能直接再调用 prompt()，
   * 所以同一用户的请求要在这里排队，一条跑完再跑下一条。
   * 不同用户的 entry 各不相同，所以用户之间互不阻塞、可以并行。
   */
  tail: Promise<void>;
  /** 已入队但尚未执行完的请求数（包含正在执行的那条），用来限制排队长度 */
  pending: number;
};

/**
 * 路由表：userId（也就是 user_code）→ 该用户的会话 Promise。
 *
 * 为什么 Map 里存的是 Promise<UserEntry>，而不是直接存 UserEntry？
 *   因为“第一次创建会话”是异步的（要 await ModelRuntime.create、loader.reload 等）。
 *   如果同一用户的两个首次请求几乎同时到达：
 *     请求 A 先查到没有 → 创建 Promise 并立刻放进 Map → 请求 B 查到有 Promise → 和 A 等同一个结果。
 *   这样就不会给同一个用户建出两份 AgentSession（各自有各自历史，会串台）。
 *
 * 注意：这里不是“所有用户共用一个全局 session”，而是“每个用户一格”；
 * 共享的只是同一份服务端代码（同一份“配方”），不是对话状态。
 */
const registry = new Map<string, Promise<UserEntry>>();

/**
 * 按 user_code 在 users 配置表里找用户。
 * 找不到返回 undefined；调用方必须处理“未配置用户”，不能默默当匿名用户放行。
 */
function findUser(userCode: string): User | undefined {
  return users.find((item) => item.user_code === userCode);
}

// ---------------------------------------------------------------------------
// 三、给一个用户建“工位”（只在第一次请求时调用一次）
// ---------------------------------------------------------------------------

/**
 * 真正创建某个用户会话的函数。
 * 对应 for 循环版里那一大段“每个用户单独一个 ModelRuntime + createUserSpace + createAgentSession”，
 * 只不过这里不再用 for 循环批量建，而是由某个用户的第一次请求触发。
 */
async function createUserEntry(user: User): Promise<UserEntry> {
  // ① 每个用户单独一份 ModelRuntime，互不影响。
  //    它默认会读取本机的模型目录和凭据（~/.pi/agent 下的配置）。
  const modelRuntime = await ModelRuntime.create();

  // ② 按用户配置里指定的 provider_id + model_id 精确选模型。
  //    找不到就抛错——不靠“随便取第一个可用模型”碰运气。
  const model = modelRuntime.getModel(user.provider_id, user.model_id);
  if (!model) throw new Error(`可用模型没有 ${user.model_name}`);

  // ③ 如果这个用户配置了自己的 api_key，就在运行时覆盖该 provider 的 key。
  //    这和对齐 dynamic-user-model.ts 的写法一致；不配置则沿用本机默认凭据。
  if (user.api_key) {
    await modelRuntime.setRuntimeApiKey(model.provider, user.api_key);
  }

  // ④ 准备该用户的空间：三个平级目录（workspace / agent / sessions）、
  //    资源加载器（系统提示词、技能、扩展等都在这里装配）、会话管理器。
  //    第三个参数 continueRecent=true：进程重启后，从该用户的 sessions 目录里
  //    打开最新的一份会话文件继续聊（目录里没有会话时等同于新建）。
  //    注意：不传这个参数时默认是 SessionManager.create，每次都是全新会话。
  const space = await createUserSpace(user, [], { continueRecent: true });

  // ⑤ 用装配好的材料创建 SDK 会话。
  //    这里每个配置项都在决定一件事：
  const { session } = await createAgentSession({
    // 用哪个模型（provider + model id 已经选好）
    model,
    // 模型运行时（管认证、请求等）
    modelRuntime,
    // 资源加载器：决定发给模型的系统提示词、工具声明、扩展等
    resourceLoader: space.loader,
    // 会话的工作目录：文件工具的相对路径、bash 起点、系统提示词里的 <cwd> 段都看它。
    // 它和 loader 的 cwd 要同时传同一个值，二者各管一摊，不能互相代替。
    cwd: space.workspace,
    // 这个用户自己的会话历史管理器（独立目录、独立 JSONL 文件）
    sessionManager: space.sessionManager,
    // 注册这个角色拥有的工具（定义）
    customTools: user.role.tools,
    // 只放行这些工具名（模型能看见、能调用的工具集合）。
    // 例：张三巡视员 3 个工具、李四管理员 2 个、王五审核员 1 个。
    tools: user.role.tools.map((item) => item.name),
  });

  // ⑥ 返回这个用户的完整“工位”。
  //    tail 从已完成的 Promise 开始，表示此刻队列里没有待执行任务；
  //    pending 从 0 开始计数。user / modelRuntime / session 都留给后续请求复用。
  return { user, modelRuntime, session, tail: Promise.resolve(), pending: 0 };
}

/**
 * 取这个用户的会话；没有就现建，并缓存进路由表。
 *
 * 返回 Promise 是为了合并并发首次请求：
 *   第一个请求发起创建并立即把 Promise 放进 registry；
 *   第二个并发请求直接拿到同一个 Promise，await 出同一个 UserEntry。
 */
function getOrCreateEntry(user: User): Promise<UserEntry> {
  const existing = registry.get(user.user_code);
  if (existing) return existing;

  const pending = createUserEntry(user).catch((error: unknown) => {
    // 建会话可能失败（比如模型不可用、没配凭据、加载器报错）。
    // 失败的结果不要留在缓存里，否则这个用户以后永远拿到失败的 Promise；
    // 删掉缓存，下一次请求还能重新尝试创建。
    registry.delete(user.user_code);
    throw error;
  });
  registry.set(user.user_code, pending);
  return pending;
}

/**
 * 把任务追加到某个用户的串行队列尾部。
 *
 * 原理很朴素：Promise 的 then 可以串成一条链。
 *   entry.tail 代表“当前队尾”，新任务接在它后面；
 *   任务无论成功还是失败，后面的任务都要继续能执行，
 *   所以 entry.tail 用 then(() => undefined, () => undefined) 把结果“吞掉”，
 *   只保留“上一件事已经结束”这个信号；而返回给调用方的 run 会如实成功或失败。
 *
 * 为什么要排它：同一个 AgentSession 同一时刻只能跑一条 prompt，
 * 正在输出时直接再 prompt() 会抛 "Agent is already processing..."。
 * 排队以后，同一用户的第二条消息会等第一条跑完再开始。
 */
function enqueue(entry: UserEntry, task: () => Promise<void>): Promise<void> {
  const run = entry.tail.then(task, task);
  entry.tail = run.then(() => undefined, () => undefined);
  return run;
}

// ---------------------------------------------------------------------------
// 四、HTTP 小工具
// ---------------------------------------------------------------------------

/**
 * 读取并解析 JSON 请求体（Node 的 http 模块不会自动帮你解析）。
 *
 * 步骤：监听 data 事件一段段收字符串 → 超过上限就报错 → 全部收完后 JSON.parse。
 * 另外还要确认解析出来的是普通对象，而不是数组、null、数字等。
 */
function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let data = "";
    let settled = false; // 防止重复 resolve / reject

    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      if (settled) return;
      data += chunk;
      if (data.length > MAX_BODY_BYTES) {
        settled = true;
        reject(new Error("body too large"));
      }
    });
    req.on("end", () => {
      if (settled) return;
      try {
        const parsed: unknown = JSON.parse(data || "{}");
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          settled = true;
          reject(new Error("json object expected"));
          return;
        }
        settled = true;
        resolve(parsed as Record<string, unknown>);
      } catch {
        settled = true;
        reject(new Error("bad json"));
      }
    });
    req.on("error", (error) => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
  });
}

/** 发一个 JSON 响应；如果响应头已经发出去了，只结束连接，避免 Node 报错 */
function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

/**
 * 按 SSE（Server-Sent Events）的格式写一条事件。
 * SSE 的格式约定是：每条消息写成 "data: <内容>\n\n"（结尾空行表示一条事件结束）。
 * 浏览器端用 fetch 读流时，就按这两个换行把一条条事件切出来再 JSON.parse。
 */
function sseWrite(res: ServerResponse, payload: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

// ---------------------------------------------------------------------------
// 五、请求处理总入口：按“请求方法 + 路径”分发
// ---------------------------------------------------------------------------

async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  // req.url 可能带查询串（?xxx），这里只取路径部分；没有就按 "/" 处理
  const url = (req.url ?? "/").split("?")[0] ?? "/";
  const method = req.method ?? "";

  // ① 健康检查：给容器/探针用，不需要登录
  if (method === "GET" && url === "/healthz") {
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end("ok");
    return;
  }

  // ② 首页：把同目录的 dynamic-user-web.html 原样发给浏览器
  if (method === "GET" && url === "/") {
    const html = await readFile(PAGE_FILE, "utf8");
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(html);
    return;
  }

  // ③ 用户列表：给登录页的下拉框用。
  //    只暴露展示用的名字/角色/工具名，不包含 api_key、目录等敏感信息。
  if (method === "GET" && url === "/users") {
    sendJson(
      res,
      200,
      users.map((item) => ({
        user_code: item.user_code,
        user_name: item.user_name,
        role_name: item.role.role_name,
        tool_names: item.role.tools.map((tool) => tool.name),
      })),
    );
    return;
  }

  // ④ 登录（仅本地教学演示！）：
  //    “选一个 users 里已有的用户”就签发一张带签名和有效期的令牌。
  //    这里没有密码校验，千万不要当成真实登录接口。
  //    生产环境应该验证密码/验证码/SSO，再由可信的 IdP 确认身份。
  if (method === "POST" && url === "/login") {
    let body: Record<string, unknown>;
    try {
      body = await readJson(req);
    } catch {
      sendJson(res, 400, { error: "请求体不合法" });
      return;
    }
    const userCode = typeof body.user_code === "string" ? body.user_code.trim() : "";
    const user = findUser(userCode);
    if (!user) {
      sendJson(res, 404, { error: "用户不存在" });
      return;
    }

    // issueToken 会用 AUTH_SECRET 对 payload（userId、tenantId、过期时间）做 HMAC 签名。
    // 之后的每个 /chat 请求都要经过 authenticate 验签，改 token 或过期都会 401。
    const token = issueToken({ userId: user.user_code, tenantId: "demo" });
    sendJson(res, 200, {
      token,
      user_code: user.user_code,
      user_name: user.user_name,
      role_name: user.role.role_name,
      tool_names: user.role.tools.map((tool) => tool.name),
    });
    return;
  }

  // ⑤ 聊天：核心接口，用 SSE 流式返回
  if (method === "POST" && url === "/chat") {
    // ── 第 1 步：认证。先验令牌，从令牌里拿 userId ──
    // 注意：请求体里就算有人伪造 user_code，这里也完全不看——
    // 身份只能来自验签通过的令牌（这是第 08 课“先认证再路由”的关键）。
    let auth;
    try {
      auth = authenticate(req);
    } catch (error) {
      // 令牌缺失/签名不对/过期都走这里，一律 401，绝不降级成匿名访问
      const status = error instanceof AuthError ? error.status : 401;
      sendJson(res, status, { error: "unauthorized" });
      return;
    }

    // 令牌验过了，还要确认这个 userId 确实在 users 配置表里；
    // 不在配置里的身份（比如别人用同一密钥签了个陌生 id）直接 403。
    const user = findUser(auth.userId);
    if (!user) {
      sendJson(res, 403, { error: "用户未配置" });
      return;
    }

    // ── 第 2 步：校验消息内容 ──
    let body: Record<string, unknown>;
    try {
      body = await readJson(req);
    } catch {
      sendJson(res, 400, { error: "请求体不合法" });
      return;
    }
    const message = typeof body.message === "string" ? body.message.trim() : "";
    if (message.length === 0 || message.length > 4000) {
      sendJson(res, 400, { error: "消息为空或超过 4000 字" });
      return;
    }

    // ── 第 3 步：按已认证用户取会话（懒创建 + 复用 = 同一用户多轮记忆）──
    // 第一次请求到张三：创建张三的会话并放进 registry；
    // 之后张三再来：直接拿到同一个 AgentSession，之前聊过的历史还在它的 SessionManager 里。
    // 如果是李四：key 不同，拿到的是另一套完全独立的会话。
    let entry: UserEntry;
    try {
      entry = await getOrCreateEntry(user);
    } catch (error) {
      // 建会话失败（模型配置有问题等）：把真实错误写服务端日志，只给浏览器一个笼统提示，
      // 不要把内部异常或配置细节泄露给客户端。
      console.error(`[${user.user_code}] 创建会话失败:`, error);
      sendJson(res, 503, { error: "会话初始化失败，请检查模型配置" });
      return;
    }

    // 排队上限：pending 包括正在执行和等待中的请求。
    // 如果同一用户疯狂连发，超过上限就回 429，让他稍后再试，避免无限堆积占内存。
    if (entry.pending >= MAX_QUEUED_REQUESTS) {
      sendJson(res, 429, { error: `该用户排队请求超过 ${MAX_QUEUED_REQUESTS} 条，请稍后再试` });
      return;
    }
    entry.pending++;

    // ── 第 4 步：写 SSE 响应头，告诉浏览器“接下来是持续推送的流” ──
    res.writeHead(200, {
      // 事件流类型；浏览器端用 fetch 的 response.body 读它
      "content-type": "text/event-stream; charset=utf-8",
      // 不要缓存流式响应
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    // 先发一条 SSE 注释行（以冒号开头），让连接立刻建立、浏览器知道连上了
    res.write(": connected\n\n");

    // 两个与“断连”有关的状态，下面会反复用到：
    let closed = false; // 浏览器那一端是否已经断开 / 响应是否已经关了
    let active = false; // 这条请求是否正轮到它执行 prompt（而不是还在排队）

    // ── 第 5 步：监听连接关闭（浏览器关标签页、刷新、网络断开都会触发）──
    // 为什么只在 active 时 abort？
    //   想象同一用户两条消息：第 1 条正在跑（active=true），第 2 条在排队（它的 active=false）。
    //   如果第 2 条的用户关了页面，不应该把正在跑的第 1 条也取消掉；
    //   只有当被关掉的这条请求自己正在执行时，才需要中止当前的 Agent 运行，避免后台继续烧钱。
    res.on("close", () => {
      closed = true;
      if (active) void entry.session.abort();
    });

    try {
      // ── 第 6 步：排队并执行这一轮 prompt ──
      await enqueue(entry, async () => {
        // 排队期间用户可能已经断开，轮到它时直接跳过，不做无用功
        if (closed) return;
        active = true;

        // 这一轮的结果要自己记住，不能事后直接拿 session.getLastAssistantText()：
        // 那个方法会跳过失败/中止且没有文本的消息，模型这轮报错时它会返回上一轮的旧回答。
        let turnFailed = false;
        let turnText = "";

        // 订阅只在这一轮执行期间存在，事件也只回给“发起这轮请求”的这条 SSE 连接。
        // 为什么不在整条会话生命周期只订阅一次？因为多个请求各有一条 res，
        // 如果订阅挂在会话上共享，张三第一条请求的事件可能被写到另一条请求的响应里。
        // 所以：谁在跑这一轮，谁临时订阅；跑完 finally 里立刻取消订阅。
        const unsubscribe = entry.session.subscribe((event: AgentSessionEvent) => {
          if (closed) return;

          switch (event.type) {
            case "message_update":
              // 模型正在流式吐字：只取 text_delta（一段增量文字）转发给浏览器，
              // 前端把这些小段拼起来实时显示。
              if (event.assistantMessageEvent.type === "text_delta") {
                sseWrite(res, { type: "delta", delta: event.assistantMessageEvent.delta });
              }
              break;

            case "tool_execution_start":
              // 工具开始执行：只告诉浏览器工具名，方便显示“正在查……”状态。
              // 注意故意不把 event.args（工具参数）发出去——参数里可能有用户输入或内部标识。
              sseWrite(res, { type: "tool_start", toolName: event.toolName });
              break;

            case "tool_execution_end":
              // 工具执行结束：告诉前端工具名和是否失败，用于更新状态。
              sseWrite(res, { type: "tool_end", toolName: event.toolName, isError: event.isError });
              break;

            case "message_end":
              // 记录本轮助手消息的结果，但错误先不推给前端：
              // SDK 可能自动重试，一次失败会触发多次 message_end(error)；
              // 等 prompt 结束后统一只发一次错误，前端就不会刷出一串重复提示。
              // 其他事件（思考过程、usage、内部事件等）不转发，遵循最小必要暴露。
              if (event.message.role === "assistant") {
                if (
                  event.message.stopReason === "error" ||
                  event.message.stopReason === "aborted"
                ) {
                  turnFailed = true;
                } else {
                  // 重试成功后要清掉之前的失败标记，并记住本轮成功回复的文本
                  turnFailed = false;
                  let text = "";
                  for (const part of event.message.content) {
                    if (part.type === "text") text += part.text;
                  }
                  if (text.trim()) turnText = text.trim();
                }
              }
              break;

            // 其余事件、工具参数等内部字段不发给浏览器（最小必要暴露）
          }
        });

        try {
          // 真正把消息交给 Pi：它会跑 Agent 循环（想 → 调工具 → 看结果 → 再想），
          // await 等待这一轮彻底完成；期间上面订阅到的事件会实时写 SSE。
          await entry.session.prompt(message);

          if (!closed) {
            if (turnFailed) {
              // 本轮失败（含重试仍失败）：只发一条错误，不发 final，避免用旧回答覆盖气泡
              sseWrite(res, { type: "error", message: "模型调用失败，请稍后重试" });
            } else {
              // 整轮成功：发本轮记下的文本（兜底沿用前端的流式拼接），再发 done 标记结束
              sseWrite(res, { type: "final", text: turnText });
            }
            sseWrite(res, { type: "done" });
          }
        } catch (error) {
          // prompt 失败（模型报错、认证失败、被 abort 等）：
          // 详细原因只记服务端日志，浏览器只收到通用错误，避免泄露内部细节。
          console.error(`[${user.user_code}] prompt 失败:`, error);
          if (!closed) {
            sseWrite(res, { type: "error", message: "服务暂时不可用，请稍后重试" });
            sseWrite(res, { type: "done" });
          }
        } finally {
          // 无论成功、失败还是被取消，都要收尾：
          // 1) active 归位；2) 取消这一轮的订阅，防止监听器泄漏 / 后续误写已关闭的响应
          active = false;
          unsubscribe();
        }
      });
    } finally {
      // 第 7 步：无论排队成功还是失败，pending 计数都要减回去；
      // 如果浏览器还连着且响应没结束，就正常结束这次 SSE 响应。
      entry.pending--;
      if (!closed && !res.writableEnded) res.end();
    }
    return;
  }

  // 其他路径都当 404
  sendJson(res, 404, { error: "not found" });
}

// ---------------------------------------------------------------------------
// 六、创建服务器与优雅退出
// ---------------------------------------------------------------------------

/**
 * 创建 HTTP 服务器。
 * 每个请求交给 handleRequest；最外层统一兜底异常，防止某个请求的异常变成未处理的 rejection。
 * 如果响应头还没发，就回 500 JSON；如果已经开始了 SSE 流，就直接结束响应。
 */
const server = createServer((req, res) => {
  void handleRequest(req, res).catch((error: unknown) => {
    console.error("request failed:", error);
    if (!res.headersSent) sendJson(res, 500, { error: "internal error" });
    else if (!res.writableEnded) res.end();
  });
});

/**
 * 优雅停机：收到 Ctrl+C（SIGINT）或进程管理器的 SIGTERM 时调用。
 *
 * 顺序：
 *   1. server.close()：停止接收新连接，等现有请求结束；
 *   2. 遍历所有已创建的用户会话：等它空闲（waitForIdle），再 dispose() 释放运行时；
 *   3. settleCredentialWrites：等后台凭据写入完成，别丢刚刷新的 OAuth 令牌；
 *   4. 退出进程。
 * 另外设一个 15 秒定时器兜底：如果一直有连接不关，超时后强制退出，避免卡死。
 * unref() 表示这个定时器不阻止 Node 自己正常退出。
 */
async function shutdown(signal: string): Promise<void> {
  console.log(`\n收到 ${signal}：停止接收新请求，等会话空闲后释放……`);
  server.close(async () => {
    // Promise.allSettled：某个用户建会话失败也不影响清理其他成功创建的会话
    const settled = await Promise.allSettled([...registry.values()]);
    for (const item of settled) {
      if (item.status !== "fulfilled") continue;
      const entry = item.value;
      try {
        await entry.session.waitForIdle();
      } finally {
        entry.session.dispose();
        await entry.modelRuntime.settleCredentialWrites();
      }
    }
    console.log("已退出");
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 15_000).unref();
}

// 注册系统信号处理：Ctrl+C 在终端里是 SIGINT；docker/k8s 停止容器通常发 SIGTERM
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

// 启动监听；成功后在终端打印访问地址
server.listen(PORT, () => {
  console.log(`dynamic-user-web listening on http://localhost:${PORT}`);
});
