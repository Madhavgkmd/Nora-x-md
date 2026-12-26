const axios = require('axios');
const { getSection, saveSection, onSync } = require('../../lib/dbSync');

const GPT4_API_URL = 'https://kiraxmd-api.onrender.com/api/gpt4';
const GEMINI_API_URL = 'https://kiraxmd-api.onrender.com/api/gemini';
const DEFAULT_GPT4_MODEL = '5.6';

const STORE_KEY = 'chatbot_store';
const META_CACHE_TTL_MS = 30 * 1000;
const MAX_USERS = 80;                // Safe for 256 MiB RAM / 512 MiB disk
const MAX_STORED_CHARS = 1200;
const MAX_HISTORY_ITEM_CHARS = 400;
const MAX_ENCODED_URL_BUDGET = 4800; // Safe GET URL length on Render
const RETRY_ENCODED_BUDGET = 2200;
const MAX_REPLY_CHUNK = 3600;
const MAX_BOT_MSG_IDS = 200;
const PASSIVE_COOLDOWN_MS = 1500;    // Prevents burst double-calls per user
const DEFAULT_MAX_MESSAGES = 24;     // 12 user + 12 AI (> 10 guaranteed)
const MIN_HISTORY_MESSAGES = 10;
const MAX_HISTORY_MESSAGES = 40;
const API_TIMEOUT_MS = 45000;

const FRIENDLY_SYSTEM_RULE = [
    'You are a warm, friendly, natural AI chat buddy.',
    'Talk casually and helpfully like ChatGPT chatting with a friend.',
    'Keep replies short, natural, and matched to the user\'s language/script (English, Malayalam, Manglish, Hindi, etc.).',
    'Do NOT say "Welcome to...", do NOT ask "What are we building today?", and do NOT introduce yourself as a bot.',
    'Do NOT mention any bot name or creator name unless the user directly asks.',
    'Do NOT start your reply with "Assistant:", "Bot:", or "AI:".',
    'Use simple WhatsApp formatting only (*bold*, _italic_, `code`). No HTML tags like <badge>.'
].join(' ');

const DEFAULT_STORE = {
    allGroups: false,            // true via `.chatbot on grps` / `on all`
    allDms: false,               // true via `.chatbot on dms` / `on all`
    chats: {},                   // { [chatJid]: 'on' | 'off' }
    mode: 'all',                 // 'all' = live every non-cmd text | 'reply' = swipe-reply only
    primaryApi: 'gpt4',          // 'gpt4' | 'gemini'
    model: DEFAULT_GPT4_MODEL,
    maxMessages: DEFAULT_MAX_MESSAGES,
    histories: {}                // { [userKey]: { updatedAt, messages: [{ role, text, ts }] } }
};

function clampInt(val, min, max, fallback) {
    const n = parseInt(val, 10);
    if (Number.isNaN(n)) return fallback;
    return Math.max(min, Math.min(max, n));
}

function normalizeStore(raw) {
    const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const api = String(r.primaryApi || 'gpt4').toLowerCase();
    const out = {
        // Starts OFF by default unless explicitly turned on with new per-chat/scope flags
        allGroups: r.allGroups === true,
        allDms: r.allDms === true,
        chats: {},
        mode: r.mode === 'reply' ? 'reply' : 'all',
        primaryApi: api === 'gemini' ? 'gemini' : 'gpt4',
        model: typeof r.model === 'string' && r.model.trim() ? r.model.trim() : DEFAULT_GPT4_MODEL,
        maxMessages: clampInt(r.maxMessages, MIN_HISTORY_MESSAGES, MAX_HISTORY_MESSAGES, DEFAULT_MAX_MESSAGES),
        histories: {}
    };

    if (r.chats && typeof r.chats === 'object') {
        for (const [k, v] of Object.entries(r.chats)) {
            if (v === 'on' || v === 'off') out.chats[k] = v;
        }
    }

    if (r.histories && typeof r.histories === 'object') {
        for (const [k, entry] of Object.entries(r.histories)) {
            if (!entry || !Array.isArray(entry.messages)) continue;
            const msgs = entry.messages
                .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.text === 'string' && m.text.trim())
                .slice(-out.maxMessages)
                .map((m) => ({
                    role: m.role,
                    text: m.text.slice(0, MAX_STORED_CHARS),
                    ts: Number(m.ts) || Date.now()
                }));
            if (msgs.length) {
                out.histories[k] = {
                    updatedAt: Number(entry.updatedAt) || msgs[msgs.length - 1].ts,
                    messages: msgs
                };
            }
        }
    }

    return out;
}

let store = normalizeStore(getSection(STORE_KEY, DEFAULT_STORE));

onSync(STORE_KEY, (fresh) => {
    if (fresh && typeof fresh === 'object') {
        store = normalizeStore(fresh);
    }
});

function saveStore() {
    saveSection(STORE_KEY, store);
}

// Runtime memory guards
const botMsgIds = new Set();
const activeUsers = new Set();
const userCooldowns = new Map();
const groupMetaCache = new Map();

function trackBotMsgId(sent) {
    const id = sent?.key?.id;
    if (!id) return;
    botMsgIds.add(String(id));
    if (botMsgIds.size > MAX_BOT_MSG_IDS) {
        botMsgIds.delete(botMsgIds.values().next().value);
    }
}

const cleanDigits = (val) => String(val || '').split('@')[0].split(':')[0].replace(/\D/g, '');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function unwrapMsg(m) {
    let cur = m;
    for (let i = 0; i < 8 && cur; i++) {
        if (cur.deviceSentMessage?.message) cur = cur.deviceSentMessage.message;
        else if (cur.ephemeralMessage?.message) cur = cur.ephemeralMessage.message;
        else if (cur.viewOnceMessage?.message) cur = cur.viewOnceMessage.message;
        else if (cur.viewOnceMessageV2?.message) cur = cur.viewOnceMessageV2.message;
        else if (cur.viewOnceMessageV2Extension?.message) cur = cur.viewOnceMessageV2Extension.message;
        else if (cur.documentWithCaptionMessage?.message) cur = cur.documentWithCaptionMessage.message;
        else if (cur.editedMessage?.message) cur = cur.editedMessage.message;
        else break;
    }
    return cur;
}

function isGroupStatusPayload(rawMsg) {
    if (!rawMsg) return false;
    const m = unwrapMsg(rawMsg) || rawMsg;
    return Boolean(
        rawMsg.groupStatusMessage ||
        rawMsg.groupStatusMessageV2 ||
        rawMsg.statusMentionMessage ||
        m.groupStatusMessage ||
        m.groupStatusMessageV2 ||
        m.statusMentionMessage
    );
}

function extractPlainText(root) {
    if (!root) return '';
    return root.conversation || root.extendedTextMessage?.text || '';
}

function extractAnyText(root) {
    if (!root) return '';
    return (
        root.conversation ||
        root.extendedTextMessage?.text ||
        root.imageMessage?.caption ||
        root.videoMessage?.caption ||
        root.documentMessage?.caption ||
        ''
    );
}

function extractContextInfo(root) {
    return (
        root?.extendedTextMessage?.contextInfo ||
        root?.imageMessage?.contextInfo ||
        root?.videoMessage?.contextInfo ||
        root?.audioMessage?.contextInfo ||
        root?.stickerMessage?.contextInfo ||
        root?.documentMessage?.contextInfo ||
        {}
    );
}

function isActiveForChat(chatJid) {
    if (!chatJid) return false;
    const ov = store.chats?.[chatJid];
    if (ov === 'on') return true;
    if (ov === 'off') return false;
    return chatJid.endsWith('@g.us') ? Boolean(store.allGroups) : Boolean(store.allDms);
}

function startsWithBotPrefix(text, activeSettings) {
    let prefixList = activeSettings?.prefix || ['.'];
    if (typeof prefixList === 'string') prefixList = prefixList.split(/\s+/);
    const strict = prefixList
        .map((p) => String(p || '').trim())
        .filter((p) => p && p.toLowerCase() !== 'all');
    const checkList = strict.length ? strict : ['.'];

    for (const p of checkList) {
        if (text.startsWith(p)) {
            const after = text.slice(p.length);
            if (/^[a-z0-9_]/i.test(after)) return true;
        }
    }
    return false;
}

function formatActiveSummary() {
    const parts = [];
    if (store.allGroups && store.allDms) {
        parts.push('ALL (GRPS + DMS)');
    } else {
        if (store.allGroups) parts.push('ALL GRPS');
        if (store.allDms) parts.push('ALL DMS');
    }

    const entries = Object.entries(store.chats || {});
    const onCount = entries.filter(([, v]) => v === 'on').length;
    const offCount = entries.filter(([, v]) => v === 'off').length;

    if (!store.allGroups && !store.allDms) {
        return onCount > 0 ? `ON ✅ (${onCount} CHAT${onCount === 1 ? '' : 'S'})` : 'OFF ❌';
    }
    if (onCount > 0) parts.push(`+${onCount} ON`);
    if (offCount > 0) parts.push(`-${offCount} OFF`);
    return `ON ✅ (${parts.join(' • ')})`;
}

async function getGroupMetaCached(sock, groupJid) {
    const now = Date.now();
    const cached = groupMetaCache.get(groupJid);
    if (cached && now - cached.ts < META_CACHE_TTL_MS) return cached.meta;
    try {
        const meta = await sock.groupMetadata(groupJid);
        if (meta) {
            groupMetaCache.set(groupJid, { meta, ts: now });
            if (groupMetaCache.size > 80) {
                groupMetaCache.delete(groupMetaCache.keys().next().value);
            }
            return meta;
        }
    } catch {}
    return cached?.meta || null;
}

// Consistent isolated per-user key across groups & DMs (LID/PN aware)
async function resolveUserKey(sock, msg, ctx) {
    const candidates = [
        msg?.key?.participantPn,
        msg?.key?.senderPn,
        msg?.participantPn,
        msg?.senderPn,
        ctx?.sender,
        msg?.key?.participant,
        msg?.key?.participantAlt,
        msg?.key?.remoteJidAlt,
        msg?.key?.remoteJid
    ].filter(Boolean);

    for (const raw of candidates) {
        const s = String(raw);
        if (s.endsWith('@s.whatsapp.net')) {
            const d = cleanDigits(s);
            if (d) return d;
        }
    }

    const lidJid = candidates.find((j) => String(j).endsWith('@lid'));
    if (lidJid && typeof sock?.signalRepository?.lidMapping?.getPNForLID === 'function') {
        try {
            const pn = await sock.signalRepository.lidMapping.getPNForLID(lidJid);
            const d = cleanDigits(pn);
            if (d) return d;
        } catch {}
    }

    const from = ctx?.from || msg?.key?.remoteJid || '';
    if (lidJid && from.endsWith('@g.us')) {
        const meta = await getGroupMetaCached(sock, from);
        const lidDigits = cleanDigits(lidJid);
        const found = (meta?.participants || []).find((p) => {
            const ids = [p.id, p.lid, p.phoneNumber, p.jid].filter(Boolean).map(cleanDigits);
            return ids.includes(lidDigits);
        });
        const pnDigits = cleanDigits(found?.phoneNumber || found?.jid || '');
        if (pnDigits) return pnDigits;
    }

    return cleanDigits(ctx?.senderNumber || candidates[0] || 'unknown') || 'unknown';
}

function getUserHistory(userKey) {
    const entry = store.histories[userKey];
    if (!entry || !Array.isArray(entry.messages)) return [];
    return entry.messages.slice(-store.maxMessages);
}

function appendUserTurn(userKey, userText, assistantText) {
    const now = Date.now();
    const prev = getUserHistory(userKey);
    const updated = [
        ...prev,
        { role: 'user', text: String(userText).slice(0, MAX_STORED_CHARS), ts: now },
        { role: 'assistant', text: String(assistantText).slice(0, MAX_STORED_CHARS), ts: now }
    ].slice(-store.maxMessages);

    store.histories[userKey] = { updatedAt: now, messages: updated };

    const keys = Object.keys(store.histories);
    if (keys.length > MAX_USERS) {
        keys.sort((a, b) => (store.histories[a]?.updatedAt || 0) - (store.histories[b]?.updatedAt || 0));
        while (Object.keys(store.histories).length > MAX_USERS && keys.length) {
            delete store.histories[keys.shift()];
        }
    }

    saveStore();
}

// ==========================================
// 🔌 GET API CALLER (URL-safe + Auto Fallback)
// ==========================================
function buildCompactPrompt(history, currentPrompt, encodedBudget) {
    const latestBlock = `User: ${currentPrompt}\nAssistant:`;
    if (encodedBudget <= 0) {
        return `${FRIENDLY_SYSTEM_RULE}\n\n${latestBlock}`;
    }

    const baseText = `${FRIENDLY_SYSTEM_RULE}\n\n${latestBlock}`;
    let curLen = encodeURIComponent(baseText).length;
    const selected = [];

    for (let i = history.length - 1; i >= 0; i--) {
        const h = history[i];
        const label = h.role === 'assistant' ? 'Assistant' : 'User';
        const snippet = String(h.text || '').replace(/\s+/g, ' ').trim().slice(0, MAX_HISTORY_ITEM_CHARS);
        if (!snippet) continue;
        const line = `${label}: ${snippet}\n`;
        const encLen = encodeURIComponent(line).length;
        if (curLen + encLen > encodedBudget) break;
        selected.unshift(line);
        curLen += encLen;
    }

    if (!selected.length) return baseText;
    return `${FRIENDLY_SYSTEM_RULE}\n\nRecent chat:\n${selected.join('')}\n${latestBlock}`;
}

function extractApiResult(data) {
    if (data && typeof data === 'object' && data.status === false) {
        throw new Error(data.message || data.error || 'API returned status=false');
    }
    const raw = typeof data === 'string'
        ? data
        : (data?.result ?? data?.reply ?? data?.response ?? data?.answer ?? data?.output ?? '');
    const cleaned = String(raw || '')
        .replace(/<badge\b[^>]*>[\s\S]*?<\/badge>/gi, '')
        .replace(/<badge\b[^>]*\/?>/gi, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim()
        .replace(/^(?:assistant|bot|ai|reply)\s*:\s*/i, '')
        .trim();
    if (!cleaned) throw new Error('Empty response from API.');
    return cleaned;
}

async function requestSingleEndpoint(apiName, promptText) {
    const encoded = encodeURIComponent(promptText);
    const model = store.model || DEFAULT_GPT4_MODEL;
    const url = apiName === 'gemini'
        ? `${GEMINI_API_URL}?q=${encoded}`
        : `${GPT4_API_URL}?prompt=${encoded}&model=${encodeURIComponent(model)}`;

    const res = await axios.get(url, {
        timeout: API_TIMEOUT_MS,
        headers: {
            'User-Agent': 'Mozilla/5.0',
            'Accept': 'application/json'
        }
    });

    return extractApiResult(res.data);
}

async function callWithFallback(history, currentPrompt) {
    const order = store.primaryApi === 'gemini'
        ? ['gemini', 'gpt4']
        : ['gpt4', 'gemini'];
    const budgets = [MAX_ENCODED_URL_BUDGET, RETRY_ENCODED_BUDGET, 0];
    let lastErr = null;

    for (const apiName of order) {
        for (const budget of budgets) {
            const payload = buildCompactPrompt(history, currentPrompt, budget);
            try {
                return await requestSingleEndpoint(apiName, payload);
            } catch (err) {
                lastErr = err;
                const status = err?.response?.status;
                if (status === 400 || status === 413 || status === 414 || status === 431) {
                    continue;
                }
                break;
            }
        }
    }

    throw lastErr || new Error('Both AI endpoints failed.');
}

function splitForWhatsApp(text, maxLen = MAX_REPLY_CHUNK) {
    const clean = String(text || '').trim();
    if (clean.length <= maxLen) return [clean];

    const chunks = [];
    let rest = clean;
    while (rest.length > maxLen && chunks.length < 3) {
        let cut = rest.lastIndexOf('\n\n', maxLen);
        if (cut < maxLen * 0.4) cut = rest.lastIndexOf('\n', maxLen);
        if (cut < maxLen * 0.4) cut = rest.lastIndexOf(' ', maxLen);
        if (cut < 1) cut = maxLen;
        chunks.push(rest.slice(0, cut).trim());
        rest = rest.slice(cut).trim();
    }
    if (rest) chunks.push(rest.slice(0, maxLen));
    return chunks.filter(Boolean);
}

function formatApiError(err) {
    const status = err?.response?.status;
    if (status === 429) return 'Rate limit reached. Wait a few seconds and try again.';
    if (status === 502 || status === 503 || status === 504) return 'AI server is waking up or busy. Try again in a moment.';
    if (status === 414) return 'Chat history URL was too long. Run `.chatbot clear` and retry.';
    if (err?.code === 'ECONNABORTED' || /timeout/i.test(err?.message || '')) {
        return 'AI server took too long to respond. Try once more.';
    }
    return err?.message || 'Unexpected AI error.';
}

async function runChatTurn(sock, msg, ctx, userPrompt, quotedText = '', silentIfBusy = false) {
    const from = ctx.from;
    const userKey = await resolveUserKey(sock, msg, ctx);

    if (activeUsers.has(userKey)) {
        if (!silentIfBusy) {
            await ctx.reply('⏳ *Wait for your previous reply to finish!*');
        }
        return true;
    }

    if (silentIfBusy) {
        const now = Date.now();
        const last = userCooldowns.get(userKey) || 0;
        if (now - last < PASSIVE_COOLDOWN_MS) return true;
        userCooldowns.set(userKey, now);
        if (userCooldowns.size > 120) userCooldowns.delete(userCooldowns.keys().next().value);
    }

    activeUsers.add(userKey);
    const fullPrompt = quotedText
        ? `Replying to: "${quotedText.slice(0, 600)}"\nMessage: ${userPrompt}`
        : userPrompt;

    try {
        sock.sendPresenceUpdate('composing', from).catch(() => {});
        const history = getUserHistory(userKey);
        const answer = await callWithFallback(history, fullPrompt);

        appendUserTurn(userKey, userPrompt, answer);

        const chunks = splitForWhatsApp(answer);
        for (let i = 0; i < chunks.length; i++) {
            if (i > 0) await sleep(350);
            const sent = await sock.sendMessage(
                from,
                { text: chunks[i] },
                { quoted: msg }
            );
            trackBotMsgId(sent);
        }
        return true;
    } catch (err) {
        if (!silentIfBusy) {
            await ctx.reply(`❌ *Chat Error:* ${formatApiError(err)}`);
        } else {
            console.error('❌ [CHATBOT]:', formatApiError(err));
        }
        return true;
    } finally {
        sock.sendPresenceUpdate('paused', from).catch(() => {});
        activeUsers.delete(userKey);
    }
}

function formatStatusCard(p, from, userCount) {
    const activeHere = isActiveForChat(from);
    const ov = store.chats?.[from];
    const hereLabel = ov
        ? ov.toUpperCase()
        : (activeHere ? 'ON (via ALL)' : 'OFF');
    const apiLabel = store.primaryApi === 'gemini'
        ? 'Gemini (Fallback: GPT4)'
        : `GPT4 v${store.model} (Fallback: Gemini)`;

    return (
        `╭━━〔 *💬 ʟɪᴠᴇ ᴀɪ ᴄʜᴀᴛʙᴏᴛ* 〕━━╮\n` +
        `┃ *ɢʟᴏʙᴀʟ:* ${formatActiveSummary()}\n` +
        `┃ *ᴛʜɪꜱ ᴄʜᴀᴛ:* ${hereLabel}\n` +
        `┃ *ᴍᴏᴅᴇ:* ${store.mode.toUpperCase()} (${store.mode === 'all' ? 'No prefix needed' : 'Reply only'})\n` +
        `┃ *ᴀᴘɪ:* ${apiLabel}\n` +
        `┃ *ʏᴏᴜʀ ʜɪꜱᴛᴏʀʏ:* ${userCount}/${store.maxMessages} msgs\n` +
        `╰━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
        `• \`${p}chatbot on\` / \`off\` — This chat only\n` +
        `• \`${p}chatbot on grps\` / \`on dms\` / \`on all\`\n` +
        `• \`${p}chatbot history\` / \`clear\`\n` +
        `• \`${p}chatbot help\` — Full commands`
    );
}

module.exports = {
    command: 'chatbot',
    category: 'ai',

    // Live ChatGPT-style listener (runs only in chats where chatbot is ON)
    async before(sock, msg, ctx) {
        if (!msg?.message || msg?.key?.fromMe) return false;
        const from = ctx.from;
        if (!from || from === 'status@broadcast') return false;
        if (isGroupStatusPayload(msg.message)) return false;
        if (!isActiveForChat(from)) return false;

        const root = unwrapMsg(msg.message);
        const text = extractPlainText(root).trim();
        if (!text) return false;

        // Never intercept live eval (`>`), `pluginai`, bot prefixes, or `@all` mass tags
        if (text.trimStart().startsWith('>')) return false;
        if (/^pluginai(?:\s|$|[,:;-])/i.test(text)) return false;
        if (startsWithBotPrefix(text, ctx.activeSettings)) return false;
        if (/(^|\s)@(all|everyone|here)\b/i.test(text)) return false;

        const ctxInfo = extractContextInfo(root);
        const stanzaId = ctxInfo?.stanzaId ? String(ctxInfo.stanzaId) : '';

        // Let pluginai handle swipe-replies to its own messages
        if (stanzaId && global.noraPluginAiMsgIds?.has(stanzaId)) return false;

        if (store.mode === 'reply') {
            if (!stanzaId || !botMsgIds.has(stanzaId)) return false;
        }

        const quotedRoot = unwrapMsg(ctxInfo?.quotedMessage);
        const quotedText = extractAnyText(quotedRoot).trim();

        return await runChatTurn(sock, msg, ctx, text, quotedText, true);
    },

    async execute(sock, msg, args, ctx) {
        const { reply, isOwner, prefix, from } = ctx;
        const p = prefix || '.';
        const isGroup = from.endsWith('@g.us');
        const root = unwrapMsg(msg.message);
        const ctxInfo = extractContextInfo(root);
        const quotedRoot = unwrapMsg(ctxInfo?.quotedMessage);
        const quotedText = extractAnyText(quotedRoot).trim();

        const first = (args[0] || '').toLowerCase();
        const second = (args[1] || '').toLowerCase();

        if (!args.length && !quotedText) {
            const userKey = await resolveUserKey(sock, msg, ctx);
            return reply(formatStatusCard(p, from, getUserHistory(userKey).length));
        }

        if (first === 'help' && args.length === 1) {
            return reply(
                `╭━━〔 *💬 ᴄʜᴀᴛʙᴏᴛ ʜᴇʟᴘ* 〕━━╮\n` +
                `• \`${p}chatbot on\` — Live chat ON (this chat only)\n` +
                `• \`${p}chatbot off\` — Live chat OFF (this chat only)\n` +
                `• \`${p}chatbot on grps\` / \`off grps\` — All groups\n` +
                `• \`${p}chatbot on dms\` / \`off dms\` — All DMs\n` +
                `• \`${p}chatbot on all\` / \`off all\` — Everywhere\n` +
                `• \`${p}chatbot mode all\` — Every text replies _(default)_\n` +
                `• \`${p}chatbot mode reply\` — Only swipe-replies\n` +
                `• \`${p}chatbot list\` — Active chats list\n` +
                `• \`${p}chatbot history\` — View your memory\n` +
                `• \`${p}chatbot clear\` — Clear your memory\n` +
                `• \`${p}chatbot api gpt4 | gemini\` — Switch API\n` +
                `• \`${p}chatbot model 5.6\` — Change GPT4 model\n` +
                `• \`${p}chatbot limit 24\` — History (${MIN_HISTORY_MESSAGES}-${MAX_HISTORY_MESSAGES})\n` +
                `• \`${p}chatbot clearall\` — Clear all users' memory\n` +
                `╰━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
                `_Need NORA X MD plugins? Use \`${p}pluginai <idea>\`._`
            );
        }

        if (first === 'list' && args.length === 1) {
            if (!isOwner) return reply('⚠️ *Only Owner / Sudo can view the active chat list!*');
            const entries = Object.entries(store.chats || {});
            const shown = entries.slice(0, 15).map(([jid, st], i) => `*${i + 1}.* \`${jid}\` → ${st.toUpperCase()}`);
            return reply(
                `╭━━〔 *📋 ᴄʜᴀᴛʙᴏᴛ ʟɪꜱᴛ* 〕━━╮\n` +
                `┃ *ᴀʟʟ ɢʀᴏᴜᴘꜱ:* ${store.allGroups ? 'ON' : 'OFF'}\n` +
                `┃ *ᴀʟʟ ᴅᴍꜱ:* ${store.allDms ? 'ON' : 'OFF'}\n` +
                `╰━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
                `${shown.length ? shown.join('\n') : '_No individual overrides._'}`
            );
        }

        if (first === 'history' && args.length === 1) {
            const userKey = await resolveUserKey(sock, msg, ctx);
            const hist = getUserHistory(userKey);
            if (!hist.length) {
                return reply('ℹ️ *No saved chat history for you yet.*');
            }
            const lines = hist.map((h, i) => {
                const who = h.role === 'user' ? 'You' : 'AI';
                const snippet = h.text.replace(/\s+/g, ' ').slice(0, 50);
                return `*${i + 1}.* [${who}] ${snippet}${h.text.length > 50 ? '...' : ''}`;
            }).join('\n');
            return reply(
                `╭━━〔 *🧠 ʏᴏᴜʀ ʜɪꜱᴛᴏʀʏ (${hist.length}/${store.maxMessages})* 〕━━╮\n\n` +
                `${lines}\n\n` +
                `_Clear yours: \`${p}chatbot clear\`_`
            );
        }

        if ((first === 'clear' || first === 'reset') && args.length === 1) {
            const userKey = await resolveUserKey(sock, msg, ctx);
            if (!store.histories[userKey]) {
                return reply('ℹ️ *Your chat history is already empty.*');
            }
            delete store.histories[userKey];
            saveStore();
            return reply('🗑️ *Your chat history has been cleared!*');
        }

        // `autodl`-style ON / OFF
        const scopeSet = ['grps', 'groups', 'allgrps', 'allgroups', 'dms', 'pms', 'alldms', 'allpms', 'all', 'global'];
        if ((first === 'on' || first === 'off') && (args.length === 1 || (args.length === 2 && scopeSet.includes(second)))) {
            if (!isOwner) return reply('⚠️ *Only Owner / Sudo can toggle live chatbot!*');
            const isOn = first === 'on';

            if (['grps', 'groups', 'allgrps', 'allgroups'].includes(second)) {
                store.allGroups = isOn;
                if (!isOn) {
                    for (const k of Object.keys(store.chats)) {
                        if (k.endsWith('@g.us')) delete store.chats[k];
                    }
                }
                saveStore();
                return reply(`✅ *ᴄʜᴀᴛʙᴏᴛ (ᴀʟʟ ɢʀᴏᴜᴘꜱ):* *${isOn ? 'ON ✅' : 'OFF ❌'}*`);
            }

            if (['dms', 'pms', 'alldms', 'allpms'].includes(second)) {
                store.allDms = isOn;
                if (!isOn) {
                    for (const k of Object.keys(store.chats)) {
                        if (!k.endsWith('@g.us')) delete store.chats[k];
                    }
                }
                saveStore();
                return reply(`✅ *ᴄʜᴀᴛʙᴏᴛ (ᴀʟʟ ᴅᴍꜱ):* *${isOn ? 'ON ✅' : 'OFF ❌'}*`);
            }

            if (['all', 'global'].includes(second)) {
                store.allGroups = isOn;
                store.allDms = isOn;
                if (!isOn) store.chats = {};
                saveStore();
                return reply(`✅ *ᴄʜᴀᴛʙᴏᴛ (ᴇᴠᴇʀʏᴡʜᴇʀᴇ):* *${isOn ? 'ON ✅' : 'OFF ❌'}*`);
            }

            // Single chat only
            if (isOn) {
                store.chats[from] = 'on';
            } else if (isGroup ? store.allGroups : store.allDms) {
                store.chats[from] = 'off';
            } else {
                delete store.chats[from];
            }
            saveStore();
            return reply(
                `✅ *ᴄʜᴀᴛʙᴏᴛ (ᴛʜɪꜱ ${isGroup ? 'ɢʀᴏᴜᴘ' : 'ᴅᴍ'}):* *${isOn ? 'ON ✅' : 'OFF ❌'}*\n` +
                (isOn
                    ? `_Now just type normally without any prefix! Commands still work normally._`
                    : `_Off everywhere: \`${p}chatbot off all\`_`)
            );
        }

        if (first === 'mode' && args.length === 2 && (second === 'all' || second === 'reply')) {
            if (!isOwner) return reply('⚠️ *Only Owner / Sudo can change chatbot mode!*');
            store.mode = second;
            saveStore();
            return reply(
                `✅ *ᴄʜᴀᴛʙᴏᴛ ᴍᴏᴅᴇ:* *${second.toUpperCase()}*\n` +
                `_${second === 'all' ? 'Replies to every normal message.' : 'Replies only when you swipe-reply to AI.'}_`
            );
        }

        if (first === 'api' && args.length === 2 && (second === 'gpt4' || second === 'gemini')) {
            if (!isOwner) return reply('⚠️ *Only Owner / Sudo can switch API!*');
            store.primaryApi = second;
            saveStore();
            return reply(`✅ *Primary API:* *${second.toUpperCase()}* (Fallback: *${second === 'gpt4' ? 'GEMINI' : 'GPT4'}*)`);
        }

        if (first === 'model' && args.length === 2) {
            if (!isOwner) return reply('⚠️ *Only Owner / Sudo can change model!*');
            store.model = (second === 'default' || second === 'reset') ? DEFAULT_GPT4_MODEL : args[1].trim();
            saveStore();
            return reply(`✅ *GPT4 Model:* \`${store.model}\``);
        }

        if (first === 'limit' && args.length === 2 && !Number.isNaN(parseInt(args[1], 10))) {
            if (!isOwner) return reply('⚠️ *Only Owner / Sudo can change history limit!*');
            const n = parseInt(args[1], 10);
            if (n < MIN_HISTORY_MESSAGES || n > MAX_HISTORY_MESSAGES) {
                return reply(`⚠️ *Choose between ${MIN_HISTORY_MESSAGES} and ${MAX_HISTORY_MESSAGES}!*`);
            }
            store.maxMessages = n;
            for (const entry of Object.values(store.histories)) {
                if (Array.isArray(entry.messages) && entry.messages.length > n) {
                    entry.messages = entry.messages.slice(-n);
                }
            }
            saveStore();
            return reply(`✅ *History limit:* *${n} messages/user*`);
        }

        if (first === 'clearall' && args.length === 1) {
            if (!isOwner) return reply('⚠️ *Only Owner / Sudo can clear all histories!*');
            const total = Object.keys(store.histories).length;
            store.histories = {};
            saveStore();
            return reply(`🧹 *Cleared chat history for ${total} user${total === 1 ? '' : 's'}!*`);
        }

        // One-shot `.chatbot <question>` works even when live mode isn't toggled
        const prompt = args.join(' ').trim() || 'Respond to this message.';
        await runChatTurn(sock, msg, ctx, prompt, quotedText, false);
    }
};
