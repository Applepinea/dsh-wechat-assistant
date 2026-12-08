window.__ModuleLoader__.load({
  id: "dsh-wechat-assistant",
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;
    const React = require("react");
    const { createElement: h, useCallback, useEffect, useRef, useState } = React;

    const API = "/dsh-wechat-assistant/api";
    // 项目主页。只放图标按钮，不在界面上明文显示链接。
    const REPO_URL = "https://github.com/Applepinea/dsh-wechat-assistant";

    const CSS = `
.wa{max-width:760px;display:flex;flex-direction:column;gap:14px;color:var(--dsw-alias-label-primary);height:100%;overflow-y:auto;padding-right:8px}
.wa h2{margin:0;font-size:16px;font-weight:500;line-height:24px}
.wa .sub{color:var(--dsw-alias-label-tertiary);font-size:12.5px;line-height:19px;margin:0}
.wa .card{border:.5px solid var(--dsw-alias-border-l2);border-radius:10px;padding:14px 16px;display:flex;flex-direction:column;gap:10px}
.wa .cardT{font-size:13px;font-weight:600;display:flex;align-items:center;gap:8px}
.wa .row{display:flex;justify-content:space-between;align-items:center;gap:10px 16px;flex-wrap:wrap}
.wa .lbl{font-size:13px}
.wa .hint{color:var(--dsw-alias-label-tertiary);font-size:11.5px;line-height:17px;margin-top:3px}
.wa button{background:var(--dsw-alias-brand-primary);color:#fff;border:none;border-radius:6px;padding:5px 12px;font-size:12.5px;cursor:pointer}
.wa button.ghost{background:transparent;border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary)}
.wa button:disabled{opacity:.5;cursor:default}
.wa button.icon{width:30px;padding:0;display:inline-flex;align-items:center;justify-content:center}
.wa button.icon svg{display:block}
.wa textarea{width:100%;min-height:120px;resize:vertical;background:transparent;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:8px 10px;font-size:12.5px;line-height:1.7;font-family:inherit;color:var(--dsw-alias-label-primary);box-sizing:border-box}
.wa textarea:focus{outline:none;border-color:var(--dsw-alias-brand-primary)}
.wa .badge{font-size:11px;padding:1px 8px;border-radius:999px;background:rgba(127,127,127,.16)}
.wa .ok{background:rgba(46,160,67,.18)}
.wa .bad{background:rgba(220,53,69,.18)}
.wa .warn{background:rgba(230,160,30,.18)}
.wa .msg{font-size:12px;line-height:18px;white-space:pre-line}
.wa .msg.err{color:var(--dsw-alias-state-error-primary)}
.wa input[type=text],.wa input[type=password],.wa input[type=number],.wa select{background:transparent;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;padding:4px 8px;height:28px;font-size:12.5px}
.wa .kv{display:flex;justify-content:space-between;font-size:12.5px;line-height:20px}
.wa .kv span:first-child{color:var(--dsw-alias-label-tertiary)}
.wa table{width:100%;border-collapse:collapse;font-size:12px}
.wa td{padding:4px 6px;border-bottom:1px solid var(--dsw-alias-border-l2)}
.wa .mono{font-family:ui-monospace,Consolas,monospace}
.wa .savebar{position:sticky;bottom:0;z-index:6;display:flex;align-items:center;gap:10px;padding:8px 10px;border:.5px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-primary,#fff);box-shadow:0 -2px 10px rgba(0,0,0,.06)}
.wa .savebar .grow{flex:1;min-width:0}
.wa .dirty{color:var(--dsw-alias-warning,#d97706);font-size:12.5px}
.wa .fold{margin-left:auto;background:transparent;border:none;color:var(--dsw-alias-label-tertiary);height:22px;width:22px;padding:0;display:inline-flex;align-items:center;justify-content:center;border-radius:5px;cursor:pointer;font-size:13px}
.wa .fold:hover{background:rgba(127,127,127,.14);color:var(--dsw-alias-label-primary)}
.wa .card.folded>.cardT{opacity:.8}
.wa .conv{display:flex;flex-direction:column;gap:0;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;overflow:hidden;margin-bottom:8px}
.wa .conv.on{border-color:rgba(46,160,67,.55)}
.wa .convhead{display:flex;align-items:center;gap:10px;padding:8px 10px;cursor:pointer;background:rgba(127,127,127,.04)}
.wa .convhead:hover{background:rgba(127,127,127,.09)}
.wa .convname{font-size:13px;font-weight:500;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wa .convmeta{font-size:11.5px;color:var(--dsw-alias-label-tertiary);white-space:nowrap}
.wa .convbody{padding:10px;border-top:1px solid var(--dsw-alias-border-l2);display:flex;flex-direction:column;gap:10px}
.wa .convbody .row{gap:8px}
.wa .convbody input[type=text],.wa .convbody select{min-width:150px}
.wa .convbody textarea{min-height:64px}
`;
    const CSS_ID = "dsh-wechat-assistant/panel.css";
    function ensureCss() {
      if (typeof document === "undefined") return;
      if (document.getElementById(CSS_ID)) return;
      const el = document.createElement("style");
      el.id = CSS_ID; el.textContent = CSS; document.head.appendChild(el);
    }

    const Card = ({ title, badge, children }) => h("div", { className: "card" },
      title ? h("div", { className: "cardT" }, title, badge) : null,
      children);

    const Badge = ({ kind, children }) => h("span", { className: "badge " + (kind || "") }, children);

    /** 一行开关。 */
    const rowSwitch = (label, hint, checked, onChange, disabled) =>
      h("div", { className: "row" },
        h("div", null,
          h("div", { className: "lbl" }, label),
          hint ? h("div", { className: "hint" }, hint) : null),
        h("input", {
          type: "checkbox",
          checked: checked === true,
          disabled,
          onChange: (e) => onChange(e.target.checked),
        }));

    /** 一行下拉。 */
    const rowSelect = (label, hint, value, options, onChange, disabled) =>
      h("div", { className: "row" },
        h("div", null,
          h("div", { className: "lbl" }, label),
          hint ? h("div", { className: "hint" }, hint) : null),
        h("select", {
          value,
          disabled,
          onChange: (e) => onChange(e.target.value),
        }, options.map(([v, text]) => h("option", { key: v, value: v }, text))));

    /** 一行数字输入。失焦时提交，避免每敲一个字就发一次请求。 */
    // 数字输入：输入过程中不回写、不提交，失焦或回车才提交。
    // 用 onChange 会每敲一个字符发一次请求（输入 1800 触发 4 次），
    // 而且中间值 1、18、180 都会被写进配置。
    /**
     * 一行数字输入。
     *
     * 输入框是**非受控**的（defaultValue）：输入过程中不回写、不提交，
     * 失焦或回车才提交。用 value 会让每敲一个字符都重渲染，
     * 输入 1800 时中间值 1、18、180 都会被写进配置。
     *
     * 但非受控有个副作用：外部改了值（比如点预设按钮）输入框不会跟着变。
     * 所以给它一个随 value 变化的 key —— 值一变就重建这个 input，
     * 既能跟着外部更新，又保住了输入过程不回写。
     */
    const rowNumber = (label, hint, value, min, max, onChange, disabled) =>
      h("div", { className: "row" },
        h("div", null,
          h("div", { className: "lbl" }, label),
          hint ? h("div", { className: "hint" }, hint) : null),
        h("input", {
          type: "number",
          // key 里带上 value：外部改值时 React 重建 input，显示随之更新。
          key: `${label}:${value}`,
          defaultValue: value,
          min, max, disabled,
          style: { width: 110 },
          onBlur: (e) => {
            const v = Number(e.target.value);
            if (Number.isFinite(v) && v >= min && v <= max && v !== Number(value)) onChange(e.target.value);
          },
          onKeyDown: (e) => { if (e.key === "Enter") e.target.blur(); },
        }));

    /** 关系档位的显示名。和 conversations.mjs 的 RELATIONSHIPS 一一对应。 */
    const REL_LABELS = [
      ["unknown", "未标注"],
      ["family", "家人"],
      ["friend", "朋友"],
      ["colleague", "同事"],
      ["boss", "上级"],
      ["client", "客户"],
      ["vip_client", "重要客户"],
      ["stranger", "陌生人"],
    ];
    const relLabel = (v) => (REL_LABELS.find(([k]) => k === v) ?? ["", v])[1];
    const relationshipOptions = () => REL_LABELS;

    /** 可折叠卡片。默认收起 —— 会话列表有上百条，摊开会把整个面板撑爆。 */
    const FoldCard = ({ title, badge, open, onToggle, children }) =>
      h("div", { className: "card" + (open ? "" : " folded") },
        h("div", { className: "cardT" },
          title,
          badge,
          h("button", {
            className: "fold",
            title: open ? "收起" : "展开",
            "aria-label": open ? "收起" : "展开",
            onClick: onToggle,
          }, open ? "▾" : "▸")),
        open ? children : null);

    function WechatAssistantPanel() {
      ensureCss();
      const [state, setState] = useState(null);
      const [err, setErr] = useState("");
      const [msg, setMsg] = useState("");
      const [busy, setBusy] = useState(false);
      const [saving, setSaving] = useState(false);
      const [dirty, setDirty] = useState(false);
      const [form, setForm] = useState({
        shadowMode: true, autoReply: true, resumeMode: "manual_only", cooldownMin: 30,
        debounceSec: 2, splitByComma: true, maxChars: 2000, delayMin: 600, delayMax: 2200,
        segmentMinMs: 1000, segmentMaxMs: 10000, segmentPerCharMs: 60,
        privateMode: "allowlist", groupMode: "allowlist", groupReply: "off", allowIds: [], allowIdsText: "",
        riskKeywords: [], riskKeywordsText: "",
        ownerName: "", ownerAliases: [], ownerAliasesText: "",
        // 模型：followModel=true 表示跟随宿主默认
        followModel: true, modelProvider: "", modelId: "", modelEffort: "",
        personaRule: "",
        // 外部能力
        searchEnabled: true, searchApiKey: "", searchMaxResults: 5,
        weatherEnabled: false, weatherHost: "", weatherKey: "", weatherCity: "北京",
        weatherLat: 39.9, weatherLon: 116.4,
        steamEnabled: false, steamKey: "", steamCacheMin: 1, steamWithGames: true,
        memesEnabled: true, memesAutoCollect: false, memesRequireApproval: true,
        imageEnabled: false, imageProvider: "doubao", imageModel: "image-gen",
        imageTimeoutSec: 120, imageMaxPerTurn: 3,
        // 轮询兜底
        pollEnabled: true, pollIntervalMin: 1, pollCount: 10, pollSilentMin: 5,
      });
      const [catalog, setCatalog] = useState({ groups: [], default: null, failures: [] });
      const [reasoning, setReasoning] = useState({ provider: "", model: "", supported: null, efforts: [], defaultEffort: null });
      // 会话设置
      const [convs, setConvs] = useState([]);
      const [convNote, setConvNote] = useState("");
      const [convLoading, setConvLoading] = useState(false);
      const [convsOpen, setConvsOpen] = useState(false);   // 整张卡默认收起
      const [openConv, setOpenConv] = useState({});        // 哪几行展开了细节
      const [convFilter, setConvFilter] = useState("");
      // Steam 绑定：owner 是我自己，conversations 是各会话
      const [steamBind, setSteamBind] = useState({ owner: null, conversations: {}, enabled: false });
      const [steamInput, setSteamInput] = useState("");            // 我的账号输入框
      const [steamPreview, setSteamPreview] = useState(null);      // 解析结果（绑前确认）
      const [steamBusy, setSteamBusy] = useState(false);
      const [convSteam, setConvSteam] = useState({});              // chatId → { input, preview, busy }
      const [guideOpen, setGuideOpen] = useState(false);            // 配置教程默认折叠，点开才看
      // 首次配置屏的表单
      const [boot, setBoot] = useState({
        baseUrl: "http://127.0.0.1:6174/v1", token: "", accountId: "", ownerIds: [],
      });
      const [booting, setBooting] = useState(false);
      // 改任何输入框都标脏，保存条据此提示「有未保存的修改」
      const setField = (k, v) => { setForm((f) => ({ ...f, [k]: v })); setDirty(true); };

      const loadedOnce = useRef(false);
      /** 拉宿主模型目录。失败不致命：面板退化成「无法选模型」，不会白屏。 */
      const loadCatalog = useCallback(async () => {
        try {
          const r = await fetch(API + "/models", { credentials: "same-origin" });
          const d = await r.json();
          if (d?.ok) setCatalog({ groups: d.groups ?? [], default: d.default ?? null, failures: d.failures ?? [] });
        } catch { /* 宿主没提供目录服务时保持空 */ }
      }, []);

      /** 拉当前选中模型的推理档位。换了 provider/model 才需要重拉。 */
      const loadReasoning = useCallback(async (provider, model) => {
        if (!provider || !model) {
          setReasoning({ provider, model, supported: null, efforts: [], defaultEffort: null });
          return;
        }
        try {
          const qs = `?provider=${encodeURIComponent(provider)}&model=${encodeURIComponent(model)}`;
          const r = await fetch(API + "/model-reasoning" + qs, { credentials: "same-origin" });
          const d = await r.json();
          setReasoning({
            provider, model,
            supported: d?.supported ?? null,
            efforts: d?.efforts ?? [],
            defaultEffort: d?.defaultEffort ?? null,
          });
        } catch {
          setReasoning({ provider, model, supported: null, efforts: [], defaultEffort: null });
        }
      }, []);

      /** 拉会话列表（微信那边的人 + 本地设置）。 */
      const loadConversations = useCallback(async () => {
        setConvLoading(true);
        try {
          const r = await fetch(API + "/conversations", { credentials: "same-origin" });
          const d = await r.json();
          if (!d.ok) throw new Error(d.error || "读取会话失败");
          setConvs(d.conversations ?? []);
          setConvNote(d.note || "");
        } catch (e) {
          setConvNote(String(e.message || e));
        } finally {
          setConvLoading(false);
        }
      }, []);

      /** 保存一个会话的设置，成功后本地就地更新，不等整表重拉。 */
      const saveConversation = async (chatId, patch) => {
        try {
          const r = await fetch(API + "/conversation", {
            method: "POST", credentials: "same-origin",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ chatId, ...patch }),
          });
          const d = await r.json();
          if (!d.ok) throw new Error(d.error || "保存失败");
          setConvs((list) => list.map((c) => (c.chatId === chatId
            ? { ...c, ...d.conversation, configured: true }
            : c)));
          return true;
        } catch (e) {
          setErr(String(e.message || e));
          return false;
        }
      };

      /** 清掉某个会话的设置，回到「默认关闭」。 */
      const removeConversation = async (chatId) => {
        try {
          const r = await fetch(API + "/conversation", {
            method: "POST", credentials: "same-origin",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ chatId, remove: true }),
          });
          const d = await r.json();
          if (!d.ok) throw new Error(d.error || "删除失败");
          setConvs((list) => list.map((c) => (c.chatId === chatId
            ? { ...c, autoReply: false, relationship: "unknown", tone: "", note: "", escalateAlways: false, configured: false }
            : c)));
          return true;
        } catch (e) {
          setErr(String(e.message || e));
          return false;
        }
      };

      /** 就地改一行（输入框用，不写盘）。 */
      const patchConv = (chatId, patch) =>
        setConvs((list) => list.map((c) => (c.chatId === chatId ? { ...c, ...patch } : c)));

      /** 读全部 Steam 绑定。 */
      const loadSteamBindings = useCallback(async () => {
        try {
          const r = await fetch(API + "/steam-bindings", { credentials: "same-origin" });
          const d = await r.json();
          if (d.ok) setSteamBind({ owner: d.owner ?? null, conversations: d.conversations ?? {}, enabled: d.enabled === true });
        } catch { /* 拿不到就当没绑 */ }
      }, []);

      /** 只解析不绑定 —— 先看昵称再决定，避免绑错人。 */
      const resolveSteam = async (input) => {
        const r = await fetch(API + "/steam-resolve", {
          method: "POST", credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ input }),
        });
        return r.json();
      };

      const bindSteam = async (peerId, steamId) => {
        const r = await fetch(API + "/steam-bind", {
          method: "POST", credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ peerId, steamId }),
        });
        return r.json();
      };

      const unbindSteam = async (peerId) => {
        const r = await fetch(API + "/steam-bind", {
          method: "POST", credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ peerId, remove: true }),
        });
        return r.json();
      };

      /** 首次配置：写 config.json，然后提示重载。 */
      const runBootstrap = async () => {
        setBooting(true); setErr(""); setMsg("");
        try {
          const r = await fetch(API + "/bootstrap", {
            method: "POST", credentials: "same-origin",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(boot),
          });
          const d = await r.json();
          if (!d.ok) throw new Error(d.error || "生成配置失败");
          setMsg("配置已生成：" + d.configPath + "。现在请重载插件，之后它会连上 agent-wechat 守护进程。");
        } catch (error) {
          setErr(String(error?.message ?? error));
        } finally {
          setBooting(false);
        }
      };

      const load = useCallback(async () => {
        try {
          const r = await fetch(API + "/state", { credentials: "same-origin" });
          const d = await r.json();
          if (!d.ok) throw new Error(d.error || "读取失败");
          setState(d);
          // 用服务端配置回填表单。只在首次加载时填，避免覆盖正在输入的内容。
          if (d.config && !loadedOnce.current) {
            loadedOnce.current = true;
            const c = d.config;
            setForm((f) => ({
              ...f,
              shadowMode: c.escalation?.shadowMode !== false,
              autoReply: c.escalation?.shadowMode === false,
              resumeMode: c.takeover?.resumeMode ?? "manual_only",
              cooldownMin: Math.round((c.takeover?.cooldownMs ?? 1800000) / 60000),
              debounceSec: Math.round((c.reply?.debounceMs ?? 1800) / 1000 * 10) / 10,
              splitByComma: c.reply?.splitByComma !== false,
              maxChars: c.reply?.maxChars ?? 2000,
              delayMin: c.reply?.humanDelayMs?.[0] ?? 600,
              delayMax: c.reply?.humanDelayMs?.[1] ?? 2200,
              privateMode: c.access?.privateMode ?? "allowlist",
              groupMode: c.access?.groupMode ?? "allowlist",
              groupReply: c.reply?.group ?? "off",
              allowIds: c.access?.allowIds ?? [],
              allowIdsText: (c.access?.allowIds ?? []).join(", "),
              riskKeywords: c.escalation?.riskKeywords ?? [],
              riskKeywordsText: (c.escalation?.riskKeywords ?? []).join(", "),
              ownerName: c.owner?.displayName ?? "",
              ownerAliases: c.owner?.aliases ?? [],
              ownerAliasesText: (c.owner?.aliases ?? []).join(", "),
              segmentMinMs: c.rate?.segmentMinMs ?? 1000,
              segmentMaxMs: c.rate?.segmentMaxMs ?? 10000,
              segmentPerCharMs: c.rate?.segmentPerCharMs ?? 60,
              followModel: !(c.model && c.model.provider),
              modelProvider: c.model?.provider ?? "",
              modelId: c.model?.model ?? "",
              modelEffort: c.model?.reasoningEffort ?? "",
              personaRule: c.persona?.externalRule ?? "",
              searchEnabled: c.search?.enabled !== false,
              searchApiKey: c.search?.apiKey ?? "",
              searchMaxResults: c.search?.maxResults ?? 5,
              weatherEnabled: c.weather?.enabled === true,
              weatherHost: c.weather?.apiHost ?? "",
              weatherKey: c.weather?.apiKey ?? "",
              weatherCity: c.weather?.city ?? "北京",
              weatherLat: c.weather?.latitude ?? 39.9,
              weatherLon: c.weather?.longitude ?? 116.4,
              steamEnabled: c.steam?.enabled === true,
              steamKey: c.steam?.apiKey ?? "",
              steamCacheMin: Math.round((c.steam?.cacheTtlMs ?? 60000) / 60000),
              steamWithGames: c.steam?.withGames !== false,
              memesEnabled: c.memes?.enabled !== false,
              memesAutoCollect: c.memes?.autoCollect === true,
              memesRequireApproval: c.memes?.requireApproval !== false,
              imageEnabled: c.image?.enabled === true,
              imageProvider: c.image?.provider ?? "doubao",
              imageModel: c.image?.model ?? "image-gen",
              imageTimeoutSec: Math.round((c.image?.timeoutMs ?? 120000) / 1000),
              pollEnabled: c.poll?.enabled !== false,
              pollIntervalMin: Math.round((c.poll?.intervalMs ?? 60000) / 60000),
              pollCount: c.poll?.count ?? 10,
              pollSilentMin: Math.round((c.poll?.silentAfterMs ?? 300000) / 60000),
              imageMaxPerTurn: c.image?.maxPerTurn ?? 3,
            }));
          }
        } catch (e) { setErr(String(e.message || e)); }
      }, []);

      useEffect(() => { load(); loadCatalog(); loadSteamBindings(); }, [load, loadCatalog, loadSteamBindings]);
      // 换服务商或模型后重拉档位；跟随默认时不需要
      useEffect(() => {
        if (form.followModel) return;
        loadReasoning(form.modelProvider, form.modelId);
      }, [form.followModel, form.modelProvider, form.modelId, loadReasoning]);
      useEffect(() => {
        const t = setInterval(load, 8000);
        return () => clearInterval(t);
      }, [load]);

      /** 统一的配置保存。只提交变化的那一段，符合后端 PATCHABLE 白名单。 */
      const saveConfig = async (patch) => {
        setSaving(true); setErr(""); setMsg("");
        try {
          const r = await fetch(API + "/config", {
            method: "POST", credentials: "same-origin",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ patch }),
          });
          const d = await r.json();
          if (!d.ok) throw new Error(d.error || "保存失败");

          // 把刚提交的值合并回本地 form。
          //
          // 为什么必须手动合并：load() 里有 loadedOnce 守卫，只在首次加载时回填，
          // 目的是不覆盖用户正在输入的内容。但保存成功后的回填恰恰应该发生 ——
          // 少了这一步，下拉框的值变了、后端也存了，界面却渲染回旧值，
          // 看起来就像「点了没反应」。
          setForm((f) => {
            const next = { ...f };
            const e = patch.escalation ?? {}, t = patch.takeover ?? {};
            const rp = patch.reply ?? {}, ac = patch.access ?? {}, ow = patch.owner ?? {};

            if (e.shadowMode !== undefined) { next.shadowMode = e.shadowMode; next.autoReply = !e.shadowMode; }
            if (t.resumeMode !== undefined) next.resumeMode = t.resumeMode;
            if (t.cooldownMs !== undefined) next.cooldownMin = Math.round(t.cooldownMs / 60000);

            if (rp.debounceMs !== undefined) next.debounceSec = Math.round(rp.debounceMs / 1000 * 10) / 10;
            if (rp.splitByComma !== undefined) next.splitByComma = rp.splitByComma;
            if (rp.maxChars !== undefined) next.maxChars = rp.maxChars;
            if (Array.isArray(rp.humanDelayMs)) { next.delayMin = rp.humanDelayMs[0]; next.delayMax = rp.humanDelayMs[1]; }

            const rt = patch.rate ?? {};
            if (rt.segmentMinMs !== undefined) next.segmentMinMs = rt.segmentMinMs;
            if (rt.segmentMaxMs !== undefined) next.segmentMaxMs = rt.segmentMaxMs;
            if (rt.segmentPerCharMs !== undefined) next.segmentPerCharMs = rt.segmentPerCharMs;
            if (patch.model !== undefined) {
              const m = patch.model;
              if (!m || !m.provider) { next.followModel = true; next.modelProvider = ""; next.modelId = ""; next.modelEffort = ""; }
              else { next.followModel = false; next.modelProvider = m.provider; next.modelId = m.model; next.modelEffort = m.reasoningEffort ?? ""; }
            }

            if (patch.persona?.externalRule !== undefined) next.personaRule = patch.persona.externalRule;

            if (ac.privateMode !== undefined) next.privateMode = ac.privateMode;
            if (ac.groupMode !== undefined) next.groupMode = ac.groupMode;
            if (rp.group !== undefined) next.groupReply = rp.group;
            if (Array.isArray(ac.allowIds)) { next.allowIds = ac.allowIds; next.allowIdsText = ac.allowIds.join(', '); }

            if (Array.isArray(e.riskKeywords)) { next.riskKeywords = e.riskKeywords; next.riskKeywordsText = e.riskKeywords.join(', '); }

            if (ow.displayName !== undefined) next.ownerName = ow.displayName;
            if (Array.isArray(ow.aliases)) { next.ownerAliases = ow.aliases; next.ownerAliasesText = ow.aliases.join(', '); }

            return next;
          });

          setMsg(d.hot ? "已保存并生效" : "已保存（部分项需重载插件）");
          await load();
        } catch (e) { setErr(String(e.message || e)); }
        finally { setSaving(false); }
      };

      const patch = async (key, value) => {
        if (key === "shadowMode") return saveConfig({ escalation: { shadowMode: value } });
        if (key === "autoReply") return saveConfig({ escalation: { shadowMode: !value } });
        if (key === "resumeMode") return saveConfig({ takeover: { resumeMode: value } });
        if (key === "cooldownMin") return saveConfig({ takeover: { cooldownMs: Number(value) * 60000 } });
        if (key === "debounceSec") return saveConfig({ reply: { debounceMs: Math.round(Number(value) * 1000) } });
        if (key === "splitByComma") return saveConfig({ reply: { splitByComma: value } });
        if (key === "maxChars") return saveConfig({ reply: { maxChars: Number(value) } });
        if (key === "delayMin") return saveConfig({ reply: { humanDelayMs: [Number(value), form.delayMax] } });
        if (key === "delayMax") return saveConfig({ reply: { humanDelayMs: [form.delayMin, Number(value)] } });
        // 勾选框必须先在本地翻转，再去保存。
        //
        // 原来的写法：勾上时 saveConfig({model:null}) 会通过合并逻辑把 followModel 设回 true；
        // 但取消勾选直接返回 Promise.resolve()，什么都不做 —— 于是勾选框永远弹不回来。
        // 现在两向都先改本地 state，界面立刻响应；勾上时再顺手落盘。
        if (key === "followModel") {
          if (value) {
            setForm((f) => ({ ...f, followModel: true }));
            return saveConfig({ model: null });
          }
          const firstGroup = (catalog.groups ?? [])[0];
          setForm((f) => ({
            ...f,
            followModel: false,
            modelProvider: f.modelProvider || firstGroup?.id || "",
            modelId: f.modelId || firstGroup?.models?.[0]?.id || "",
          }));
          setDirty(true);
          return undefined;
        }
        if (key === "segmentMinMs") return saveConfig({ rate: { segmentMinMs: Number(value) } });
        if (key === "segmentMaxMs") return saveConfig({ rate: { segmentMaxMs: Number(value) } });
        if (key === "segmentPerCharMs") return saveConfig({ rate: { segmentPerCharMs: Number(value) } });
        if (key === "privateMode") return saveConfig({ access: { privateMode: value } });
        if (key === "groupMode") return saveConfig({ access: { groupMode: value } });
        if (key === "groupReply") return saveConfig({ reply: { group: value } });
        return undefined;
      };

      const splitList = (s) => String(s || "").split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean);
      /**
       * 保存条上的「保存设置」：把整张表单一次性提交。
       *
       * 为什么不复用单个 patch()：那套是逐项即时保存，适合开关这种
       * 「点了就该立刻生效」的东西；但输入框（白名单、关键词、名字）
       * 更适合填完一起提交，中途每敲一个字就发一次请求既浪费也容易写坏配置。
       */
      const saveAll = async () => {
        const splitListSafe = (v) => String(v || "").split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean);
        const patch = {
          owner: { displayName: form.ownerName, aliases: splitListSafe(form.ownerAliasesText) },
          access: {
            privateMode: form.privateMode,
            groupMode: form.groupMode,
            allowIds: splitListSafe(form.allowIdsText),
          },
          reply: {
            debounceMs: Math.round(Number(form.debounceSec) * 1000),
            splitByComma: form.splitByComma,
            maxChars: Number(form.maxChars),
            group: form.groupReply,
            humanDelayMs: [Number(form.delayMin), Number(form.delayMax)],
          },
          rate: {
            segmentMinMs: Number(form.segmentMinMs),
            segmentMaxMs: Number(form.segmentMaxMs),
            segmentPerCharMs: Number(form.segmentPerCharMs),
          },
          takeover: {
            resumeMode: form.resumeMode,
            cooldownMs: Number(form.cooldownMin) * 60000,
          },
          escalation: {
            shadowMode: form.shadowMode,
            riskKeywords: splitListSafe(form.riskKeywordsText),
          },
          persona: { externalRule: form.personaRule },
          search: { enabled: form.searchEnabled, apiKey: form.searchApiKey, maxResults: Number(form.searchMaxResults) },
          weather: {
            enabled: form.weatherEnabled, apiHost: form.weatherHost, apiKey: form.weatherKey,
            city: form.weatherCity, latitude: Number(form.weatherLat), longitude: Number(form.weatherLon),
          },
          steam: {
            enabled: form.steamEnabled, apiKey: form.steamKey,
            cacheTtlMs: Number(form.steamCacheMin) * 60000, withGames: form.steamWithGames,
          },
          memes: {
            enabled: form.memesEnabled, autoCollect: form.memesAutoCollect,
            requireApproval: form.memesRequireApproval,
          },
          image: {
            enabled: form.imageEnabled, provider: form.imageProvider || "doubao",
            model: form.imageModel || "image-gen",
            timeoutMs: Number(form.imageTimeoutSec) * 1000, maxPerTurn: Number(form.imageMaxPerTurn),
          },
        };
        patch.poll = {
          enabled: form.pollEnabled,
          intervalMs: Number(form.pollIntervalMin) * 60000,
          count: Number(form.pollCount),
          silentAfterMs: Number(form.pollSilentMin) * 60000,
        };
        // 只有非「跟随默认」时才提交 model；否则提 null（后端认这个语义）
        patch.model = form.followModel
          ? null
          : { provider: form.modelProvider.trim(), model: form.modelId.trim(),
              ...(form.modelEffort.trim() ? { reasoningEffort: form.modelEffort.trim() } : {}) };

        setSaving(true); setErr(""); setMsg("");
        try {
          const r = await fetch(API + "/config", {
            method: "POST", credentials: "same-origin",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ patch }),
          });
          const d = await r.json();
          if (!d.ok) throw new Error(d.error || "保存失败");
          setDirty(false);
          setMsg(d.hot ? "已保存并生效" : "已保存，需要重载插件后生效");

          // 强制下一次 load() 重新回填表单。
          //
          // load() 的回填带 loadedOnce 守卫（只填一次，避免覆盖正在输入的内容），
          // 保存后再调 load() 不会回填 —— 界面一直显示保存前的旧值，
          // 用户看到的就是「点了保存没反应」。磁盘其实已经写对了。
          //
          // 保存刚成功，没有「正在输入」需要保护，所以放开守卫让服务端值覆盖一遍，
          // 界面就和磁盘一致了。
          loadedOnce.current = false;
          await load();
        } catch (e) { setErr(String(e.message || e)); }
        finally { setSaving(false); }
      };

      const saveAllowIds = () => saveConfig({ access: { allowIds: splitList(form.allowIdsText) } });
      const saveRiskKeywords = () => saveConfig({ escalation: { riskKeywords: splitList(form.riskKeywordsText) } });
      const saveOwner = () => saveConfig({ owner: { displayName: form.ownerName, aliases: splitList(form.ownerAliasesText) } });

      const act = async (action, extra = {}) => {
        setBusy(true); setErr(""); setMsg("");
        try {
          const r = await fetch(API + "/action", {
            method: "POST", credentials: "same-origin",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ action, ...extra }),
          });
          const d = await r.json();
          if (!d.ok) throw new Error(d.error || "操作失败");
          setMsg("已执行：" + action);
          await load();
        } catch (e) { setErr(String(e.message || e)); }
        finally { setBusy(false); }
      };

      if (!state) {
        return h("div", { className: "wa" },
          h("div", { className: "row" },
            h("h2", null, "微信分身"),
            h("button", {
              className: "ghost icon",
              title: "在 GitHub 上查看项目",
              "aria-label": "在 GitHub 上查看项目",
              onClick: () => window.open(REPO_URL, "_blank", "noopener,noreferrer"),
            },
              h("svg", {
                width: "16", height: "16", viewBox: "0 0 16 16",
                fill: "currentColor", "aria-hidden": "true",
              },
                h("path", {
                  fillRule: "evenodd",
                  d: "M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.012 8.012 0 0 0 16 8c0-4.42-3.58-8-8-8z",
                }),
              ),
            )),
          err ? h("div", { className: "msg err" }, err) : h("p", { className: "sub" }, "加载中…"));
      }

      // ── 首次配置 / 未连接：两屏拦截 ──────────────────────────────
      // 参照 dsh-wechat-access 的做法。新装完插件不该看到一堆空设置卡片，
      // 连不上时不该看到所有按钮都点了没反应的完整面板 —— 那样只会更困惑。

      if (state.missingConfig) {
        return h("div", { className: "wa" },
          h("div", null,
            h("h2", null, "微信分身 · 首次配置"),
            h("p", { className: "sub" }, "先在电脑上把 agent-wechat 跑起来并扫码登录，然后到命令行执行 wx tokens create 拿一个 token。这一步只写配置文件，不启动任何东西。")),

          h(Card, { title: "还没装 agent-wechat？先做这四步" },
            h("div", { className: "hint", style: { marginTop: 0 } },
              "这个插件不会自己下载或启动微信客户端。它需要电脑上已有一个 agent-wechat 守护进程在跑。"),
            h("ol", { style: { margin: "8px 0 0", paddingLeft: 20, lineHeight: 1.9 } },
              h("li", null, "下载安装：agent-wechat 桌面端，或命令行 npm i -g @agent-wechat/cli"),
              h("li", null, "打开桌面端或执行 wx serve，让它保持运行"),
              h("li", null, "用手机微信扫码登录，确认账号状态是「在线」"),
              h("li", null,
                "执行 wx tokens create dsh-wechat-assistant --accounts '*' --scopes read --scopes send --scopes media --scopes read-state，把输出的 token 填到下面")),
            h("div", { className: "hint", style: { marginTop: 8 } },
              "详细命令见项目 README 的「配置教程」。")),

          h(Card, { title: "agent-wechat 守护进程" },
            h("div", { className: "row" },
              h("div", null,
                h("div", { className: "lbl" }, "服务地址"),
                h("div", { className: "hint" }, "默认 http://127.0.0.1:6174/v1；只允许本机回环地址")),
              h("input", {
                type: "text", value: boot.baseUrl, placeholder: "http://127.0.0.1:6174/v1",
                onChange: (e) => setBoot((b) => ({ ...b, baseUrl: e.target.value })),
              })),
            h("div", { className: "row" },
              h("div", null,
                h("div", { className: "lbl" }, "API token"),
                h("div", { className: "hint" }, "64 位十六进制。只授予 read / send / media / read-state 即可，不需要 admin")),
              h("input", {
                type: "text", value: boot.token, placeholder: "wx tokens create 的输出",
                onChange: (e) => setBoot((b) => ({ ...b, token: e.target.value })),
              })),
            h("div", { className: "row" },
              h("div", null,
                h("div", { className: "lbl" }, "账号 ID（可留空）"),
                h("div", { className: "hint" }, "留空则自动选当前在线的账号；多账号才需要填")),
              h("input", {
                type: "text", value: boot.accountId, placeholder: "可留空",
                onChange: (e) => setBoot((b) => ({ ...b, accountId: e.target.value })),
              }))),

          h(Card, { title: "管理员（可留空）" },
            h("div", { className: "row" },
              h("div", null,
                h("div", { className: "lbl" }, "管理员微信号"),
                h("div", { className: "hint" }, "用另一个号私聊它来指挥；留空就用文件传输助手，之后随时能改")),
              h("input", {
                type: "text", value: boot.ownerIds.join(", "), placeholder: "可留空",
                onChange: (e) => setBoot((b) => ({ ...b, ownerIds: e.target.value.split(/[,\s]+/).filter(Boolean) })),
              }))),

          h("div", { className: "row" },
            h("button", { onClick: runBootstrap, disabled: booting || !boot.token.trim() },
              booting ? "生成中…" : "生成配置")),
          h("div", { className: "hint" }, "生成配置后需要重载插件才会连上守护进程。"),
          msg ? h("div", { className: "msg" }, msg) : null,
          err ? h("div", { className: "msg err" }, err) : null,
        );
      }

      if (state.loginPending) {
        return h("div", { className: "wa" },
          h("div", {
            className: "msg",
            style: { fontSize: "15px", fontWeight: 600, padding: "12px 14px", lineHeight: 1.7 },
          }, "📱 还没连上微信。", h("br"), "插件连不到 agent-wechat 守护进程，或者那个账号还没登录。"),
          h(Card, { title: "接下来按这个顺序查" },
            h("ol", { style: { margin: 0, paddingLeft: 20, lineHeight: 1.9 } },
              h("li", null, "确认电脑上 agent-wechat 已经在跑（任务栏有图标）"),
              h("li", null, "确认手机上微信已扫码登录，账号状态是「在线」"),
              h("li", null, "确认 API token 是 wx tokens create 生成的那一个"),
              h("li", null, "改完配置后重载插件"))),
          h(Card, { title: "配置地址对不对" },
            h("div", { className: "hint", style: { marginTop: 0 } },
              "服务地址应为 http://127.0.0.1:6174/v1，端口要和守护进程实际监听一致。只允许本机回环。")),
          state.bootError ? h(Card, { title: "连接报错" },
            h("div", { className: "msg err" }, String(state.bootError))) : null,
          err ? h("div", { className: "msg err" }, err) : null,
          msg ? h("div", { className: "msg" }, msg) : null,
        );
      }

      // ── 模型选择器需要的派生值 ──────────────────────────────────
      // 全部现算：目录变了、form 变了都会自然跟着变。
      const providerGroups = catalog.groups ?? [];
      const providerNames = providerGroups.map((g) => g.id);

      // 下拉框显示的必须是 form 里真正存着的值。
      // 以前这里是「找不到就退回列表第一项」：面板显示一个合法组合，
      // form 里揣着另一个，保存时写下去的既不是看到的也不是想要的。
      const storedProviderMissing = Boolean(form.modelProvider && !providerNames.includes(form.modelProvider));
      const activeProvider = form.modelProvider || (providerGroups[0]?.id ?? "");
      const modelsForProvider = providerGroups.find((g) => g.id === activeProvider)?.models ?? [];
      const storedModelMissing = Boolean(form.modelId && !modelsForProvider.some((m) => m.id === form.modelId));
      const activeModel = form.modelId || (modelsForProvider[0]?.id ?? "");

      const defaultLabel = catalog.default && catalog.default.provider
        ? catalog.default.provider + " / " + catalog.default.model
          + (catalog.default.reasoningEffort ? " · 推理 " + catalog.default.reasoningEffort : "")
        : "（未设置）";
      const totalModels = providerGroups.reduce((sum, g) => sum + g.models.length, 0);

      // 已存的组合是不是真的存在？不存在时下拉框会显示成「失效项」，
      // 让人一眼看出配置是坏的，而不是看到一个被悄悄替换掉的合法值。
      const storedModelInvalid = Boolean(!form.followModel && (storedProviderMissing || storedModelMissing));

      // 只有当前这组 provider/model 的菜单才算数：
      // 请求还在路上时不能拿上一组的档位凑数，那正是「显示一个、存下去另一个」的老毛病。
      const reasoningEfforts = reasoning.provider === activeProvider && reasoning.model === activeModel
        ? (reasoning.efforts ?? [])
        : [];

      const connected = state.connected === true;
      const shadow = state.shadowMode === true;
      const waiting = state.escalations?.waiting ?? 0;
      const s = state.stats ?? {};

      return h("div", { className: "wa" },
        // 标题与状态
        h("div", { className: "row" },
          h("div", null,
            h("h2", null, "微信分身"),
            h("p", { className: "sub" }, "替你在微信里对外沟通；拿不准的事转到文件传输助手等你决定。")),
          h("div", { style: { display: "flex", gap: 6, alignItems: "center" } },
            h(Badge, { kind: connected ? "ok" : "bad" }, connected ? "已连接" : "未连接"),
            h(Badge, { kind: shadow ? "warn" : "ok" }, shadow ? "影子模式" : "自动代回"),
            waiting > 0 ? h(Badge, { kind: "warn" }, `待办 ${waiting}`) : null,
            h("button", {
              className: "ghost icon",
              title: "在 GitHub 上查看项目",
              "aria-label": "在 GitHub 上查看项目",
              onClick: () => window.open(REPO_URL, "_blank", "noopener,noreferrer"),
            },
              h("svg", {
                width: "16", height: "16", viewBox: "0 0 16 16",
                fill: "currentColor", "aria-hidden": "true",
              },
                h("path", {
                  fillRule: "evenodd",
                  d: "M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.012 8.012 0 0 0 16 8c0-4.42-3.58-8-8-8z",
                }),
              ),
            ))),

        err ? h("div", { className: "msg err" }, err) : null,
        msg ? h("div", { className: "msg" }, msg) : null,

        // 配置教程：默认折叠，不占面板空间；点开照着做。
        FoldCard({
          title: "配置教程",
          badge: h(Badge, { kind: "" }, "先看这里"),
          open: guideOpen,
          onToggle: () => setGuideOpen((v) => !v),
          children: h("div", { style: { display: "flex", flexDirection: "column", gap: 10 } },

            h("div", null,
              h("div", { className: "lbl" }, "① 让守护进程跑起来"),
              h("div", { className: "hint" }, "终端里执行 wx serve，再 wx auth login 登录微信，wx status 确认 connection: online。没这一步后面都白搭。")),

            h("div", null,
              h("div", { className: "lbl" }, "② 建一个专用 token"),
              h("div", { className: "hint mono" }, "wx tokens create dsh-wechat-assistant --accounts '*' --scopes read --scopes send --scopes media --scopes read-state"),
              h("div", { className: "hint" }, "首次配置时把返回的 token 填进配置向导（或 ~/.dsh-wechat-assistant/config.json），服务地址填 http://127.0.0.1:6174/v1。")),

            h("div", null,
              h("div", { className: "lbl" }, "③ 先保持影子模式，别急着自动回"),
              h("div", { className: "hint" }, "默认开着。别人发消息时只把草稿发到文件传输助手，你回「发」才真发出去。先观察几天语气像不像你。")),

            h("div", null,
              h("div", { className: "lbl" }, "④ 挑人：会话设置"),
              h("div", { className: "hint" }, "系统默认谁都不自动回。到「会话设置」里展开某个人，打开「自动回复」，选好关系、填说话语气。只给你真正想让它回的人开。")),

            h("div", null,
              h("div", { className: "lbl" }, "⑤ 绑账号：Steam / 天气"),
              h("div", { className: "hint" }, "Steam 卡片里绑你自己的账号（被问「在干嘛」才答得出）；会话设置里绑对方账号（被问「他在玩什么」才答得出）。天气填和风 API Key 和城市。")),

            h("div", null,
              h("div", { className: "lbl" }, "⑥ 觉得像你了，再关影子模式"),
              h("div", { className: "hint" }, "到「核心开关」关掉影子模式。之后普通消息直接回，涉及钱、合同、承诺的仍会转到文件传输助手等你。")),

            h("div", null,
              h("div", { className: "lbl" }, "⑦ 手机上怎么指挥"),
              h("div", { className: "hint" }, "文件传输助手里回：发 / 改：内容 / 我自己来 / #恢复 / #状态。多条待办时要带工单号（如 #E12 发），它不会猜。")),

            h("div", { className: "msg" }, "完整文档见项目 README。所有设置保存即生效，不用重启插件。"),
          ),
        }),

        // 影子模式说明
        shadow ? h(Card, { title: "当前是影子模式" },
          h("div", { className: "hint", style: { marginTop: 0 } },
            "所有回复只会以草稿形式发到文件传输助手，不会自动发给对方。"),
          h("div", { className: "hint" },
            "确认语气像你之后，在「核心开关」里关掉影子模式即可开始自动代回。")) : null,

        // 连接信息
        h(Card, { title: "连接" },
          h("div", { className: "kv" }, h("span", null, "账号"), h("span", { className: "mono" }, state.selfId || "—")),
          h("div", { className: "kv" }, h("span", null, "恢复策略"), h("span", null,
            state.resumeMode === "manual_only" ? "手动（#恢复 才继续）" : "冷却后自动")),
          h("div", { className: "kv" }, h("span", null, "风格语料"), h("span", null, `${state.styleSamples ?? 0} 条`)),
          state.bootError ? h("div", { className: "msg err" }, state.bootError) : null),

        // 统计
        h(Card, { title: "运行统计" },
          h("div", { className: "kv" }, h("span", null, "收到外部消息"), h("span", null, s.externalSeen ?? 0)),
          h("div", { className: "kv" }, h("span", null, "AI 回显（已忽略）"), h("span", null, s.aiEchoes ?? 0)),
          h("div", { className: "kv" }, h("span", null, "主人接管"), h("span", null, s.takeovers ?? 0)),
          h("div", { className: "kv" }, h("span", null, "挂起等决定"), h("span", null, s.escalations ?? 0)),
          h("div", { className: "kv" }, h("span", null, "出站拦截"), h("span", null, s.blocked ?? 0)),
          h("div", { className: "kv" }, h("span", null, "已发送"), h("span", null, s.sent ?? 0))),

        // 待办工单
        h(Card, { title: `待你决定（${waiting}）` },
          waiting === 0
            ? h("div", { className: "hint", style: { marginTop: 0 } }, "没有待处理的事。")
            : h("table", null,
                h("tbody", null, (state.escalations?.tickets ?? []).map((t) =>
                  h("tr", { key: t.escalationId },
                    h("td", { className: "mono" }, "#" + t.escalationId),
                    h("td", null, t.target),
                    h("td", { className: "hint" }, String(t.summary || "").slice(0, 30)),
                    h("td", null, Math.round((t.ageMs ?? 0) / 60000) + " 分钟")))))),
          h("div", { className: "hint" }, "去手机微信「文件传输助手」里回复「发」或「改：…」即可批复。"),

        // 会话接管情况
        (state.sessions ?? []).length
          ? h(Card, { title: "会话状态" },
              h("table", null, h("tbody", null,
                state.sessions.slice(0, 12).map((x) =>
                  h("tr", { key: x.chatId },
                    h("td", { className: "mono" }, String(x.chatId).slice(0, 22)),
                    h("td", null, x.state),
                    h("td", null, x.inCooldown ? "冷却中" : "—"),
                    h("td", null,
                      x.state === "human_takeover"
                        ? h("button", { className: "ghost", onClick: () => act("resume", { chatId: x.chatId }), disabled: busy }, "恢复")
                        : h("button", { className: "ghost", onClick: () => act("pause", { chatId: x.chatId }), disabled: busy }, "暂停")))))))
          : null,

        // ── 可编辑配置 ──────────────────────────────────────────
        // 之前这里只有只读状态，用户装完什么都改不了。
        // 这一段补上真正能操作的开关与输入框。
        // ── 模型 ────────────────────────────────────────────────
        h(Card, { title: "模型" },
          rowSwitch("跟随宿主默认", "开着就用 DSH 全局默认模型（当前：" + defaultLabel + "）；关掉后可选下面的任意模型",
            form.followModel, (v) => patch("followModel", v), saving),

          form.followModel ? null : h("div", null,
            // 服务商
            h("div", { className: "row" },
              h("div", null,
                h("div", { className: "lbl" }, "服务商"),
                h("div", { className: "hint" }, "共 " + providerGroups.length + " 个可用服务商，合计 " + totalModels + " 个模型")),
              h("select", {
                value: activeProvider,
                onChange: (e) => {
                  // 换服务商必须把模型重置成新服务商的第一个。
                  // 否则旧服务商的模型 ID 会留在 form 里 ——
                  // 那就是「面板看着正常、存下去是坏组合」的来源。
                  const next = e.target.value;
                  const models = providerGroups.find((g) => g.id === next)?.models ?? [];
                  setDirty(true);
                  setForm((prev) => ({ ...prev, modelProvider: next, modelId: models[0]?.id ?? "", modelEffort: "" }));
                },
              },
                providerGroups.length === 0
                  ? h("option", { key: "__none__", value: "" }, "（宿主没有返回任何服务商）")
                  : null,
                // 存着的服务商在宿主目录里没了：把它作为一项显示出来，
                // 别让下拉框默默跳到第一个 —— 那看起来像「已选中」。
                storedProviderMissing
                  ? h("option", { key: "__missing_provider__", value: form.modelProvider }, form.modelProvider + "（宿主已无此服务商）")
                  : null,
                providerGroups.map((g) => h("option", { key: g.id, value: g.id }, g.name + "（" + g.models.length + "）")),
              )),

            // 模型
            h("div", { className: "row" },
              h("div", null,
                h("div", { className: "lbl" }, "模型"),
                h("div", { className: "hint" }, "列表来自宿主实时目录，服务商增减模型时无需更新插件")),
              h("select", {
                value: activeModel,
                onChange: (e) => {
                  setDirty(true);
                  setForm((prev) => ({ ...prev, modelId: e.target.value, modelEffort: "" }));
                },
              },
                modelsForProvider.length === 0
                  ? h("option", { key: "__none__", value: "" }, "（该服务商没有模型）")
                  : null,
                storedModelMissing
                  ? h("option", { key: "__missing_model__", value: form.modelId }, form.modelId + "（宿主已无此模型）")
                  : null,
                modelsForProvider.map((m) => h("option", { key: m.id, value: m.id }, m.name)),
              )),

            // 推理档位
            h("div", { className: "row" },
              h("div", null,
                h("div", { className: "lbl" }, "推理等级"),
                h("div", { className: "hint" },
                  reasoning.supported === false
                    ? "这个模型不支持调推理等级"
                    : "留空 = 服务商默认" + (reasoning.defaultEffort ? "（" + reasoning.defaultEffort + "）" : ""))),
              reasoning.supported === false
                ? h("span", { className: "hint" }, "—")
                : h("select", {
                    value: form.modelEffort,
                    onChange: (e) => { setDirty(true); setForm((prev) => ({ ...prev, modelEffort: e.target.value })); },
                  },
                    h("option", { key: "__default__", value: "" }, "服务商默认"),
                    reasoningEfforts.map((r) => h("option", { key: r.id, value: r.id }, r.name)),
                  )),

            storedModelInvalid
              ? h("div", { className: "msg err" },
                  "当前存着的组合在宿主目录里已不存在（" + form.modelProvider + " / " + form.modelId + "），重新选一个再保存。")
              : null,
          )),

        h(Card, { title: "核心开关" },
          rowSwitch("影子模式", "开 = 只起草不发出去。确认语气像你之后再关",
            form.shadowMode, (v) => patch("shadowMode", v), saving),
          rowSwitch("自动代回", "关掉后所有消息都挂起等你决定",
            form.autoReply, (v) => patch("autoReply", v), saving),
          rowSelect("主人接管后", "你亲自说话了，它怎么办",
            form.resumeMode,
            [["manual_only", "永久静默，直到我说 #恢复"], ["auto_after_cooldown", "冷却后自动恢复"]],
            (v) => patch("resumeMode", v), saving),
          rowNumber("冷却时长（分钟）", "auto_after_cooldown 模式下多久后恢复",
            form.cooldownMin, 1, 1440, (v) => patch("cooldownMin", v), saving)),

        h(Card, { title: "回复节奏" },
          // 这是「多久回一次」的总开关。
          //
          // 单位用秒不用毫秒：想设「一分钟回一次」时，填 60 比填 60000 直观。
          // 上限 600 秒：再长就不像在聊天了。
          h("div", { className: "hint", style: { marginTop: 0 } },
            "收到消息后先攒着，等这段时间过去再统一回。"
            + "期间对方连发的几句会合并成一轮，不会一句一回。"),
          rowNumber("等待多久再回（秒）", "设成 60 就是「一分钟回一次」；0 = 立刻回",
            form.debounceSec, 0, 600, (v) => patch("debounceSec", v), saving),
          h("div", { className: "row" },
            h("div", null,
              h("div", { className: "lbl" }, "常用预设"),
              h("div", { className: "hint" }, "点一下立即保存生效")),
            h("div", { style: { display: "flex", gap: 6, flexWrap: "wrap" } },
              ...[["立刻", 0], ["2 秒", 2], ["10 秒", 10], ["30 秒", 30], ["1 分钟", 60], ["5 分钟", 300]]
                .map(([label, sec]) => h("button", {
                  key: label,
                  className: form.debounceSec === sec ? "" : "ghost",
                  onClick: () => patch("debounceSec", sec),
                }, label)))),
          rowSwitch("按逗号分条", "真人在微信里通常一句一发",
            form.splitByComma, (v) => patch("splitByComma", v), saving),
          rowNumber("单条字数上限", "超过就拆成多条",
            form.maxChars, 100, 4000, (v) => patch("maxChars", v), saving),
          rowNumber("拟人延迟下限（毫秒）", "两条之间的最小停顿",
            form.delayMin, 0, 60000, (v) => patch("delayMin", v), saving),
          rowNumber("拟人延迟上限（毫秒）", "两条之间的最大停顿",
            form.delayMax, 0, 120000, (v) => patch("delayMax", v), saving),
          h("div", { style: { height: 1, background: "var(--dsw-alias-border-l2)", margin: "4px 0" } }),
          h("div", { className: "hint" },
            "下面三项决定「按字数算要打多久」。最终停顿取两者较大值，长句自然停得更久。"),
          rowNumber("打字时长基准（毫秒）", "下一段再短也至少停这么久",
            form.segmentMinMs, 0, 30000, (v) => patch("segmentMinMs", v), saving),
          rowNumber("打字时长上限（毫秒）", "再长也封顶，避免卡太久",
            form.segmentMaxMs, 0, 60000, (v) => patch("segmentMaxMs", v), saving),
          rowNumber("每字追加（毫秒）", "每多一个字多停多久",
            form.segmentPerCharMs, 0, 500, (v) => patch("segmentPerCharMs", v), saving)),

        // 轮询兜底：事件流之外的补漏。间隔可调，面板上要看得见。
        h(Card, { title: "消息兜底" },
          h("div", { className: "hint", style: { marginTop: 0 } },
            "微信事件流偶尔会漏消息（断线、重启、daemon 抖动）。开着兜底，"
            + "系统会按下面的间隔主动查一遍最近会话，把漏掉的补进来。"),

          rowSwitch("开启兜底轮询", "关掉就只能靠事件流，漏了不会补",
            form.pollEnabled, (v) => patch("pollEnabled", v), saving),

          rowNumber("检查间隔（分钟）", "多久查一次。太密会频繁请求 daemon",
            form.pollIntervalMin, 1, 60, (v) => patch("pollIntervalMin", v), saving),

          rowNumber("每次查几条", "每个会话往回看多少条消息",
            form.pollCount, 1, 50, (v) => patch("pollCount", v), saving),

          rowNumber("超时只归档（分钟）", "补到比这更旧的消息只存档、不回复——回一条十分钟前的消息比漏掉更糟",
            form.pollSilentMin, 1, 1440, (v) => patch("pollSilentMin", v), saving),

          // 运行状态：能直接看出轮询有没有真的在跑。
          state.poll
            ? h("div", null,
                h("div", { className: "kv" }, h("span", null, "已运行"),
                  h("span", null, `${state.poll.runs ?? 0} 轮`)),
                h("div", { className: "kv" }, h("span", null, "上次检查"),
                  h("span", null, state.poll.lastPollAt
                    ? new Date(state.poll.lastPollAt).toLocaleTimeString()
                    : "—")),
                h("div", { className: "kv" }, h("span", null, "覆盖会话"),
                  h("span", null, `${state.poll.lastTargets ?? 0} 个`)),
                h("div", { className: "kv" }, h("span", null, "上次补到"),
                  h("span", null, `${state.poll.lastAppended ?? 0} 条`)))
            : null),

        h(Card, { title: "谁可以自动回复" },
          h("div", { className: "hint", style: { marginTop: 0 } },
            "白名单为空 = 谁都不自动回。这是安全默认，测试时先加一个自己人。"),
          rowSelect("私聊", "陌生人发消息怎么处理",
            form.privateMode,
            [["allowlist", "仅白名单"], ["all", "全部回复"], ["disabled", "完全忽略"]],
            (v) => patch("privateMode", v), saving),
          rowSelect("群聊访问范围", "哪些群允许插件读取并参与回复",
            form.groupMode,
            [["allowlist", "仅白名单群"], ["all", "所有群"], ["disabled", "完全关闭群聊"]],
            (v) => patch("groupMode", v), saving),
          rowSelect("群聊回复条件", "群已通过访问范围检查后，满足什么条件才回复",
            form.groupReply,
            [["off", "不回复"], ["mention", "仅被 @"], ["smart", "被 @ 或提及主人名字"], ["all", "全部消息"]],
            (v) => patch("groupReply", v), saving),
          h("div", { className: "row", style: { marginTop: 6 } },
            h("div", null,
              h("div", { className: "lbl" }, "白名单"),
              h("div", { className: "hint" }, `当前 ${form.allowIds.length} 个；逗号分隔，填 wxid_xxx 或 xxx@chatroom`)),
            h("input", {
              type: "text", style: { minWidth: 260 },
              value: form.allowIdsText,
              placeholder: "wxid_abc123456, 12345678@chatroom",
              onChange: (e) => setField("allowIdsText", e.target.value),
            })),
          h("div", { className: "row" },
            h("button", { onClick: saveAllowIds, disabled: saving }, saving ? "保存中…" : "保存白名单"))),

        h(Card, { title: "哪些事必须问你" },
          h("div", { className: "hint", style: { marginTop: 0 } },
            "消息里出现这些词，就不会自动回，直接转给你。"),
          h("div", { className: "row" },
            h("div", null,
              h("div", { className: "lbl" }, "风险关键词"),
              h("div", { className: "hint" }, "逗号分隔")),
            h("input", {
              type: "text", style: { minWidth: 300 },
              value: form.riskKeywordsText,
              placeholder: "报价, 合同, 退款, 转账",
              onChange: (e) => setField("riskKeywordsText", e.target.value),
            })),
          h("div", { className: "row" },
            h("button", { onClick: saveRiskKeywords, disabled: saving }, saving ? "保存中…" : "保存关键词"))),

        h(Card, { title: "你的身份" },
          h("div", { className: "row" },
            h("div", null,
              h("div", { className: "lbl" }, "你的名字"),
              h("div", { className: "hint" }, "分身对外会以这个名字自称")),
            h("input", {
              type: "text",
              value: form.ownerName,
              placeholder: "你的名字",
              onChange: (e) => setField("ownerName", e.target.value),
            })),
          h("div", { className: "row" },
            h("div", null,
              h("div", { className: "lbl" }, "别名"),
              h("div", { className: "hint" }, "群里被叫到这些名字时它会接话，逗号分隔")),
            h("input", {
              type: "text", style: { minWidth: 240 },
              value: form.ownerAliasesText,
              placeholder: "老王, 王哥",
              onChange: (e) => setField("ownerAliasesText", e.target.value),
            })),
          h("div", { className: "row" },
            h("button", { onClick: saveOwner, disabled: saving }, saving ? "保存中…" : "保存身份"))),

        // 快捷操作
        // ── 每会话设置 ──────────────────────────────────────────
        // 这是整套系统里最常用的一块：一百多个会话，只有少数人需要自动回。
        // 默认收起，不占地方；展开后每行还能再展开，避免一次铺开几十个输入框。
        FoldCard({
          title: "会话设置",
          badge: (() => {
            const on = convs.filter((c) => c.autoReply).length;
            return h(Badge, { kind: on > 0 ? "ok" : "" },
              `${convs.length} 个会话${on ? `｜已开 ${on}` : ""}`);
          })(),
          open: convsOpen,
          onToggle: () => {
            const next = !convsOpen;
            setConvsOpen(next);
            if (next && convs.length === 0) loadConversations();
          },
          children: h("div", null,
            h("div", { className: "hint", style: { marginTop: 0 } },
              "只有在这里打开的会话才会自动回。没配过的一律不回 —— 这是默认，不用改。"),
            convNote ? h("div", { className: "hint", style: { color: "var(--dsw-alias-state-error-primary)" } }, convNote) : null,

            h("div", { className: "row", style: { margin: "8px 0" } },
              h("input", {
                type: "text",
                style: { flex: 1, minWidth: 180 },
                value: convFilter,
                placeholder: "搜索昵称、备注或会话 ID…",
                onChange: (e) => setConvFilter(e.target.value),
              }),
              h("button", { className: "ghost", onClick: loadConversations, disabled: convLoading },
                convLoading ? "读取中…" : "重新拉取会话")),

            convs.length === 0
              ? h("div", { className: "hint" },
                  convLoading ? "正在读取…" : (state.connected ? "没有会话。点上面「重新拉取会话」。" : "微信未连接，先启动 agent-wechat。"))
              : convs.filter((c) => {
                  const q = convFilter.trim().toLowerCase();
                  if (!q) return true;
                  return String(c.name || "").toLowerCase().includes(q)
                    || String(c.chatId || "").toLowerCase().includes(q)
                    || String(c.note || "").toLowerCase().includes(q);
                }).map((c) => {
                  const expanded = openConv[c.chatId] === true;
                  return h("div", { key: c.chatId, className: "conv" + (c.autoReply ? " on" : "") },
                    // ── 折叠行 ──
                    h("div", { className: "convhead", onClick: () => setOpenConv((m) => ({ ...m, [c.chatId]: !expanded })) },
                      h("input", {
                        type: "checkbox",
                        checked: c.autoReply === true,
                        title: c.autoReply ? "已开启自动回复" : "未开启",
                        onClick: (e) => e.stopPropagation(),
                        onChange: (e) => saveConversation(c.chatId, {
                          autoReply: e.target.checked,
                          relationship: c.relationship,
                          tone: c.tone,
                          note: c.note,
                          escalateAlways: c.escalateAlways,
                        }),
                      }),
                      h("div", { className: "convname" },
                        c.name,
                        c.kind === "group" ? h("span", { className: "convmeta" }, " ·群") : null,
                        c.pinned ? h("span", { className: "convmeta" }, " ·置顶") : null,
                        c.unread > 0 ? h("span", { className: "convmeta" }, ` ·${c.unread}未读`) : null),
                      c.relationship !== "unknown"
                        ? h("span", { className: "convmeta" }, relLabel(c.relationship))
                        : null,
                      c.tone ? h("span", { className: "convmeta" }, "·有语气") : null,
                      c.configured ? null : h("span", { className: "convmeta" }, "·未设置"),
                      h("span", { className: "convmeta" }, expanded ? "▾" : "▸")),

                    // ── 展开的细节 ──
                    expanded ? h("div", { className: "convbody" },
                      h("div", { className: "row" },
                        h("div", { style: { flex: 1, minWidth: 180 } },
                          h("div", { className: "hint" }, "最后一条"),
                          h("div", { style: { fontSize: 12.5 } }, c.last || "（没有消息）")),
                        h("div", null,
                          h("div", { className: "hint" }, "会话 ID"),
                          h("div", { className: "mono", style: { fontSize: 11 } }, c.chatId))),

                      h("div", { className: "row" },
                        h("div", null,
                          h("div", { className: "lbl" }, "与对方的关系"),
                          h("div", { className: "hint" }, "决定称呼、语气和容易踩雷的地方")),
                        h("select", {
                          value: c.relationship,
                          onChange: (e) => patchConv(c.chatId, { relationship: e.target.value }),
                        }, relationshipOptions().map(([v, t]) => h("option", { key: v, value: v }, t)))),

                      h("div", null,
                        h("div", { className: "lbl" }, "说话风格语气"),
                        h("div", { className: "hint" }, "只影响跟这个人说话。留空 = 用全局人格设定"),
                        h("textarea", {
                          value: c.tone,
                          placeholder: "例：正式一点，称呼「张总」；别提私事；回消息控制在一两句。",
                          onChange: (e) => patchConv(c.chatId, { tone: e.target.value }),
                          style: { marginTop: 6 },
                        })),

                      h("div", null,
                        h("div", { className: "lbl" }, "这人是谁"),
                        h("div", { className: "hint" }, "一句话备注，帮分身判断分寸"),
                        h("input", {
                          type: "text", style: { width: "100%", marginTop: 6 },
                          value: c.note,
                          placeholder: "例：老客户，做建材的，说话直",
                          onChange: (e) => patchConv(c.chatId, { note: e.target.value }),
                        })),

                      rowSwitch("这个人的消息一律先问我", "比全局「必问等级」更精确，适合个别敏感对象",
                        c.escalateAlways, (v) => patchConv(c.chatId, { escalateAlways: v }), convLoading),

                      // ── 对方的 Steam 账号 ──
                      (() => {
                        const bound = steamBind.conversations[c.chatId] ?? null;
                        const st = convSteam[c.chatId] ?? { input: "", preview: null, busy: false };
                        const setSt = (patch) => setConvSteam((m) => ({ ...m, [c.chatId]: { ...(m[c.chatId] ?? { input: "", preview: null, busy: false }), ...patch } }));
                        return h("div", null,
                          h("div", { className: "row" },
                            h("div", null,
                              h("div", { className: "lbl" }, "对方的 Steam 账号"),
                              h("div", { className: "hint" },
                                bound
                                  ? `已绑定：${bound.nickname || bound.steamId}`
                                  : "绑了之后被问「他在玩什么」才答得出来")),
                            bound
                              ? h("button", { className: "ghost", onClick: async () => {
                                  try {
                                    const d = await unbindSteam(c.chatId);
                                    if (!d?.ok) setErr(d?.reason || "解绑失败");
                                    await loadSteamBindings();
                                  } catch (e) { setErr(String(e?.message || e)); }
                                } }, "解绑")
                              : null),
                          bound ? null : h("div", null,
                            h("div", { className: "row", style: { marginTop: 6 } },
                              h("input", {
                                type: "text", style: { flex: 1, minWidth: 200 },
                                value: st.input,
                                placeholder: "SteamID64 或主页链接",
                                onChange: (e) => setSt({ input: e.target.value, preview: null }),
                              }),
                              h("button", {
                                className: "ghost", disabled: st.busy || !String(st.input).trim(),
                                onClick: async () => {
                                  setSt({ busy: true });
                                  try {
                                    const d = await resolveSteam(String(st.input).trim());
                                    if (!d.ok) { setSt({ preview: null }); setErr(d.reason || "解析失败"); return; }
                                    setSt({ preview: d });
                                  } catch (e) {
                                    setSt({ preview: null });
                                    setErr(String(e?.message || e));
                                  } finally {
                                    setSt({ busy: false });
                                  }
                                },
                              }, st.busy ? "解析中…" : "解析")),
                            st.preview ? h("div", { className: "row", style: { marginTop: 8 } },
                              h("div", null,
                                h("div", { className: "lbl" }, st.preview.nickname || "（无昵称）"),
                                h("div", { className: "hint mono" }, st.preview.steamId)),
                              h("button", {
                                onClick: async () => {
                                  setSt({ busy: true });
                                  try {
                                    const d = await bindSteam(c.chatId, st.preview.steamId);
                                    if (!d.ok) { setErr(d.reason || "绑定失败"); return; }
                                    setSt({ input: "", preview: null });
                                    await loadSteamBindings();
                                  } catch (e) {
                                    setErr(String(e?.message || e));
                                  } finally {
                                    setSt({ busy: false });
                                  }
                                },
                              }, "确认绑定")) : null));
                      })(),

                      h("div", { className: "row" },
                        h("button", {
                          onClick: () => saveConversation(c.chatId, {
                            autoReply: c.autoReply, relationship: c.relationship,
                            tone: c.tone, note: c.note, escalateAlways: c.escalateAlways,
                          }),
                        }, "保存这个会话"),
                        c.configured
                          ? h("button", { className: "ghost", onClick: () => removeConversation(c.chatId) }, "恢复默认（关闭）")
                          : null)) : null);
                }))}),

        // ── 联网搜索 ────────────────────────────────────────────
        h(Card, { title: "联网搜索" },
          rowSwitch("启用", "分身能查资料、核实对方说的话、看近期新闻",
            form.searchEnabled, (v) => setField("searchEnabled", v), saving),
          form.searchEnabled ? h("div", null,
            h("div", { className: "row" },
              h("div", null,
                h("div", { className: "lbl" }, "API Key"),
                h("div", { className: "hint" }, "留空 = 用宿主的搜索配置；填了走你自己的额度")),
              h("input", {
                type: "password", style: { minWidth: 240 },
                value: form.searchApiKey, placeholder: "可留空",
                onChange: (e) => setField("searchApiKey", e.target.value),
              })),
            rowNumber("每次返回条数", "1–20",
              form.searchMaxResults, 1, 20, (v) => setField("searchMaxResults", v), saving),
          ) : null),

        // ── 天气 ────────────────────────────────────────────────
        h(Card, { title: "天气" },
          rowSwitch("启用", "被问「今天热不热」「要不要带伞」时能直接答",
            form.weatherEnabled, (v) => setField("weatherEnabled", v), saving),
          form.weatherEnabled ? h("div", null,
            h("div", { className: "row" },
              h("div", null, h("div", { className: "lbl" }, "城市名"),
                h("div", { className: "hint" }, "只用于显示，定位靠下面的经纬度")),
              h("input", { type: "text", value: form.weatherCity,
                onChange: (e) => setField("weatherCity", e.target.value) })),
            h("div", { className: "row", style: { marginTop: 8 } },
              h("div", null, h("div", { className: "lbl" }, "API 地址"),
                h("div", { className: "hint" }, "和风等服务的域名")),
              h("input", { type: "text", style: { minWidth: 240 }, value: form.weatherHost,
                placeholder: "devapi.qweather.com",
                onChange: (e) => setField("weatherHost", e.target.value) })),
            h("div", { className: "row", style: { marginTop: 8 } },
              h("div", null, h("div", { className: "lbl" }, "API Key"),
                h("div", { className: "hint" }, "短字符串；填成一句话会被拒")),
              h("input", { type: "password", style: { minWidth: 240 }, value: form.weatherKey,
                placeholder: "可留空", onChange: (e) => setField("weatherKey", e.target.value) })),
            h("div", { className: "row", style: { marginTop: 8 } },
              h("div", null, h("div", { className: "lbl" }, "纬度 / 经度"),
                h("div", { className: "hint" }, "默认北京；改成你实际所在的位置")),
              h("div", { style: { display: "flex", gap: 8 } },
                h("input", { type: "number", step: "0.01", style: { width: 100 },
                  value: form.weatherLat, onChange: (e) => setField("weatherLat", e.target.value) }),
                h("input", { type: "number", step: "0.01", style: { width: 100 },
                  value: form.weatherLon, onChange: (e) => setField("weatherLon", e.target.value) }))),
          ) : null),

        // ── Steam ───────────────────────────────────────────────
        h(Card, { title: "Steam" },
          rowSwitch("启用", "被问「在干嘛」时能说出真实在玩的游戏",
            form.steamEnabled, (v) => setField("steamEnabled", v), saving),
          form.steamEnabled ? h("div", null,
            h("div", { className: "row" },
              h("div", null, h("div", { className: "lbl" }, "Web API Key"),
                h("div", { className: "hint" }, "32 位十六进制，steamcommunity.com/dev/apikey 申请")),
              h("input", { type: "password", style: { minWidth: 260 }, value: form.steamKey,
                placeholder: "32 位十六进制", onChange: (e) => setField("steamKey", e.target.value) })),
            rowNumber("缓存时间（分钟）", "太短会频繁请求，太长状态会过时",
              form.steamCacheMin, 1, 10, (v) => setField("steamCacheMin", v), saving),
            rowSwitch("同时拉游戏时长", "需要 Steam 隐私设置里「游戏详情」公开",
              form.steamWithGames, (v) => setField("steamWithGames", v), saving),

            h("div", { style: { height: 1, background: "var(--dsw-alias-border-l2)", margin: "4px 0" } }),
            h("div", { className: "row" },
              h("div", null,
                h("div", { className: "lbl" }, "我自己的 Steam 账号"),
                h("div", { className: "hint" },
                  steamBind.owner
                    ? `已绑定：${steamBind.owner.nickname || "（无昵称）"}`
                    : "填 SteamID64、主页链接或自定义域名，然后点解析")),
              steamBind.owner
                ? h("button", { className: "ghost", onClick: async () => {
                    try {
                      const d = await unbindSteam("filehelper");
                      if (!d?.ok) setErr(d?.reason || "解绑失败");
                      await loadSteamBindings();
                    } catch (e) { setErr(String(e?.message || e)); }
                  } }, "解绑")
                : null),

            steamBind.owner ? null : h("div", null,
              h("div", { className: "row", style: { marginTop: 6 } },
                h("input", {
                  type: "text", style: { flex: 1, minWidth: 240 },
                  value: steamInput,
                  placeholder: "76561199… 或 steamcommunity.com/id/xxx",
                  onChange: (e) => { setSteamInput(e.target.value); setSteamPreview(null); },
                }),
                h("button", {
                  className: "ghost", disabled: steamBusy || !steamInput.trim(),
                  onClick: async () => {
                    setSteamBusy(true); setErr("");
                    try {
                      const d = await resolveSteam(steamInput.trim());
                      if (!d.ok) { setErr(d.reason || "解析失败"); setSteamPreview(null); return; }
                      setSteamPreview(d);
                    } catch (e) {
                      setErr(String(e?.message || e));
                      setSteamPreview(null);
                    } finally {
                      setSteamBusy(false);
                    }
                  },
                }, steamBusy ? "解析中…" : "解析")),

              // 解析结果先亮出来给人确认，再绑 —— 短域名可能指到陌生人。
              steamPreview ? h("div", { className: "row", style: { marginTop: 8, alignItems: "center" } },
                h("div", null,
                  h("div", { className: "lbl" }, steamPreview.nickname || "（无昵称）"),
                  h("div", { className: "hint mono" }, `${steamPreview.steamId} · ${steamPreview.state}${steamPreview.inGame ? " · 在玩 " + steamPreview.inGame : ""}`)),
                h("button", {
                  onClick: async () => {
                    setSteamBusy(true); setErr("");
                    try {
                      const d = await bindSteam("filehelper", steamPreview.steamId);
                      if (!d.ok) { setErr(d.reason || "绑定失败"); return; }
                      setSteamInput(""); setSteamPreview(null);
                      await loadSteamBindings();
                    } catch (e) {
                      setErr(String(e?.message || e));
                    } finally {
                      setSteamBusy(false);
                    }
                  },
                }, "确认绑定")) : null),
          ) : null),

        // ── 表情包 ──────────────────────────────────────────────
        h(Card, { title: "表情包" },
          rowSwitch("启用", "微信里不用表情包会很干，这是语气的一部分",
            form.memesEnabled, (v) => setField("memesEnabled", v), saving),
          form.memesEnabled ? h("div", null,
            rowSwitch("自动收集", "别人发来的表情顺手收进库（默认关，避免存到不合适的东西）",
              form.memesAutoCollect, (v) => setField("memesAutoCollect", v), saving),
            rowSwitch("需要审核", "新收的进待审核池，你点头才进正式库",
              form.memesRequireApproval, (v) => setField("memesRequireApproval", v), saving),
            h("div", { className: "hint" },
              `当前库里有 ${state.memeCount ?? 0} 张。用 wx_meme_collect 收集，wx_meme_send 发送。`),
          ) : null),

        // ── 生图 ────────────────────────────────────────────────
        h(Card, { title: "生图" },
          rowSwitch("启用", "能按描述生成图片发出去",
            form.imageEnabled, (v) => setField("imageEnabled", v), saving),
          form.imageEnabled ? h("div", null,
            h("div", { className: "row" },
              h("div", null, h("div", { className: "lbl" }, "服务商"),
                h("div", { className: "hint" }, "目前支持豆包生图")),
              h("input", { type: "text", value: form.imageProvider,
                onChange: (e) => setField("imageProvider", e.target.value) })),
            h("div", { className: "row", style: { marginTop: 8 } },
              h("div", null, h("div", { className: "lbl" }, "模型"),
                h("div", { className: "hint" }, "如 image-gen")),
              h("input", { type: "text", value: form.imageModel,
                onChange: (e) => setField("imageModel", e.target.value) })),
            rowNumber("超时（秒）", "实测 20–25 秒出图，别设太短",
              form.imageTimeoutSec, 10, 300, (v) => setField("imageTimeoutSec", v), saving),
            rowNumber("单轮上限", "一次对话最多生成几张",
              form.imageMaxPerTurn, 1, 10, (v) => setField("imageMaxPerTurn", v), saving),
          ) : null),

        // ── 人格设定 ────────────────────────────────────────────
        h(Card, { title: "人格设定" },
          h("div", { className: "hint", style: { marginTop: 0 } },
            "只影响替你跟别人说话时的性格与语气。不会覆盖底层的硬规则（不承认是 AI、不擅自答应、拿不准就问你），那些永远在最前面。"),
          h("textarea", {
            value: form.personaRule,
            placeholder: "例：说话直接，不爱绕弯子；习惯用「嗯」「行」「就这样」开头；不用表情符号；谈生意时爱说「咱们」；不主动问对方近况。",
            onChange: (e) => setField("personaRule", e.target.value),
          }),
          h("div", { className: "hint" },
            "写具体的习惯比写形容词管用。「说话随和」不如「回消息通常不超过两句，不用『呢』『哦』结尾」。")),

        h(Card, { title: "快捷操作" },
          h("div", { className: "row" },
            h("button", { className: "ghost", onClick: () => act("resume"), disabled: busy }, "恢复全部会话"),
            h("button", { className: "ghost", onClick: load, disabled: busy }, "刷新"))),

        // 说明
        h(Card, { title: "它怎么工作" },
          h("div", { className: "hint", style: { marginTop: 0 } }, "1. 别人发来消息 → 按你的说话风格起草回复"),
          h("div", { className: "hint" }, "2. 遇到钱、时间承诺、合同、投诉 → 不自己决定，转到文件传输助手"),
          h("div", { className: "hint" }, "3. 你在手机上回「发」就发出去；回「我自己来」它就撒手"),
          h("div", { className: "hint" }, "4. 你亲自在哪个会话里说过话，它就在那个会话里闭嘴，直到你说「#恢复」")),

        // 保存条：固定在底部，不用滚到最下面找按钮
        h("div", { className: "savebar" },
          h("div", { className: "grow" },
            dirty
              ? h("div", { className: "dirty" }, "有未保存的修改")
              : h("div", { className: "hint", style: { marginTop: 0 } }, "改完记得点「保存设置」，否则刷新后会变回去")),
          h("button", { className: "ghost", onClick: () => { setDirty(false); loadedOnce.current = false; load(); }, disabled: saving }, "放弃修改"),
          h("button", { onClick: saveAll, disabled: saving }, saving ? "保存中…" : (dirty ? "保存设置 *" : "保存设置")),
        ));
    }

    /** 侧边栏图标。侧边栏要的是图标，不是面板组件。 */
    function WechatAssistantIcon() {
      return h("svg", { width: 18, height: 18, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.7, strokeLinecap: "round", strokeLinejoin: "round" },
        h("path", { d: "M20 2H4a2 2 0 0 0-2 2v18l4-4h14a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2z" }),
        h("path", { d: "M8 9h8M8 13h5" }));
    }

    const PANEL_ID = "wechat-assistant";
    const inject = ["slots"];

    function apply(ctx) {
      try { if (typeof window !== "undefined") window.__wechatAssistantClient = { applied: true, at: Date.now() }; } catch (e) {}

      // 侧边栏：只放图标，点了之后由 main 插槽渲染面板
      ctx.effect(
        () => ctx.slots.inject("sidebar.panellist", () => ctx.slots.register(
          { name: "sidebar.panellist", id: PANEL_ID, order: 9, label: () => "微信分身" },
          WechatAssistantIcon,
        ), "wechat-assistant: sidebar"),
        "wechat-assistant: sidebar",
      );

      // 设置页也放一份完整面板
      ctx.effect(
        () => ctx.slots.inject("settings.section", () => ctx.slots.register(
          { name: "settings.section", id: PANEL_ID, order: 8, label: () => "微信分身" },
          WechatAssistantPanel,
        ), "wechat-assistant: settings"),
        "wechat-assistant: settings",
      );

      // 主面板：点侧边栏图标后真正渲染的地方。没有这一段，点进去就是空白。
      ctx.effect(
        () => ctx.slots.inject("main", () => ctx.slots.register(
          { name: "main", key: PANEL_ID, inject: () => ({}) },
          WechatAssistantPanel,
        ), "wechat-assistant: main panel"),
        "wechat-assistant: main panel",
      );
    }

    exports.apply = apply;
    exports.inject = inject;
    exports.WechatAssistantPanel = WechatAssistantPanel;
    exports.WechatAssistantIcon = WechatAssistantIcon;
    return module.exports;
  },
});
