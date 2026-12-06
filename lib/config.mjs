/**
 * 配置加载与校验。
 *
 * 与 dsh-wechat-access 的差别不只是字段增减，而是**默认值的取向变了**：
 *
 *   陪聊插件追求「一装就能聊」，所以很多开关默认开。
 *   分身插件追求「一装不会闯祸」，所以能关的都关、能窄的都窄。
 *
 * 具体体现在三处默认值，它们不是随手写的：
 *
 *   1. shadowMode: true     首次运行只起草、不自动外发。主人先在 filehelper
 *                           里看几条草稿，确认语气像自己，再关掉。
 *   2. privateMode: allowlist  一个联系人都没加时不回任何人。这比「默认全回
 *                           然后再去拉黑」安全得多 —— 前者的最坏情况是没回，
 *                           后者的最坏情况是对领导说了不该说的话。
 *   3. resumeMode: manual_only 主人一旦亲自介入，除非显式 #恢复，否则永久静默。
 *                           误恢复的代价（露馅）远大于漏回。
 */

import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { assert, decimal, integer, peerId as toPeerId } from './util.mjs';

export const defaultConfigPath = () =>
  process.env.DSH_WECHAT_ASSISTANT_CONFIG || join(homedir(), '.dsh-wechat-assistant', 'config.json');

/** 允许的沟通语域。风格克隆按这个分类召回样本。 */
export const REGISTERS = ['boss', 'vip_client', 'client', 'colleague', 'friend', 'family'];
export const RELATIONSHIP_TIERS = ['boss', 'vip_client', 'client', 'colleague', 'friend', 'family', 'stranger', 'unknown'];

function oneOf(value, allowed, fallback, label) {
  if (value === undefined || value === null || value === '') return fallback;
  const v = String(value).trim();
  assert(allowed.includes(v), `${label}必须是 ${allowed.join(' / ')} 之一`);
  return v;
}

function idList(value, label) {
  return (Array.isArray(value) ? value : [])
    .map((x) => String(x ?? '').trim())
    .filter(Boolean)
    .map((x) => toPeerId(x, label));
}

function strList(value, max = 50, maxLen = 40) {
  return (Array.isArray(value) ? value : [])
    .map((x) => String(x ?? '').trim())
    .filter((x) => x && x.length <= maxLen)
    .slice(0, max);
}

function bool(value, fallback) {
  return value === undefined ? fallback : value === true;
}

export function bootstrapConfig({ accountId = '', ownerChannels = [] } = {}) {
  return {
    dataDir: './data',
    wechat: {
      baseUrl: 'http://127.0.0.1:6174/v1',
      token: '',
      accountId,
      timeoutMs: 20000,
      resumeEvents: true,
    },
    owner: {
      displayName: '',
      aliases: [],
      // filehelper 必须在内；可额外加自己的另一个号作为备用指挥通道
      channels: ['filehelper', ...ownerChannels],
      backupOwnerIds: [],
    },
    access: {
      // 严格白名单：一个都没加就不回任何人
      privateMode: 'allowlist',
      groupMode: 'allowlist',
      allowIds: [],
      denyIds: [],
    },
    reply: {
      private: true,
      group: 'off',
      debounceMs: 1800,
      contextMessages: 20,
      maxChars: 2000,
      splitByComma: true,
      avoidRepeat: true,
      // [min, max] 毫秒。真人打字不是匀速的，固定间隔很容易被看出来。
      humanDelayMs: [600, 2200],
      maxQueuePerConversation: 10,
      concurrency: 2,
      idleMs: 1800000,
    },
    // 轮询兜底：SSE 事件流之外，每分钟主动查一次最近会话有没有漏掉的消息。
    //
    // 为什么需要：事件流本身是「至少一次」投递，但进程重启、游标过期重置、
    // daemon 推送通道抖动，都可能让某条消息只在数据库里、没进事件流。
    // 轮询是最后一道网。
    poll: {
      enabled: true,
      intervalMs: 60000,
      count: 10,
      // 超过这个时间的补漏消息只归档、不回复 ——
      // 回一条十分钟前的消息比漏掉更糟，对方会觉得很怪。
      silentAfterMs: 300000,
    },
    takeover: {
      enabled: true,
      resumeMode: 'manual_only',
      cooldownMs: 1800000,
      abortInFlight: true,
      urgentNotifyThreshold: 3,
    },
    escalation: {
      shadowMode: true,
      alwaysAskTiers: ['boss', 'vip_client'],
      riskKeywords: ['报价', '价格', '多少钱', '合同', '付款', '转账', '退款', '赔偿', '法务', '律师'],
      deferBufferText: '',
      ticketTtlMs: 3600000,
      allowRevoke: false,
    },
    styleClone: {
      enabled: true,
      harvestFromManual: true,
      maxExemplars: 6,
    },
    outboundFilter: {
      enabled: true,
      blockOnMatch: true,
      customBlockPatterns: [],
    },
    memory: {
      enabled: true,
      halfLifeDays: 30,
      recallLimit: 4,
      factLimit: 6,
    },
    retentionDays: 30,
    // null = 跟随宿主默认模型
    model: null,
    rate: {
      globalGapMs: 1000,
      peerGapMs: 3000,
      maxPerMinute: 20,
      // 分段节奏：两条之间停多久
      segmentMinMs: 1000,
      segmentMaxMs: 10000,
      segmentPerCharMs: 60,
    },
    persona: {
      // 对外：必须是主人本人的口吻。这段是**约束**，不是人格设定。
      externalRule: '',
      // 对内：对主人汇报时的口吻
      copilotRule: '',
    },
    // 联网搜索 / 网页正文提取
    search: { enabled: true, apiKey: '', maxResults: 5 },
    // 天气：给分身一个「我这边天气」的答案能力
    weather: {
      enabled: false,
      apiHost: '',
      apiKey: '',
      // 默认坐标用公开地标，不给任何真实住址。
      latitude: 39.90,
      longitude: 116.40,
      city: '北京',
      timeoutMs: 8000,
    },
    // Steam：被问「在干嘛」时能说出真实在玩的游戏
    steam: { enabled: false, apiKey: '', cacheTtlMs: 60000, withGames: true },
    // 表情包：微信里不用表情包会很干
    memes: { enabled: true, autoCollect: false, requireApproval: true },
    // 生图
    image: { enabled: false, provider: 'doubao', model: 'image-gen', timeoutMs: 120000, maxPerTurn: 3 },
  };
}

/**
 * 天气 API 的 key 形状。
 *
 * 只接受短串：真实 key 不会带空格、换行或成句的中文。
 * 之所以要卡这一道，是因为 QQ 版出过事故 —— 面板把「人格设定」整段
 * 写进了 weather.apiKey，保存成功、面板显示正常，直到调用时才炸，
 * 而且堆栈指向 weather.mjs，完全看不出是配置写错了。
 */
function weatherApiKey(value) {
  const key = String(value ?? '').trim();
  if (!key) return '';
  assert(/^[A-Za-z0-9._-]{8,128}$/.test(key), '天气 API Key 格式不正确（应为 8–128 位字母数字）');
  return key;
}

/** Steam Web API key：32 位十六进制。形状不对直接拒，别等到请求才报错。 */
function steamApiKey(value) {
  const key = String(value ?? '').trim();
  if (!key) return '';
  assert(/^[0-9A-Fa-f]{32}$/.test(key), 'Steam API Key 格式不正确（应为 32 位十六进制）');
  return key;
}

/**
 * 把面板上的模型选择变成完整的 provider/model 路由。
 *
 * 缺省或 null 意思是「跟随宿主默认」，返回 {} —— 运行时就不传 agentOptions，
 * 用宿主当前的模型。
 *
 * 只给一半（有 provider 没 model，或反过来）是配置错误而不是意图，
 * 这里直接抛，面板会原样显示这句话。
 */
function modelRoute(model) {
  if (model === undefined || model === null) return {};
  if (typeof model !== 'object' || Array.isArray(model)) throw new Error('模型设置必须是对象或 null');
  const provider = model.provider ? String(model.provider).trim() : '';
  const id = model.model ? String(model.model).trim() : '';
  if (!provider && !id) return {};
  if (!provider) throw new Error('已选择模型但缺少服务商（provider）');
  if (!id) throw new Error('已选择服务商但缺少模型（model）');
  const rawEffort = model.reasoningEffort;
  const effort = rawEffort === undefined || rawEffort === null ? '' : String(rawEffort).trim();
  assert(!effort || /^[A-Za-z0-9_.-]{1,40}$/.test(effort), '推理等级（reasoningEffort）取值不合法');
  return { provider, model: id, ...(effort ? { reasoningEffort: effort } : {}) };
}

export function normalizeConfig(raw, filePath = defaultConfigPath()) {
  assert(raw && typeof raw === 'object' && !Array.isArray(raw), '配置必须是 JSON 对象');
  const base = dirname(resolve(filePath));
  const absolute = (v) => (isAbsolute(v) ? v : resolve(base, v));

  // ---- 通道 ----
  const wUrl = new URL(String(raw.wechat?.baseUrl ?? 'http://127.0.0.1:6174/v1'));
  assert(['http:', 'https:'].includes(wUrl.protocol) && !wUrl.username && !wUrl.password && !wUrl.search && !wUrl.hash,
    'wechat.baseUrl 必须为无内嵌凭据的 HTTP(S) 地址');
  assert(['127.0.0.1', 'localhost', '[::1]'].includes(wUrl.hostname),
    'wechat.baseUrl 请绑定本机 127.0.0.1 / localhost / ::1');

  const rawToken = String(process.env.AGENT_WECHAT_TOKEN || raw.wechat?.token || '');
  assert(!/[\r\n]/.test(rawToken), 'wechat.token 不能包含换行或空白');
  const wxToken = rawToken.trim();
  assert(wxToken.length >= 16, '请配置 agent-wechat 的 API token（wx tokens create 生成，至少 16 位）');

  const rawAccount = String(raw.wechat?.accountId ?? '').trim();
  if (rawAccount) assert(/^account-\d{5,}$/.test(rawAccount), 'accountId 形如 account-12345678901234567890');

  // ---- 主人身份 ----
  const channels = idList(raw.owner?.channels ?? ['filehelper'], '主人通道');
  assert(channels.includes('filehelper'), 'owner.channels 必须包含 filehelper');
  const backupOwnerIds = idList(raw.owner?.backupOwnerIds, '备用主人 ID');
  for (const id of backupOwnerIds) {
    assert(!channels.includes(id), '备用主人 ID 不能与主通道重复');
  }

  // ---- 访问控制 ----
  const allowIds = idList(raw.access?.allowIds, '白名单 ID');
  const denyIds = idList(raw.access?.denyIds, '黑名单 ID');
  const overlap = allowIds.filter((id) => denyIds.includes(id));
  assert(overlap.length === 0, `白名单与黑名单冲突：${overlap.join(', ')}`);

  // ---- 出站过滤：正则必须在这里编译，不能让坏正则活到运行期 ----
  const customPatterns = [];
  for (const [i, src] of (Array.isArray(raw.outboundFilter?.customBlockPatterns) ? raw.outboundFilter.customBlockPatterns : []).entries()) {
    try {
      customPatterns.push(new RegExp(String(src), 'i'));
    } catch (error) {
      assert(false, `outboundFilter.customBlockPatterns[${i}] 不是合法的正则表达式：${error.message}`);
    }
  }

  const humanDelay = Array.isArray(raw.reply?.humanDelayMs) ? raw.reply.humanDelayMs : [600, 2200];
  const delayMin = integer(Number(humanDelay[0]), 600, 0, 60000, '拟人延迟下限');
  const delayMax = integer(Number(humanDelay[1]), 2200, 0, 120000, '拟人延迟上限');
  assert(delayMax >= delayMin, '拟人延迟上限不能小于下限');

  const resumeMode = oneOf(raw.takeover?.resumeMode, ['manual_only', 'auto_after_cooldown'], 'manual_only', 'takeover.resumeMode');

  const poll = {
    enabled: raw.poll?.enabled !== false,
    // 下限 15 秒：比这更密就是在刷 daemon 接口，没有意义。
    intervalMs: integer(Number(raw.poll?.intervalMs ?? 60000), 60000, 15000, 3600000, 'poll.intervalMs'),
    count: integer(Number(raw.poll?.count ?? 10), 10, 1, 50, 'poll.count'),
    silentAfterMs: integer(Number(raw.poll?.silentAfterMs ?? 300000), 300000, 60000, 86400000, 'poll.silentAfterMs'),
  };

  const riskKeywords = strList(raw.escalation?.riskKeywords, 200, 20);
  const alwaysAskTiers = (Array.isArray(raw.escalation?.alwaysAskTiers) ? raw.escalation.alwaysAskTiers : [])
    .map((t) => String(t ?? '').trim())
    .filter((t) => RELATIONSHIP_TIERS.includes(t));

  return {
    dataDir: absolute(raw.dataDir ?? 'data'),
    configPath: resolve(filePath),
    wechat: {
      baseUrl: wUrl.href.replace(/\/$/, ''),
      token: wxToken,
      accountId: rawAccount,
      timeoutMs: integer(raw.wechat?.timeoutMs, 20_000, 100, 120_000, 'API 超时'),
      resumeEvents: bool(raw.wechat?.resumeEvents, true),
    },
    owner: {
      displayName: String(raw.owner?.displayName ?? '').slice(0, 40),
      aliases: strList(raw.owner?.aliases, 20, 20),
      channels,
      backupOwnerIds,
    },
    access: {
      privateMode: oneOf(raw.access?.privateMode, ['all', 'allowlist', 'disabled'], 'allowlist', 'access.privateMode'),
      groupMode: oneOf(raw.access?.groupMode, ['all', 'allowlist', 'disabled'], 'allowlist', 'access.groupMode'),
      allowIds,
      denyIds,
    },
    reply: {
      private: bool(raw.reply?.private, true),
      group: oneOf(raw.reply?.group, ['off', 'mention', 'smart', 'all'], 'off', 'reply.group'),
      debounceMs: integer(raw.reply?.debounceMs, 1800, 0, 600_000, '防抖窗口'),
      contextMessages: integer(raw.reply?.contextMessages, 20, 0, 100, '上下文条数'),
      maxChars: integer(raw.reply?.maxChars, 2000, 100, 4000, '回复字数'),
      splitByComma: bool(raw.reply?.splitByComma, true),
      avoidRepeat: bool(raw.reply?.avoidRepeat, true),
      humanDelayMs: [delayMin, delayMax],
      maxQueuePerConversation: integer(raw.reply?.maxQueuePerConversation, 10, 1, 50, '会话队列上限'),
      concurrency: integer(raw.reply?.concurrency, 2, 1, 8, '并发数'),
      idleMs: integer(raw.reply?.idleMs, 1_800_000, 60_000, 86_400_000, '空闲回收'),
    },
    poll,
    takeover: {
      enabled: bool(raw.takeover?.enabled, true),
      resumeMode,
      cooldownMs: integer(raw.takeover?.cooldownMs, 1_800_000, 60_000, 86_400_000, '接管冷却'),
      abortInFlight: bool(raw.takeover?.abortInFlight, true),
      urgentNotifyThreshold: integer(raw.takeover?.urgentNotifyThreshold, 3, 1, 20, '紧急追问阈值'),
    },
    escalation: {
      shadowMode: bool(raw.escalation?.shadowMode, true),
      alwaysAskTiers,
      riskKeywords,
      deferBufferText: String(raw.escalation?.deferBufferText ?? '').slice(0, 200),
      ticketTtlMs: integer(raw.escalation?.ticketTtlMs, 3_600_000, 60_000, 86_400_000, '工单有效期'),
      allowRevoke: bool(raw.escalation?.allowRevoke, false),
    },
    styleClone: {
      enabled: bool(raw.styleClone?.enabled, true),
      harvestFromManual: bool(raw.styleClone?.harvestFromManual, true),
      maxExemplars: integer(raw.styleClone?.maxExemplars, 6, 0, 12, '风格样本数'),
    },
    outboundFilter: {
      enabled: bool(raw.outboundFilter?.enabled, true),
      blockOnMatch: bool(raw.outboundFilter?.blockOnMatch, true),
      customBlockPatterns: customPatterns,
    },
    memory: {
      enabled: bool(raw.memory?.enabled, true),
      halfLifeDays: integer(raw.memory?.halfLifeDays, 30, 1, 3650, '记忆半衰期'),
      recallLimit: integer(raw.memory?.recallLimit, 4, 0, 20, '记忆召回条数'),
      factLimit: integer(raw.memory?.factLimit, 6, 0, 20, '常驻事实条数'),
    },
    retentionDays: integer(raw.retentionDays, 30, 0, 3650, '保留天数'),
    // 模型路由：{} 表示跟随宿主默认
    model: modelRoute(raw.model),
    rate: {
      globalGapMs: integer(raw.rate?.globalGapMs, 1000, 0, 60_000, '全局发送间隔'),
      peerGapMs: integer(raw.rate?.peerGapMs, 3000, 0, 60_000, '同会话发送间隔'),
      maxPerMinute: integer(raw.rate?.maxPerMinute, 20, 1, 120, '每分钟发送上限'),
      segmentMinMs: integer(raw.rate?.segmentMinMs, 1000, 0, 30_000, '分段最小间隔'),
      segmentMaxMs: integer(raw.rate?.segmentMaxMs, 10_000, 0, 60_000, '分段最大间隔'),
      segmentPerCharMs: integer(raw.rate?.segmentPerCharMs, 60, 0, 500, '每字追加间隔'),
    },
    persona: {
      externalRule: String(raw.persona?.externalRule ?? '').slice(0, 4000),
      copilotRule: String(raw.persona?.copilotRule ?? '').slice(0, 4000),
    },

    // ── 联网与外部数据源 ────────────────────────────────────────────
    // 这五段都是「锦上添花」型能力：关掉不影响核心代回流程，
    // 所以默认值统一偏保守，尤其是不给 key 就跑不起来的那几个。

    search: {
      enabled: raw.search?.enabled !== false,
      apiKey: String(raw.search?.apiKey ?? process.env.DSH_SEARCH_API_KEY ?? '').trim().slice(0, 200),
      maxResults: integer(raw.search?.maxResults, 5, 1, 20, '搜索结果条数'),
    },

    weather: {
      enabled: raw.weather?.enabled === true,
      apiHost: String(raw.weather?.apiHost ?? '').trim().slice(0, 300),
      // 天气 API Key 是短串，绝不该是一段文字。这里做形状校验，
      // 因为 QQ 版出过一次事故：人格设定被当成 key 写进配置，面板还显示「已保存」。
      apiKey: weatherApiKey(raw.weather?.apiKey ?? process.env.DSH_WEATHER_API_KEY),
      latitude: decimal(raw.weather?.latitude, 39.90, -90, 90, '纬度'),
      longitude: decimal(raw.weather?.longitude, 116.40, -180, 180, '经度'),
      city: String(raw.weather?.city ?? '北京').slice(0, 40),
      timeoutMs: integer(raw.weather?.timeoutMs, 8000, 2000, 60_000, '天气超时'),
    },

    steam: {
      enabled: raw.steam?.enabled === true,
      // Steam Web API key 是 32 位十六进制。
      apiKey: steamApiKey(raw.steam?.apiKey ?? process.env.DSH_STEAM_API_KEY),
      cacheTtlMs: integer(raw.steam?.cacheTtlMs, 60_000, 5_000, 600_000, 'Steam 缓存时长'),
      withGames: raw.steam?.withGames !== false,
    },

    memes: {
      enabled: raw.memes?.enabled !== false,
      autoCollect: raw.memes?.autoCollect === true,
      requireApproval: raw.memes?.requireApproval !== false,
    },

    image: {
      enabled: raw.image?.enabled === true,
      provider: String(raw.image?.provider ?? 'doubao').trim().slice(0, 60) || 'doubao',
      model: String(raw.image?.model ?? 'image-gen').trim().slice(0, 80) || 'image-gen',
      timeoutMs: integer(raw.image?.timeoutMs, 120_000, 10_000, 300_000, '生图超时'),
      maxPerTurn: integer(raw.image?.maxPerTurn, 3, 1, 10, '单轮生图上限'),
    },
  };
}

export async function loadConfig(path = defaultConfigPath()) {
  let text;
  try { text = await readFile(path, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') {
      const wrapped = new Error(`未找到配置 ${path}。请先在面板里生成配置。`);
      wrapped.code = 'ENOENT';
      throw wrapped;
    }
    throw new Error(`无法读取配置：${error.name}。检查文件权限。`);
  }
  let raw;
  try { raw = JSON.parse(text); }
  catch (error) {
    throw new Error(`配置文件不是合法 JSON：${error.message}`);
  }
  return normalizeConfig(raw, path);
}
