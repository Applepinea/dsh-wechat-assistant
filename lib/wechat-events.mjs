/**
 * agent-wechat 事件流（SSE）订阅与游标持久化。
 *
 * 这一层取代 dsh-qq-access 的 `lib/events.mjs`（本地 HTTP 服务器 + HMAC 上报）
 * 和 runtime 里的轮询兜底。三件事变简单了：
 *
 *   1. 不用开监听端口，也不用管签名密钥 —— 是我们主动连出去。
 *   2. 游标由服务端给（`?after=N`），断线重连天然可续传，不需要
 *      「记住最后一条消息 ID 再回查」那套补漏逻辑。
 *   3. 事件是**持久日志**，重连后能拿到断线期间漏掉的全部事件。
 *
 * 但有两点必须自己处理：
 *
 *   - `message.committed` **只给 messageId + threadId，没有正文**。
 *     收到事件后必须再 GET 一次消息本体，否则会以为收到了一条空消息。
 *   - 同一个 messageId 可能因为重放/重连被投递多次，去重不能省。
 */

import { readFile, writeFile, mkdir, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { assert, checkSignal, safeLog } from './util.mjs';

/** 断线重连的退避：0.5s 起步，最长 30s。 */
const RECONNECT_MIN_MS = 500;
const RECONNECT_MAX_MS = 30_000;

/**
 * 解析一段 SSE 文本为事件数组。
 *
 * 只实现 agent-wechat 实际用到的子集：`id:` / `data:` / 注释行。
 * 单独抽出来是为了能脱离网络单测。
 */
export function parseSseChunk(text) {
  const events = [];
  const normalized = String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  for (const block of normalized.split('\n\n')) {
    if (!block.trim()) continue;
    let id = '';
    const dataLines = [];
    for (const line of block.split('\n')) {
      if (line.startsWith(':')) continue;           // ": connected" 之类的心跳注释
      if (line.startsWith('id:')) { id = line.slice(3).trim(); continue; }
      if (line.startsWith('data:')) { dataLines.push(line.slice(5).trimStart()); continue; }
    }
    if (!dataLines.length) continue;
    const raw = dataLines.join('\n');
    let parsed;
    try { parsed = JSON.parse(raw); }
    catch { continue; }                              // 半截 JSON 由调用方按块边界处理
    const cursor = id || String(parsed?.cursor ?? '');
    if (cursor && parsed.cursor === undefined) parsed.cursor = cursor;
    events.push({ id: cursor, event: parsed });
  }
  return events;
}

export class WechatEventStream {
  #controller = null;
  #running = false;
  #cursor = '';
  #cursorFile;
  #messageHandlers = new Set();
  #eventHandlers = new Set();
  #seen = new Set();
  #stats = { received: 0, dispatched: 0, duplicates: 0, reconnects: 0, errors: 0, cursorExpired: 0 };

  /**
   * @param {object} options
   * @param {import('./wechat-client.mjs').WechatClient} options.client
   * @param {string} options.dataDir      游标持久化目录
   * @param {object} [options.logger]
   */
  constructor({ client, dataDir, logger }) {
    this.client = client;
    this.logger = logger ?? console;
    this.#cursorFile = join(dataDir, 'wechat-events-cursor.json');
  }

  get cursor() { return this.#cursor; }
  get stats() { return { ...this.#stats, cursor: this.#cursor }; }

  onMessage(handler) { this.#messageHandlers.add(handler); return () => this.#messageHandlers.delete(handler); }
  onEvent(handler) { this.#eventHandlers.add(handler); return () => this.#eventHandlers.delete(handler); }

  async #loadCursor() {
    try {
      const raw = JSON.parse(await readFile(this.#cursorFile, 'utf8'));
      this.#cursor = String(raw?.cursor ?? '');
    } catch (error) {
      if (error?.code !== 'ENOENT') throw new Error(`微信事件游标文件读取失败：${error.message}`, { cause: error });
    }
    // 首次运行绝不能从头回放。
    //
    // 实测：不带 after 连上去会从游标 1 开始推——那是账号登录以来的**全部**
    // 历史事件（几千条联系人/群更新），插件会瞬间被淹没，还会把几天前的
    // 消息当成新消息回复。所以没有游标时先问服务端「现在到哪了」。
    if (!this.#cursor) {
      this.#cursor = await this.#resolveNewestCursor();
      if (!this.#cursor) throw new Error('首次启动无法取得微信事件最新游标，已停止订阅以避免回放历史消息');
    }
  }

  /**
   * 当前事件游标。
   *
   * `/events?newest=true&limit=1` 返回一条最新事件，取它的 cursor 作为起点。
   * 用「取一条」而不是「读全部」，避免为了知道位置付出回放几千条的代价。
   */
  async #resolveNewestCursor() {
    const base = this.client.baseUrl;
    const account = encodeURIComponent(this.client.accountId);
    const response = await fetch(`${base}/accounts/${account}/events?newest=true&limit=1`, {
      headers: { Authorization: `Bearer ${this.client.config.token}` },
    });
    if (!response.ok) return '';
    const data = await response.json();
    const newest = Array.isArray(data?.items) ? data.items[0] : null;
    return String(newest?.cursor ?? '');
  }

  async #saveCursor() {
    if (!this.#cursor) return;
    const temp = `${this.#cursorFile}.${process.pid}.tmp`;
    try {
      await mkdir(dirname(this.#cursorFile), { recursive: true, mode: 0o700 });
      await writeFile(temp, JSON.stringify({ cursor: this.#cursor, at: Date.now() }), { mode: 0o600 });
      await rename(temp, this.#cursorFile);
    } catch (error) {
      try { await rm(temp, { force: true }); } catch { /* best effort */ }
      safeLog(this.logger, '微信事件游标写入失败', error);
      throw error;
    }
  }

  /**
   * 去重：事件重放会让同一个 messageId 出现多次。
   *
   * 用 messageId 而不是 cursor 做键——cursor 每次重连都会变，
   * 但同一条消息的 id 不会变。集合上限防止长时间运行无界增长。
   */
  #isDuplicate(messageId) {
    const id = String(messageId ?? '');
    if (!id) return false;
    if (this.#seen.has(id)) { this.#stats.duplicates += 1; return true; }
    return false;
  }

  #rememberMessage(messageId) {
    const id = String(messageId ?? '');
    if (!id) return;
    this.#seen.add(id);
    if (this.#seen.size > 20_000) this.#seen.delete(this.#seen.values().next().value);
  }

  async #dispatch(event) {
    this.#stats.received += 1;
    for (const handler of this.#eventHandlers) await handler(event);

    if (event?.kind === 'message.committed') {
      const data = event.data ?? {};
      // 处理 incoming，也处理 outgoing。
      //
      // incoming 是外部联系人发来的；outgoing 是【主人自己发的】—— 主人在手机上
      // 给 filehelper 发 `#状态`、给客户手动回话，都是 outgoing。
      // 早先这里只放行 incoming，导致主人指令永远送不到 #onMessage：
      // 统计全是 0，`#状态` 发了没反应，而且没有任何报错。
      //
      // 我们自己发的回显由 classifyRoute 认 origin=local_send 拦成 AI_ECHO，
      // 不会自循环，所以这里放开 outgoing 是安全的。
      const dir = String(data.direction ?? '');
      if (dir === 'incoming' || dir === 'outgoing') {
        const threadId = String(data.threadId ?? '');
        const messageId = String(data.messageId ?? '');
        if (threadId && messageId && !this.#isDuplicate(messageId)) {
          // 回查或业务处理失败时向上抛出，不提交游标；重连后由服务端重放。
          const message = await this.client.message(threadId, messageId, this.#controller?.signal);
          if (!message) throw new Error(`无法回查微信消息正文：${messageId}`);
          {
            const meta = {
              route: event.__route,
              origin: data.origin,
              direction: data.direction,
              threadId,
              eventCursor: event.cursor,
            };
            for (const handler of this.#messageHandlers) await handler(message, meta);
            this.#rememberMessage(messageId);
            this.#stats.dispatched += 1;
          }
        }
      }
    }

    // Only advance the durable cursor after the event handlers and message lookup
    // have completed successfully. This gives at-least-once delivery on failures.
    if (event?.cursor !== undefined && event?.cursor !== null && String(event.cursor)) {
      this.#cursor = String(event.cursor);
      await this.#saveCursor();
    }
  }

  /**
   * 建立 SSE 连接并持续消费，直到 stop() 或 signal 中止。
   *
   * 重连策略：断线后按指数退避重连，并从已保存的游标续传。
   * 只要游标还在，断线期间的事件不会丢。
   */
  async start(signal) {
    if (this.#running) return;
    this.#running = true;
    try { await this.#loadCursor(); }
    catch (error) {
      this.#running = false;
      throw error;
    }
    const loop = async () => {
      let backoff = RECONNECT_MIN_MS;
      while (this.#running) {
        checkSignal(signal);
        this.#controller = new AbortController();
        const onAbort = () => this.#controller?.abort();
        signal?.addEventListener('abort', onAbort, { once: true });
        try {
          const ok = await this.#consumeOnce(this.#controller.signal);
          if (ok) backoff = RECONNECT_MIN_MS;
        } catch (error) {
          if (!this.#running || signal?.aborted) break;
          this.#stats.errors += 1;
          this.logger.warn?.('微信事件流断开，' + String(error?.message ?? error).slice(0, 200));
        } finally {
          signal?.removeEventListener('abort', onAbort);
        }
        if (!this.#running || signal?.aborted) break;
        this.#stats.reconnects += 1;
        await new Promise((r) => setTimeout(r, backoff));
        backoff = Math.min(RECONNECT_MAX_MS, backoff * 2);
      }
    };
    // 不 await：start() 只负责把循环拉起来，调用方继续往下走。
    this.#loop = loop().catch((error) => safeLog(this.logger, '微信事件流终止', error));
  }

  #loop = null;

  async #consumeOnce(signal) {
    const base = this.client.baseUrl;
    const account = encodeURIComponent(this.client.accountId);
    // 参数名是 `after`，不是文档里写的 `cursor`——实测 400 会明确告诉你。
    const qs = new URLSearchParams();
    if (this.#cursor) qs.set('after', this.#cursor);
    const url = `${base}/accounts/${account}/events${qs.toString() ? `?${qs}` : ''}`;

    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${this.client.config.token}`, Accept: 'text/event-stream' },
      signal,
    });
    if (!response.ok) {
      // 410 Gone = 游标太老，daemon 已经把它滚出保留窗口。
      //
      // 这是必须自愈的：否则每次重连都拿同一个死游标去撞 410，
      // 永远收不到任何消息，而且只在 errors 计数里留个数字，外面看不出原因。
      //
      // 处理方式是丢掉旧游标、重新取最新，然后继续。代价是中间那段时间的
      // 消息不会再回放 —— 所以要把这件事明确记下来，不能悄悄跳过。
      if (response.status === 410) {
        const previous = this.#cursor;
        let body = '';
        try { body = await response.text(); } catch { /* 尽力读 */ }
        const expired = body.includes('event_cursor_expired') || !body;
        this.#cursor = '';
        // 立刻取最新游标，别让下一次请求变成「不带 after」——
        // 那会让 daemon 从头回放，量可能远超窗口，又撞一次 410。
        try {
          const newest = await this.#resolveNewestCursor();
          if (newest) this.#cursor = newest;
        } catch { /* 取不到就靠下一轮 */ }
        await this.#saveCursor().catch(() => {});
        this.#stats.cursorExpired = (this.#stats.cursorExpired ?? 0) + 1;
        this.logger.warn?.(
          `微信事件游标 ${previous} 已过期（daemon 已滚出保留窗口），`
          + `已重置为最新；这期间的消息不会回放`
          + (expired ? '' : `（${body.slice(0, 120)}）`),
        );
        throw new Error(`事件游标过期，已重置（原游标 ${previous}）`);
      }
      throw new Error(`事件流返回 HTTP ${response.status}`);
    }
    if (!response.body) throw new Error('事件流没有响应体');

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (this.#running) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        // SSE 允许 LF 或 CRLF。规范化后再找空行边界；半帧留到下一块。
        buffer = buffer.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
        let boundary;
        while ((boundary = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          for (const { event } of parseSseChunk(frame)) await this.#dispatch(event);
        }
      }
    } finally {
      try { await reader.cancel(); } catch { /* 已关闭 */ }
    }
    // A clean EOF is still a disconnected stream. Return false so the caller
    // increases backoff instead of hammering the gateway every 500 ms.
    return false;
  }

  async stop() {
    this.#running = false;
    try { this.#controller?.abort(); } catch { /* 忽略 */ }
    await this.#saveCursor();
    try { await this.#loop; } catch { /* 已记录 */ }
  }
}

/** 事件流健康状态，给 qq_status 风格的 status() 用。 */
export function eventStreamStatus(stream) {
  if (!stream) return { running: false };
  return { running: true, ...stream.stats };
}