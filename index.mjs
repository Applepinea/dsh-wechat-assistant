/**
 * dsh-wechat-assistant — 主人的微信数字分身。
 *
 * 与 dsh-wechat-access 的根本差别：那个是"陪聊机器人"（有自己的人格、
 * 情绪、生活），这个是"披着主人身份的代办"（没有自己，只有主人的风格）。
 *
 * 入口这一层只做四件事：读配置、建运行时、注册工具、挂清理。
 * 业务逻辑全在 lib/assistant-runtime.mjs。
 */

import { loadConfig, defaultConfigPath } from './lib/config.mjs';
import { AssistantRuntime } from './lib/assistant-runtime.mjs';
import { makeTools, allowedToolNames, guardToolExec } from './lib/tools.mjs';
import { noteLog } from './lib/util.mjs';
import { registerUi } from './lib/ui.mjs';

export const name = 'wechat-assistant';
export const inject = ['agents', 'tools', 'systemPrompt', 'llm'];

export async function apply(ctx, config = {}) {
  const configPath = config.configPath || defaultConfigPath();
  const logger = ctx.logger ?? console;

  let resolved;
  try {
    resolved = await loadConfig(configPath);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    logger.warn?.(`[dsh-wechat-assistant] 还没有配置文件：${configPath}`);
    // 没配置也要挂面板，否则用户装完什么都看不到
    const dispose = registerUi(ctx, null, configPath);
    ctx.on('dispose', async () => { try { await dispose?.(); } catch (e) { noteLog('dispose ui: ' + e); } });
    return;
  }

  const { createUserMessage } = await import('@deepseek-ai/dsh-llm');
  if (typeof createUserMessage !== 'function') throw new Error('Harness 未提供 createUserMessage');

  const runtime = new AssistantRuntime(resolved, { ctx, createUserMessage, logger });

  const disposeUi = registerUi(ctx, runtime, resolved.configPath ?? configPath);

  // 清理必须每步都有超时：一个卡住的 dispose 会让 fiber 永久 inactive，
  // 之后每次回复都报 "cannot get required service ... in inactive context"。
  ctx.on('dispose', async () => {
    const step = async (label, fn, ms = 8000) => {
      try {
        await Promise.race([Promise.resolve().then(fn), new Promise((r) => setTimeout(r, ms))]);
      } catch (error) {
        noteLog(`dispose ${label} 失败: ${String(error?.stack ?? error).slice(0, 1500)}`);
      }
    };
    await step('ui', () => disposeUi?.());
    await step('runtime', () => runtime.stop());
  });

  // 工具必须能在热更新时重建（有开关会改变注册集合）
  let toolDisposers = [];
  const registerTools = () => {
    for (const d of toolDisposers) { try { d?.(); } catch { /* 已销毁 */ } }
    toolDisposers = [];
    const defs = makeTools(runtime);
    for (const def of defs) toolDisposers.push(ctx.tools.register(def));
    // 缓存定义，供 access 层算白名单
    runtime.toolDefinitions = defs;
  };

  const disposers = [];
  const disposeTools = () => {
    for (const d of toolDisposers) { try { d?.(); } catch { /* 已销毁 */ } }
    toolDisposers = [];
  };
  disposers.push(disposeTools);

  try {
    registerTools();
    runtime.reregisterTools = registerTools;

    // 工具级权限：把每个执行上下文按"是不是主人通道"过滤。
    // 这里用的是 allowedToolNames() 算出来的集合，和注册表同源。
    // 门卫逻辑抽到 lib/tools.mjs 的 guardToolExec 里，那边有完整说明。
    // 一句话：ctx.tools.guard 是全局的，只判本插件的工具，其余一律放行。
    disposers.push(ctx.tools.guard((exec) => guardToolExec(exec, {
      definitions: runtime.toolDefinitions,
      ownerChannels: runtime.config.owner.channels,
      backupOwnerIds: runtime.config.owner.backupOwnerIds,
    })));

    await runtime.start();
    if (runtime.connected) {
      logger.info?.(`[dsh-wechat-assistant] 就绪｜影子模式=${resolved.escalation.shadowMode}｜恢复=${resolved.takeover.resumeMode}`);
    } else {
      logger.warn?.('[dsh-wechat-assistant] 未连接；面板与 wx_assistant_status 仍可用。');
    }
  } catch (error) {
    for (const d of disposers.reverse()) { try { d?.(); } catch { /* 清理已尽力 */ } }
    await runtime.stop().catch(() => {});
    throw error;
  }
}
