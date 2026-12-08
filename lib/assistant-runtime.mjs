/**
 * 分身运行时：把六个零件串成一条流水线。
 *
 * 流水线只有两个出口，这一点决定了整个文件的结构：
 *
 *   出口 A（对外）  生成一段像主人说的话 → 过熔断 → 发出去
 *   出口 B（对内）  生成一张工单卡 → 发到 filehelper
 *
 * 每条外部消息最终只会走其中一个。不存在"先发再问"，
 * 那是露馅最常见的形态。
 */

import { dirname, join } from 'node:path';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { safeLog, noteLog, checkSignal, combinedSignal, RateLimiter, Semaphore } from './util.mjs';
import { WechatClient } from './wechat-client.mjs';
import { WechatEventStream } from './wechat-events.mjs';
import { MessageStore } from './store.mjs';
import { ROUTE, classifyRoute, normalizeMessage, outboundRecord, FILEHELPER } from './normalize.mjs';
import { FSMPool, STATE } from './takeover-fsm.mjs';
import { EscalationLedger, TICKET_STATUS, renderTicketCard } from './escalation.mjs';
import { StyleCloneStore } from './style-clone.mjs';
import { inspectOutbound, inspectSegments, summarizeInspection } from './outbound-filter.mjs';
import { buildExternalPrompt, shouldEscalate } from './prompts.mjs';
import { MemoryStore, renderMemoryBlock } from './memory.mjs';
import { timeFields } from './time-context.mjs';
import { AnySearchClient } from './anysearch.mjs';
import { WeatherClient } from './weather.mjs';
import { SteamClient } from './steam.mjs';
import { SteamBindingStore } from './steam-binding.mjs';
import { MemeLibrary } from './memes.mjs';
import { generateImage } from './imagegen.mjs';
import { ConversationStore } from './conversations.mjs';

const FILEHELPER_ID = 'filehelper';

/** 测试模式的虚拟会话 ID。只用于取 agent 与提示词，不落任何真实会话状态。 */
const TEST_CHAT_ID = '__chat_test__';

/**
 * 宿主默认注入的系统提示段名。
 * 分身必须只按自己的 system prompt 说话，这些段一律清空，
 * 否则模型会带上「你是一个乐于助人的助手」这类口吻，对外就露馅了。
 */
const HOST_PROMPT_SECTIONS = ['identity', 'persona', 'system', 'base', 'harness', 'runtime'];

export class AssistantRuntime {
  #pending = new Map();       // chatId → 待处理消息数组
  #agents = new Map();        // chatId → agent 实例
  #sessionToChat = new Map(); // sessionId → chatId
  #debounce = new Map();      // chatId → timer
  #inflight = new Set();      // 正在跑的回复任务
  #chatTasks = new Map();     // 同一会话串行执行，避免并发生成/重复发送
  #turnVersion = new Map();  // 新消息使尚未开始的旧批次失效
  #agentLastUsed = new Map();
  #idleTimer = null
  #pollTimer = null
  #pollBusy = false
  #pollRuns = 0
  #lastPollAt = null
  #lastPollTargets = 0
  #lastPollAppended = 0
  #stats = {
    externalSeen: 0,
    aiEchoes: 0,
    takeovers: 0,
    escalations: 0,
    blocked: 0,
    sent: 0,
    resumed: 0,
  };

  constructor(config, { ctx, createUserMessage, client, logger = console } = {}) {
    this.config = config;
    this.ctx = ctx;
    this.createUserMessage = createUserMessage;
    this.logger = logger;

    this.client = client ?? new WechatClient({
      baseUrl: config.wechat.baseUrl,
      token: config.wechat.token,
      accountId: config.wechat.accountId,
      timeoutMs: config.wechat.timeoutMs,
    });
    this.events = new WechatEventStream({ client: this.client, dataDir: config.dataDir, logger });
    this.store = new MessageStore(config.dataDir, config.retentionDays);
    this.fsm = new FSMPool(config, { dataDir: config.dataDir, logger });
    this.escalations = new EscalationLedger({ dataDir: config.dataDir, ttlMs: config.escalation.ticketTtlMs, logger });
    this.style = new StyleCloneStore({ dataDir: config.dataDir, maxExemplars: config.styleClone.maxExemplars, logger });
    this.memory = config.memory?.enabled === false ? null : new MemoryStore({ dataDir: config.dataDir, logger, halfLifeDays: config.memory?.halfLifeDays });

    // ── 外部能力 ──────────────────────────────────────────────────────
    // 全部按需创建：没开就是 null，调用点判空即可。
    // 不给 key 的服务在配置层就已被挡下（形状校验），这里只管用不用。
    this.search = config.search?.enabled === false ? null : new AnySearchClient({
      apiKey: config.search?.apiKey ?? '', logger,
    });
    this.weather = config.weather?.enabled === true ? new WeatherClient({
      apiHost: config.weather.apiHost,
      apiKey: config.weather.apiKey,
      latitude: config.weather.latitude,
      longitude: config.weather.longitude,
      timeoutMs: config.weather.timeoutMs,
      logger,
    }) : null;
    this.steam = config.steam?.enabled === true ? new SteamClient({
      apiKey: config.steam.apiKey,
      cacheTtlMs: config.steam.cacheTtlMs,
      withGames: config.steam.withGames,
      logger,
    }) : null;
    this.steamBindings = new SteamBindingStore({ dataDir: config.dataDir, logger });
    this.memes = config.memes?.enabled === false ? null : new MemeLibrary({
      dataDir: config.dataDir, logger,
    });

    // 每会话个性化设置（自动回复开关 / 关系 / 语气）
    this.conversations = new ConversationStore({ dataDir: config.dataDir, logger });

    this.rate = new RateLimiter({
      globalGapMs: config.rate.globalGapMs,
      peerGapMs: config.rate.peerGapMs,
      maxPerMinute: config.rate.maxPerMinute,
    });
    this.replySemaphore = new Semaphore(config.reply.concurrency ?? 2);

    this.shutdown = new AbortController();
    this.connected = false;
    this.selfId = '';
    this.closed = false;
    this.bootError = '';
  }

  // ── 生命周期 ────────────────────────────────────────────────────────────

  async start() {
    checkSignal(this.shutdown.signal);

    // 在 start() 的同步上下文里就把 agents 服务抓下来。
    //
    // 宿主的 ctx 是 fiber 作用域的：`ctx.agents` 只有在插件 fiber 处于
    // active 状态时才取得到，否则抛
    //   cannot get required service "agents" in inactive context
    // 而消息处理、定时器回调都跑在 start() 之后很久，那时上下文可能已经失效。
    // 提前拿一份引用，后面一直用这个，不再碰 ctx。
    try {
      this.agents = this.ctx?.agents ?? this.ctx?.get?.('agents') ?? null;
      // 宿主当前选中的模型。没在面板里指定模型时用它兜底 ——
      // 不传 provider/model 建的 agent 没有模型，followup() 会静默不产出任何事件，
      // 表现就是「0.2 秒返回空」。
      this.hostModel = this.ctx?.get?.('agentDefaultModel') ?? null;
    } catch (error) {
      this.agents = null;
      this.bootError = `取不到 agents 服务：${String(error?.message ?? error).slice(0, 200)}`;
      this.logger.warn?.(`[dsh-wechat-assistant] ${this.bootError}`);
    }
    if (!this.agents?.create) {
      this.bootError = this.bootError || '宿主没有提供 agents.create，无法生成回复';
      this.logger.warn?.(`[dsh-wechat-assistant] ${this.bootError}`);
    }

    await this.store.init();
    await this.fsm.init();
    await this.escalations.init();
    await this.style.init();
    await this.memory?.init?.();
    await this.steamBindings?.init?.();
    await this.memes?.init?.();
    await this.conversations?.init?.();
    const identity = await this.client.verifyIdentity(this.config.wechat.accountId, this.shutdown.signal);
    if (!identity.ok) {
      this.bootError = identity.reason || '连不上 agent-wechat';
      this.logger.warn?.(`[dsh-wechat-assistant] ${this.bootError}`);
      return;
    }
    this.selfId = identity.ownUsername || '';
    this.client.accountId = identity.accountId;
    this.connected = identity.online;

    this.events.onEvent((event) => this.#onEvent(event));
    this.events.onMessage((message, meta) => this.#onMessage(message, meta));
    // 事件流单独兜住错误：它失败时 connected 已经是 true，
    // 外面看起来「已连接」，实际一条消息都收不到。必须把失败记进 bootError。
    try {
      await this.events.start(this.shutdown.signal);
    } catch (error) {
      this.eventsError = String(error?.message ?? error).slice(0, 300);
      this.bootError = `事件流启动失败：${this.eventsError}`;
      this.logger.warn?.(`[dsh-wechat-assistant] ${this.bootError}`);
      noteLog(`[events] 启动失败: ${String(error?.stack ?? error).slice(0, 1500)}`);
    }
    // 轮询兜底：事件流之外每分钟补一次漏。
    this.armPollTimer();

    this.#idleTimer = setInterval(() => this.#collectIdleAgents(), Math.min(60_000, Math.max(10_000, Math.floor((this.config.reply.idleMs ?? 1_800_000) / 2))));
    this.#idleTimer.unref?.();

    this.logger.info?.(`[dsh-wechat-assistant] 就绪：${this.selfId}｜影子模式=${this.config.escalation.shadowMode}｜恢复策略=${this.config.takeover.resumeMode}`);
  }

  async stop() {
    if (this.closed) return;
    this.closed = true;
    this.connected = false;
    if (this.#idleTimer) clearInterval(this.#idleTimer);
    this.#idleTimer = null;
    if (this.#pollTimer) clearInterval(this.#pollTimer);
    this.#pollTimer = null;
    this.shutdown.abort();
    for (const t of this.#debounce.values()) clearTimeout(t);
    this.#debounce.clear();
    try { await this.events.stop(); } catch { /* 已尽力 */ }
    await Promise.allSettled([...this.#inflight]);
  }

  // ── 事件入口 ────────────────────────────────────────────────────────────

  /**
   * 事件层：只做路由判定，然后分派。
   *
   * 判定必须在这里做，因为只有事件带 `origin`；
   * 消息对象回查回来时那个字段已经没了。
   */
  #onEvent(event) {
    if (event?.kind !== 'message.committed') return;
    const route = classifyRoute(event, { ownerChannels: this.config.owner.channels });
    // 把判定结果挂到事件上，等消息回查完带下去
    event.__route = route;
  }

  async #onMessage(message, meta) {
    if (this.closed || !message) return;
    const route = meta?.route ?? message.__route ?? ROUTE.EXTERNAL;
    const normalized = normalizeMessage(message, this.selfId, {
      route,
      ownerChannels: this.config.owner.channels,
    });
    if (!normalized) return;

    try {
      switch (normalized.route) {
        case ROUTE.AI_ECHO:
          this.#stats.aiEchoes += 1;
          await this.store.append(normalized);
          return;

        case ROUTE.OWNER_TAKEOVER:
          await this.#handleOwnerTakeover(normalized);
          return;

        case ROUTE.OWNER_COMMAND:
          await this.#handleOwnerCommand(normalized);
          return;

        default:
          await this.#handleExternal(normalized);
      }
    } catch (error) {
      safeLog(this.logger, `处理消息失败（route=${normalized.route}）`, error);
    }
  }

  // ── Route B：主人在外部会话里亲手发言 ──────────────────────────────────

  async #handleOwnerTakeover(message) {
    this.#stats.takeovers += 1;

    // 诊断：为什么会走到「主人接管」。
    //
    // 这一步只记日志，不改变任何行为。
    //
    // 背景：agent-wechat 用 `origin` 区分「我们自己发的」(local_send) 和
    // 「主人在别的设备上亲手发的」(live)。万一 daemon 在发送与回读之间重启，
    // 它可能把我们的消息报成 live —— 那样就会被判成主人接管，这个会话静默。
    //
    // 这个故障的后果是「莫名不回消息」而不是「发错消息」，所以不预先写自愈
    // 逻辑（误判一次就自动恢复，比漏回一条更危险）。先留证据：
    // 每条接管都记下 origin 原值和判定依据，跑一段时间看日志里有没有
    // reason=outgoing_live 且 origin 为空的异常样本，有证据再动手。
    noteLog(`[takeover] chat=${message.peerId} origin=${message.origin || '(空)'} `
      + `reason=${message.origin === 'live' ? 'outgoing_live' : 'outgoing_unknown'} `
      + `route=${message.route} text=${String(message.text ?? '').slice(0, 60)}`);

    // Switch state and abort any active turn before disk or profile I/O.
    const fsm = this.fsm.get(message.peerId);
    const result = fsm.onOwnerManual();
    await this.fsm.persist();
    await this.store.append(message);

    // 采集风格语料 —— 这是最真实的样本来源
    if (this.config.styleClone.enabled && this.config.styleClone.harvestFromManual) {
      const contact = await this.#contactOf(message.peerId);
      this.style.harvest({
        text: message.text,
        chatId: message.peerId,
        register: contact.relationshipTier === 'unknown' ? 'colleague' : contact.relationshipTier,
      }).catch((e) => safeLog(this.logger, '风格采集失败', e));
    }

    if (result.aborted) {
      noteLog(`[assistant] 主人抢占了 ${message.peerId}，已中断进行中的生成`);
    }
    this.logger.info?.(`[assistant] 主人接管 ${message.peerId}（${this.config.takeover.resumeMode}，冷至 ${new Date(fsm.cooldownUntil).toLocaleTimeString()}）`);
  }

  // ── Route C：主人在 filehelper 里下指令 ────────────────────────────────

  async #handleOwnerCommand(message) {
    await this.store.append(message);
    const text = String(message.text ?? '').trim();
    if (!text) return;

    // 全局指令
    if (/^[#＃]?恢复$/.test(text) || /^resume$/i.test(text)) {
      const resumed = this.fsm.resumeAll();
      await this.fsm.persist();
      this.#stats.resumed += resumed.length;
      await this.#replyToOwner(resumed.length
        ? `已恢复 ${resumed.length} 个会话的自动代回：\n${resumed.join('\n')}`
        : '当前没有处于接管状态的会话。');
      return;
    }

    if (/^[#＃]?状态$/.test(text) || /^status$/i.test(text)) {
      await this.#replyToOwner(this.#statusText());
      return;
    }

    if (/^[#＃]?暂停$/.test(text)) {
      this.config.escalation.shadowMode = true;
      await this.#persistShadowMode(true).catch((e) => safeLog(this.logger, '持久化影子模式失败', e));
      await this.#replyToOwner('已切回影子模式：只起草、不自动外发。');
      return;
    }

    // ── 聊天测试模式 ──────────────────────────────────────────────────
    //
    // 用法：`#测试 <对方说的话>`，可选 `#测试 张总 <说的话>` 指定人设。
    //
    // 走的是**和真实外部消息完全相同的链路**：同样的 system prompt、
    // 同样的风格语料、同样的出站熔断、同样的分段逻辑。区别只有一个：
    // 结果发回给你，不发给任何人。
    //
    // 这样才测得出「它面对这句话会怎么回」——如果另写一条简化链路，
    // 测出来的语气和真实发送时不一样，就失去意义了。
    const testMatch = text.match(/^[#＃]测试\s*([\s\S]*)$/);
    if (testMatch) {
      await this.#runChatTest(testMatch[1].trim());
      return;
    }

    // 工单批复
    const resolved = this.escalations.resolveReply({
      replyServerId: message.replyServerId,
      replyMessageId: message.replyId,
      text,
    });

    if (resolved.kind === 'ambiguous') {
      const lines = ['收到多条待办，你指的是哪一条？', ''];
      for (const c of resolved.candidates) lines.push(`#${c.escalationId}  ${c.target}｜${c.summary}`);
      lines.push('', '回「#编号 发」指定其中一条。');
      await this.#replyToOwner(lines.join('\n'));
      return;
    }
    if (resolved.kind === 'none') {
      await this.#replyToOwner(`${resolved.reason || '没有匹配的工单'}。\n\n${this.#statusText()}`);
      return;
    }

    await this.#applyOwnerDecision(resolved.ticket, text);
  }

  /** 执行主人的批复。 */
  async #applyOwnerDecision(ticket, text) {
    const body = String(text ?? '').trim();

    if (/我自己来|我来|别管/.test(body)) {
      await this.escalations.markStatus(ticket.escalationId, TICKET_STATUS.HANDED_OVER);
      this.fsm.get(ticket.targetChatId).onOwnerManual();
      await this.fsm.persist();
      await this.#replyToOwner(`好，${ticket.targetDisplayName} 这个会话交给你了。`);
      return;
    }

    // 「改：xxx」→ 用改写内容；其它情况用原草稿
    const rename = body.match(/改[：:]\s*([\s\S]+)/);
    const finalText = rename ? rename[1].trim() : ticket.draftReply;
    if (!finalText) {
      await this.#replyToOwner('这条工单没有草稿，请回「改：内容」给我要发的话。');
      return;
    }

    // 出站检查：连主人的批复也要过一遍。
    // 主人自己写的话通常没问题，但如果是模型代写、或者主人直接粘贴了草稿，仍要防一手。
    const inspection = inspectOutbound(finalText, {
      customPatterns: this.config.outboundFilter.customBlockPatterns,
      enabled: this.config.outboundFilter.enabled,
    });
    if (inspection.blocked) {
      this.#stats.blocked += 1;
      await this.#replyToOwner(`这条被出站拦截（${inspection.reason}），没有发出去。\n请改写后回「改：…」。`);
      return;
    }

    let sent;
    try {
      sent = await this.#sendTo(ticket.targetChatId, finalText);
    } catch (error) {
      await this.#replyToOwner(`发给 ${ticket.targetDisplayName} 失败：${String(error?.message ?? error).slice(0, 120)}`);
      return;
    }
    await this.escalations.markStatus(ticket.escalationId, TICKET_STATUS.APPROVED);
    this.fsm.get(ticket.targetChatId).settle();
    await this.fsm.persist();
    this.#stats.sent += 1;
    await this.#replyToOwner(`已发给 ${ticket.targetDisplayName}。`);
  }

  /**
   * 聊天测试：模拟一条外部消息，看分身会怎么回。
   *
   * 复用真实链路（system prompt / 风格语料 / 每会话设置 / 出站熔断 / 分段），
   * 但**不发送**，把结果贴回 filehelper。
   *
   * 输入格式：
   *   `#测试 你们这个多少钱`            → 用默认测试联系人
   *   `#测试 张总 你们这个多少钱`        → 借用「张总」这个会话的关系与语气设置
   *
   * 为什么允许借用真实会话：每会话的语气/关系/备注是这个分身最重要的输入，
   * 不带上就测不出真实效果。借用时只读取设置，不写那个会话的任何状态。
   */
  async #runChatTest(input) {
    const raw = String(input ?? '').trim();
    if (!raw) {
      await this.#replyToOwner(
        '用法：#测试 <对方说的话>\n'
        + '      #测试 张总 <对方说的话>   （借用某人的关系与语气设置）',
      );
      return;
    }

    // 第一个词如果能对上已配置的会话名，就当作联系人指定。
    let chatId = TEST_CHAT_ID;
    let contact = {
      displayName: '测试联系人',
      remarkName: '',
      relationshipTier: 'unknown',
    };
    let utterance = raw;

    const firstSpace = raw.indexOf(' ');
    if (firstSpace > 0) {
      const head = raw.slice(0, firstSpace);
      const rest = raw.slice(firstSpace + 1).trim();
      const matched = await this.#findConversationByName(head);
      if (matched && rest) {
        chatId = matched.chatId;
        contact = {
          displayName: matched.name || head,
          remarkName: '',
          relationshipTier: matched.relationship || 'unknown',
        };
        utterance = rest;
      }
    }

    if (!utterance) {
      await this.#replyToOwner('测试内容不能为空。用法：#测试 <对方说的话>');
      return;
    }

    this.#stats.chatTests = (this.#stats.chatTests ?? 0) + 1;
    const started = Date.now();

    let draft = '';
    try {
      draft = await this.#generateExternalReply({
        chatId,
        agentKey: `${TEST_CHAT_ID}:${chatId}`,
        isTest: true,
        batch: [{
          text: utterance,
          nickname: contact.displayName,
          messageId: '',
          serverId: '',
        }],
        merged: { text: utterance, nickname: contact.displayName, count: 1 },
        contact,
        signal: this.shutdown.signal,
      });
    } catch (error) {
      // 把完整堆栈写进 debug.log，同时把可读原因回给主人。
      // 「测试生成失败」这一句本身没有信息量，查起来全靠日志。
      const detail = String(error?.stack ?? error?.message ?? error);
      noteLog(`[chat-test] 生成失败: ${detail.slice(0, 2000)}`);
      safeLog(this.logger, '聊天测试生成失败', error);
      await this.#replyToOwner(
        `测试生成失败：${String(error?.message ?? error).slice(0, 300)}\n\n`
        + '完整堆栈已写入 ~/.dsh-wechat-assistant/debug.log',
      );
      return;
    }

    const elapsed = ((Date.now() - started) / 1000).toFixed(1);

    if (!draft) {
      // 区分两种「空」：agent 压根没建出来，还是模型返回了空串。
      // 前者是宿主能力问题（ctx.agents.create 不可用），后者是模型问题。
      const hasAgents = Boolean(this.agents?.create);
      await this.#replyToOwner(
        hasAgents
          ? `（${elapsed}s）模型没有返回内容。`
          : `（${elapsed}s）宿主没有提供 agents.create，无法创建对话。\n`
            + '这通常是插件加载时缺少 agents 依赖，重载插件试试。',
      );
      return;
    }

    // 和真实发送走同一套熔断与分段，这样能顺带看出「会不会被拦」。
    const segments = this.#split(draft);
    const inspection = inspectSegments(segments, {
      customPatterns: this.config.outboundFilter.customBlockPatterns,
      enabled: this.config.outboundFilter.enabled,
    });

    const lines = [];
    lines.push(`#测试  ${contact.displayName}（${elapsed}s）`);
    lines.push('');
    lines.push(`对方：${utterance}`);
    lines.push('');
    if (inspection.ok) {
      lines.push(`会回（${segments.length} 条）：`);
      for (const seg of segments) lines.push(`  ${seg}`);
    } else {
      lines.push(`⚠ 会被出站拦截：${inspection.blocked.map((b) => b.reason).join('、')}`);
      lines.push('原始草稿：');
      lines.push(`  ${draft}`);
      lines.push('');
      lines.push('（真实发送时这条不会出去，会转成工单问你）');
    }
    lines.push('');
    lines.push('—— 仅测试，没有发给任何人');

    await this.#replyToOwner(lines.join('\n'));
  }

  /**
   * 按名字找已配置的会话，供测试模式借用设置。
   *
   * ConversationStore 只存 chatId（显示名来自通讯录，不在这个表里），
   * 所以这里按三种方式匹配：完整 chatId、chatId 前缀、以及「这人是谁」备注。
   * 匹配上之后再回查通讯录补显示名。
   */
  async #findConversationByName(name) {
    const target = String(name ?? '').trim();
    if (!target) return null;
    const rows = this.conversations?.list?.() ?? [];

    let hit = rows.find((r) => r.chatId === target);
    if (!hit) hit = rows.find((r) => r.chatId && r.chatId.startsWith(target));
    if (!hit) hit = rows.find((r) => r.note && r.note.includes(target));
    if (!hit) return null;

    let displayName = hit.note || hit.chatId;
    try {
      const contact = await this.#contactOf(hit.chatId);
      if (contact?.displayName) displayName = contact.displayName;
    } catch { /* 拿不到就用 chatId */ }

    return { ...hit, name: displayName };
  }

  // ── Route A：外部消息 ──────────────────────────────────────────────────

  async #handleExternal(message) {
    this.#stats.externalSeen += 1;
    if (!this.#allowed(message)) return;
    if (!await this.store.append(message)) return;

    const fsm = this.fsm.get(message.peerId);

    // 接管中：只归档，必要时低频提醒主人
    if (fsm.state === STATE.HUMAN_TAKEOVER) {
      await this.#maybeUrgentNotify(message, fsm);
      return;
    }
    if (fsm.canAutoResume()) {
      fsm.forceResume();
      this.#stats.resumed += 1;
      await this.fsm.persist();
    }
    if (fsm.state === STATE.PENDING_ESCALATION) {
      const pending = this.escalations.waiting().some((ticket) => ticket.targetChatId === String(message.peerId));
      if (pending) return;
      // Expired tickets no longer block the conversation.
      fsm.settle();
      await this.fsm.persist();
    }
    if (fsm.state === STATE.HUMAN_TAKEOVER) return;

    // 群聊闸门
    if (message.kind === 'group' && !this.#groupGate(message)) return;

    // Mark debounce state immediately. A fresh message aborts a stale generation
    // for this same conversation; the next turn will use the merged batch.
    const fsmResult = fsm.onExternalMessage({ debounceMs: this.config.reply.debounceMs });
    if (fsmResult.action === 'archive_only') return;

    const chatId = String(message.peerId);
    const version = (this.#turnVersion.get(chatId) ?? 0) + 1;
    this.#turnVersion.set(chatId, version);

    // 防抖合批
    const list = this.#pending.get(message.peerId) ?? [];
    list.push(message);
    this.#pending.set(message.peerId, list.slice(-this.config.reply.maxQueuePerConversation));

    if (this.#debounce.has(message.peerId)) clearTimeout(this.#debounce.get(message.peerId));
    const wait = this.config.reply.debounceMs;
    this.#debounce.set(message.peerId, setTimeout(() => {
      this.#debounce.delete(message.peerId);
      const batch = this.#pending.get(message.peerId) ?? [];
      this.#pending.delete(message.peerId);
      if (!batch.length) return;
      const chatId = String(message.peerId);
      const previous = this.#chatTasks.get(chatId) ?? Promise.resolve();
      const task = previous.catch(() => {}).then(() => this.replySemaphore.run(async () => {
        if (this.closed || version !== this.#turnVersion.get(chatId)
          || fsm.state === STATE.HUMAN_TAKEOVER || fsm.state === STATE.PENDING_ESCALATION) return;
        return this.#runExternalTurn(chatId, batch, fsm);
      })).catch((e) => { if (!this.#isInactive(e)) safeLog(this.logger, '外部回合失败', e); })
        .finally(() => {
          this.#inflight.delete(task);
          if (this.#chatTasks.get(chatId) === task) this.#chatTasks.delete(chatId);
        });
      this.#chatTasks.set(chatId, task);
      this.#inflight.add(task);
    }, wait));
  }

  /**
   * 谁可以自动回。
   *
   * 判定顺序是刻意排的，每一层都在回答一个不同的问题：
   *
   *   1. denyIds —— 黑名单。最高优先级，谁也别想绕过。
   *   2. 每会话开关 —— 「这一个人」要不要回。设了就以它为准。
   *   3. privateMode === 'all' —— 全局放行开关，给不想一个个配的人用。
   *   4. 其余一律不回 —— **默认关闭**。
   *
   * 第 2 层之所以要「设了就以它为准」而不是「和全局取交集」：
   * 交集会让面板显示「已开启」但实际不回（全局没把他放进 allowIds），
   * 那正是这套系统最招人恨的一类 bug —— 显示一个事实，做另一件事。
   *
   * 默认关闭（第 4 层）和影子模式是同一个取向：
   * 多问一句的成本，远低于用主人的身份对陌生人说错话。
   */
  #allowed(message) {
    const cfg = this.config.access;
    const peerId = String(message.peerId ?? '');
    const senderId = String(message.senderId ?? '');

    // Deny rules and the private-message master switch always win.
    if ((cfg.denyIds ?? []).includes(peerId) || (cfg.denyIds ?? []).includes(senderId)) return false;
    if (message.kind !== 'group' && this.config.reply.private === false) return false;

    const conv = this.conversations?.get(peerId);
    if (this.conversations?.has(peerId)) return conv.autoReply === true;

    const mode = message.kind === 'group' ? cfg.groupMode : cfg.privateMode;
    if (mode === 'disabled') return false;
    if (mode === 'all') return true;
    if (mode === 'allowlist') {
      const allow = cfg.allowIds ?? [];
      return allow.includes(peerId) || (message.kind !== 'group' && allow.includes(senderId));
    }
    return false;
  }

  /** 群聊闸门。默认 off；mention 只在被 @ 时回。 */
  #groupGate(message) {
    const mode = this.config.reply.group;
    if (mode === 'off') return false;
    if (mode === 'all') return true;
    if (mode === 'mention') return message.mentioned;
    // smart：被 @ 或被叫名字
    if (message.mentioned) return true;
    const text = String(message.text ?? '');
    return this.config.owner.aliases.some((a) => a && text.includes(a))
      || (this.config.owner.displayName && text.includes(this.config.owner.displayName));
  }

  async #maybeUrgentNotify(message, fsm) {
    const count = (fsm._urgentCount ?? 0) + 1;
    fsm._urgentCount = count;
    if (count < this.config.takeover.urgentNotifyThreshold) return;
    fsm._urgentCount = 0;
    await this.#replyToOwner(`⚠️ ${message.nickname || message.peerId} 又发了 ${count} 条，你接管着，我没回。\n最后一条：${String(message.text).slice(0, 80)}`);
  }

  /**
   * 一个完整的外部回合。
   *
   * 顺序固定：判挂起 → 生成 → 熔断 →（发出去 | 变工单）
   * 判挂起放在最前面，因为挂起时根本不需要调模型。
   */
  async #runExternalTurn(chatId, batch, fsm) {
    if (this.closed || fsm.state === STATE.HUMAN_TAKEOVER || fsm.state === STATE.PENDING_ESCALATION) return;
    const signal = fsm.beginGeneration();
    const merged = this.#mergeBatch(batch);

    try {
      const contact = await this.#contactOf(chatId);
      const decision = shouldEscalate({ contact, text: merged.text, config: this.config });

      // 影子模式 / 高风险：不生成对外文案，直接挂起
      if (decision.yes) {
        await this.#escalate({ chatId, batch, merged, contact, reason: decision.reason, signal });
        return;
      }

      checkSignal(signal);
      const draft = await this.#generateExternalReply({ chatId, batch, merged, contact, signal });
      checkSignal(signal);
      if (fsm.state === STATE.PENDING_ESCALATION) return;
      if (!draft) { fsm.settle(); await this.fsm.persist(); return; }

      // 出站熔断：分条之后逐条查
      const segments = this.#split(draft);
      const inspection = inspectSegments(segments, {
        customPatterns: this.config.outboundFilter.customBlockPatterns,
        enabled: this.config.outboundFilter.enabled,
      });
      if (!inspection.ok) {
        this.#stats.blocked += 1;
        this.logger.warn?.(`[assistant] 出站拦截 ${chatId}：${inspection.blocked.map((b) => b.reason).join(',')}`);
        // 拦截的草稿转给主人，不要静默丢掉
        await this.#escalate({
          chatId, batch, merged, contact,
          reason: `出站拦截:${inspection.blocked[0]?.reason}`,
          draftForOwner: draft,
          signal,
        });
        return;
      }

      // 逐条发，每条之间随机停顿
      for (let i = 0; i < segments.length; i += 1) {
        checkSignal(signal);
        if (i > 0) await this.#humanDelay(signal, segments[i]);
        await this.#sendTo(chatId, segments[i], signal);
      }
      this.#stats.sent += segments.length;
      fsm.settle();
      await this.fsm.persist();
    } catch (error) {
      if (error?.name === 'AbortError') {
        this.logger.info?.(`[assistant] ${chatId} 的生成被主人打断`);
        return;
      }
      if (fsm.state !== STATE.PENDING_ESCALATION) fsm.settle();
      await this.fsm.persist();
      throw error;
    }
  }

  #mergeBatch(batch) {
    return {
      text: batch.map((m) => m.text).filter(Boolean).join('\n'),
      nickname: batch[batch.length - 1]?.nickname ?? '',
      messageId: batch[batch.length - 1]?.messageId ?? '',
      serverId: batch[batch.length - 1]?.serverId ?? '',
      count: batch.length,
    };
  }

  async #escalate({ chatId, batch, merged, contact, reason, draftForOwner = '', signal }) {
    const ticket = await this.escalations.create({
      targetChatId: chatId,
      targetDisplayName: contact.displayName || chatId,
      summary: String(merged.text).slice(0, 300),
      draftReply: draftForOwner || '',
      reason,
      tier: contact.relationshipTier,
    });
    this.#stats.escalations += 1;
    this.fsm.get(chatId).awaitEscalation();
    await this.fsm.persist();

    const card = renderTicketCard(ticket);
    const sent = await this.#sendTo(FILEHELPER_ID, card);
    if (sent?.messageId) {
      await this.escalations.bindFilehelperMessage(ticket.escalationId, {
        messageId: sent.messageId,
        serverId: sent.serverId,
      });
    }

    // 配置里给了缓冲话术就先垫一句，否则保持安静
    const buffer = this.config.escalation.deferBufferText;
    if (buffer && !this.config.escalation.shadowMode) {
      try { await this.#sendTo(chatId, buffer); } catch { /* 缓冲话失败不影响工单 */ }
    }
  }

  // ── 生成 ────────────────────────────────────────────────────────────────

  async #generateExternalReply({ chatId, agentKey = chatId, isTest = false, batch, merged, contact, signal }) {
    const agent = await this.#getAgent(agentKey);
    if (!agent) return '';

    // 每会话设置覆盖联系人档案里的关系档位。
    // 档案是从微信通讯录推的，这里是你亲手标的，后者更可信。
    //
    // 必须放在 styleBlock 之前算 —— 风格语料是按「关系档位」分桶取的，
    // 先取风格再改档位，等于对老板用了对朋友的说话方式。
    const conv = this.conversations?.get(chatId);
    const effectiveContact = (this.conversations?.has(chatId)
      && conv.relationship && conv.relationship !== 'unknown')
      ? { ...contact, relationshipTier: conv.relationship }
      : contact;

    const styleBlock = this.config.styleClone.enabled
      ? this.style.renderPromptBlock({
          register: effectiveContact.relationshipTier === 'unknown' ? 'colleague' : effectiveContact.relationshipTier,
        })
      : '';
    const facts = this.memory?.facts?.(FILEHELPER_ID, {
      limit: this.config.memory?.factLimit ?? 6, scope: 'external_ok',
    }) ?? [];
    const recent = await this.#recentContext(chatId);

    const system = buildExternalPrompt({
      ownerName: this.config.owner.displayName,
      contact: effectiveContact,
      styleBlock,
      ownerFacts: facts,
      recentContext: recent,
      escalationAvailable: !isTest,
      // 人格设定：主人手写的性格与语气。放在「必须遵守」之前，
      // 让它成为基调而不是被硬规则压住；硬规则仍然最后兜底。
      personaRule: this.config.persona?.externalRule ?? '',
      // 这一个联系人的专属语气与备注
      toneRule: conv?.tone ?? '',
      note: conv?.note ?? '',
    });

    const userText = [
      merged.count > 1 ? `（对方连着发了 ${merged.count} 条）` : '',
      merged.text,
    ].filter(Boolean).join('\n');

    const session = agent.agent?.session;
    // before 用「当前事件总数」，不是 session.seq ——
    // seq 是 SessionLogOffset 类型（可能是 bigint 或对象），不是数组下标。
    const before = this.#sessionEvents(session).length;

    // 用 followup 投喂一轮，再等宿主把它跑完。
    // 这里不能自己拼 messages 数组：宿主管着会话历史，直接塞会破坏它的上下文。
    // content 必须是**数组**，不是字符串。
    //
    // 宿主 createUserMessage 的签名是 content: ContentPart[]，照 asar 里的用法：
    //   createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
    // 早先传的是裸字符串，消息没进会话 —— 于是 session 里只有
    // turn/start、turn/end，没有 user/message，模型压根没被调用。
    agent.agent.followup(this.createUserMessage({
      content: [{ type: 'text', text: `${system}\n\n---\n\n${userText}` }],
      source: { kind: 'user' },
    }));

    checkSignal(signal);
    const idleMs = Math.max(15_000, Number(this.config.reply?.turnTimeoutMs) || 90_000);
    let timeoutId = null;
    let onAbort = null;
    const idleResult = await Promise.race([
      Promise.resolve().then(() => agent.agent.whenIdle()).then(() => 'done').catch(() => 'done'),
      new Promise((resolve) => {
        timeoutId = setTimeout(() => resolve('timeout'), idleMs);
        timeoutId.unref?.();
      }),
      new Promise((resolve) => {
        if (!signal) return;
        if (signal.aborted) { resolve('aborted'); return; }
        onAbort = () => resolve('aborted');
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
    if (timeoutId) clearTimeout(timeoutId);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
    if (idleResult === 'aborted') {
      try { agent.agent.cancel({ kind: 'user' }); } catch { /* 已结束 */ }
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    }
    if (idleResult === 'timeout') {
      try { agent.agent.cancel({ kind: 'user' }); } catch { /* 已结束 */ }
      throw new Error(`生成超时（${idleMs}ms）`);
    }
    this.#agentLastUsed.set(agentKey, Date.now());
    const text = this.#collectAssistantText(session, before);

    // 空回复时把这一回合的事件类型全记下来。
    //
    // 「0.2 秒返回空」有两种完全不同的原因：agent 没模型（followup 静默不产出），
    // 或者模型回了但事件结构不是我们预期的那几种。只有把事件类型打出来才分得清。
    if (!text) {
      try {
        const events = this.#sessionEvents(session);
        const tail = events.slice(Math.max(0, before));
        const kinds = tail.map((e) => String(e?.type ?? '?'));
        // turn/end 的 reason 直接说明回合为什么结束：
        // completed = 正常、aborted = 被打断、error = 模型/工具报错。
        const endEvent = [...tail].reverse().find((e) => e?.type === 'turn/end');
        const reason = JSON.stringify(endEvent?.data?.reason ?? null);
        // 把每个事件的 data 键名也记下来，能看出 user/message 有没有进过会话。
        const detail = tail.map((e) => `${e?.type}${e?.data ? '(' + Object.keys(e.data).join('|') + ')' : ''}`);
        noteLog(`[gen] 空回复 chat=${chatId} before=${before} seq=${session?.seq} `
          + `reason=${reason} events=[${detail.slice(0, 12).join(' , ')}]`);
      } catch (error) {
        noteLog(`[gen] 空回复诊断失败: ${String(error?.message ?? error)}`);
      }
    }
    return text;
  }

  async #recentContext(chatId) {
    const limit = this.config.reply.contextMessages;
    if (!limit) return '';
    try {
      const history = await this.store.query({ peerId: chatId, limit });
      const rows = (history.messages ?? []).slice(-limit);
      return rows.map((m) => `${m.direction === 'out' ? '我' : (m.nickname || '对方')}：${String(m.text).slice(0, 120)}`).join('\n');
    } catch { return ''; }
  }

  /** 每会话一个 agent，懒建。宿主没提供就退化成空。 */
  /**
   * 拿一个可用的 agent handle。
   *
   * 宿主 API 的形状（照 dsh-wechat-access 的实测用法）：
   *   const handle = await ctx.agents.create({ sessionId, setup });
   *   handle.agent.followup(createUserMessage({ content }));
   *   await handle.agent.whenIdle();
   *   handle.agent.session 里读 assistant/message 事件
   *   await handle.dispose();
   *
   * 注意 create() 返回的是 **handle**，不是 agent 本身。
   * 早先直接当 agent 用（handle.run(...)）会抛 agent.run is not a function。
   */
  async #getAgent(chatId) {
    const agents = this.agents ?? this.ctx?.agents ?? null;
    if (!agents?.create) return null;
    if (this.#agents.has(chatId)) {
      this.#agentLastUsed.set(chatId, Date.now());
      return this.#agents.get(chatId);
    }
    try {
      // 模型路由优先级：面板里配的 > 宿主当前选中的 > 不传（跟随默认）
      //
      // 第三条在 rc 系列宿主上会出问题：agent 没有模型时 followup() 静默不产出，
      // 上层只看到空回复。所以宁可显式传宿主的当前选择。
      let route = this.config.model ?? {};
      if (!route.provider || !route.model) {
        const host = this.#hostSelection();
        if (host) route = host;
      }
      const safe = String(chatId).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 32);
      const sessionId = `wechat-assistant-${safe}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const options = {
        sessionId,
        meta: { cwd: this.config.dataDir },
        // 剥掉宿主的通用人格段：分身必须只按我们的 system prompt 说话，
        // 否则模型会带上「你是一个乐于助人的助手」这类口吻，对外就露馅了。
        setup: async (agentCtx) => {
          try {
            for (const name of HOST_PROMPT_SECTIONS) {
              agentCtx?.systemPrompt?.section?.({ name, order: 500, text: '' });
            }
            agentCtx?.systemPrompt?.suppressRuntimeContext?.();
          } catch { /* 老宿主缺接口时跳过 */ }
        },
      };
      if (route.provider && route.model) options.agentOptions = route;
      const handle = await agents.create(options);
      if (!handle?.agent) throw new Error('宿主 agents.create 没有返回 agent');
      this.#agents.set(chatId, handle);
      this.#sessionToChat.set(sessionId, chatId);
      if (handle.agent?.sessionId) this.#sessionToChat.set(handle.agent.sessionId, chatId);
      this.#agentLastUsed.set(chatId, Date.now());
      return handle;
    } catch (error) {
      safeLog(this.logger, '创建 agent 失败', error);
      return null;
    }
  }

  /**
   * 读宿主当前选中的模型。
   *
   * `agentDefaultModel.currentSelection()` 是 dsh-wechat-access 用的接口；
   * 不同宿主版本可能没有，所以整段包在 try 里，拿不到就返回 null。
   */
  #hostSelection() {
    try {
      const sel = this.hostModel?.currentSelection?.();
      if (!sel || typeof sel !== 'object') return null;
      const provider = String(sel.provider ?? '').trim();
      const model = String(sel.model ?? '').trim();
      if (!provider || !model) return null;
      const effort = sel.reasoningEffort == null ? '' : String(sel.reasoningEffort).trim();
      return { provider, model, ...(effort ? { reasoningEffort: effort } : {}) };
    } catch { return null; }
  }

  /** 从 session 事件里取出这一回合的助手文本。 */
  /**
   * 取一个 session 的全部事件。
   *
   * 宿主 Session 的真实 API（从 asar 里的类型声明读出来的）：
   *   eventAt(seq): SessionEvent | undefined
   *   snapshotEvents(fromSeq = 0, toSeqExclusive = this.seq): readonly SessionEvent[]
   *   ownEvents(): readonly SessionEvent[]
   *   readonly seq: SessionLogOffset
   *
   * 早先只试了 `session.events`（不存在）和 `eventAt(i)`（seq 不是从 0 连续的数字），
   * 结果永远拿到空数组 —— 于是「模型明明回了，却判成空回复」。
   * 优先用 snapshotEvents，它一次就能拿全。
   */
  #sessionEvents(session) {
    if (!session) return [];
    try {
      if (typeof session.snapshotEvents === 'function') {
        const list = session.snapshotEvents();
        if (Array.isArray(list)) return list;
      }
    } catch { /* 落到下面的兜底 */ }
    try {
      if (typeof session.ownEvents === 'function') {
        const list = session.ownEvents();
        if (Array.isArray(list)) return list;
      }
    } catch { /* 落到下面的兜底 */ }
    try {
      if (Array.isArray(session.events)) return session.events;
    } catch { /* 落到下面的兜底 */ }
    // 最后兜底：按 seq 逐个取。seq 可能是 bigint 或对象，只在能转成数字时用。
    const out = [];
    const end = Number(session.seq);
    if (Number.isFinite(end)) {
      for (let i = 0; i < end; i += 1) {
        try { const e = session.eventAt?.(i); if (e) out.push(e); } catch { /* ignore */ }
      }
    }
    return out;
  }

  #collectAssistantText(session, fromIndex) {
    const events = this.#sessionEvents(session);
    const texts = [];
    for (const event of events.slice(fromIndex)) {
      if (event?.type !== 'assistant/message') continue;
      for (const part of event.data?.message?.content ?? []) {
        if (part?.type === 'text' && part.text) texts.push(part.text);
      }
    }
    return texts.join('\n').trim();
  }

  // ── 轮询兜底 ────────────────────────────────────────────────────────────
  //
  // SSE 事件流是「至少一次」投递，但下面这些情况会让某条消息只在 daemon 数据库里、
  // 没进事件流：进程重启、游标过期被重置（410）、推送通道抖动、daemon 自己丢帧。
  //
  // 轮询是最后一道网：每分钟主动查一次最近会话，把漏掉的补进来。
  //
  // 两条设计约束（照 dsh-qq-access 的实测经验）：
  //
  //   1. 补漏不回复。超过 silentAfterMs 的消息只归档 —— 回一条十分钟前的消息
  //      比漏掉更糟，对方会觉得莫名其妙。
  //   2. 去重靠 messageId。store.append() 内部按 message_id 回查归档文件，
  //      重复的直接丢弃，所以「推送 + 轮询」同时命中是安全的。

  /** 重新挂轮询定时器。配置改了不用重载插件。 */
  armPollTimer() {
    if (this.#pollTimer) clearInterval(this.#pollTimer);
    this.#pollTimer = null;
    if (this.config.poll?.enabled === false || this.closed) return;
    const intervalMs = this.config.poll?.intervalMs ?? 60_000;
    this.#pollTimer = setInterval(() => {
      // 单独 catch：一次异常不能把整个定时器打断。
      Promise.resolve()
        .then(() => this.pollOnce())
        .catch((error) => safeLog(this.logger, '轮询补漏失败', error));
    }, intervalMs);
    this.#pollTimer.unref?.();
  }

  /**
   * 一轮轮询。
   *
   * 只查「已经归档过的会话」+ daemon 返回的最近会话 —— 不可能对全部会话做
   * N 次历史请求，那会把 daemon 打满。
   */
  async pollOnce(signal = this.shutdown.signal) {
    if (this.#pollBusy || this.closed) return;
    this.#pollBusy = true;
    const appendedBefore = this.store.appended ?? 0;
    try {
      const count = this.config.poll?.count ?? 10;
      const targets = await this.#pollTargets(signal);
      this.#pollRuns += 1;
      this.#lastPollAt = Date.now();
      this.#lastPollTargets = targets.length;

      for (const { threadId } of targets) {
        checkSignal(signal);
        let page;
        try {
          page = await this.client.messages(threadId, { limit: count, signal });
        } catch { continue; }
        const items = Array.isArray(page?.items) ? page.items : [];
        // 从旧到新处理，保证归档顺序和真实时间一致。
        for (const raw of [...items].reverse()) {
          checkSignal(signal);
          await this.#acceptPolled(raw, threadId);
        }
      }
    } finally {
      this.#lastPollAppended = (this.store.appended ?? 0) - appendedBefore;
      this.#pollBusy = false;
    }
  }

  /** 值得轮询的会话：已归档的 + daemon 最近列表。 */
  async #pollTargets(signal) {
    const targets = new Map();
    try {
      for (const row of this.store.conversations?.() ?? []) {
        const id = String(row.peerId ?? row.threadId ?? '');
        if (id) targets.set(id, { threadId: id });
      }
    } catch { /* 归档读不出来就只靠 daemon 列表 */ }
    try {
      const page = await this.client.threads({ limit: 30, signal });
      for (const row of page?.items ?? []) {
        const id = String(row.id ?? '');
        if (!id || id === FILEHELPER_ID) continue;
        targets.set(id, { threadId: id });
      }
    } catch { /* daemon 不可达时保留已归档的那些 */ }
    return [...targets.values()];
  }

  /**
   * 处理一条轮询回来的消息。
   *
   * 和事件流的区别只有一个：这里没有 origin 字段（历史消息不带），
   * 所以只能按 direction 判：incoming 才当外部消息，outgoing 一律归档不回复。
   */
  async #acceptPolled(raw, threadId) {
    if (!raw || !raw.id) return;
    const direction = String(raw.direction ?? '');
    const createdAt = String(raw.createdAt ?? '');
    const ts = createdAt ? new Date(createdAt).getTime() : 0;
    const ageMs = ts > 0 ? Date.now() - ts : Number.POSITIVE_INFINITY;
    const silent = !Number.isFinite(ageMs) || ageMs > (this.config.poll?.silentAfterMs ?? 300_000);

    const route = direction === 'outgoing'
      ? ROUTE.AI_ECHO            // 自己发的（或主人手发），补漏时不重放动作
      : ROUTE.EXTERNAL;

    const normalized = normalizeMessage(raw, this.selfId, {
      route,
      ownerChannels: this.config.owner.channels,
    });
    if (!normalized) return;

    // store.append 自带 messageId 去重：事件流已经处理过的这里会直接返回 false。
    const fresh = await this.store.append(normalized);
    if (!fresh) return;

    // 补漏不回复。只归档，让上下文完整；真正的回复由事件流负责。
    if (silent) {
      noteLog(`[poll] 补漏归档 ${threadId} age=${Math.round(ageMs / 1000)}s text=${String(normalized.text ?? '').slice(0, 40)}`);
      return;
    }

    // 新鲜消息：事件流可能刚好漏了这条，走正常处理。
    if (normalized.route === ROUTE.EXTERNAL) {
      try {
        await this.#handleExternal(normalized);
      } catch (error) {
        safeLog(this.logger, '补漏消息处理失败', error);
      }
    }
  }

  // ── 发送 ────────────────────────────────────────────────────────────────

  async #sendTo(chatId, text, signal = this.shutdown.signal) {
    checkSignal(signal);
    await this.rate.wait(chatId, signal);
    checkSignal(signal);
    const result = await this.client.send(chatId.endsWith('@chatroom') ? 'group' : 'private', chatId, text, signal, []);
    try {
      await this.store.append(outboundRecord({
        selfId: this.selfId,
        route: chatId === FILEHELPER_ID ? ROUTE.OWNER_COMMAND : ROUTE.EXTERNAL,
        kind: chatId.endsWith('@chatroom') ? 'group' : 'private',
        peerId: chatId,
        messageId: result.message_id ?? result.messageId,
        serverId: result.serverId,
        text,
      }));
    } catch (error) {
      safeLog(this.logger, `消息已发送但本地归档失败（${chatId}）`, error);
    }
    return result;
  }

  async #replyToOwner(text) {
    return this.#sendTo(FILEHELPER_ID, text);
  }

  /**
   * 把一段回复切成「像人一条条发出去」的几条。
   *
   * 人类发微信是一条一个意思。提示词里已经要求模型一句一行，
   * 这里只负责按行切开并处理边界情况。
   *
   * 三个容易出错的点（照 dsh-qq-access 的实测结论）：
   *
   *   1. 代码块和行内代码里的逗号/换行不能切 —— 切开就是一段坏代码。
   *   2. 超过上限的段落不能直接丢掉。早先 slice(0, 8) 之后第 9 段起全部消失，
   *      用户只收到前 8 句，还以为是模型没说完。现在余下的并进最后一条。
   *   3. 单段超长要截断并加省略号，不能发一条几千字的消息。
   */
  #split(text) {
    const cfg = this.config.reply;
    const raw = String(text ?? '').trim();
    if (!raw) return [];
    if (!cfg.splitByComma) return [raw];

    const maxSegments = 8;
    const maxChars = cfg.maxChars;

    // 先把不该被切开的片段藏起来，切完再还原。
    const held = [];
    const hold = (match) => `\u0001${held.push(match) - 1}\u0001`;
    const protectedText = raw
      .replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, hold)
      .replace(/`[^`\n]+`/g, hold)
      // 千分位数字里的逗号（1,000）不是分句符
      .replace(/(\d),(?=\d)/g, '$1\u0000');

    const parts = protectedText
      .split(/[\r\n，,]+/)
      .map((part) => part
        .replace(/\u0000/g, ',')
        .replace(/\u0001(\d+)\u0001/g, (_, i) => held[Number(i)] ?? '')
        .trim())
      .filter(Boolean);

    // 超出上限的并进最后一条，不丢内容。
    const kept = parts.length > maxSegments
      ? [...parts.slice(0, maxSegments - 1), parts.slice(maxSegments - 1).join('，')]
      : parts;

    return kept.map((part) => {
      const chars = Array.from(part);
      return chars.length > maxChars ? `${chars.slice(0, maxChars - 1).join('')}…` : part;
    });
  }

  /**
   * 分段发送之间的停顿。
   *
   * 两个来源取较大值，因为它们管的是两件不同的事：
   *
   *   reply.humanDelayMs 是「拟人」——随机抖动，避免固定节奏像机器。
   *   rate.segment*Ms    是「打字时长」——按下一段的字数算，长句多停一会儿。
   *
   * 只取 humanDelayMs 会让「好的」和「我下午三点前把报价单发你邮箱」
   * 停一样久，读起来很假；只取字数会让节奏变成平滑曲线，同样不像人。
   */
  async #humanDelay(signal, nextText = '') {
    const [min, max] = this.config.reply.humanDelayMs;
    const jitter = min + Math.floor(Math.random() * Math.max(1, max - min));

    const r = this.config.rate ?? {};
    const len = [...String(nextText ?? '')].length;
    const segMin = Number.isFinite(r.segmentMinMs) ? r.segmentMinMs : 1000;
    const segMax = Number.isFinite(r.segmentMaxMs) ? r.segmentMaxMs : 10000;
    const perChar = Number.isFinite(r.segmentPerCharMs) ? r.segmentPerCharMs : 60;
    const lo = Math.min(segMin, segMax);
    const hi = Math.max(segMin, segMax);
    const typing = Math.min(hi, Math.max(lo, lo + len * perChar));

    const ms = Math.max(jitter, typing);
    await new Promise((resolve, reject) => {
      const t = setTimeout(resolve, ms);
      signal?.addEventListener('abort', () => { clearTimeout(t); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); }, { once: true });
    });
  }

  async #contactOf(chatId) {
    try {
      const c = await this.client.contact(chatId, this.shutdown.signal);
      return {
        peerId: chatId,
        displayName: String(c?.displayName ?? chatId),
        remarkName: String(c?.remark ?? ''),
        relationshipTier: 'unknown',
      };
    } catch {
      return { peerId: chatId, displayName: chatId, remarkName: '', relationshipTier: 'unknown' };
    }
  }

  #isInactive(error) {
    return /inactive context/i.test(String(error?.message ?? ''));
  }

  #statusText() {
    const s = this.#stats;
    return [
      `连接：${this.connected ? '在线' : '离线'}`,
      `模式：${this.config.escalation.shadowMode ? '影子（只起草）' : '自动代回'}`,
      `恢复：${this.config.takeover.resumeMode === 'manual_only' ? '手动' : '冷却后自动'}`,
      `待办：${this.escalations.waiting().length} 条`,
      '',
      `收到外部 ${s.externalSeen}｜回显 ${s.aiEchoes}｜接管 ${s.takeovers}`,
      `挂起 ${s.escalations}｜拦截 ${s.blocked}｜已发 ${s.sent}`,
      `语料：${this.style.size} 条`,
      '',
      '—— 可用指令 ——',
      '#状态            看这个',
      '#测试 你好        模拟对方说话，看它会怎么回（不会真发）',
      '#测试 张总 你好   借用某人的关系与语气来测',
      '#恢复 / #暂停     恢复接管 / 切回影子模式',
    ].join('\n');
  }

  // ── 工具层接口 ──────────────────────────────────────────────────────────
  //
  // 这些是 tools.mjs 里各个 execute() 真正调用的东西。
  // 放在这里而不是工具文件里，是因为它们都需要 runtime 的状态（FSM、工单、语料）。

  /** wx_escalate_to_owner：模型主动要求挂起。 */
  async escalateFromTool({ chat_id, summary, draft_reply, reason }) {
    const chatId = String(chat_id ?? '').trim();
    if (!chatId || chatId === FILEHELPER_ID) {
      return { ok: false, error: '会话 ID 无效' };
    }
    const contact = await this.#contactOf(chatId);
    const ticket = await this.escalations.create({
      targetChatId: chatId,
      targetDisplayName: contact.displayName,
      summary: String(summary ?? '').slice(0, 500),
      draftReply: String(draft_reply ?? '').slice(0, 2000),
      reason: String(reason ?? 'model-requested').slice(0, 120),
      tier: contact.relationshipTier,
    });
    this.#stats.escalations += 1;
    this.fsm.get(chatId).awaitEscalation();
    await this.fsm.persist();

    const card = renderTicketCard(ticket);
    const sent = await this.#sendTo(FILEHELPER_ID, card).catch(() => null);
    if (sent?.messageId) {
      await this.escalations.bindFilehelperMessage(ticket.escalationId, {
        messageId: sent.messageId,
        serverId: sent.serverId,
      });
    }
    return { ok: true, escalationId: ticket.escalationId, delivered: Boolean(sent) };
  }

  /** wx_send_approved_reply：主人批准后真正发出去。 */
  async sendApproved({ chatId, text, escalationId }) {
    const inspection = inspectOutbound(text, {
      customPatterns: this.config.outboundFilter.customBlockPatterns,
      enabled: this.config.outboundFilter.enabled,
    });
    if (inspection.blocked) {
      this.#stats.blocked += 1;
      return { ok: false, blocked: true, reason: inspection.reason };
    }
    try {
      const sent = await this.#sendTo(chatId, text);
      this.#stats.sent += 1;
      if (escalationId) {
        await this.escalations.markStatus(escalationId, TICKET_STATUS.APPROVED).catch(() => {});
      }
      return { ok: true, messageId: sent?.messageId ?? null };
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error).slice(0, 200) };
    }
  }

  /** wx_pause_auto_reply */
  async pauseAuto(chatId) {
    const targets = chatId ? [String(chatId)] : this.fsm.snapshot().map((s) => s.chatId);
    const paused = [];
    for (const id of targets) {
      const fsm = this.fsm.get(id);
      if (fsm.state !== STATE.HUMAN_TAKEOVER) { fsm.onOwnerManual(); paused.push(id); }
    }
    await this.fsm.persist();
    return { ok: true, paused: paused.length, sessions: paused };
  }

  /** wx_resume_auto_reply */
  async resumeAuto(chatId) {
    if (!chatId) {
      const resumed = this.fsm.resumeAll();
      this.#stats.resumed += resumed.length;
      await this.fsm.persist();
      return { ok: true, resumed: resumed.length, sessions: resumed };
    }
    const fsm = this.fsm.get(chatId);
    if (fsm.state !== STATE.HUMAN_TAKEOVER) {
      return { ok: false, reason: '该会话没有处于接管状态' };
    }
    fsm.forceResume();
    this.#stats.resumed += 1;
    await this.fsm.persist();
    return { ok: true, resumed: 1, sessions: [String(chatId)] };
  }

  /**
   * 按当前 config 重建外部能力客户端。
   *
   * 为什么必须有这个方法：search / weather / steam 的构造函数把 apiKey、
   * apiHost、timeout 这些值**拷贝**进了实例。面板保存只改了 runtime.config，
   * 实例里还是老值 —— 于是「保存成功」但行为不变，用户看到的就是「设置不生效」。
   *
   * 表情包例外：它有磁盘索引，重建代价高。所以只保证「没建过就建」，
   * 开关状态由各调用点现读 config 判断。
   */
  async syncCapabilities({ resetAgents = false } = {}) {
    const c = this.config;
    const logger = this.logger;
    if (this.replySemaphore && c.reply?.concurrency) this.replySemaphore.limit = c.reply.concurrency;

    this.search = c.search?.enabled === false
      ? null
      : new AnySearchClient({ apiKey: c.search?.apiKey ?? '', logger });

    this.weather = c.weather?.enabled === true
      ? new WeatherClient({
          apiHost: c.weather.apiHost,
          apiKey: c.weather.apiKey,
          latitude: c.weather.latitude,
          longitude: c.weather.longitude,
          timeoutMs: c.weather.timeoutMs,
          logger,
        })
      : null;

    this.steam = c.steam?.enabled === true
      ? new SteamClient({
          apiKey: c.steam.apiKey,
          cacheTtlMs: c.steam.cacheTtlMs,
          withGames: c.steam.withGames,
          logger,
        })
      : null;

    if (c.memes?.enabled !== false && !this.memes) {
      this.memes = new MemeLibrary({ dataDir: c.dataDir, logger });
      await this.memes.init?.();
    }

    // 模型换了才清 agent。
    // agent 创建时就把 agentOptions 固定住了，不重建还是老模型；
    // 但其它设置（人格、语气、天气 key）改了没必要动它 —— 每存一次
    // 就把所有会话的 agent 全重建一遍，纯属浪费。
    if (resetAgents) this.clearAgents();

    // 轮询间隔/开关改了要重新挂，不然要重载插件才生效。
    this.armPollTimer();

    return {
      search: Boolean(this.search),
      weather: Boolean(this.weather),
      steam: Boolean(this.steam),
      memes: Boolean(this.memes),
      image: this.config.image?.enabled === true,
    };
  }

  #collectIdleAgents(now = Date.now()) {
    const idleMs = Number(this.config.reply?.idleMs ?? 1_800_000);
    for (const [chatId, lastUsed] of this.#agentLastUsed) {
      if (now - lastUsed < idleMs) continue;
      // Never dispose an agent while a queued/running turn still owns it.
      if (this.#chatTasks.has(chatId)) continue;
      const agent = this.#agents.get(chatId);
      this.#agents.delete(chatId);
      this.#agentLastUsed.delete(chatId);
      try { agent?.dispose?.(); } catch (error) { safeLog(this.logger, '释放闲置 agent 失败', error); }
    }
  }

  chatIdForAgent(agent) {
    if (!agent) return '';
    const sid = String(agent.sessionId ?? agent.session?.id ?? '');
    if (sid && this.#sessionToChat.has(sid)) return this.#sessionToChat.get(sid);
    for (const [chatId, handle] of this.#agents) {
      if (handle?.agent === agent) return chatId;
    }
    return '';
  }

  async #persistShadowMode(value) {
    const filePath = this.config?.configPath;
    if (!filePath) return;
    let raw;
    try { raw = JSON.parse(await readFile(filePath, 'utf8')); }
    catch (error) { if (error?.code === 'ENOENT') return; throw error; }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    raw.escalation = { ...(raw.escalation && typeof raw.escalation === 'object' ? raw.escalation : {}), shadowMode: Boolean(value) };
    const temp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
    try {
      await writeFile(temp, JSON.stringify(raw, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
      await rename(temp, filePath);
    } catch (error) {
      try { await rm(temp, { force: true }); } catch { /* best effort */ }
      throw error;
    }
  }

  /** 丢掉所有缓存的 agent。 */
  clearAgents() {
    const list = [...this.#agents.values()];
    this.#agents.clear();
    this.#sessionToChat.clear();
    this.#agentLastUsed.clear();
    for (const agent of list) {
      // dispose 不是所有宿主都提供，失败也不该影响别的 agent
      try { agent?.dispose?.(); } catch { /* 忽略 */ }
    }
  }

  // ── 外部能力（联网 / 天气 / Steam / 表情包 / 生图）───────────────────
  //
  // 这一组都是「查了再说话」的辅助：分身在被问到具体事实时能用上，
  // 但任何一个挂了都不能影响正常的收发消息，所以每个都自己兜住异常。

  /** 联网搜索。没配 key 时返回明确原因，而不是假装搜过了。 */
  async webSearch({ query, maxResults, freshness } = {}) {
    if (!this.search) return { ok: false, reason: '联网搜索未启用' };
    try {
      // 注意：AnySearchClient 返回的是**格式化好的文本**，不是对象。
      // 早先写成 {ok:true, ...out} 会把字符串按字符拆成 {"0":"#","1":"#"...}。
      const text = await this.search.search(String(query ?? ''), {
        maxResults: maxResults ?? this.config.search.maxResults,
        freshness,
      });
      return { ok: true, text: String(text ?? '') };
    } catch (error) {
      return { ok: false, reason: String(error?.message ?? error) };
    }
  }

  /** 抓一个网页的正文。 */
  async webExtract({ url } = {}) {
    if (!this.search) return { ok: false, reason: '联网搜索未启用' };
    try {
      const text = await this.search.extract(String(url ?? ''));
      return { ok: true, text: String(text ?? '') };
    } catch (error) {
      return { ok: false, reason: String(error?.message ?? error) };
    }
  }

  /** 一次搜多个关键词。 */
  async webBatch({ queries } = {}) {
    if (!this.search) return { ok: false, reason: '联网搜索未启用' };
    const list = Array.isArray(queries) ? queries.slice(0, 5) : [];
    if (!list.length) return { ok: false, reason: '没有给搜索词' };
    try {
      const text = await this.search.batchSearch(list.map(String));
      return { ok: true, text: String(text ?? '') };
    } catch (error) {
      return { ok: false, reason: String(error?.message ?? error) };
    }
  }

  /** 我这边未来几天的天气。 */
  async weatherNow({ days = 3, signal } = {}) {
    if (!this.weather) return { ok: false, reason: '天气未启用' };
    try {
      const forecast = await this.weather.forecast({ days, signal });
      // forecast() 失败时返回 null（它自己已经记过日志），这里要明确说出来，
      // 不能把 null 当成空数据糊过去。
      if (!Array.isArray(forecast) || !forecast.length) {
        return { ok: false, reason: '天气查询失败（检查 API 地址/Key/经纬度）' };
      }
      return { ok: true, city: this.config.weather.city, days: forecast };
    } catch (error) {
      return { ok: false, reason: String(error?.message ?? error) };
    }
  }

  /** 某个联系人（或自己）此刻在玩什么。 */
  async steamStatus({ peerId, force = false, signal } = {}) {
    if (!this.steam) return { ok: false, reason: 'Steam 未启用' };
    const target = String(peerId ?? '').trim();
    // 不传人就是查我自己绑的主账号
    const binding = target ? this.steamBindings.primary(target) : this.steamBindings.primary(FILEHELPER_ID);
    const steamId = binding?.steamId ?? target;
    if (!steamId) return { ok: false, reason: '没有绑定 Steam 账号' };
    try {
      const out = await this.steam.status(steamId, { signal, force });
      return { ok: true, ...out };
    } catch (error) {
      return { ok: false, reason: String(error?.message ?? error) };
    }
  }

  // ── Steam 绑定 ────────────────────────────────────────────────────────
  //
  // 两类绑定共用一张表，靠 peerId 区分：
  //   filehelper  → 主人自己的主账号（被问「在干嘛」时用）
  //   任意 chatId → 这个联系人的账号（被问「他在玩什么」时用）

  /** 全部绑定，面板据此渲染。 */
  steamBindingList() {
    const store = this.steamBindings;
    const owner = store?.primary(FILEHELPER_ID) ?? null;
    const conversations = {};
    // list(peer) 需要参数，无参返回空。所以直接遍历底层表拿全部 key。
    for (const peer of Object.keys(store?.people ?? {})) {
      if (peer === FILEHELPER_ID) continue;
      const main = store.primary(peer);
      if (main) conversations[peer] = { steamId: main.steamId, nickname: main.nickname || '' };
    }
    return { ok: true, owner, conversations, enabled: this.config.steam?.enabled === true };
  }

  /**
   * 绑定一个 Steam 账号。
   *
   * 绑之前先查一次资料：既验证了这个 ID 真的存在，又顺手把昵称存下来。
   * 不查的话，面板里就只有一串 17 位数字，用户根本认不出绑的是谁。
   */
  async bindSteam({ peerId, steamId, signal } = {}) {
    if (!this.steamBindings) return { ok: false, reason: 'Steam 模块未初始化' };
    if (!this.steam) return { ok: false, reason: 'Steam 未启用，请先在设置里打开并填写 API Key' };
    const target = String(peerId ?? FILEHELPER_ID).trim() || FILEHELPER_ID;
    try {
      const resolved = await this.steam.resolveSteamId(steamId, { signal });
      const profile = await this.steam.profile(resolved.steamId, { signal });
      if (!profile) return { ok: false, reason: '查不到这个账号的公开资料，确认 ID 是否正确' };
      const bound = await this.steamBindings.bind(target, resolved.steamId, {
        nickname: profile.nickname,
        source: resolved.source === 'vanity' ? 'code' : 'manual',
      });
      if (bound?.ok === false) return bound;
      return {
        ok: true,
        peerId: target,
        steamId: resolved.steamId,
        nickname: profile.nickname,
        resolvedFrom: resolved.source,
      };
    } catch (error) {
      return { ok: false, reason: String(error?.message ?? error) };
    }
  }

  /** 解绑。不传 steamId 就清空这个人的全部绑定。 */
  async unbindSteam({ peerId, steamId } = {}) {
    if (!this.steamBindings) return { ok: false, reason: 'Steam 模块未初始化' };
    const target = String(peerId ?? FILEHELPER_ID).trim() || FILEHELPER_ID;
    try {
      if (steamId) {
        const out = await this.steamBindings.unbind(target, steamId);
        return out?.ok === false ? out : { ok: true, peerId: target, removed: 1 };
      }
      const list = this.steamBindings.list(target);
      for (const b of list) await this.steamBindings.unbind(target, b.steamId);
      return { ok: true, peerId: target, removed: list.length };
    } catch (error) {
      return { ok: false, reason: String(error?.message ?? error) };
    }
  }

  /** 按情绪/关键词找表情包。 */
  async memeSearch({ query, limit = 5 } = {}) {
    if (this.config.memes?.enabled === false) return { ok: false, reason: '表情包未启用' };
    if (!this.memes) return { ok: false, reason: '表情包未启用' };
    try {
      const hits = await this.memes.search(String(query ?? ''), { limit });
      return {
        ok: true,
        count: hits.length,
        candidates: hits.map((h) => ({
          id: h.entry.id,
          note: h.entry.note,
          tags: h.entry.tags ?? [],
          emotions: h.entry.emotions ?? [],
          score: Number(h.score?.toFixed?.(3) ?? h.score),
        })),
      };
    } catch (error) {
      return { ok: false, reason: String(error?.message ?? error) };
    }
  }

  /** 把表情包发到某个会话。 */
  async memeSend({ chatId, memeId, signal } = {}) {
    if (this.config.memes?.enabled === false) return { ok: false, reason: '表情包未启用' };
    if (!this.memes) return { ok: false, reason: '表情包未启用' };

    const found = (await this.memes.search('', { limit: 1000 })).find((h) => h.entry.id === memeId);
    if (!found) return { ok: false, reason: `找不到表情包 ${memeId}` };
    const bytes = await this.memes.bytesOf(found.entry);
    if (!bytes) return { ok: false, reason: '表情包文件读不出来' };
    try {
      const mediaType = found.entry.mediaType || 'image/png';
      const extension = ({ 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/bmp': 'bmp', 'image/png': 'png' })[mediaType] || 'png';
      const result = await this.client.sendImage(
        String(chatId).endsWith('@chatroom') ? 'group' : 'private',
        chatId,
        { bytes, filename: `${memeId}.${extension}`, mediaType },
        signal ?? this.shutdown.signal,
      );
      await this.memes.markUsed(memeId);
      this.#stats.sent += 1;
      return { ok: true, ...result };
    } catch (error) {
      return { ok: false, reason: String(error?.message ?? error) };
    }
  }

  /** 收一张表情包进库。 */
  async memeCollect({ source, note, approve = false, signal } = {}) {
    if (this.config.memes?.enabled === false) return { ok: false, reason: '表情包未启用' };
    if (!this.memes) return { ok: false, reason: '表情包未启用' };
    try {
      let bytes = null;
      if (source && typeof source === 'object' && source.bytes) bytes = source.bytes;
      else if (typeof source === 'string' && /^https?:\/\//i.test(source)) {
        const res = await fetch(source, { signal: signal ?? this.shutdown.signal });
        if (!res.ok) return { ok: false, reason: `下载失败 HTTP ${res.status}` };
        bytes = new Uint8Array(await res.arrayBuffer());
      } else if (typeof source === 'string' && /^(wx|qq):/.test(source)) {
        // wx:<消息id> 是微信插件的协议；兼容历史写法 qq:<消息id>，二者都指向
        // agent-wechat 的消息 ID，取图走的是同一个 client.messageImage()。
        const id = source.slice(source.indexOf(':') + 1);
        const media = await this.client.messageImage(id, signal ?? this.shutdown.signal);
        if (!media) return { ok: false, reason: '那条消息里没有图片' };
        bytes = media.bytes;
      }
      if (!bytes) return { ok: false, reason: '没有拿到图片内容' };
      const entry = await this.memes.addBuffer(bytes, {
        source: 'manual', note: String(note ?? ''),
        requireApproval: approve ? false : this.config.memes.requireApproval !== false,
      });
      if (!entry?.ok || !entry.record?.id) return { ok: false, reason: entry?.reason || '表情包入库失败', duplicate: Boolean(entry?.duplicate) };
      if (approve && entry.pending) {
        const result = await this.memes.approve(entry.record.id);
        if (!result.ok) return { ok: false, reason: result.reason || '表情包审核失败' };
      }
      return { ok: true, id: entry.record.id, pending: Boolean(entry.pending && !approve) };
    } catch (error) {
      return { ok: false, reason: String(error?.message ?? error) };
    }
  }

  /** 生成一张图并发到某个会话（或只返回不发送）。 */
  async drawImage({ chatId, prompt, style = '', aspectRatio = '', signal, send = true } = {}) {
    if (this.config.image?.enabled !== true) return { ok: false, reason: '生图未启用' };
    try {
      const out = await generateImage({
        ctx: this.ctx,
        config: { route: { provider: this.config.image.provider, model: this.config.image.model }, timeoutMs: this.config.image.timeoutMs },
        prompt, style, aspectRatio,
        signal: signal ?? this.shutdown.signal,
        logger: this.logger,
      });
      if (!out?.ok || !out.image?.bytes) return out ?? { ok: false, reason: '生图失败' };
      if (!send || !chatId) return out;
      const result = await this.client.sendImage(
        String(chatId).endsWith('@chatroom') ? 'group' : 'private',
        chatId,
        { bytes: out.image.bytes, filename: 'generated.png', mediaType: out.image.mediaType || 'image/png' },
        signal ?? this.shutdown.signal,
      );
      this.#stats.sent += 1;
      return { ok: true, sent: true, ...result };
    } catch (error) {
      return { ok: false, reason: String(error?.message ?? error) };
    }
  }

  /** wx_query_contact_context：跨会话查归档，仅主人通道。 */
  async queryContact({ chatId, keyword, limit = 20 }) {
    const history = await this.store.query({ peerId: chatId, limit });
    let rows = history.messages ?? [];
    if (keyword) rows = rows.filter((m) => String(m.text ?? '').includes(keyword));
    return {
      ok: true,
      chatId,
      count: rows.length,
      messages: rows.slice(-limit).map((m) => ({
        at: m.time,
        direction: m.direction,
        who: m.nickname || m.senderId,
        text: String(m.text ?? '').slice(0, 300),
      })),
      openTickets: this.escalations.waiting().filter((t) => t.targetChatId === chatId)
        .map((t) => ({ escalationId: t.escalationId, summary: t.summary })),
    };
  }

  /** wx_update_owner_fact：只有主人能写。 */
  async updateOwnerFact({ key, value, scope }) {
    if (!this.memory) return { ok: false, reason: '记忆模块未启用' };
    try {
      await this.memory.remember(FILEHELPER_ID, {
        kind: 'fact',
        factKey: String(key).slice(0, 40),
        key: String(key).slice(0, 40),
        value: String(value).slice(0, 300),
        text: `${key}：${value}`,
        scope,
      });
      return { ok: true, key, scope };
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error).slice(0, 160) };
    }
  }

  /** wx_revoke_message：只撤回自己在 2 分钟内发的。 */
  async revokeMessage({ chatId, messageId }) {
    if (!this.config.escalation.allowRevoke) {
      return { ok: false, reason: '撤回未启用（escalation.allowRevoke=false）' };
    }
    const record = await this.store.findByMessageId?.(messageId);
    if (!record) return { ok: false, reason: '归档里找不到这条消息' };
    if (String(record.direction) !== 'out') return { ok: false, reason: '只能撤回自己发的' };
    const ageMs = Date.now() - Number(record.time ?? 0) * 1000;
    if (ageMs > 120_000) return { ok: false, reason: '超过 2 分钟，微信不允许撤回' };
    if (!record.serverId) return { ok: false, reason: '缺少 serverId，微信撤回要求成对提交' };
    try {
      await this.client.recall(messageId, this.shutdown.signal, record.serverId);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error).slice(0, 160) };
    }
  }

  /** 面板用。 */
  snapshot() {
    return {
      connected: this.connected,
      selfId: this.selfId,
      shadowMode: this.config.escalation.shadowMode,
      resumeMode: this.config.takeover.resumeMode,
      stats: { ...this.#stats },
      escalations: this.escalations.snapshot(),
      sessions: this.fsm.snapshot(),
      styleSamples: this.style.size,
      // 面板要显示表情包库存量。拿不到就当 0，不能让它变成 undefined。
      memeCount: (() => {
        try { return this.memes?.stats?.()?.total ?? 0; } catch { return 0; }
      })(),
      bootError: this.bootError || null,
      // 事件流诊断。
      //
      // 没有这组字段时，「消息收不到」根本没法定位：连接状态是 true、
      // 统计全 0，但看不出事件流是在跑、卡住、还是压根没启动。
      // 游标不动是最典型的故障信号（回查失败会卡在启动时的游标上）。
      eventsError: this.eventsError || null,
      poll: {
        enabled: this.config.poll?.enabled !== false,
        intervalMs: this.config.poll?.intervalMs ?? 60000,
        runs: this.#pollRuns,
        lastPollAt: this.#lastPollAt,
        lastTargets: this.#lastPollTargets,
        lastAppended: this.#lastPollAppended,
      },
      events: (() => {
        try {
          const st = this.events?.stats ?? {};
          return {
            cursor: String(st.cursor ?? ''),
            received: st.received ?? 0,
            dispatched: st.dispatched ?? 0,
            errors: st.errors ?? 0,
            reconnects: st.reconnects ?? 0,
            duplicates: st.duplicates ?? 0,
          };
        } catch { return null; }
      })(),
    };
  }
}
