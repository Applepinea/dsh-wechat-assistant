/**
 * 微信消息 → 内部结构，并**判定这条消息属于哪一路**。
 *
 * 这是整个分身系统最关键的一层。判定错了，后果是露馅（对外说了不该说的）
 * 或者死循环（自己跟自己聊）。
 *
 * 判定依据不是猜的，是实测的。agent-wechat 在事件流里给 `origin` 字段：
 *
 *   | 来源         | direction | origin     |
 *   | 外部联系人   | incoming  | live       |
 *   | AI 自己发的  | outgoing  | local_send |
 *   | 主人手机手发 | outgoing  | live       |
 *
 * 所以「这条是不是我自己刚发的」不需要文本指纹、不需要预登记账本、
 * 不需要和 HTTP 响应赛跑 —— 网关已经替我们标记了。
 *
 * 但要小心：`origin` 只在**事件**里有，回查到的消息对象上没有。
 * 所以判定必须在事件阶段完成，再带着结论去取正文。
 */

import { assert, isGroupId, peerId as toPeerId } from './util.mjs';

const TEXT = 1, IMAGE = 3, VOICE = 34, VIDEO = 43, STICKER = 47, APP = 49, SYSTEM = 10000;

export const MEDIA_PLACEHOLDER = {
  [IMAGE]: '[图片]', [VOICE]: '[语音]', [VIDEO]: '[视频]',
  [STICKER]: '[表情]', [APP]: '[卡片]',
};

/** 四条路由。名字取得直白，因为它们在日志里会反复出现。 */
export const ROUTE = {
  EXTERNAL: 'external',              // 外部联系人或外部群发来的
  AI_ECHO: 'ai_echo',                // AI 自己刚发的，只归档不推理
  OWNER_TAKEOVER: 'owner_takeover',  // 主人在外部会话里亲手发的
  OWNER_COMMAND: 'owner_command',    // 主人在 filehelper 里发的指令
};

export const FILEHELPER = 'filehelper';

function isOwnerChannel(threadId, ownerChannels) {
  if (threadId === FILEHELPER) return true;
  return (ownerChannels ?? []).includes(threadId);
}

/**
 * 从**事件**判定路由。
 *
 * @param {object} event  message.committed 事件（data 里有 origin）
 * @returns {string} ROUTE.*
 */
export function classifyRoute(event, { ownerChannels = [] } = {}) {
  const data = event?.data ?? {};
  const direction = String(data.direction ?? '');
  const origin = String(data.origin ?? '');
  const threadId = String(data.threadId ?? '');

  // 我们自己发的：只归档，不推理。
  // 这条必须放在最前面 —— 一旦被误判成外部消息，就会自己回自己，无限循环。
  if (origin === 'local_send') return ROUTE.AI_ECHO;

  if (direction === 'outgoing') {
    // origin=live 的 outgoing = 主人在别的设备上亲手发的
    return isOwnerChannel(threadId, ownerChannels)
      ? ROUTE.OWNER_COMMAND
      : ROUTE.OWNER_TAKEOVER;
  }

  if (direction === 'incoming') {
    // 主人从手机发给 filehelper 的，不同网关版本可能标 incoming。
    // 只要落在主人通道上，一律当指令处理 —— 比「当成外部消息回一句」安全。
    if (isOwnerChannel(threadId, ownerChannels)) return ROUTE.OWNER_COMMAND;
    return ROUTE.EXTERNAL;
  }

  return ROUTE.EXTERNAL;
}

function extractText(message) {
  const type = Number(message?.type);
  const body = typeof message?.body === 'string' ? message.body : '';
  if (type === TEXT) return body;
  if (type === APP) {
    if (message?.quote) return body || '[卡片]';
    const link = message?.link;
    if (link?.title || link?.url) return `[链接] ${link.title ?? ''} ${link.url ?? ''}`.trim();
    return body || '[卡片]';
  }
  if (type === SYSTEM) return '';
  return MEDIA_PLACEHOLDER[type] ?? body;
}

/**
 * 消息对象 → 内部结构。
 *
 * 注意：这里**不**做路由判定（消息对象上没有 origin）。
 * route 由调用方从事件带进来；拿不到就按方向推断一个保守值。
 */
export function normalizeMessage(message, selfId, { route, ownerChannels = [] } = {}) {
  if (!message || typeof message !== 'object') return null;
  const threadId = String(message.threadId ?? message.peerId ?? '');
  if (!threadId) return null;
  if (Number(message.type) === SYSTEM) return null;

  const senderId = String(message.senderId ?? '');
  if (!senderId) return null;

  const kind = isGroupId(threadId) ? 'group' : 'private';
  const peerIdValue = kind === 'group' ? threadId : senderId;

  try { toPeerId(peerIdValue); } catch { return null; }

  const messageId = String(message.id ?? '');
  if (!messageId) return null;

  const resolvedRoute = route ?? (
    String(message.direction ?? '') === 'outgoing'
      ? (isOwnerChannel(threadId, ownerChannels) ? ROUTE.OWNER_COMMAND : ROUTE.OWNER_TAKEOVER)
      : ROUTE.EXTERNAL
  );

  const createdAt = String(message.createdAt ?? '');
  const ts = createdAt ? Math.floor(new Date(createdAt).getTime() / 1000) : 0;
  const mentions = message.mentions ?? {};
  const quote = message.quote ?? null;

  return {
    selfId,
    route: resolvedRoute,
    kind,
    peerId: peerIdValue,
    threadId,
    senderId,
    messageId,
    serverId: String(message.serverId ?? ''),
    messageSeq: '',
    nickname: String(message.senderName ?? senderId).slice(0, 80),
    time: ts > 0 ? ts : Math.floor(Date.now() / 1000),
    direction: String(message.direction ?? ''),
    // 保留 origin 原值供诊断。
    // 历史消息（/threads/{id}/messages）没有这个字段，所以可能是空串 ——
    // 空串本身就是有用信息：它说明判定退回成了「按方向推断」。
    origin: String(message.origin ?? ''),
    text: extractText(message),
    mentioned: mentions.self === true || mentions.all === true,
    mentionAll: mentions.all === true,
    replyId: quote ? String(quote.messageId ?? '') : '',
    replyServerId: quote ? String(quote.serverId ?? '') : '',
    isFilehelper: threadId === FILEHELPER,
    raw: {
      type: Number(message.type),
      appMessageType: message.appMessageType ?? null,
      link: message.link ?? null,
    },
  };
}

/** 出站归档记录。 */
export function outboundRecord({ selfId, route, kind, peerId, messageId, serverId, text }) {
  return {
    selfId, route, kind, peerId,
    threadId: peerId,
    senderId: selfId,
    nickname: 'AI 助手',
    messageId: String(messageId),
    serverId: String(serverId ?? ''),
    messageSeq: '',
    direction: 'out',
    time: Math.floor(Date.now() / 1000),
    receivedAt: Date.now(),
    text: String(text ?? ''),
  };
}

export function conversationKey(kind, peerIdValue) {
  assert(kind === 'private' || kind === 'group', 'kind 必须是 private 或 group');
  return `${kind}:${peerIdValue}`;
}
