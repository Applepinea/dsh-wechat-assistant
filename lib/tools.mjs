/**
 * 工具注册。
 *
 * 这里有一个必须守住的铁律（从 dsh-qq-access 的 v1.5.4 事故学来的）：
 *
 *   tools.restrict() 里出现一个**没有注册**的工具名，宿主会直接抛
 *   `names unknown global tool`，整个 setup 中断，插件变成"只归档不回复"。
 *
 * 所以工具定义必须由 makeTools() 单点产出，白名单从它的返回值算，
 * 绝不在两个地方各写一份名单。
 *
 * 另一个约束：对外会话只能拿到 wx_escalate_to_owner 一个工具。
 * 其余全是跨会话/控制类，一旦泄露给外部就是越权。
 */

import { assert, peerId as toPeerId, requestId } from './util.mjs';

const str = (description) => ({ type: 'string', description });
const enumOf = (values) => ({ type: 'string', enum: values });

/** 对外会话唯一允许的工具。 */
export const EXTERNAL_SAFE_TOOLS = new Set(['wx_escalate_to_owner']);

/** 只有主人通道能用的工具。 */
export const OWNER_ONLY_TOOLS = new Set([
  'wx_send_approved_reply',
  'wx_pause_auto_reply',
  'wx_resume_auto_reply',
  'wx_query_contact_context',
  'wx_update_owner_fact',
  'wx_revoke_message',
  'wx_assistant_status',
  // 外部能力：会花额度、会发东西出去、会暴露主人行踪，一律主人通道限定。
  'wx_web_search',
  'wx_web_extract',
  'wx_web_batch',
  'wx_weather',
  'wx_steam_status',
  'wx_meme_search',
  'wx_meme_send',
  'wx_meme_collect',
  'wx_generate_image',
]);

export function makeTools(runtime) {
  const { config } = runtime;
  const defs = [];

  const tool = (name, description, properties, required, execute) => {
    defs.push({
      name,
      description,
      parameters: { type: 'object', properties, required, additionalProperties: false },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }],
      },
      execute: async (args, exec) => {
        assert(args && typeof args === 'object' && !Array.isArray(args), '参数必须是对象');
        for (const k of required) assert(args[k] !== undefined, `缺少参数 ${k}`);
        for (const k of Object.keys(args)) assert(Object.hasOwn(properties, k), `未知参数 ${k}`);
        return execute(args, exec);
      },
    });
  };

  // ── 对外唯一工具 ──────────────────────────────────────────────────────
  tool('wx_escalate_to_owner',
    '把这条消息挂起，交给主人决定。当你拿不准该不该答应、涉及钱/时间承诺/合同，或对方在投诉时使用。调用后不要再对这条消息说任何话。',
    {
      summary: str('对方说了什么（原话摘要，不要改写）'),
      draft_reply: str('你建议的回复草稿，主人可以直接发出去'),
      reason: str('为什么需要主人决定'),
    },
    ['summary'],
    async (args, exec) => runtime.escalateFromTool({
      ...args,
      chat_id: exec?.agent?.threadId ?? exec?.agent?.origin?.peerId ?? runtime.chatIdForAgent?.(exec?.agent) ?? '',
    }));

  // ── 仅主人通道 ────────────────────────────────────────────────────────
  tool('wx_send_approved_reply',
    '把一条已批准的草稿发给指定会话。仅在主人明确批准后使用。',
    {
      chat_id: str('目标会话 ID'),
      text: str('要发送的正文'),
      escalation_id: str('对应的工单号，如 E12'),
    },
    ['chat_id', 'text'],
    async (args) => {
      const peer = toPeerId(args.chat_id, '会话 ID');
      assert(peer !== 'filehelper', '不能通过这个工具给 filehelper 发消息');
      return runtime.sendApproved({ chatId: peer, text: args.text, escalationId: args.escalation_id });
    });

  tool('wx_pause_auto_reply',
    '暂停某个会话的自动代回，转入人工接管。',
    { chat_id: str('会话 ID；留空表示全部') },
    [],
    async (args) => runtime.pauseAuto(args.chat_id));

  tool('wx_resume_auto_reply',
    '恢复某个会话的自动代回。',
    { chat_id: str('会话 ID；留空表示全部') },
    [],
    async (args) => runtime.resumeAuto(args.chat_id));

  tool('wx_query_contact_context',
    '查一个联系人的往来记录与未结事项。仅主人通道可用。',
    {
      chat_id: str('会话 ID'),
      keyword: str('可选，按关键词过滤'),
      limit: { type: 'integer', description: '最多返回几条，默认 20' },
    },
    ['chat_id'],
    async (args) => runtime.queryContact({
      chatId: toPeerId(args.chat_id, '会话 ID'),
      keyword: args.keyword,
      limit: Math.min(100, Number(args.limit) || 20),
    }));

  tool('wx_update_owner_fact',
    '记录一条主人授权对外可说的事实（公司抬头、公开邮箱、固定空闲时段等）。',
    {
      key: str('事实的名称，如「公司抬头」'),
      value: str('事实内容'),
      scope: enumOf(['external_ok', 'private_only']),
    },
    ['key', 'value'],
    async (args) => runtime.updateOwnerFact({
      key: args.key,
      value: args.value,
      scope: args.scope === 'private_only' ? 'private_only' : 'external_ok',
    }));

  tool('wx_revoke_message',
    '撤回一条本插件刚才发出的消息（2 分钟内）。',
    { chat_id: str('会话 ID'), message_id: str('要撤回的消息 ID') },
    ['chat_id', 'message_id'],
    async (args) => runtime.revokeMessage({
      chatId: toPeerId(args.chat_id, '会话 ID'),
      messageId: args.message_id,
    }));

  // ── 联网 ──────────────────────────────────────────────────────────────
  tool('wx_web_search',
    '联网搜索。当你要确认一个具体事实、查近期新闻、核实对方说的东西时用。返回标题+链接+摘要。',
    { query: str('搜索词'), max_results: { type: 'integer', description: '返回条数，默认 5' },
      freshness: enumOf(['day', 'week', 'month', 'year']) },
    ['query'],
    async (args) => runtime.webSearch({ query: args.query, maxResults: args.max_results, freshness: args.freshness }));

  tool('wx_web_extract',
    '抓取一个网页的可读正文（Markdown）。只接受公开 http/https。',
    { url: str('网页地址') },
    ['url'],
    async (args) => runtime.webExtract({ url: args.url }));

  tool('wx_web_batch',
    '并行搜 1–5 个关键词。适合对比资料或快速收集多条线索。',
    { queries: { type: 'array', items: { type: 'string' }, description: '1–5 个搜索词' } },
    ['queries'],
    async (args) => runtime.webBatch({ queries: args.queries }));

  // ── 天气 ──────────────────────────────────────────────────────────────
  tool('wx_weather',
    '查询我这边的天气预报。被问到「今天热不热」「明天要不要带伞」这类问题时用。',
    { days: { type: 'integer', description: '未来几天，默认 3，最多 7' } },
    [],
    async (args, exec) => runtime.weatherNow({ days: args.days ?? 3, signal: exec?.signal }));

  // ── Steam ─────────────────────────────────────────────────────────────
  tool('wx_steam_status',
    '查看某个联系人（或我自己）此刻在玩什么游戏、在线状态。被问「在干嘛」时可以用。',
    { peer_id: str('联系人 wxid 或群号；留空表示查我自己绑定的主账号'), force: { type: 'boolean', description: '忽略缓存强制刷新' } },
    [],
    async (args, exec) => runtime.steamStatus({ peerId: args.peer_id, force: args.force === true, signal: exec?.signal }));

  // ── 表情包 ────────────────────────────────────────────────────────────
  tool('wx_meme_search',
    '在表情包库里按情绪或关键词搜索。返回 id 与描述，用 wx_meme_send 发送。',
    { query: str('想表达的情绪，例如「开心」「无语」「被夸」'), limit: { type: 'integer', description: '返回条数，默认 5' } },
    ['query'],
    async (args) => runtime.memeSearch({ query: args.query, limit: args.limit }));

  tool('wx_meme_send',
    '把表情包库里的一张发到指定会话。id 来自 wx_meme_search。',
    { chat_id: str('目标会话 ID'), meme_id: str('表情包 id') },
    ['chat_id', 'meme_id'],
    async (args, exec) => runtime.memeSend({ chatId: args.chat_id, memeId: args.meme_id, signal: exec?.signal }));

  tool('wx_meme_collect',
    '把一张图片收进表情包库。source 可以是本地路径、http(s) 链接或 wx:<消息id>。默认进待审核池。',
    { source: str('图片来源'), note: str('备注，通常写它表达的情绪'),
      approve: { type: 'boolean', description: 'true = 直接入库；默认进待审核池' } },
    ['source'],
    async (args, exec) => runtime.memeCollect({ source: args.source, note: args.note, approve: args.approve === true, signal: exec?.signal }));

  // ── 生图 ──────────────────────────────────────────────────────────────
  tool('wx_generate_image',
    '按描述生成一张图片并发出去。可用于发照片、做示意图。',
    { chat_id: str('目标会话 ID；留空则只生成不发送'),
      prompt: str('画面内容，写具体一点'),
      style: str('风格，如「写实摄影」「水墨」「赛博朋克」'),
      aspect_ratio: str('画面比例，如 1:1 / 16:9 / 9:16') },
    ['prompt'],
    async (args, exec) => runtime.drawImage({
      chatId: args.chat_id, prompt: args.prompt, style: args.style,
      aspectRatio: args.aspect_ratio, send: Boolean(args.chat_id), signal: exec?.signal,
    }));

  tool('wx_assistant_status',
    '查看分身当前状态：连接、模式、待办工单、各会话接管情况。',
    {},
    [],
    async () => runtime.snapshot());

  return defs;
}

/**
 * 按会话类型给出允许的工具名。
 *
 * 这是 tools.restrict() 的唯一数据源。任何新增工具都必须经过这里，
 * 否则要么外部会话能拿到不该拿的，要么白名单里出现未注册的名字导致崩溃。
 */
export function allowedToolNames(defs, { isOwnerChannel }) {
  const all = new Set(defs.map((d) => d.name));
  const out = new Set();
  for (const name of all) {
    if (EXTERNAL_SAFE_TOOLS.has(name)) { out.add(name); continue; }
    if (isOwnerChannel) { out.add(name); continue; }
    // OWNER_ONLY_TOOLS 在对外会话里一律不给
  }
  // 自检：算出来的名字必须都在注册表里，否则 restrict 会崩
  for (const n of out) assert(all.has(n), `白名单里出现了未注册的工具：${n}`);
  return [...out];
}

/**
 * 工具级权限判定。返回 undefined = 放行，返回字符串 = 拒绝原因。
 *
 * ⚠️ 这里有一条必须守住的前提：**只管辖本插件注册的工具**。
 *
 * `ctx.tools.guard` 是全局的 —— 宿主自带的 pwsh、其它插件的工具、MCP 工具
 * 全部会经过这里。如果不先判断「这个工具是不是我注册的」，就会把整个宿主的
 * 工具全拦掉，表现是「所有工具都提示在当前会话不可用」。
 *
 * 这个坑真实发生过：v0.0.1 初版没做归属判断，装上之后 DSH 里所有工具
 * （含 pwsh / 文件读写 / MCP）全部失效，必须把插件从 bundle 里移除才能恢复。
 *
 * definitions 每次调用现取，不用快照 —— 热更新时工具集会重建，
 * 缓存的名单会过期。
 */
export function guardToolExec(exec, { definitions, ownerChannels, backupOwnerIds } = {}) {
  const name = String(exec?.name ?? '');
  const defs = Array.isArray(definitions) ? definitions : [];

  // 第一条：不是本插件注册的工具，一律放行，交给宿主自己判。
  if (!defs.some((d) => d.name === name)) return undefined;

  const threadId = String(exec?.agent?.threadId ?? exec?.agent?.origin?.peerId ?? '');
  const isOwner = (ownerChannels ?? []).includes(threadId)
    || (backupOwnerIds ?? []).includes(threadId);

  const allowed = allowedToolNames(defs, { isOwnerChannel: isOwner });
  if (!allowed.includes(name)) {
    return `工具 ${name} 在当前会话不可用。`;
  }
  return undefined;
}
