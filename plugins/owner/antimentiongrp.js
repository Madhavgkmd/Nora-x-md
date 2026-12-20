const { jidNormalizedUser } = require('@whiskeysockets/baileys');
const { getSection, saveSection, onSync } = require('../../lib/dbSync');
const config = require('../../config');

const DEFAULT_STORE = {
    mentionGrp: {}, // { [groupJid]: { mode: 'off' | 'delete' | 'warn' | 'kick' } }
    antiStatus: {}, // { [groupJid]: { mode: 'off' | 'delete' | 'warn' | 'kick' } }
    warns: {}       // { [groupJid]: { [userKey]: count } }
};

const MAX_WARNS = 3;
const META_CACHE_TTL_MS = 15 * 1000;

function normalizeStore(raw) {
    return {
        mentionGrp: raw?.mentionGrp && typeof raw.mentionGrp === 'object' ? raw.mentionGrp : {},
        antiStatus: raw?.antiStatus && typeof raw.antiStatus === 'object' ? raw.antiStatus : {},
        warns: raw?.warns && typeof raw.warns === 'object' ? raw.warns : {}
    };
}

let store = normalizeStore(getSection('anti_status_grp', DEFAULT_STORE));

onSync('anti_status_grp', (fresh) => {
    if (fresh && typeof fresh === 'object') {
        store = normalizeStore(fresh);
    }
});

function saveStore() {
    saveSection('anti_status_grp', store);
}

const cleanDigits = (val) => String(val || '').split('@')[0].split(':')[0].replace(/\D/g, '');

function unwrapContainer(m, depth = 0) {
    if (!m || depth > 8) return null;
    if (m.deviceSentMessage?.message) return unwrapContainer(m.deviceSentMessage.message, depth + 1);
    if (m.ephemeralMessage?.message) return unwrapContainer(m.ephemeralMessage.message, depth + 1);
    if (m.viewOnceMessage?.message) return unwrapContainer(m.viewOnceMessage.message, depth + 1);
    if (m.viewOnceMessageV2?.message) return unwrapContainer(m.viewOnceMessageV2.message, depth + 1);
    if (m.viewOnceMessageV2Extension?.message) return unwrapContainer(m.viewOnceMessageV2Extension.message, depth + 1);
    if (m.documentWithCaptionMessage?.message) return unwrapContainer(m.documentWithCaptionMessage.message, depth + 1);
    if (m.editedMessage?.message) return unwrapContainer(m.editedMessage.message, depth + 1);
    return m;
}

// Detect "@ This group was mentioned." (Status Mention) vs Group Status
function detectStatusType(rawMessage) {
    if (!rawMessage) return null;
    const m = unwrapContainer(rawMessage) || rawMessage;
    const allKeys = [...new Set([...Object.keys(rawMessage), ...Object.keys(m)])];

    // 1. Status Mention in Group ("@ This group was mentioned.")
    if (
        rawMessage.groupStatusMentionMessage ||
        rawMessage.statusMentionMessage ||
        m.groupStatusMentionMessage ||
        m.statusMentionMessage ||
        allKeys.some((k) => /statusMention/i.test(k))
    ) {
        return 'mentionGrp';
    }

    // 2. Group Status Post (Status inside Group)
    if (
        rawMessage.groupStatusMessage ||
        rawMessage.groupStatusMessageV2 ||
        m.groupStatusMessage ||
        m.groupStatusMessageV2 ||
        allKeys.some((k) => /groupStatusMessage/i.test(k))
    ) {
        return 'antiStatus';
    }

    return null;
}

const groupMetaCache = new Map();
const processedMsgIds = new Set();

function isDuplicateMsg(msgId) {
    if (!msgId) return false;
    if (processedMsgIds.has(msgId)) return true;
    processedMsgIds.add(msgId);
    if (processedMsgIds.size > 200) {
        processedMsgIds.delete(processedMsgIds.values().next().value);
    }
    return false;
}

async function getGroupMetaCached(sock, groupJid) {
    const now = Date.now();
    const cached = groupMetaCache.get(groupJid);
    if (cached && now - cached.ts < META_CACHE_TTL_MS) {
        return cached.meta;
    }

    const meta = await sock.groupMetadata(groupJid);
    if (meta) {
        groupMetaCache.set(groupJid, { meta, ts: now });
        if (groupMetaCache.size > 100) {
            groupMetaCache.delete(groupMetaCache.keys().next().value);
        }
    }
    return meta;
}

async function getGroupRoles(sock, groupJid, senderJid) {
    let isBotAdmin = false;
    let isSenderAdmin = false;
    let resolvedSenderJid = senderJid;

    const senderDigits = cleanDigits(senderJid);
    let warnKey = senderDigits;

    const addNormDigits = (set, raw) => {
        if (!raw) return;
        const d = cleanDigits(raw);
        if (d) set.add(d);
        try {
            const nd = cleanDigits(jidNormalizedUser(String(raw)));
            if (nd) set.add(nd);
        } catch {}
    };

    const botNums = new Set();
    for (const v of [
        sock?.user?.id,
        sock?.user?.lid,
        sock?.authState?.creds?.me?.id,
        sock?.authState?.creds?.me?.lid
    ]) {
        addNormDigits(botNums, v);
    }

    const ownerNums = new Set();
    const cfgOwners = Array.isArray(config.ownerNumber)
        ? config.ownerNumber
        : String(config.ownerNumber || '').split(',');
    const sudoList = Array.isArray(global.sudoUsers) ? global.sudoUsers : [];

    for (const v of [...cfgOwners, ...sudoList, ...botNums]) {
        addNormDigits(ownerNums, v);
    }

    let isOwner = ownerNums.has(senderDigits);

    try {
        const meta = await getGroupMetaCached(sock, groupJid);
        const participants = meta?.participants || [];

        for (const p of participants) {
            const pIds = [p.id, p.lid, p.phoneNumber, p.jid].filter(Boolean).map(cleanDigits).filter(Boolean);
            const adminFlag = Boolean(p.admin === 'admin' || p.admin === 'superadmin');

            if (pIds.some((d) => botNums.has(d)) && adminFlag) {
                isBotAdmin = true;
            }
            if (pIds.includes(senderDigits)) {
                resolvedSenderJid = p.id || senderJid;
                const phoneDigits = cleanDigits(p.phoneNumber || p.jid);
                if (phoneDigits) warnKey = phoneDigits;
                if (adminFlag) isSenderAdmin = true;
                if (pIds.some((d) => ownerNums.has(d))) isOwner = true;
            }
        }
    } catch (err) {
        console.error(`⚠️ [ANTISTATUS META ERROR] ${groupJid}:`, err.message);
    }

    return { isBotAdmin, isSenderAdmin, isOwner, resolvedSenderJid, senderDigits, warnKey };
}

async function applyAction(sock, msg, from, senderJid, mode, label) {
    const { isBotAdmin, isSenderAdmin, isOwner, resolvedSenderJid, senderDigits, warnKey } =
        await getGroupRoles(sock, from, senderJid);

    console.log(
        `\n╭━━〔 🛡️ ${label} DETECTED 〕━━\n` +
        `┃ Group   : ${from}\n` +
        `┃ Sender  : ${senderJid} (resolved: ${resolvedSenderJid})\n` +
        `┃ Mode    : ${mode.toUpperCase()}\n` +
        `┃ Admin   : Sender=${isSenderAdmin} | Owner=${isOwner} | Bot=${isBotAdmin}\n` +
        `╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━`
    );

    if (isSenderAdmin || isOwner) {
        console.log(`ℹ️ [${label}] Skipped (Sender is Admin/Owner).`);
        return false;
    }

    if (!isBotAdmin) {
        console.log(`⚠️ [${label}] Bot is not admin in ${from}. Cannot delete/kick.`);
        return false;
    }

    // Delete the offending message in all modes (delete / warn / kick)
    try {
        await sock.sendMessage(from, {
            delete: {
                remoteJid: from,
                fromMe: Boolean(msg.key.fromMe),
                id: msg.key.id,
                participant: msg.key.participant || msg.key.participantAlt || resolvedSenderJid
            }
        });
        console.log(`🗑️ [${label}] Deleted message ${msg.key.id}`);
    } catch (err) {
        console.error(`❌ [${label}] Delete failed:`, err.message);
    }

    const tagDigits = cleanDigits(resolvedSenderJid) || senderDigits;
    const tagText = `@${tagDigits}`;
    const violationText = label === 'ANTI-MENTION-GRP' ? 'group status mentions' : 'group statuses';

    if (mode === 'delete') {
        await sock.sendMessage(from, {
            text: `🚫 *${label}*\n${tagText}, ${violationText} are not allowed here!`,
            mentions: [resolvedSenderJid]
        });
        return true;
    }

    if (mode === 'warn') {
        if (!store.warns[from]) store.warns[from] = {};
        const count = (store.warns[from][warnKey] || 0) + 1;
        store.warns[from][warnKey] = count;
        saveStore();

        console.log(`⚠️ [${label}] Warned ${warnKey} (${count}/${MAX_WARNS})`);

        if (count >= MAX_WARNS) {
            delete store.warns[from][warnKey];
            saveStore();

            await sock.sendMessage(from, {
                text: `🚫 *${label}*\n${tagText} reached *${MAX_WARNS}/${MAX_WARNS}* warnings and has been removed!`,
                mentions: [resolvedSenderJid]
            });

            try {
                await sock.groupParticipantsUpdate(from, [resolvedSenderJid], 'remove');
                console.log(`👢 [${label}] Kicked ${resolvedSenderJid} after ${MAX_WARNS} warns.`);
            } catch (err) {
                console.error(`❌ [${label}] Kick failed:`, err.message);
            }
        } else {
            await sock.sendMessage(from, {
                text: `⚠️ *${label} WARNING (${count}/${MAX_WARNS})*\n${tagText}, do not post ${violationText} here!`,
                mentions: [resolvedSenderJid]
            });
        }
        return true;
    }

    if (mode === 'kick') {
        await sock.sendMessage(from, {
            text: `🚫 *${label}*\n${tagText} was removed for violating group rules!`,
            mentions: [resolvedSenderJid]
        });

        try {
            await sock.groupParticipantsUpdate(from, [resolvedSenderJid], 'remove');
            console.log(`👢 [${label}] Instant kicked ${resolvedSenderJid}`);
        } catch (err) {
            console.error(`❌ [${label}] Kick failed:`, err.message);
        }
        return true;
    }

    return false;
}

async function handleConfigCmd(sock, msg, args, { reply, isOwner, prefix }, storeKey, cmdName, title) {
    const from = msg.key.remoteJid;
    if (!from || !from.endsWith('@g.us')) {
        return reply('⚠️ *This command can only be used inside a group!*');
    }

    const sender = msg.key.participant || msg.key.participantAlt || from;
    const { isSenderAdmin, isOwner: isGrpOwner } = await getGroupRoles(sock, from, sender);

    if (!isOwner && !isGrpOwner && !isSenderAdmin) {
        return reply('⚠️ *Only Group Admins or Bot Owner can configure this!*');
    }

    const p = prefix || '.';
    const sub = (args[0] || '').toLowerCase();
    const validModes = ['delete', 'warn', 'kick', 'off'];

    if (validModes.includes(sub)) {
        store[storeKey][from] = { mode: sub };
        saveStore();
        console.log(`⚙️ [${title}] Group ${from} set to: ${sub.toUpperCase()}`);
        return reply(`✅ *${title}* set to: *${sub.toUpperCase()}*`);
    }

    if (sub === 'on') {
        store[storeKey][from] = { mode: 'delete' };
        saveStore();
        console.log(`⚙️ [${title}] Group ${from} set to: DELETE`);
        return reply(`✅ *${title}* enabled (Mode: *DELETE*)`);
    }

    if (sub === 'resetwarns') {
        store.warns[from] = {};
        saveStore();
        return reply('🗑️ *All warnings in this group have been cleared!*');
    }

    const current = store[storeKey][from]?.mode || 'off';
    return reply(
        `╭━━〔 *🛡️ ${title}* 〕━━╮\n` +
        `┃ *ꜱᴛᴀᴛᴜꜱ:* ${current.toUpperCase()}\n` +
        `╰━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
        `*◈ ᴄᴏᴍᴍᴀɴᴅꜱ:*\n` +
        `• \`${p}${cmdName} delete\` — Delete message only\n` +
        `• \`${p}${cmdName} warn\` — Delete + Warn (${MAX_WARNS} warns = Kick)\n` +
        `• \`${p}${cmdName} kick\` — Delete + Instant Kick\n` +
        `• \`${p}${cmdName} off\` — Disable\n` +
        `• \`${p}${cmdName} resetwarns\` — Clear group warnings`
    );
}

module.exports = [
    {
        command: 'antimentiongrp',
        aliases: ['antigroupmention', 'antistatusmention'],
        category: 'group',

        // Runs on every incoming group message for both antimentiongrp & antistatus
        async before(sock, msg) {
            if (!msg?.message || msg.key?.fromMe) return false;

            const from = msg.key.remoteJid;
            if (!from || !from.endsWith('@g.us')) return false;

            const detected = detectStatusType(msg.message);
            if (!detected) return false;

            const mentionMode = store.mentionGrp[from]?.mode || 'off';
            const statusMode = store.antiStatus[from]?.mode || 'off';

            if (detected === 'mentionGrp' && mentionMode === 'off' && statusMode === 'off') {
                return false;
            }
            if (detected === 'antiStatus' && statusMode === 'off') {
                return false;
            }

            if (isDuplicateMsg(msg.key?.id)) return false;

            const senderJid = msg.key.participant || msg.key.participantAlt || msg.key.senderPn || from;

            if (detected === 'mentionGrp') {
                if (mentionMode !== 'off') {
                    return applyAction(sock, msg, from, senderJid, mentionMode, 'ANTI-MENTION-GRP');
                }
                return applyAction(sock, msg, from, senderJid, statusMode, 'ANTI-STATUS');
            }

            return applyAction(sock, msg, from, senderJid, statusMode, 'ANTI-STATUS');
        },

        async execute(sock, msg, args, ctx) {
            return handleConfigCmd(sock, msg, args, ctx, 'mentionGrp', 'antimentiongrp', 'ANTI-MENTION-GRP');
        }
    },
    {
        command: 'antistatus',
        aliases: ['antigrpstatus', 'nogrpstatus'],
        category: 'group',

        async execute(sock, msg, args, ctx) {
            return handleConfigCmd(sock, msg, args, ctx, 'antiStatus', 'antistatus', 'ANTI-STATUS');
        }
    }
];
