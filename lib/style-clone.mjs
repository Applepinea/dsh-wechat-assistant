/**
 * 主人说话风格克隆。
 *
 * 目标不是"模仿得像"，是"不让人一眼看出不是本人"。
 *
 * 所以这里采集的都是**低成本、高辨识度**的特征：句子长短、逗号断句、
 * 起手词、句尾语气词、消息条数。这些比用词更容易露馅 ——
 * 一个习惯三个字一停的人，突然发一大段完整论述，本身就是破绽。
 *
 * 样本只从主人在外部会话里**亲手发的**消息采集（Route B）。
 * 不采集 AI 自己发的，否则会自我强化，越跑越偏。
 */

import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { safeLog } from './util.mjs';

/** 常见的起手词。命中就记一笔，用来统计主人的开场习惯。 */
const OPENERS = ['收到', '好的', '好', '行', '嗯', '在', '稍等', '等一下', '我看看', '我看下', '明白', '可以', '没问题', 'OK', 'ok', '对'];

/** 句尾语气词。 */
const TAILS = ['吧', '啊', '呀', '呢', '哈', '嘛', '哦', '噢', '了', '的', '嘻嘻', '哈哈', '嗯'];

function splitStatements(text) {
  // 按句末标点和换行切。逗号不切 —— 逗号断句本身是特征，不是句子边界。
  return String(text ?? '').split(/[。！？!?\n]+/).map((s) => s.trim()).filter(Boolean);
}

/** 单条消息的量化特征。 */
export function extractFeatures(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  const chars = [...raw];
  const sentences = splitStatements(raw);
  const opener = OPENERS.find((o) => raw.startsWith(o)) ?? '';
  const tail = TAILS.find((t) => raw.endsWith(t)) ?? '';
  return {
    length: chars.length,
    sentenceCount: Math.max(1, sentences.length),
    avgSentenceLen: sentences.length ? Math.round(chars.length / sentences.length) : chars.length,
    // 逗号密度：真人在微信里很喜欢用逗号断句，这是很强的指纹
    commaCount: (raw.match(/[，,]/g) ?? []).length,
    exclamations: (raw.match(/[！!]/g) ?? []).length,
    questions: (raw.match(/[？?]/g) ?? []).length,
    hasEllipsis: /(\.{3,}|…)/.test(raw),
    opener,
    tail,
  };
}

export class StyleCloneStore {
  #corpus = [];
  #file;
  #dir;

  constructor({ dataDir, maxExemplars = 6, logger = console }) {
    this.#dir = join(dataDir, 'style');
    this.#file = join(this.#dir, 'corpus.json');
    this.maxExemplars = maxExemplars;
    this.logger = logger;
  }

  async init() {
    try {
      const raw = JSON.parse(await readFile(this.#file, 'utf8'));
      this.#corpus = Array.isArray(raw?.corpus) ? raw.corpus : [];
    } catch { /* 首次运行 */ }
  }

  async #persist() {
    const temp = `${this.#file}.${randomUUID()}.tmp`;
    try {
      await mkdir(this.#dir, { recursive: true, mode: 0o700 });
      await writeFile(temp, JSON.stringify({ corpus: this.#corpus }), { mode: 0o600 });
      await rename(temp, this.#file);
    } catch (error) { safeLog(this.logger, '风格语料写入失败', error); }
  }

  /**
   * 采集一条主人真实发言。
   *
   * 过滤很短的消息（"嗯""好"没有风格价值，但会污染统计），
   * 也过滤明显的转发/链接（那是别人写的字）。
   */
  async harvest({ text, chatId, register = 'colleague' }) {
    const raw = String(text ?? '').trim();
    if ([...raw].length < 4) return false;
    if (/^https?:\/\//i.test(raw)) return false;
    if (/^\[.*\]$/.test(raw)) return false;   // 纯占位符
    const f = extractFeatures(raw);
    if (!f) return false;

    this.#corpus.push({
      text: raw.slice(0, 500),
      chatId: String(chatId ?? ''),
      register,
      features: f,
      at: Date.now(),
    });
    // 每类语域最多留 200 条，够用且不会无限长
    const byReg = new Map();
    for (const item of this.#corpus) {
      const list = byReg.get(item.register) ?? [];
      list.push(item);
      byReg.set(item.register, list);
    }
    this.#corpus = [...byReg.values()].flatMap((list) => list.slice(-200));
    await this.#persist();
    return true;
  }

  /**
   * 给某个语域召回样本 + 风格摘要。
   *
   * 样本按"和当前语域越近优先、越新优先"排序。
   * 语域样本不够时退到全局样本 —— 总比什么都不给强。
   */
  recall({ register = 'colleague', limit } = {}) {
    const n = Math.max(0, Number(limit ?? this.maxExemplars));
    if (!n) return { exemplars: [], profile: null };

    const exact = this.#corpus.filter((c) => c.register === register);
    const pool = exact.length >= 3 ? exact : [...exact, ...this.#corpus.filter((c) => c.register !== register)];
    const exemplars = pool
      .slice()
      .sort((a, b) => b.at - a.at)
      .slice(0, n)
      .map((c) => c.text);

    return { exemplars, profile: this.profile(pool.length ? pool : this.#corpus) };
  }

  /**
   * 汇总成一段可以直接塞进提示词的描述。
   *
   * 这条描述的作用是让模型知道"主人说话大概什么节奏"，
   * 而不是给它一堆统计数字 —— 数字对模型没用，结论才有用。
   */
  profile(source) {
    const list = source ?? this.#corpus;
    if (!list.length) return null;
    const feats = list.map((c) => c.features).filter(Boolean);
    if (!feats.length) return null;
    const avg = (k) => Math.round(feats.reduce((s, f) => s + f[k], 0) / feats.length);
    const count = (k) => {
      const m = new Map();
      for (const f of feats) if (f[k]) m.set(f[k], (m.get(f[k]) ?? 0) + 1);
      return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3);
    };
    return {
      samples: feats.length,
      avgLength: avg('length'),
      avgSentenceLen: avg('avgSentenceLen'),
      avgComma: avg('commaCount'),
      exclamationRate: Number((feats.filter((f) => f.exclamations > 0).length / feats.length).toFixed(2)),
      questionRate: Number((feats.filter((f) => f.questions > 0).length / feats.length).toFixed(2)),
      topOpeners: count('opener'),
      topTails: count('tail'),
    };
  }

  /** 渲染成提示词片段。 */
  renderPromptBlock({ register = 'colleague', limit } = {}) {
    const { exemplars, profile } = this.recall({ register, limit });
    if (!exemplars.length && !profile) return '';
    const lines = [];
    if (profile) {
      lines.push(`你的说话习惯（基于 ${profile.samples} 条你亲手发的消息）：`);
      if (profile.avgLength <= 12) lines.push('- 你回得很短，通常一两句话');
      else if (profile.avgLength >= 40) lines.push('- 你会说得比较完整，但仍然是口语');
      if (profile.avgComma >= 1) lines.push('- 你习惯用逗号把一句话断开，一条消息常常只有一个逗号');
      if (profile.exclamationRate < 0.2) lines.push('- 你很少用感叹号');
      if (profile.topOpeners.length) {
        lines.push(`- 你常这样开头：${profile.topOpeners.map(([w]) => `「${w}」`).join('、')}`);
      }
      if (profile.topTails.length) {
        lines.push(`- 句尾常带：${profile.topTails.map(([w]) => `「${w}」`).join('、')}`);
      }
    }
    if (exemplars.length) {
      lines.push('');
      lines.push('以下是你本人真实发过的消息，照着这个口气说话：');
      for (const e of exemplars) lines.push(`「${e}」`);
    }
    return lines.join('\n');
  }

  get size() { return this.#corpus.length; }
}
