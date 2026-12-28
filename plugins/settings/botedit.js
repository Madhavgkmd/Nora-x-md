// File: plugins/settings/botedit.js
const https = require('https');
const axios = require('axios');
const { downloadContentFromMessage } = require('@whiskeysockets/baileys');

let dbSync = {};
try {
    dbSync = require('../../lib/dbSync');
} catch {
    try {
        dbSync = require('../lib/dbSync');
    } catch {}
}

const API_BASES = [
    (process.env.NORA_API || 'https://nora-api-3u2w.onrender.com').replace(/\/+$/, ''),
    (process.env.KIRAXMD_API || 'https://kiraxmd-api.onrender.com').replace(/\/+$/, '')
].filter((v, i, a) => v && a.indexOf(v) === i);

const UPLOAD_API_URLS = [
    ...(process.env.UPLOAD_RELAY_URL ? [process.env.UPLOAD_RELAY_URL.trim().replace(/\/+$/, '')] : []),
    ...API_BASES.map((b) => `${b}/api/upload`)
].filter((v, i, a) => v && a.indexOf(v) === i);

const DEFAULT_MENU_IMAGE = 'https://files.catbox.moe/6vit0z.png';
const DEFAULT_BOT_NAME = 'NORA X MD';
const DEFAULT_OWNER_NAME = 'Madhav';
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const DEFAULT_EMOJIS = ['❤️', '🔥', '😂', '👍', '✨', '😎', '💯', '🤩', '⚡', '🙏'];
const SESSION_TTL_MS = 5 * 60 * 1000;

const ipv4Agent = new https.Agent({ family: 4, keepAlive: false });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const toSmallCaps = (text) => {
    const map = {
        'a': 'ᴀ', 'b': 'ʙ', 'c': 'ᴄ', 'd': 'ᴅ', 'e': 'ᴇ', 'f': 'ꜰ', 'g': 'ɢ', 'h': 'ʜ',
        'i': 'ɪ', 'j': 'ᴊ', 'k': 'ᴋ', 'l': 'ʟ', 'm': 'ᴍ', 'n': 'ɴ', 'o': 'ᴏ', 'p': 'ᴘ',
        'q': 'ǫ', 'r': 'ʀ', 's': 'ꜱ', 't': 'ᴛ', 'u': 'ᴜ', 'v': 'ᴠ', 'w': 'ᴡ', 'x': 'x',
        'y': 'ʏ', 'z': 'ᴢ'
    };
    return String(text || '').toLowerCase().split('').map((c) => map[c] || c).join('');
};

function clampInt(val, min, max, fallback) {
    const n = parseInt(val, 10);
    if (Number.isNaN(n)) return fallback;
    return Math.max(min, Math.min(max, n));
}

function escapeRegex(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ==========================================
// 💾 AUTO-FEATURES CONFIG (DB Synced)
// ==========================================
const DEFAULT_AUTO_CFG = {
    autoreact: {
        enabled: false,
        scope: 'all',
        trigger: 'all',
        mode: 'random',
        emoji: '❤️',
        emojis: [...DEFAULT_EMOJIS],
        keywords: {},
        delayMs: 400,
        cooldownMs: 2000,
        chance: 100,
        ignoreOwner: false,
        inPrivate: false,
        groups: {}
    },
    autotyping: {
        enabled: false,
        scope: 'all',
        trigger: 'all',
        durationMs: 3000,
        cooldownMs: 3000,
        ignoreOwner: false,
        inPrivate: false,
        groups: {}
    },
    autovoice: {
        enabled: false,
        scope: 'all',
        trigger: 'all',
        durationMs: 3000,
        cooldownMs: 3000,
        ignoreOwner: false,
        inPrivate: false,
        groups: {}
    }
};

function mergeSection(raw, def) {
    const out = { ...def, ...(raw && typeof raw === 'object' ? raw : {}) };
    out.groups = out.groups && typeof out.groups === 'object' ? { ...out.groups } : {};
    return out;
}

function normalizeAutoCfg(raw) {
    const r = raw && typeof raw === 'object' ? raw : {};
    const out = {
        autoreact: mergeSection(r.autoreact, DEFAULT_AUTO_CFG.autoreact),
        autotyping: mergeSection(r.autotyping, DEFAULT_AUTO_CFG.autotyping),
        autovoice: mergeSection(r.autovoice, DEFAULT_AUTO_CFG.autovoice)
    };
    out.autoreact.emojis = Array.isArray(r.autoreact?.emojis)
        ? r.autoreact.emojis.map((e) => String(e).trim()).filter(Boolean)
        : [...DEFAULT_EMOJIS];
    out.autoreact.keywords = r.autoreact?.keywords && typeof r.autoreact.keywords === 'object'
        ? { ...r.autoreact.keywords } : {};
    out.autoreact.delayMs = clampInt(out.autoreact.delayMs, 0, 5000, 400);
    out.autoreact.cooldownMs = clampInt(out.autoreact.cooldownMs, 500, 60000, 2000);
    out.autoreact.chance = clampInt(out.autoreact.chance, 1, 100, 100);

    out.autotyping.durationMs = clampInt(out.autotyping.durationMs, 1000, 15000, 3000);
    out.autotyping.cooldownMs = clampInt(out.autotyping.cooldownMs, 1000, 60000, 3000);

    out.autovoice.durationMs = clampInt(out.autovoice.durationMs, 1000, 15000, 3000);
    out.autovoice.cooldownMs = clampInt(out.autovoice.cooldownMs, 1000, 60000, 3000);
    return out;
}

let autoCfg = normalizeAutoCfg(
    typeof dbSync.getSection === 'function' ? dbSync.getSection('botedit_auto', DEFAULT_AUTO_CFG) : DEFAULT_AUTO_CFG
);

if (typeof dbSync.onSync === 'function') {
    dbSync.onSync('botedit_auto', (fresh) => {
        if (fresh && typeof fresh === 'object') autoCfg = normalizeAutoCfg(fresh);
    });
}

function saveAutoCfg() {
    if (typeof dbSync.saveSection === 'function') {
        dbSync.saveSection('botedit_auto', autoCfg);
    }
}

function persistSettings(activeSettings, config, patch) {
    if (activeSettings && typeof activeSettings === 'object') Object.assign(activeSettings, patch);
    if (config?.settings && typeof config.settings === 'object') Object.assign(config.settings, patch);
    if (typeof config?.saveSettings === 'function') {
        config.saveSettings();
    } else if (typeof dbSync.saveSection === 'function') {
        dbSync.saveSection('settings', config?.settings || activeSettings);
    }
}

const reactCooldowns = new Map();
const presenceCooldowns = new Map();
const presenceTimers = new Map();
const settingsSessions = new Map();
let reactSeqIdx = 0;

function saveSettingsSession(msgId, payload) {
    if (!msgId) return;
    const timer = setTimeout(() => settingsSessions.delete(msgId), SESSION_TTL_MS);
    if (typeof timer.unref === 'function') timer.unref();
    settingsSessions.set(msgId, { ...payload, timer });
    if (settingsSessions.size > 60) {
        const oldest = settingsSessions.keys().next().value;
        const old = settingsSessions.get(oldest);
        if (old?.timer) clearTimeout(old.timer);
        settingsSessions.delete(oldest);
    }
}

function unwrapMsg(m) {
    let cur = m;
    for (let i = 0; i < 8 && cur; i++) {
        if (cur.deviceSentMessage?.message) cur = cur.deviceSentMessage.message;
        else if (cur.ephemeralMessage?.message) cur = cur.ephemeralMessage.message;
        else if (cur.viewOnceMessage?.message) cur = cur.viewOnceMessage.message;
        else if (cur.viewOnceMessageV2?.message) cur = cur.viewOnceMessageV2.message;
        else if (cur.viewOnceMessageV2Extension?.message) cur = cur.viewOnceMessageV2Extension.message;
        else if (cur.documentWithCaptionMessage?.message) cur = cur.documentWithCaptionMessage.message;
        else break;
    }
    return cur;
}

function extractContextInfo(root) {
    return (
        root?.extendedTextMessage?.contextInfo ||
        root?.imageMessage?.contextInfo ||
        root?.videoMessage?.contextInfo ||
        root?.audioMessage?.contextInfo ||
        root?.documentMessage?.contextInfo ||
        {}
    );
}

// ==========================================
// 📵 CALL REJECT LISTENER
// ==========================================
function ensureCallListener(sock, activeSettings) {
    if (!sock?.ev) return;
    sock.__noraSettingsRef = activeSettings;
    if (sock.__noraRejectCallHooked) return;
    sock.__noraRejectCallHooked = true;

    sock.ev.on('call', async (calls) => {
        const settings = sock.__noraSettingsRef || activeSettings || {};
        if (!settings.rejectCall) return;
        for (const call of calls || []) {
            if (call.status === 'offer') {
                try { await sock.rejectCall(call.id, call.from); } catch {}
            }
        }
    });
}

// ==========================================
// 🖼️ IMAGE UPLOAD HELPER (Nora API -> Kira API -> Catbox -> Uguu)
// ==========================================
async function streamToBufferBounded(stream, maxBytes) {
    const chunks = [];
    let total = 0;
    for await (const chunk of stream) {
        total += chunk.length;
        if (total > maxBytes) {
            if (typeof stream?.destroy === 'function') stream.destroy();
            throw new Error(`File too large (max ${(maxBytes / 1024 / 1024).toFixed(0)} MB)`);
        }
        chunks.push(chunk);
    }
    return Buffer.concat(chunks, total);
}

async function uploadImageBuffer(buffer, fileName = `menu_${Date.now()}.jpg`, mime = 'image/jpeg') {
    const cleanMime = String(mime || 'image/jpeg').split(';')[0].trim().toLowerCase() || 'image/jpeg';

    for (const uploadUrl of UPLOAD_API_URLS) {
        const rawEndpoint = `${uploadUrl}?filename=${encodeURIComponent(fileName)}`;
        for (let attempt = 1; attempt <= 2; attempt++) {
            try {
                const { data } = await axios.post(rawEndpoint, buffer, {
                    timeout: 35000,
                    maxBodyLength: 20 * 1024 * 1024,
                    httpsAgent: ipv4Agent,
                    transformRequest: [(d) => d],
                    headers: { 'Content-Type': cleanMime, 'Content-Length': buffer.length, 'User-Agent': 'Mozilla/5.0' }
                });
                const rawUrl = data?.result?.url || (typeof data?.result === 'string' ? data.result : '') || data?.url || '';
                if (data?.status !== false && /^https?:\/\//i.test(rawUrl.trim())) return rawUrl.trim();
            } catch (err) {
                const status = err?.response?.status;
                if (status === 400 || status === 415) {
                    try {
                        const { data } = await axios.post(
                            uploadUrl,
                            { base64: buffer.toString('base64'), filename: fileName, mime: cleanMime },
                            { timeout: 35000, maxBodyLength: 20 * 1024 * 1024, httpsAgent: ipv4Agent, headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0' } }
                        );
                        const rawUrl = data?.result?.url || (typeof data?.result === 'string' ? data.result : '') || data?.url || '';
                        if (data?.status !== false && /^https?:\/\//i.test(rawUrl.trim())) return rawUrl.trim();
                    } catch {}
                    break;
                }
                if (attempt === 1 && (!status || status >= 502)) { await sleep(1500); continue; }
                break;
            }
        }
    }

    const blob = new Blob([buffer], { type: cleanMime });
    try {
        const form = new FormData();
        form.append('reqtype', 'fileupload');
        form.append('fileToUpload', blob, fileName);
        const res = await fetch('https://catbox.moe/user/api.php', { method: 'POST', body: form, headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(25000) });
        const text = (await res.text()).trim();
        if (res.ok && text.startsWith('http')) return text;
    } catch {}

    try {
        const form = new FormData();
        form.append('files[]', blob, fileName);
        const res = await fetch('https://uguu.se/upload', { method: 'POST', body: form, headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(25000) });
        const data = await res.json();
        if (data?.success && data?.files?.[0]?.url) return data.files[0].url;
    } catch {}

    throw new Error('Image upload failed. Try passing a direct image URL.');
}

// ==========================================
// 👁️ AUTO WATCH HOOKS (React, Typing, Recording, RejectCall)
// ==========================================
function isModuleActiveForChat(modCfg, chatJid) {
    const isGroup = chatJid.endsWith('@g.us');
    if (isGroup && modCfg.groups && modCfg.groups[chatJid]) {
        return String(modCfg.groups[chatJid]).toLowerCase() !== 'off';
    }
    if (!modCfg.enabled) return false;
    if (modCfg.scope === 'group' && !isGroup) return false;
    if (modCfg.scope === 'dm' && isGroup) return false;
    return true;
}

function matchKeyword(text, keyword) {
    const t = String(text || '').toLowerCase().trim();
    const k = String(keyword || '').toLowerCase().trim();
    if (!t || !k) return false;
    if (/^[a-z0-9]{1,3}$/i.test(k)) return new RegExp(`(^|\\s)${escapeRegex(k)}(\\s|$|[!?.,])`, 'i').test(t);
    return t.includes(k);
}

function handleAutoReact(sock, msg, ctx) {
    const r = autoCfg.autoreact;
    const from = ctx.from;
    if (!isModuleActiveForChat(r, from) || msg.key?.fromMe || ctx.isBanned) return;
    if (ctx.isPrivateBlocked && !r.inPrivate) return;
    if (r.ignoreOwner && ctx.isOwner) return;

    const now = Date.now();
    if (now - (reactCooldowns.get(from) || 0) < r.cooldownMs) return;

    const text = String(ctx.content || '').trim();
    let chosenEmoji = '';

    if (r.trigger === 'keyword' || r.trigger === 'both' || r.trigger === 'all') {
        for (const [word, em] of Object.entries(r.keywords || {})) {
            if (matchKeyword(text, word)) { chosenEmoji = em; break; }
        }
    }

    if (!chosenEmoji) {
        if (r.trigger === 'keyword') return;
        if ((r.trigger === 'cmd' || r.trigger === 'both') && !ctx.isCmd) return;
        if (r.trigger === 'all' && !ctx.isCmd && r.chance < 100 && Math.random() * 100 > r.chance) return;

        const pool = r.emojis.length ? r.emojis : DEFAULT_EMOJIS;
        if (r.mode === 'fixed') chosenEmoji = r.emoji || pool[0];
        else if (r.mode === 'seq') { chosenEmoji = pool[reactSeqIdx % pool.length]; reactSeqIdx = (reactSeqIdx + 1) % pool.length; }
        else chosenEmoji = pool[Math.floor(Math.random() * pool.length)];
    }

    if (!chosenEmoji) return;
    reactCooldowns.set(from, now);
    if (reactCooldowns.size > 200) reactCooldowns.delete(reactCooldowns.keys().next().value);

    const doReact = () => sock.sendMessage(from, { react: { text: chosenEmoji, key: msg.key } }).catch(() => {});
    if (r.delayMs > 0) {
        const t = setTimeout(doReact, r.delayMs);
        if (typeof t.unref === 'function') t.unref();
    } else doReact();
}

function clearPresenceTimers(chatJid) {
    const arr = presenceTimers.get(chatJid);
    if (arr) { for (const id of arr) clearTimeout(id); presenceTimers.delete(chatJid); }
}

function handleAutoPresence(sock, msg, ctx) {
    const from = ctx.from;
    if (msg.key?.fromMe || ctx.isBanned) return;

    const tp = autoCfg.autotyping;
    const av = autoCfg.autovoice;

    const typingOk = isModuleActiveForChat(tp, from) &&
        !(ctx.isPrivateBlocked && !tp.inPrivate) &&
        !(tp.ignoreOwner && ctx.isOwner) &&
        !(tp.trigger === 'cmd' && !ctx.isCmd);

    const voiceOk = isModuleActiveForChat(av, from) &&
        !(ctx.isPrivateBlocked && !av.inPrivate) &&
        !(av.ignoreOwner && ctx.isOwner) &&
        !(av.trigger === 'cmd' && !ctx.isCmd);

    if (!typingOk && !voiceOk) return;

    const now = Date.now();
    const cd = Math.min(typingOk ? tp.cooldownMs : 60000, voiceOk ? av.cooldownMs : 60000);
    if (now - (presenceCooldowns.get(from) || 0) < cd) return;
    presenceCooldowns.set(from, now);
    if (presenceCooldowns.size > 200) presenceCooldowns.delete(presenceCooldowns.keys().next().value);

    clearPresenceTimers(from);
    const timers = [];
    const dur = voiceOk ? (av.durationMs || 3000) : (tp.durationMs || 3000);

    if (typingOk && voiceOk) {
        sock.sendPresenceUpdate('composing', from).catch(() => {});
        const mid = setTimeout(() => sock.sendPresenceUpdate('recording', from).catch(() => {}), Math.floor(dur / 2));
        if (typeof mid.unref === 'function') mid.unref();
        timers.push(mid);
    } else if (voiceOk) {
        sock.sendPresenceUpdate('recording', from).catch(() => {});
    } else {
        sock.sendPresenceUpdate('composing', from).catch(() => {});
    }

    const end = setTimeout(() => {
        sock.sendPresenceUpdate('paused', from).catch(() => {});
        presenceTimers.delete(from);
    }, dur);
    if (typeof end.unref === 'function') end.unref();
    timers.push(end);
    presenceTimers.set(from, timers);
}

async function boteditWatch(sock, msg, ctx) {
    ensureCallListener(sock, ctx.activeSettings);
    if (ctx.isProtocolEvent) return;
    handleAutoPresence(sock, msg, ctx);
    handleAutoReact(sock, msg, ctx);
}

// ==========================================
// ⚙️ INTERACTIVE .settings REPLY HANDLER
// ==========================================
const SETTINGS_ITEMS = [
    { id: 1,  key: 'autoreact',      label: 'ᴀᴜᴛᴏ-ʀᴇᴀᴄᴛ',         type: 'toggle' },
    { id: 2,  key: 'autotyping',     label: 'ᴀᴜᴛᴏ-ᴛʏᴘɪɴɢ',        type: 'toggle' },
    { id: 3,  key: 'autovoice',      label: 'ᴀᴜᴛᴏ-ʀᴇᴄᴏʀᴅ',        type: 'toggle' },
    { id: 4,  key: 'rejectCall',     label: 'ʀᴇᴊᴇᴄᴛ ᴄᴀʟʟ',        type: 'toggle' },
    { id: 5,  key: 'botName',        label: 'ʙᴏᴛ ɴᴀᴍᴇ',           type: 'text'   },
    { id: 6,  key: 'ownerName',      label: 'ᴏᴡɴᴇʀ ɴᴀᴍᴇ',         type: 'text'   },
    { id: 7,  key: 'menuImage',      label: 'ᴍᴇɴᴜ ɪᴍᴀɢᴇ',         type: 'image'  },
    { id: 8,  key: 'noPrefix',       label: 'ɴᴏ-ᴘʀᴇꜰɪx',          type: 'toggle' },
    { id: 9,  key: 'autoStatusView', label: 'ᴀᴜᴛᴏ ꜱᴛᴀᴛᴜꜱ ᴠɪᴇᴡ',   type: 'toggle' },
    { id: 10, key: 'antiSpam',       label: 'ᴀɴᴛɪ-ꜱᴘᴀᴍ',          type: 'toggle' },
    { id: 11, key: 'antiBot',        label: 'ᴀɴᴛɪ-ʙᴏᴛ',           type: 'toggle' },
    { id: 12, key: 'autoMute',       label: 'ᴀᴜᴛᴏ-ᴍᴜᴛᴇ',          type: 'toggle' }
];

function getToggleStatus(key, activeSettings) {
    if (key === 'autoreact') return Boolean(autoCfg.autoreact.enabled);
    if (key === 'autotyping') return Boolean(autoCfg.autotyping.enabled);
    if (key === 'autovoice') return Boolean(autoCfg.autovoice.enabled);
    if (key === 'rejectCall') return Boolean(activeSettings?.rejectCall);
    if (key === 'noPrefix') return Boolean(activeSettings?.noPrefix);
    if (key === 'autoStatusView') return Boolean(activeSettings?.autoStatusView);
    if (key === 'antiSpam') return Boolean(activeSettings?.antiSpam);
    if (key === 'antiBot') return Boolean(activeSettings?.antiBot);
    if (key === 'autoMute') return Boolean(activeSettings?.autoMute);
    return false;
}

function setToggleStatus(key, val, activeSettings, config, sock) {
    if (key === 'autoreact') { autoCfg.autoreact.enabled = val; saveAutoCfg(); }
    else if (key === 'autotyping') { autoCfg.autotyping.enabled = val; saveAutoCfg(); }
    else if (key === 'autovoice') { autoCfg.autovoice.enabled = val; saveAutoCfg(); }
    else if (key === 'rejectCall') {
        persistSettings(activeSettings, config, { rejectCall: val });
        if (sock) sock.__noraSettingsRef = activeSettings;
    } else if (key === 'noPrefix') {
        persistSettings(activeSettings, config, { noPrefix: val });
    } else if (key === 'autoStatusView') {
        persistSettings(activeSettings, config, { autoStatusView: val });
        if (sock) sock.__noraStatusSettingsRef = activeSettings;
    } else if (key === 'antiSpam') {
        persistSettings(activeSettings, config, { antiSpam: val });
    } else if (key === 'antiBot') {
        persistSettings(activeSettings, config, { antiBot: val });
    } else if (key === 'autoMute') {
        persistSettings(activeSettings, config, { autoMute: val });
        if (sock) sock.__noraStatusSettingsRef = activeSettings;
    }
}

async function handleSettingsReply(sock, msg, { activeSettings, config, from, isOwner, footerText }) {
    if (!settingsSessions.size || !isOwner) return false;

    const root = unwrapMsg(msg.message);
    const stanzaId = extractContextInfo(root)?.stanzaId;
    if (!stanzaId || !settingsSessions.has(stanzaId)) return false;

    const session = settingsSessions.get(stanzaId);
    if (session.from !== from) return false;

    const text = (
        root?.conversation ||
        root?.extendedTextMessage?.text ||
        root?.imageMessage?.caption ||
        root?.documentMessage?.caption ||
        ''
    ).trim();

    const send = (t) => sock.sendMessage(from, { text: t + (footerText || '') }, { quoted: msg });

    if (session.step === 'main') {
        if (!/^(?:[1-9]|1[0-2])$/.test(text)) return false;
        const item = SETTINGS_ITEMS[parseInt(text, 10) - 1];
        if (!item) return false;

        if (item.type === 'toggle') {
            const cur = getToggleStatus(item.key, activeSettings);
            const sent = await send(
                `╭━━〔 *⚙️ ${item.label}* 〕━━╮\n` +
                `┃  ᴄᴜʀʀᴇɴᴛ : ${cur ? 'ON ✅' : 'OFF ❌'}\n` +
                `┃\n` +
                `┃  *1.* ʏᴇꜱ (ᴛᴜʀɴ ᴏɴ ✅)\n` +
                `┃  *2.* ɴᴏ  (ᴛᴜʀɴ ᴏꜰꜰ ❌)\n` +
                `╰━━━━━━━━━━━━━━━━━━╯\n\n` +
                `_Reply *1* for YES or *2* for NO!_`
            );
            saveSettingsSession(sent?.key?.id, { step: 'confirm', from, item });
            return true;
        }

        if (item.type === 'text') {
            const curVal = item.key === 'botName'
                ? (activeSettings?.botName || toSmallCaps(DEFAULT_BOT_NAME))
                : (activeSettings?.ownerName || toSmallCaps(DEFAULT_OWNER_NAME));
            const sent = await send(
                `╭━━〔 *⚙️ ${item.label}* 〕━━╮\n` +
                `┃  ᴄᴜʀʀᴇɴᴛ : ${curVal}\n` +
                `╰━━━━━━━━━━━━━━━━━━╯\n\n` +
                `_Reply to this message with the new name!_\n` +
                `_Or reply \`reset\` for default._`
            );
            saveSettingsSession(sent?.key?.id, { step: 'input_text', from, item });
            return true;
        }

        if (item.type === 'image') {
            const sent = await send(
                `╭━━〔 *⚙️ ${item.label}* 〕━━╮\n` +
                `┃  Reply to this message with:\n` +
                `┃  • A photo\n` +
                `┃  • A direct image URL\n` +
                `┃  • Or \`reset\` for default\n` +
                `╰━━━━━━━━━━━━━━━━━━╯`
            );
            saveSettingsSession(sent?.key?.id, { step: 'input_image', from, item });
            return true;
        }
    }

    if (session.step === 'confirm') {
        const low = text.toLowerCase();
        let enable = null;
        if (low === '1' || low === 'yes' || low === 'on') enable = true;
        else if (low === '2' || low === 'no' || low === 'off') enable = false;
        else return false;

        clearTimeout(session.timer);
        settingsSessions.delete(stanzaId);

        setToggleStatus(session.item.key, enable, activeSettings, config, sock);
        await send(enable ? `✅ *${session.item.label} ᴛᴜʀɴᴇᴅ ᴏɴ!*` : `❌ *${session.item.label} ᴛᴜʀɴᴇᴅ ᴏꜰꜰ!*`);
        return true;
    }

    if (session.step === 'input_text') {
        if (!text) return false;
        clearTimeout(session.timer);
        settingsSessions.delete(stanzaId);

        const isReset = ['reset', 'default'].includes(text.toLowerCase());
        const defVal = session.item.key === 'botName' ? DEFAULT_BOT_NAME : DEFAULT_OWNER_NAME;
        const styled = isReset ? toSmallCaps(defVal) : toSmallCaps(text);

        persistSettings(activeSettings, config, { [session.item.key]: styled });
        await send(isReset ? `✅ *${session.item.label} ʀᴇꜱᴇᴛ:* ${styled}` : `✅ *${session.item.label} ᴜᴘᴅᴀᴛᴇᴅ:* ${styled}`);
        return true;
    }

    if (session.step === 'input_image') {
        clearTimeout(session.timer);
        settingsSessions.delete(stanzaId);

        const low = text.toLowerCase();
        if (low === 'reset' || low === 'default') {
            persistSettings(activeSettings, config, { menuImage: DEFAULT_MENU_IMAGE });
            await send('✅ *ᴍᴇɴᴜ ɪᴍᴀɢᴇ ʀᴇꜱᴇᴛ ᴛᴏ ᴅᴇꜰᴀᴜʟᴛ!*');
            return true;
        }
        if (/^https?:\/\/\S+/i.test(text)) {
            const newUrl = text.split(/\s+/)[0];
            persistSettings(activeSettings, config, { menuImage: newUrl });
            await send(`✅ *ᴍᴇɴᴜ ɪᴍᴀɢᴇ ᴜᴘᴅᴀᴛᴇᴅ!*\n*🔗 ᴜʀʟ:* ${newUrl}`);
            return true;
        }

        let mediaNode = null, mediaType = 'image';
        if (root?.imageMessage) { mediaNode = root.imageMessage; mediaType = 'image'; }
        else if (root?.documentMessage && String(root.documentMessage.mimetype || '').startsWith('image/')) {
            mediaNode = root.documentMessage; mediaType = 'document';
        }
        if (!mediaNode) return false;

        await sock.sendMessage(from, { react: { text: '⏳', key: msg.key } }).catch(() => {});
        try {
            const stream = await downloadContentFromMessage(mediaNode, mediaType);
            const buffer = await streamToBufferBounded(stream, MAX_UPLOAD_BYTES);
            const mime = String(mediaNode.mimetype || 'image/jpeg').split(';')[0].trim().toLowerCase();
            const ext = mime.includes('png') ? 'png' : (mime.includes('webp') ? 'webp' : 'jpg');
            const uploadedUrl = await uploadImageBuffer(buffer, `menu_${Date.now()}.${ext}`, mime);
            persistSettings(activeSettings, config, { menuImage: uploadedUrl });
            await sock.sendMessage(from, { react: { text: '✅', key: msg.key } }).catch(() => {});
            await send(`✅ *ᴍᴇɴᴜ ɪᴍᴀɢᴇ ᴜᴘᴅᴀᴛᴇᴅ!*\n*🔗 ᴜʀʟ:* ${uploadedUrl}`);
        } catch (err) {
            await sock.sendMessage(from, { react: { text: '❌', key: msg.key } }).catch(() => {});
            await send(`❌ *ᴇʀʀᴏʀ:* ${err.message}`);
        }
        return true;
    }

    return false;
}

// ==========================================
// 📦 EXPORTED COMMANDS
// ==========================================
module.exports = [
    // 0. INTERACTIVE SETTINGS MENU (GENERAL)
    {
        command: 'settings',
        aliases: ['botsettings', 'setmenu'],
        category: 'general',
        watch: boteditWatch,
        before: handleSettingsReply,

        async execute(sock, msg, args, { activeSettings, from, isOwner, footerText, reply }) {
            if (!isOwner) return reply('⚠️ *ᴏɴʟʏ ᴏᴡɴᴇʀ / ꜱᴜᴅᴏ ᴄᴀɴ ᴏᴘᴇɴ ʙᴏᴛ ꜱᴇᴛᴛɪɴɢꜱ!*');
            ensureCallListener(sock, activeSettings);

            const st = (b) => (b ? 'ON ✅' : 'OFF ❌');
            const botName = activeSettings?.botName || toSmallCaps(DEFAULT_BOT_NAME);
            const ownerName = activeSettings?.ownerName || toSmallCaps(DEFAULT_OWNER_NAME);
            const imgStatus = activeSettings?.menuImage && activeSettings.menuImage !== DEFAULT_MENU_IMAGE ? 'CUSTOM ✅' : 'DEFAULT';

            const menuText =
                `╭━━〔 *⚙️ ɴᴏʀᴀ ꜱᴇᴛᴛɪɴɢꜱ* 〕━━╮\n` +
                `┃\n` +
                `┃  *1.* ᴀᴜᴛᴏ-ʀᴇᴀᴄᴛ    : ${st(autoCfg.autoreact.enabled)}\n` +
                `┃  *2.* ᴀᴜᴛᴏ-ᴛʏᴘɪɴɢ   : ${st(autoCfg.autotyping.enabled)}\n` +
                `┃  *3.* ᴀᴜᴛᴏ-ʀᴇᴄᴏʀᴅ   : ${st(autoCfg.autovoice.enabled)}\n` +
                `┃  *4.* ʀᴇᴊᴇᴄᴛ ᴄᴀʟʟ   : ${st(activeSettings?.rejectCall)}\n` +
                `┃  *5.* ʙᴏᴛ ɴᴀᴍᴇ      : ${botName}\n` +
                `┃  *6.* ᴏᴡɴᴇʀ ɴᴀᴍᴇ    : ${ownerName}\n` +
                `┃  *7.* ᴍᴇɴᴜ ɪᴍᴀɢᴇ    : ${imgStatus}\n` +
                `┃  *8.* ɴᴏ-ᴘʀᴇꜰɪx     : ${st(activeSettings?.noPrefix)}\n` +
                `┃  *9.* ꜱᴛᴀᴛᴜꜱ ᴠɪᴇᴡ   : ${st(activeSettings?.autoStatusView)}\n` +
                `┃  *10.* ᴀɴᴛɪ-ꜱᴘᴀᴍ    : ${st(activeSettings?.antiSpam)}\n` +
                `┃  *11.* ᴀɴᴛɪ-ʙᴏᴛ     : ${st(activeSettings?.antiBot)}\n` +
                `┃  *12.* ᴀᴜᴛᴏ-ᴍᴜᴛᴇ    : ${st(activeSettings?.autoMute)}\n` +
                `┃\n` +
                `╰━━━━━━━━━━━━━━━━━━━━╯\n\n` +
                `_Reply to this message with a number (*1-12*)!_` +
                (footerText || '');

            const sent = await sock.sendMessage(from, { text: menuText }, { quoted: msg });
            saveSettingsSession(sent?.key?.id, { step: 'main', from });
        }
    },

    // 1. SETNAME
    {
        command: 'setname',
        aliases: ['setbotname', 'setmenuname'],
        category: 'settings',
        async execute(sock, msg, args, { prefix, activeSettings, config, reply, isOwner }) {
            if (!isOwner) return reply('⚠️ *ᴏɴʟʏ ᴏᴡɴᴇʀ / ꜱᴜᴅᴏ ᴄᴀɴ ᴄʜᴀɴɢᴇ ʙᴏᴛ ɴᴀᴍᴇ!*');
            const p = prefix || '.';
            const raw = args.join(' ').trim();
            if (!raw) return reply(`⚠️ *Provide a new bot name!*\n_Ex: \`${p}setname KIRA X MD\`_\n_Reset: \`${p}setname reset\`_`);

            const isReset = ['reset', 'default'].includes(raw.toLowerCase());
            const styled = isReset ? toSmallCaps(DEFAULT_BOT_NAME) : toSmallCaps(raw);
            persistSettings(activeSettings, config, { botName: styled });
            return reply(isReset ? `✅ *ʙᴏᴛ ɴᴀᴍᴇ ʀᴇꜱᴇᴛ ᴛᴏ ᴅᴇꜰᴀᴜʟᴛ:* ${styled}` : `✅ *ʙᴏᴛ ɴᴀᴍᴇ ᴜᴘᴅᴀᴛᴇᴅ!*\n*◈ ɴᴀᴍᴇ:* ${styled}`);
        }
    },

    // 2. SETOWNER
    {
        command: 'setowner',
        aliases: ['ownername', 'setownername'],
        category: 'settings',
        async execute(sock, msg, args, { prefix, activeSettings, config, reply, isOwner }) {
            if (!isOwner) return reply('⚠️ *ᴏɴʟʏ ᴏᴡɴᴇʀ / ꜱᴜᴅᴏ ᴄᴀɴ ᴄʜᴀɴɢᴇ ᴏᴡɴᴇʀ ɴᴀᴍᴇ!*');
            const p = prefix || '.';
            const raw = args.join(' ').trim();
            if (!raw) return reply(`⚠️ *Provide a new owner name!*\n_Ex: \`${p}setowner Madhav\`_\n_Reset: \`${p}setowner reset\`_`);

            const isReset = ['reset', 'default'].includes(raw.toLowerCase());
            const styled = isReset ? toSmallCaps(DEFAULT_OWNER_NAME) : toSmallCaps(raw);
            persistSettings(activeSettings, config, { ownerName: styled });
            return reply(isReset ? `✅ *ᴏᴡɴᴇʀ ɴᴀᴍᴇ ʀᴇꜱᴇᴛ ᴛᴏ ᴅᴇꜰᴀᴜʟᴛ:* ${styled}` : `✅ *ᴏᴡɴᴇʀ ɴᴀᴍᴇ ᴜᴘᴅᴀᴛᴇᴅ!*\n*👑 ᴏᴡɴᴇʀ:* ${styled}`);
        }
    },

    // 3. SETIMAGE
    {
        command: 'setimage',
        aliases: ['setmenuimg', 'setmenuimage'],
        category: 'settings',
        async execute(sock, msg, args, { prefix, activeSettings, from, config, reply, isOwner }) {
            if (!isOwner) return reply('⚠️ *ᴏɴʟʏ ᴏᴡɴᴇʀ / ꜱᴜᴅᴏ ᴄᴀɴ ᴄʜᴀɴɢᴇ ᴍᴇɴᴜ ɪᴍᴀɢᴇ!*');
            const p = prefix || '.';
            const raw = args.join(' ').trim();
            const low = raw.toLowerCase();

            if (low === 'reset' || low === 'default') {
                persistSettings(activeSettings, config, { menuImage: DEFAULT_MENU_IMAGE });
                return reply('✅ *ᴍᴇɴᴜ ɪᴍᴀɢᴇ ʀᴇꜱᴇᴛ ᴛᴏ ᴅᴇꜰᴀᴜʟᴛ!*');
            }
            if (/^https?:\/\/\S+/i.test(raw)) {
                const newUrl = raw.split(/\s+/)[0];
                persistSettings(activeSettings, config, { menuImage: newUrl });
                return reply(`✅ *ᴍᴇɴᴜ ɪᴍᴀɢᴇ ᴜᴘᴅᴀᴛᴇᴅ!*\n*🔗 ᴜʀʟ:* ${newUrl}`);
            }

            const selfMsg = unwrapMsg(msg.message);
            const quoted = unwrapMsg(extractContextInfo(selfMsg)?.quotedMessage);
            let mediaNode = null, mediaType = 'image';
            if (quoted?.imageMessage) mediaNode = quoted.imageMessage;
            else if (selfMsg?.imageMessage) mediaNode = selfMsg.imageMessage;
            else if (quoted?.documentMessage && String(quoted.documentMessage.mimetype || '').startsWith('image/')) { mediaNode = quoted.documentMessage; mediaType = 'document'; }
            else if (selfMsg?.documentMessage && String(selfMsg.documentMessage.mimetype || '').startsWith('image/')) { mediaNode = selfMsg.documentMessage; mediaType = 'document'; }

            if (!mediaNode) return reply(`⚠️ *Reply to an image or provide a URL!*\n_Ex: \`${p}setimage https://...\`_\n_Reset: \`${p}setimage reset\`_`);

            await sock.sendMessage(from, { react: { text: '⏳', key: msg.key } }).catch(() => {});
            try {
                const stream = await downloadContentFromMessage(mediaNode, mediaType);
                const buffer = await streamToBufferBounded(stream, MAX_UPLOAD_BYTES);
                const mime = String(mediaNode.mimetype || 'image/jpeg').split(';')[0].trim().toLowerCase();
                const ext = mime.includes('png') ? 'png' : (mime.includes('webp') ? 'webp' : 'jpg');
                const uploadedUrl = await uploadImageBuffer(buffer, `menu_${Date.now()}.${ext}`, mime);
                persistSettings(activeSettings, config, { menuImage: uploadedUrl });
                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } }).catch(() => {});
                return reply(`✅ *ᴍᴇɴᴜ ɪᴍᴀɢᴇ ᴜᴘᴅᴀᴛᴇᴅ!*\n*🔗 ᴜʀʟ:* ${uploadedUrl}`);
            } catch (err) {
                await sock.sendMessage(from, { react: { text: '❌', key: msg.key } }).catch(() => {});
                return reply(`❌ *ᴇʀʀᴏʀ:* ${err.message}`);
            }
        }
    },

    // 4. REJECTCALL
    {
        command: 'rejectcall',
        aliases: ['anticall', 'callreject'],
        category: 'settings',
        async execute(sock, msg, args, { prefix, activeSettings, config, reply, isOwner }) {
            if (!isOwner) return reply('⚠️ *ᴏɴʟʏ ᴏᴡɴᴇʀ / ꜱᴜᴅᴏ ᴄᴀɴ ᴛᴏɢɢʟᴇ ʀᴇᴊᴇᴄᴛᴄᴀʟʟ!*');
            ensureCallListener(sock, activeSettings);
            const p = prefix || '.';
            const arg = (args[0] || '').toLowerCase();

            if (arg !== 'on' && arg !== 'off') {
                return reply(`*📵 ʀᴇᴊᴇᴄᴛ ᴄᴀʟʟ:* ${activeSettings?.rejectCall ? 'ON ✅' : 'OFF ❌'}\n_Usage: \`${p}rejectcall on\` / \`${p}rejectcall off\`_`);
            }
            const enabled = arg === 'on';
            persistSettings(activeSettings, config, { rejectCall: enabled });
            sock.__noraSettingsRef = activeSettings;
            return reply(enabled ? '✅ *ᴀᴜᴛᴏ ʀᴇᴊᴇᴄᴛ ᴄᴀʟʟ ᴇɴᴀʙʟᴇᴅ!*' : '❌ *ᴀᴜᴛᴏ ʀᴇᴊᴇᴄᴛ ᴄᴀʟʟ ᴅɪꜱᴀʙʟᴇᴅ!*');
        }
    },

    // 5. AUTOREACT
    {
        command: 'autoreact',
        aliases: ['areact', 'autorea', 'autoreaction'],
        category: 'settings',
        async execute(sock, msg, args, { reply, isOwner, prefix }) {
            if (!isOwner) return reply('⚠️ *Only Owner / Sudo can configure Auto-React!*');
            const p = prefix || '.';
            const c = autoCfg.autoreact;
            const sub = (args[0] || '').toLowerCase();
            const val = (args[1] || '').trim();
            const valLow = val.toLowerCase();

            if (sub === 'on' || sub === 'off') { c.enabled = sub === 'on'; saveAutoCfg(); return reply(`✅ *ᴀᴜᴛᴏ-ʀᴇᴀᴄᴛ:* *${c.enabled ? 'ON ✅' : 'OFF ❌'}*`); }
            if (sub === 'scope' && ['all', 'group', 'dm'].includes(valLow)) { c.scope = valLow; saveAutoCfg(); return reply(`✅ *ꜱᴄᴏᴘᴇ:* ${valLow.toUpperCase()}`); }
            if (sub === 'trigger' && ['all', 'cmd', 'keyword', 'both'].includes(valLow)) { c.trigger = valLow; saveAutoCfg(); return reply(`✅ *ᴛʀɪɢɢᴇʀ:* ${valLow.toUpperCase()}`); }
            if (sub === 'mode' && ['random', 'fixed', 'seq'].includes(valLow)) { c.mode = valLow; saveAutoCfg(); return reply(`✅ *ᴍᴏᴅᴇ:* ${valLow.toUpperCase()}`); }
            if (sub === 'set' && val) { c.emoji = val; c.mode = 'fixed'; saveAutoCfg(); return reply(`✅ *ꜰɪxᴇᴅ ᴇᴍᴏᴊɪ:* ${val}`); }
            if (sub === 'add') {
                const list = args.slice(1).join(' ').trim().split(/[\s,]+/).filter(Boolean);
                if (!list.length) return reply(`⚠️ *Ex:* \`${p}autoreact add ❤️ 🔥 😂\``);
                c.emojis = [...new Set([...c.emojis, ...list])]; saveAutoCfg();
                return reply(`✅ *Pool (${c.emojis.length}):* ${c.emojis.join(' ')}`);
            }
            if (sub === 'kw') {
                if (valLow === 'add' && args.length >= 4) {
                    const emoji = args[args.length - 1];
                    const word = args.slice(2, -1).join(' ').toLowerCase().trim();
                    c.keywords[word] = emoji; saveAutoCfg();
                    return reply(`✅ *Keyword React:* \`${word}\` → ${emoji}`);
                }
                if (valLow === 'del' && args[2]) {
                    const word = args.slice(2).join(' ').toLowerCase().trim();
                    delete c.keywords[word]; saveAutoCfg();
                    return reply(`🗑️ *Removed:* \`${word}\``);
                }
                if (valLow === 'list') {
                    const kws = Object.entries(c.keywords || {}).map(([w, e]) => `• \`${w}\` → ${e}`).join('\n') || '_None_';
                    return reply(`*◈ ᴋᴇʏᴡᴏʀᴅ ʀᴇᴀᴄᴛꜱ:*\n${kws}`);
                }
            }
            if (sub === 'reset') { autoCfg.autoreact = normalizeAutoCfg({ autoreact: DEFAULT_AUTO_CFG.autoreact }).autoreact; saveAutoCfg(); return reply('✅ *ᴀᴜᴛᴏ-ʀᴇᴀᴄᴛ ʀᴇꜱᴇᴛ!*'); }

            return reply(
                `╭━━〔 *😍 ᴀᴜᴛᴏ-ʀᴇᴀᴄᴛ* 〕━━╮\n` +
                `┃ *ꜱᴛᴀᴛᴜꜱ:* ${c.enabled ? 'ON ✅' : 'OFF ❌'}\n` +
                `┃ *ꜱᴄᴏᴘᴇ:* ${c.scope.toUpperCase()} | *ᴛʀɪɢɢᴇʀ:* ${c.trigger.toUpperCase()}\n` +
                `┃ *ᴍᴏᴅᴇ:* ${c.mode.toUpperCase()} | *ꜰɪxᴇᴅ:* ${c.emoji}\n` +
                `┃ *ᴘᴏᴏʟ:* ${c.emojis.length} | *ᴋᴡ:* ${Object.keys(c.keywords).length}\n` +
                `╰━━━━━━━━━━━━━━━━━━╯\n` +
                `_Ex: \`${p}autoreact on\` | \`off\` | \`set 🔥\` | \`kw add hi 👋\`_`
            );
        }
    },

    // 6. AUTOTYPING (Typing... Presence)
    {
        command: 'autotyping',
        aliases: ['autotype', 'atyping'],
        category: 'settings',
        async execute(sock, msg, args, { reply, isOwner, prefix }) {
            if (!isOwner) return reply('⚠️ *Only Owner / Sudo can configure Auto-Typing!*');
            const p = prefix || '.';
            const from = msg.key.remoteJid;
            const c = autoCfg.autotyping;
            const sub = (args[0] || '').toLowerCase();
            const valLow = (args[1] || '').toLowerCase();

            if (sub === 'on' || sub === 'off') {
                c.enabled = sub === 'on';
                if (!c.enabled) clearPresenceTimers(from);
                saveAutoCfg();
                return reply(`✅ *ᴀᴜᴛᴏ-ᴛʏᴘɪɴɢ:* *${c.enabled ? 'ON ✅' : 'OFF ❌'}*`);
            }
            if (sub === 'scope' && ['all', 'group', 'dm'].includes(valLow)) { c.scope = valLow; saveAutoCfg(); return reply(`✅ *ꜱᴄᴏᴘᴇ:* ${valLow.toUpperCase()}`); }
            if (sub === 'trigger' && ['all', 'cmd'].includes(valLow)) { c.trigger = valLow; saveAutoCfg(); return reply(`✅ *ᴛʀɪɢɢᴇʀ:* ${valLow.toUpperCase()}`); }
            if (sub === 'time') { c.durationMs = clampInt(args[1], 1, 15, 3) * 1000; saveAutoCfg(); return reply(`✅ *ᴅᴜʀᴀᴛɪᴏɴ:* ${c.durationMs / 1000}s`); }
            if (sub === 'reset') { autoCfg.autotyping = normalizeAutoCfg({ autotyping: DEFAULT_AUTO_CFG.autotyping }).autotyping; saveAutoCfg(); return reply('✅ *ᴀᴜᴛᴏ-ᴛʏᴘɪɴɢ ʀᴇꜱᴇᴛ!*'); }

            return reply(
                `╭━━〔 *⌨️ ᴀᴜᴛᴏ-ᴛʏᴘɪɴɢ* 〕━━╮\n` +
                `┃ *ꜱᴛᴀᴛᴜꜱ:* ${c.enabled ? 'ON ✅' : 'OFF ❌'}\n` +
                `┃ *ꜱᴄᴏᴘᴇ:* ${c.scope.toUpperCase()} | *ᴛʀɪɢɢᴇʀ:* ${c.trigger.toUpperCase()}\n` +
                `┃ *ᴛɪᴍᴇ:* ${c.durationMs / 1000}s\n` +
                `╰━━━━━━━━━━━━━━━━━━╯\n` +
                `_Ex: \`${p}autotyping on\` | \`off\` | \`scope group\` | \`time 5\`_`
            );
        }
    },

    // 7. AUTOVOICE / AUTORECORD (Recording audio... Presence)
    {
        command: 'autovoice',
        aliases: ['autorecord', 'autorecording', 'avoice', 'autov'],
        category: 'settings',
        async execute(sock, msg, args, { reply, isOwner, prefix }) {
            if (!isOwner) return reply('⚠️ *Only Owner / Sudo can configure Auto-Recording!*');
            const p = prefix || '.';
            const from = msg.key.remoteJid;
            const c = autoCfg.autovoice;
            const sub = (args[0] || '').toLowerCase();
            const valLow = (args[1] || '').toLowerCase();

            if (sub === 'on' || sub === 'off') {
                c.enabled = sub === 'on';
                if (!c.enabled) clearPresenceTimers(from);
                saveAutoCfg();
                return reply(`✅ *ᴀᴜᴛᴏ-ʀᴇᴄᴏʀᴅɪɴɢ:* *${c.enabled ? 'ON ✅' : 'OFF ❌'}*`);
            }
            if (sub === 'scope' && ['all', 'group', 'dm'].includes(valLow)) { c.scope = valLow; saveAutoCfg(); return reply(`✅ *ꜱᴄᴏᴘᴇ:* ${valLow.toUpperCase()}`); }
            if (sub === 'trigger' && ['all', 'cmd'].includes(valLow)) { c.trigger = valLow; saveAutoCfg(); return reply(`✅ *ᴛʀɪɢɢᴇʀ:* ${valLow.toUpperCase()}`); }
            if (sub === 'time') { c.durationMs = clampInt(args[1], 1, 15, 3) * 1000; saveAutoCfg(); return reply(`✅ *ᴅᴜʀᴀᴛɪᴏɴ:* ${c.durationMs / 1000}s`); }
            if (sub === 'reset') { autoCfg.autovoice = normalizeAutoCfg({ autovoice: DEFAULT_AUTO_CFG.autovoice }).autovoice; saveAutoCfg(); return reply('✅ *ᴀᴜᴛᴏ-ʀᴇᴄᴏʀᴅɪɴɢ ʀᴇꜱᴇᴛ!*'); }

            return reply(
                `╭━━〔 *🎤 ᴀᴜᴛᴏ-ʀᴇᴄᴏʀᴅɪɴɢ* 〕━━╮\n` +
                `┃ *ꜱᴛᴀᴛᴜꜱ:* ${c.enabled ? 'ON ✅' : 'OFF ❌'}\n` +
                `┃ *ꜱᴄᴏᴘᴇ:* ${c.scope.toUpperCase()} | *ᴛʀɪɢɢᴇʀ:* ${c.trigger.toUpperCase()}\n` +
                `┃ *ᴛɪᴍᴇ:* ${c.durationMs / 1000}s\n` +
                `╰━━━━━━━━━━━━━━━━━━╯\n` +
                `_Ex: \`${p}autovoice on\` | \`off\` | \`scope dm\` | \`time 5\`_`
            );
        }
    }
];
