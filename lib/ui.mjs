/**
 * 面板后端路由。
 *
 * 只做三件事：读状态、改配置、手动触发动作。
 * 所有写操作都要过 PATCHABLE 白名单 —— 面板能改什么，后端说了算，
 * 不能靠前端自觉。
 */

import { RELATIONSHIPS } from './conversations.mjs';
import { bootstrapConfig, normalizeConfig } from './config.mjs';
import { readFile, writeFile, rename, mkdir, rm } from 'node:fs/promises';
import { dirname } from 'node:path';

const PREFIX = '/dsh-wechat-assistant/api';

/** 密钥回传占位。真值永远不出后端。 */
const MASK = '••••••••';

/** 允许通过面板修改的字段。新增配置项必须同步加到这里，否则保存会被拒。 */
export const PATCHABLE = {
  owner: ['displayName', 'aliases', 'backupOwnerIds'],
  access: ['privateMode', 'groupMode', 'allowIds', 'denyIds'],
  reply: ['private', 'group', 'debounceMs', 'contextMessages', 'maxChars', 'splitByComma', 'avoidRepeat', 'humanDelayMs', 'maxQueuePerConversation', 'concurrency'],
  rate: ['globalGapMs', 'peerGapMs', 'maxPerMinute', 'segmentMinMs', 'segmentMaxMs', 'segmentPerCharMs'],
  model: ['provider', 'model', 'reasoningEffort'],
  poll: ['enabled', 'intervalMs', 'count', 'silentAfterMs'],
  takeover: ['enabled', 'resumeMode', 'cooldownMs', 'abortInFlight', 'urgentNotifyThreshold'],
  escalation: ['shadowMode', 'alwaysAskTiers', 'riskKeywords', 'deferBufferText', 'ticketTtlMs', 'allowRevoke'],
  styleClone: ['enabled', 'harvestFromManual', 'maxExemplars'],
  outboundFilter: ['enabled', 'blockOnMatch', 'customBlockPatterns'],
  // 人格只放开 externalRule：copilotRule 目前没有消费方
  // （主人指令是正则解析，不走模型），放出来会让人以为改了有用。
  persona: ['externalRule'],
  search: ['enabled', 'apiKey', 'maxResults'],
  weather: ['enabled', 'apiHost', 'apiKey', 'latitude', 'longitude', 'city', 'timeoutMs'],
  steam: ['enabled', 'apiKey', 'cacheTtlMs', 'withGames'],
  memes: ['enabled', 'autoCollect', 'requireApproval'],
  image: ['enabled', 'provider', 'model', 'timeoutMs', 'maxPerTurn'],
  memory: ['enabled', 'halfLifeDays', 'recallLimit', 'factLimit'],
};

const json = (res, code, body) => {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
};

function trusted(req) {
  const addr = String(req.socket?.remoteAddress ?? '').toLowerCase();
  const n = addr.startsWith('::ffff:') ? addr.slice(7) : addr;
  if (!['127.0.0.1', '::1', 'localhost'].includes(n)) return false;

  const headers = req.headers ?? {};
  const origin = headers.origin;
  const host = headers.host;
  if (origin) {
    try {
      const parsed = new URL(origin);
      const originHost = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
      if (!['127.0.0.1', '::1', 'localhost'].includes(originHost)) return false;
      if (host && parsed.host.toLowerCase() !== String(host).toLowerCase()) return false;
    } catch { return false; }
  }
  const fetchSite = String(headers['sec-fetch-site'] ?? '').toLowerCase();
  if (fetchSite && !['same-origin', 'none'].includes(fetchSite)) return false;
  return true;
}

async function readJsonBody(req, maxBytes = 64 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += part.length;
    if (size > maxBytes) throw Object.assign(new Error('请求体过大'), { statusCode: 413 });
    chunks.push(part);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  const value = JSON.parse(raw || '{}');
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('请求体必须是 JSON 对象');
  return value;
}

function mergeObjects(target, patch) {
  const out = { ...target };
  for (const [key, value] of Object.entries(patch)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      out[key] = mergeObjects(target?.[key] && typeof target[key] === 'object' ? target[key] : {}, value);
    } else out[key] = value;
  }
  return out;
}

async function writeConfigAtomically(filePath, value) {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const temp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    await rename(temp, filePath);
  } catch (error) {
    try { await rm(temp, { force: true }); } catch { /* best effort */ }
    throw error;
  }
}

/** 按 PATCHABLE 过滤掉不允许改的键。 */
export function filterPatch(patch = {}) {
  const out = {};
  for (const [section, fields] of Object.entries(PATCHABLE)) {
    if (!Object.hasOwn(patch, section)) continue;
    const value = patch[section];

    // model 段的 null 是有效值，意思是「跟随宿主默认」。
    // 不能用 !value 判空 —— 那会把「取消自定义模型」这个操作整个丢掉，
    // 面板上点「跟随宿主默认」就永远保存不成功。
    if (value === null) {
      if (section === 'model') out.model = null;
      continue;
    }
    if (typeof value !== 'object' || Array.isArray(value)) continue;

    const picked = {};
    for (const f of fields) {
      if (Object.hasOwn(value, f)) picked[f] = value[f];
    }
    // model 允许空对象（等同跟随默认）
    if (Object.keys(picked).length || section === 'model') out[section] = picked;
  }
  return out;
}

export function registerUi(ctx, runtime, configPath) {
  const webServer = ctx.get?.('webServer') ?? ctx.webServer;
  if (!webServer || typeof webServer.register !== 'function') return () => {};

  const disposers = [];
  const register = (path, handler) => {
    try { disposers.push(webServer.register({ path, handler })); } catch { /* 宿主差异 */ }
  };

  register(`${PREFIX}/state`, async (req, res) => {
    if (!trusted(req)) return json(res, 403, { ok: false, error: '不受信任的来源' });
    const snap = runtime?.snapshot?.() ?? { connected: false, runtimeReady: false };
    // 面板要拿 config 回填表单。只给 PATCHABLE 里的段，
    // 不给 wechat（含 token）和 persona —— 那两段本来就不允许面板改。
    const cfg = runtime?.config ?? {};
    const safeConfig = {};
    for (const section of Object.keys(PATCHABLE)) {
      if (cfg[section] === undefined) continue;
      const value = { ...cfg[section] };
      // API Key 不回传真值。面板只需要知道「配了没配」，
      // 把密钥塞进浏览器没有任何好处，反而会出现在截图和录屏里。
      if (typeof value.apiKey === 'string' && value.apiKey) value.apiKey = MASK;
      safeConfig[section] = value;
    }
    return json(res, 200, {
      ok: true,
      runtimeReady: Boolean(runtime),
      missingConfig: !runtime,
      configPath,
      ...snap,
      // 没 runtime 时 snapshot 给的是 {connected:false}，这里统一补成 loginPending=false：
      // missingConfig 优先于 loginPending，前端先判前者。
      loginPending: Boolean(runtime) && !snap.connected && !snap.bootError,
      config: safeConfig,
      patchable: PATCHABLE,
    });
  });

  /**
   * 首次配置：生成一个最小 config.json。
   *
   * 参照 dsh-wechat-access 的做法——新人装完插件不该看到一堆空设置卡片，
   * 而应该先填地址、token、管理员号这三样，生成配置后重载。
   *
   * 只允许在「还没有配置」时调用。已有配置时拒绝，避免绕过 PATCHABLE
   * 把 wechat.token 之类的敏感段整个覆盖掉。
   */
  register(`${PREFIX}/bootstrap`, async (req, res) => {
    if (!trusted(req)) return json(res, 403, { ok: false, error: '不受信任的来源' });
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method_not_allowed' });
    if (runtime) return json(res, 409, { ok: false, error: '已有配置文件，请用普通设置页修改' });

    let parsed;
    try { parsed = await readJsonBody(req, 16 * 1024); }
    catch (error) { return json(res, error.statusCode ?? 400, { ok: false, error: error.statusCode === 413 ? error.message : 'JSON 解析失败' }); }

    const token = String(parsed.token ?? '').trim();
    const baseUrl = String(parsed.baseUrl ?? '').trim() || 'http://127.0.0.1:6174/v1';
    const accountId = String(parsed.accountId ?? '').trim();
    const ownerIds = Array.isArray(parsed.ownerIds) ? parsed.ownerIds.map((x) => String(x).trim()).filter(Boolean) : [];

    if (!/^[0-9a-fA-F]{16,128}$/.test(token)) {
      return json(res, 400, { ok: false, error: 'token 格式不对：应为 16–128 位十六进制字符串' });
    }
    // 地址只允许本机回环。拿到 token 等于能以你的身份发消息、读聊天记录，
    // 把这个接口暴露到公网风险远大于便利。
    try {
      const u = new URL(baseUrl);
      // URL.hostname 对 IPv6 会带方括号（[::1]），两种写法都接受。
      const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
      if (!['127.0.0.1', 'localhost', '::1'].includes(host)) {
        return json(res, 400, { ok: false, error: '服务地址只允许本机回环（127.0.0.1 / localhost / ::1）' });
      }
    } catch {
      return json(res, 400, { ok: false, error: '服务地址不是合法的 URL' });
    }

    const cfg = bootstrapConfig({ accountId, ownerChannels: ownerIds });
    cfg.wechat.baseUrl = baseUrl;
    cfg.wechat.token = token;
    // ownerIds are already included in owner.channels by bootstrapConfig; do not
    // duplicate them as backupOwnerIds (the config validator forbids overlap).

    try {
      // Bootstrap must produce a config that the normal startup path can load;
      // don't persist an invalid account ID or owner ID and leave the user locked out.
      normalizeConfig(cfg, configPath);
      await writeConfigAtomically(configPath, cfg);
    } catch (error) {
      return json(res, 500, { ok: false, error: `写配置失败：${String(error?.message ?? error).slice(0, 160)}` });
    }

    return json(res, 200, { ok: true, configPath, note: '配置已生成，请重载插件后继续' });
  });

  register(`${PREFIX}/config`, async (req, res) => {
    if (!trusted(req)) return json(res, 403, { ok: false, error: '不受信任的来源' });
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method_not_allowed' });
    let parsed;
    try { parsed = await readJsonBody(req); }
    catch (error) { return json(res, error.statusCode ?? 400, { ok: false, error: error.statusCode === 413 ? error.message : 'JSON 解析失败' }); }

    const patch = filterPatch(parsed.patch ?? {});
    // 面板把掩码原样提交回来，意思是「这个 key 我没动」。
    // 不处理的话会把字面量 •••••••• 写成真 key，下次调用必失败。
    for (const section of Object.keys(patch)) {
      if (patch[section]?.apiKey === MASK) delete patch[section].apiKey;
      if (patch[section] && Object.keys(patch[section]).length === 0) delete patch[section];
    }
    const sections = Object.keys(patch);
    if (!sections.length) return json(res, 400, { ok: false, error: '没有可修改的字段' });
    if (!runtime) return json(res, 409, { ok: false, error: '运行时未启动，无法安全修改配置' });

    // Validate the entire merged document, not just the fields exposed by the UI.
    // This reuses normalizeConfig's startup schema (integer ranges, enums, URLs,
    // regexp compilation, etc.) and writes the source JSON before reporting success.
    let rawConfig;
    try { rawConfig = JSON.parse(await readFile(configPath, 'utf8')); }
    catch (error) { return json(res, 500, { ok: false, error: `读取配置文件失败：${String(error?.message ?? error).slice(0, 160)}` }); }
    const mergedRaw = mergeObjects(rawConfig, patch);
    let normalized;
    try { normalized = normalizeConfig(mergedRaw, configPath); }
    catch (error) { return json(res, 400, { ok: false, error: String(error?.message ?? error).slice(0, 200) }); }

    const HOT_SECTIONS = ['reply', 'takeover', 'escalation', 'outboundFilter', 'styleClone', 'memory', 'owner', 'access', 'rate', 'poll', 'persona', 'search', 'weather', 'steam', 'memes', 'image', 'model'];
    const hot = sections.every((section) => HOT_SECTIONS.includes(section));
    try {
      await writeConfigAtomically(configPath, mergedRaw);
    } catch (error) {
      return json(res, 500, { ok: false, error: `写入配置失败：${String(error?.message ?? error).slice(0, 160)}` });
    }

    if (hot) {
      const previous = { ...runtime.config };
      const previousRate = runtime.rate ? {
        globalGapMs: runtime.rate.globalGapMs,
        peerGapMs: runtime.rate.peerGapMs,
        maxPerMinute: runtime.rate.maxPerMinute,
      } : null;
      Object.assign(runtime.config, normalized);
      if (runtime.rate && normalized.rate) Object.assign(runtime.rate, {
        globalGapMs: normalized.rate.globalGapMs,
        peerGapMs: normalized.rate.peerGapMs,
        maxPerMinute: normalized.rate.maxPerMinute,
      });
      try {
        await runtime.syncCapabilities?.({ resetAgents: sections.includes('model') });
      } catch (error) {
        Object.assign(runtime.config, previous);
        if (runtime.rate && previousRate) Object.assign(runtime.rate, previousRate);
        return json(res, 500, { ok: false, error: `配置已写入，但运行时重建失败：${String(error?.message ?? error).slice(0, 160)}；请重载插件` });
      }
    }
    return json(res, 200, {
      ok: true,
      applied: sections,
      hot,
      note: hot ? '已保存并即时生效' : '已保存，需要重载插件后生效',
    });

  });

  register(`${PREFIX}/action`, async (req, res) => {
    if (!trusted(req)) return json(res, 403, { ok: false, error: '不受信任的来源' });
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method_not_allowed' });
    let parsed;
    try { parsed = await readJsonBody(req); }
    catch (error) { return json(res, error.statusCode ?? 400, { ok: false, error: error.statusCode === 413 ? error.message : 'JSON 解析失败' }); }

    if (!runtime) return json(res, 409, { ok: false, error: '运行时未启动' });

    try {
      switch (parsed.action) {
        case 'pause': return json(res, 200, { ok: true, ...(await runtime.pauseAuto(parsed.chatId)) });
        case 'resume': return json(res, 200, { ok: true, ...(await runtime.resumeAuto(parsed.chatId)) });
        case 'send': return json(res, 200, await runtime.sendApproved({
          chatId: parsed.chatId, text: parsed.text, escalationId: parsed.escalationId,
        }));
        default: return json(res, 400, { ok: false, error: `未知动作 ${parsed.action}` });
      }
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message ?? error).slice(0, 200) });
    }
  });

  /**
   * 宿主当前的模型目录。
   *
   * 每次请求都现问宿主，不缓存 —— 服务商增减模型时面板自动跟着变，
   * 不需要发新版本插件。
   */
  register(`${PREFIX}/models`, async (req, res) => {
    if (!trusted(req)) return json(res, 403, { ok: false, error: '不受信任的来源' });
    const llm = ctx.get?.('llm');
    if (!llm || typeof llm.listProviders !== 'function') {
      return json(res, 200, { ok: true, groups: [], failures: [], note: '宿主未提供模型目录服务' });
    }
    const defaultSelection = (() => {
      try { return ctx.get?.('agentDefaultModel')?.currentSelection?.() ?? null; } catch { return null; }
    })();
    const groups = [];
    const failures = [];
    for (const provider of llm.listProviders()) {
      try {
        const models = await llm.listModels(provider.id);
        if (!models?.length) continue;
        groups.push({
          id: provider.id,
          name: provider.name ?? provider.id,
          models: models.map((m) => ({
            id: m.id,
            name: m.name ?? m.id,
            ...(m.description ? { description: m.description } : {}),
          })),
        });
      } catch (error) {
        failures.push({ id: provider.id, name: provider.name ?? provider.id, message: String(error?.message ?? error) });
      }
    }
    return json(res, 200, { ok: true, default: defaultSelection, groups, failures });
  });

  /**
   * 某个模型支持哪些推理档位。
   *
   * 和 /models 分开：这个要对每个模型问一次 resolveModelInfo，
   * 面板只需知道当前选中的那一组，没必要一次问全部。
   */
  register(`${PREFIX}/model-reasoning`, async (req, res) => {
    if (!trusted(req)) return json(res, 403, { ok: false, error: '不受信任的来源' });
    const url = new URL(req.url, 'http://127.0.0.1');
    const provider = String(url.searchParams.get('provider') ?? '').trim();
    const model = String(url.searchParams.get('model') ?? '').trim();
    const empty = { ok: true, efforts: [], defaultEffort: null };
    if (!provider || !model) return json(res, 200, empty);
    const llm = ctx.get?.('llm');
    if (!llm || typeof llm.resolveModelInfo !== 'function') {
      return json(res, 200, { ...empty, note: '宿主未提供模型详情服务' });
    }
    try {
      const info = await llm.resolveModelInfo(provider, model);
      const reasoning = info?.reasoning;
      // 没有 reasoning 段说明这个模型根本不支持调档，面板要能直说，
      // 而不是显示一个空下拉框让人以为加载失败。
      if (!reasoning) return json(res, 200, { ...empty, supported: false });
      return json(res, 200, {
        ok: true,
        supported: true,
        efforts: (reasoning.efforts ?? []).map((effort) => ({
          id: String(effort.id),
          name: effort.name ?? String(effort.id),
          ...(effort.description ? { description: effort.description } : {}),
        })),
        defaultEffort: reasoning.defaultEffort === undefined || reasoning.defaultEffort === null
          ? null
          : String(reasoning.defaultEffort),
      });
    } catch (error) {
      return json(res, 200, { ...empty, error: String(error?.message ?? error) });
    }
  });

  /**
   * 会话列表 + 每会话设置。
   *
   * 数据来源是两层：微信那边的会话（谁、最后一句、未读），
   * 和本地设置（要不要回、什么关系、什么语气）。
   * 没配过的会话也要出现在列表里，否则用户根本不知道有这么个人。
   */
  register(`${PREFIX}/conversations`, async (req, res) => {
    if (!trusted(req)) return json(res, 403, { ok: false, error: '不受信任的来源' });
    if (!runtime) return json(res, 200, { ok: true, conversations: [], connected: false });

    let threads = [];
    let note = '';
    try {
      const page = await runtime.client.threads({ limit: 120 });
      threads = page?.items ?? [];
    } catch (error) {
      note = `拉取会话失败：${String(error?.message ?? error).slice(0, 160)}`;
    }

    const list = [];
    for (const t of threads) {
      const id = String(t.id ?? t.peerId ?? '');
      if (!id) continue;
      // filehelper 是主人通道本身，不出现在「对外会话」列表里。
      if (id === 'filehelper') continue;
      const stored = runtime.conversations?.get(id);
      const configured = runtime.conversations?.has(id) === true;
      list.push({
        chatId: id,
        name: String(t.displayName ?? t.name ?? id),
        kind: String(t.kind ?? 'direct'),
        muted: t.muted === true,
        pinned: t.pinned === true,
        unread: Number(t.unreadCount ?? 0),
        last: t.lastMessage?.text ? String(t.lastMessage.text).slice(0, 60) : '',
        lastAt: t.lastMessage?.createdAt ?? null,
        // 配过的显示真实值；没配过的显示默认值，并用 configured 标出区别
        autoReply: stored?.autoReply === true,
        relationship: stored?.relationship ?? 'unknown',
        tone: stored?.tone ?? '',
        note: stored?.note ?? '',
        escalateAlways: stored?.escalateAlways === true,
        configured,
      });
    }
    // 已配过的排前面：用户最关心的是「我设过的这些人现在什么状态」。
    list.sort((a, b) => {
      if (a.configured !== b.configured) return a.configured ? -1 : 1;
      if (a.autoReply !== b.autoReply) return a.autoReply ? -1 : 1;
      return String(b.lastAt ?? '').localeCompare(String(a.lastAt ?? ''));
    });

    return json(res, 200, {
      ok: true,
      connected: runtime.connected === true,
      note,
      count: list.length,
      conversations: list,
      relationships: RELATIONSHIPS,
    });
  });

  /** 保存单个会话的设置。不存在的会话也能建记录（用于提前配置）。 */
  register(`${PREFIX}/conversation`, async (req, res) => {
    if (!trusted(req)) return json(res, 403, { ok: false, error: '不受信任的来源' });
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method_not_allowed' });
    if (!runtime?.conversations) return json(res, 409, { ok: false, error: '运行时未启动' });

    let parsed;
    try { parsed = await readJsonBody(req); }
    catch (error) { return json(res, error.statusCode ?? 400, { ok: false, error: error.statusCode === 413 ? error.message : 'JSON 解析失败' }); }

    try {
      if (parsed.remove === true) {
        const removed = await runtime.conversations.remove(String(parsed.chatId ?? ''));
        return json(res, 200, { ok: true, removed });
      }
      const saved = await runtime.conversations.set(parsed);
      return json(res, 200, { ok: true, conversation: saved });
    } catch (error) {
      return json(res, 400, { ok: false, error: String(error?.message ?? error).slice(0, 200) });
    }
  });

  /** 全部 Steam 绑定（主人自己 + 各会话）。 */
  register(`${PREFIX}/steam-bindings`, async (req, res) => {
    if (!trusted(req)) return json(res, 403, { ok: false, error: '不受信任的来源' });
    if (!runtime) return json(res, 200, { ok: true, owner: null, conversations: {}, enabled: false });
    return json(res, 200, runtime.steamBindingList());
  });

  /**
   * 只解析、不绑定。
   *
   * 两步走的原因：`abc`、`123` 这种短自定义域名在 Steam 上真实存在，
   * 直接绑会把人绑到陌生人身上。先解析出昵称给人看一眼，确认了再绑。
   */
  register(`${PREFIX}/steam-resolve`, async (req, res) => {
    if (!trusted(req)) return json(res, 403, { ok: false, error: '不受信任的来源' });
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method_not_allowed' });
    if (!runtime?.steam) return json(res, 200, { ok: false, reason: 'Steam 未启用，请先填写 API Key' });

    let parsed;
    try { parsed = await readJsonBody(req); }
    catch (error) { return json(res, error.statusCode ?? 400, { ok: false, error: error.statusCode === 413 ? error.message : 'JSON 解析失败' }); }

    try {
      const resolved = await runtime.steam.resolveSteamId(parsed.input);
      const profile = await runtime.steam.profile(resolved.steamId);
      if (!profile) return json(res, 200, { ok: false, reason: '查不到这个账号的公开资料' });
      return json(res, 200, {
        ok: true,
        steamId: resolved.steamId,
        resolvedFrom: resolved.source,
        nickname: profile.nickname,
        state: profile.state,
        inGame: profile.inGame || '',
      });
    } catch (error) {
      return json(res, 200, { ok: false, reason: String(error?.message ?? error).slice(0, 200) });
    }
  });

  /** 绑定 / 解绑。peerId 留空表示绑主人自己（filehelper）。 */
  register(`${PREFIX}/steam-bind`, async (req, res) => {
    if (!trusted(req)) return json(res, 403, { ok: false, error: '不受信任的来源' });
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method_not_allowed' });
    if (!runtime) return json(res, 409, { ok: false, error: '运行时未启动' });

    let parsed;
    try { parsed = await readJsonBody(req); }
    catch (error) { return json(res, error.statusCode ?? 400, { ok: false, error: error.statusCode === 413 ? error.message : 'JSON 解析失败' }); }

    try {
      const out = parsed.remove === true
        ? await runtime.unbindSteam({ peerId: parsed.peerId, steamId: parsed.steamId })
        : await runtime.bindSteam({ peerId: parsed.peerId, steamId: parsed.steamId });
      return json(res, out.ok === false ? 400 : 200, out);
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message ?? error).slice(0, 200) });
    }
  });

  register(`${PREFIX}/tickets`, async (req, res) => {
    if (!trusted(req)) return json(res, 403, { ok: false, error: '不受信任的来源' });
    return json(res, 200, { ok: true, ...(runtime?.escalations?.snapshot?.() ?? { waiting: 0, tickets: [] }) });
  });

  return () => {
    for (const d of disposers) { try { d?.(); } catch { /* 已销毁 */ } }
  };
}
