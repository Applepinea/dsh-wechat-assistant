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

  constructor(chatId, config) {
    this.chatId = String(chatId);
    this.config = config;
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
    this.#transition(STATE.DEBOUNCING, 'external-message');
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
  constructor(config) { this.config = config; }

  get(chatId) {
    const key = String(chatId);
    if (!this.#map.has(key)) this.#map.set(key, new TakeoverFSM(key, this.config));
    return this.#map.get(key);
  }

  has(chatId) { return this.#map.has(String(chatId)); }

  snapshot() {
    return [...this.#map.values()].map((fsm) => fsm.snapshot());
  }

  /** 主人发 #恢复时调用。返回被恢复的会话，便于回执。 */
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
