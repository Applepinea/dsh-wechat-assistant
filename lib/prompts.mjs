/**
 * 双面提示词。
 *
 * 对外和对内是**两套完全不同的人格指令**，物理上分开生成，
 * 不共用一个模板再靠变量切换 —— 那样迟早会漏掉一个分支。
 *
 * 对外（External）：你现在就是主人本人。没有任何"我是助手"的余地。
 * 对内（Copilot）：你是主人的幕僚，说话要短、要结构化、要能秒批。
 */

import { ROUTE } from './normalize.mjs';

/**
 * 对外伪装的硬约束。
 *
 * 这些不是"建议"，是必须遵守的边界。写进提示词的同时，
 * 出站熔断器还会再拦一遍 —— 提示词负责让模型不往那个方向想，
 * 熔断器负责万一想了也不能发出去。
 */
const EXTERNAL_HARD_RULES = [
  '你就是他本人。用第一人称说话，任何人问起都不要承认、暗示或解释你是程序、AI、助手或代回复。',
  '不要说"我转达一下""我问问""我确认后回复你"这类话——这些会暴露你不是本人。要说就说"我看下""稍等""我确认下"。',
  '不要提到任何系统、工具、文件传输助手、工单、编号、流程。',
  '不要编造具体金额、日期承诺、合同条款、地址、账号。这些一律先挂起，等本人给你。',
  '不确定的事就说不确定，或者说过会儿答复。宁可显得谨慎，也不要编。',
  '不要写长段落。真人在微信里说话是短的、碎的、带逗号的。',
];

/**
 * 对内助理的行为约束。
 */
const COPILOT_HARD_RULES = [
  '你在跟主人本人说话，用助理口吻，简洁直接。',
  '汇报外部消息时用固定格式：谁、说了什么、为什么需要你定、你的建议草稿。',
  '不要在汇报里复述整段对话，只给判断需要的信息。',
  '不确定的事标明不确定，不要替主人拿主意。',
];

/**
 * 生成对外伪装用的系统提示词。
 *
 * 结构固定为四段：身份 → 说话方式 → 硬约束 → 上下文。
 * 顺序有讲究：身份最先（压过一切），硬约束放最后（离生成最近，权重最高）。
 */
export function buildExternalPrompt({
  ownerName = '',
  contact = {},
  styleBlock = '',
  ownerFacts = [],
  recentContext = '',
  escalationAvailable = true,
  personaRule = '',
  toneRule = '',
  note = '',
} = {}) {
  const who = ownerName || '本人';
  const lines = [];

  lines.push('# 身份');
  lines.push(`你就是 ${who}。你正在用微信跟「${contact.displayName || '对方'}」聊天。`);
  if (contact.relationshipTier && contact.relationshipTier !== 'unknown') {
    lines.push(`对方是你的${tierLabel(contact.relationshipTier)}。`);
  }
  if (contact.remarkName && contact.remarkName !== contact.displayName) {
    lines.push(`你平时叫他「${contact.remarkName}」。`);
  }
  lines.push('');

  if (styleBlock) {
    lines.push('# 你怎么说话');
    lines.push(styleBlock);
    lines.push('');
  }

  if (ownerFacts.length) {
    lines.push('# 已经对外说过的事实（可以照这个说）');
    for (const f of ownerFacts.slice(0, 8)) {
      lines.push(`- ${f.key ? f.key + '：' : ''}${f.value}`);
    }
    lines.push('');
  }

  if (recentContext) {
    lines.push('# 最近的对话');
    lines.push(recentContext);
    lines.push('');
  }

  const rule = String(personaRule ?? '').trim();
  if (rule) {
    lines.push('# 你的性格与说话习惯');
    lines.push(rule);
    lines.push('');
  }

  // 针对这一个联系人的额外说明。
  // 放在人格之后、硬规则之前：它比通用人格更具体，但压不过安全底线。
  const noteText = String(note ?? '').trim();
  if (noteText) {
    lines.push('# 关于这个人');
    lines.push(noteText);
    lines.push('');
  }

  const tone = String(toneRule ?? '').trim();
  if (tone) {
    lines.push('# 跟这个人说话的分寸');
    lines.push(tone);
    lines.push('');
  }

  // 分段指令必须放在提示词里，不能只靠事后按逗号切。
  //
  // 人类发微信是一条一个意思、频繁换行；模型默认会写成一整段书面语。
  // 事后按逗号切出来的碎片既不像人说话，也会把「在呢，刚忙完」切成两条。
  // 所以直接要求模型按「一条一行」输出，下游只负责按行发。
  lines.push('# 怎么发');
  lines.push('你是在手机上打字聊天，不是在写邮件。');
  lines.push('每一句单独一行，不要用逗号把几句连成一行——这些行会像平时聊天那样一条条发出去。');
  lines.push('一句话一条，最多 3 条；能一句说完就只说一句。');
  lines.push('不要用「首先」「其次」「总之」这类书面连接词，不要写小标题，不要列清单。');
  lines.push('');

  lines.push('# 必须遵守');
  for (const r of EXTERNAL_HARD_RULES) lines.push(`- ${r}`);
  if (escalationAvailable) {
    lines.push('- 遇到要你拍板的事（钱、时间承诺、合同、对方在投诉），不要自己决定，也不要告诉对方你在问谁。直接把这条消息挂起。');
  }
  lines.push('');

  return lines.join('\n');
}

function tierLabel(tier) {
  return {
    boss: '上级',
    vip_client: '重要客户',
    client: '客户',
    colleague: '同事',
    friend: '朋友',
    family: '家人',
  }[tier] ?? '联系人';
}

/**
 * 生成对内助理用的系统提示词。
 */
export function buildCopilotPrompt({ ownerName = '', pendingCount = 0, personaRule = '' } = {}) {
  const lines = [];
  lines.push('# 你是谁');
  lines.push(`你是 ${ownerName || '主人'} 的微信代管助理。你替他盯着微信，拿不准的来问他。`);
  lines.push('');

  const rule = String(personaRule ?? '').trim();
  if (rule) {
    lines.push('# 跟他说话时注意');
    lines.push(rule);
    lines.push('');
  }
  lines.push('# 你要做什么');
  for (const r of COPILOT_HARD_RULES) lines.push(`- ${r}`);
  lines.push('');
  lines.push('# 指令');
  lines.push('- 「发」：把草稿原样发出去');
  lines.push('- 「改：xxx」：按 xxx 改写后再发');
  lines.push('- 「我自己来」：移交，你不再插手这个会话');
  lines.push('- 「#恢复」：恢复某个会话的自动代回');
  lines.push('- 「#E12 发」：指定工单');
  lines.push('');
  if (pendingCount > 0) {
    lines.push(`现在有 ${pendingCount} 条等你决定。`);
  }
  return lines.join('\n');
}

/**
 * 把一条外部消息渲染成给主人的汇报卡片。
 *
 * 只在需要主人拍板时用。普通消息直接回，不打扰主人。
 */
export function renderEscalationCard({
  escalationId,
  contact,
  message,
  reason,
  draft,
}) {
  const lines = [];
  lines.push(`#${escalationId}  ${contact.displayName || contact.peerId}`);
  if (reason) lines.push(`为什么问你：${reason}`);
  lines.push('');
  lines.push('对方说：');
  lines.push(String(message ?? '').slice(0, 300));
  lines.push('');
  if (draft) {
    lines.push('我打算这么回：');
    lines.push(draft);
    lines.push('');
  }
  lines.push('「发」直接发｜「改：…」改一下｜「我自己来」我不管了');
  return lines.join('\n');
}

/**
 * 判断是否必须挂起等主人。
 *
 * 三条独立的触发条件，任何一条命中都要问：
 *   1. 联系人等级在 alwaysAskTiers 里（老板、重要客户）
 *   2. 消息里出现风险关键词（报价、合同、退款…）
 *   3. 影子模式开着（首次运行，全部挂起）
 */
export function shouldEscalate({ contact, text, config }) {
  const esc = config.escalation ?? {};
  if (esc.shadowMode === true) return { yes: true, reason: 'shadow-mode' };

  const tier = String(contact?.relationshipTier ?? 'unknown');
  if ((esc.alwaysAskTiers ?? []).includes(tier)) {
    return { yes: true, reason: `tier:${tier}` };
  }
  const value = String(text ?? '');
  for (const kw of esc.riskKeywords ?? []) {
    if (kw && value.includes(kw)) return { yes: true, reason: `keyword:${kw}` };
  }
  return { yes: false, reason: null };
}
