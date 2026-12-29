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
    buildArchiveBlock,
    buildExtractPrompt,
    buildReminderBlock,
    buildSummaryInjectBlock,
    buildSummaryPrompt,
    computeForgotten,
    extractJson,
    mergeCharacters,
    normalizeArchive,
    normalizeCharacter,
    normalizeState,
} from './lib.js';

const NS = 'plot-memory';
const ROOT_ID = 'ttpm-root';
const FAB_ID = 'ttpm-fab';
const KEY_REMIND = 'plot-memory.remind';
const KEY_SUMMARY = 'plot-memory.summary';
const KEY_ARCHIVE = 'plot-memory.archive';
const LS_SETTINGS = 'ttpm.settings';
const LS_POS = 'ttpm.pos';
const LS_ARCHIVES = 'ttpm.archives';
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
let archives = [];
let archiveEditor = null;
let expandedArchiveId = null;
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
    archives = loadArchives();

    buildUI();
    bindHostEvents();
    if (state.summary?.injected) {
        applySummaryInjection(state.summary.text, { silent: true });
    }
    if (state.injectedArchiveId) {
        applyArchiveInjection({ silent: true });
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

/* ------------------------------------------------------------------ *
 * 档案库（本机全局，跨聊天可用）
 * ------------------------------------------------------------------ */

function loadArchives() {
    try {
        const raw = window.localStorage.getItem(LS_ARCHIVES);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        return parsed.map(item => normalizeArchive(item)).filter(Boolean);
    } catch (error) {
        console.warn('[plot-memory] load archives failed', error);
        return [];
    }
}

function saveArchives() {
    try {
        window.localStorage.setItem(LS_ARCHIVES, JSON.stringify(archives));
        return true;
    } catch (error) {
        console.warn('[plot-memory] save archives failed', error);
        toast('档案保存失败：本机存储可能已满');
        return false;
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
        injectedArchiveId: state.injectedArchiveId || null,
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
        <button type="button" data-tab="archive">档案</button>
        <button type="button" data-tab="settings">设置</button>
    </nav>
    <div class="ttpm-panes">
        <section class="ttpm-pane" data-pane="summary"></section>
        <section class="ttpm-pane" data-pane="chars"></section>
        <section class="ttpm-pane" data-pane="archive"></section>
        <section class="ttpm-pane" data-pane="settings"></section>
    </div>
</div>`;

    document.body.appendChild(root);
    els.root = root;
    els.win = root.querySelector('.ttpm-win');
    els.panes = {
        summary: root.querySelector('[data-pane="summary"]'),
        chars: root.querySelector('[data-pane="chars"]'),
        archive: root.querySelector('[data-pane="archive"]'),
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
    } else if (act === 'archive-new' || act === 'archive-save-current') {
        openArchiveEditor('new');
    } else if (act === 'archive-editor-cancel') {
        archiveEditor = null;
        renderArchives();
    } else if (act === 'archive-view') {
        expandedArchiveId = expandedArchiveId === id ? null : id;
        renderArchives();
    } else if (act === 'archive-inject') {
        toggleArchiveInjection(id);
    } else if (act === 'archive-restore') {
        restoreArchive(id);
    } else if (act === 'archive-edit') {
        const archive = archives.find(item => item.id === id);
        if (archive) openArchiveEditor('edit', archive);
    } else if (act === 'archive-delete') {
        deleteArchive(id);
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
    const archiveForm = event.target.closest('form[data-act="archive-form"]');
    if (archiveForm) {
        event.preventDefault();
        saveArchiveEditor(archiveForm);
        return;
    }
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
    else if (tab === 'archive') renderArchives();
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
    <button type="button" class="ttpm-btn ghost" data-act="archive-save-current" title="把当前总结和人物存进档案">存为档案</button>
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
 * 档案管理（总结 + 人物，可在以后引用或恢复）
 * ------------------------------------------------------------------ */

function currentChatLabel() {
    try {
        const id = ctx?.getCurrentChatId?.() || ctx?.chatId || '';
        return String(id).slice(0, 60);
    } catch {
        return '';
    }
}

function archivePicks(archive) {
    const list = [];
    const seen = new Set();
    const add = character => {
        if (!character) return;
        const normalized = normalizeCharacter(character);
        if (!normalized) return;
        const key = normalized.name.toLowerCase();
        if (seen.has(key)) return;
        seen.add(key);
        list.push(normalized);
    };
    if (archive) {
        for (const item of archive.characters || []) add(item);
    }
    for (const item of state.characters || []) add(item);
    return list;
}

function defaultArchiveName() {
    const now = new Date();
    const pad = number => String(number).padStart(2, '0');
    return `剧情档案 ${now.getMonth() + 1}月${now.getDate()}日 ${pad(now.getHours())}:${pad(now.getMinutes())}`;
}

function openArchiveEditor(mode, archive = null) {
    const picks = archivePicks(archive);
    const selected = new Set();
    if (mode === 'edit' && archive) {
        const names = new Set(archive.characters.map(item => item.name.toLowerCase()));
        for (const character of picks) {
            if (names.has(character.name.toLowerCase())) selected.add(character.id);
        }
    } else {
        for (const character of picks) selected.add(character.id);
    }
    const summary = mode === 'edit' ? (archive?.summary || null) : (state.summary || null);
    archiveEditor = {
        mode,
        draft: {
            id: archive?.id || '',
            name: archive?.name || defaultArchiveName(),
            note: archive?.note || '',
            includeSummary: Boolean(summary?.text),
            summaryText: summary?.text || '',
            selectedIds: selected,
            picks,
            summaryAt: summary?.at || 0,
            summaryIndex: summary?.index || 0,
            sourceChat: archive?.sourceChat || currentChatLabel(),
            createdAt: archive?.createdAt || Date.now(),
        },
    };
    tab = 'archive';
    render();
}

function saveArchiveEditor(form) {
    if (!archiveEditor) return;
    const data = new FormData(form);
    const name = String(data.get('archiveName') || '').trim().slice(0, 60);
    const note = String(data.get('archiveNote') || '').trim().slice(0, 400);
    const includeSummary = data.get('includeSummary') === 'on';
    const summaryText = String(data.get('archiveSummary') || '').trim();
    if (!name) {
        toast('档案名不能空着');
        return;
    }
    if (includeSummary && !summaryText) {
        toast('勾选了总结，但总结内容是空的');
        return;
    }
    const selectedIds = new Set((data.getAll('archiveChars') || []).map(String));
    const characters = archiveEditor.draft.picks
        .filter(item => selectedIds.has(item.id))
        .map(item => normalizeCharacter(item))
        .filter(Boolean);
    if (!(includeSummary && summaryText) && !characters.length) {
        toast('档案里至少要有一段总结或一个人物');
        return;
    }
    const now = Date.now();
    const record = normalizeArchive({
        id: archiveEditor.draft.id || undefined,
        name,
        note,
        summary: includeSummary
            ? {
                text: summaryText,
                at: archiveEditor.draft.summaryAt || now,
                index: archiveEditor.draft.summaryIndex || 0,
            }
            : null,
        characters,
        sourceChat: archiveEditor.draft.sourceChat,
        createdAt: archiveEditor.draft.createdAt,
        updatedAt: now,
    }, now);
    const index = archives.findIndex(item => item.id === record.id);
    if (index >= 0) archives[index] = record;
    else archives.unshift(record);
    if (!saveArchives()) {
        archives = loadArchives();
        return;
    }
    archiveEditor = null;
    if (state.injectedArchiveId === record.id) {
        applyArchiveInjection({ silent: true });
    }
    render();
    toast(index >= 0 ? '档案已更新' : '已存为档案');
}

function renderArchives() {
    const pane = els.panes.archive;
    if (!pane) return;
    if (archiveEditor) {
        pane.innerHTML = renderArchiveEditor();
        return;
    }
    const list = archives.map(archive => renderArchiveCard(archive)).join('');
    pane.innerHTML = `
<div class="ttpm-toolbar">
    <button type="button" class="ttpm-btn primary" data-act="archive-new"><i class="fa-solid fa-folder-plus"></i><span>新建档案</span></button>
    <button type="button" class="ttpm-btn ghost" data-act="archive-save-current" title="把当前总结和所有角色存为档案">当前总结存为档案</button>
</div>
<p class="ttpm-meta">共 ${archives.length} 份档案 · 存在本机，换聊天也能用</p>
<div class="ttpm-list">
    ${list || `<div class="ttpm-empty"><i class="fa-solid fa-folder-open"></i><p>还没有档案</p><small>点「新建档案」，可以把当前的剧情总结和人物一起保存下来；以后可以后台引用给 AI，也可以恢复到当前。</small></div>`}
</div>
<p class="ttpm-tip">档案独立保存在本机，切换聊天或刷新页面都还在。「后台引用」会把整份档案悄悄注入给 AI；「恢复到当前」会替换当前总结并合并档案里的人物。</p>`;
}

function renderArchiveEditor() {
    const draft = archiveEditor.draft;
    const charPicks = (draft.picks || []).map(character => `
    <label class="ttpm-pick">
        <input type="checkbox" name="archiveChars" value="${escapeAttr(character.id)}"${draft.selectedIds.has(character.id) ? ' checked' : ''}>
        <span>${escapeHtml(character.name)}</span>
        <em>${escapeHtml(character.category)}</em>
    </label>`).join('');
    return `
<form class="ttpm-editor" data-act="archive-form">
    <label class="ttpm-field"><span>档案名称</span>
        <input name="archiveName" value="${escapeAttr(draft.name)}" maxlength="60" required>
    </label>
    <label class="ttpm-field"><span>备注（可选）</span>
        <input name="archiveNote" value="${escapeAttr(draft.note)}" maxlength="400" placeholder="这份档案是哪段剧情、什么时候的…">
    </label>
    <label class="ttpm-check"><input type="checkbox" name="includeSummary"${draft.includeSummary ? ' checked' : ''}> 放入剧情总结</label>
    <label class="ttpm-field"><span>剧情总结（可修改）</span>
        <textarea name="archiveSummary" rows="6" placeholder="总结正文…">${escapeHtml(draft.summaryText)}</textarea>
    </label>
    <div class="ttpm-field"><span>放入人物（勾选要一起保存的）</span>
        <div class="ttpm-pick-list">${charPicks || '<span class="ttpm-tip">当前没有可放入的人物。</span>'}</div>
    </div>
    <div class="ttpm-editor-actions">
        <button type="submit" class="ttpm-btn primary">保存档案</button>
        <button type="button" class="ttpm-btn ghost" data-act="archive-editor-cancel">取消</button>
    </div>
</form>`;
}

function renderArchiveCard(archive) {
    const active = state.injectedArchiveId === archive.id;
    const expanded = expandedArchiveId === archive.id;
    const chars = archive.characters || [];
    const source = (archive.summary?.text || chars.map(item => item.name).join('、') || '').replace(/\s+/g, ' ').trim();
    const preview = source.slice(0, 90);
    return `
<article class="ttpm-archive">
    <div class="ttpm-archive-head">
        <b>${escapeHtml(archive.name)}</b>
        ${active ? '<span class="ttpm-badge live">AI 引用中</span>' : ''}
        <span class="ttpm-archive-date">${escapeHtml(formatTime(archive.createdAt))}</span>
    </div>
    <div class="ttpm-archive-meta">
        ${archive.summary ? '<span class="ttpm-badge">含总结</span>' : ''}
        ${chars.length ? `<span class="ttpm-badge">人物 ${chars.length}</span>` : ''}
        ${archive.sourceChat ? `<span class="ttpm-badge src">${escapeHtml(archive.sourceChat)}</span>` : ''}
    </div>
    ${archive.note ? `<p class="ttpm-notes">${escapeHtml(archive.note)}</p>` : ''}
    ${preview ? `<p class="ttpm-archive-preview">${escapeHtml(preview)}${source.length > 90 ? '…' : ''}</p>` : ''}
    <div class="ttpm-archive-actions">
        <button type="button" class="ttpm-mini" data-act="archive-view" data-id="${archive.id}">${expanded ? '收起' : '查看'}</button>
        <button type="button" class="ttpm-mini" data-act="archive-inject" data-id="${archive.id}">${active ? '撤回引用' : '后台引用'}</button>
        <button type="button" class="ttpm-mini" data-act="archive-restore" data-id="${archive.id}">恢复到当前</button>
        <button type="button" class="ttpm-mini" data-act="archive-edit" data-id="${archive.id}">编辑</button>
        <button type="button" class="ttpm-mini danger" data-act="archive-delete" data-id="${archive.id}">删除</button>
    </div>
    ${expanded ? renderArchiveDetail(archive) : ''}
</article>`;
}

function renderArchiveDetail(archive) {
    const parts = [];
    if (archive.summary) {
        parts.push(`<h4>剧情总结</h4><div class="ttpm-summary">${escapeHtml(archive.summary.text)}</div>`);
    }
    if (archive.characters.length) {
        parts.push('<h4>人物</h4>');
        for (const item of archive.characters) {
            const meta = [item.category, item.tamed ? '驯服' : ''].filter(Boolean).join('｜');
            const detail = [item.notes, item.appearance, item.relationship]
                .map(part => String(part || '').trim())
                .filter(Boolean)
                .join('；');
            parts.push(`<div class="ttpm-archive-char"><b>${escapeHtml(item.name)}</b> <span class="ttpm-badge">${escapeHtml(meta)}</span>${detail ? `<p class="ttpm-notes">${escapeHtml(detail)}</p>` : ''}</div>`);
        }
    }
    return `<div class="ttpm-archive-body">${parts.join('')}</div>`;
}

function toggleArchiveInjection(id) {
    const archive = archives.find(item => item.id === id);
    if (!archive) return;
    if (state.injectedArchiveId === id) {
        state.injectedArchiveId = null;
        clearArchivePrompt();
        persist();
        renderArchives();
        toast('已撤回档案引用');
        return;
    }
    if (typeof ctx?.setExtensionPrompt !== 'function') {
        toast('当前环境不支持后台注入');
        return;
    }
    state.injectedArchiveId = id;
    if (applyArchiveInjection()) {
        persist();
        renderArchives();
        toast('AI 已能在后台读这份档案');
    } else {
        state.injectedArchiveId = null;
        persist();
    }
}

function applyArchiveInjection(options = {}) {
    if (!state?.injectedArchiveId) return false;
    const archive = archives.find(item => item.id === state.injectedArchiveId);
    if (!archive) {
        state.injectedArchiveId = null;
        clearArchivePrompt();
        persist();
        return false;
    }
    const block = buildArchiveBlock(archive);
    if (!block) {
        if (!options.silent) toast('这份档案里还没有可引用的内容');
        return false;
    }
    if (typeof ctx?.setExtensionPrompt !== 'function') {
        if (!options.silent) toast('当前环境不支持后台注入');
        return false;
    }
    try {
        ctx.setExtensionPrompt(KEY_ARCHIVE, block, POS_IN_CHAT, 5, false, ROLE_SYSTEM);
        return true;
    } catch (error) {
        console.warn('[plot-memory] inject archive failed', error);
        if (!options.silent) toast('档案引用失败');
        return false;
    }
}

function clearArchivePrompt() {
    try {
        ctx?.setExtensionPrompt?.(KEY_ARCHIVE, '', -1, 0, false, ROLE_SYSTEM);
    } catch {
        /* ignore */
    }
}

async function restoreArchive(id) {
    const archive = archives.find(item => item.id === id);
    if (!archive) return;
    const ok = await confirmDialog(`恢复档案《${archive.name}》？\n档案里的总结会替换当前总结，人物会合并进当前角色表。`);
    if (!ok) return;
    const hadSummaryInjection = Boolean(state.summary?.injected);
    if (archive.summary?.text) {
        state.summary = {
            text: archive.summary.text,
            at: archive.summary.at || Date.now(),
            index: archive.summary.index || getMessages().length,
            injected: false,
            injectedAt: 0,
        };
        if (hadSummaryInjection) {
            applySummaryInjection(state.summary.text, { silent: true });
        }
    }
    if (archive.characters.length) {
        state.characters = mergeCharacters(state.characters, archive.characters);
    }
    persist();
    refreshMentions();
    tab = 'summary';
    render();
    toast(`已恢复档案：${archive.name}`);
}

async function deleteArchive(id) {
    const archive = archives.find(item => item.id === id);
    if (!archive) return;
    const ok = await confirmDialog(`删除档案《${archive.name}》？删除后不能找回。`);
    if (!ok) return;
    archives = archives.filter(item => item.id !== id);
    if (!saveArchives()) {
        archives = loadArchives();
        return;
    }
    if (state.injectedArchiveId === id) {
        state.injectedArchiveId = null;
        clearArchivePrompt();
        persist();
    }
    if (expandedArchiveId === id) expandedArchiveId = null;
    if (archiveEditor?.draft?.id === id) archiveEditor = null;
    renderArchives();
    toast('档案已删除');
}

async function confirmDialog(text) {
    try {
        if (ctx?.callGenericPopup && ctx.POPUP_TYPE) {
            const result = await ctx.callGenericPopup(text, ctx.POPUP_TYPE.CONFIRM);
            return result === ctx.POPUP_RESULT?.AFFIRMATIVE;
        }
    } catch (error) {
        console.warn('[plot-memory] popup failed', error);
    }
    return window.confirm(text);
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
            clearArchivePrompt();
            editor = null;
            archiveEditor = null;
            expandedArchiveId = null;
            lastReminded = [];
            await loadState();
            if (state.summary?.injected) {
                applySummaryInjection(state.summary.text, { silent: true });
            }
            if (state.injectedArchiveId) {
                applyArchiveInjection({ silent: true });
            }
            render();
            window.setTimeout(refreshMentions, 400);
        });
    }

    if (types.GENERATION_STARTED) {
        events.on(types.GENERATION_STARTED, () => {
            // 宿主在聊天重新加载 / 重置消息时可能清空 extension_prompts，
            // 每次生成前把正在引用的档案补回。
            if (state?.injectedArchiveId) {
                applyArchiveInjection({ silent: true });
            }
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
