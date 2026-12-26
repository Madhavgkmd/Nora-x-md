const axios = require('axios');
const fs = require('fs-extra');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { downloadContentFromMessage, jidNormalizedUser } = require('@whiskeysockets/baileys');
const { getSection, saveSection, onSync } = require('../../lib/dbSync');
const config = require('../../config');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const execFileAsync = promisify(execFile);
let FFMPEG_BIN = 'ffmpeg';
try {
    const staticPath = require('ffmpeg-static');
    if (staticPath) FFMPEG_BIN = staticPath;
} catch {}

const TMP_FALLBACK_DIR = path.join(__dirname, '../../temp');
const META_CACHE_TTL_MS = 30 * 1000;
const MAX_RECOVER_BYTES = 20 * 1024 * 1024;
const MAX_VOICE_DL_BYTES = 15 * 1024 * 1024;
const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

const DEFAULT_EMOJIS = ['❤️', '🔥', '😂', '👍', '✨', '😎', '💯', '🤩', '⚡', '🙏'];
const VALID_DESTS = ['chat', 'group', 'sudo', 'dm', 'both', 'custom'];

const DEFAULT_CFG = {
    antidelete: {
        allGroups: false,      // true when `on grps` / `on all` is active
        allDms: false,         // true when `on dms` / `on all` is active
        chats: {},             // { [chatJid]: 'on' | 'off' | 'chat' | 'sudo' | 'dm' | 'both' | 'custom' }
        dest: 'chat',          // default destination: 'chat' | 'sudo' | 'dm' | 'both' | 'custom'
        grpsDest: '',          // optional separate destination for `allGroups`
        dmsDest: '',           // optional separate destination for `allDms`
        customJid: '',
        media: true,
        viewOnce: true,
        ignoreOwner: true,
        ignoreSelf: true,
        maxCache: 250,         // 50..500 (RAM safe for 256 MiB containers)
        debug: false            // console logs when delete events fire/skip
    },
    antiedit: {
        allGroups: false,      // true when `on grps` / `on all` is active
        allDms: false,         // true when `on dms` / `on all` is active
        chats: {},             // { [chatJid]: 'on' | 'off' | 'chat' | 'sudo' | 'dm' | 'both' | 'custom' }
        dest: 'chat',          // default destination: 'chat' | 'sudo' | 'dm' | 'both' | 'custom'
        grpsDest: '',          // optional separate destination for `allGroups`
        dmsDest: '',           // optional separate destination for `allDms`
        customJid: '',
        ignoreOwner: true,
        ignoreSelf: true,
        debug: false           // console logs when edit events fire/skip
    },
    autoreact: {
        enabled: false,
        scope: 'all',          // 'all' | 'group' | 'dm'
        trigger: 'all',        // 'all' | 'cmd' | 'keyword' | 'both'
        mode: 'random',        // 'random' | 'fixed' | 'seq'
        emoji: '❤️',
        emojis: [...DEFAULT_EMOJIS],
        keywords: {},          // { [word]: emoji }
        delayMs: 400,          // 0..5000
        cooldownMs: 2000,      // 500..60000
        chance: 100,           // 1..100
        ignoreOwner: false,
        inPrivate: false,
        groups: {}             // { [groupJid]: 'on' | 'off' }
    },
    autotyping: {
        enabled: false,
        scope: 'all',          // 'all' | 'group' | 'dm'
        mode: 'typing',        // 'typing' | 'recording' | 'both' | 'random'
        trigger: 'all',        // 'all' | 'cmd'
        durationMs: 3000,      // 1000..15000
        cooldownMs: 4000,      // 1000..60000
        ignoreOwner: false,
        inPrivate: false,
        groups: {}             // { [groupJid]: 'on' | 'off' }
    },
    autovoice: {
        enabled: false,
        scope: 'all',          // 'all' | 'group' | 'dm'
        matchMode: 'contains', // 'contains' | 'exact' | 'starts'
        ptt: true,
        wave: true,
        quote: true,
        randomMode: false,
        cooldownMs: 5000,      // 1000..120000
        ignoreOwner: false,
        inPrivate: false,
        triggers: {},          // { [keyword]: { url } }
        randomPool: [],        // [ { url } ]
        groups: {}             // { [groupJid]: 'on' | 'off' }
    }
};

function clampInt(val, min, max, fallback) {
    const n = parseInt(val, 10);
    if (Number.isNaN(n)) return fallback;
    return Math.max(min, Math.min(max, n));
}

function normalizeDest(d) {
    const v = String(d || 'chat').toLowerCase().trim();
    if (v === 'pm') return 'dm';
    if (v === 'gc') return 'group';
    if (v === 'here') return 'chat';
    if (VALID_DESTS.includes(v)) return v;
    return 'chat';
}

function destLabel(modCfg, destOverride) {
    const d = normalizeDest(destOverride || modCfg?.dest || 'chat');
    if (d === 'sudo') return 'SUDO PM';
    if (d === 'dm') return 'OWNER DM';
    if (d === 'group') return 'SAME GROUP';
    if (d === 'both') return 'CHAT + DM';
    if (d === 'custom') return modCfg?.customJid ? 'LOG GROUP' : 'OWNER DM';
    return 'SAME CHAT';
}

function normalizeAntiSection(raw, def) {
    const r = raw && typeof raw === 'object' ? raw : {};
    const out = { ...def, ...r };

    // Merge legacy `groups` map into new `chats` map seamlessly
    const chats = {};
    if (r.groups && typeof r.groups === 'object') {
        for (const [k, v] of Object.entries(r.groups)) {
            if (v) chats[k] = String(v).toLowerCase();
        }
    }
    if (r.chats && typeof r.chats === 'object') {
        for (const [k, v] of Object.entries(r.chats)) {
            if (v) chats[k] = String(v).toLowerCase();
        }
    }
    out.chats = chats;
    delete out.groups;

    // One-time migration from legacy global `enabled` / `scope`
    if (typeof r.allGroups !== 'boolean' || typeof r.allDms !== 'boolean') {
        const legacyEnabled = Boolean(r.enabled);
        const legacyScope = String(r.scope || 'all').toLowerCase();
        out.allGroups = legacyEnabled && (legacyScope === 'all' || legacyScope === 'group');
        out.allDms = legacyEnabled && (legacyScope === 'all' || legacyScope === 'dm');
    } else {
        out.allGroups = r.allGroups;
        out.allDms = r.allDms;
    }

    out.dest = normalizeDest(out.dest);
    out.grpsDest = out.grpsDest ? normalizeDest(out.grpsDest) : '';
    out.dmsDest = out.dmsDest ? normalizeDest(out.dmsDest) : '';
    out.debug = out.debug !== false;
    delete out.enabled;
    delete out.scope;
    return out;
}

function mergeSection(raw, def) {
    const out = { ...def, ...(raw && typeof raw === 'object' ? raw : {}) };
    out.groups = out.groups && typeof out.groups === 'object' ? { ...out.groups } : {};
    return out;
}

function normalizeCfg(raw) {
    const r = raw && typeof raw === 'object' ? raw : {};
    const cfg = {
        antidelete: normalizeAntiSection(r.antidelete, DEFAULT_CFG.antidelete),
        antiedit: normalizeAntiSection(r.antiedit, DEFAULT_CFG.antiedit),
        autoreact: mergeSection(r.autoreact, DEFAULT_CFG.autoreact),
        autotyping: mergeSection(r.autotyping, DEFAULT_CFG.autotyping),
        autovoice: mergeSection(r.autovoice, DEFAULT_CFG.autovoice)
    };

    cfg.antidelete.maxCache = clampInt(cfg.antidelete.maxCache, 50, 500, 250);

    cfg.autoreact.emojis = Array.isArray(r.autoreact?.emojis)
        ? r.autoreact.emojis.map((e) => String(e).trim()).filter(Boolean)
        : [...DEFAULT_EMOJIS];
    cfg.autoreact.keywords = r.autoreact?.keywords && typeof r.autoreact.keywords === 'object'
        ? { ...r.autoreact.keywords }
        : {};
    cfg.autoreact.delayMs = clampInt(r.autoreact.delayMs, 0, 5000, 400);
    cfg.autoreact.cooldownMs = clampInt(r.autoreact.cooldownMs, 500, 60000, 2000);
    cfg.autoreact.chance = clampInt(r.autoreact.chance, 1, 100, 100);

    cfg.autotyping.durationMs = clampInt(cfg.autotyping.durationMs, 1000, 15000, 3000);
    cfg.autotyping.cooldownMs = clampInt(cfg.autotyping.cooldownMs, 1000, 60000, 4000);

    cfg.autovoice.cooldownMs = clampInt(cfg.autovoice.cooldownMs, 1000, 120000, 5000);
    cfg.autovoice.triggers = r.autovoice?.triggers && typeof r.autovoice.triggers === 'object'
        ? { ...r.autovoice.triggers }
        : {};
    cfg.autovoice.randomPool = Array.isArray(r.autovoice?.randomPool)
        ? r.autovoice.randomPool.filter((it) => it && typeof it.url === 'string' && it.url.startsWith('http'))
        : [];

    return cfg;
}

let cfg = normalizeCfg(getSection('antigroup_cfg', DEFAULT_CFG));

onSync('antigroup_cfg', (fresh) => {
    if (fresh && typeof fresh === 'object') {
        cfg = normalizeCfg(fresh);
    }
});

function saveCfg() {
    saveSection('antigroup_cfg', cfg);
}

function editLog(text) {
    if (cfg.antiedit.debug !== false) console.log(`[ANTIEDIT] ${text}`);
}

function delLog(text) {
    if (cfg.antidelete.debug !== false) console.log(`[ANTIDELETE] ${text}`);
}

// ==========================================
// 🗄️ IN-MEMORY CACHES & RUNTIME GUARDS (RAM-safe)
// ==========================================
const msgCache = new Map();           // `${chatJid}:${msgId}` -> entry
const msgCacheById = new Map();       // `${msgId}` -> `${chatJid}:${msgId}` (LID/PN fallback!)
const processedEvents = new Set();    // dedup for delete/edit events
const sentByBotIds = new Set();       // avoid self-loops on recovery messages
const groupMetaCache = new Map();     // groupJid -> { meta, ts }
const reactCooldowns = new Map();     // chatJid -> lastTs
const typingCooldowns = new Map();    // chatJid -> lastTs
const typingTimers = new Map();       // chatJid -> [timeouts]
const voiceCooldowns = new Map();     // chatJid -> lastTs
const attachedSockets = new WeakSet();
let reactSeqIdx = 0;

function trackBoundedSet(set, value, maxSize = 300) {
    set.add(value);
    if (set.size > maxSize) {
        set.delete(set.values().next().value);
    }
}

function trackBotSent(sent) {
    const id = sent?.key?.id;
    if (id) trackBoundedSet(sentByBotIds, String(id), 120);
}

function setCachedMsg(chatJid, msgId, entry) {
    const key = `${chatJid}:${msgId}`;
    msgCache.set(key, entry);
    msgCacheById.set(String(msgId), key);

    const maxLen = cfg.antidelete.maxCache || 250;
    while (msgCache.size > maxLen) {
        const oldestKey = msgCache.keys().next().value;
        const oldest = msgCache.get(oldestKey);
        msgCache.delete(oldestKey);
        if (oldest?.id && msgCacheById.get(oldest.id) === oldestKey) {
            msgCacheById.delete(oldest.id);
        }
    }
}

function getCachedMsg(chatJid, msgId) {
    const direct = msgCache.get(`${chatJid}:${msgId}`);
    if (direct) return { key: `${chatJid}:${msgId}`, entry: direct };
    const altKey = msgCacheById.get(String(msgId));
    if (altKey && msgCache.has(altKey)) {
        return { key: altKey, entry: msgCache.get(altKey) };
    }
    return null;
}

function deleteCachedMsg(cacheKey, msgId) {
    if (cacheKey) msgCache.delete(cacheKey);
    if (msgId) msgCacheById.delete(String(msgId));
}

function pruneMsgCache() {
    const now = Date.now();
    const maxLen = cfg.antidelete.maxCache || 250;
    for (const [k, v] of msgCache) {
        if (now - v.ts > CACHE_TTL_MS) {
            msgCache.delete(k);
            if (v?.id && msgCacheById.get(v.id) === k) msgCacheById.delete(v.id);
        }
    }
    while (msgCache.size > maxLen) {
        const oldestKey = msgCache.keys().next().value;
        const oldest = msgCache.get(oldestKey);
        msgCache.delete(oldestKey);
        if (oldest?.id && msgCacheById.get(oldest.id) === oldestKey) {
            msgCacheById.delete(oldest.id);
        }
    }
}

function clearAllMsgCache() {
    const n = msgCache.size;
    msgCache.clear();
    msgCacheById.clear();
    return n;
}

const sweepTimer = setInterval(pruneMsgCache, 10 * 60 * 1000);
if (typeof sweepTimer.unref === 'function') sweepTimer.unref();

// ==========================================
// 🧰 SHARED HELPERS
// ==========================================
const cleanDigits = (val) => String(val || '').split('@')[0].split(':')[0].replace(/\D/g, '');

function escapeRegex(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function formatTimeIST(tsMs = Date.now()) {
    try {
        return new Date(tsMs).toLocaleString('en-IN', {
            timeZone: 'Asia/Kolkata',
            hour12: true,
            day: '2-digit',
            month: 'short',
            hour: '2-digit',
            minute: '2-digit'
        });
    } catch {
        return new Date(tsMs).toISOString();
    }
}

function unwrapForProto(m) {
    let cur = m;
    for (let i = 0; i <= 8 && cur; i++) {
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

function unwrapContainer(m) {
    let cur = m;
    let isViewOnce = false;
    for (let i = 0; i <= 8 && cur; i++) {
        if (cur.deviceSentMessage?.message) cur = cur.deviceSentMessage.message;
        else if (cur.ephemeralMessage?.message) cur = cur.ephemeralMessage.message;
        else if (cur.viewOnceMessage?.message) { isViewOnce = true; cur = cur.viewOnceMessage.message; }
        else if (cur.viewOnceMessageV2?.message) { isViewOnce = true; cur = cur.viewOnceMessageV2.message; }
        else if (cur.viewOnceMessageV2Extension?.message) { isViewOnce = true; cur = cur.viewOnceMessageV2Extension.message; }
        else if (cur.documentWithCaptionMessage?.message) cur = cur.documentWithCaptionMessage.message;
        else break;
    }
    return { msg: cur, isViewOnce };
}

function parseRevokeFromRaw(rawMsg, fallbackKey) {
    const protoRoot = unwrapForProto(rawMsg);
    const p = protoRoot?.protocolMessage;
    if (p && (p.type === 0 || p.type === 'REVOKE')) {
        return {
            targetId: p.key?.id || fallbackKey?.id,
            targetChat: p.key?.remoteJid || fallbackKey?.remoteJid,
            actorHint: p.key?.participant || p.key?.participantAlt || ''
        };
    }
    return null;
}

function parseEditFromRaw(rawMsg, fallbackKey) {
    const protoRoot = unwrapForProto(rawMsg);
    if (!protoRoot) return null;

    // Shape 1: editedMessage wrapper (Baileys v6/v7 standard)
    const em = protoRoot.editedMessage;
    if (em) {
        const emInner = unwrapForProto(em.message || em);
        if (emInner?.protocolMessage) {
            const p = emInner.protocolMessage;
            return {
                targetId: p.key?.id || fallbackKey?.id,
                targetChat: p.key?.remoteJid || fallbackKey?.remoteJid,
                actorHint: p.key?.participant || p.key?.participantAlt || '',
                newMessage: p.editedMessage?.message || p.editedMessage || null
            };
        }
        return {
            targetId: fallbackKey?.id,
            targetChat: fallbackKey?.remoteJid,
            actorHint: fallbackKey?.participant || fallbackKey?.participantAlt || '',
            newMessage: em.message || em
        };
    }

    // Shape 2: direct protocolMessage (type 14 / 'MESSAGE_EDIT' / editedMessage field present)
    const p = protoRoot.protocolMessage;
    if (p && (p.type === 14 || p.type === 'MESSAGE_EDIT' || Boolean(p.editedMessage))) {
        return {
            targetId: p.key?.id || fallbackKey?.id,
            targetChat: p.key?.remoteJid || fallbackKey?.remoteJid,
            actorHint: p.key?.participant || p.key?.participantAlt || '',
            newMessage: p.editedMessage?.message || p.editedMessage || null
        };
    }

    return null;
}

function extractAnyText(root) {
    if (!root) return '';
    return (
        root.conversation ||
        root.extendedTextMessage?.text ||
        root.imageMessage?.caption ||
        root.videoMessage?.caption ||
        root.ptvMessage?.caption ||
        root.documentMessage?.caption ||
        root.buttonsResponseMessage?.selectedDisplayText ||
        root.listResponseMessage?.title ||
        root.templateButtonReplyMessage?.selectedDisplayText ||
        ''
    );
}

function extractContextInfo(root) {
    return (
        root?.extendedTextMessage?.contextInfo ||
        root?.imageMessage?.contextInfo ||
        root?.videoMessage?.contextInfo ||
        root?.ptvMessage?.contextInfo ||
        root?.audioMessage?.contextInfo ||
        root?.stickerMessage?.contextInfo ||
        root?.documentMessage?.contextInfo ||
        {}
    );
}

function getBotAndOwnerNums(sock) {
    const botNums = new Set();
    const ownerNums = new Set();
    const addNorm = (set, raw) => {
        if (!raw) return;
        const d = cleanDigits(raw);
        if (d && d !== '910000000000') set.add(d);
        try {
            const nd = cleanDigits(jidNormalizedUser(String(raw)));
            if (nd && nd !== '910000000000') set.add(nd);
        } catch {}
    };

    for (const v of [
        sock?.user?.id,
        sock?.user?.lid,
        sock?.authState?.creds?.me?.id,
        sock?.authState?.creds?.me?.lid
    ]) {
        addNorm(botNums, v);
    }

    const cfgOwners = Array.isArray(config.ownerNumber)
        ? config.ownerNumber
        : String(config.ownerNumber || '').split(',');
    const sudoList = Array.isArray(global.sudoUsers)
        ? global.sudoUsers
        : String(global.sudoUsers || '').split(',');

    for (const v of [...cfgOwners, ...sudoList, ...botNums]) {
        addNorm(ownerNums, v);
    }
    return { botNums, ownerNums };
}

function getOwnerPmJids(sock) {
    const cfgOwners = Array.isArray(config.ownerNumber)
        ? config.ownerNumber
        : String(config.ownerNumber || '').split(',');
    const list = cfgOwners
        .map(cleanDigits)
        .filter((d) => d && d !== '910000000000')
        .map((d) => `${d}@s.whatsapp.net`);
    if (list.length) return [...new Set(list)];
    if (sock?.user?.id) {
        try { return [jidNormalizedUser(sock.user.id)]; } catch {}
    }
    return [];
}

function getSudoPmJids(sock) {
    const cfgOwners = Array.isArray(config.ownerNumber)
        ? config.ownerNumber
        : String(config.ownerNumber || '').split(',');
    const sudoList = Array.isArray(global.sudoUsers)
        ? global.sudoUsers
        : String(global.sudoUsers || '').split(',');
    const list = [...cfgOwners, ...sudoList]
        .map(cleanDigits)
        .filter((d) => d && d !== '910000000000')
        .map((d) => `${d}@s.whatsapp.net`);
    if (list.length) return [...new Set(list)];
    if (sock?.user?.id) {
        try { return [jidNormalizedUser(sock.user.id)]; } catch {}
    }
    return [];
}

function getRawSudoCount() {
    const sudoList = Array.isArray(global.sudoUsers)
        ? global.sudoUsers
        : String(global.sudoUsers || '').split(',');
    return [...new Set(sudoList.map(cleanDigits).filter((d) => d && d !== '910000000000'))].length;
}

async function getGroupMetaCached(sock, groupJid) {
    const now = Date.now();
    const cached = groupMetaCache.get(groupJid);
    if (cached && now - cached.ts < META_CACHE_TTL_MS) return cached.meta;
    try {
        const meta = await sock.groupMetadata(groupJid);
        if (meta) {
            groupMetaCache.set(groupJid, { meta, ts: now });
            if (groupMetaCache.size > 100) {
                groupMetaCache.delete(groupMetaCache.keys().next().value);
            }
            return meta;
        }
    } catch {}
    return cached?.meta || null;
}

async function resolveSenderRole(sock, chatJid, senderJid) {
    const isGroup = chatJid.endsWith('@g.us');
    const { botNums, ownerNums } = getBotAndOwnerNums(sock);
    const sDigits = cleanDigits(senderJid);
    let isOwnerOrSudo = ownerNums.has(sDigits);
    let isSelf = botNums.has(sDigits);
    let isAdmin = false;
    let resolvedJid = senderJid || chatJid;
    let groupName = '';

    if (isGroup) {
        const meta = await getGroupMetaCached(sock, chatJid);
        groupName = meta?.subject || '';
        const participants = meta?.participants || [];
        for (const p of participants) {
            const ids = [p.id, p.lid, p.phoneNumber, p.jid].filter(Boolean).map(cleanDigits).filter(Boolean);
            if (ids.includes(sDigits)) {
                resolvedJid = p.phoneNumber || p.jid || p.id || senderJid;
                if (ids.some((d) => ownerNums.has(d))) isOwnerOrSudo = true;
                if (ids.some((d) => botNums.has(d))) isSelf = true;
                if (p.admin === 'admin' || p.admin === 'superadmin') isAdmin = true;
                break;
            }
        }
    }

    if (!isOwnerOrSudo && String(senderJid).endsWith('@lid') && typeof sock?.signalRepository?.lidMapping?.getPNForLID === 'function') {
        try {
            const pn = await sock.signalRepository.lidMapping.getPNForLID(senderJid);
            const pnD = cleanDigits(pn);
            if (pnD) {
                resolvedJid = pn;
                if (ownerNums.has(pnD)) isOwnerOrSudo = true;
                if (botNums.has(pnD)) isSelf = true;
            }
        } catch {}
    }

    return { isOwnerOrSudo, isSelf, isAdmin, resolvedJid, groupName, tagDigits: cleanDigits(resolvedJid) || sDigits };
}

// Per-chat / allGroups / allDms activation check for antidelete & antiedit
function isAntiActiveForChat(modCfg, chatJid) {
    if (!modCfg || !chatJid) return false;
    const isGroup = chatJid.endsWith('@g.us');
    const ov = modCfg.chats && modCfg.chats[chatJid];
    if (ov) return String(ov).toLowerCase() !== 'off';
    if (isGroup) return Boolean(modCfg.allGroups);
    return Boolean(modCfg.allDms);
}

// Global + group override check for autoreact / autotyping / autovoice (unchanged)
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

function getEffectiveDest(modCfg, chatJid) {
    const isGroup = chatJid.endsWith('@g.us');
    const ov = modCfg.chats && modCfg.chats[chatJid];
    if (ov) {
        const low = String(ov).toLowerCase();
        if (low === 'pm') return 'dm';
        if (low === 'gc') return 'group';
        if (VALID_DESTS.includes(low)) return low;
    }
    if (isGroup && modCfg.grpsDest) return normalizeDest(modCfg.grpsDest);
    if (!isGroup && modCfg.dmsDest) return normalizeDest(modCfg.dmsDest);
    return normalizeDest(modCfg.dest);
}

function getAlertDestinations(sock, modCfg, chatJid) {
    const targets = [];
    const dest = getEffectiveDest(modCfg, chatJid);
    const ownerJids = getOwnerPmJids(sock);
    const sudoJids = getSudoPmJids(sock);

    if (dest === 'chat' || dest === 'group') {
        targets.push(chatJid);
    } else if (dest === 'sudo') {
        targets.push(...sudoJids);
    } else if (dest === 'dm') {
        targets.push(...ownerJids);
    } else if (dest === 'both') {
        targets.push(chatJid, ...ownerJids);
    } else if (dest === 'custom') {
        if (modCfg.customJid) targets.push(modCfg.customJid);
        else targets.push(...ownerJids);
    }

    return [...new Set(targets.filter(Boolean))];
}

function formatActiveSummary(modCfg) {
    const parts = [];
    if (modCfg.allGroups && modCfg.allDms) {
        parts.push('ALL (GRPS + DMS)');
    } else {
        if (modCfg.allGroups) parts.push('ALL GRPS');
        if (modCfg.allDms) parts.push('ALL DMS');
    }

    const entries = Object.entries(modCfg.chats || {});
    const onCount = entries.filter(([, v]) => String(v).toLowerCase() !== 'off').length;
    const offCount = entries.filter(([, v]) => String(v).toLowerCase() === 'off').length;

    if (!modCfg.allGroups && !modCfg.allDms) {
        if (onCount > 0) parts.push(`${onCount} CHAT${onCount === 1 ? '' : 'S'}`);
        else return 'OFF ❌';
    } else {
        if (onCount > 0) parts.push(`+${onCount} CUSTOM`);
        if (offCount > 0) parts.push(`-${offCount} OFF`);
    }
    return `ON ✅ (${parts.join(' • ')})`;
}

async function getSafeTmpDir() {
    for (const dir of [os.tmpdir(), TMP_FALLBACK_DIR]) {
        try {
            await fs.ensureDir(dir);
            return dir;
        } catch {}
    }
    return os.tmpdir();
}

async function streamToBufferBounded(stream, maxBytes = MAX_RECOVER_BYTES) {
    const chunks = [];
    let total = 0;
    for await (const chunk of stream) {
        total += chunk.length;
        if (total > maxBytes) {
            throw new Error(`Media too large (${(total / 1024 / 1024).toFixed(1)} MB)`);
        }
        chunks.push(chunk);
    }
    return Buffer.concat(chunks, total);
}

// ==========================================
// 🎵 AUDIO & UPLOAD HELPERS (for Auto-Voice)
// ==========================================
function normalizeMediaUrl(rawUrl) {
    const url = String(rawUrl || '').replace(/[,;>\]]+$/, '').trim();
    if (!/^https?:\/\/\S+/i.test(url)) return '';
    if (/^https?:\/\/(www\.)?tmpfiles\.org\/(?!dl\/)/i.test(url)) {
        return url.replace(/^https?:\/\/(www\.)?tmpfiles\.org\//i, 'https://tmpfiles.org/dl/');
    }
    const gdFile = url.match(/drive\.google\.com\/file\/d\/([a-zA-Z0-9_-]+)/i);
    if (gdFile) return `https://drive.google.com/uc?export=download&id=${gdFile[1]}`;
    const gdOpen = url.match(/drive\.google\.com\/(?:open|uc)\?[^#]*\bid=([a-zA-Z0-9_-]+)/i);
    if (gdOpen) return `https://drive.google.com/uc?export=download&id=${gdOpen[1]}`;
    if (/^https?:\/\/(www\.)?dropbox\.com\//i.test(url)) {
        try {
            const u = new URL(url);
            u.searchParams.set('dl', '1');
            return u.toString();
        } catch {}
    }
    const ghBlob = url.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/(.+)$/i);
    if (ghBlob) return `https://raw.githubusercontent.com/${ghBlob[1]}/${ghBlob[2]}/${ghBlob[3]}`;
    const glBlob = url.match(/^https?:\/\/gitlab\.com\/(.+)\/-\/blob\/(.+)$/i);
    if (glBlob) return `https://gitlab.com/${glBlob[1]}/-/raw/${glBlob[2]}`;
    const pdMatch = url.match(/^https?:\/\/pixeldrain\.com\/u\/([a-zA-Z0-9_-]+)/i);
    if (pdMatch) return `https://pixeldrain.com/api/file/${pdMatch[1]}`;
    return url;
}

function buildWaveform64(pcmBuf, totalSamples) {
    const bars = 64;
    const blockSize = Math.max(1, Math.floor(totalSamples / bars));
    const rawPeaks = new Array(bars).fill(0);
    let maxVal = 0.0001;
    for (let i = 0; i < bars; i++) {
        const start = i * blockSize;
        const end = i === bars - 1 ? totalSamples : Math.min(totalSamples, start + blockSize);
        let sumSq = 0;
        let count = 0;
        for (let j = start; j < end; j++) {
            const s = pcmBuf.readInt16LE(j * 2) / 32768;
            sumSq += s * s;
            count++;
        }
        const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
        rawPeaks[i] = rms;
        if (rms > maxVal) maxVal = rms;
    }
    const bytes = new Uint8Array(bars);
    for (let i = 0; i < bars; i++) {
        bytes[i] = Math.max(4, Math.min(100, Math.round(Math.pow(rawPeaks[i] / maxVal, 0.72) * 100)));
    }
    return bytes;
}

function parseDurationSeconds(stderr) {
    const txt = String(stderr || '');
    const m = txt.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/i);
    if (m) {
        return Math.max(1, Math.round(parseInt(m[1], 10) * 3600 + parseInt(m[2], 10) * 60 + parseFloat(m[3])));
    }
    return 0;
}

async function convertAudioToOpus(inputBuffer, withWave = true) {
    const tmpDir = await getSafeTmpDir();
    const id = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const inPath = path.join(tmpDir, `av_in_${id}.audio`);
    const outPath = path.join(tmpDir, `av_out_${id}.ogg`);
    try {
        await fs.writeFile(inPath, inputBuffer);
        const { stderr } = await execFileAsync(
            FFMPEG_BIN,
            [
                '-y', '-fflags', '+genpts+discardcorrupt', '-err_detect', 'ignore_err',
                '-i', inPath, '-vn', '-map', '0:a:0',
                '-c:a', 'libopus', '-b:a', '48k', '-ar', '48000', '-ac', '1', '-f', 'ogg', outPath
            ],
            { timeout: 25000, maxBuffer: 2 * 1024 * 1024 }
        );
        const buffer = await fs.readFile(outPath);
        let seconds = parseDurationSeconds(stderr);
        let waveform = null;
        if (withWave) {
            try {
                const { stdout: pcmBuf } = await execFileAsync(
                    FFMPEG_BIN,
                    ['-v', 'error', '-i', outPath, '-vn', '-ac', '1', '-ar', '1000', '-f', 's16le', 'pipe:1'],
                    { encoding: 'buffer', maxBuffer: 4 * 1024 * 1024, timeout: 15000 }
                );
                if (Buffer.isBuffer(pcmBuf) && pcmBuf.length >= 128) {
                    const samples = Math.floor(pcmBuf.length / 2);
                    if (!seconds) seconds = Math.max(1, Math.round(samples / 1000));
                    waveform = buildWaveform64(pcmBuf, samples);
                }
            } catch {}
        }
        return { buffer, seconds, waveform };
    } finally {
        await fs.remove(inPath).catch(() => {});
        await fs.remove(outPath).catch(() => {});
    }
}

async function convertAudioToMp3(inputBuffer) {
    const tmpDir = await getSafeTmpDir();
    const id = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const inPath = path.join(tmpDir, `av_mp3_in_${id}.audio`);
    const outPath = path.join(tmpDir, `av_mp3_out_${id}.mp3`);
    try {
        await fs.writeFile(inPath, inputBuffer);
        const { stderr } = await execFileAsync(
            FFMPEG_BIN,
            [
                '-y', '-fflags', '+genpts+discardcorrupt', '-err_detect', 'ignore_err',
                '-i', inPath, '-vn', '-map', '0:a:0',
                '-c:a', 'libmp3lame', '-b:a', '128k', '-ar', '44100', '-ac', '2', '-f', 'mp3', outPath
            ],
            { timeout: 25000, maxBuffer: 2 * 1024 * 1024 }
        );
        return { buffer: await fs.readFile(outPath), seconds: parseDurationSeconds(stderr) };
    } finally {
        await fs.remove(inPath).catch(() => {});
        await fs.remove(outPath).catch(() => {});
    }
}

async function uploadAudioBuffer(buffer, fileName, mime) {
    const blob = new Blob([buffer], { type: mime || 'audio/ogg' });
    const errors = [];

    try {
        const form = new FormData();
        form.append('reqtype', 'fileupload');
        form.append('fileToUpload', blob, fileName);
        const res = await fetch('https://catbox.moe/user/api.php', {
            method: 'POST', body: form, headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(25000)
        });
        const text = (await res.text()).trim();
        if (res.ok && text.startsWith('http')) return { url: text, host: 'Catbox' };
        errors.push(`Catbox: HTTP ${res.status}`);
    } catch (e) { errors.push(`Catbox: ${e.message}`); }

    try {
        const form = new FormData();
        form.append('files[]', blob, fileName);
        const res = await fetch('https://uguu.se/upload', {
            method: 'POST', body: form, headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(25000)
        });
        const data = await res.json();
        if (data?.success && data?.files?.[0]?.url) return { url: data.files[0].url, host: 'Uguu' };
        errors.push(`Uguu: HTTP ${res.status}`);
    } catch (e) { errors.push(`Uguu: ${e.message}`); }

    try {
        const form = new FormData();
        form.append('file', blob, fileName);
        const res = await fetch('https://tmpfiles.org/api/v1/upload', {
            method: 'POST', body: form, headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(25000)
        });
        const data = await res.json();
        if (data?.data?.url) {
            const direct = data.data.url.replace('http://', 'https://').replace('tmpfiles.org/', 'tmpfiles.org/dl/');
            return { url: direct, host: 'Tmpfiles' };
        }
        errors.push(`Tmpfiles: HTTP ${res.status}`);
    } catch (e) { errors.push(`Tmpfiles: ${e.message}`); }

    try {
        const form = new FormData();
        form.append('reqtype', 'fileupload');
        form.append('time', '72h');
        form.append('fileToUpload', blob, fileName);
        const res = await fetch('https://litterbox.catbox.moe/resources/internals/api.php', {
            method: 'POST', body: form, headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(25000)
        });
        const text = (await res.text()).trim();
        if (res.ok && text.startsWith('http')) return { url: text, host: 'Litterbox' };
        errors.push(`Litterbox: HTTP ${res.status}`);
    } catch (e) { errors.push(`Litterbox: ${e.message}`); }

    throw new Error(`Upload failed (${errors.join(' | ')})`);
}

async function sendAutoVoiceUrl(sock, from, rawUrl, quotedMsg) {
    const url = normalizeMediaUrl(rawUrl);
    if (!url) return null;

    let content = null;
    try {
        const res = await axios.get(url, {
            responseType: 'arraybuffer',
            maxRedirects: 10,
            timeout: 30000,
            maxContentLength: MAX_VOICE_DL_BYTES,
            headers: { 'User-Agent': 'Mozilla/5.0' }
        });
        const rawBuf = Buffer.isBuffer(res.data) ? res.data : Buffer.from(res.data);
        res.data = null;

        if (cfg.autovoice.ptt) {
            try {
                const opus = await convertAudioToOpus(rawBuf, cfg.autovoice.wave);
                content = {
                    audio: opus.buffer,
                    mimetype: 'audio/ogg; codecs=opus',
                    ptt: true,
                    ...(opus.seconds > 0 ? { seconds: opus.seconds } : {}),
                    ...(opus.waveform ? { waveform: opus.waveform } : {})
                };
            } catch {
                const mp3 = await convertAudioToMp3(rawBuf);
                content = {
                    audio: mp3.buffer,
                    mimetype: 'audio/mpeg',
                    ptt: false,
                    ...(mp3.seconds > 0 ? { seconds: mp3.seconds } : {})
                };
            }
        } else {
            const mp3 = await convertAudioToMp3(rawBuf).catch(() => ({ buffer: rawBuf, seconds: 0 }));
            content = {
                audio: mp3.buffer,
                mimetype: 'audio/mpeg',
                ptt: false,
                ...(mp3.seconds > 0 ? { seconds: mp3.seconds } : {})
            };
        }
    } catch {
        content = { audio: { url }, mimetype: 'audio/mpeg', ptt: false };
    }

    const opts = cfg.autovoice.quote && quotedMsg ? { quoted: quotedMsg } : {};
    const sent = await sock.sendMessage(from, content, opts);
    trackBotSent(sent);
    return sent;
}

// ==========================================
// 🗑️ ANTI-DELETE HANDLER
// ==========================================
function cacheIncomingMessage(msg) {
    const from = msg?.key?.remoteJid;
    const id = msg?.key?.id;
    if (!from || !id || from === 'status@broadcast') return;
    if (sentByBotIds.has(String(id))) return;
    if (!msg.message) return;

    // Cache ONLY chats where antidelete OR antiedit is actually active (saves RAM & fixes per-chat mode!)
    if (!isAntiActiveForChat(cfg.antidelete, from) && !isAntiActiveForChat(cfg.antiedit, from)) {
        return;
    }

    const { msg: unwrapped, isViewOnce } = unwrapContainer(msg.message);
    if (!unwrapped || unwrapped.protocolMessage || (unwrapped.senderKeyDistributionMessage && Object.keys(unwrapped).length === 1)) {
        return;
    }

    setCachedMsg(from, String(id), {
        id: String(id),
        chatJid: from,
        key: { ...msg.key },
        message: msg.message,
        pushName: msg.pushName || '',
        ts: msg.messageTimestamp ? Number(msg.messageTimestamp) * 1000 : Date.now(),
        isViewOnce,
        fromMe: Boolean(msg.key.fromMe),
        senderJid: msg.key.participant || msg.key.participantAlt || msg.key.senderPn || from
    });
}

async function handleRevokeEvent(sock, chatJid, targetId, deleterJid, deleterFromMe, source = 'upsert') {
    if (!chatJid || !targetId || chatJid === 'status@broadcast') return;

    const hit = getCachedMsg(chatJid, targetId);
    const effectiveChat = hit?.entry?.chatJid || chatJid;
    const active = isAntiActiveForChat(cfg.antidelete, chatJid) || isAntiActiveForChat(cfg.antidelete, effectiveChat);

    if (!active) {
        delLog(`Skip (${source}): inactive in ${chatJid}`);
        return;
    }

    const dedupKey = `del:${targetId}`;
    if (processedEvents.has(dedupKey)) return;
    trackBoundedSet(processedEvents, dedupKey, 300);

    if (!hit) {
        delLog(`Skip (${source}): original msg ${targetId} not in cache`);
        return;
    }

    const cached = hit.entry;
    deleteCachedMsg(hit.key, targetId);

    if (cfg.antidelete.ignoreSelf && (cached.fromMe || deleterFromMe)) {
        delLog(`Skip (${source}): ignoreSelf=true (id=${targetId})`);
        return;
    }

    const isGroup = effectiveChat.endsWith('@g.us');
    const actorJid = deleterJid || cached.senderJid || effectiveChat;
    const role = await resolveSenderRole(sock, effectiveChat, actorJid);
    const origRole = actorJid === cached.senderJid
        ? role
        : await resolveSenderRole(sock, effectiveChat, cached.senderJid);

    if (cfg.antidelete.ignoreOwner && (role.isOwnerOrSudo || origRole.isOwnerOrSudo)) {
        delLog(`Skip (${source}): ignoreOwner=true (sender is owner/sudo)`);
        return;
    }

    const modChatKey = isAntiActiveForChat(cfg.antidelete, chatJid) ? chatJid : effectiveChat;
    const targets = getAlertDestinations(sock, cfg.antidelete, modChatKey);
    if (!targets.length) {
        delLog(`Skip (${source}): no alert destinations`);
        return;
    }

    const { msg: root, isViewOnce } = unwrapContainer(cached.message);
    if (!root) return;

    const origTag = origRole.tagDigits || cleanDigits(cached.senderJid);
    const delTag = role.tagDigits || cleanDigits(actorJid);
    const mentions = [...new Set([origRole.resolvedJid, role.resolvedJid].filter(Boolean))];
    const timeStr = formatTimeIST(cached.ts);

    const buildHeader = (targetJid, msgType) => {
        const isLog = targetJid !== modChatKey;
        const lines = [
            `╭━━〔 *🗑️ ᴀɴᴛɪ-ᴅᴇʟᴇᴛᴇ • ${msgType}* 〕━━╮`,
            `┃ *ꜱᴇɴᴅᴇʀ:* @${origTag}`
        ];
        if (delTag && delTag !== origTag) {
            lines.push(`┃ *ᴅᴇʟᴇᴛᴇᴅ ʙʏ:* @${delTag}`);
        }
        if (isGroup && isLog) {
            lines.push(`┃ *ɢʀᴏᴜᴘ:* ${role.groupName || effectiveChat}`);
        } else if (!isGroup && isLog) {
            lines.push(`┃ *ᴄʜᴀᴛ:* Direct Message`);
        }
        if (isViewOnce) lines.push(`┃ *ᴛʏᴘᴇ:* View-Once Recovered`);
        lines.push(`┃ *ꜱᴇɴᴛ:* ${timeStr}`);
        lines.push(`╰━━━━━━━━━━━━━━━━━━━━━━╯`);
        return lines.join('\n');
    };

    const sendTextToTargets = async (label, body) => {
        for (let i = 0; i < targets.length; i++) {
            if (i > 0) await sleep(300);
            const t = targets[i];
            try {
                const sent = await sock.sendMessage(t, {
                    text: `${buildHeader(t, label)}\n\n${body}`,
                    mentions
                });
                trackBotSent(sent);
                delLog(`Recovered ${label} -> ${t}`);
            } catch (err) {
                console.error('❌ [ANTIDELETE] Send failed:', err.message);
            }
        }
    };

    if (isViewOnce && !cfg.antidelete.viewOnce) {
        return sendTextToTargets('VIEW-ONCE', '_View-Once recovery is currently OFF._');
    }

    const textBody = root.conversation || root.extendedTextMessage?.text;
    if (textBody) {
        return sendTextToTargets('TEXT', textBody);
    }

    if (root.locationMessage || root.liveLocationMessage) {
        const loc = root.locationMessage || root.liveLocationMessage;
        const url = `https://maps.google.com/?q=${loc.degreesLatitude},${loc.degreesLongitude}`;
        return sendTextToTargets('LOCATION', `${loc.name || loc.address || 'Location Pin'}\n${url}`);
    }

    if (root.contactMessage) {
        return sendTextToTargets('CONTACT', `*${root.contactMessage.displayName || 'Contact'}*`);
    }
    if (root.contactsArrayMessage?.contacts?.length) {
        const names = root.contactsArrayMessage.contacts.map((c) => c.displayName).filter(Boolean).join(', ');
        return sendTextToTargets('CONTACTS', names || 'Multiple Contacts');
    }

    const poll = root.pollCreationMessage || root.pollCreationMessageV3;
    if (poll) {
        const opts = (poll.options || []).map((o) => `• ${o.optionName}`).join('\n');
        return sendTextToTargets('POLL', `*${poll.name || 'Poll'}*\n${opts}`);
    }

    const mediaMap = [
        { key: 'imageMessage', dlType: 'image', label: 'IMAGE' },
        { key: 'videoMessage', dlType: 'video', label: 'VIDEO' },
        { key: 'ptvMessage', dlType: 'video', label: 'PTV VIDEO' },
        { key: 'audioMessage', dlType: 'audio', label: root.audioMessage?.ptt ? 'VOICE NOTE' : 'AUDIO' },
        { key: 'stickerMessage', dlType: 'sticker', label: 'STICKER' },
        { key: 'documentMessage', dlType: 'document', label: 'DOCUMENT' }
    ];

    const matched = mediaMap.find((m) => Boolean(root[m.key]));
    if (!matched) {
        return sendTextToTargets('MESSAGE', '_Deleted message type could not be read._');
    }

    if (!cfg.antidelete.media) {
        return sendTextToTargets(matched.label, '_Media recovery is OFF._');
    }

    const node = root[matched.key];
    const declaredSize = Number(node.fileLength || 0);
    if (declaredSize > MAX_RECOVER_BYTES) {
        return sendTextToTargets(matched.label, `_Skipped (${(declaredSize / 1024 / 1024).toFixed(1)} MB exceeds safe RAM limit)._`);
    }

    let mediaBuf;
    try {
        const stream = await downloadContentFromMessage(node, matched.dlType);
        mediaBuf = await streamToBufferBounded(stream, MAX_RECOVER_BYTES);
    } catch (err) {
        return sendTextToTargets(matched.label, `_Media expired or unavailable (${err.message})._`);
    }

    const captionText = node.caption || '';
    for (let i = 0; i < targets.length; i++) {
        if (i > 0) await sleep(300);
        const t = targets[i];
        const hdr = buildHeader(t, matched.label);
        try {
            if (matched.key === 'imageMessage') {
                const sent = await sock.sendMessage(t, {
                    image: mediaBuf,
                    caption: captionText ? `${hdr}\n\n${captionText}` : hdr,
                    mentions
                });
                trackBotSent(sent);
            } else if (matched.key === 'videoMessage' || matched.key === 'ptvMessage') {
                const sent = await sock.sendMessage(t, {
                    video: mediaBuf,
                    mimetype: node.mimetype || 'video/mp4',
                    caption: captionText ? `${hdr}\n\n${captionText}` : hdr,
                    mentions
                });
                trackBotSent(sent);
            } else if (matched.key === 'audioMessage') {
                const sentHdr = await sock.sendMessage(t, { text: hdr, mentions });
                trackBotSent(sentHdr);
                const sentAudio = await sock.sendMessage(t, {
                    audio: mediaBuf,
                    mimetype: node.mimetype || (node.ptt ? 'audio/ogg; codecs=opus' : 'audio/mpeg'),
                    ptt: Boolean(node.ptt)
                }, { quoted: sentHdr });
                trackBotSent(sentAudio);
            } else if (matched.key === 'stickerMessage') {
                const sentHdr = await sock.sendMessage(t, { text: hdr, mentions });
                trackBotSent(sentHdr);
                const sentStk = await sock.sendMessage(t, { sticker: mediaBuf }, { quoted: sentHdr });
                trackBotSent(sentStk);
            } else if (matched.key === 'documentMessage') {
                const sent = await sock.sendMessage(t, {
                    document: mediaBuf,
                    mimetype: node.mimetype || 'application/octet-stream',
                    fileName: node.fileName || 'recovered_file',
                    caption: captionText ? `${hdr}\n\n${captionText}` : hdr,
                    mentions
                });
                trackBotSent(sent);
            }
            delLog(`Recovered ${matched.label} -> ${t}`);
        } catch (err) {
            console.error(`❌ [ANTIDELETE] Failed sending ${matched.label}:`, err.message);
        }
    }
    mediaBuf = null;
}

// ==========================================
// ✏️ ANTI-EDIT HANDLER (with clear logs & LID/PN lookup)
// ==========================================
async function handleEditEvent(sock, chatJid, targetId, editorJid, editorFromMe, newMessageObj, source = 'upsert') {
    if (!chatJid || !targetId || !newMessageObj || chatJid === 'status@broadcast') {
        editLog(`Skip (${source}): invalid edit payload (chat=${chatJid || 'none'}, id=${targetId || 'none'})`);
        return;
    }

    const hit = getCachedMsg(chatJid, targetId);
    const effectiveChat = hit?.entry?.chatJid || chatJid;
    const active = isAntiActiveForChat(cfg.antiedit, chatJid) || isAntiActiveForChat(cfg.antiedit, effectiveChat);

    if (!active) {
        editLog(`Skip (${source}): inactive in ${chatJid} (use .antiedit on | on grps | on dms)`);
        return;
    }

    const { msg: newRoot } = unwrapContainer(newMessageObj?.message || newMessageObj);
    const newText = extractAnyText(newRoot).trim();
    if (!newText) {
        editLog(`Skip (${source}): empty edited text (keys=${Object.keys(newRoot || {}).join(',')})`);
        return;
    }

    const dedupHash = `${newText.length}:${newText.slice(0, 32)}`;
    const dedupKey = `edit:${targetId}:${dedupHash}`;
    if (processedEvents.has(dedupKey)) return;
    trackBoundedSet(processedEvents, dedupKey, 300);

    if (!hit) {
        editLog(`Skip (${source}): original msg ${targetId} not in cache (sent before enabling or before restart)`);
        return;
    }

    const cached = hit.entry;
    const oldRoot = unwrapContainer(cached.message).msg;
    const oldText = oldRoot ? extractAnyText(oldRoot).trim() : '';

    if (oldText && oldText === newText) {
        editLog(`Skip (${source}): text unchanged`);
        return;
    }

    // Keep latest version in cache for sequential edits / subsequent delete recovery
    cached.message = newMessageObj?.message ? newMessageObj : newMessageObj;

    if (cfg.antiedit.ignoreSelf && (editorFromMe || cached.fromMe)) {
        editLog(`Skip (${source}): ignoreSelf=true (id=${targetId})`);
        return;
    }

    const actorJid = editorJid || cached.senderJid || effectiveChat;
    const role = await resolveSenderRole(sock, effectiveChat, actorJid);
    if (cfg.antiedit.ignoreOwner && role.isOwnerOrSudo) {
        editLog(`Skip (${source}): ignoreOwner=true (sender ${role.tagDigits} is owner/sudo — run .antiedit ignoreowner off to test with owner)`);
        return;
    }

    if (!oldText) {
        editLog(`Skip (${source}): cached original had no text (keys=${Object.keys(oldRoot || {}).join(',')})`);
        return;
    }

    const modChatKey = isAntiActiveForChat(cfg.antiedit, chatJid) ? chatJid : effectiveChat;
    const targets = getAlertDestinations(sock, cfg.antiedit, modChatKey);
    if (!targets.length) {
        editLog(`Skip (${source}): no alert destinations`);
        return;
    }

    const isGroup = effectiveChat.endsWith('@g.us');
    const tagDigits = role.tagDigits || cleanDigits(actorJid);
    const mentions = [role.resolvedJid].filter(Boolean);
    const timeStr = formatTimeIST(Date.now());

    for (let i = 0; i < targets.length; i++) {
        if (i > 0) await sleep(300);
        const t = targets[i];
        const isLog = t !== modChatKey;
        const lines = [
            `╭━━〔 *✏️ ᴀɴᴛɪ-ᴇᴅɪᴛ ᴅᴇᴛᴇᴄᴛᴇᴅ* 〕━━╮`,
            `┃ *ᴜꜱᴇʀ:* @${tagDigits}`
        ];
        if (isGroup && isLog) lines.push(`┃ *ɢʀᴏᴜᴘ:* ${role.groupName || effectiveChat}`);
        else if (!isGroup && isLog) lines.push(`┃ *ᴄʜᴀᴛ:* Direct Message`);
        lines.push(`┃ *ᴛɪᴍᴇ:* ${timeStr}`);
        lines.push(`╰━━━━━━━━━━━━━━━━━━━━━━╯`);
        lines.push('');
        lines.push(`*ʙᴇꜰᴏʀᴇ:*\n${oldText}`);
        lines.push('');
        lines.push(`*ᴀꜰᴛᴇʀ:*\n${newText}`);

        try {
            const sent = await sock.sendMessage(t, { text: lines.join('\n'), mentions });
            trackBotSent(sent);
            editLog(`Sent edit alert -> ${t} (from ${tagDigits})`);
        } catch (err) {
            console.error('❌ [ANTIEDIT] Send failed:', err.message);
        }
    }
}

// Fallback listener for Baileys `messages.update` revokes & edits
function ensureSocketListeners(sock) {
    if (!sock?.ev || attachedSockets.has(sock)) return;
    attachedSockets.add(sock);

    sock.ev.on('messages.update', async (updates) => {
        if (!Array.isArray(updates)) return;
        for (const item of updates) {
            try {
                const key = item?.key;
                const upd = item?.update || {};
                const chatJid = key?.remoteJid;
                const targetId = key?.id;
                if (!chatJid || !targetId || chatJid === 'status@broadcast') continue;

                const isRevoke =
                    upd.messageStubType === 1 ||
                    upd.messageStubType === 'REVOKE' ||
                    (Object.prototype.hasOwnProperty.call(upd, 'message') && upd.message === null);

                if (isRevoke) {
                    const actor = key.participant || key.participantAlt || chatJid;
                    await handleRevokeEvent(sock, chatJid, targetId, actor, Boolean(key.fromMe), 'update');
                    continue;
                }

                if (upd.message) {
                    const rev = parseRevokeFromRaw(upd.message, key);
                    if (rev) {
                        const actor = key.participant || key.participantAlt || rev.actorHint || chatJid;
                        await handleRevokeEvent(sock, rev.targetChat || chatJid, rev.targetId || targetId, actor, Boolean(key.fromMe), 'update');
                        continue;
                    }

                    const ed = parseEditFromRaw(upd.message, key);
                    if (ed && ed.newMessage) {
                        const actor = key.participant || key.participantAlt || ed.actorHint || chatJid;
                        await handleEditEvent(sock, ed.targetChat || chatJid, ed.targetId || targetId, actor, Boolean(key.fromMe), ed.newMessage, 'update');
                        continue;
                    }
                }

                if (upd.editedMessage) {
                    const actor = key.participant || key.participantAlt || chatJid;
                    await handleEditEvent(sock, chatJid, targetId, actor, Boolean(key.fromMe), upd.editedMessage, 'update-direct');
                }
            } catch (err) {
                console.error('❌ [ANTIGROUP messages.update]:', err.message);
            }
        }
    });
}

// ==========================================
// 😍 AUTO-REACT, ⌨️ AUTO-TYPING, 🎤 AUTO-VOICE
// ==========================================
function matchKeyword(text, keyword, matchMode) {
    const t = String(text || '').toLowerCase().trim();
    const k = String(keyword || '').toLowerCase().trim();
    if (!t || !k) return false;
    if (matchMode === 'exact') return t === k;
    if (matchMode === 'starts') return t === k || t.startsWith(k + ' ');
    if (/^[a-z0-9]{1,3}$/i.test(k)) {
        return new RegExp(`(^|\\s)${escapeRegex(k)}(\\s|$|[!?.,])`, 'i').test(t);
    }
    return t.includes(k);
}

function handleAutoReact(sock, msg, ctx) {
    const r = cfg.autoreact;
    const from = ctx.from;
    if (!isModuleActiveForChat(r, from)) return;
    if (msg.key?.fromMe) return;
    if (ctx.isBanned) return;
    if (ctx.isPrivateBlocked && !r.inPrivate) return;
    if (r.ignoreOwner && ctx.isOwner) return;

    const now = Date.now();
    const last = reactCooldowns.get(from) || 0;
    if (now - last < r.cooldownMs) return;

    const text = String(ctx.content || '').trim();
    let chosenEmoji = '';

    if (r.trigger === 'keyword' || r.trigger === 'both' || r.trigger === 'all') {
        for (const [word, em] of Object.entries(r.keywords || {})) {
            if (matchKeyword(text, word, 'contains')) {
                chosenEmoji = em;
                break;
            }
        }
    }

    if (!chosenEmoji) {
        if (r.trigger === 'keyword') return;
        if (r.trigger === 'cmd' && !ctx.isCmd) return;
        if (r.trigger === 'both' && !ctx.isCmd) return;

        if (r.trigger === 'all' && !ctx.isCmd && r.chance < 100) {
            if (Math.random() * 100 > r.chance) return;
        }

        const pool = r.emojis.length ? r.emojis : DEFAULT_EMOJIS;
        if (r.mode === 'fixed') {
            chosenEmoji = r.emoji || pool[0];
        } else if (r.mode === 'seq') {
            chosenEmoji = pool[reactSeqIdx % pool.length];
            reactSeqIdx = (reactSeqIdx + 1) % pool.length;
        } else {
            chosenEmoji = pool[Math.floor(Math.random() * pool.length)];
        }
    }

    if (!chosenEmoji) return;
    reactCooldowns.set(from, now);
    if (reactCooldowns.size > 200) reactCooldowns.delete(reactCooldowns.keys().next().value);

    const doReact = () => {
        sock.sendMessage(from, { react: { text: chosenEmoji, key: msg.key } }).catch(() => {});
    };

    if (r.delayMs > 0) {
        const t = setTimeout(doReact, r.delayMs);
        if (typeof t.unref === 'function') t.unref();
    } else {
        doReact();
    }
}

function clearTypingTimers(chatJid) {
    const arr = typingTimers.get(chatJid);
    if (arr) {
        for (const id of arr) clearTimeout(id);
        typingTimers.delete(chatJid);
    }
}

function handleAutoTyping(sock, msg, ctx) {
    const tp = cfg.autotyping;
    const from = ctx.from;
    if (!isModuleActiveForChat(tp, from)) return;
    if (msg.key?.fromMe) return;
    if (ctx.isBanned) return;
    if (ctx.isPrivateBlocked && !tp.inPrivate) return;
    if (tp.ignoreOwner && ctx.isOwner) return;
    if (tp.trigger === 'cmd' && !ctx.isCmd) return;

    const now = Date.now();
    const last = typingCooldowns.get(from) || 0;
    if (now - last < tp.cooldownMs) return;
    typingCooldowns.set(from, now);
    if (typingCooldowns.size > 200) typingCooldowns.delete(typingCooldowns.keys().next().value);

    clearTypingTimers(from);
    const timers = [];
    const dur = tp.durationMs || 3000;

    if (tp.mode === 'recording') {
        sock.sendPresenceUpdate('recording', from).catch(() => {});
    } else if (tp.mode === 'random') {
        const pick = Math.random() < 0.5 ? 'composing' : 'recording';
        sock.sendPresenceUpdate(pick, from).catch(() => {});
    } else if (tp.mode === 'both') {
        sock.sendPresenceUpdate('composing', from).catch(() => {});
        const mid = setTimeout(() => {
            sock.sendPresenceUpdate('recording', from).catch(() => {});
        }, Math.floor(dur / 2));
        if (typeof mid.unref === 'function') mid.unref();
        timers.push(mid);
    } else {
        sock.sendPresenceUpdate('composing', from).catch(() => {});
    }

    const end = setTimeout(() => {
        sock.sendPresenceUpdate('paused', from).catch(() => {});
        typingTimers.delete(from);
    }, dur);
    if (typeof end.unref === 'function') end.unref();
    timers.push(end);
    typingTimers.set(from, timers);
}

async function handleAutoVoice(sock, msg, ctx) {
    const av = cfg.autovoice;
    const from = ctx.from;
    if (!isModuleActiveForChat(av, from)) return;
    if (msg.key?.fromMe) return;
    if (ctx.isBanned || ctx.isCmd) return;
    if (ctx.isPrivateBlocked && !av.inPrivate) return;
    if (av.ignoreOwner && ctx.isOwner) return;

    const text = String(ctx.content || '').trim();
    if (!text) return;

    const now = Date.now();
    const last = voiceCooldowns.get(from) || 0;
    if (now - last < av.cooldownMs) return;

    let targetUrl = '';
    for (const [kw, item] of Object.entries(av.triggers || {})) {
        if (item?.url && matchKeyword(text, kw, av.matchMode)) {
            targetUrl = item.url;
            break;
        }
    }

    if (!targetUrl && av.randomMode && av.randomPool.length > 0) {
        const picked = av.randomPool[Math.floor(Math.random() * av.randomPool.length)];
        targetUrl = picked?.url || '';
    }

    if (!targetUrl) return;
    voiceCooldowns.set(from, now);
    if (voiceCooldowns.size > 200) voiceCooldowns.delete(voiceCooldowns.keys().next().value);

    try {
        await sendAutoVoiceUrl(sock, from, targetUrl, msg);
    } catch (err) {
        console.error('❌ [AUTOVOICE] Send failed:', err.message);
    }
}

// ==========================================
// 👁️ MASTER WATCH ENTRY (called by handlers.js)
// ==========================================
async function masterWatch(sock, msg, ctx) {
    ensureSocketListeners(sock);

    const rawMsg = msg?.message;
    if (!rawMsg) return;

    const chatJid = msg.key?.remoteJid;
    if (!chatJid || chatJid === 'status@broadcast') return;

    const rev = parseRevokeFromRaw(rawMsg, msg.key);
    if (rev) {
        const actor = msg.key.participant || msg.key.participantAlt || rev.actorHint || chatJid;
        await handleRevokeEvent(sock, rev.targetChat || chatJid, rev.targetId, actor, Boolean(msg.key.fromMe), 'upsert');
        return;
    }

    const ed = parseEditFromRaw(rawMsg, msg.key);
    if (ed) {
        const actor = msg.key.participant || msg.key.participantAlt || ed.actorHint || chatJid;
        await handleEditEvent(sock, ed.targetChat || chatJid, ed.targetId, actor, Boolean(msg.key.fromMe), ed.newMessage, 'upsert');
        return;
    }

    cacheIncomingMessage(msg);

    handleAutoTyping(sock, msg, ctx);
    handleAutoReact(sock, msg, ctx);
    handleAutoVoice(sock, msg, ctx).catch(() => {});
}

// ==========================================
// 🔑 PERMISSION & AUTODL-STYLE ON / OFF CONFIG HELPERS
// ==========================================
async function canConfigureGroup(sock, msg, isOwner) {
    if (isOwner) return true;
    const from = msg.key.remoteJid;
    if (!from || !from.endsWith('@g.us')) return false;
    const sender = msg.key.participant || msg.key.participantAlt || from;
    const role = await resolveSenderRole(sock, from, sender);
    return role.isAdmin || role.isOwnerOrSudo;
}

function chatStatusLine(modCfg, from) {
    const ov = modCfg.chats?.[from];
    if (ov) return `┃ *ᴛʜɪꜱ ᴄʜᴀᴛ:* ${String(ov).toUpperCase()}\n`;
    const isGroup = from.endsWith('@g.us');
    const inherited = isGroup ? modCfg.allGroups : modCfg.allDms;
    return `┃ *ᴛʜɪꜱ ᴄʜᴀᴛ:* ${inherited ? 'ON (via ALL)' : 'OFF'}\n`;
}

function groupStatusLine(modCfg, from) {
    if (!from || !from.endsWith('@g.us')) return '';
    const ov = modCfg.groups?.[from];
    if (!ov) return '';
    return `┃ *ᴛʜɪꜱ ɢʀᴏᴜᴘ:* ${String(ov).toUpperCase()} (override)\n`;
}

async function handleGroupOverride(sock, msg, modKey, modTitle, val, { reply, isOwner, prefix }) {
    const from = msg.key.remoteJid;
    const p = prefix || '.';
    if (!from || !from.endsWith('@g.us')) {
        return reply('⚠️ *Use this command inside a group!*');
    }

    const v = String(val || '').toLowerCase();
    const isAntiDestMod = modKey === 'antidelete' || modKey === 'antiedit';

    // Protect Owner/Sudo PM routing from non-owner group admins
    if (isAntiDestMod && ['sudo', 'dm', 'pm', 'both', 'custom'].includes(v) && !isOwner) {
        return reply('⚠️ *Only Bot Owner / Sudo can route alerts to DM / Sudo PM!*');
    }

    const allowed = await canConfigureGroup(sock, msg, isOwner);
    if (!allowed) return reply('⚠️ *Only Group Admins or Bot Owner can set group overrides!*');

    if (isAntiDestMod) {
        if (v === 'on') {
            cfg[modKey].chats[from] = 'chat';
            saveCfg();
            return reply(`✅ *${modTitle} (This Group):* *ON* → SAME GROUP`);
        }
        if (v === 'off') {
            if (cfg[modKey].allGroups) cfg[modKey].chats[from] = 'off';
            else delete cfg[modKey].chats[from];
            saveCfg();
            return reply(`✅ *${modTitle} (This Group):* *OFF*`);
        }
        if (['chat', 'group', 'gc', 'sudo', 'dm', 'pm', 'both', 'custom'].includes(v)) {
            const norm = normalizeDest(v);
            cfg[modKey].chats[from] = norm;
            saveCfg();
            return reply(`✅ *${modTitle} (This Group):* ON → *${destLabel(cfg[modKey], norm)}*`);
        }
        if (v === 'reset' || v === 'default' || v === 'global') {
            delete cfg[modKey].chats[from];
            saveCfg();
            return reply(`✅ *${modTitle} (This Group):* Reset to Global (${cfg[modKey].allGroups ? 'ON' : 'OFF'})`);
        }
        return reply(`⚠️ *Usage:* \`${p}${modKey} gc on | off | chat | sudo | dm | both | reset\``);
    }

    if (v === 'on' || v === 'off') {
        cfg[modKey].groups[from] = v;
        saveCfg();
        return reply(`✅ *${modTitle} (This Group):* *${v.toUpperCase()}*`);
    }
    if (v === 'reset' || v === 'default' || v === 'global') {
        delete cfg[modKey].groups[from];
        saveCfg();
        return reply(`✅ *${modTitle} (This Group):* Reset to Global (*${cfg[modKey].enabled ? 'ON' : 'OFF'}*)`);
    }
    return reply(`⚠️ *Usage:* \`${p}${modKey} gc on | off | reset\``);
}

// Autodl-style ON handler: `on` = THIS chat only! `on grps` / `on dms` / `on all` = global scopes!
function handleAntiOnCommand(sock, msg, modKey, title, args, { reply, prefix }) {
    const c = cfg[modKey];
    const p = prefix || '.';
    const from = msg.key.remoteJid || '';
    const isGroup = from.endsWith('@g.us');
    const a1 = (args[1] || '').toLowerCase().trim();
    const a2 = (args[2] || '').trim();
    const a2Low = a2.toLowerCase();
    const a3 = (args[3] || '').trim();
    const a3Low = a3.toLowerCase();

    // Helper for optional destination args (`sudo`, `dm`, `both`, `chat`, `custom`, `log here|<jid>`)
    const parseDestArg = (dStr, nextStr) => {
        const d = String(dStr || '').toLowerCase().trim();
        if (!d) return { ok: true, dest: '' };
        if (d === 'log') {
            const target = !nextStr || nextStr.toLowerCase() === 'here' ? from : nextStr;
            if (!target || !target.endsWith('@g.us')) {
                return { ok: false, err: `⚠️ *Provide a valid group JID or run inside a group!*\n_Ex: \`${p}${modKey} on ${a1 || 'grps'} log here\`_` };
            }
            c.customJid = target;
            return { ok: true, dest: 'custom' };
        }
        if (['chat', 'here', 'sudo', 'dm', 'pm', 'both', 'custom'].includes(d)) {
            return { ok: true, dest: normalizeDest(d) };
        }
        return { ok: false, err: `⚠️ *Unknown destination \`${dStr}\`!* Use: \`chat | sudo | dm | both | log here\`` };
    };

    // 1. ALL GROUPS: `.antiedit on grps [dest]`
    if (['grps', 'groups', 'allgrps', 'allgroups', 'allgrp'].includes(a1)) {
        const parsed = parseDestArg(a2, a3);
        if (!parsed.ok) return reply(parsed.err);

        c.allGroups = true;
        if (parsed.dest) c.grpsDest = parsed.dest;
        saveCfg();
        const effDest = c.grpsDest || c.dest || 'chat';
        return reply(
            `✅ *${title}: ON (ALL GROUPS)*\n` +
            `┃ *ꜱᴇɴᴅ ᴛᴏ:* ${destLabel(c, effDest)}\n` +
            (effDest === 'sudo' && getRawSudoCount() === 0
                ? `_No sudo users saved yet — sending to Owner PM for now._\n`
                : '') +
            `_Disable 1 group: \`${p}${modKey} off\` | Disable all groups: \`${p}${modKey} off grps\`_`
        );
    }

    // 2. ALL DMS: `.antiedit on dms [dest]`
    if (['dms', 'pms', 'alldms', 'alldm', 'allpms', 'allpm'].includes(a1)) {
        const parsed = parseDestArg(a2, a3);
        if (!parsed.ok) return reply(parsed.err);

        c.allDms = true;
        if (parsed.dest) c.dmsDest = parsed.dest;
        saveCfg();
        const effDest = c.dmsDest || c.dest || 'chat';
        return reply(
            `✅ *${title}: ON (ALL DMS)*\n` +
            `┃ *ꜱᴇɴᴅ ᴛᴏ:* ${destLabel(c, effDest)}\n` +
            `_Disable 1 DM: \`${p}${modKey} off\` | Disable all DMs: \`${p}${modKey} off dms\`_`
        );
    }

    // 3. ALL CHATS (Groups + DMs): `.antiedit on all [dest]`
    if (['all', 'global', 'everywhere'].includes(a1)) {
        const parsed = parseDestArg(a2, a3);
        if (!parsed.ok) return reply(parsed.err);

        c.allGroups = true;
        c.allDms = true;
        if (parsed.dest) {
            c.dest = parsed.dest;
            c.grpsDest = parsed.dest;
            c.dmsDest = parsed.dest;
        }
        saveCfg();
        return reply(
            `✅ *${title}: ON (ALL GROUPS + DMS)*\n` +
            `┃ *ꜱᴇɴᴅ ᴛᴏ:* ${destLabel(c, c.dest)}\n` +
            `_Turn off everything: \`${p}${modKey} off all\`_`
        );
    }

    // 4. LOG GROUP shortcut: `.antiedit on log here|<jid>` or `.antiedit on group here|<jid>`
    if (a1 === 'log' || (a1 === 'group' && a2)) {
        const target = !a2 || a2Low === 'here' ? from : a2;
        if (!target || !target.endsWith('@g.us')) {
            return reply(
                `⚠️ *Use inside a group or give a valid group JID!*\n` +
                `_Ex: \`${p}${modKey} on log here\` or \`${p}${modKey} on group 1203...@g.us\`_`
            );
        }
        c.customJid = target;
        c.dest = 'custom';
        if (target !== from) {
            c.chats[from] = 'custom';
        }
        saveCfg();
        return reply(
            `✅ *${title} LOG GROUP SET*\n` +
            `┃ *ɢʀᴏᴜᴘ:* \`${target}\`\n` +
            (target === from
                ? `_Now run \`${p}${modKey} on grps custom\` or \`${p}${modKey} on all custom\` to forward alerts here!_`
                : `┃ *ᴛʜɪꜱ ᴄʜᴀᴛ:* ON → LOG GROUP`)
        );
    }

    // 5. SINGLE CHAT ONLY (default): `.antiedit on` (or `on chat | here | group | sudo | dm | pm | both | custom`)
    if (!a1 || ['chat', 'here', 'group', 'gc', 'sudo', 'dm', 'pm', 'both', 'custom'].includes(a1)) {
        if (a1 === 'group' && !isGroup) {
            return reply(`⚠️ *For all groups use:* \`${p}${modKey} on grps\`\n_For a single group, run \`${p}${modKey} on\` inside that group._`);
        }

        const chosenDest = (!a1 || a1 === 'chat' || a1 === 'here' || a1 === 'group' || a1 === 'gc')
            ? 'chat'
            : normalizeDest(a1);

        c.chats[from] = chosenDest;
        saveCfg();

        const extra = [];
        if (chosenDest === 'sudo' && getRawSudoCount() === 0) {
            extra.push(`_No sudo users saved yet — sending to Owner PM for now._`);
        } else if (chosenDest === 'custom' && !c.customJid) {
            extra.push(`_Set log group via \`${p}${modKey} log here\`_`);
        }
        extra.push(`_All groups: \`${p}${modKey} on grps\` | All DMs: \`${p}${modKey} on dms\`_`);

        return reply(
            `✅ *${title}: ON (THIS ${isGroup ? 'GROUP' : 'DM'} ONLY)*\n` +
            `┃ *ꜱᴇɴᴅ ᴛᴏ:* ${destLabel(c, chosenDest)}\n` +
            extra.join('\n')
        );
    }

    return reply(
        `⚠️ *Choose where to enable ${title}:*\n` +
        `• \`${p}${modKey} on\` — This chat only\n` +
        `• \`${p}${modKey} on sudo\` — This chat → Owner + Sudo PM\n` +
        `• \`${p}${modKey} on dm\` — This chat → Owner DM\n` +
        `• \`${p}${modKey} on both\` — This chat + Owner PM\n` +
        `• \`${p}${modKey} on grps [dest]\` — ALL groups\n` +
        `• \`${p}${modKey} on dms [dest]\` — ALL DMs\n` +
        `• \`${p}${modKey} on all [dest]\` — ALL groups + DMs`
    );
}

function handleAntiOffCommand(msg, modKey, title, args, { reply, prefix }) {
    const c = cfg[modKey];
    const p = prefix || '.';
    const from = msg.key.remoteJid || '';
    const isGroup = from.endsWith('@g.us');
    const a1 = (args[1] || '').toLowerCase().trim();

    if (['all', 'global', 'everywhere'].includes(a1)) {
        c.allGroups = false;
        c.allDms = false;
        c.chats = {};
        saveCfg();
        return reply(`✅ *${title}: OFF EVERYWHERE ❌* (All groups, DMs & saved chats cleared)`);
    }

    if (['grps', 'groups', 'allgrps', 'allgroups', 'allgrp'].includes(a1)) {
        c.allGroups = false;
        for (const k of Object.keys(c.chats)) {
            if (k.endsWith('@g.us')) delete c.chats[k];
        }
        saveCfg();
        return reply(`✅ *${title}: OFF FOR ALL GROUPS ❌*`);
    }

    if (['dms', 'pms', 'alldms', 'alldm', 'allpms', 'allpm'].includes(a1)) {
        c.allDms = false;
        for (const k of Object.keys(c.chats)) {
            if (!k.endsWith('@g.us')) delete c.chats[k];
        }
        saveCfg();
        return reply(`✅ *${title}: OFF FOR ALL DMS ❌*`);
    }

    // Default: turn OFF ONLY this chat!
    if (isGroup ? c.allGroups : c.allDms) {
        c.chats[from] = 'off';
    } else {
        delete c.chats[from];
    }
    saveCfg();
    return reply(
        `✅ *${title}: OFF (THIS ${isGroup ? 'GROUP' : 'DM'} ONLY) ❌*\n` +
        `_Off everywhere: \`${p}${modKey} off all\`_`
    );
}

function formatAntiList(modCfg, title, p, modKey) {
    const entries = Object.entries(modCfg.chats || {});
    const shown = entries.slice(0, 15).map(([jid, st], i) =>
        `*${i + 1}.* \`${jid}\` → ${String(st).toUpperCase()}`
    );
    const extra = entries.length > 15 ? `\n_...and ${entries.length - 15} more_` : '';

    return (
        `╭━━〔 *📋 ${title} LIST* 〕━━╮\n` +
        `┃ *ᴀʟʟ ɢʀᴏᴜᴘꜱ:* ${modCfg.allGroups ? `ON (${destLabel(modCfg, modCfg.grpsDest || modCfg.dest)})` : 'OFF'}\n` +
        `┃ *ᴀʟʟ ᴅᴍꜱ:* ${modCfg.allDms ? `ON (${destLabel(modCfg, modCfg.dmsDest || modCfg.dest)})` : 'OFF'}\n` +
        `┃ *ʟᴏɢ ɢʀᴏᴜᴘ:* ${modCfg.customJid || '(none)'}\n` +
        `╰━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
        `*◈ ɪɴᴅɪᴠɪᴅᴜᴀʟ ᴄʜᴀᴛꜱ (${entries.length}):*\n` +
        `${shown.length ? shown.join('\n') + extra : '_None_'}\n\n` +
        `_Tip: \`${p}${modKey} off all\` clears everything._`
    );
}

// ==========================================
// 📦 EXPORTED COMMAND MODULES
// ==========================================
module.exports = [
    // 1. MASTER HUB (.antigroup)
    {
        command: 'antigroup',
        aliases: ['antihub', 'autoset', 'agcfg'],
        category: 'owner',
        init: ensureSocketListeners,
        watch: masterWatch,

        async execute(sock, msg, args, { reply, isOwner, prefix }) {
            if (!isOwner) return reply('⚠️ *Only Owner / Sudo can access AntiGroup settings!*');
            ensureSocketListeners(sock);
            const p = prefix || '.';
            const sub = (args[0] || '').toLowerCase();
            const arg1 = (args[1] || '').toLowerCase();

            if (sub === 'all' && (arg1 === 'on' || arg1 === 'off')) {
                const flag = arg1 === 'on';
                for (const k of ['antidelete', 'antiedit']) {
                    cfg[k].allGroups = flag;
                    cfg[k].allDms = flag;
                    if (!flag) cfg[k].chats = {};
                }
                for (const k of ['autoreact', 'autotyping', 'autovoice']) {
                    cfg[k].enabled = flag;
                }
                saveCfg();
                return reply(`✅ *All 5 Anti/Auto modules turned ${flag ? 'ON (EVERYWHERE) ✅' : 'OFF (EVERYWHERE) ❌'}!*`);
            }

            if (sub === 'clearcache') {
                const count = clearAllMsgCache();
                processedEvents.clear();
                return reply(`🧹 *Cleared ${count} cached messages from RAM!*`);
            }

            if (sub === 'resetall') {
                cfg = normalizeCfg(DEFAULT_CFG);
                saveCfg();
                clearAllMsgCache();
                return reply('✅ *All AntiGroup & Auto settings reset to defaults!*');
            }

            if (sub === 'help') {
                return reply(
                    `╭━━〔 *🛠️ ᴀɴᴛɪɢʀᴏᴜᴘ ʜᴇʟᴘ* 〕━━╮\n` +
                    `┃  Master Hub for Anti & Auto Features\n` +
                    `╰━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
                    `• \`${p}antidelete help\` — Per-chat / grps / dms recovery\n` +
                    `• \`${p}antiedit help\`   — Per-chat / grps / dms edit track\n` +
                    `• \`${p}autoreact help\`  — Emoji & keyword reactions\n` +
                    `• \`${p}autotyping help\` — Typing / Recording presence\n` +
                    `• \`${p}autovoice help\`  — Auto voice-note replies\n\n` +
                    `*◈ ᴍᴀꜱᴛᴇʀ:*\n` +
                    `• \`${p}antigroup all on\` / \`off\`\n` +
                    `• \`${p}antigroup clearcache\` — Free RAM\n` +
                    `• \`${p}antigroup resetall\` — Reset everything`
                );
            }

            const s = (b) => (b ? 'ON ✅' : 'OFF ❌');
            return reply(
                `╭━━〔 *🛡️ ɴᴏʀᴀ ᴀɴᴛɪɢʀᴏᴜᴘ ʜᴜʙ* 〕━━╮\n` +
                `┃ *ᴀɴᴛɪ-ᴅᴇʟᴇᴛᴇ:* ${formatActiveSummary(cfg.antidelete)}\n` +
                `┃ *ᴀɴᴛɪ-ᴇᴅɪᴛ:*   ${formatActiveSummary(cfg.antiedit)}\n` +
                `┃ *ᴀᴜᴛᴏ-ʀᴇᴀᴄᴛ:*  ${s(cfg.autoreact.enabled)} (${cfg.autoreact.mode}/${cfg.autoreact.trigger})\n` +
                `┃ *ᴀᴜᴛᴏ-ᴛʏᴘɪɴɢ:* ${s(cfg.autotyping.enabled)} (${cfg.autotyping.mode}/${cfg.autotyping.trigger})\n` +
                `┃ *ᴀᴜᴛᴏ-ᴠᴏɪᴄᴇ:*  ${s(cfg.autovoice.enabled)} (${Object.keys(cfg.autovoice.triggers).length} kw)\n` +
                `┃ *ᴄᴀᴄʜᴇ ʀᴀᴍ:*   ${msgCache.size}/${cfg.antidelete.maxCache} msgs\n` +
                `╰━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
                `_Open any menu: \`${p}antidelete\`, \`${p}antiedit\`, \`${p}autoreact\`, \`${p}autotyping\`, \`${p}autovoice\`_\n` +
                `_Full guide: \`${p}antigroup help\`_`
            );
        }
    },

    // 2. ANTI-DELETE (.antidelete)
    {
        command: 'antidelete',
        aliases: ['antidel', 'adel'],
        category: 'owner',

        async execute(sock, msg, args, ctx) {
            const { reply, isOwner, prefix } = ctx;
            const p = prefix || '.';
            const from = msg.key.remoteJid;
            const sub = (args[0] || '').toLowerCase();
            const val = (args[1] || '').trim();
            const valLow = val.toLowerCase();

            if (sub === 'gc' || sub === 'group') {
                return handleGroupOverride(sock, msg, 'antidelete', 'ANTI-DELETE', valLow, ctx);
            }

            if (!isOwner) return reply('⚠️ *Only Owner / Sudo can configure Anti-Delete!*');
            const c = cfg.antidelete;

            if (sub === 'on') return handleAntiOnCommand(sock, msg, 'antidelete', 'ᴀɴᴛɪ-ᴅᴇʟᴇᴛᴇ', args, ctx);
            if (sub === 'off') return handleAntiOffCommand(msg, 'antidelete', 'ᴀɴᴛɪ-ᴅᴇʟᴇᴛᴇ', args, ctx);
            if (sub === 'list') return reply(formatAntiList(c, 'ANTI-DELETE', p, 'antidelete'));

            if (sub === 'dest' && ['chat', 'group', 'gc', 'sudo', 'dm', 'pm', 'both', 'custom'].includes(valLow)) {
                c.dest = normalizeDest(valLow);
                saveCfg();
                return reply(`✅ *ᴅᴇꜰᴀᴜʟᴛ ᴅᴇꜱᴛ:* *${destLabel(c)}*`);
            }
            if (sub === 'log') {
                const target = valLow === 'here' ? from : val;
                if (!target || !target.includes('@')) {
                    return reply(`⚠️ *Usage:* \`${p}antidelete log here\` or \`${p}antidelete log 1203...@g.us\``);
                }
                c.customJid = target;
                c.dest = 'custom';
                saveCfg();
                return reply(`✅ *ᴀɴᴛɪ-ᴅᴇʟᴇᴛᴇ ʟᴏɢ ᴄʜᴀᴛ:* \`${target}\``);
            }
            if (sub === 'media' && (valLow === 'on' || valLow === 'off')) {
                c.media = valLow === 'on';
                saveCfg();
                return reply(`✅ *ᴍᴇᴅɪᴀ ʀᴇᴄᴏᴠᴇʀʏ:* *${c.media ? 'ON ✅' : 'OFF ❌'}*`);
            }
            if (sub === 'viewonce' && (valLow === 'on' || valLow === 'off')) {
                c.viewOnce = valLow === 'on';
                saveCfg();
                return reply(`✅ *ᴠɪᴇᴡ-ᴏɴᴄᴇ ʀᴇᴄᴏᴠᴇʀʏ:* *${c.viewOnce ? 'ON ✅' : 'OFF ❌'}*`);
            }
            if (sub === 'ignoreowner' && (valLow === 'on' || valLow === 'off')) {
                c.ignoreOwner = valLow === 'on';
                saveCfg();
                return reply(`✅ *ɪɢɴᴏʀᴇ ᴏᴡɴᴇʀ/ꜱᴜᴅᴏ:* *${c.ignoreOwner ? 'ON ✅' : 'OFF ❌'}*`);
            }
            if (sub === 'ignoreself' && (valLow === 'on' || valLow === 'off')) {
                c.ignoreSelf = valLow === 'on';
                saveCfg();
                return reply(`✅ *ɪɢɴᴏʀᴇ ʙᴏᴛ ꜱᴇʟꜰ:* *${c.ignoreSelf ? 'ON ✅' : 'OFF ❌'}*`);
            }
            if (sub === 'logs' && (valLow === 'on' || valLow === 'off')) {
                c.debug = valLow === 'on';
                saveCfg();
                return reply(`✅ *ᴄᴏɴꜱᴏʟᴇ ʟᴏɢꜱ:* *${c.debug ? 'ON ✅' : 'OFF ❌'}*`);
            }
            if (sub === 'cache') {
                c.maxCache = clampInt(val, 50, 500, 250);
                pruneMsgCache();
                saveCfg();
                return reply(`✅ *ᴍᴀx ᴄᴀᴄʜᴇ:* *${c.maxCache} messages*`);
            }
            if (sub === 'clearcache') {
                const n = clearAllMsgCache();
                return reply(`🧹 *Cleared ${n} cached messages!*`);
            }
            if (sub === 'reset') {
                cfg.antidelete = normalizeAntiSection(DEFAULT_CFG.antidelete, DEFAULT_CFG.antidelete);
                saveCfg();
                return reply('✅ *ᴀɴᴛɪ-ᴅᴇʟᴇᴛᴇ ʀᴇꜱᴇᴛ ᴛᴏ ᴅᴇꜰᴀᴜʟᴛ!*');
            }
            if (sub === 'help') {
                return reply(
                    `╭━━〔 *🗑️ ᴀɴᴛɪ-ᴅᴇʟᴇᴛᴇ ʜᴇʟᴘ* 〕━━╮\n` +
                    `• \`${p}antidelete on\` — This chat ONLY\n` +
                    `• \`${p}antidelete on sudo\` — This chat → Owner + Sudo PM\n` +
                    `• \`${p}antidelete on dm\` — This chat → Owner DM\n` +
                    `• \`${p}antidelete on both\` — This chat + Owner PM\n` +
                    `• \`${p}antidelete on grps [dest]\` — ALL groups\n` +
                    `• \`${p}antidelete on dms [dest]\` — ALL DMs\n` +
                    `• \`${p}antidelete on all [dest]\` — ALL groups + DMs\n` +
                    `• \`${p}antidelete off\` — This chat off\n` +
                    `• \`${p}antidelete off grps | dms | all\`\n` +
                    `• \`${p}antidelete list\` — View active chats\n` +
                    `• \`${p}antidelete log here\` _(set log group)_\n` +
                    `• \`${p}antidelete media on | off\`\n` +
                    `• \`${p}antidelete viewonce on | off\`\n` +
                    `• \`${p}antidelete ignoreowner on | off\`\n` +
                    `• \`${p}antidelete ignoreself on | off\`\n` +
                    `• \`${p}antidelete logs on | off\`\n` +
                    `• \`${p}antidelete cache 250\` / \`clearcache\` / \`reset\`\n` +
                    `╰━━━━━━━━━━━━━━━━━━━━━━╯`
                );
            }

            return reply(
                `╭━━〔 *🗑️ ᴀɴᴛɪ-ᴅᴇʟᴇᴛᴇ* 〕━━╮\n` +
                `┃ *ɢʟᴏʙᴀʟ:* ${formatActiveSummary(c)}\n` +
                chatStatusLine(c, from) +
                `┃ *ᴅᴇꜰ ᴅᴇꜱᴛ:* ${destLabel(c)} | *ʟᴏɢ:* ${c.customJid || '(none)'}\n` +
                `┃ *ᴍᴇᴅɪᴀ:* ${c.media ? 'ON' : 'OFF'} | *ᴠɪᴇᴡ-ᴏɴᴄᴇ:* ${c.viewOnce ? 'ON' : 'OFF'}\n` +
                `┃ *ɪɢɴᴏʀᴇ:* Owner=${c.ignoreOwner ? 'ON' : 'OFF'} • Self=${c.ignoreSelf ? 'ON' : 'OFF'}\n` +
                `┃ *ᴄᴀᴄʜᴇ:* ${msgCache.size}/${c.maxCache} | *ʟᴏɢꜱ:* ${c.debug ? 'ON' : 'OFF'}\n` +
                `╰━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
                `_All commands: \`${p}antidelete help\` | List: \`${p}antidelete list\`_`
            );
        }
    },

    // 3. ANTI-EDIT (.antiedit)
    {
        command: 'antiedit',
        aliases: ['antied', 'aedit'],
        category: 'owner',

        async execute(sock, msg, args, ctx) {
            const { reply, isOwner, prefix } = ctx;
            const p = prefix || '.';
            const from = msg.key.remoteJid;
            const sub = (args[0] || '').toLowerCase();
            const val = (args[1] || '').trim();
            const valLow = val.toLowerCase();

            if (sub === 'gc' || sub === 'group') {
                return handleGroupOverride(sock, msg, 'antiedit', 'ANTI-EDIT', valLow, ctx);
            }

            if (!isOwner) return reply('⚠️ *Only Owner / Sudo can configure Anti-Edit!*');
            const c = cfg.antiedit;

            if (sub === 'on') return handleAntiOnCommand(sock, msg, 'antiedit', 'ᴀɴᴛɪ-ᴇᴅɪᴛ', args, ctx);
            if (sub === 'off') return handleAntiOffCommand(msg, 'antiedit', 'ᴀɴᴛɪ-ᴇᴅɪᴛ', args, ctx);
            if (sub === 'list') return reply(formatAntiList(c, 'ANTI-EDIT', p, 'antiedit'));

            if (sub === 'dest' && ['chat', 'group', 'gc', 'sudo', 'dm', 'pm', 'both', 'custom'].includes(valLow)) {
                c.dest = normalizeDest(valLow);
                saveCfg();
                return reply(`✅ *ᴅᴇꜰᴀᴜʟᴛ ᴅᴇꜱᴛ:* *${destLabel(c)}*`);
            }
            if (sub === 'log') {
                const target = valLow === 'here' ? from : val;
                if (!target || !target.includes('@')) {
                    return reply(`⚠️ *Usage:* \`${p}antiedit log here\` or \`${p}antiedit log 1203...@g.us\``);
                }
                c.customJid = target;
                c.dest = 'custom';
                saveCfg();
                return reply(`✅ *ᴀɴᴛɪ-ᴇᴅɪᴛ ʟᴏɢ ᴄʜᴀᴛ:* \`${target}\``);
            }
            if (sub === 'ignoreowner' && (valLow === 'on' || valLow === 'off')) {
                c.ignoreOwner = valLow === 'on';
                saveCfg();
                return reply(`✅ *ɪɢɴᴏʀᴇ ᴏᴡɴᴇʀ/ꜱᴜᴅᴏ:* *${c.ignoreOwner ? 'ON ✅' : 'OFF ❌'}*`);
            }
            if (sub === 'ignoreself' && (valLow === 'on' || valLow === 'off')) {
                c.ignoreSelf = valLow === 'on';
                saveCfg();
                return reply(`✅ *ɪɢɴᴏʀᴇ ʙᴏᴛ ꜱᴇʟꜰ:* *${c.ignoreSelf ? 'ON ✅' : 'OFF ❌'}*`);
            }
            if (sub === 'logs' && (valLow === 'on' || valLow === 'off')) {
                c.debug = valLow === 'on';
                saveCfg();
                return reply(`✅ *ᴄᴏɴꜱᴏʟᴇ ʟᴏɢꜱ:* *${c.debug ? 'ON ✅' : 'OFF ❌'}*`);
            }
            if (sub === 'reset') {
                cfg.antiedit = normalizeAntiSection(DEFAULT_CFG.antiedit, DEFAULT_CFG.antiedit);
                saveCfg();
                return reply('✅ *ᴀɴᴛɪ-ᴇᴅɪᴛ ʀᴇꜱᴇᴛ ᴛᴏ ᴅᴇꜰᴀᴜʟᴛ!*');
            }
            if (sub === 'help') {
                return reply(
                    `╭━━〔 *✏️ ᴀɴᴛɪ-ᴇᴅɪᴛ ʜᴇʟᴘ* 〕━━╮\n` +
                    `• \`${p}antiedit on\` — This chat ONLY\n` +
                    `• \`${p}antiedit on sudo\` — This chat → Owner + Sudo PM\n` +
                    `• \`${p}antiedit on dm\` — This chat → Owner DM\n` +
                    `• \`${p}antiedit on both\` — This chat + Owner PM\n` +
                    `• \`${p}antiedit on grps [dest]\` — ALL groups\n` +
                    `• \`${p}antiedit on dms [dest]\` — ALL DMs\n` +
                    `• \`${p}antiedit on all [dest]\` — ALL groups + DMs\n` +
                    `• \`${p}antiedit off\` — This chat off\n` +
                    `• \`${p}antiedit off grps | dms | all\`\n` +
                    `• \`${p}antiedit list\` — View active chats\n` +
                    `• \`${p}antiedit log here\` _(set log group)_\n` +
                    `• \`${p}antiedit ignoreowner on | off\`\n` +
                    `• \`${p}antiedit ignoreself on | off\`\n` +
                    `• \`${p}antiedit logs on | off\`\n` +
                    `• \`${p}antiedit reset\`\n` +
                    `╰━━━━━━━━━━━━━━━━━━━━━━╯`
                );
            }

            return reply(
                `╭━━〔 *✏️ ᴀɴᴛɪ-ᴇᴅɪᴛ* 〕━━╮\n` +
                `┃ *ɢʟᴏʙᴀʟ:* ${formatActiveSummary(c)}\n` +
                chatStatusLine(c, from) +
                `┃ *ᴅᴇꜰ ᴅᴇꜱᴛ:* ${destLabel(c)} | *ʟᴏɢ:* ${c.customJid || '(none)'}\n` +
                `┃ *ɪɢɴᴏʀᴇ:* Owner=${c.ignoreOwner ? 'ON' : 'OFF'} • Self=${c.ignoreSelf ? 'ON' : 'OFF'}\n` +
                `┃ *ʟᴏɢꜱ:* ${c.debug ? 'ON' : 'OFF'}\n` +
                `╰━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
                `_All commands: \`${p}antiedit help\` | List: \`${p}antiedit list\`_`
            );
        }
    },

    // 4. AUTO-REACT (.autoreact)
    {
        command: 'autoreact',
        aliases: ['areact', 'autorea'],
        category: 'owner',

        async execute(sock, msg, args, ctx) {
            const { reply, isOwner, prefix } = ctx;
            const p = prefix || '.';
            const from = msg.key.remoteJid;
            const sub = (args[0] || '').toLowerCase();
            const val = (args[1] || '').trim();
            const valLow = val.toLowerCase();

            if (sub === 'gc' || sub === 'group') {
                return handleGroupOverride(sock, msg, 'autoreact', 'AUTO-REACT', valLow, ctx);
            }

            if (!isOwner) return reply('⚠️ *Only Owner / Sudo can configure Auto-React!*');
            const c = cfg.autoreact;

            if (sub === 'on' || sub === 'off') {
                c.enabled = sub === 'on';
                saveCfg();
                return reply(`✅ *ᴀᴜᴛᴏ-ʀᴇᴀᴄᴛ:* *${c.enabled ? 'ON ✅' : 'OFF ❌'}*`);
            }
            if (sub === 'scope' && ['all', 'group', 'dm'].includes(valLow)) {
                c.scope = valLow;
                saveCfg();
                return reply(`✅ *ᴀᴜᴛᴏ-ʀᴇᴀᴄᴛ ꜱᴄᴏᴘᴇ:* *${valLow.toUpperCase()}*`);
            }
            if (sub === 'trigger' && ['all', 'cmd', 'keyword', 'both'].includes(valLow)) {
                c.trigger = valLow;
                saveCfg();
                return reply(`✅ *ᴀᴜᴛᴏ-ʀᴇᴀᴄᴛ ᴛʀɪɢɢᴇʀ:* *${valLow.toUpperCase()}*`);
            }
            if (sub === 'mode' && ['random', 'fixed', 'seq'].includes(valLow)) {
                c.mode = valLow;
                saveCfg();
                return reply(`✅ *ᴀᴜᴛᴏ-ʀᴇᴀᴄᴛ ᴍᴏᴅᴇ:* *${valLow.toUpperCase()}*`);
            }
            if (sub === 'set' && val) {
                c.emoji = val;
                c.mode = 'fixed';
                saveCfg();
                return reply(`✅ *ꜰɪxᴇᴅ ᴇᴍᴏᴊɪ ꜱᴇᴛ:* ${val} (Mode: FIXED)`);
            }
            if (sub === 'add') {
                const raw = args.slice(1).join(' ').trim();
                const list = raw.split(/[\s,]+/).filter(Boolean);
                if (!list.length) return reply(`⚠️ *Ex:* \`${p}autoreact add ❤️ 🔥 😂\``);
                c.emojis = [...new Set([...c.emojis, ...list])];
                saveCfg();
                return reply(`✅ *Added!* Pool (${c.emojis.length}): ${c.emojis.join(' ')}`);
            }
            if (sub === 'del' && val) {
                const idx = parseInt(val, 10) - 1;
                if (!Number.isNaN(idx) && idx >= 0 && idx < c.emojis.length && String(idx + 1) === val) {
                    const rm = c.emojis.splice(idx, 1)[0];
                    saveCfg();
                    return reply(`🗑️ *Removed:* ${rm}`);
                }
                const pos = c.emojis.indexOf(val);
                if (pos === -1) return reply('⚠️ *Emoji not found in pool!*');
                c.emojis.splice(pos, 1);
                saveCfg();
                return reply(`🗑️ *Removed:* ${val}`);
            }
            if (sub === 'list') {
                const kws = Object.entries(c.keywords || {}).map(([w, e]) => `• \`${w}\` → ${e}`).join('\n') || '_None_';
                return reply(
                    `*◈ ᴇᴍᴏᴊɪ ᴘᴏᴏʟ (${c.emojis.length}):*\n${c.emojis.join(' ') || '_Empty_'}\n\n` +
                    `*◈ ᴋᴇʏᴡᴏʀᴅ ʀᴇᴀᴄᴛꜱ:*\n${kws}`
                );
            }
            if (sub === 'clear') {
                c.emojis = [];
                saveCfg();
                return reply('🗑️ *Emoji pool cleared!*');
            }
            if (sub === 'kw') {
                const action = valLow;
                if (action === 'add' && args.length >= 4) {
                    const emoji = args[args.length - 1];
                    const word = args.slice(2, -1).join(' ').toLowerCase().trim();
                    if (!word) return reply(`⚠️ *Ex:* \`${p}autoreact kw add hi 👋\``);
                    c.keywords[word] = emoji;
                    saveCfg();
                    return reply(`✅ *Keyword React Added:* \`${word}\` → ${emoji}`);
                }
                if (action === 'del' && args[2]) {
                    const word = args.slice(2).join(' ').toLowerCase().trim();
                    if (!c.keywords[word]) return reply('⚠️ *Keyword not found!*');
                    delete c.keywords[word];
                    saveCfg();
                    return reply(`🗑️ *Removed keyword:* \`${word}\``);
                }
                if (action === 'list') {
                    const kws = Object.entries(c.keywords || {}).map(([w, e]) => `• \`${w}\` → ${e}`).join('\n') || '_None_';
                    return reply(`*◈ ᴋᴇʏᴡᴏʀᴅ ʀᴇᴀᴄᴛꜱ:*\n${kws}`);
                }
                if (action === 'clear') {
                    c.keywords = {};
                    saveCfg();
                    return reply('🗑️ *All keyword reacts cleared!*');
                }
                return reply(
                    `⚠️ *Usage:*\n` +
                    `• \`${p}autoreact kw add hi 👋\`\n` +
                    `• \`${p}autoreact kw del hi\`\n` +
                    `• \`${p}autoreact kw list\` / \`clear\``
                );
            }
            if (sub === 'delay') {
                c.delayMs = clampInt(val, 0, 5000, 400);
                saveCfg();
                return reply(`✅ *ʀᴇᴀᴄᴛ ᴅᴇʟᴀʏ:* *${c.delayMs} ms*`);
            }
            if (sub === 'cooldown') {
                c.cooldownMs = clampInt(val, 500, 60000, 2000);
                saveCfg();
                return reply(`✅ *ʀᴇᴀᴄᴛ ᴄᴏᴏʟᴅᴏᴡɴ:* *${c.cooldownMs} ms*`);
            }
            if (sub === 'chance') {
                c.chance = clampInt(val, 1, 100, 100);
                saveCfg();
                return reply(`✅ *ʀᴇᴀᴄᴛ ᴄʜᴀɴᴄᴇ:* *${c.chance}%*`);
            }
            if (sub === 'ignoreowner' && (valLow === 'on' || valLow === 'off')) {
                c.ignoreOwner = valLow === 'on';
                saveCfg();
                return reply(`✅ *ɪɢɴᴏʀᴇ ᴏᴡɴᴇʀ/ꜱᴜᴅᴏ:* *${c.ignoreOwner ? 'ON ✅' : 'OFF ❌'}*`);
            }
            if (sub === 'inprivate' && (valLow === 'on' || valLow === 'off')) {
                c.inPrivate = valLow === 'on';
                saveCfg();
                return reply(`✅ *ʀᴜɴ ɪɴ ᴘʀɪᴠᴀᴛᴇ ᴍᴏᴅᴇ:* *${c.inPrivate ? 'ON ✅' : 'OFF ❌'}*`);
            }
            if (sub === 'reset') {
                cfg.autoreact = normalizeCfg({ autoreact: DEFAULT_CFG.autoreact }).autoreact;
                saveCfg();
                return reply('✅ *ᴀᴜᴛᴏ-ʀᴇᴀᴄᴛ ʀᴇꜱᴇᴛ ᴛᴏ ᴅᴇꜰᴀᴜʟᴛ!*');
            }
            if (sub === 'help') {
                return reply(
                    `╭━━〔 *😍 ᴀᴜᴛᴏ-ʀᴇᴀᴄᴛ ʜᴇʟᴘ* 〕━━╮\n` +
                    `• \`${p}autoreact on\` / \`off\`\n` +
                    `• \`${p}autoreact scope all | group | dm\`\n` +
                    `• \`${p}autoreact trigger all | cmd | keyword | both\`\n` +
                    `• \`${p}autoreact mode random | fixed | seq\`\n` +
                    `• \`${p}autoreact set 🔥\` _(fixed emoji)_\n` +
                    `• \`${p}autoreact add ❤️ 😂 👍\` / \`del\` / \`list\`\n` +
                    `• \`${p}autoreact kw add hi 👋\` / \`del hi\` / \`list\`\n` +
                    `• \`${p}autoreact delay 400\` _(0-5000 ms)_\n` +
                    `• \`${p}autoreact cooldown 2000\` _(500-60000 ms)_\n` +
                    `• \`${p}autoreact chance 100\` _(1-100%)_\n` +
                    `• \`${p}autoreact ignoreowner on | off\`\n` +
                    `• \`${p}autoreact inprivate on | off\`\n` +
                    `• \`${p}autoreact gc on | off | reset\`\n` +
                    `• \`${p}autoreact clear\` / \`reset\`\n` +
                    `╰━━━━━━━━━━━━━━━━━━━━━━╯`
                );
            }

            return reply(
                `╭━━〔 *😍 ᴀᴜᴛᴏ-ʀᴇᴀᴄᴛ* 〕━━╮\n` +
                `┃ *ꜱᴛᴀᴛᴜꜱ:* ${c.enabled ? 'ON ✅' : 'OFF ❌'}\n` +
                groupStatusLine(c, from) +
                `┃ *ꜱᴄᴏᴘᴇ:* ${c.scope.toUpperCase()} | *ᴛʀɪɢɢᴇʀ:* ${c.trigger.toUpperCase()}\n` +
                `┃ *ᴍᴏᴅᴇ:* ${c.mode.toUpperCase()} | *ꜰɪxᴇᴅ:* ${c.emoji}\n` +
                `┃ *ᴘᴏᴏʟ:* ${c.emojis.length} | *ᴋᴡ:* ${Object.keys(c.keywords).length}\n` +
                `┃ *ᴅᴇʟᴀʏ:* ${c.delayMs}ms | *ᴄᴅ:* ${c.cooldownMs}ms | *%:* ${c.chance}\n` +
                `┃ *ɪɢɴᴏʀᴇ ᴏᴡɴᴇʀ:* ${c.ignoreOwner ? 'ON' : 'OFF'} | *ᴘʀɪᴠ:* ${c.inPrivate ? 'ON' : 'OFF'}\n` +
                `╰━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
                `_All commands: \`${p}autoreact help\`_`
            );
        }
    },

    // 5. AUTO-TYPING / RECORDING (.autotyping)
    {
        command: 'autotyping',
        aliases: ['autotype', 'atyping', 'autopresence'],
        category: 'owner',

        async execute(sock, msg, args, ctx) {
            const { reply, isOwner, prefix } = ctx;
            const p = prefix || '.';
            const from = msg.key.remoteJid;
            const sub = (args[0] || '').toLowerCase();
            const val = (args[1] || '').trim();
            const valLow = val.toLowerCase();

            if (sub === 'gc' || sub === 'group') {
                return handleGroupOverride(sock, msg, 'autotyping', 'AUTO-TYPING', valLow, ctx);
            }

            if (!isOwner) return reply('⚠️ *Only Owner / Sudo can configure Auto-Typing!*');
            const c = cfg.autotyping;

            if (sub === 'on' || sub === 'off') {
                c.enabled = sub === 'on';
                if (!c.enabled) clearTypingTimers(from);
                saveCfg();
                return reply(`✅ *ᴀᴜᴛᴏ-ᴛʏᴘɪɴɢ:* *${c.enabled ? 'ON ✅' : 'OFF ❌'}*`);
            }
            if (sub === 'scope' && ['all', 'group', 'dm'].includes(valLow)) {
                c.scope = valLow;
                saveCfg();
                return reply(`✅ *ᴀᴜᴛᴏ-ᴛʏᴘɪɴɢ ꜱᴄᴏᴘᴇ:* *${valLow.toUpperCase()}*`);
            }
            if (sub === 'mode' && ['typing', 'recording', 'both', 'random'].includes(valLow)) {
                c.mode = valLow;
                saveCfg();
                return reply(`✅ *ᴘʀᴇꜱᴇɴᴄᴇ ᴍᴏᴅᴇ:* *${valLow.toUpperCase()}*`);
            }
            if (sub === 'trigger' && ['all', 'cmd'].includes(valLow)) {
                c.trigger = valLow;
                saveCfg();
                return reply(`✅ *ᴛʀɪɢɢᴇʀ:* *${valLow.toUpperCase()}*`);
            }
            if (sub === 'time' || sub === 'duration') {
                const sec = clampInt(val, 1, 15, 3);
                c.durationMs = sec * 1000;
                saveCfg();
                return reply(`✅ *ᴅᴜʀᴀᴛɪᴏɴ:* *${sec}s*`);
            }
            if (sub === 'cooldown') {
                const sec = clampInt(val, 1, 60, 4);
                c.cooldownMs = sec * 1000;
                saveCfg();
                return reply(`✅ *ᴄᴏᴏʟᴅᴏᴡɴ:* *${sec}s*`);
            }
            if (sub === 'ignoreowner' && (valLow === 'on' || valLow === 'off')) {
                c.ignoreOwner = valLow === 'on';
                saveCfg();
                return reply(`✅ *ɪɢɴᴏʀᴇ ᴏᴡɴᴇʀ/ꜱᴜᴅᴏ:* *${c.ignoreOwner ? 'ON ✅' : 'OFF ❌'}*`);
            }
            if (sub === 'inprivate' && (valLow === 'on' || valLow === 'off')) {
                c.inPrivate = valLow === 'on';
                saveCfg();
                return reply(`✅ *ʀᴜɴ ɪɴ ᴘʀɪᴠᴀᴛᴇ ᴍᴏᴅᴇ:* *${c.inPrivate ? 'ON ✅' : 'OFF ❌'}*`);
            }
            if (sub === 'reset') {
                cfg.autotyping = normalizeCfg({ autotyping: DEFAULT_CFG.autotyping }).autotyping;
                saveCfg();
                return reply('✅ *ᴀᴜᴛᴏ-ᴛʏᴘɪɴɢ ʀᴇꜱᴇᴛ ᴛᴏ ᴅᴇꜰᴀᴜʟᴛ!*');
            }
            if (sub === 'help') {
                return reply(
                    `╭━━〔 *⌨️ ᴀᴜᴛᴏ-ᴛʏᴘɪɴɢ ʜᴇʟᴘ* 〕━━╮\n` +
                    `• \`${p}autotyping on\` / \`off\`\n` +
                    `• \`${p}autotyping scope all | group | dm\`\n` +
                    `• \`${p}autotyping mode typing | recording | both | random\`\n` +
                    `• \`${p}autotyping trigger all | cmd\`\n` +
                    `• \`${p}autotyping time 3\` _(1-15 sec)_\n` +
                    `• \`${p}autotyping cooldown 4\` _(1-60 sec)_\n` +
                    `• \`${p}autotyping ignoreowner on | off\`\n` +
                    `• \`${p}autotyping inprivate on | off\`\n` +
                    `• \`${p}autotyping gc on | off | reset\`\n` +
                    `• \`${p}autotyping reset\`\n` +
                    `╰━━━━━━━━━━━━━━━━━━━━━━╯`
                );
            }

            return reply(
                `╭━━〔 *⌨️ ᴀᴜᴛᴏ-ᴛʏᴘɪɴɢ / ʀᴇᴄᴏʀᴅɪɴɢ* 〕━━╮\n` +
                `┃ *ꜱᴛᴀᴛᴜꜱ:* ${c.enabled ? 'ON ✅' : 'OFF ❌'}\n` +
                groupStatusLine(c, from) +
                `┃ *ꜱᴄᴏᴘᴇ:* ${c.scope.toUpperCase()} | *ᴛʀɪɢɢᴇʀ:* ${c.trigger.toUpperCase()}\n` +
                `┃ *ᴍᴏᴅᴇ:* ${c.mode.toUpperCase()}\n` +
                `┃ *ᴛɪᴍᴇ:* ${c.durationMs / 1000}s | *ᴄᴅ:* ${c.cooldownMs / 1000}s\n` +
                `┃ *ɪɢɴᴏʀᴇ ᴏᴡɴᴇʀ:* ${c.ignoreOwner ? 'ON' : 'OFF'} | *ᴘʀɪᴠ:* ${c.inPrivate ? 'ON' : 'OFF'}\n` +
                `╰━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
                `_All commands: \`${p}autotyping help\`_`
            );
        }
    },

    // 6. AUTO-VOICE (.autovoice)
    {
        command: 'autovoice',
        aliases: ['avoice', 'autov'],
        category: 'owner',

        async execute(sock, msg, args, ctx) {
            const { reply, isOwner, prefix } = ctx;
            const p = prefix || '.';
            const from = msg.key.remoteJid;
            const sub = (args[0] || '').toLowerCase();
            const val = (args[1] || '').trim();
            const valLow = val.toLowerCase();

            if (sub === 'gc' || sub === 'group') {
                return handleGroupOverride(sock, msg, 'autovoice', 'AUTO-VOICE', valLow, ctx);
            }

            if (!isOwner) return reply('⚠️ *Only Owner / Sudo can configure Auto-Voice!*');
            const c = cfg.autovoice;

            const { msg: root } = unwrapContainer(msg.message);
            const quotedRaw = extractContextInfo(root)?.quotedMessage;
            const { msg: quoted } = unwrapContainer(quotedRaw);

            const extractOrUploadAudio = async (maybeUrl) => {
                if (maybeUrl && /^https?:\/\/\S+/i.test(maybeUrl)) {
                    return { url: normalizeMediaUrl(maybeUrl), host: 'URL' };
                }
                const node = quoted?.audioMessage || (
                    quoted?.documentMessage && (
                        String(quoted.documentMessage.mimetype || '').startsWith('audio/') ||
                        /\.(mp3|ogg|opus|m4a|wav|aac|flac|mpeg|mpg)$/i.test(quoted.documentMessage.fileName || '')
                    )
                        ? quoted.documentMessage
                        : null
                );
                if (!node) return null;
                const dlType = quoted?.audioMessage ? 'audio' : 'document';
                const stream = await downloadContentFromMessage(node, dlType);
                const rawBuf = await streamToBufferBounded(stream, MAX_VOICE_DL_BYTES);
                let outBuf = rawBuf;
                let ext = 'ogg';
                let mime = 'audio/ogg';
                try {
                    const op = await convertAudioToOpus(rawBuf, false);
                    outBuf = op.buffer;
                } catch {
                    try {
                        const mp3 = await convertAudioToMp3(rawBuf);
                        outBuf = mp3.buffer;
                        ext = 'mp3';
                        mime = 'audio/mpeg';
                    } catch {}
                }
                return await uploadAudioBuffer(outBuf, `autovoice_${Date.now()}.${ext}`, mime);
            };

            if (sub === 'on' || sub === 'off') {
                c.enabled = sub === 'on';
                saveCfg();
                return reply(`✅ *ᴀᴜᴛᴏ-ᴠᴏɪᴄᴇ:* *${c.enabled ? 'ON ✅' : 'OFF ❌'}*`);
            }
            if (sub === 'scope' && ['all', 'group', 'dm'].includes(valLow)) {
                c.scope = valLow;
                saveCfg();
                return reply(`✅ *ᴀᴜᴛᴏ-ᴠᴏɪᴄᴇ ꜱᴄᴏᴘᴇ:* *${valLow.toUpperCase()}*`);
            }
            if (sub === 'match' && ['contains', 'exact', 'starts'].includes(valLow)) {
                c.matchMode = valLow;
                saveCfg();
                return reply(`✅ *ᴍᴀᴛᴄʜ ᴍᴏᴅᴇ:* *${valLow.toUpperCase()}*`);
            }
            if (sub === 'ptt' && (valLow === 'on' || valLow === 'off')) {
                c.ptt = valLow === 'on';
                saveCfg();
                return reply(`✅ *ᴠᴏɪᴄᴇ ɴᴏᴛᴇ (PTT):* *${c.ptt ? 'ON ✅' : 'OFF ❌'}*`);
            }
            if (sub === 'wave' && (valLow === 'on' || valLow === 'off')) {
                c.wave = valLow === 'on';
                saveCfg();
                return reply(`✅ *64-ʙᴀʀ ᴡᴀᴠᴇꜰᴏʀᴍ:* *${c.wave ? 'ON ✅' : 'OFF ❌'}*`);
            }
            if (sub === 'quote' && (valLow === 'on' || valLow === 'off')) {
                c.quote = valLow === 'on';
                saveCfg();
                return reply(`✅ *ǫᴜᴏᴛᴇ ᴍᴇꜱꜱᴀɢᴇ:* *${c.quote ? 'ON ✅' : 'OFF ❌'}*`);
            }
            if (sub === 'random' && (valLow === 'on' || valLow === 'off')) {
                c.randomMode = valLow === 'on';
                saveCfg();
                return reply(`✅ *ʀᴀɴᴅᴏᴍ ꜰᴀʟʟʙᴀᴄᴋ:* *${c.randomMode ? 'ON ✅' : 'OFF ❌'}*`);
            }
            if (sub === 'cooldown') {
                const sec = clampInt(val, 1, 120, 5);
                c.cooldownMs = sec * 1000;
                saveCfg();
                return reply(`✅ *ᴄᴏᴏʟᴅᴏᴡɴ:* *${sec}s*`);
            }
            if (sub === 'ignoreowner' && (valLow === 'on' || valLow === 'off')) {
                c.ignoreOwner = valLow === 'on';
                saveCfg();
                return reply(`✅ *ɪɢɴᴏʀᴇ ᴏᴡɴᴇʀ/ꜱᴜᴅᴏ:* *${c.ignoreOwner ? 'ON ✅' : 'OFF ❌'}*`);
            }
            if (sub === 'inprivate' && (valLow === 'on' || valLow === 'off')) {
                c.inPrivate = valLow === 'on';
                saveCfg();
                return reply(`✅ *ʀᴜɴ ɪɴ ᴘʀɪᴠᴀᴛᴇ ᴍᴏᴅᴇ:* *${c.inPrivate ? 'ON ✅' : 'OFF ❌'}*`);
            }

            if (sub === 'add') {
                const rest = args.slice(1).join(' ').trim();
                const urlMatch = rest.match(/https?:\/\/\S+/i);
                const maybeUrl = urlMatch ? urlMatch[0] : '';
                const keyword = (maybeUrl ? rest.replace(maybeUrl, '') : rest).toLowerCase().trim();
                if (!keyword) {
                    return reply(`⚠️ *Usage:* Reply to audio with \`${p}autovoice add hi\`\n_Or: \`${p}autovoice add hi https://...\`_`);
                }
                await sock.sendMessage(from, { react: { text: '⏳', key: msg.key } });
                try {
                    const up = await extractOrUploadAudio(maybeUrl);
                    if (!up) {
                        await sock.sendMessage(from, { react: { text: '⚠️', key: msg.key } });
                        return reply(`⚠️ *Reply to a voice/song/audio file or provide an audio URL!*`);
                    }
                    c.triggers[keyword] = { url: up.url };
                    saveCfg();
                    await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
                    return reply(`✅ *Added Auto-Voice (${up.host})!*\n*ᴋᴇʏᴡᴏʀᴅ:* \`${keyword}\`\n*ᴜʀʟ:* ${up.url}`);
                } catch (err) {
                    await sock.sendMessage(from, { react: { text: '❌', key: msg.key } });
                    return reply(`❌ *ᴀᴜᴛᴏ-ᴠᴏɪᴄᴇ ᴇʀʀᴏʀ:* ${err.message}`);
                }
            }

            if (sub === 'addrandom') {
                const maybeUrl = args.slice(1).join(' ').trim().match(/https?:\/\/\S+/i)?.[0] || '';
                await sock.sendMessage(from, { react: { text: '⏳', key: msg.key } });
                try {
                    const up = await extractOrUploadAudio(maybeUrl);
                    if (!up) {
                        await sock.sendMessage(from, { react: { text: '⚠️', key: msg.key } });
                        return reply(`⚠️ *Reply to an audio or give a URL!*`);
                    }
                    c.randomPool.push({ url: up.url });
                    saveCfg();
                    await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
                    return reply(`✅ *Added to Random Pool (#${c.randomPool.length}, ${up.host})!*\n*ᴜʀʟ:* ${up.url}`);
                } catch (err) {
                    await sock.sendMessage(from, { react: { text: '❌', key: msg.key } });
                    return reply(`❌ *ᴀᴜᴛᴏ-ᴠᴏɪᴄᴇ ᴇʀʀᴏʀ:* ${err.message}`);
                }
            }

            if (sub === 'del') {
                const kw = args.slice(1).join(' ').toLowerCase().trim();
                if (!kw || !c.triggers[kw]) return reply('⚠️ *Keyword not found!*');
                delete c.triggers[kw];
                saveCfg();
                return reply(`🗑️ *Removed Auto-Voice keyword:* \`${kw}\``);
            }
            if (sub === 'delrandom') {
                const idx = parseInt(val, 10) - 1;
                if (Number.isNaN(idx) || idx < 0 || idx >= c.randomPool.length) {
                    return reply(`⚠️ *Provide a valid number (1-${c.randomPool.length})!*`);
                }
                c.randomPool.splice(idx, 1);
                saveCfg();
                return reply(`🗑️ *Removed Random Pool item #${idx + 1}!*`);
            }
            if (sub === 'list') {
                const kwLines = Object.entries(c.triggers || {}).map(([k, v], i) => `*${i + 1}.* \`${k}\` → ${v.url}`).join('\n') || '_None_';
                const rpLines = c.randomPool.map((it, i) => `*${i + 1}.* ${it.url}`).join('\n') || '_None_';
                return reply(
                    `╭━━〔 *🎤 ᴀᴜᴛᴏ-ᴠᴏɪᴄᴇ ʟɪꜱᴛ* 〕━━╮\n\n` +
                    `*◈ ᴋᴇʏᴡᴏʀᴅ ᴛʀɪɢɢᴇʀꜱ (${Object.keys(c.triggers).length}):*\n${kwLines}\n\n` +
                    `*◈ ʀᴀɴᴅᴏᴍ ᴘᴏᴏʟ (${c.randomPool.length}):*\n${rpLines}\n` +
                    `╰━━━━━━━━━━━━━━━━━━━━━━╯`
                );
            }
            if (sub === 'test') {
                const kw = args.slice(1).join(' ').toLowerCase().trim();
                const url = kw ? c.triggers[kw]?.url : (c.randomPool[0]?.url || Object.values(c.triggers)[0]?.url);
                if (!url) return reply(`⚠️ *No voice found! Add one using \`${p}autovoice add <word>\`.*`);
                try {
                    await sendAutoVoiceUrl(sock, from, url, msg);
                    return;
                } catch (err) {
                    return reply(`❌ *Test failed:* ${err.message}`);
                }
            }
            if (sub === 'clear') {
                c.triggers = {};
                c.randomPool = [];
                saveCfg();
                return reply('🗑️ *Cleared all Auto-Voice triggers & random pool!*');
            }
            if (sub === 'reset') {
                cfg.autovoice = normalizeCfg({ autovoice: DEFAULT_CFG.autovoice }).autovoice;
                saveCfg();
                return reply('✅ *ᴀᴜᴛᴏ-ᴠᴏɪᴄᴇ ʀᴇꜱᴇᴛ ᴛᴏ ᴅᴇꜰᴀᴜʟᴛ!*');
            }
            if (sub === 'help') {
                return reply(
                    `╭━━〔 *🎤 ᴀᴜᴛᴏ-ᴠᴏɪᴄᴇ ʜᴇʟᴘ* 〕━━╮\n` +
                    `• \`${p}autovoice on\` / \`off\`\n` +
                    `• \`${p}autovoice add <word>\` _(reply audio or + URL)_\n` +
                    `• \`${p}autovoice addrandom\` _(reply audio or + URL)_\n` +
                    `• \`${p}autovoice del <word>\` / \`delrandom 1\`\n` +
                    `• \`${p}autovoice list\` / \`test <word>\` / \`clear\`\n` +
                    `• \`${p}autovoice scope all | group | dm\`\n` +
                    `• \`${p}autovoice match contains | exact | starts\`\n` +
                    `• \`${p}autovoice ptt on | off\` _(voice note vs MP3)_\n` +
                    `• \`${p}autovoice wave on | off\` _(64-bar waveform)_\n` +
                    `• \`${p}autovoice quote on | off\`\n` +
                    `• \`${p}autovoice random on | off\`\n` +
                    `• \`${p}autovoice cooldown 5\` _(1-120 sec)_\n` +
                    `• \`${p}autovoice ignoreowner on | off\`\n` +
                    `• \`${p}autovoice inprivate on | off\`\n` +
                    `• \`${p}autovoice gc on | off | reset\`\n` +
                    `• \`${p}autovoice reset\`\n` +
                    `╰━━━━━━━━━━━━━━━━━━━━━━╯`
                );
            }

            return reply(
                `╭━━〔 *🎤 ᴀᴜᴛᴏ-ᴠᴏɪᴄᴇ* 〕━━╮\n` +
                `┃ *ꜱᴛᴀᴛᴜꜱ:* ${c.enabled ? 'ON ✅' : 'OFF ❌'}\n` +
                groupStatusLine(c, from) +
                `┃ *ꜱᴄᴏᴘᴇ:* ${c.scope.toUpperCase()} | *ᴍᴀᴛᴄʜ:* ${c.matchMode.toUpperCase()}\n` +
                `┃ *ᴘᴛᴛ:* ${c.ptt ? 'ON' : 'OFF'} | *ᴡᴀᴠᴇ:* ${c.wave ? 'ON' : 'OFF'} | *ǫᴜᴏᴛᴇ:* ${c.quote ? 'ON' : 'OFF'}\n` +
                `┃ *ᴋᴇʏᴡᴏʀᴅꜱ:* ${Object.keys(c.triggers).length} | *ʀᴀɴᴅᴏᴍ:* ${c.randomMode ? 'ON' : 'OFF'} (${c.randomPool.length})\n` +
                `┃ *ᴄᴅ:* ${c.cooldownMs / 1000}s | *ɪɢɴᴏʀᴇ ᴏᴡɴᴇʀ:* ${c.ignoreOwner ? 'ON' : 'OFF'}\n` +
                `╰━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
                `_All commands: \`${p}autovoice help\`_`
            );
        }
    }
];
