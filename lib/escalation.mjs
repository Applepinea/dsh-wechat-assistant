/**
 * 工单账本：把"需要主人拍板的事"变成 filehelper 里的一张卡。
 *
 * 设计上只保留一个匹配入口 resolveReply()。主人从手机回复时可能带引用
 * （refermsg），也可能只写 "发" 或 "#E12 发"。三种都从这里进，
 * 而且**宁可反问也不猜** —— 猜错等于用主人的身份发错消息。
 */

import { readFile, writeFile, mkdir, rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { assert, safeLog } from './util.mjs';

export const TICKET_STATUS = {
  WAITING: 'waiting_owner',
  APPROVED: 'approved_sent',
  HANDED_OVER: 'handed_over_to_owner',
  EXPIRED: 'expired',
  REJECTED: 'rejected',
};

/** 从主人回复里抠工单号，如 "#E12" / "E12" / "＃e12"。 */
const TICKET_REF = /[#＃]\s*([A-Za-z]\d{1,6})/i;

export class EscalationLedger {
  #tickets = [];
  #file;
  #seq = 0;

  constructor({ dataDir, ttlMs = 3_600_000, logger = console }) {
    this.#file = join(dataDir, 'escalations.json');
    this.ttlMs = ttlMs;
    this.logger = logger;
  }

  async init() {
    try {
      const raw = JSON.parse(await readFile(this.#file, 'utf8'));
      if (!raw || !Array.isArray(raw.tickets) || !Number.isFinite(Number(raw.seq ?? 0))) {
        throw new Error('工单账本格式不正确，已拒绝覆盖原文件');
      }
      this.#tickets = raw.tickets;
      this.#seq = Number(raw.seq ?? 0);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      // Missing file is normal on first boot. Corrupt or unreadable ledgers must
      // fail startup rather than silently discarding all pending approvals.
    }
    await this.prune();
  }

  async #persist() {
    const temp = `${this.#file}.${randomUUID()}.tmp`;
    await mkdir(dirname(this.#file), { recursive: true, mode: 0o700 });
    try {
      await writeFile(temp, JSON.stringify({ tickets: this.#tickets, seq: this.#seq }) + '\n', { mode: 0o600 });
      await rename(temp, this.#file);
    } catch (error) {
      try { await rm(temp, { force: true }); } catch { /* best effort */ }
      safeLog(this.logger, '工单账本写入失败', error);
      throw error;
    }
  }

  /** 新建一张工单。返回带 escalationId 的记录。 */
  async create({ targetChatId, targetDisplayName, summary, draftReply, reason, tier }) {
    assert(targetChatId && targetChatId !== 'filehelper', '工单目标不能是 filehelper');
    this.#seq += 1;
    const ticket = {
      escalationId: `E${this.#seq}`,
      targetChatId: String(targetChatId),
      targetDisplayName: String(targetDisplayName ?? targetChatId).slice(0, 60),
      summary: String(summary ?? '').slice(0, 500),
      draftReply: String(draftReply ?? '').slice(0, 2000),
      reason: String(reason ?? '').slice(0, 120),
      tier: String(tier ?? 'unknown'),
      status: TICKET_STATUS.WAITING,
      createdAt: Date.now(),
      expiresAt: Date.now() + this.ttlMs,
      // 推送成功后回填，用于 refermsg 精确匹配
      filehelperMessageId: '',
      filehelperServerId: '',
    };
    this.#tickets.push(ticket);
    try {
      await this.#persist();
      return ticket;
    } catch (error) {
      this.#tickets.pop();
      this.#seq -= 1;
      throw error;
    }
  }

  /** 卡片发出去后回填 filehelper 侧的消息标识。 */
  async bindFilehelperMessage(escalationId, { messageId, serverId }) {
    const t = this.#find(escalationId);
    if (!t) return false;
    const previous = { messageId: t.filehelperMessageId, serverId: t.filehelperServerId };
    t.filehelperMessageId = String(messageId ?? '');
    t.filehelperServerId = String(serverId ?? '');
    try { await this.#persist(); }
    catch (error) {
      t.filehelperMessageId = previous.messageId;
      t.filehelperServerId = previous.serverId;
      throw error;
    }
    return true;
  }

  #find(escalationId) {
    return this.#tickets.find((t) => t.escalationId === String(escalationId));
  }

  get(escalationId) { return this.#find(escalationId); }

  waiting() {
    const now = Date.now();
    return this.#tickets.filter((t) => t.status === TICKET_STATUS.WAITING && t.expiresAt > now);
  }

  /**
   * 解析主人在 filehelper 里的回复，定位它指的是哪张工单。
   *
   * 匹配优先级，从强到弱：
   *   1. refermsg 的 svrid 精确等于某张卡的 filehelperServerId
   *   2. refermsg 的 messageId 精确等于某张卡的 filehelperMessageId
   *   3. 正文里带 #E12 这样的工单号
   *   4. 只有一张未结工单 → 就当是它（"最近 5 分钟唯一一条"的宽松版）
   *   5. 有多张未结 → 返回 ambiguous，**要求主人澄清**，绝不猜
   *
   * @returns {{kind: 'matched'|'ambiguous'|'none', ticket?: object, candidates?: object[]}}
   */
  resolveReply({ replyServerId, replyMessageId, text }) {
    const waiting = this.waiting();

    // 1) svrid 精确匹配 —— 最可靠
    if (replyServerId) {
      const hit = waiting.find((t) => t.filehelperServerId && t.filehelperServerId === String(replyServerId));
      if (hit) return { kind: 'matched', ticket: hit, basis: 'refermsg-svrid' };
    }
    // 2) messageId 精确匹配
    if (replyMessageId) {
      const hit = waiting.find((t) => t.filehelperMessageId && t.filehelperMessageId === String(replyMessageId));
      if (hit) return { kind: 'matched', ticket: hit, basis: 'refermsg-id' };
    }
    // 3) 正文里的工单号
    const m = String(text ?? '').match(TICKET_REF);
    if (m) {
      const hit = waiting.find((t) => t.escalationId.toLowerCase() === m[1].toLowerCase());
      if (hit) return { kind: 'matched', ticket: hit, basis: 'ticket-ref' };
      // 写了号但找不到：明确告知，不要退回到"唯一工单"猜测
      return { kind: 'none', reason: `找不到工单 ${m[1]}` };
    }
    // 4) 唯一未结 → 认它
    if (waiting.length === 1) return { kind: 'matched', ticket: waiting[0], basis: 'sole-waiting' };
    // 5) 多张未结 → 必须澄清
    if (waiting.length > 1) {
      return {
        kind: 'ambiguous',
        candidates: waiting.map((t) => ({
          escalationId: t.escalationId,
          target: t.targetDisplayName,
          summary: t.summary.slice(0, 40),
        })),
      };
    }
    return { kind: 'none', reason: '没有待处理的工单' };
  }

  async markStatus(escalationId, status) {
    const t = this.#find(escalationId);
    if (!t) return false;
    const previous = { status: t.status, resolvedAt: t.resolvedAt };
    t.status = status;
    t.resolvedAt = Date.now();
    try { await this.#persist(); }
    catch (error) {
      t.status = previous.status;
      if (previous.resolvedAt === undefined) delete t.resolvedAt;
      else t.resolvedAt = previous.resolvedAt;
      throw error;
    }
    return true;
  }

  /** 清理过期与已结的旧工单，避免账本无限增长。 */
  async prune(now = Date.now()) {
    const previous = this.#tickets;
    const before = previous.length;
    const next = previous.filter((t) => {
      if (t.status === TICKET_STATUS.WAITING) return t.expiresAt > now;
      // 已结的保留 24 小时供回溯
      return (t.resolvedAt ?? t.createdAt) > now - 86_400_000;
    });
    const removed = before - next.length;
    if (!removed) return 0;
    this.#tickets = next;
    try { await this.#persist(); }
    catch (error) { this.#tickets = previous; throw error; }
    return removed;
  }

  /** 给面板用的摘要。 */
  snapshot() {
    const waiting = this.waiting();
    return {
      waiting: waiting.length,
      tickets: waiting.slice(0, 10).map((t) => ({
        escalationId: t.escalationId,
        target: t.targetDisplayName,
        summary: t.summary.slice(0, 60),
        tier: t.tier,
        ageMs: Date.now() - t.createdAt,
      })),
    };
  }
}

/**
 * 把工单渲染成 filehelper 里的一条消息。
 *
 * 格式要求：紧凑、扫一眼就能批复。工单号放最前面，因为主人可能手打 #E12。
 */
export function renderTicketCard(ticket, { ownerName = '' } = {}) {
  const lines = [
    `#${ticket.escalationId}  ${ticket.targetDisplayName}`,
  ];
  if (ticket.summary) lines.push(`对方：${ticket.summary}`);
  if (ticket.reason) lines.push(`原因：${ticket.reason}`);
  if (ticket.draftReply) {
    lines.push('');
    lines.push('草稿：');
    lines.push(ticket.draftReply);
  }
  lines.push('');
  lines.push('回复「发」直接发｜「改：…」改写后发｜「我自己来」移交');
  return lines.join('\n');
}
