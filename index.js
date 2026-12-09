/**
 * Plot Memory — 剧情记忆台
 *
 * 三个能力：
 * 1. 总结当前剧情（后台生成，不进聊天）
 * 2. 给角色分类建档：人类 / 魅魔 / 伪人 / 眷属 / 其他，每个角色单独一条
 * 3. 遗忘检测：某角色很久没出现，就把 ta 的资料通过 extension prompt
 *    悄悄注入给 AI，让 AI 自己想起来（玩家看不到）
 *
 * 通用：任何剧情、任何角色卡都能用；数据跟着聊天走。
 */

import {
    CATEGORIES,
    DEFAULT_SETTINGS,
    annotateMentions,
    buildExtractPrompt,
    buildReminderBlock,
    buildSummaryInjectBlock,
    buildSummaryPrompt,
    computeForgotten,
    extractJson,
    mergeCharacters,
    normalizeCharacter,
    normalizeState,
} from './lib.js';

const NS = 'plot-memory';
const ROOT_ID = 'ttpm-root';
const FAB_ID = 'ttpm-fab';
const KEY_REMIND = 'plot-memory.remind';
const KEY_SUMMARY = 'plot-memory.summary';
const LS_SETTINGS = 'ttpm.settings';
const LS_POS = 'ttpm.pos';
const POS_IN_CHAT = 1;
const ROLE_SYSTEM = 0;

let ctx = null;
let state = null;
let settings = { ...DEFAULT_SETTINGS };
let pos = null;
let els = {};
let drag = null;
let tab = 'summary';
let busy = false;
let filter = '全部';
let search = '';
let editor = null;
let lastReminded = [];
let toastTimer = null;
let refreshTimer = null;
let saveSettingsTimer = null;
let opened = false;

boot().catch(error => console.error('[plot-memory] boot failed', error));

async function boot() {
    try {
        await (window.__TAURITAVERN__?.ready ?? window.__TAURITAVERN_MAIN_READY__);
    } catch (error) {
        console.warn('[plot-memory] host ready rejected', error);
    }

    ctx = await waitFor(() => window.SillyTavern?.getContext?.(), 15000, 100);
    if (!ctx) {
        console.warn('[plot-memory] SillyTavern context unavailable');
    }

    settings = loadSettings();
    pos = loadPos();
    await loadState();

    buildUI();
    bindHostEvents();
    if (state.summary?.injected) {
        applySummaryInjection(state.summary.text, { silent: true });
    }
    render();
    applyPos();
    window.setTimeout(refreshMentions, 600);
}

function waitFor(getter, timeout = 15000, step = 100) {
    return new Promise(resolve => {
        const started = Date.now();
        const tick = () => {
            let value = null;
            try {
                value = getter();
            } catch {
                value = null;
            }
            if (value) return resolve(value);
            if (Date.now() - started >= timeout) return resolve(null);
            window.setTimeout(tick, step);
        };
        tick();
    });
}

/* ------------------------------------------------------------------ *
 * 设置 / 位置 / 聊天状态
 * ------------------------------------------------------------------ */

function loadSettings() {
    try {
        const raw = window.localStorage.getItem(LS_SETTINGS);
        if (!raw) return { ...DEFAULT_SETTINGS };
        const parsed = JSON.parse(raw);
        return {
            forgetThreshold: Math.max(5, Number(parsed?.forgetThreshold) || DEFAULT_SETTINGS.forgetThreshold),
            scanLimit: Math.max(50, Number(parsed?.scanLimit) || DEFAULT_SETTINGS.scanLimit),
            summaryTail: Math.max(10, Number(parsed?.summaryTail) || DEFAULT_SETTINGS.summaryTail),
            autoSummaryEvery: Math.max(0, Number(parsed?.autoSummaryEvery) || 0),
            autoRemind: parsed?.autoRemind !== false,
            summaryPrompt: String(parsed?.summaryPrompt || '').slice(0, 1200),
            autoInjectSummary: parsed?.autoInjectSummary === true,
        };
    } catch {
        return { ...DEFAULT_SETTINGS };
    }
}

function saveSettings() {
    try {
        window.localStorage.setItem(LS_SETTINGS, JSON.stringify(settings));
    } catch (error) {
        console.warn('[plot-memory] save settings failed', error);
    }
}

function saveSettingsSoon() {
    window.clearTimeout(saveSettingsTimer);
    saveSettingsTimer = window.setTimeout(saveSettings, 400);
}

function loadPos() {
    try {
        const raw = window.localStorage.getItem(LS_POS);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (typeof parsed?.x === 'number' && typeof parsed?.y === 'number') {
            return { x: parsed.x, y: parsed.y };
        }
    } catch {
        /* ignore */
    }
    return null;
}

function savePos() {
    if (!pos) return;
    try {
        window.localStorage.setItem(LS_POS, JSON.stringify(pos));
    } catch (error) {
        console.warn('[plot-memory] save pos failed', error);
    }
}

async function loadState() {
    state = normalizeState(readChatMeta());
    if (!readChatMeta()) persist();
}

function readChatMeta() {
    try {
        return ctx?.chatMetadata?.extensions?.[NS] || null;
    } catch {
        return null;
    }
}

function writeChatMeta(value) {
    const metadata = ctx?.chatMetadata;
    if (!metadata) return;
    if (!metadata.extensions || typeof metadata.extensions !== 'object') {
        metadata.extensions = {};
    }
    metadata.extensions[NS] = value;
    try {
        (ctx.saveMetadataDebounced || ctx.saveMetadata)?.();
    } catch (error) {
        console.warn('[plot-memory] save metadata failed', error);
    }
}

function persist() {
    writeChatMeta({
        characters: state.characters,
        summary: state.summary,
        sinceSummary: state.sinceSummary,
    });
}

function getMessages() {
    return Array.isArray(ctx?.chat) ? ctx.chat : [];
}

function annotatedList() {
    return annotateMentions(state.characters, getMessages(), settings.scanLimit);
}

/* ------------------------------------------------------------------ *
 * 界面骨架
 * ------------------------------------------------------------------ */

function buildUI() {
    if (document.getElementById(ROOT_ID)) return;

    const fab = document.createElement('button');
    fab.id = FAB_ID;
    fab.type = 'button';
    fab.title = '剧情记忆台';
    fab.setAttribute('aria-label', '打开剧情记忆台');
    fab.innerHTML = '<i class="fa-solid fa-book-skull"></i>';
    fab.addEventListener('click', () => togglePanel());
    document.body.appendChild(fab);
    els.fab = fab;

    const root = document.createElement('div');
    root.id = ROOT_ID;
    root.innerHTML = `
<div class="ttpm-win" role="dialog" aria-label="剧情记忆台">
    <header class="ttpm-head" data-act="drag">
        <span class="ttpm-title"><i class="fa-solid fa-book-skull"></i><span>剧情记忆台</span></span>
        <span class="ttpm-head-actions">
            <button type="button" class="ttpm-icon" data-act="collapse" title="收起"><i class="fa-solid fa-minus"></i></button>
            <button type="button" class="ttpm-icon" data-act="close" title="关闭"><i class="fa-solid fa-xmark"></i></button>
        </span>
    </header>
    <nav class="ttpm-tabs">
        <button type="button" data-tab="summary">总结</button>
        <button type="button" data-tab="chars">角色</button>
        <button type="button" data-tab="settings">设置</button>
    </nav>
    <div class="ttpm-panes">
        <section class="ttpm-pane" data-pane="summary"></section>
        <section class="ttpm-pane" data-pane="chars"></section>
        <section class="ttpm-pane" data-pane="settings"></section>
    </div>
</div>`;

    document.body.appendChild(root);
    els.root = root;
    els.win = root.querySelector('.ttpm-win');
    els.panes = {
        summary: root.querySelector('[data-pane="summary"]'),
        chars: root.querySelector('[data-pane="chars"]'),
        settings: root.querySelector('[data-pane="settings"]'),
    };

    root.addEventListener('click', onClick);
    root.addEventListener('submit', onSubmit);
    root.addEventListener('change', onChange);
    root.addEventListener('input', onInput);
    root.querySelector('.ttpm-head').addEventListener('pointerdown', startDrag);
}

function onClick(event) {
    const tabBtn = event.target.closest('[data-tab]');
    if (tabBtn) {
        tab = tabBtn.dataset.tab;
        render();
        return;
    }
    const chip = event.target.closest('[data-act="filter"]');
    if (chip) {
        filter = chip.dataset.value || '全部';
        renderChars();
        return;
    }
    const target = event.target.closest('[data-act]');
    if (!target) return;
    const act = target.dataset.act;
    const id = target.dataset.id || '';

    if (act === 'collapse') {
        els.root.classList.toggle('is-collapsed');
        return;
    }
    if (act === 'close') {
        setOpen(false);
        return;
    }
    if (act === 'summarize') {
        summarize();
    } else if (act === 'extract') {
        extractCharacters();
    } else if (act === 'toggle-inject') {
        toggleSummaryInjection();
    } else if (act === 'clear-summary') {
        withdrawSummaryInjection({ silent: true });
        state.summary = null;
        persist();
        renderSummary();
        toast('已清空总结');
    } else if (act === 'add') {
        editor = { mode: 'new', draft: normalizeCharacter({ name: '新角色' }) };
        renderChars();
    } else if (act === 'edit') {
        const character = state.characters.find(item => item.id === id);
        if (character) {
            editor = { mode: 'edit', draft: { ...character } };
            renderChars();
        }
    } else if (act === 'editor-cancel') {
        editor = null;
        renderChars();
    } else if (act === 'del') {
        state.characters = state.characters.filter(item => item.id !== id);
        persist();
        renderChars();
        toast('已删除');
    } else if (act === 'toggle-always') {
        const character = state.characters.find(item => item.id === id);
        if (character) {
            character.alwaysRemind = !character.alwaysRemind;
            persist();
            refreshMentions();
            renderChars();
        }
    } else if (act === 'apply-now') {
        applyReminders(annotatedList(), true);
    }
}

function onSubmit(event) {
    const form = event.target.closest('form[data-act="editor-form"]');
    if (!form) return;
    event.preventDefault();
    if (!editor) return;

    const data = new FormData(form);
    const draft = {
        ...editor.draft,
        name: String(data.get('name') || '').trim(),
        category: String(data.get('category') || '其他'),
        notes: String(data.get('notes') || '').trim(),
        appearance: String(data.get('appearance') || '').trim(),
        relationship: String(data.get('relationship') || '').trim(),
        keywords: String(data.get('keywords') || ''),
        tamed: data.get('tamed') === 'on',
        alwaysRemind: data.get('alwaysRemind') === 'on',
    };
    if (!draft.name) {
        toast('名字不能空着');
        return;
    }

    if (editor.mode === 'new') {
        state.characters.push(normalizeCharacter(draft));
    } else {
        state.characters = state.characters.map(item => item.id === draft.id ? normalizeCharacter(draft) : item);
    }
    editor = null;
    persist();
    refreshMentions();
    renderChars();
    toast('已保存');
}

function onChange(event) {
    const input = event.target.closest('[data-bind]');
    if (!input) return;
    const key = input.dataset.bind;
    if (!(key in settings)) return;
    if (input.type === 'checkbox') {
        settings[key] = input.checked;
    } else if (key === 'summaryPrompt') {
        settings[key] = String(input.value || '').slice(0, 1200);
    } else {
        settings[key] = Math.max(0, Number(input.value) || 0);
    }
    saveSettings();
    if (key === 'forgetThreshold' || key === 'scanLimit' || key === 'autoRemind') {
        refreshMentions();
        renderChars();
    } else if (key === 'autoInjectSummary' && settings[key] && state.summary?.text && !state.summary.injected) {
        if (applySummaryInjection(state.summary.text)) {
            toast('已后台发送这份总结');
            if (tab === 'summary') renderSummary();
        }
    }
}

function onInput(event) {
    const bound = event.target.closest('textarea[data-bind="summaryPrompt"]');
    if (bound) {
        settings.summaryPrompt = String(bound.value || '').slice(0, 1200);
        saveSettingsSoon();
        return;
    }
    const input = event.target.closest('[data-field]');
    if (!input) return;
    if (input.dataset.field === 'search') {
        search = input.value;
        renderChars();
        const box = els.panes.chars?.querySelector('[data-field="search"]');
        if (box) {
            box.focus();
            if (typeof box.setSelectionRange === 'function') {
                box.setSelectionRange(search.length, search.length);
            }
        }
    }
}

function togglePanel() {
    setOpen(!opened);
}

function setOpen(value) {
    opened = value;
    els.root.classList.toggle('is-open', opened);
    if (opened) {
        render();
        applyPos();
    }
}

/* ------------------------------------------------------------------ *
 * 渲染
 * ------------------------------------------------------------------ */

function render() {
    if (!els.root) return;
    for (const button of els.root.querySelectorAll('[data-tab]')) {
        button.classList.toggle('is-active', button.dataset.tab === tab);
    }
    for (const pane of els.root.querySelectorAll('[data-pane]')) {
        pane.classList.toggle('is-active', pane.dataset.pane === tab);
    }
    if (tab === 'summary') renderSummary();
    else if (tab === 'chars') renderChars();
    else renderSettings();
}

function renderSummary() {
    const pane = els.panes.summary;
    if (!pane) return;
    const summary = state.summary;
    const injected = Boolean(summary?.injected);
    const meta = summary
        ? `生成于 ${formatTime(summary.at)} · 覆盖到第 ${summary.index} 条${injected ? ' · 已后台发送' : ''}`
        : '还没有总结';

    pane.innerHTML = `
<label class="ttpm-field ttmp-prompt"><span>总结提示词（告诉 AI 这次该总结什么，可留空）</span>
    <textarea data-bind="summaryPrompt" rows="2" maxlength="1200" placeholder="例如：重点总结感情线和伏笔；保留玩家与叶薇的约定；用第二人称…">${escapeHtml(settings.summaryPrompt)}</textarea>
</label>
<div class="ttpm-toolbar">
    <button type="button" class="ttpm-btn primary" data-act="summarize" ${busy ? 'disabled' : ''}>
        <i class="fa-solid fa-wand-magic-sparkles"></i><span>${busy ? '总结中…' : '总结当前剧情'}</span>
    </button>
    <button type="button" class="ttpm-btn" data-act="extract" ${busy ? 'disabled' : ''} title="从剧情里自动识别出场角色">
        <i class="fa-solid fa-user-plus"></i><span>扫描角色</span>
    </button>
    <button type="button" class="ttpm-btn ghost" data-act="clear-summary" title="清空总结并撤回后台发送">清空</button>
</div>
<p class="ttpm-meta">${escapeHtml(meta)}</p>
${summary
        ? `<div class="ttpm-summary">${escapeHtml(summary.text)}</div>
<div class="ttpm-inject-row">
    <button type="button" class="ttpm-btn${injected ? ' live' : ''}" data-act="toggle-inject" ${busy ? 'disabled' : ''}>
        <i class="fa-solid fa-paper-plane"></i><span>${injected ? '已后台发送 · 点此撤回' : '后台发送给 AI'}</span>
    </button>
</div>
<p class="ttpm-tip">「后台发送」会把整份总结悄悄注入剧情，AI 下一次生成时就能看到；不产生消息，玩家看不到。</p>`
        : `<div class="ttpm-empty"><i class="fa-solid fa-feather"></i><p>点上面的按钮，让 AI 在后台把最近的剧情总结成一份备忘。</p><small>总结保存在这个聊天里，不会出现在对话中；生成后可以「后台发送」给 AI。</small></div>`}`;
}

function renderChars() {
    const pane = els.panes.chars;
    if (!pane) return;

    if (editor) {
        const draft = editor.draft;
        pane.innerHTML = `
<form class="ttpm-editor" data-act="editor-form">
    <label class="ttpm-field"><span>名字</span>
        <input name="name" value="${escapeAttr(draft.name)}" maxlength="40" required>
    </label>
    <label class="ttpm-field"><span>类别</span>
        <select name="category">${CATEGORIES.map(item => `<option value="${item}"${item === draft.category ? ' selected' : ''}>${item}</option>`).join('')}</select>
    </label>
    <label class="ttpm-field"><span>备注 / 当前状态</span>
        <textarea name="notes" rows="3" placeholder="性格、来历、现在在做什么…">${escapeHtml(draft.notes)}</textarea>
    </label>
    <label class="ttpm-field"><span>外貌</span>
        <textarea name="appearance" rows="2" placeholder="发色、体型、辨识特征…">${escapeHtml(draft.appearance)}</textarea>
    </label>
    <label class="ttpm-field"><span>关系</span>
        <input name="relationship" value="${escapeAttr(draft.relationship)}" placeholder="与玩家的关系">
    </label>
    <label class="ttpm-field"><span>别名 / 关键词</span>
        <input name="keywords" value="${escapeAttr((draft.keywords || []).join('，'))}" placeholder="用逗号分隔，用于识别 ta 有没有出场">
    </label>
    <div class="ttpm-checks">
        <label><input type="checkbox" name="tamed"${draft.tamed ? ' checked' : ''}> 已被驯服 / 是眷属</label>
        <label><input type="checkbox" name="alwaysRemind"${draft.alwaysRemind ? ' checked' : ''}> 总是后台提醒</label>
    </div>
    <div class="ttpm-editor-actions">
        <button type="submit" class="ttpm-btn primary">保存</button>
        <button type="button" class="ttpm-btn ghost" data-act="editor-cancel">取消</button>
    </div>
</form>`;
        return;
    }

    const annotated = annotatedList();
    const forgottenNames = new Set(computeForgotten(annotated, settings.forgetThreshold).map(item => item.name));
    const visible = annotated.filter(item => {
        if (filter !== '全部' && item.category !== filter) return false;
        if (!search) return true;
        const hay = `${item.name} ${item.notes} ${item.aliases.join(' ')} ${item.keywords.join(' ')}`.toLowerCase();
        return hay.includes(search.toLowerCase());
    });

    const chips = ['全部', ...CATEGORIES].map(item => {
        const count = item === '全部' ? annotated.length : annotated.filter(c => c.category === item).length;
        return `<button type="button" class="ttpm-chip${filter === item ? ' is-on' : ''}" data-act="filter" data-value="${item}">${item}<em>${count}</em></button>`;
    }).join('');

    const cards = visible.map(item => {
        const gapText = item.lastSeenIndex < 0
            ? '还没在剧情里出现'
            : `最近出现在第 ${item.lastSeenIndex + 1} 条 · 已 ${item.gap} 条没出现`;
        const badges = [
            `<span class="ttpm-badge cat">${item.category}</span>`,
            item.tamed ? '<span class="ttpm-badge tamed">驯服</span>' : '',
            item.alwaysRemind ? '<span class="ttpm-badge pinned">重点</span>' : '',
            forgottenNames.has(item.name) ? '<span class="ttpm-badge warn">已遗忘</span>' : '',
        ].join('');
        return `
<article class="ttpm-char" data-id="${item.id}">
    <div class="ttpm-char-top"><b>${escapeHtml(item.name)}</b>${badges}</div>
    ${item.notes ? `<p class="ttpm-notes">${escapeHtml(item.notes)}</p>` : ''}
    <div class="ttpm-char-meta">${escapeHtml(gapText)}</div>
    <div class="ttpm-char-actions">
        <button type="button" class="ttpm-mini" data-act="edit" data-id="${item.id}">编辑</button>
        <button type="button" class="ttpm-mini" data-act="toggle-always" data-id="${item.id}">${item.alwaysRemind ? '取消重点' : '设为重点'}</button>
        <button type="button" class="ttpm-mini danger" data-act="del" data-id="${item.id}">删除</button>
    </div>
</article>`;
    }).join('');

    pane.innerHTML = `
<div class="ttpm-toolbar">
    <input class="ttpm-input ttmp-search" data-field="search" value="${escapeAttr(search)}" placeholder="搜名字 / 备注…" autocomplete="off">
    <button type="button" class="ttpm-btn primary" data-act="add"><i class="fa-solid fa-plus"></i><span>添加</span></button>
</div>
<div class="ttpm-chips">${chips}</div>
<p class="ttpm-meta">提醒中：${lastReminded.length ? escapeHtml(lastReminded.join('、')) : '无'}</p>
<div class="ttpm-list">
    ${cards || `<div class="ttpm-empty"><i class="fa-solid fa-user-slash"></i><p>还没有角色</p><small>点「添加」手动建一个，或用「扫描角色」从剧情里自动识别。</small></div>`}
</div>
<div class="ttpm-toolbar ttmp-toolbar-bottom">
    <button type="button" class="ttpm-btn" data-act="apply-now" title="立即把遗忘角色的资料发给 AI">立即后台提醒</button>
</div>`;
}

function renderSettings() {
    const pane = els.panes.settings;
    if (!pane) return;
    pane.innerHTML = `
<div class="ttpm-settings">
    <label class="ttpm-field"><span>遗忘阈值（多少条没出现算「忘了」）</span>
        <input type="number" min="5" max="500" data-bind="forgetThreshold" value="${settings.forgetThreshold}">
    </label>
    <label class="ttpm-field"><span>回扫范围（只看最近多少条）</span>
        <input type="number" min="50" max="5000" data-bind="scanLimit" value="${settings.scanLimit}">
    </label>
    <label class="ttpm-field"><span>总结用最近多少条</span>
        <input type="number" min="10" max="400" data-bind="summaryTail" value="${settings.summaryTail}">
    </label>
    <label class="ttpm-field"><span>每多少条自动总结一次（0 = 关）</span>
        <input type="number" min="0" max="500" data-bind="autoSummaryEvery" value="${settings.autoSummaryEvery}">
    </label>
    <label class="ttpm-check"><input type="checkbox" data-bind="autoRemind"${settings.autoRemind ? ' checked' : ''}> 角色被遗忘时自动后台提醒 AI</label>
    <label class="ttpm-check"><input type="checkbox" data-bind="autoInjectSummary"${settings.autoInjectSummary ? ' checked' : ''}> 总结生成后自动后台发送给 AI</label>
</div>
<p class="ttpm-tip">「后台提醒」「后台发送」都通过扩展提示注入，不会产生消息，玩家看不到。总结提示词在「总结」页顶部填写。</p>`;
}

/* ------------------------------------------------------------------ *
 * 总结 / 抽取 / 提醒
 * ------------------------------------------------------------------ */

async function summarize() {
    if (busy) { toast('正在处理，稍等'); return; }
    if (typeof ctx?.generateQuietPrompt !== 'function') {
        toast('当前环境不支持后台生成');
        return;
    }
    const messages = getMessages().slice(-Math.max(10, settings.summaryTail));
    if (!messages.length) { toast('这个聊天还没有消息'); return; }

    const previous = state.summary;
    const resume = Boolean(previous?.injected);
    // 生成总结时先把旧的总结摘掉，免得 AI 对着自己的旧总结写总结。
    if (resume) clearSummaryPrompt();

    busy = true;
    renderSummary();
    try {
        const raw = await ctx.generateQuietPrompt({
            quietPrompt: buildSummaryPrompt(messages, 3200, settings.summaryPrompt),
            responseLength: 700,
        });
        const text = String(raw || '').trim();
        if (!text) {
            if (resume && previous?.text) applySummaryInjection(previous.text);
            toast('AI 没给出总结，换一段再试');
            return;
        }
        state.summary = {
            text,
            at: Date.now(),
            index: getMessages().length,
            injected: false,
            injectedAt: 0,
        };
        state.sinceSummary = 0;
        persist();
        if (resume || settings.autoInjectSummary) {
            applySummaryInjection(text);
        }
        toast(state.summary.injected ? '总结完成，已后台发送' : '总结完成');
    } catch (error) {
        if (resume && previous?.text) applySummaryInjection(previous.text);
        console.error('[plot-memory] summarize failed', error);
        toast(`总结失败：${shortError(error)}`);
    } finally {
        busy = false;
        renderSummary();
    }
}

function toggleSummaryInjection() {
    const summary = state.summary;
    if (!summary?.text) { toast('先总结一段剧情'); return; }
    if (summary.injected) {
        withdrawSummaryInjection();
        renderSummary();
        toast('已撤回后台发送');
        return;
    }
    if (applySummaryInjection(summary.text)) {
        renderSummary();
        toast('已后台发送，玩家看不到');
    }
}

/**
 * 把整份总结通过 extension prompt 注入剧情：不产生消息，玩家看不到。
 */
function applySummaryInjection(text = state.summary?.text, options = {}) {
    const block = buildSummaryInjectBlock(text);
    if (!block) return false;
    if (typeof ctx?.setExtensionPrompt !== 'function') {
        if (!options.silent) toast('当前环境不支持后台注入');
        return false;
    }
    try {
        ctx.setExtensionPrompt(KEY_SUMMARY, block, POS_IN_CHAT, 3, false, ROLE_SYSTEM);
    } catch (error) {
        console.warn('[plot-memory] inject summary failed', error);
        if (!options.silent) toast('后台发送失败');
        return false;
    }
    if (state.summary) {
        state.summary.injected = true;
        state.summary.injectedAt = Date.now();
        persist();
    }
    return true;
}

/** 只清掉注入内容，不动总结本身（生成新总结前临时撤下用）。 */
function clearSummaryPrompt() {
    try {
        ctx?.setExtensionPrompt?.(KEY_SUMMARY, '', -1, 0, false, ROLE_SYSTEM);
    } catch {
        /* ignore */
    }
}

function withdrawSummaryInjection() {
    clearSummaryPrompt();
    if (state.summary?.injected) {
        state.summary.injected = false;
        state.summary.injectedAt = 0;
        persist();
    }
}

async function extractCharacters() {
    if (busy) { toast('正在处理，稍等'); return; }
    if (typeof ctx?.generateQuietPrompt !== 'function') {
        toast('当前环境不支持后台生成');
        return;
    }
    const messages = getMessages().slice(-Math.max(10, settings.summaryTail));
    if (!messages.length) { toast('这个聊天还没有消息'); return; }

    busy = true;
    renderSummary();
    try {
        const text = await ctx.generateQuietPrompt({
            quietPrompt: buildExtractPrompt(messages, 3200),
            responseLength: 900,
        });
        const parsed = extractJson(text);
        const list = parsed?.characters;
        if (!Array.isArray(list)) {
            toast('没解析出角色，换一段再试');
            return;
        }
        state.characters = mergeCharacters(state.characters, list);
        persist();
        refreshMentions();
        tab = 'chars';
        render();
        toast(`已更新 ${list.length} 个角色`);
    } catch (error) {
        console.error('[plot-memory] extract failed', error);
        toast(`扫描失败：${shortError(error)}`);
    } finally {
        busy = false;
        render();
    }
}

function refreshMentions() {
    window.clearTimeout(refreshTimer);
    refreshTimer = window.setTimeout(() => {
        if (!state) return;
        const annotated = annotatedList();
        for (let i = 0; i < state.characters.length; i++) {
            const seen = annotated[i]?.lastSeenIndex;
            if (Number.isFinite(seen)) state.characters[i].lastSeenIndex = seen;
        }
        persist();
        applyReminders(annotated);
        if (tab === 'chars') renderChars();
    }, 250);
}

function applyReminders(annotated, force = false) {
    const forgot = computeForgotten(annotated, settings.forgetThreshold);

    if (!settings.autoRemind && !force) {
        lastReminded = [];
        clearReminder();
        return;
    }
    if (!forgot.length) {
        lastReminded = [];
        clearReminder();
        return;
    }

    lastReminded = forgot.map(item => item.name);

    const block = buildReminderBlock(forgot);
    try {
        ctx?.setExtensionPrompt?.(KEY_REMIND, block, POS_IN_CHAT, 4, false, ROLE_SYSTEM);
    } catch (error) {
        console.warn('[plot-memory] inject reminder failed', error);
    }
    if (force) toast(`已后台提醒 ${forgot.length} 个角色`);
}

function clearReminder() {
    try {
        ctx?.setExtensionPrompt?.(KEY_REMIND, '', -1, 0, false, ROLE_SYSTEM);
    } catch {
        /* ignore */
    }
}

/* ------------------------------------------------------------------ *
 * 宿主事件
 * ------------------------------------------------------------------ */

function bindHostEvents() {
    const events = ctx?.eventSource;
    const types = ctx?.eventTypes;
    if (!events || !types) return;

    if (types.CHAT_CHANGED) {
        events.on(types.CHAT_CHANGED, async () => {
            clearReminder();
            clearSummaryPrompt();
            editor = null;
            lastReminded = [];
            await loadState();
            if (state.summary?.injected) {
                applySummaryInjection(state.summary.text, { silent: true });
            }
            render();
            window.setTimeout(refreshMentions, 400);
        });
    }

    if (types.MESSAGE_RECEIVED) {
        events.on(types.MESSAGE_RECEIVED, () => {
            if (!state) return;
            state.sinceSummary += 1;
            if (settings.autoSummaryEvery > 0 && state.sinceSummary >= settings.autoSummaryEvery) {
                state.sinceSummary = 0;
                summarize();
            }
            refreshMentions();
        });
    }
}

/* ------------------------------------------------------------------ *
 * 拖动 / 定位
 * ------------------------------------------------------------------ */

function startDrag(event) {
    if (event.target.closest('button')) return;
    const rect = els.win.getBoundingClientRect();
    drag = { dx: event.clientX - rect.left, dy: event.clientY - rect.top, w: rect.width, h: rect.height };
    els.root.classList.add('is-dragging');
    window.addEventListener('pointermove', onDrag);
    window.addEventListener('pointerup', endDrag, { once: true });
    window.addEventListener('pointercancel', endDrag, { once: true });
    event.preventDefault();
}

function onDrag(event) {
    if (!drag) return;
    const maxX = Math.max(4, window.innerWidth - drag.w - 8);
    const maxY = Math.max(4, window.innerHeight - drag.h - 8);
    pos = {
        x: clamp(event.clientX - drag.dx, 4, maxX),
        y: clamp(event.clientY - drag.dy, 4, maxY),
    };
    applyPos();
}

function endDrag() {
    if (!drag) return;
    drag = null;
    els.root?.classList.remove('is-dragging');
    window.removeEventListener('pointermove', onDrag);
    savePos();
}

function applyPos() {
    if (!els.root) return;
    if (!pos) {
        const width = Math.min(400, window.innerWidth - 16);
        pos = {
            x: Math.max(8, window.innerWidth - width - 8),
            y: Math.max(60, Math.round(window.innerHeight * 0.12)),
        };
    }
    const width = els.win ? els.win.offsetWidth || 400 : 400;
    const height = els.win ? els.win.offsetHeight || 320 : 320;
    pos = {
        x: clamp(pos.x, 4, Math.max(4, window.innerWidth - width - 4)),
        y: clamp(pos.y, 4, Math.max(4, window.innerHeight - height - 4)),
    };
    els.root.style.left = `${pos.x}px`;
    els.root.style.top = `${pos.y}px`;
}

/* ------------------------------------------------------------------ *
 * 工具
 * ------------------------------------------------------------------ */

function clamp(value, min, max) {
    const number = Number.isFinite(Number(value)) ? Math.round(Number(value)) : min;
    return Math.min(Math.max(number, min), max);
}

function escapeHtml(text) {
    return String(text ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function escapeAttr(text) {
    return escapeHtml(text).replace(/'/g, '&#39;');
}

function formatTime(timestamp) {
    if (!timestamp) return '未知时间';
    try {
        const date = new Date(timestamp);
        const pad = number => String(number).padStart(2, '0');
        return `${date.getMonth() + 1}月${date.getDate()}日 ${pad(date.getHours())}:${pad(date.getMinutes())}`;
    } catch {
        return '未知时间';
    }
}

function shortError(error) {
    const text = String(error?.message || error || '');
    return text.length > 40 ? `${text.slice(0, 40)}…` : text;
}

function toast(text) {
    let node = document.getElementById('ttpm-toast');
    if (!node) {
        node = document.createElement('div');
        node.id = 'ttpm-toast';
        document.body.appendChild(node);
    }
    node.textContent = text;
    node.classList.add('is-show');
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => node.classList.remove('is-show'), 2000);
}
