/**
 * 每个外部会话一台状态机。
 *
 * 核心要防的是一个具体事故：主人看到客户消息，自己打开手机回了。
 * 而此时 AI 的草稿已经生成，正按"逗号分段"一条条往外发。
 * 如果不能立刻掐断，客户会先收到主人的安慰、1 秒后又收到 AI 半截没头没尾的话。
 *
 * 所以状态机对外只暴露两件事：当前在哪个状态、以及"现在该不该发"。
 * 抢占逻辑集中在 onOwnerManual() 一个入口，调用方不需要自己判断时机。
 */

import { assert } from './util.mjs';
import { readFile, writeFile, mkdir, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';

export const STATE = {
  /** 空闲：没什么要做的 */
  IDLE: 'idle',
  /** 收到对方消息，正在等防抖窗口合并连发 */
  DEBOUNCING: 'debouncing',
  /** 模型正在生成 */
  GENERATING: 'generating',
  /** 草稿发出去了，等主人批复 */
  PENDING_ESCALATION: 'pending_escalation',
  /** 主人亲自接管，静默归档中 */
  HUMAN_TAKEOVER: 'human_takeover',
};

/** 允许从哪些状态迁移到哪些状态。越界迁移直接抛，不静默吞掉。 */
const TRANSITIONS = {
  [STATE.IDLE]: [STATE.DEBOUNCING, STATE.GENERATING, STATE.HUMAN_TAKEOVER, STATE.PENDING_ESCALATION],
  [STATE.DEBOUNCING]: [STATE.GENERATING, STATE.HUMAN_TAKEOVER, STATE.IDLE, STATE.PENDING_ESCALATION],
  [STATE.GENERATING]: [STATE.IDLE, STATE.HUMAN_TAKEOVER, STATE.PENDING_ESCALATION, STATE.DEBOUNCING],
  [STATE.PENDING_ESCALATION]: [STATE.IDLE, STATE.HUMAN_TAKEOVER, STATE.DEBOUNCING],
  [STATE.HUMAN_TAKEOVER]: [STATE.IDLE, STATE.DEBOUNCING, STATE.GENERATING],
};

export class TakeoverFSM {
  #state = STATE.IDLE;
  #abort = null;
  #debounceTimer = null;
  #cooldownUntil = 0;
  #ownerSpokeAt = 0;
  #lastReason = '';

  constructor(chatId, config, restored = null) {
    this.chatId = String(chatId);
    this.config = config;
    if (restored) {
      this.#state = [STATE.HUMAN_TAKEOVER, STATE.PENDING_ESCALATION].includes(restored.state)
        ? restored.state : STATE.IDLE;
      this.#cooldownUntil = Number(restored.cooldownUntil) || 0;
      this.#ownerSpokeAt = Number(restored.ownerSpokeAt) || 0;
      this.#lastReason = String(restored.lastReason ?? 'restored');
    }
  }

  get state() { return this.#state; }
  get cooldownUntil() { return this.#cooldownUntil; }
  get ownerSpokeAt() { return this.#ownerSpokeAt; }
  get lastReason() { return this.#lastReason; }
  get inCooldown() { return Date.now() < this.#cooldownUntil; }

  #transition(next, reason) {
    const allowed = TRANSITIONS[this.#state] ?? [];
    assert(allowed.includes(next), `会话 ${this.chatId} 非法状态迁移：${this.#state} → ${next}（${reason}）`);
    this.#lastReason = reason;
    this.#state = next;
  }

  /** 收到对方的新消息：重置防抖窗口。 */
  onExternalMessage({ debounceMs }) {
    if (this.#state === STATE.HUMAN_TAKEOVER) {
      // 接管期间对方继续追问：只归档，不改变状态
      return { action: 'archive_only', reason: 'human_takeover' };
    }
    // A newer message makes an in-flight draft stale. Abort it before entering
    // the debounce window so only the latest merged batch can produce a reply.
    if (this.#state === STATE.GENERATING && this.#abort && !this.#abort.signal.aborted) {
      this.#abort.abort();
      this.#abort = null;
    }
    if (this.#state !== STATE.DEBOUNCING) this.#transition(STATE.DEBOUNCING, 'external-message');
    clearTimeout(this.#debounceTimer);
    return { action: 'wait_debounce', debounceMs };
  }

  /** 防抖窗口到期，开始生成。返回本轮专属的 AbortSignal。 */
  beginGeneration() {
    this.#transition(STATE.GENERATING, 'debounce-elapsed');
    this.#abort = new AbortController();
    return this.#abort.signal;
  }

  /**
   * 主人亲自发言 —— 最高优先级。
   *
   * 一次调用做四件事，顺序不能变：
   *   1. 掐掉进行中的生成/分段发送
   *   2. 取消还没触发的防抖
   *   3. 记冷却时间
   *   4. 切到接管态
   *
   * 返回 aborted 表示"确实打断了一件正在做的事"，调用方据此记审计。
   */
  onOwnerManual() {
    const wasBusy = this.#state === STATE.GENERATING || this.#state === STATE.DEBOUNCING;
    clearTimeout(this.#debounceTimer);
    this.#debounceTimer = null;

    let aborted = false;
    if (this.config.takeover?.abortInFlight !== false && this.#abort && !this.#abort.signal.aborted) {
      this.#abort.abort();
      aborted = true;
    }
    this.#abort = null;

    this.#ownerSpokeAt = Date.now();
    this.#cooldownUntil = Date.now() + (this.config.takeover?.cooldownMs ?? 1_800_000);

    // 从任何状态都能进接管（包括已经是接管态：刷新冷却时间）
    if (this.#state !== STATE.HUMAN_TAKEOVER) {
      this.#state = STATE.HUMAN_TAKEOVER;
    }
    this.#lastReason = 'owner-manual';
    return { aborted, wasBusy, cooldownUntil: this.#cooldownUntil };
  }

  /** 进入"等主人批复"态。 */
  awaitEscalation() {
    this.#transition(STATE.PENDING_ESCALATION, 'escalated');
  }

  /** 本轮结束，回到空闲。 */
  settle() {
    this.#abort = null;
    if (this.#state === STATE.HUMAN_TAKEOVER) return;
    this.#state = STATE.IDLE;
    this.#lastReason = 'settled';
  }

  /**
   * 能不能自动恢复。
   *
   * manual_only：永远不能 —— 必须主人显式 #恢复。
   * auto_after_cooldown：冷却到期且主人之后没再说话。
   *
   * 默认 manual_only 是刻意的：误恢复 = 主人以为自己在跟客户聊，
   * 实际中间夹了一段 AI 的话，事后极难解释。
   */
  canAutoResume(now = Date.now()) {
    if (this.#state !== STATE.HUMAN_TAKEOVER) return false;
    if (this.config.takeover?.resumeMode !== 'auto_after_cooldown') return false;
    return now >= this.#cooldownUntil;
  }

  /** 显式恢复（主人发 #恢复）。 */
  forceResume() {
    this.#cooldownUntil = 0;
    this.#state = STATE.IDLE;
    this.#lastReason = 'owner-resume';
  }

  /** 给面板/日志看的快照。 */
  snapshot() {
    return {
      chatId: this.chatId,
      state: this.#state,
      inCooldown: this.inCooldown,
      cooldownUntil: this.#cooldownUntil || null,
      ownerSpokeAt: this.#ownerSpokeAt || null,
      lastReason: this.#lastReason,
    };
  }
}

/**
 * 所有会话的状态机收纳盒。
 *
 * 只做两件事：按 chatId 取（没有就建），以及提供全局视角。
 */
export class FSMPool {
  #map = new Map();
  #file = null;
  #logger = console;
  constructor(config, { dataDir = '', logger = console } = {}) {
    this.config = config;
    this.#file = dataDir ? join(dataDir, 'takeover-state.json') : null;
    this.#logger = logger;
  }

  async init() {
    if (!this.#file) return;
    let raw;
    try { raw = JSON.parse(await readFile(this.#file, 'utf8')); }
    catch (error) {
      if (error?.code === 'ENOENT') return;
      // Do not silently discard a persisted human takeover on corrupt state.
      throw new Error(`接管状态文件读取失败：${error.message}`, { cause: error });
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('接管状态文件格式不正确');
    for (const item of Array.isArray(raw.sessions) ? raw.sessions : []) {
      if (!item?.chatId || ![STATE.HUMAN_TAKEOVER, STATE.PENDING_ESCALATION].includes(item.state)) continue;
      this.#map.set(String(item.chatId), new TakeoverFSM(item.chatId, this.config, item));
    }
  }

  async persist() {
    if (!this.#file) return;
    const sessions = [...this.#map.values()]
      .filter((fsm) => [STATE.HUMAN_TAKEOVER, STATE.PENDING_ESCALATION].includes(fsm.state))
      .map((fsm) => fsm.snapshot());
    const temp = `${this.#file}.${randomUUID()}.tmp`;
    await mkdir(dirname(this.#file), { recursive: true, mode: 0o700 });
    try {
      await writeFile(temp, JSON.stringify({ sessions, updatedAt: Date.now() }) + '\n', { mode: 0o600 });
      await rename(temp, this.#file);
    } catch (error) {
      try { await rm(temp, { force: true }); } catch { /* best effort */ }
      throw error;
    }
  }

  get(chatId) {
    const key = String(chatId);
    if (!this.#map.has(key)) this.#map.set(key, new TakeoverFSM(key, this.config));
    return this.#map.get(key);
  }

  has(chatId) { return this.#map.has(String(chatId)); }

  snapshot() {
    return [...this.#map.values()].map((fsm) => fsm.snapshot());
  }

  resumeAll() {
    const resumed = [];
    for (const fsm of this.#map.values()) {
      if (fsm.state === STATE.HUMAN_TAKEOVER) {
        fsm.forceResume();
        resumed.push(fsm.chatId);
      }
    }
    return resumed;
  }
}
