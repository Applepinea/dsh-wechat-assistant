/**
 * 每会话个性化设置。
 *
 * 全局配置（access.allowIds / privateMode）回答的是「谁可以自动回」，
 * 这里回答的是「**这一个**人怎么回」。两者是叠加关系，不是替代：
 * 全局说不能回的，这里开开关也不会回。
 *
 * 默认策略是**关**。装完之后谁都不自动回，要一个个手工打开。
 * 理由和影子模式一样：多问一句的成本远低于用你的身份说错话。
 */

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { assert, noteLog, safeLog } from './util.mjs';

/** 关系档位。值和 prompts.mjs 的 tierLabel 对应，别单独改。 */
export const RELATIONSHIPS = Object.freeze([
  'unknown',      // 还没想好
  'family',       // 家人
  'friend',       // 朋友
  'colleague',    // 同事
  'boss',         // 上级
  'client',       // 客户
  'vip_client',   // 重要客户
  'stranger',     // 陌生人
]);

const RELATIONSHIP_SET = new Set(RELATIONSHIPS);

/** 单个会话的默认值。autoReply 默认 false 是刻意的。 */
export function defaultConversation(chatId) {
  return {
    chatId: String(chatId ?? ''),
    autoReply: false,
    relationship: 'unknown',
    tone: '',
    note: '',
    escalateAlways: false,
    updatedAt: null,
  };
}

/** 校验并归一化一条记录。非法值直接抛，不静默改成默认值。 */
export function normalizeConversation(input = {}) {
  const chatId = String(input.chatId ?? '').trim();
  assert(chatId, '缺少会话 ID');

  const relationship = String(input.relationship ?? 'unknown').trim() || 'unknown';
  assert(RELATIONSHIP_SET.has(relationship), `关系档位不合法：${relationship}`);

  const tone = String(input.tone ?? '').slice(0, 2000);
  const note = String(input.note ?? '').slice(0, 500);

  return {
    chatId,
    autoReply: input.autoReply === true,
    relationship,
    tone,
    note,
    escalateAlways: input.escalateAlways === true,
    updatedAt: new Date().toISOString(),
  };
}

export class ConversationStore {
  #file;
  #logger;
  #rows = new Map();
  #loaded = false;
  #writeChain = Promise.resolve();

  constructor({ dataDir, logger = console } = {}) {
    this.#file = join(dataDir, 'conversation-settings.json');
    this.#logger = logger;
  }

  async init() {
    if (this.#loaded) return this;
    await mkdir(dirname(this.#file), { recursive: true });
    try {
      const text = await readFile(this.#file, 'utf8');
      const parsed = JSON.parse(text);
      const rows = parsed?.conversations ?? {};
      for (const [chatId, value] of Object.entries(rows)) {
        try { this.#rows.set(chatId, normalizeConversation({ ...value, chatId })); }
        catch (error) { noteLog(this.#logger, `跳过损坏的会话设置 ${chatId}: ${error.message}`); }
      }
    } catch (error) {
      // 文件不存在是正常的首次启动；解析失败才需要警告。
      if (error?.code !== 'ENOENT') safeLog(this.#logger, '读取会话设置失败', error);
    }
    this.#loaded = true;
    return this;
  }

  /** 某个会话的设置；没配过就返回默认值（autoReply: false）。 */
  get(chatId) {
    return this.#rows.get(String(chatId)) ?? defaultConversation(chatId);
  }

  /** 是否配过。用来区分「明确关了」和「还没管过」。 */
  has(chatId) {
    return this.#rows.has(String(chatId));
  }

  list() {
    return [...this.#rows.values()];
  }

  get size() { return this.#rows.size; }

  async set(input) {
    const row = normalizeConversation(input);
    this.#rows.set(row.chatId, row);
    await this.#flush();
    return row;
  }

  async remove(chatId) {
    const key = String(chatId);
    const existed = this.#rows.delete(key);
    if (existed) await this.#flush();
    return existed;
  }

  /**
   * 原子写盘。
   *
   * 先写临时文件再 rename：中途断电也不会留下半个 JSON，
   * 否则下次启动整份设置都读不出来，等于把所有会话的开关清零。
   */
  #flush() {
    const run = this.#writeChain.catch(() => {}).then(async () => {
      const payload = {
        version: 1,
        conversations: Object.fromEntries([...this.#rows.entries()].sort(([a], [b]) => a.localeCompare(b))),
      };
      const tmp = `${this.#file}.${randomUUID()}.tmp`;
      try {
        await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
        await rename(tmp, this.#file);
      } catch (error) {
        try { await rm(tmp, { force: true }); } catch { /* best effort */ }
        safeLog(this.#logger, '保存会话设置失败', error);
        throw error;
      }
    });
    this.#writeChain = run.catch(() => {});
    return run;
  }
}
