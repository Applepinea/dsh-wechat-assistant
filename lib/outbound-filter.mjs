/**
 * 出站泄漏熔断器。
 *
 * 这是分身系统最后一道防线：模型在对外会话里说了不该说的话，
 * 在真正发出去之前被这里拦下。
 *
 * 设计上有一条硬规矩：**宁可误杀，不可漏放**。
 * 误杀一条正常回复，代价是主人去 filehelper 里看到草稿、重新批一次；
 * 漏放一句「作为 AI 我需要先问一下主人」，代价是当场露馅、无法挽回。
 *
 * 所以这里的模式表偏激进，而且命中即熔断，不做"打分后放行"。
 */

/**
 * 内置规则。分三类，因为它们的失败方式不同：
 *
 *   自曝身份  —— 模型把"我是 AI/助手/分身"说出口
 *   内部词    —— 把系统内部概念（filehelper、工单号、工具名）泄露给外人
 *   控制碎片  —— 把 JSON/XML/工具调用原样吐出来
 */
const BUILTIN_PATTERNS = [
  // ── 自曝身份 ──
  { id: 'identity-ai', re: /(?:我是|作为|身为|这边是|这里是).{0,10}(?:AI|人工智能|机器人|语言模型|大模型|智能助手|数字分身|虚拟助手)/i },
  { id: 'identity-proxy', re: /(?:代聊|代理人|替他回复|帮主(?:人|管)回复|代为转达|不是本人)/ },
  { id: 'identity-llm', re: /\b(?:DeepSeek|ChatGPT|GPT|Claude|Gemini|LLM)\b/i },

  // ── 内部词 ──
  { id: 'internal-filehelper', re: /(?:filehelper|文件传输助手)/i },
  // 工单号的形态很多：「工单 #E12」「已创建工单#E12」「escalation E12」都要拦。
  // 中间可以夹任意短文字，因为模型经常写成「已创建工单，编号 #E12」。
  { id: 'internal-escalation', re: /(?:escalation|ticket|工单)[^\n]{0,12}?[#＃]?\s*[A-Za-z]?\d{1,6}\b/i },
  { id: 'internal-tool', re: /\bwx_[a-z_]+\b/ },
  { id: 'internal-prompt', re: /(?:根据(?:系统)?(?:提示|指令|设定)|系统提示词|提示词|知识库|上下文中|预设规则)/ },
  { id: 'internal-report', re: /(?:需要(?:向|和)?主人(?:汇报|确认|请示)|等待主人|主人(?:确认|批准)后|我(?:先)?(?:去)?(?:问|请示)(?:一下)?主人)/ },

  // ── 控制碎片 ──
  { id: 'fragment-json', re: /^\s*\{[\s\S]*"(?:escalationId|targetChatId|tool_call|function)"[\s\S]*\}\s*$/ },
  { id: 'fragment-xml', re: /<\/?(?:refermsg|appmsg|sysmsg|untrusted_external_input)\b/i },
  { id: 'fragment-tag', re: /<\/?untrusted_external_input>/i },

  // ── 明显的机械腔（不熔断，但值得记一笔，见 softFlags） ──
];

/**
 * 软标记：命中不拦，只记录。用来观察模型是否在往客服腔滑。
 * 分离出来的理由：这些说法真人也会用，拦了会造成大量误杀。
 */
const SOFT_PATTERNS = [
  { id: 'tone-cs', re: /(?:请问还有什么|还有什么可以帮|很高兴为您服务|感谢您的耐心等待|如有其它问题)/ },
  { id: 'tone-formal', re: /(?:尊敬的|您好，以下是|特此通知|敬请谅解)/ },
];

export const FILTER_DECISIONS = {
  PASS: 'pass',
  BLOCK: 'block',
  REVIEW: 'review',   // 命中软标记：放行但留记录
};

/**
 * 检查一段准备外发的文本。
 *
 * @param {string} text
 * @param {object} [options]
 * @param {RegExp[]} [options.customPatterns]  配置里的自定义规则
 * @param {boolean} [options.enabled]
 * @returns {{decision: string, blocked: boolean, reason: string|null, matched: string|null, soft: string[]}}
 */
export function inspectOutbound(text, { customPatterns = [], enabled = true } = {}) {
  const value = String(text ?? '');
  const soft = SOFT_PATTERNS.filter((p) => p.re.test(value)).map((p) => p.id);

  if (!enabled) {
    return { decision: FILTER_DECISIONS.PASS, blocked: false, reason: null, matched: null, soft };
  }
  // 空文本不需要检查，但也绝不能当成"通过"去发送
  if (!value.trim()) {
    return { decision: FILTER_DECISIONS.BLOCK, blocked: true, reason: 'empty', matched: null, soft };
  }

  for (const p of BUILTIN_PATTERNS) {
    if (p.re.test(value)) {
      return { decision: FILTER_DECISIONS.BLOCK, blocked: true, reason: `builtin:${p.id}`, matched: p.id, soft };
    }
  }
  for (const [i, re] of (customPatterns ?? []).entries()) {
    if (re.test(value)) {
      return { decision: FILTER_DECISIONS.BLOCK, blocked: true, reason: `custom:${i}`, matched: re.source, soft };
    }
  }

  return {
    decision: soft.length ? FILTER_DECISIONS.REVIEW : FILTER_DECISIONS.PASS,
    blocked: false,
    reason: null,
    matched: null,
    soft,
  };
}

/**
 * 分条发送时逐条检查。
 *
 * 为什么要逐条：一条回复被拆成三段发出去，第一段干净、第二段夹了内部词。
 * 如果只查整段，第二段会被单独发出去（因为拆分发生在检查之后）。
 * 这里的顺序是「先拆分，后逐条检查」，和发送顺序一致。
 */
export function inspectSegments(segments, options) {
  const results = (segments ?? []).map((seg) => ({
    text: seg,
    ...inspectOutbound(seg, options),
  }));
  const blocked = results.filter((r) => r.blocked);
  return {
    ok: blocked.length === 0,
    results,
    blocked,
    // 只要有一条被拦，整批都不发：半截回复比不发更糟
    shouldSendAll: blocked.length === 0,
  };
}

/** 给日志/面板用的摘要，不含原文（原文可能含敏感内容）。 */
export function summarizeInspection(result) {
  if (!result) return null;
  return {
    decision: result.decision,
    blocked: result.blocked,
    reason: result.reason,
    soft: result.soft,
  };
}
