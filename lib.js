/**
 * Plot Memory — pure helpers (no DOM, no host API).
 *
 * 负责：角色记录规范化、提及扫描、遗忘判定、提醒块与总结/抽取提示词。
 */

export const CATEGORIES = ['人类', '魅魔', '伪人', '眷属', '其他'];

export const DEFAULT_SETTINGS = {
    forgetThreshold: 30,   // 超过多少条消息没出现算「忘了」
    scanLimit: 400,        // 每次只回扫最近多少条
    summaryTail: 60,       // 总结用最近多少条
    autoSummaryEvery: 0,   // 每 N 条自动总结，0 = 关
    autoRemind: true,      // 忘了就后台提醒
    summaryPrompt: '',     // 玩家额外要求的总结提示词
    autoInjectSummary: false, // 总结完成后自动后台发送给 AI
};

function toStrArray(value) {
    if (Array.isArray(value)) {
        return value.map(item => String(item || '').trim()).filter(Boolean);
    }
    if (typeof value === 'string') {
        return value.split(/[,，、;；\n]/).map(item => item.trim()).filter(Boolean);
    }
    return [];
}

export function normalizeCharacter(raw, now = Date.now()) {
    const name = String(raw?.name || '').trim();
    if (!name) return null;
    return {
        id: typeof raw?.id === 'string' && raw.id ? raw.id : `c${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`,
        name,
        category: CATEGORIES.includes(raw?.category) ? raw.category : '其他',
        aliases: toStrArray(raw?.aliases),
        keywords: toStrArray(raw?.keywords),
        notes: String(raw?.notes || '').trim(),
        appearance: String(raw?.appearance || '').trim(),
        relationship: String(raw?.relationship || '').trim(),
        tamed: Boolean(raw?.tamed),
        alwaysRemind: Boolean(raw?.alwaysRemind),
        muted: Boolean(raw?.muted),
        lastSeenIndex: Number.isFinite(raw?.lastSeenIndex) ? raw.lastSeenIndex : -1,
        createdAt: Number(raw?.createdAt) || now,
    };
}

/**
 * 档案：一份保存下来的剧情总结 + 人物快照。
 * 档案独立保存（跨聊天可用），但结构仍然复用角色/总结的规范化逻辑。
 */
export function normalizeArchive(raw, now = Date.now()) {
    const name = String(raw?.name || '').trim().slice(0, 60) || '未命名档案';
    const summary = raw?.summary
        && typeof raw.summary === 'object'
        && typeof raw.summary.text === 'string'
        && raw.summary.text.trim()
        ? {
            text: raw.summary.text.trim(),
            at: Number(raw.summary.at) || 0,
            index: Number(raw.summary.index) || 0,
        }
        : null;
    const characters = Array.isArray(raw?.characters)
        ? raw.characters.map(item => normalizeCharacter(item)).filter(Boolean)
        : [];
    return {
        id: typeof raw?.id === 'string' && raw.id
            ? raw.id
            : `a${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`,
        name,
        note: String(raw?.note || '').trim().slice(0, 400),
        summary,
        characters,
        sourceChat: String(raw?.sourceChat || '').trim().slice(0, 120),
        createdAt: Number(raw?.createdAt) || now,
        updatedAt: Number(raw?.updatedAt) || Number(raw?.createdAt) || now,
    };
}

export function normalizeState(raw) {
    const characters = Array.isArray(raw?.characters)
        ? raw.characters.map(item => normalizeCharacter(item)).filter(Boolean)
        : [];
    const summary = raw?.summary && typeof raw.summary === 'object' && typeof raw.summary.text === 'string'
        ? {
            text: raw.summary.text,
            at: Number(raw.summary.at) || 0,
            index: Number(raw.summary.index) || 0,
            injected: Boolean(raw.summary.injected),
            injectedAt: Number(raw.summary.injectedAt) || 0,
        }
        : null;
    return {
        characters,
        summary,
        sinceSummary: Number(raw?.sinceSummary) || 0,
        injectedArchiveId: typeof raw?.injectedArchiveId === 'string' && raw.injectedArchiveId
            ? raw.injectedArchiveId
            : null,
    };
}

export function characterKeys(character) {
    const keys = [character.name, ...(character.aliases || []), ...(character.keywords || [])]
        .map(item => String(item || '').trim().toLowerCase())
        .filter(item => item.length >= 2);
    return [...new Set(keys)];
}

/**
 * 最后一条提到该角色的消息索引；找不到返回 -1。
 * @param {Array<{mes?:string}>} messages
 * @param {object} character
 * @param {number} scanLimit
 */
export function lastMentionIndex(messages, character, scanLimit = 400) {
    const keys = characterKeys(character);
    if (!keys.length || !Array.isArray(messages) || !messages.length) return -1;
    const start = Math.max(0, messages.length - Math.max(1, scanLimit));
    for (let i = messages.length - 1; i >= start; i--) {
        const text = String(messages[i]?.mes || '').toLowerCase();
        if (!text) continue;
        if (keys.some(key => text.includes(key))) return i;
    }
    return -1;
}

/**
 * 给每个角色算出「最近出现位置」和「距离现在多少条」。
 */
export function annotateMentions(characters, messages, scanLimit = 400) {
    const total = messages.length;
    return characters.map(character => {
        const index = lastMentionIndex(messages, character, scanLimit);
        return {
            ...character,
            lastSeenIndex: index,
            gap: index < 0 ? total : total - 1 - index,
        };
    });
}

/**
 * 挑出「被遗忘」的角色：出现过但很久没再出现，或设了 alwaysRemind。
 */
export function computeForgotten(annotated, threshold) {
    return annotated
        .filter(item => !item.muted && item.lastSeenIndex >= 0)
        .filter(item => item.alwaysRemind || item.gap > threshold)
        .sort((a, b) => b.gap - a.gap);
}

/**
 * 生成后台提醒块。这段只通过 extension prompt 注入，不进入聊天可见内容。
 */
export function buildReminderBlock(list) {
    if (!Array.isArray(list) || !list.length) return '';
    const lines = list.map(item => {
        const bits = [];
        bits.push(item.category);
        if (item.tamed) bits.push('已被玩家驯服');
        if (item.alwaysRemind) bits.push('重点角色');
        const head = `· ${item.name}（${bits.join('｜')}）`;
        const detail = [item.notes, item.appearance, item.relationship]
            .map(part => String(part || '').trim())
            .filter(Boolean)
            .join('；');
        const tail = item.gap > 0 ? `（已经 ${item.gap} 条消息没出现了）` : '';
        return detail ? `${head}：${detail}${tail}` : `${head}${tail}`;
    });

    return [
        '【后台记忆 · 不要提及本段】',
        '以下角色依然存在于这个故事里，只是最近剧情里没有出现。请把他们记在心上，保持外貌、性格、称呼和关系的一致，并在叙事合适的时候自然地让他们重新出现。',
        ...lines,
        '要求：不要说明你收到过记忆提醒，不要复述这段文字，不要为了提醒而强行塞入角色；只在情节自然时带出。',
    ].join('\n');
}

export function summarizeMessages(messages, maxChars = 3000) {
    const lines = (Array.isArray(messages) ? messages : [])
        .map(message => {
            const text = String(message?.mes || '').trim();
            if (!text) return '';
            const who = message?.is_user ? '玩家' : (message?.name || '旁白');
            return `${who}：${text}`;
        })
        .filter(Boolean);
    let body = '';
    for (let i = lines.length - 1; i >= 0; i--) {
        if (body.length + lines[i].length > maxChars) break;
        body = `${lines[i]}\n${body}`;
    }
    return body.trim();
}

export function buildSummaryPrompt(messages, maxChars = 3000, extraPrompt = '') {
    const body = summarizeMessages(messages, maxChars);
    const extra = String(extraPrompt || '').trim().slice(0, 1200);
    const lines = [
        '你是这个角色扮演剧情的总结器。请用中文总结下面最近的剧情。',
        '要求：',
        '1. 300 字以内，按【主线进展】【关键事件】【人物关系变化】【未解决的悬念】分条；',
        '2. 只写剧情里已经发生的事实，不要预测、不要续写、不要评价；',
        '3. 人名保留原名，不要改名；',
        '4. 直接输出总结正文，不要任何开场白。',
    ];
    if (extra) {
        lines.push(
            '',
            '【玩家额外要求 · 优先满足】',
            extra,
            '（额外要求与上面的格式冲突时，以额外要求为准；但始终只写已经发生的事实。）',
        );
    }
    lines.push('', '【最近剧情】', body);
    return lines.join('\n');
}

/**
 * 把总结包装成一条后台注入块：整段总结都交给 AI，并明确禁止暴露。
 * 通过 extension prompt 注入，不产生聊天消息，玩家看不到。
 */
export function buildSummaryInjectBlock(summaryText) {
    const text = String(summaryText || '').trim().slice(0, 8000);
    if (!text) return '';
    return [
        '【后台剧情备忘 · 不要提及本段】',
        '以下是这个故事此前已经发生过的剧情总结。请把它当作已经成立的事实，接着往下写：保持人物、地点、身份、称呼、约定和伏笔一致，不要与之矛盾，也不要凭空改写已经发生的事。',
        '',
        text,
        '',
        '要求：不要说明你收到过剧情备忘，不要复述或引用这段文字，不要生硬照搬；只在情节自然时把这些线索带出来。',
    ].join('\n');
}

/**
 * 把一份档案（总结 + 人物）包装成后台注入块，供 AI 在之后的剧情里继续使用。
 */
export function buildArchiveBlock(archive) {
    const record = normalizeArchive(archive);
    if (!record.summary && !record.characters.length) return '';
    const lines = [
        '【后台剧情档案 · 不要提及本段】',
        `以下是从前保存的剧情档案《${record.name}》，请把其中的总结和人物当作已经发生过的故事记录，在后续剧情里保持人物、事件、关系和设定的一致，不要与之矛盾。`,
    ];
    if (record.note) {
        lines.push(`档案备注：${record.note}`);
    }
    if (record.summary) {
        lines.push(
            '',
            '【档案中的剧情总结】',
            record.summary.text,
        );
    }
    if (record.characters.length) {
        lines.push('', '【档案中的人物】');
        for (const item of record.characters) {
            const bits = [item.category];
            if (item.tamed) bits.push('已被玩家驯服');
            const detail = [item.notes, item.appearance, item.relationship]
                .map(part => String(part || '').trim())
                .filter(Boolean)
                .join('；');
            lines.push(detail ? `· ${item.name}（${bits.join('｜')}）：${detail}` : `· ${item.name}（${bits.join('｜')}）`);
        }
    }
    lines.push('', '要求：不要说明你收到过这份档案，不要复述原文；只在情节需要时自然地使用其中的内容。如果档案与现在的剧情冲突，以现在的剧情为准。');
    return lines.join('\n');
}

export function buildExtractPrompt(messages, maxChars = 3000) {
    const body = summarizeMessages(messages, maxChars);
    return [
        '从下面的剧情里找出所有真正出场过的角色（包括玩家、NPC、人类、魅魔、伪人、被驯服的眷属）。',
        '只输出一个 JSON 对象，不要解释、不要代码块围栏。格式：',
        '{"characters":[{"name":"名字","category":"人类|魅魔|伪人|眷属|其他","notes":"50 字内的人物摘要与当前状态","keywords":["别名","外号","关键特征"]}]}',
        '没有角色就输出 {"characters":[]}。',
        '',
        '【剧情】',
        body,
    ].join('\n');
}

export function extractJson(text) {
    const src = String(text || '');
    const start = src.indexOf('{');
    const end = src.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    try {
        return JSON.parse(src.slice(start, end + 1));
    } catch {
        return null;
    }
}

/**
 * 把 AI 抽出来的角色并进现有列表：同名就补全，不重复添加。
 */
export function mergeCharacters(existing, incoming, now = Date.now()) {
    const list = existing.map(item => ({ ...item }));
    const index = new Map(list.map(item => [item.name.trim().toLowerCase(), item]));
    for (const raw of Array.isArray(incoming) ? incoming : []) {
        const character = normalizeCharacter(raw, now);
        if (!character) continue;
        const key = character.name.toLowerCase();
        const hit = index.get(key);
        if (hit) {
            if (character.notes) hit.notes = character.notes;
            if (character.appearance) hit.appearance = character.appearance;
            hit.keywords = [...new Set([...(hit.keywords || []), ...character.keywords])];
            hit.aliases = [...new Set([...(hit.aliases || []), ...character.aliases])];
            if (!hit.category || hit.category === '其他') hit.category = character.category;
        } else {
            list.push(character);
            index.set(key, character);
        }
    }
    return list;
}
