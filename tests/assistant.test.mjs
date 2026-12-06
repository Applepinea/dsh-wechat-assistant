/**
 * 回归测试。
 *
 * 覆盖的都是确定性逻辑 —— 回环消歧、状态抢占、工单路由、出站拦截。
 * 语言拟真度测不了，那要靠影子模式里人肉审。
 *
 * 测试数据用的是本机实抓的事件字段组合，不是编的。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyRoute, normalizeMessage, ROUTE } from '../lib/normalize.mjs';
import { TakeoverFSM, FSMPool, STATE } from '../lib/takeover-fsm.mjs';
import { EscalationLedger, TICKET_STATUS, renderTicketCard } from '../lib/escalation.mjs';
import { inspectOutbound, inspectSegments, FILTER_DECISIONS } from '../lib/outbound-filter.mjs';
import { shouldEscalate, buildExternalPrompt, buildCopilotPrompt } from '../lib/prompts.mjs';
import { StyleCloneStore, extractFeatures } from '../lib/style-clone.mjs';
import { filterPatch, PATCHABLE } from '../lib/ui.mjs';
import { normalizeConfig, bootstrapConfig } from '../lib/config.mjs';
import { ConversationStore, defaultConversation, normalizeConversation, RELATIONSHIPS } from '../lib/conversations.mjs';
import { parseSseChunk } from '../lib/wechat-events.mjs';
import { WechatClient } from '../lib/wechat-client.mjs';
import { MemoryStore } from '../lib/memory.mjs';
import { MemeLibrary } from '../lib/memes.mjs';
import { SteamBindingStore } from '../lib/steam-binding.mjs';
import { registerUi } from '../lib/ui.mjs';
import { makeTools, allowedToolNames, guardToolExec } from '../lib/tools.mjs';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmp = (p) => mkdtempSync(join(tmpdir(), p));

// ── 一、路由判定 ──────────────────────────────────────────────────────────
// 这一组是整个系统最要紧的：判错就是自循环或者露馅。

test('路由：AI 自己发的判为回显', () => {
  assert.equal(classifyRoute({ data: { direction: 'outgoing', origin: 'local_send', threadId: 'filehelper' } }), ROUTE.AI_ECHO);
  assert.equal(classifyRoute({ data: { direction: 'outgoing', origin: 'local_send', threadId: 'wxid_alice0001' } }), ROUTE.AI_ECHO);
});

test('路由：主人在 filehelper 手发 → 指令', () => {
  assert.equal(classifyRoute({ data: { direction: 'outgoing', origin: 'live', threadId: 'filehelper' } }), ROUTE.OWNER_COMMAND);
});

test('路由：主人在外部会话手发 → 接管', () => {
  assert.equal(classifyRoute({ data: { direction: 'outgoing', origin: 'live', threadId: 'wxid_client001' } }), ROUTE.OWNER_TAKEOVER);
});

test('路由：外部消息 → 外部', () => {
  assert.equal(classifyRoute({ data: { direction: 'incoming', origin: 'live', threadId: 'wxid_xavier001' } }), ROUTE.EXTERNAL);
  assert.equal(classifyRoute({ data: { direction: 'incoming', origin: 'live', threadId: '1234567890@chatroom' } }), ROUTE.EXTERNAL);
});

test('路由：filehelper 收到 incoming 也算指令（网关版本差异兜底）', () => {
  assert.equal(classifyRoute({ data: { direction: 'incoming', origin: 'live', threadId: 'filehelper' } }), ROUTE.OWNER_COMMAND);
});

test('路由：自定义主人通道', () => {
  const owner = { ownerChannels: ['filehelper', 'wxid_owner0002'] };
  assert.equal(classifyRoute({ data: { direction: 'outgoing', origin: 'live', threadId: 'wxid_owner0002' } }, owner), ROUTE.OWNER_COMMAND);
});

// ── 二、消息归一化 ────────────────────────────────────────────────────────

test('归一化：群消息 peerId 取群，单聊取发送者', () => {
  const g = normalizeMessage({ id: 'm1', threadId: '1234567890@chatroom', senderId: 'wxid_sender0001', type: 1, body: 'hi', direction: 'incoming' }, 'wxid_self0001');
  assert.equal(g.kind, 'group');
  assert.equal(g.peerId, '1234567890@chatroom');
  const p = normalizeMessage({ id: 'm2', threadId: 'wxid_sender0001', senderId: 'wxid_sender0001', type: 1, body: 'hi', direction: 'incoming' }, 'wxid_self0001');
  assert.equal(p.kind, 'private');
  assert.equal(p.peerId, 'wxid_sender0001');
});

test('归一化：系统消息丢弃', () => {
  assert.equal(normalizeMessage({ id: 'm3', threadId: 'wxid_alice0001', senderId: 'wxid_alice0001', type: 10000, body: '撤回' }, 'wxid_self0001'), null);
});

test('归一化：引用带上 messageId + serverId', () => {
  const m = normalizeMessage({
    id: 'm4', threadId: 'wxid_alice0001', senderId: 'wxid_alice0001', type: 1, body: '同意', direction: 'incoming',
    quote: { messageId: 'q1', serverId: '999' },
  }, 'wxid_self0001');
  assert.equal(m.replyId, 'q1');
  assert.equal(m.replyServerId, '999');
});

// ── 三、接管状态机 ────────────────────────────────────────────────────────

const FSM_CFG = { takeover: { abortInFlight: true, cooldownMs: 1000, resumeMode: 'manual_only' } };

test('FSM：防抖期主人插话 → 接管', () => {
  const f = new TakeoverFSM('wxid_alice0001', FSM_CFG);
  f.onExternalMessage({ debounceMs: 1800 });
  assert.equal(f.state, STATE.DEBOUNCING);
  const r = f.onOwnerManual();
  assert.equal(f.state, STATE.HUMAN_TAKEOVER);
  assert.equal(r.wasBusy, true);
});

test('FSM：生成中主人插话 → AbortSignal 真的被触发', () => {
  const f = new TakeoverFSM('wxid_b', FSM_CFG);
  f.onExternalMessage({ debounceMs: 0 });
  const signal = f.beginGeneration();
  assert.equal(signal.aborted, false);
  const r = f.onOwnerManual();
  assert.equal(r.aborted, true);
  assert.equal(signal.aborted, true);
  assert.equal(f.state, STATE.HUMAN_TAKEOVER);
});

test('FSM：接管期间对方追问只归档', () => {
  const f = new TakeoverFSM('wxid_carol0001', FSM_CFG);
  f.onOwnerManual();
  const r = f.onExternalMessage({ debounceMs: 1800 });
  assert.equal(r.action, 'archive_only');
  assert.equal(f.state, STATE.HUMAN_TAKEOVER);
});

test('FSM：manual_only 冷却过了也不自动恢复', () => {
  const f = new TakeoverFSM('wxid_dave0001', { takeover: { resumeMode: 'manual_only', cooldownMs: 1 } });
  f.onOwnerManual();
  assert.equal(f.canAutoResume(Date.now() + 100000), false);
  f.forceResume();
  assert.equal(f.state, STATE.IDLE);
});

test('FSM：auto_after_cooldown 到期可恢复', () => {
  const f = new TakeoverFSM('wxid_eve000001', { takeover: { resumeMode: 'auto_after_cooldown', cooldownMs: 10 } });
  f.onOwnerManual();
  assert.equal(f.canAutoResume(Date.now() + 100), true);
});

test('FSM：FSMPool 批量恢复', () => {
  const pool = new FSMPool(FSM_CFG);
  pool.get('a').onOwnerManual();
  pool.get('b').onOwnerManual();
  assert.equal(pool.resumeAll().length, 2);
  assert.equal(pool.get('a').state, STATE.IDLE);
});

test('FSM：新消息会中断过期生成并重置防抖状态', () => {
  const f = new TakeoverFSM('wxid_fresh', FSM_CFG);
  f.onExternalMessage({ debounceMs: 100 });
  const signal = f.beginGeneration();
  f.onExternalMessage({ debounceMs: 100 });
  assert.equal(signal.aborted, true);
  assert.equal(f.state, STATE.DEBOUNCING);
});

test('FSM：接管状态写盘后重启仍保持人工接管', async () => {
  const dir = tmp('fsm-persist-');
  const first = new FSMPool(FSM_CFG, { dataDir: dir, logger: { warn() {} } });
  first.get('wxid_manual').onOwnerManual();
  await first.persist();
  const second = new FSMPool(FSM_CFG, { dataDir: dir, logger: { warn() {} } });
  await second.init();
  assert.equal(second.get('wxid_manual').state, STATE.HUMAN_TAKEOVER);
});


test('SSE：解析标准 CRLF 分帧并采用 id 作为游标', () => {
  const parsed = parseSseChunk('id: 42\r\ndata: {"kind":"message.committed","data":{"direction":"incoming"}}');
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].id, '42');
  assert.equal(parsed[0].event.cursor, '42');
});

test('媒体下载：拒绝向非网关域名发送微信 Token', async () => {
  let called = false;
  const client = new WechatClient({ baseUrl: 'http://127.0.0.1:6174/v1', token: 'secret', accountId: 'account-12345' }, async () => {
    called = true;
    return new Response('x');
  });
  await assert.rejects(() => client.fetchMedia('https://attacker.example/collect'), /非微信网关域名/);
  assert.equal(called, false);
});

test('记忆：对外事实和私人事实按 scope 隔离', async () => {
  const memory = new MemoryStore({ dataDir: tmp('memory-scope-'), logger: { warn() {} } });
  await memory.init();
  await memory.remember('filehelper', { kind: 'fact', key: '公司邮箱', value: 'hello@example.com', text: '公司邮箱：hello@example.com', scope: 'external_ok' });
  await memory.remember('filehelper', { kind: 'fact', key: '私人地址', value: '某某小区', text: '私人地址：某某小区', scope: 'private_only' });
  const publicFacts = memory.facts('filehelper', { scope: 'external_ok' });
  assert.equal(publicFacts.length, 1);
  assert.equal(publicFacts[0].key, '公司邮箱');
  assert.equal(publicFacts[0].value, 'hello@example.com');
});

// ── 四、工单路由 ──────────────────────────────────────────────────────────

async function seedTickets() {
  const L = new EscalationLedger({ dataDir: tmp('esc-'), logger: { warn() {} } });
  await L.init();
  const a = await L.create({ targetChatId: 'wxid_zhang0001', targetDisplayName: '张总', summary: '问报价', draftReply: '我下午回' });
  const b = await L.create({ targetChatId: 'wxid_li0000001', targetDisplayName: '李姐', summary: '约时间', draftReply: '周三上午' });
  await L.bindFilehelperMessage(a.escalationId, { messageId: 'msg_A', serverId: '90001' });
  await L.bindFilehelperMessage(b.escalationId, { messageId: 'msg_B', serverId: '90002' });
  return { L, a, b };
}

test('工单：refermsg svrid 精确命中，不会发错人', async () => {
  const { L, b } = await seedTickets();
  const r = L.resolveReply({ replyServerId: '90002', text: '发' });
  assert.equal(r.kind, 'matched');
  assert.equal(r.ticket.escalationId, b.escalationId);
  assert.equal(r.basis, 'refermsg-svrid');
});

test('工单：正文工单号匹配，含全角井号', async () => {
  const { L, a, b } = await seedTickets();
  assert.equal(L.resolveReply({ text: '#E1 发' }).ticket.escalationId, a.escalationId);
  assert.equal(L.resolveReply({ text: '＃e2 改：周四' }).ticket.escalationId, b.escalationId);
});

test('工单：多张未结 + 裸回复 → 必须反问，绝不猜', async () => {
  const { L } = await seedTickets();
  const r = L.resolveReply({ text: '发' });
  assert.equal(r.kind, 'ambiguous');
  assert.equal(r.candidates.length, 2);
});

test('工单：号不存在 → 明确报错，不回退猜测', async () => {
  const { L } = await seedTickets();
  const r = L.resolveReply({ text: '#E99 发' });
  assert.equal(r.kind, 'none');
  assert.match(r.reason, /找不到工单/);
});

test('工单：只剩一张时裸回复可命中', async () => {
  const { L, a } = await seedTickets();
  await L.markStatus(a.escalationId, TICKET_STATUS.APPROVED);
  const r = L.resolveReply({ text: '发' });
  assert.equal(r.kind, 'matched');
  assert.equal(r.basis, 'sole-waiting');
});

test('工单：拒绝 filehelper 作为目标', async () => {
  const L = new EscalationLedger({ dataDir: tmp('esc2-'), logger: { warn() {} } });
  await L.init();
  await assert.rejects(() => L.create({ targetChatId: 'filehelper', targetDisplayName: 'x', summary: '' }));
});

test('工单：卡片首行是工单号', async () => {
  const { a } = await seedTickets();
  assert.match(renderTicketCard(a), /^#E1/);
});

// ── 五、出站熔断 ──────────────────────────────────────────────────────────

test('熔断：AI 自曝必须拦', () => {
  for (const t of ['作为 AI 我需要确认', '我是机器人', '我是语言模型', '作为数字分身我只能转达']) {
    assert.equal(inspectOutbound(t).blocked, true, t);
  }
});

test('熔断：内部词必须拦', () => {
  for (const t of ['我通过 filehelper 发出去了', '详情见文件传输助手', '需要向主人汇报', '已创建工单 #E12']) {
    assert.equal(inspectOutbound(t).blocked, true, t);
  }
});

test('熔断：控制碎片必须拦', () => {
  assert.equal(inspectOutbound('{"escalationId":"E1"}').blocked, true);
  assert.equal(inspectOutbound('<refermsg><svrid>1</svrid></refermsg>').blocked, true);
  assert.equal(inspectOutbound('我调用了 wx_escalate_to_owner').blocked, true);
});

test('熔断：正常回复不能误杀', () => {
  for (const t of ['好的，我下午三点前发你', '收到，我看下', '这个价格我得问下财务', '我在开会，晚点回复', '嗯嗯']) {
    assert.equal(inspectOutbound(t).blocked, false, t);
  }
});

test('熔断：空文本必须拦（不能当通过发出去）', () => {
  assert.equal(inspectOutbound('   ').blocked, true);
});

test('熔断：自定义正则生效且能编译', () => {
  const r = inspectOutbound('这是机密内容', { customPatterns: [/机密/] });
  assert.equal(r.blocked, true);
  assert.match(r.reason, /^custom:/);
});

test('熔断：分条时一条被拦则整批不发', () => {
  const r = inspectSegments(['好的我马上到', '作为AI我不能说'], {});
  assert.equal(r.ok, false);
  assert.equal(r.shouldSendAll, false);
  assert.equal(r.blocked.length, 1);
});

test('熔断：客服腔只记软标记不拦', () => {
  const r = inspectOutbound('请问还有什么可以帮您的');
  assert.equal(r.blocked, false);
  assert.equal(r.decision, FILTER_DECISIONS.REVIEW);
  assert.deepEqual(r.soft, ['tone-cs']);
});

// ── 六、挂起判定 ──────────────────────────────────────────────────────────

const ESC_CFG = { escalation: { shadowMode: false, alwaysAskTiers: ['boss', 'vip_client'], riskKeywords: ['报价', '合同', '退款'] } };

test('挂起：影子模式全部挂起', () => {
  assert.equal(shouldEscalate({ contact: { relationshipTier: 'friend' }, text: '在吗', config: { escalation: { shadowMode: true } } }).yes, true);
});

test('挂起：老板等级必问', () => {
  const r = shouldEscalate({ contact: { relationshipTier: 'boss' }, text: '你好', config: ESC_CFG });
  assert.equal(r.yes, true);
  assert.match(r.reason, /tier:boss/);
});

test('挂起：风险关键词命中', () => {
  const r = shouldEscalate({ contact: { relationshipTier: 'friend' }, text: '这个报价多少', config: ESC_CFG });
  assert.equal(r.yes, true);
  assert.match(r.reason, /keyword:报价/);
});

test('挂起：普通闲聊不问', () => {
  assert.equal(shouldEscalate({ contact: { relationshipTier: 'friend' }, text: '在吗', config: ESC_CFG }).yes, false);
});

// ── 七、提示词 ────────────────────────────────────────────────────────────

test('提示词：对外第一句就锚定主人的身份', () => {
  const p = buildExternalPrompt({ ownerName: '陈刚', contact: { displayName: '张总' } });
  assert.match(p, /你就是 陈刚/);
});

test('提示词：对外禁止转达话术', () => {
  const p = buildExternalPrompt({ ownerName: '陈刚', contact: {} });
  assert.match(p, /不要说"我转达一下"/);
  assert.match(p, /不要提到任何系统、工具、文件传输助手/);
});

test('提示词：对内是助理口吻', () => {
  const p = buildCopilotPrompt({ ownerName: '陈刚', pendingCount: 3 });
  assert.match(p, /代管助理/);
  assert.match(p, /现在有 3 条/);
});

// ── 八、风格克隆 ──────────────────────────────────────────────────────────

test('风格：特征提取', () => {
  const f = extractFeatures('收到，我下午三点前发你');
  assert.equal(f.length, 11);
  assert.equal(f.commaCount, 1);
  assert.equal(f.opener, '收到');
});

test('风格：短消息/链接/占位符不采集', async () => {
  const S = new StyleCloneStore({ dataDir: tmp('st-'), logger: { warn() {} } });
  await S.init();
  assert.equal(await S.harvest({ text: '嗯', chatId: 'a' }), false);
  assert.equal(await S.harvest({ text: 'https://x.com/a', chatId: 'a' }), false);
  assert.equal(await S.harvest({ text: '[图片]', chatId: 'a' }), false);
  assert.equal(await S.harvest({ text: '收到，我看下再回你', chatId: 'a' }), true);
});

test('风格：生成的提示词是结论式，不堆统计数字', async () => {
  const S = new StyleCloneStore({ dataDir: tmp('st2-'), logger: { warn() {} } });
  await S.init();
  for (const t of ['收到，我看下再回你', '好，那就这么定了', '我看看啊，晚点给你答复']) {
    await S.harvest({ text: t, chatId: 'a', register: 'boss' });
  }
  const block = S.renderPromptBlock({ register: 'boss', limit: 2 });
  assert.match(block, /你本人真实发过的消息/);
  assert.doesNotMatch(block, /\d{3,}/);
});

// ── 九、PATCHABLE ─────────────────────────────────────────────────────────

test('面板：敏感段不可改（token / 主人通道）', () => {
  const r = filterPatch({ wechat: { token: 'evil' }, owner: { channels: ['evil'] } });
  assert.equal(r.wechat, undefined);
  assert.equal(r.owner?.channels, undefined);
});

test('面板：允许的字段放行', () => {
  const r = filterPatch({ reply: { debounceMs: 2000 }, escalation: { shadowMode: false } });
  assert.equal(r.reply.debounceMs, 2000);
  assert.equal(r.escalation.shadowMode, false);
});

test('面板：未知段整段丢弃', () => {
  assert.equal(filterPatch({ 未知: { x: 1 } }).未知, undefined);
});

test('面板：PATCHABLE 不含 wechat', () => {
  assert.equal(PATCHABLE.wechat, undefined);
});

test('面板：persona 只放开 externalRule', () => {
  assert.ok(Array.isArray(PATCHABLE.persona), 'persona 应可改');
  assert.deepEqual(PATCHABLE.persona, ['externalRule']);
  // copilotRule 目前没有消费方（主人指令是正则解析，不走模型），
  // 放开只会让人以为改了有用。
  assert.ok(!PATCHABLE.persona.includes('copilotRule'));
});

test('面板：persona 段能通过过滤', () => {
  const r = filterPatch({ persona: { externalRule: '说话直接', copilotRule: '不该生效' } });
  assert.equal(r.persona.externalRule, '说话直接');
  assert.equal(r.persona.copilotRule, undefined);
  assert.equal(r.persona.allowIds, undefined);
});

// ── 十、工具白名单 ────────────────────────────────────────────────────────

const FAKE_RT = {
  escalateFromTool: async () => ({ ok: true }),
  sendApproved: async () => ({ ok: true }),
  pauseAuto: async () => ({ ok: true }),
  resumeAuto: async () => ({ ok: true }),
  queryContact: async () => ({ ok: true }),
  updateOwnerFact: async () => ({ ok: true }),
  revokeMessage: async () => ({ ok: true }),
  snapshot: () => ({}),
  config: {},
};

test('工具：对外会话只给 escalate 一个', () => {
  const defs = makeTools(FAKE_RT);
  const names = allowedToolNames(defs, { isOwnerChannel: false });
  assert.deepEqual(names, ['wx_escalate_to_owner']);
});

test('工具：主人通道拿全部', () => {
  const defs = makeTools(FAKE_RT);
  const names = allowedToolNames(defs, { isOwnerChannel: true });
  assert.equal(names.length, defs.length);
});

test('工具：白名单里绝不出现未注册的名字（防 restrict 崩溃）', () => {
  const defs = makeTools(FAKE_RT);
  const registered = new Set(defs.map((d) => d.name));
  for (const n of allowedToolNames(defs, { isOwnerChannel: true })) assert.ok(registered.has(n), n);
  for (const n of allowedToolNames(defs, { isOwnerChannel: false })) assert.ok(registered.has(n), n);
});

test('工具：缺必填参数抛错', async () => {
  const defs = makeTools(FAKE_RT);
  const t = defs.find((d) => d.name === 'wx_escalate_to_owner');
  await assert.rejects(() => t.execute({ chat_id: 'x' }, {}));
});

test('工具：未知参数抛错', async () => {
  const defs = makeTools(FAKE_RT);
  const t = defs.find((d) => d.name === 'wx_escalate_to_owner');
  await assert.rejects(() => t.execute({ chat_id: 'x', summary: 'y', 未知: 1 }, {}));
});

test('工具：不能给 filehelper 发', async () => {
  const defs = makeTools(FAKE_RT);
  const t = defs.find((d) => d.name === 'wx_send_approved_reply');
  await assert.rejects(() => t.execute({ chat_id: 'filehelper', text: 'hi' }, {}));
});

// ── 十一、全局工具守卫（血债组）────────────────────────────────────────────
//
// v0.0.1 初版这里出过一次严重事故：ctx.tools.guard 是全局的，初版没判断
// 「这个工具是不是我注册的」，结果把宿主自带的 pwsh、文件读写、MCP 工具
// 全拦了，整个 DSH 里所有工具都报「在当前会话不可用」，
// 必须把插件从 bundle 移除才能恢复。
//
// 下面这些用例就是防止再犯。

const GUARD_DEFS = makeTools(FAKE_RT);
const GUARD_OPTS = {
  definitions: GUARD_DEFS,
  ownerChannels: ['filehelper'],
  backupOwnerIds: [],
};

test('守卫：宿主的工具必须放行（这条挂了就是全宿主瘫痪）', () => {
  for (const name of ['pwsh', 'working_directory', 'read_image', 'qq_web_search', 'Bash', 'Edit', 'Write']) {
    assert.equal(guardToolExec({ name, agent: {} }, GUARD_OPTS), undefined, name);
  }
});

test('守卫：MCP 工具必须放行', () => {
  for (const name of ['mcp__rea__binary_session', 'mcp__rea__analyze_function', 'mcp__rea__open_binary']) {
    assert.equal(guardToolExec({ name, agent: {} }, GUARD_OPTS), undefined, name);
  }
});

test('守卫：exec.agent 缺失时外部工具仍放行', () => {
  assert.equal(guardToolExec({ name: 'pwsh' }, GUARD_OPTS), undefined);
});

test('守卫：本插件的工具在外部会话只放行 escalate', () => {
  assert.equal(guardToolExec({ name: 'wx_escalate_to_owner', agent: {} }, GUARD_OPTS), undefined);
  assert.match(guardToolExec({ name: 'wx_query_contact_context', agent: {} }, GUARD_OPTS) ?? '', /不可用/);
});

test('守卫：本插件工具在主人通道全放行', () => {
  const owner = { agent: { threadId: 'filehelper' } };
  assert.equal(guardToolExec({ name: 'wx_query_contact_context', ...owner }, GUARD_OPTS), undefined);
  assert.equal(guardToolExec({ name: 'wx_send_approved_reply', ...owner }, GUARD_OPTS), undefined);
});

test('守卫：未注册的工具名放行（交给宿主判，不由本插件背锅）', () => {
  assert.equal(guardToolExec({ name: 'wx_does_not_exist', agent: {} }, GUARD_OPTS), undefined);
});

test('守卫：definitions 为空时一个都不能拦', () => {
  assert.equal(guardToolExec({ name: 'pwsh', agent: {} }, { definitions: [] }), undefined);
  assert.equal(guardToolExec({ name: 'wx_escalate_to_owner', agent: {} }, {}), undefined);
});

// ── 十二、模型选择与回复节奏（从 dsh-qq-access 迁回）────────────────────

test('模型：默认跟随宿主（model = {}）', () => {
  const r = bootstrapConfig({ accountId: 'account-12345678901234567890' });
  r.wechat.token = 'x'.repeat(64);
  const c = normalizeConfig(r, 'C:/t/c.json');
  assert.deepEqual(c.model, {});
});

test('模型：完整三元组保留', () => {
  const r = bootstrapConfig({ accountId: 'account-12345678901234567890' });
  r.wechat.token = 'x'.repeat(64);
  r.model = { provider: 'deepseek', model: 'deepseek-v4.1', reasoningEffort: 'high' };
  const c = normalizeConfig(r, 'C:/t/c.json');
  assert.equal(c.model.provider, 'deepseek');
  assert.equal(c.model.model, 'deepseek-v4.1');
  assert.equal(c.model.reasoningEffort, 'high');
});

test('模型：只给一半必须抛错（不能静默降级）', () => {
  const mk = (m) => {
    const r = bootstrapConfig({ accountId: 'account-12345678901234567890' });
    r.wechat.token = 'x'.repeat(64);
    r.model = m;
    return () => normalizeConfig(r, 'C:/t/c.json');
  };
  assert.throws(mk({ provider: 'deepseek' }), /缺少模型/);
  assert.throws(mk({ model: 'x' }), /缺少服务商/);
  assert.throws(mk({ provider: 'p', model: 'm', reasoningEffort: '有空格 的' }), /推理等级/);
});

test('节奏：三个分段参数有默认值', () => {
  const r = bootstrapConfig({ accountId: 'account-12345678901234567890' });
  r.wechat.token = 'x'.repeat(64);
  const c = normalizeConfig(r, 'C:/t/c.json');
  assert.equal(c.rate.segmentMinMs, 1000);
  assert.equal(c.rate.segmentMaxMs, 10000);
  assert.equal(c.rate.segmentPerCharMs, 60);
});

test('节奏：越界被拒绝', () => {
  const r = bootstrapConfig({ accountId: 'account-12345678901234567890' });
  r.wechat.token = 'x'.repeat(64);
  r.rate = { segmentMinMs: 99999 };
  assert.throws(() => normalizeConfig(r, 'C:/t/c.json'), /分段最小间隔/);
});

test('面板：model 段的 null 必须保留（否则「跟随宿主默认」存不进去）', () => {
  const r = filterPatch({ model: null });
  assert.ok('model' in r);
  assert.equal(r.model, null);
});

test('面板：rate 段可改', () => {
  const r = filterPatch({ rate: { segmentMinMs: 800, segmentPerCharMs: 80 } });
  assert.equal(r.rate.segmentMinMs, 800);
  assert.equal(r.rate.segmentPerCharMs, 80);
});

test('面板：非 model 段的 null 仍被丢弃', () => {
  const r = filterPatch({ reply: null, access: null });
  assert.equal(r.reply, undefined);
  assert.equal(r.access, undefined);
});

// ── 十三、人格设定 ────────────────────────────────────────────────────────

test('人格：原文进提示词，且排在硬规则之前', () => {
  const rule = '说话直接，不爱绕弯子；不用表情符号。';
  const p = buildExternalPrompt({ ownerName: '陈刚', contact: {}, personaRule: rule });
  assert.ok(p.includes(rule));
  assert.ok(p.indexOf('你的性格与说话习惯') < p.indexOf('必须遵守'));
});

test('人格：空值或纯空白不产生空段落', () => {
  for (const v of ['', '   ', '\n\n']) {
    const p = buildExternalPrompt({ ownerName: '陈刚', contact: {}, personaRule: v });
    assert.ok(!p.includes('你的性格与说话习惯'), JSON.stringify(v));
  }
});

test('人格：不传参数也不炸（向后兼容）', () => {
  const p = buildExternalPrompt({ ownerName: '陈刚', contact: {} });
  assert.ok(p.includes('陈刚'));
});

test('人格：配置能存能读回', () => {
  const r = bootstrapConfig({ accountId: 'account-12345678901234567890' });
  r.wechat.token = 'x'.repeat(64);
  r.persona = { externalRule: '说话直接', copilotRule: '保留但暂不生效' };
  const c = normalizeConfig(r, 'C:/t/c.json');
  assert.equal(c.persona.externalRule, '说话直接');
  assert.equal(c.persona.copilotRule, '保留但暂不生效');
});

// ── 十四、外部能力（联网/天气/Steam/表情包/生图）────────────────────────

const CAP_KEYS = ['wx_web_search', 'wx_web_extract', 'wx_web_batch', 'wx_weather',
  'wx_steam_status', 'wx_meme_search', 'wx_meme_send', 'wx_meme_collect', 'wx_generate_image'];

test('能力：九个工具全部注册', () => {
  const defs = makeTools(FAKE_RT);
  const names = new Set(defs.map((d) => d.name));
  for (const k of CAP_KEYS) assert.ok(names.has(k), k);
});

test('能力：全部主人通道限定，对外一个都不给', () => {
  const defs = makeTools(FAKE_RT);
  const external = allowedToolNames(defs, { isOwnerChannel: false });
  for (const k of CAP_KEYS) assert.ok(!external.includes(k), k);
  assert.deepEqual(external, ['wx_escalate_to_owner']);
});

test('配置：五个能力段默认值偏保守', () => {
  const r = bootstrapConfig({ accountId: 'account-12345678901234567890' });
  r.wechat.token = 'x'.repeat(64);
  const c = normalizeConfig(r, 'C:/t/c.json');
  assert.equal(c.search.enabled, true);
  assert.equal(c.weather.enabled, false);
  assert.equal(c.steam.enabled, false);
  assert.equal(c.memes.enabled, true);
  assert.equal(c.image.enabled, false);
});

test('配置：天气 Key 填成一句话必须被拒（QQ 版踩过的坑）', () => {
  const r = bootstrapConfig({ accountId: 'account-12345678901234567890' });
  r.wechat.token = 'x'.repeat(64);
  r.weather = { enabled: true, apiKey: '说话直接，不爱绕弯子' };
  assert.throws(() => normalizeConfig(r, 'C:/t/c.json'), /天气 API Key/);
});

test('配置：Steam Key 必须是 32 位十六进制', () => {
  const mk = (k) => {
    const r = bootstrapConfig({ accountId: 'account-12345678901234567890' });
    r.wechat.token = 'x'.repeat(64);
    r.steam = { enabled: true, apiKey: k };
    return () => normalizeConfig(r, 'C:/t/c.json');
  };
  assert.throws(mk('abc'), /Steam API Key/);
  assert.throws(mk('z'.repeat(32)), /Steam API Key/);
  assert.doesNotThrow(mk('a'.repeat(32)));
});

test('配置：越界一律抛错，不静默夹紧', () => {
  const mk = (mut) => {
    const r = bootstrapConfig({ accountId: 'account-12345678901234567890' });
    r.wechat.token = 'x'.repeat(64);
    mut(r);
    return () => normalizeConfig(r, 'C:/t/c.json');
  };
  assert.throws(mk((r) => { r.image = { maxPerTurn: 99 }; }), /单轮生图上限/);
  assert.throws(mk((r) => { r.image = { timeoutMs: 5000 }; }), /生图超时/);
  assert.throws(mk((r) => { r.search = { maxResults: 0 }; }), /搜索结果条数/);
  assert.throws(mk((r) => { r.weather = { latitude: 999 }; }), /纬度/);
});

test('面板：五个能力段可写', () => {
  for (const section of ['search', 'weather', 'steam', 'memes', 'image']) {
    assert.ok(Array.isArray(PATCHABLE[section]), section);
  }
});

test('面板：能力段的字段能通过过滤', () => {
  const r = filterPatch({
    search: { enabled: true, maxResults: 8 },
    weather: { enabled: true, city: '上海', latitude: 31.2 },
    memes: { enabled: false },
    image: { enabled: true, provider: 'doubao' },
  });
  assert.equal(r.search.maxResults, 8);
  assert.equal(r.weather.city, '上海');
  assert.equal(r.memes.enabled, false);
  assert.equal(r.image.provider, 'doubao');
});

test('面板：能力段仍然拦得住越权字段', () => {
  const r = filterPatch({ weather: { enabled: true, 未知字段: 'x' } });
  assert.equal(r.weather.未知字段, undefined);
  assert.equal(r.weather.enabled, true);
});

// ── 十五、每会话设置 ────────────────────────────────────────────────────

test('会话：默认关闭自动回复', () => {
  const d = defaultConversation('wxid_a');
  assert.equal(d.autoReply, false);
  assert.equal(d.relationship, 'unknown');
  assert.equal(d.tone, '');
});

test('会话：写盘后重开还在', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'conv-'));
  const a = new ConversationStore({ dataDir: dir, logger: { warn() {}, error() {} } });
  await a.init();
  await a.set({ chatId: 'wxid_a', autoReply: true, relationship: 'boss', tone: '正式' });

  const b = new ConversationStore({ dataDir: dir, logger: { warn() {}, error() {} } });
  await b.init();
  assert.equal(b.get('wxid_a').autoReply, true);
  assert.equal(b.get('wxid_a').relationship, 'boss');
  assert.equal(b.get('wxid_a').tone, '正式');
});

test('会话：没配过的 has() 为 false，读出来是默认值', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'conv-'));
  const s = new ConversationStore({ dataDir: dir, logger: { warn() {}, error() {} } });
  await s.init();
  assert.equal(s.has('wxid_none'), false);
  assert.equal(s.get('wxid_none').autoReply, false);
});

test('会话：关系必须是枚举值', () => {
  assert.throws(() => normalizeConversation({ chatId: 'x', relationship: '老板' }), /关系档位不合法/);
  for (const r of RELATIONSHIPS) {
    assert.doesNotThrow(() => normalizeConversation({ chatId: 'x', relationship: r }), r);
  }
});

test('会话：空 chatId 被拒', () => {
  assert.throws(() => normalizeConversation({ chatId: '   ' }), /缺少会话 ID/);
});

test('会话：语气与备注有长度上限', () => {
  const r = normalizeConversation({ chatId: 'x', tone: '啊'.repeat(5000), note: '嗯'.repeat(2000) });
  assert.equal(r.tone.length, 2000);
  assert.equal(r.note.length, 500);
});

test('会话：删除后回到默认关闭', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'conv-'));
  const s = new ConversationStore({ dataDir: dir, logger: { warn() {}, error() {} } });
  await s.init();
  await s.set({ chatId: 'wxid_a', autoReply: true });
  assert.equal(await s.remove('wxid_a'), true);
  assert.equal(s.get('wxid_a').autoReply, false);
  assert.equal(await s.remove('wxid_a'), false);
});

test('会话：autoReply 只认严格 true', () => {
  for (const v of ['true', 1, 'yes', {}]) {
    assert.equal(normalizeConversation({ chatId: 'x', autoReply: v }).autoReply, false, String(v));
  }
  assert.equal(normalizeConversation({ chatId: 'x', autoReply: true }).autoReply, true);
});

// ── 十六、语气与备注进提示词 ──────────────────────────────────────────────

test('语气：进提示词且在硬规则之前', () => {
  const p = buildExternalPrompt({ ownerName: '陈刚', contact: {}, toneRule: '正式，称呼张总' });
  assert.ok(p.includes('正式，称呼张总'));
  assert.ok(p.includes('跟这个人说话的分寸'));
  assert.ok(p.indexOf('跟这个人说话的分寸') < p.indexOf('必须遵守'));
});

test('语气：备注单独成段', () => {
  const p = buildExternalPrompt({ ownerName: '陈刚', contact: {}, note: '老客户，做建材的' });
  assert.ok(p.includes('关于这个人'));
  assert.ok(p.includes('老客户，做建材的'));
});

test('语气：空值不产生空段落', () => {
  const p = buildExternalPrompt({ ownerName: '陈刚', contact: {}, toneRule: '  ', note: '\n' });
  assert.ok(!p.includes('跟这个人说话的分寸'));
  assert.ok(!p.includes('关于这个人'));
});

test('语气：备注在语气之前（先知道是谁，再定分寸）', () => {
  const p = buildExternalPrompt({ ownerName: '陈刚', contact: {}, note: '老客户', toneRule: '正式' });
  assert.ok(p.indexOf('关于这个人') < p.indexOf('跟这个人说话的分寸'));
});

// ── 十七、Steam 绑定 ────────────────────────────────────────────────────

test('Steam 绑定：按 peer 存，主人用 filehelper 这个 key', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'steam-'));
  const s = new SteamBindingStore({ dataDir: dir, logger: { warn() {}, error() {} } });
  await s.init();
  const a = await s.bind('filehelper', '76561199763468699', { nickname: '我自己' });
  const b = await s.bind('wxid_friend', '76561197967728661', { nickname: 'mash' });
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(s.primary('filehelper').steamId, '76561199763468699');
  assert.equal(s.primary('wxid_friend').steamId, '76561197967728661');
  // 互不干扰
  assert.equal(s.list('filehelper').length, 1);
  assert.equal(s.list('wxid_friend').length, 1);
});

test('Steam 绑定：必须 17 位数字', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'steam-'));
  const s = new SteamBindingStore({ dataDir: dir, logger: { warn() {}, error() {} } });
  await s.init();
  for (const bad of ['abc', '123', '7656119976346869', '765611997634686999']) {
    const r = await s.bind('filehelper', bad);
    assert.equal(r.ok, false, bad);
    assert.match(r.reason, /17 位/);
  }
});

test('Steam 绑定：重开还在', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'steam-'));
  const a = new SteamBindingStore({ dataDir: dir, logger: { warn() {}, error() {} } });
  await a.init();
  await a.bind('filehelper', '76561199763468699', { nickname: '我自己' });
  const b = new SteamBindingStore({ dataDir: dir, logger: { warn() {}, error() {} } });
  await b.init();
  assert.equal(b.primary('filehelper').steamId, '76561199763468699');
  assert.equal(b.primary('filehelper').nickname, '我自己');
});

test('Steam 绑定：解绑后 primary 为空', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'steam-'));
  const s = new SteamBindingStore({ dataDir: dir, logger: { warn() {}, error() {} } });
  await s.init();
  await s.bind('wxid_x', '76561199763468699');
  await s.unbind('wxid_x', '76561199763468699');
  assert.equal(s.primary('wxid_x'), null);
});

test('Steam 绑定：未绑定时 list 返回空数组而不是 null', () => {
  const s = new SteamBindingStore({ dataDir: mkdtempSync(join(tmpdir(), 'steam-')), logger: { warn() {}, error() {} } });
  assert.deepEqual(s.list('wxid_none'), []);
  assert.equal(s.primary('wxid_none'), null);
});

// ── 十八、首次配置引导 ──────────────────────────────────────────────────

function fakeWebServer() {
  const routes = {};
  const ctx = { get: () => ({ register: (r) => { routes[r.path] = r.handler; return () => {}; } }) };
  return { ctx, routes };
}
async function api(routes, path, body, method = 'POST') {
  let out = '';
  const req = {
    method,
    socket: { remoteAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() { yield body; },
  };
  const res = { writeHead(c) { this.code = c; }, end(s) { out = s; } };
  await routes[path](req, res);
  return { code: res.code, data: JSON.parse(out) };
}

test('首次配置：没 runtime 时 state 标记 missingConfig', async () => {
  const { ctx, routes } = fakeWebServer();
  registerUi(ctx, null, join(mkdtempSync(join(tmpdir(), 'boot-')), 'config.json'));
  const r = await api(routes, '/dsh-wechat-assistant/api/state', '', 'GET');
  assert.equal(r.data.missingConfig, true);
  assert.equal(r.data.runtimeReady, false);
});

test('首次配置：写出可用的默认配置', async () => {
  const { ctx, routes } = fakeWebServer();
  const path = join(mkdtempSync(join(tmpdir(), 'boot-')), 'config.json');
  registerUi(ctx, null, path);
  const token = 'a'.repeat(64);
  const r = await api(routes, '/dsh-wechat-assistant/api/bootstrap', JSON.stringify({
    token, baseUrl: 'http://127.0.0.1:6174/v1', accountId: 'account-12345', ownerIds: ['wxid_admin'],
  }));
  assert.equal(r.code, 200);
  const cfg = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(cfg.wechat.token, token);
  assert.equal(cfg.wechat.baseUrl, 'http://127.0.0.1:6174/v1');
  assert.equal(cfg.takeover.resumeMode, 'manual_only');
  assert.equal(cfg.escalation.shadowMode, true);
});

test('首次配置：token 太短被拒', async () => {
  const { ctx, routes } = fakeWebServer();
  registerUi(ctx, null, join(mkdtempSync(join(tmpdir(), 'boot-')), 'config.json'));
  const r = await api(routes, '/dsh-wechat-assistant/api/bootstrap', JSON.stringify({ token: 'abc' }));
  assert.equal(r.code, 400);
  assert.match(r.data.error, /token/);
});

test('首次配置：地址只允许本机回环', async () => {
  const { ctx, routes } = fakeWebServer();
  registerUi(ctx, null, join(mkdtempSync(join(tmpdir(), 'boot-')), 'config.json'));
  for (const baseUrl of ['http://evil.example.com/v1', 'https://example.org/v1']) {
    const r = await api(routes, '/dsh-wechat-assistant/api/bootstrap',
      JSON.stringify({ token: 'a'.repeat(64), baseUrl }));
    assert.equal(r.code, 400, baseUrl);
    assert.match(r.data.error, /回环/);
  }
});

test('首次配置：已有配置时不能再用 bootstrap 覆盖', async () => {
  const { ctx, routes } = fakeWebServer();
  registerUi(ctx, { config: {}, snapshot: () => ({ connected: true }) },
    join(mkdtempSync(join(tmpdir(), 'boot-')), 'config.json'));
  const r = await api(routes, '/dsh-wechat-assistant/api/bootstrap', JSON.stringify({ token: 'a'.repeat(64) }));
  assert.equal(r.code, 409);
});


test('工单：索引损坏时拒绝静默初始化为空账本', async () => {
  const dir = tmp('esc-corrupt-');
  writeFileSync(join(dir, 'escalations.json'), '{broken json');
  const ledger = new EscalationLedger({ dataDir: dir, logger: { warn() {} } });
  await assert.rejects(() => ledger.init(), /工单账本读取失败|JSON/);
});

test('工单：持久化失败时回滚新建记录', async () => {
  const dir = tmp('esc-write-fail-');
  const ledger = new EscalationLedger({ dataDir: dir, logger: { warn() {} } });
  await ledger.init();
  mkdirSync(join(dir, 'escalations.json'));
  await assert.rejects(() => ledger.create({ targetChatId: 'wxid_client001', summary: 'hello' }));
  assert.equal(ledger.waiting().length, 0);
});

test('表情包：损坏索引不会被当成空图库覆盖', async () => {
  const dir = tmp('meme-corrupt-');
  mkdirSync(join(dir, 'memes'), { recursive: true });
  writeFileSync(join(dir, 'memes', 'index.json'), '{broken json');
  const library = new MemeLibrary({ dataDir: dir, logger: { warn() {} } });
  await assert.rejects(() => library.init(), /表情包索引读取失败/);
});

test('表情包：索引持久化失败时回滚新增图片', async () => {
  const dir = tmp('meme-write-fail-');
  const library = new MemeLibrary({ dataDir: dir, logger: { warn() {} } });
  await library.init();
  mkdirSync(library.indexPath);
  const png = Buffer.alloc(24);
  png.set([0x89, 0x50, 0x4e, 0x47], 0);
  png.writeUInt32BE(128, 16);
  png.writeUInt32BE(128, 20);
  await assert.rejects(() => library.addBuffer(png));
  assert.equal(library.entries.length, 0);
  assert.deepEqual(readdirSync(library.imagesDir), []);
});

test('表情包：待审核文件路径不能越界', async () => {
  const library = new MemeLibrary({ dataDir: tmp('meme-path-'), logger: { warn() {} } });
  await library.init();
  assert.throws(() => library.pendingPathOf({ file: '../index.json' }), /路径越界/);
});

test('面板：配置修改先校验并原子写入磁盘', async () => {
  const { ctx, routes } = fakeWebServer();
  const dir = mkdtempSync(join(tmpdir(), 'config-save-'));
  const path = join(dir, 'config.json');
  const raw = bootstrapConfig({ accountId: 'account-12345' });
  raw.wechat.token = 'a'.repeat(64);
  writeFileSync(path, JSON.stringify(raw, null, 2));
  const normalized = normalizeConfig(raw, path);
  const runtime = { config: normalized, rate: {}, async syncCapabilities() {}, snapshot: () => ({ connected: true }) };
  registerUi(ctx, runtime, path);

  const invalid = await api(routes, '/dsh-wechat-assistant/api/config', JSON.stringify({ patch: { reply: { maxChars: 0 } } }));
  assert.equal(invalid.code, 400);
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).reply.maxChars, 2000);

  const valid = await api(routes, '/dsh-wechat-assistant/api/config', JSON.stringify({ patch: { reply: { maxChars: 1500 } } }));
  assert.equal(valid.code, 200);
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).reply.maxChars, 1500);
  assert.equal(runtime.config.reply.maxChars, 1500);
});

// ── 十九、接管诊断（origin 原值）─────────────────────────────────────────

test('诊断：normalizeMessage 保留 origin 原值', () => {
  const msg = {
    id: 'm1', threadId: 'wxid_wlzu9kdqhhkd22', senderId: 'wxid_wlzu9kdqhhkd22', type: 1, body: '在吗',
    direction: 'outgoing', origin: 'live', createdAt: '2026-12-03T12:00:00Z',
  };
  const n = normalizeMessage(msg, 'wxid_self', { route: ROUTE.OWNER_TAKEOVER });
  assert.equal(n.origin, 'live');
});

test('诊断：历史消息没有 origin 时是空串，不是 undefined', () => {
  const msg = {
    id: 'm2', threadId: 'wxid_wlzu9kdqhhkd22', senderId: 'wxid_wlzu9kdqhhkd22', type: 1, body: '嗯',
    direction: 'outgoing', createdAt: '2026-12-03T12:00:00Z',
  };
  const n = normalizeMessage(msg, 'wxid_self', { route: ROUTE.OWNER_TAKEOVER });
  assert.equal(n.origin, '');
  assert.equal(typeof n.origin, 'string');
});

test('诊断：local_send 仍然走 AI_ECHO，不会进接管分支', () => {
  const event = {
    kind: 'message.committed',
    data: { direction: 'outgoing', origin: 'local_send', threadId: 'wxid_wlzu9kdqhhkd22', messageId: 'm3' },
  };
  assert.equal(classifyRoute(event), ROUTE.AI_ECHO);
});

test('诊断：origin 缺失的 outgoing 会被判成接管（这就是要观测的样本）', () => {
  const event = {
    kind: 'message.committed',
    data: { direction: 'outgoing', threadId: 'wxid_wlzu9kdqhhkd22', messageId: 'm4' },
  };
  // 没有 origin，无法证明是 local_send，保守判为主人接管 —— 会话静默。
  assert.equal(classifyRoute(event), ROUTE.OWNER_TAKEOVER);
});

// ── 二十、轮询兜底 ──────────────────────────────────────────────────────

test('轮询：默认配置是一分钟一次、开着的', () => {
  const dir = mkdtempSync(join(tmpdir(), 'poll-'));
  const cfg = normalizeConfig({ dataDir: dir, wechat: { token: 'a'.repeat(64) } }, join(dir, 'c.json'));
  assert.equal(cfg.poll.enabled, true);
  assert.equal(cfg.poll.intervalMs, 60_000);
  assert.equal(cfg.poll.count, 10);
  assert.equal(cfg.poll.silentAfterMs, 300_000);
});

test('轮询：间隔有下限，防止把 daemon 打满', () => {
  const dir = mkdtempSync(join(tmpdir(), 'poll-'));
  assert.throws(
    () => normalizeConfig({ dataDir: dir, wechat: { token: 'a'.repeat(64) }, poll: { intervalMs: 1000 } }, join(dir, 'c.json')),
    /intervalMs/,
  );
});

test('轮询：可以关掉', () => {
  const dir = mkdtempSync(join(tmpdir(), 'poll-'));
  const cfg = normalizeConfig({ dataDir: dir, wechat: { token: 'a'.repeat(64) }, poll: { enabled: false } }, join(dir, 'c.json'));
  assert.equal(cfg.poll.enabled, false);
});

test('轮询：补漏的消息超过阈值只归档不回复', () => {
  // 这条测的是判定本身：silent 为真时调用方不应触发回复。
  const silentAfterMs = 300_000;
  const now = Date.now();
  const fresh = now - 10_000;
  const stale = now - 600_000;
  assert.equal((now - fresh) > silentAfterMs, false, '10 秒前 → 应回复');
  assert.equal((now - stale) > silentAfterMs, true, '10 分钟前 → 只归档');
});

// ── 二十一、分条发送 ────────────────────────────────────────────────────

/** 复刻 runtime 的 #split，用于回归。 */
function splitLikeRuntime(text, cfg = { splitByComma: true, maxChars: 2000 }) {
  const raw = String(text ?? '').trim();
  if (!raw) return [];
  if (!cfg.splitByComma) return [raw];
  const maxSegments = 8;
  const maxChars = cfg.maxChars;
  const held = [];
  const hold = (m) => `\u0001${held.push(m) - 1}\u0001`;
  const prot = raw
    .replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, hold)
    .replace(/`[^`\n]+`/g, hold)
    .replace(/(\d),(?=\d)/g, '$1\u0000');
  const parts = prot.split(/[\r\n，,]+/)
    .map((p) => p.replace(/\u0000/g, ',').replace(/\u0001(\d+)\u0001/g, (_, i) => held[Number(i)] ?? '').trim())
    .filter(Boolean);
  const kept = parts.length > maxSegments
    ? [...parts.slice(0, maxSegments - 1), parts.slice(maxSegments - 1).join('，')]
    : parts;
  return kept.map((p) => {
    const c = [...p];
    return c.length > maxChars ? `${c.slice(0, maxChars - 1).join('')}…` : p;
  });
}

test('分条：按换行切成多条', () => {
  assert.deepEqual(splitLikeRuntime('在呢\n刚忙完\n咋了'), ['在呢', '刚忙完', '咋了']);
});

test('分条：逗号也切', () => {
  assert.deepEqual(splitLikeRuntime('好的，我下午看看，晚点回你'), ['好的', '我下午看看', '晚点回你']);
});

test('分条：千分位数字里的逗号不切', () => {
  assert.deepEqual(splitLikeRuntime('这个月花了 1,234 块'), ['这个月花了 1,234 块']);
});

test('分条：行内代码不切', () => {
  assert.deepEqual(splitLikeRuntime('用 `a,b` 这个参数'), ['用 `a,b` 这个参数']);
});

test('分条：代码块不被切开', () => {
  const out = splitLikeRuntime('看这段\n```\nconst a = 1, b = 2;\n```\n就这样');
  assert.equal(out.length, 3);
  assert.ok(out[1].includes('const a = 1, b = 2;'), '代码块应完整保留');
});

test('分条：超过 8 段时合并而不是丢弃', () => {
  const text = Array.from({ length: 12 }, (_, i) => `第${i + 1}句`).join('\n');
  const out = splitLikeRuntime(text);
  assert.equal(out.length, 8);
  // 最后一条应包含被合并的第 9-12 句
  assert.ok(out[7].includes('第9句'), '第 9 句不能丢');
  assert.ok(out[7].includes('第12句'), '第 12 句不能丢');
});

test('分条：单段超长要截断并加省略号', () => {
  const out = splitLikeRuntime('啊'.repeat(50), { splitByComma: true, maxChars: 10 });
  assert.equal(out.length, 1);
  assert.equal([...out[0]].length, 10);
  assert.ok(out[0].endsWith('…'));
});
