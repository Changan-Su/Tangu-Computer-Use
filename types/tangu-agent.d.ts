/**
 * Tangu 插件公开 API 正典(apiVersion 1)。这是「稳定公共子集」,不是核心全量类型——
 * 面越小,兼容承诺越小;插件需要新能力时按需扩这里并升 apiVersion。
 *
 * 单源规则:只编辑本文件,然后 `npm run sync:plugin-api` 同步到 plugins/<dir>/types/(逐字节拷贝);
 * 与核心真类型的兼容由 src/plugins/apiContract.ts 双向断言,随 `npm run typecheck` 跑,漂移即编译错误。
 * 插件侧用法:tsconfig `paths` 把裸标识符 @forsion/tangu-agent 映射到本文件拷贝,一律 `import type`
 * (verbatimModuleSyntax 把值导入变成编译错误);运行时能力全经 activate(ctx) 按引用传入的 ctx.sdk。
 */

/** core/types 的 Tool 最小投影(function 工具)。 */
export interface Tool {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

/** 设置/数据作用域:全局 或 按 agent。 */
export type Scope = 'global' | { agentSlug: string };

/** 能力门禁(只投影工具门禁读到的 capabilities)。 */
export interface AppProfile {
  capabilities: { hostExec: boolean; groupChat: boolean; memory: boolean; log: boolean };
}

/** ToolContext.presentDesk 的参数:最多两格,size 是形态(card 收回卡片 / half / wide 展开侧板;不带 = 保持现状)。 */
export interface DeskPresentSpec {
  views: Array<
    | { type: 'file'; path: string; name?: string }
    | { type: 'view'; view: string; params?: Record<string, unknown>; name?: string }
  >;
  size?: 'card' | 'half' | 'wide';
  note?: string;
}

export interface ComputerUseOutcome {
  version: 1;
  outcome: 'not_sent' | 'sent_unverified' | 'confirmed' | 'partial' | 'unknown';
  reason?: 'focus_changed' | 'stale_state' | 'policy' | 'helper_unavailable' | 'unsafe_text' | 'cancelled';
}

export interface ToolContext {
  reportComputerUseOutcome?: (receipt: ComputerUseOutcome) => void;
  userId: string;
  sessionId: string;
  appId: string;
  signal?: AbortSignal;
  execMode?: 'sandbox' | 'host';
  cwd?: string;
  agentSlug?: string;
  /** 工具产出图片的回流闸(view_image / computer-use observe 用):把图片 data URL 交回 loop,
   *  loop 在本轮工具执行完后物化成一条 user 图像消息追加到对话尾部,让模型"看见"图片。
   *  缺省(未装配此闸)时工具应优雅降级,不要假定一定可用。 */
  collectImage?: (img: { url: string; name?: string }) => void | boolean;
  displayFile?: (item: { name: string; mime?: string; path?: string; dataUrl?: string }) => void;
  /** 本次 run 的 id(一条用户消息引起的那一整轮)。拿来做「每轮只做一次」;缺省时按 sessionId 兜底。 */
  /** Host-issued scope for this user turn. An incoming steer invalidates the previous scope. */
  userTurnId?: string;
  /** Revoked immediately on incoming user input, including during a running tool call. */
  userTurnSignal?: AbortSignal;
  /** Set on this call only after its mandatory interactive approval in the same turn. */
  userConfirmedCall?: boolean;
  runId?: string;
  /** Agent Desk 演出闸(同 desk_present 工具):把文件或已注册的视图(插件视图写 `plugin:<插件 id>:<视图 id>`)
   *  摆到聊天右侧的 Agent Desk。不落库、不回灌上下文;每个 run 有次数上限;用户关掉 Desk 后到下一条用户消息前不再弹。
   *  view 不带 name 时宿主用注册时的视图标题。缺省(TUI / 云端等没有 Desk 的环境)时工具应优雅降级。 */
  presentDesk?: (spec: DeskPresentSpec) => void;
  /** 发起端(手机)自报的客户端能力,如 'phone.intents'(run 内冻结)。契约 tangu-agent/docs/phone-control.md §2。 */
  clientCapabilities?: readonly string[];
  /** 让发起端原生层执行一个动作:发 `client_cmd` → 原生 claim → 执行 → 回执。闭包已绑定本 run,只在
   *  clientCapabilities 非空时存在(缺省时工具应优雅降级),且**只给声明了 `clientCapability` 的工具**:
   *  没声明的工具(以及任何工具的 isEnabledFor)拿到 undefined;声明了的只能发自己能力的 ns
   *  ('phone.intents' → 'phone'),别的 ns 立即 {ok:false, code:'undeclared'}、什么都不发。
   *  `opts.signal` 传 ctx.signal;run 级中止总会一并监听。
   *  ⚠️ 若工具声明了 capabilities.defaultTimeoutMs,它必须 ≥ claimMs + execMs —— 否则工具先被判超时,
   *  手机那边却可能在稍后照样执行。 */
  requestClientAction?: (req: ClientActionRequest, opts?: ClientActionOptions) => Promise<ClientActionResult>;
}

/** 客户端动作。ns 必须命中本 run 已声明的 `<ns>.*` 能力(否则立即 {ok:false, code:'undeclared'});op 由原生 verb 表解释。 */
export interface ClientActionRequest {
  ns: string;
  op: string;
  args?: Record<string, unknown>;
}

/** claimMs:等原生 claim(缺省 15s,钳 3–30s);execMs:claim 之后等结果(缺省 20s,钳 5–120s)。 */
export interface ClientActionOptions {
  claimMs?: number;
  execMs?: number;
  signal?: AbortSignal;
}

/** 原生回执(已消毒)或引擎自产的失败。code 恒匹配 /^[a-z_]{1,32}$/:原生码见契约 §3.4,
 *  引擎自产 undeclared / not_picked_up(没接,什么都没发生)/ no_report(接了没回,可能发生了)/
 *  aborted(没接就被中止,什么都没发生)/ aborted_claimed(接了之后被中止,可能发生了)。 */
export interface ClientActionResult {
  ok: boolean;
  code?: string;
  error?: string;
  text?: string;
  image?: string;
  app?: string;
  handoff?: boolean;
  verified?: boolean;
}

export interface ToolCapabilities {
  sideEffect?: 'none' | 'read' | 'network' | 'browser' | 'write' | 'system' | 'unknown';
  parallel?: boolean;
  concurrencyKey?: string;
  defaultTimeoutMs?: number;
  /** 声明本工具的审批档:'command' = 与 run_bash 同档(readonly/auto-edit 下需用户批准)。
   *  缺省=只读语义,不触发审批。核心据此把插件工具并入审批,无需硬编码工具名。
   *  'always' = 每次都问用户本人:任何档位(含完全通行)、任何执行形态都弹审批,不进「总允许」,
   *  用户写的 allow 规则与 PermissionRequest hook 的 allow 也不放行;自动化 / Muse / 远程会话里直接拒。
   *  给花掉用户资产、对外发出内容这类「每次都该本人点头」的动作用;读写要拆成两个工具名。 */
  approval?: 'command' | 'always';
  /** Per-call "a person must confirm this" (sync, receives this call's parsed args and a read-only call context).
   *  Called only in runs your plugin started with `preauthorizeOwnTools: true` (accepted by the engine), and only for
   *  your own implementation of the tool. Everywhere else it is not called and the tool follows the person's approval
   *  setting. Declaring it is also what makes the tool eligible for task pre-authorization.
   *  Non-empty string = must ask (the string is the reason shown on the card); null / undefined / '' = no.
   *  Throwing, returning anything else, or unparseable args = must ask. Beats task pre-authorization, session "always allow",
   *  custom / hook allow rules and full-auto; unattended / remote runs reject the call; "always allow" on it counts once.
   *  In the run's main loop the card can be approved only through your plugin (`runs.answerApproval` with a native
   *  gesture); the host card offers reject only, whether or not consent is on record. Sub-agent calls in that run are
   *  still checked, but their cards are ordinary host cards your plugin cannot answer.
   *  The approved call runs with `ctx.userConfirmedCall === true`, so re-check the target before acting. Older engines ignore it.
   *  Checks written as `(args) => …` keep working; engines before the second argument pass none. */
  confirmRequired?: (args: any, call: ConfirmCallContext) => string | null | undefined;
  /** 正向声明:允许作为自动化 tool_call 动作(不经 LLM、参数在规则里冻结、full-auto 直执行)。
   *  缺省 false——不声明就不进桌面自动化构建器的动作目录。只给参数可完整预填、
   *  无会话交互依赖、副作用可控的工具声明。 */
  automationSafe?: boolean;
  /** Explicitly expose this plugin tool through Desktop MCP. Writes require native approval. */
  externalMcp?: boolean;
}

export interface ToolDef {
  name: string;
  definition: Tool;
  execute: (args: Record<string, any>, ctx: ToolContext) => Promise<string> | string;
  mode?: 'sandbox' | 'host' | 'both';
  capabilities?: ToolCapabilities;
  isEnabledFor?(profile: AppProfile, ctx: ToolContext): boolean;
  /** 按需装载:true = 定义默认不进工具面,系统提示「Additional Tools」目录里只留一行,模型经 load_tools 解锁。 */
  deferred?: boolean;
  /** 同组连坐解锁:解锁组内任一即整组解锁。 */
  deferGroup?: string;
  /** 目录行文案(英文一句话,带典型触发意图;缺省取 description 首行截断)。 */
  deferHint?: string;
  /** 客户端能力(如 'phone.intents'):本工具经 ctx.requestClientAction 让发起端原生层执行。声明后由核心中央闸
   *  default-deny(手机端发起 + 本 run 声明了该能力 + 非子代理 / 计划 / 通道 / 讨论),且工具名必须以 `<ns>_` 开头
   *  ('phone.intents' → phone_*),否则永不可见。chat 预设按能力放行,内置与插件等价。 */
  clientCapability?: string;
}

export interface ToolProvider {
  id: string;
  tools(): ToolDef[];
}

export type SettingsScope = 'global' | 'agent';

export type SettingsField =
  | { key: string; type: 'toggle'; label: string; labelEn?: string; help?: string; helpEn?: string; default?: boolean }
  | { key: string; type: 'text' | 'textarea'; label: string; labelEn?: string; help?: string; helpEn?: string; default?: string; placeholder?: string; secret?: boolean }
  | { key: string; type: 'number'; label: string; labelEn?: string; help?: string; helpEn?: string; default?: number; min?: number; max?: number }
  | { key: string; type: 'select'; label: string; labelEn?: string; help?: string; helpEn?: string; default?: string; options: Array<{ value: string; label: string; labelEn?: string }> }
  | { key: string; type: 'image-list'; label: string; labelEn?: string; help?: string; helpEn?: string; itemFields: SettingsField[] };

export interface PluginSettingsSchema { fields: SettingsField[] }

export interface PluginPromptCtx { slug: string; userId: string; execMode: 'host' | 'sandbox' }

export interface PluginMeta {
  id: string;
  name: string;
  nameEn?: string;
  description: string;
  descriptionEn?: string;
  scopes?: SettingsScope[];
  settings?: PluginSettingsSchema;
  defaultEnabled?: boolean;
  source?: 'builtin' | 'folder';
  toolProvider?: ToolProvider;
  promptSection?(ctx: PluginPromptCtx): Promise<string> | string;
}

/** ctx.sdk.pluginStore —— 只列插件常用成员(读写自身设置 + image-list blob)。 */
export interface PluginStore {
  isPluginEnabledSync(id: string): boolean;
  resolveImageListScope(id: string, field: string, agentSlug?: string): Scope;
  getScopeSettings(id: string, scope: Scope): Record<string, any>;
  setScopeSettings(id: string, scope: Scope, patch: Record<string, any>): Promise<Record<string, any>>;
  readPluginFile(id: string, scope: Scope, name: string): Promise<{ buffer: Buffer; mimeType: string } | null>;
  writePluginFile(id: string, scope: Scope, name: string, buf: Buffer): Promise<string>;
  deletePluginFile(id: string, scope: Scope, name: string): Promise<void>;
}

/** Local task sessions owned by the calling engine plugin. requestId makes submission idempotent. */
export interface PluginRunStart {
  userId: string; prompt: string; cwd: string; modelId?: string; thinkingLevel?: string;
  agentSlug?: string; engineId?: string; engineModelId?: string; planMode?: boolean;
  parentSessionId?: string; sessionId?: string; requestId?: string; title?: string;
  readOnly?: boolean;
  /** Tools the task needs: only this plugin's own tools plus `ask_user` (any other name makes `start` throw). On the
   *  native engine, the ones that resolve to your plugin's implementation are loaded up front instead of waiting for
   *  the model to request them. This does not restrict the core tools the run may use. */
  toolNames?: string[];
  resumeSessionId?: string;
  /** Request (not a grant): in this run only, this plugin's own tools that declare both `approval: 'command'` and
   *  `confirmRequired` skip per-call approval (approval mode 'auto-edit', main loop only). Ownership and the
   *  declaration are taken from the implementation that actually runs; a same-name tool from the core or another
   *  plugin never qualifies. Takes effect only while the user's consent for this plugin is on record (asked once, on a
   *  host card the plugin cannot approve; if saving the consent fails, the run continues as not consented). Ignored
   *  for read-only and external-engine runs; never stored in the session, so later runs do not inherit it. When the
   *  plugin is disabled, the engine stops its pre-authorized runs. Older engines ignore it (every call follows the
   *  user's approval setting). 'all' also skips those tools' confirmRequired asks, only with the user's separate
   *  all-level consent (its own host card); without it the run gets the standard level. Engines without levels treat
   *  'all' as no request at all. */
  preauthorizeOwnTools?: boolean | 'all';
  /** Live control in a voice call: the one-time grant the engine handed your live-control provider (`task.grant`).
   *  The run is created in that call's session, with the call's words as this turn's user message; `prompt` becomes an
   *  extra instruction for this run. Newer engines only (older ones reject a start with an unknown session). */
  voiceGrant?: string;
}
/** Voice call live control (newer local engines: `ctx.sdk.voice`). */
export type LiveControlAvailability = 'ready' | 'companion-off' | 'unavailable';
export interface LiveControlSink {
  /** One short progress line in the user's language; lines that come too fast are dropped. */
  progress(line: string): void;
  /** The person hung up on your native surface: the call ends. */
  hangUp(): void;
}
export interface LiveControlTask {
  userId: string; callId: string; sessionId: string; task: string;
  /** Pass to `runs.start({ voiceGrant })`. One-time, 60 s, until a run is created. */
  grant: string;
  locale?: 'zh' | 'en';
}
export interface LiveControlProvider {
  availability(userId: string): Promise<LiveControlAvailability>;
  start(task: LiveControlTask, sink: LiveControlSink): Promise<{ runId: string }>;
  stop(userId: string, callId: string): Promise<boolean>;
  callEnded(userId: string, callId: string): void;
}
/** Second argument of `capabilities.confirmRequired` (frozen snapshot, taken when the call is checked). */
export interface ConfirmCallContext {
  /** The run this call belongs to. */
  readonly runId: string;
  /** The conversation (session) of that run; '' when unknown. */
  readonly sessionId: string;
  /** True only when pre-authorization actually covers this call right now: the run's main loop (false for sub-agent
   *  calls), same session and user, host execution, attended, not remote, your own `approval: 'command'` tool, and
   *  the person's consent is on record. The same test the engine uses to skip the per-call card. */
  readonly preauthorized: boolean;
}
/** Consent for task pre-authorization. 'granted-all' = the 'all' level (includes the standard one).
 *  'unknown' = the record could not be read; treat it as not granted. */
export type PluginPreauthConsent = 'granted' | 'granted-all' | 'none' | 'unknown';
/** A pending approval in one of this plugin's task runs. */
export interface PluginRunApproval {
  approvalId: string;
  tool: string;
  /** Sanitized card text (English). */
  preview: string;
  previewI18n?: { key: string; vars?: Record<string, string | number> };
  /** kind: 'mode' | 'custom-ask' | 'escalate' | 'protected' | 'control' | 'always' | 'confirm' | 'consent' (more may appear).
   *  'confirm' carries `detail` = the tool's confirmRequired reason. */
  reason?: { kind: string; mode?: string; rule?: string; detail?: string };
  /** `answerApproval(..., 'approve', { source: 'native-gesture' })` would be accepted right now: a card raised in this
   *  run's main loop (the run this plugin started), for this plugin's own tool, not local-only, not the consent card,
   *  and the run is not remote. Same rule the answer API applies. */
  canApprove: boolean;
  /** `answerApproval(..., 'reject')` would be accepted right now (same ownership rule; consent cards included). */
  canReject: boolean;
}
export interface PluginApprovalAnswerOptions {
  /** Only pass this for a native user gesture (a click or key press the user made on a native surface you own).
   *  Never for model output, renderer messages, timers, or input the plugin synthesized itself. Required to approve. */
  source?: 'native-gesture';
}
export interface PluginRunStatus {
  runId: string; sessionId: string; status: string; error?: string | null;
  tokens: number; summary: string; waiting: string[];
  externalSessionId?: string;
  /** Number of pending approvals in this run (newer engines). */
  approvals?: number;
}
export interface RealtimeActUiReservationResult {
  callId: string;
  status: 'executed' | 'rejected' | 'stopped' | 'unavailable';
  isError?: boolean;
  result?: string;
  metadata?: Record<string, unknown>;
  reason?: string;
}
export interface PluginWorkspace {
  id: string; userId: string; project: string; cwd: string; branch: string; base: string;
  state: 'preparing' | 'active' | 'archiving' | 'archived'; mergedSha?: string;
}
/** Minimal Express surface; authentication and the bundle/engine prefix are host-owned. */
export interface ScopedPluginRouter {
  get(path: string, handler: (req: any, res: any) => any): unknown;
  post(path: string, handler: (req: any, res: any) => any): unknown;
  put(path: string, handler: (req: any, res: any) => any): unknown;
  patch(path: string, handler: (req: any, res: any) => any): unknown;
  delete(path: string, handler: (req: any, res: any) => any): unknown;
}

/** 运行时句柄(按引用传入,核心同一模块实例)。只列稳定公开成员。 */
export interface TanguSdk {
  validateBrowserUrl?(raw: string): Promise<string>;
  automation: {
    list(): Promise<Array<{id:string;desc:string;enabled:boolean;nextRunAt:string|null;[key:string]:any}>>;
    save(key:string,input:{description:string;type:'at'|'every'|'daily_at';datetime?:string;interval?:string;time?:string;tool:string;args:Record<string,unknown>;enabled:boolean}):Promise<{id:string;[key:string]:any}>;
    remove(key:string):Promise<boolean>;
    notify(userId:string,title:string,body:string):Promise<{ok:boolean;error?:string}>;
  };
  workspaces: {
    prepare(input: { id: string; userId: string; cwd: string; baseRef?: string; trust?: boolean }): Promise<PluginWorkspace>;
    inspect(id: string, userId: string): Promise<PluginWorkspace & { sourceHead: string; targetHead: string; targetBranch: string; revision: string; diff: string; truncated: boolean; dirty: boolean; untracked: string[] }>;
    merge(id: string, userId: string, revision: string): Promise<{sha: string; branch: string}>;
    archive(id: string, userId: string): Promise<PluginWorkspace>;
  };
  runs: {
    followupParent(childSessionId: string, userId: string, requestId: string, message: string): Promise<{delivered:boolean}>;
    start(input: PluginRunStart): Promise<{ sessionId: string; runId: string }>;
    sessionRuns(sessionId: string, userId: string): Promise<Array<{runId:string; status:string; createdAt:string}>>;
    usage(sessionId: string, userId: string): Promise<{runs:number;tokens:number|null;completed:number;unreportedRuns:number}>;
    status(runId: string, userId: string): Promise<PluginRunStatus>;
    events(runId: string, userId: string, cursor?: number): Promise<Array<{ seq: number; type: string; payload: any }>>;
    subscribe(runId: string, userId: string, onChange: () => void): Promise<() => void>;
    stop(runId: string, userId: string): Promise<void>;
    /** Pending approvals in one of this plugin's runs, oldest first. Newer engines only: feature-detect; on older engines
     *  fall back to "follow the user's approval setting and ask them to handle it in Forsion". */
    approvals?(runId: string, userId: string): Promise<PluginRunApproval[]>;
    /** Answer an approval in a run this plugin started on this device. Approve needs `{ source: 'native-gesture' }`.
     *  Resolves false when it is no longer pending; throws when this plugin may not answer it that way. Newer engines only. */
    answerApproval?(runId: string, userId: string, approvalId: string, decision: 'approve' | 'reject', opts?: PluginApprovalAnswerOptions): Promise<boolean>;
    /** This user's consent for this plugin's task pre-authorization. Newer engines only. */
    preauthConsent?(userId: string): Promise<PluginPreauthConsent>;
    /** Withdraw this user's consent (`{ level: 'all' }`: only the 'all' level; the standard consent stays; engines
     *  without levels ignore the option and withdraw all of it). Always safe; running tasks ask per call from their next tool call, and an open
     *  consent card for this plugin is closed as declined. `persisted: false` = the record on disk could not be updated (it may come back after an engine restart). Newer engines only. */
    revokePreauthConsent?(userId: string, opts?: { level?: 'all' }): Promise<{ persisted: boolean }>;
    /** Execute a complete act_ui argument object through the host's ordinary
     * approval, user-turn and ToolContext path. Older hosts omit this method. */
    reserveActUi?(runId: string, userId: string, callId: string, args: Record<string, unknown>): Promise<RealtimeActUiReservationResult>;
  };
  engines: { list(): Array<{ id: string; name: string; available: boolean; reason?: string }> };
  /** Voice calls (newer local engines only). One live-control provider per engine; removed when the plugin is disabled. */
  voice?: { provideLiveControl(provider: LiveControlProvider): () => void };
  pluginStore: PluginStore;
  sendWechatMedia(
    userId: string,
    sessionId: string,
    buffer: Buffer,
    opts: { kind: 'image' | 'file'; fileName: string },
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; error?: string }>;
}

/** 插件注册的 CLI 子命令(`tangu <name> ...`)。 */
export interface PluginCommand {
  name: string;
  summary: string;
  /** 命令名之后的 argv;返回退出码(或 void=保持进程存活,由其打开的句柄决定)。 */
  run(argv: string[]): Promise<number | void>;
}

export interface TanguPluginContext {
  registerPlugin(meta: PluginMeta): void;
  registerToolProvider(p: ToolProvider): void;
  /** 注册 `tangu <name>` 子命令(如 computer-use 的 doctor/setup)。 */
  registerCommand(cmd: PluginCommand): void;
  registerScopedRoutes(mount: (router: ScopedPluginRouter) => void): void;
  sdk: TanguSdk;
  log(msg: string): void;
  paths: { pluginDir: string; dataDir: string };
  /** 发用户活动事件(宿主强制加 `plugin:<id>:` 前缀)——自动化 event_seen 可盯;云端 worker no-op。 */
  activity: { append(event: string, detail?: Record<string, unknown>): void };
}

/**
 * 生命周期:启动时每个插件都 activate 一次,未启用 / 前置没齐的随即 deactivate 休眠(仍列在设置页)。
 * 停用、卸载、原地升级、前置消失时宿主调 `deactivate()`(限时 5s),再撤掉本次激活注册的一切(工具、命令、路由;meta 留着休眠)。
 * 再启用会在**同一个模块对象**上再调一次 `activate(ctx)`:别依赖模块级「只做一次」的状态,activate 里起的定时器 /
 * 子进程 / 监听都要在 deactivate 里收掉。activate 抛错则本次激活作废(回滚 + 调一次 deactivate 收尾),插件休眠不自动重试。
 */
export interface TanguPlugin {
  manifest?: {
    id: string; name: string; version: string; apiVersion: number; entry: string; commands?: string[]; description?: string;
    /** 前置插件:`"id"` 或 `{ id, minVersion? }`。前置已启用且在跑(版本 ≥ minVersion)时本插件才激活;否则休眠,就位后自动激活。 */
    requiresPlugins?: Array<string | { id: string; minVersion?: string }>;
  };
  activate(ctx: TanguPluginContext): void | Promise<void>;
  /** 停用 / 卸载 / 原地升级时调用(限时 5s):停掉 activate 里起的后台工作。启动期那次早于引擎装配完成,只做自身收尾。 */
  deactivate?(): void | Promise<void>;
}
