const { downloadContentFromMessage, jidNormalizedUser } = require('@whiskeysockets/baileys');
const { getSection, saveSection, onSync } = require('../../lib/dbSync');
const config = require('../../config');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const META_CACHE_TTL_MS = 30 * 1000;
const MAX_RECOVER_BYTES = 20 * 1024 * 1024;
const CACHE_TTL_MS = 60 * 60 * 1000;
const VALID_DESTS = ['chat', 'group', 'sudo', 'dm', 'both', 'custom'];

const DEFAULT_CFG = {
    antidelete: {
        allGroups: false,
        allDms: false,
        chats: {},
        dest: 'chat',
        grpsDest: '',
        dmsDest: '',
        customJid: '',
        media: true,
        viewOnce: true,
        ignoreOwner: true,
        ignoreSelf: true,
        maxCache: 250,
        debug: false
    },
    antiedit: {
        allGroups: false,
        allDms: false,
        chats: {},
        dest: 'chat',
        grpsDest: '',
        dmsDest: '',
        customJid: '',
        ignoreOwner: true,
        ignoreSelf: true,
        debug: false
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
    const chats = {};
    if (r.groups && typeof r.groups === 'object') {
        for (const [k, v] of Object.entries(r.groups)) if (v) chats[k] = String(v).toLowerCase();
    }
    if (r.chats && typeof r.chats === 'object') {
        for (const [k, v] of Object.entries(r.chats)) if (v) chats[k] = String(v).toLowerCase();
    }
    out.chats = chats;
    delete out.groups;
    out.allGroups = Boolean(r.allGroups);
    out.allDms = Boolean(r.allDms);
    out.dest = normalizeDest(out.dest);
    out.grpsDest = out.grpsDest ? normalizeDest(out.grpsDest) : '';
    out.dmsDest = out.dmsDest ? normalizeDest(out.dmsDest) : '';
    out.debug = Boolean(r.debug);
    return out;
}

function normalizeCfg(raw) {
    const r = raw && typeof raw === 'object' ? raw : {};
    const out = {
        antidelete: normalizeAntiSection(r.antidelete, DEFAULT_CFG.antidelete),
        antiedit: normalizeAntiSection(r.antiedit, DEFAULT_CFG.antiedit)
    };
    out.antidelete.maxCache = clampInt(out.antidelete.maxCache, 50, 500, 250);
    return out;
}

let cfg = normalizeCfg(getSection('antigroup_cfg', DEFAULT_CFG));
onSync('antigroup_cfg', (fresh) => { if (fresh && typeof fresh === 'object') cfg = normalizeCfg(fresh); });
function saveCfg() { saveSection('antigroup_cfg', cfg); }

const msgCache = new Map();
const msgCacheById = new Map();
const processedEvents = new Set();
const sentByBotIds = new Set();
const groupMetaCache = new Map();
const attachedSockets = new WeakSet();

function trackBoundedSet(set, value, maxSize = 300) {
    set.add(value);
    if (set.size > maxSize) set.delete(set.values().next().value);
}
function trackBotSent(sent) { if (sent?.key?.id) trackBoundedSet(sentByBotIds, String(sent.key.id), 120); }

function setCachedMsg(chatJid, msgId, entry) {
    const key = `${chatJid}:${msgId}`;
    msgCache.set(key, entry);
    msgCacheById.set(String(msgId), key);
    const maxLen = cfg.antidelete.maxCache || 250;
    while (msgCache.size > maxLen) {
        const oldestKey = msgCache.keys().next().value;
        const oldest = msgCache.get(oldestKey);
        msgCache.delete(oldestKey);
        if (oldest?.id && msgCacheById.get(oldest.id) === oldestKey) msgCacheById.delete(oldest.id);
    }
}

function getCachedMsg(chatJid, msgId) {
    const direct = msgCache.get(`${chatJid}:${msgId}`);
    if (direct) return { key: `${chatJid}:${msgId}`, entry: direct };
    const altKey = msgCacheById.get(String(msgId));
    if (altKey && msgCache.has(altKey)) return { key: altKey, entry: msgCache.get(altKey) };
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
        if (oldest?.id && msgCacheById.get(oldest.id) === oldestKey) msgCacheById.delete(oldest.id);
    }
}

function clearAllMsgCache() { const n = msgCache.size; msgCache.clear(); msgCacheById.clear(); return n; }
const sweepTimer = setInterval(pruneMsgCache, 10 * 60 * 1000);
if (typeof sweepTimer.unref === 'function') sweepTimer.unref();

const cleanDigits = (val) => String(val || '').split('@')[0].split(':')[0].replace(/\D/g, '');
function formatTimeIST(tsMs = Date.now()) {
    try { return new Date(tsMs).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour12: true, day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }); }
    catch { return new Date(tsMs).toISOString(); }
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
    let cur = m, isViewOnce = false;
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
    const p = unwrapForProto(rawMsg)?.protocolMessage;
    if (p && (p.type === 0 || p.type === 'REVOKE')) {
        return { targetId: p.key?.id || fallbackKey?.id, targetChat: p.key?.remoteJid || fallbackKey?.remoteJid, actorHint: p.key?.participant || p.key?.participantAlt || '' };
    }
    return null;
}

function parseEditFromRaw(rawMsg, fallbackKey) {
    const protoRoot = unwrapForProto(rawMsg);
    if (!protoRoot) return null;
    const em = protoRoot.editedMessage;
    if (em) {
        const emInner = unwrapForProto(em.message || em);
        if (emInner?.protocolMessage) {
            const p = emInner.protocolMessage;
            return { targetId: p.key?.id || fallbackKey?.id, targetChat: p.key?.remoteJid || fallbackKey?.remoteJid, actorHint: p.key?.participant || p.key?.participantAlt || '', newMessage: p.editedMessage?.message || p.editedMessage || null };
        }
        return { targetId: fallbackKey?.id, targetChat: fallbackKey?.remoteJid, actorHint: fallbackKey?.participant || fallbackKey?.participantAlt || '', newMessage: em.message || em };
    }
    const p = protoRoot.protocolMessage;
    if (p && (p.type === 14 || p.type === 'MESSAGE_EDIT' || Boolean(p.editedMessage))) {
        return { targetId: p.key?.id || fallbackKey?.id, targetChat: p.key?.remoteJid || fallbackKey?.remoteJid, actorHint: p.key?.participant || p.key?.participantAlt || '', newMessage: p.editedMessage?.message || p.editedMessage || null };
    }
    return null;
}

function extractAnyText(root) {
    if (!root) return '';
    return root.conversation || root.extendedTextMessage?.text || root.imageMessage?.caption || root.videoMessage?.caption || root.ptvMessage?.caption || root.documentMessage?.caption || '';
}

function getBotAndOwnerNums(sock) {
    const botNums = new Set(), ownerNums = new Set();
    const addNorm = (set, raw) => {
        if (!raw) return;
        const d = cleanDigits(raw);
        if (d && d !== '910000000000') set.add(d);
        try { const nd = cleanDigits(jidNormalizedUser(String(raw))); if (nd && nd !== '910000000000') set.add(nd); } catch {}
    };
    for (const v of [sock?.user?.id, sock?.user?.lid, sock?.authState?.creds?.me?.id, sock?.authState?.creds?.me?.lid]) addNorm(botNums, v);
    const cfgOwners = Array.isArray(config.ownerNumber) ? config.ownerNumber : String(config.ownerNumber || '').split(',');
    const sudoList = Array.isArray(global.sudoUsers) ? global.sudoUsers : String(global.sudoUsers || '').split(',');
    for (const v of [...cfgOwners, ...sudoList, ...botNums]) addNorm(ownerNums, v);
    return { botNums, ownerNums };
}

function getOwnerPmJids(sock) {
    const cfgOwners = Array.isArray(config.ownerNumber) ? config.ownerNumber : String(config.ownerNumber || '').split(',');
    const list = cfgOwners.map(cleanDigits).filter((d) => d && d !== '910000000000').map((d) => `${d}@s.whatsapp.net`);
    if (list.length) return [...new Set(list)];
    if (sock?.user?.id) { try { return [jidNormalizedUser(sock.user.id)]; } catch {} }
    return [];
}

function getSudoPmJids(sock) {
    const cfgOwners = Array.isArray(config.ownerNumber) ? config.ownerNumber : String(config.ownerNumber || '').split(',');
    const sudoList = Array.isArray(global.sudoUsers) ? global.sudoUsers : String(global.sudoUsers || '').split(',');
    const list = [...cfgOwners, ...sudoList].map(cleanDigits).filter((d) => d && d !== '910000000000').map((d) => `${d}@s.whatsapp.net`);
    if (list.length) return [...new Set(list)];
    if (sock?.user?.id) { try { return [jidNormalizedUser(sock.user.id)]; } catch {} }
    return [];
}

async function getGroupMetaCached(sock, groupJid) {
    const now = Date.now();
    const cached = groupMetaCache.get(groupJid);
    if (cached && now - cached.ts < META_CACHE_TTL_MS) return cached.meta;
    try {
        const meta = await sock.groupMetadata(groupJid);
        if (meta) { groupMetaCache.set(groupJid, { meta, ts: now }); return meta; }
    } catch {}
    return cached?.meta || null;
}

async function resolveSenderRole(sock, chatJid, senderJid) {
    const isGroup = chatJid.endsWith('@g.us');
    const { botNums, ownerNums } = getBotAndOwnerNums(sock);
    const sDigits = cleanDigits(senderJid);
    let isOwnerOrSudo = ownerNums.has(sDigits), isSelf = botNums.has(sDigits), isAdmin = false, resolvedJid = senderJid || chatJid, groupName = '';

    if (isGroup) {
        const meta = await getGroupMetaCached(sock, chatJid);
        groupName = meta?.subject || '';
        for (const p of meta?.participants || []) {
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
    return { isOwnerOrSudo, isSelf, isAdmin, resolvedJid, groupName, tagDigits: cleanDigits(resolvedJid) || sDigits };
}

function isAntiActiveForChat(modCfg, chatJid) {
    if (!modCfg || !chatJid) return false;
    const isGroup = chatJid.endsWith('@g.us');
    const ov = modCfg.chats && modCfg.chats[chatJid];
    if (ov) return String(ov).toLowerCase() !== 'off';
    return isGroup ? Boolean(modCfg.allGroups) : Boolean(modCfg.allDms);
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
    const targets = [], dest = getEffectiveDest(modCfg, chatJid);
    const ownerJids = getOwnerPmJids(sock), sudoJids = getSudoPmJids(sock);
    if (dest === 'chat' || dest === 'group') targets.push(chatJid);
    else if (dest === 'sudo') targets.push(...sudoJids);
    else if (dest === 'dm') targets.push(...ownerJids);
    else if (dest === 'both') targets.push(chatJid, ...ownerJids);
    else if (dest === 'custom') targets.push(...(modCfg.customJid ? [modCfg.customJid] : ownerJids));
    return [...new Set(targets.filter(Boolean))];
}

function formatActiveSummary(modCfg) {
    const parts = [];
    if (modCfg.allGroups && modCfg.allDms) parts.push('ALL (GRPS + DMS)');
    else { if (modCfg.allGroups) parts.push('ALL GRPS'); if (modCfg.allDms) parts.push('ALL DMS'); }
    const entries = Object.entries(modCfg.chats || {});
    const onCount = entries.filter(([, v]) => String(v).toLowerCase() !== 'off').length;
    if (!modCfg.allGroups && !modCfg.allDms) return onCount > 0 ? `ON ✅ (${onCount} CHATS)` : 'OFF ❌';
    return `ON ✅ (${parts.join(' • ')})`;
}

async function streamToBufferBounded(stream, maxBytes = MAX_RECOVER_BYTES) {
    const chunks = []; let total = 0;
    for await (const chunk of stream) {
        total += chunk.length;
        if (total > maxBytes) throw new Error(`Media too large`);
        chunks.push(chunk);
    }
    return Buffer.concat(chunks, total);
}

function cacheIncomingMessage(msg) {
    const from = msg?.key?.remoteJid, id = msg?.key?.id;
    if (!from || !id || from === 'status@broadcast' || sentByBotIds.has(String(id)) || !msg.message) return;
    if (!isAntiActiveForChat(cfg.antidelete, from) && !isAntiActiveForChat(cfg.antiedit, from)) return;
    const { msg: unwrapped, isViewOnce } = unwrapContainer(msg.message);
    if (!unwrapped || unwrapped.protocolMessage) return;

    setCachedMsg(from, String(id), {
        id: String(id), chatJid: from, key: { ...msg.key }, message: msg.message,
        pushName: msg.pushName || '', ts: msg.messageTimestamp ? Number(msg.messageTimestamp) * 1000 : Date.now(),
        isViewOnce, fromMe: Boolean(msg.key.fromMe),
        senderJid: msg.key.participant || msg.key.participantAlt || msg.key.senderPn || from
    });
}

async function handleRevokeEvent(sock, chatJid, targetId, deleterJid, deleterFromMe) {
    if (!chatJid || !targetId || chatJid === 'status@broadcast') return;
    const hit = getCachedMsg(chatJid, targetId);
    const effectiveChat = hit?.entry?.chatJid || chatJid;
    if (!isAntiActiveForChat(cfg.antidelete, chatJid) && !isAntiActiveForChat(cfg.antidelete, effectiveChat)) return;

    const dedupKey = `del:${targetId}`;
    if (processedEvents.has(dedupKey) || !hit) return;
    trackBoundedSet(processedEvents, dedupKey, 300);

    const cached = hit.entry;
    deleteCachedMsg(hit.key, targetId);
    if (cfg.antidelete.ignoreSelf && (cached.fromMe || deleterFromMe)) return;

    const isGroup = effectiveChat.endsWith('@g.us');
    const actorJid = deleterJid || cached.senderJid || effectiveChat;
    const role = await resolveSenderRole(sock, effectiveChat, actorJid);
    const origRole = actorJid === cached.senderJid ? role : await resolveSenderRole(sock, effectiveChat, cached.senderJid);
    if (cfg.antidelete.ignoreOwner && (role.isOwnerOrSudo || origRole.isOwnerOrSudo)) return;

    const modChatKey = isAntiActiveForChat(cfg.antidelete, chatJid) ? chatJid : effectiveChat;
    const targets = getAlertDestinations(sock, cfg.antidelete, modChatKey);
    if (!targets.length) return;

    const { msg: root, isViewOnce } = unwrapContainer(cached.message);
    if (!root) return;

    const origTag = origRole.tagDigits || cleanDigits(cached.senderJid);
    const delTag = role.tagDigits || cleanDigits(actorJid);
    const mentions = [...new Set([origRole.resolvedJid, role.resolvedJid].filter(Boolean))];
    const timeStr = formatTimeIST(cached.ts);

    const buildHeader = (targetJid, msgType) => {
        const isLog = targetJid !== modChatKey;
        const lines = [`╭━━〔 *🗑️ ᴀɴᴛɪ-ᴅᴇʟᴇᴛᴇ • ${msgType}* 〕━━╮`, `┃ *ꜱᴇɴᴅᴇʀ:* @${origTag}`];
        if (delTag && delTag !== origTag) lines.push(`┃ *ᴅᴇʟᴇᴛᴇᴅ ʙʏ:* @${delTag}`);
        if (isGroup && isLog) lines.push(`┃ *ɢʀᴏᴜᴘ:* ${role.groupName || effectiveChat}`);
        if (isViewOnce) lines.push(`┃ *ᴛʏᴘᴇ:* View-Once Recovered`);
        lines.push(`┃ *ꜱᴇɴᴛ:* ${timeStr}`, `╰━━━━━━━━━━━━━━━━━━━━━━╯`);
        return lines.join('\n');
    };

    const sendTextToTargets = async (label, body) => {
        for (let i = 0; i < targets.length; i++) {
            if (i > 0) await sleep(300);
            try { trackBotSent(await sock.sendMessage(targets[i], { text: `${buildHeader(targets[i], label)}\n\n${body}`, mentions })); } catch {}
        }
    };

    const textBody = root.conversation || root.extendedTextMessage?.text;
    if (textBody) return sendTextToTargets('TEXT', textBody);

    const mediaMap = [
        { key: 'imageMessage', dlType: 'image', label: 'IMAGE' },
        { key: 'videoMessage', dlType: 'video', label: 'VIDEO' },
        { key: 'audioMessage', dlType: 'audio', label: root.audioMessage?.ptt ? 'VOICE NOTE' : 'AUDIO' },
        { key: 'stickerMessage', dlType: 'sticker', label: 'STICKER' },
        { key: 'documentMessage', dlType: 'document', label: 'DOCUMENT' }
    ];
    const matched = mediaMap.find((m) => Boolean(root[m.key]));
    if (!matched || !cfg.antidelete.media) return sendTextToTargets(matched?.label || 'MESSAGE', '_Deleted message recovered._');

    const node = root[matched.key];
    let mediaBuf;
    try { mediaBuf = await streamToBufferBounded(await downloadContentFromMessage(node, matched.dlType), MAX_RECOVER_BYTES); }
    catch { return sendTextToTargets(matched.label, '_Media expired or unavailable._'); }

    for (const t of targets) {
        const hdr = buildHeader(t, matched.label);
        const cap = node.caption ? `${hdr}\n\n${node.caption}` : hdr;
        try {
            if (matched.key === 'imageMessage') trackBotSent(await sock.sendMessage(t, { image: mediaBuf, caption: cap, mentions }));
            else if (matched.key === 'videoMessage') trackBotSent(await sock.sendMessage(t, { video: mediaBuf, mimetype: node.mimetype || 'video/mp4', caption: cap, mentions }));
            else if (matched.key === 'audioMessage') {
                const h = await sock.sendMessage(t, { text: hdr, mentions }); trackBotSent(h);
                trackBotSent(await sock.sendMessage(t, { audio: mediaBuf, mimetype: node.mimetype || 'audio/mpeg', ptt: Boolean(node.ptt) }, { quoted: h }));
            } else if (matched.key === 'stickerMessage') {
                const h = await sock.sendMessage(t, { text: hdr, mentions }); trackBotSent(h);
                trackBotSent(await sock.sendMessage(t, { sticker: mediaBuf }, { quoted: h }));
            } else if (matched.key === 'documentMessage') {
                trackBotSent(await sock.sendMessage(t, { document: mediaBuf, mimetype: node.mimetype || 'application/octet-stream', fileName: node.fileName || 'file', caption: cap, mentions }));
            }
        } catch {}
    }
}

async function handleEditEvent(sock, chatJid, targetId, editorJid, editorFromMe, newMessageObj) {
    if (!chatJid || !targetId || !newMessageObj || chatJid === 'status@broadcast') return;
    const hit = getCachedMsg(chatJid, targetId);
    const effectiveChat = hit?.entry?.chatJid || chatJid;
    if (!isAntiActiveForChat(cfg.antiedit, chatJid) && !isAntiActiveForChat(cfg.antiedit, effectiveChat)) return;

    const newText = extractAnyText(unwrapContainer(newMessageObj?.message || newMessageObj).msg).trim();
    if (!newText || !hit) return;

    const dedupKey = `edit:${targetId}:${newText.length}:${newText.slice(0, 32)}`;
    if (processedEvents.has(dedupKey)) return;
    trackBoundedSet(processedEvents, dedupKey, 300);

    const cached = hit.entry;
    const oldText = extractAnyText(unwrapContainer(cached.message).msg).trim();
    if (!oldText || oldText === newText) return;
    cached.message = newMessageObj;

    if (cfg.antiedit.ignoreSelf && (editorFromMe || cached.fromMe)) return;
    const actorJid = editorJid || cached.senderJid || effectiveChat;
    const role = await resolveSenderRole(sock, effectiveChat, actorJid);
    if (cfg.antiedit.ignoreOwner && role.isOwnerOrSudo) return;

    const modChatKey = isAntiActiveForChat(cfg.antiedit, chatJid) ? chatJid : effectiveChat;
    const targets = getAlertDestinations(sock, cfg.antiedit, modChatKey);
    const mentions = [role.resolvedJid].filter(Boolean);

    for (const t of targets) {
        const text = `╭━━〔 *✏️ ᴀɴᴛɪ-ᴇᴅɪᴛ ᴅᴇᴛᴇᴄᴛᴇᴅ* 〕━━╮\n┃ *ᴜꜱᴇʀ:* @${role.tagDigits}\n┃ *ᴛɪᴍᴇ:* ${formatTimeIST()}\n╰━━━━━━━━━━━━━━━━━━━━━━╯\n\n*ʙᴇꜰᴏʀᴇ:*\n${oldText}\n\n*ᴀꜰᴛᴇʀ:*\n${newText}`;
        try { trackBotSent(await sock.sendMessage(t, { text, mentions })); } catch {}
    }
}

function ensureSocketListeners(sock) {
    if (!sock?.ev || attachedSockets.has(sock)) return;
    attachedSockets.add(sock);
    sock.ev.on('messages.update', async (updates) => {
        for (const item of updates || []) {
            try {
                const key = item?.key, upd = item?.update || {};
                const chatJid = key?.remoteJid, targetId = key?.id;
                if (!chatJid || !targetId || chatJid === 'status@broadcast') continue;

                const isRevoke = upd.messageStubType === 1 || upd.messageStubType === 'REVOKE' || (Object.prototype.hasOwnProperty.call(upd, 'message') && upd.message === null);
                if (isRevoke) { await handleRevokeEvent(sock, chatJid, targetId, key.participant || chatJid, Boolean(key.fromMe)); continue; }
                if (upd.message) {
                    const rev = parseRevokeFromRaw(upd.message, key);
                    if (rev) { await handleRevokeEvent(sock, rev.targetChat || chatJid, rev.targetId || targetId, key.participant || rev.actorHint || chatJid, Boolean(key.fromMe)); continue; }
                    const ed = parseEditFromRaw(upd.message, key);
                    if (ed?.newMessage) { await handleEditEvent(sock, ed.targetChat || chatJid, ed.targetId || targetId, key.participant || ed.actorHint || chatJid, Boolean(key.fromMe), ed.newMessage); continue; }
                }
                if (upd.editedMessage) await handleEditEvent(sock, chatJid, targetId, key.participant || chatJid, Boolean(key.fromMe), upd.editedMessage);
            } catch {}
        }
    });
}

async function masterWatch(sock, msg) {
    ensureSocketListeners(sock);
    const rawMsg = msg?.message, chatJid = msg.key?.remoteJid;
    if (!rawMsg || !chatJid || chatJid === 'status@broadcast') return;

    const rev = parseRevokeFromRaw(rawMsg, msg.key);
    if (rev) return handleRevokeEvent(sock, rev.targetChat || chatJid, rev.targetId, msg.key.participant || rev.actorHint || chatJid, Boolean(msg.key.fromMe));

    const ed = parseEditFromRaw(rawMsg, msg.key);
    if (ed) return handleEditEvent(sock, ed.targetChat || chatJid, ed.targetId, msg.key.participant || ed.actorHint || chatJid, Boolean(msg.key.fromMe), ed.newMessage);

    cacheIncomingMessage(msg);
}

function handleAntiOnCommand(msg, modKey, title, args, { reply, prefix }) {
    const c = cfg[modKey], p = prefix || '.', from = msg.key.remoteJid || '', isGroup = from.endsWith('@g.us');
    const a1 = (args[1] || '').toLowerCase(), a2 = (args[2] || '').toLowerCase();

    if (['grps', 'groups', 'allgrps'].includes(a1)) {
        c.allGroups = true; if (VALID_DESTS.includes(a2)) c.grpsDest = normalizeDest(a2); saveCfg();
        return reply(`✅ *${title}: ON (ALL GROUPS)*`);
    }
    if (['dms', 'pms', 'alldms'].includes(a1)) {
        c.allDms = true; if (VALID_DESTS.includes(a2)) c.dmsDest = normalizeDest(a2); saveCfg();
        return reply(`✅ *${title}: ON (ALL DMS)*`);
    }
    if (['all', 'global'].includes(a1)) {
        c.allGroups = true; c.allDms = true; if (VALID_DESTS.includes(a2)) c.dest = normalizeDest(a2); saveCfg();
        return reply(`✅ *${title}: ON (ALL GROUPS + DMS)*`);
    }
    const chosenDest = VALID_DESTS.includes(a1) ? normalizeDest(a1) : 'chat';
    c.chats[from] = chosenDest; saveCfg();
    return reply(`✅ *${title}: ON (THIS ${isGroup ? 'GROUP' : 'DM'} ONLY)*\n*ꜱᴇɴᴅ ᴛᴏ:* ${destLabel(c, chosenDest)}\n_All groups: \`${p}${modKey} on grps\`_`);
}

function handleAntiOffCommand(msg, modKey, title, args, { reply }) {
    const c = cfg[modKey], from = msg.key.remoteJid || '', isGroup = from.endsWith('@g.us');
    const a1 = (args[1] || '').toLowerCase();
    if (a1 === 'all') { c.allGroups = false; c.allDms = false; c.chats = {}; saveCfg(); return reply(`✅ *${title}: OFF EVERYWHERE ❌*`); }
    if (['grps', 'groups'].includes(a1)) { c.allGroups = false; saveCfg(); return reply(`✅ *${title}: OFF FOR ALL GROUPS ❌*`); }
    if (['dms', 'pms'].includes(a1)) { c.allDms = false; saveCfg(); return reply(`✅ *${title}: OFF FOR ALL DMS ❌*`); }
    if (isGroup ? c.allGroups : c.allDms) c.chats[from] = 'off'; else delete c.chats[from];
    saveCfg();
    return reply(`✅ *${title}: OFF (THIS CHAT ONLY) ❌*`);
}

module.exports = [
    {
        command: 'antigroup',
        aliases: ['antihub', 'agcfg'],
        category: 'owner',
        init: ensureSocketListeners,
        watch: masterWatch,
        async execute(sock, msg, args, { reply, isOwner, prefix }) {
            if (!isOwner) return reply('⚠️ *Only Owner / Sudo can access AntiGroup!*');
            ensureSocketListeners(sock);
            const p = prefix || '.';
            const sub = (args[0] || '').toLowerCase();
            if (sub === 'clearcache') return reply(`🧹 *Cleared ${clearAllMsgCache()} cached messages!*`);
            return reply(
                `╭━━〔 *🛡️ ᴀɴᴛɪɢʀᴏᴜᴘ ʜᴜʙ* 〕━━╮\n` +
                `┃ *ᴀɴᴛɪ-ᴅᴇʟᴇᴛᴇ:* ${formatActiveSummary(cfg.antidelete)}\n` +
                `┃ *ᴀɴᴛɪ-ᴇᴅɪᴛ:*   ${formatActiveSummary(cfg.antiedit)}\n` +
                `┃ *ᴄᴀᴄʜᴇ ʀᴀᴍ:*   ${msgCache.size}/${cfg.antidelete.maxCache}\n` +
                `╰━━━━━━━━━━━━━━━━━━╯\n` +
                `_Use \`${p}antidelete\` or \`${p}antiedit\`_`
            );
        }
    },
    {
        command: 'antidelete',
        aliases: ['antidel', 'adel'],
        category: 'owner',
        async execute(sock, msg, args, ctx) {
            const { reply, isOwner, prefix } = ctx;
            if (!isOwner) return reply('⚠️ *Only Owner / Sudo can configure Anti-Delete!*');
            const p = prefix || '.', sub = (args[0] || '').toLowerCase(), valLow = (args[1] || '').toLowerCase();
            const c = cfg.antidelete;
            if (sub === 'on') return handleAntiOnCommand(msg, 'antidelete', 'ᴀɴᴛɪ-ᴅᴇʟᴇᴛᴇ', args, ctx);
            if (sub === 'off') return handleAntiOffCommand(msg, 'antidelete', 'ᴀɴᴛɪ-ᴅᴇʟᴇᴛᴇ', args, ctx);
            if (sub === 'media' && (valLow === 'on' || valLow === 'off')) { c.media = valLow === 'on'; saveCfg(); return reply(`✅ *ᴍᴇᴅɪᴀ ʀᴇᴄᴏᴠᴇʀʏ:* ${c.media ? 'ON ✅' : 'OFF ❌'}`); }
            if (sub === 'ignoreowner' && (valLow === 'on' || valLow === 'off')) { c.ignoreOwner = valLow === 'on'; saveCfg(); return reply(`✅ *ɪɢɴᴏʀᴇ ᴏᴡɴᴇʀ:* ${c.ignoreOwner ? 'ON ✅' : 'OFF ❌'}`); }
            return reply(`╭━━〔 *🗑️ ᴀɴᴛɪ-ᴅᴇʟᴇᴛᴇ* 〕━━╮\n┃ *ꜱᴛᴀᴛᴜꜱ:* ${formatActiveSummary(c)}\n┃ *ᴍᴇᴅɪᴀ:* ${c.media ? 'ON' : 'OFF'} | *ᴄᴀᴄʜᴇ:* ${msgCache.size}/${c.maxCache}\n╰━━━━━━━━━━━━━━━━━━╯\n_Usage: \`${p}antidelete on | off | on grps | off all\`_`);
        }
    },
    {
        command: 'antiedit',
        aliases: ['antied', 'aedit'],
        category: 'owner',
        async execute(sock, msg, args, ctx) {
            const { reply, isOwner, prefix } = ctx;
            if (!isOwner) return reply('⚠️ *Only Owner / Sudo can configure Anti-Edit!*');
            const p = prefix || '.', sub = (args[0] || '').toLowerCase(), valLow = (args[1] || '').toLowerCase();
            const c = cfg.antiedit;
            if (sub === 'on') return handleAntiOnCommand(msg, 'antiedit', 'ᴀɴᴛɪ-ᴇᴅɪᴛ', args, ctx);
            if (sub === 'off') return handleAntiOffCommand(msg, 'antiedit', 'ᴀɴᴛɪ-ᴇᴅɪᴛ', args, ctx);
            if (sub === 'ignoreowner' && (valLow === 'on' || valLow === 'off')) { c.ignoreOwner = valLow === 'on'; saveCfg(); return reply(`✅ *ɪɢɴᴏʀᴇ ᴏᴡɴᴇʀ:* ${c.ignoreOwner ? 'ON ✅' : 'OFF ❌'}`); }
            return reply(`╭━━〔 *✏️ ᴀɴᴛɪ-ᴇᴅɪᴛ* 〕━━╮\n┃ *ꜱᴛᴀᴛᴜꜱ:* ${formatActiveSummary(c)}\n╰━━━━━━━━━━━━━━━━━━╯\n_Usage: \`${p}antiedit on | off | on grps | off all\`_`);
        }
    }
];
