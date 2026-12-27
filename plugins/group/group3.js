// File: plugins/group/group3.js
const { jidNormalizedUser } = require('@whiskeysockets/baileys');

let dbSync = {};
try {
    dbSync = require('../../lib/dbSync');
} catch {
    try {
        dbSync = require('../lib/dbSync');
    } catch {}
}

const DEFAULT_WELCOME =
    `$pp\n` +
    `╭━━〔 *👋 ᴡᴇʟᴄᴏᴍᴇ* 〕━━╮\n` +
    `┃ *👤 ᴜꜱᴇʀ:* @$user\n` +
    `┃ *🏷️ ɢʀᴏᴜᴘ:* $group\n` +
    `┃ *👥 ᴍᴇᴍʙᴇʀꜱ:* $count\n` +
    `┃ *📅 ᴅᴀᴛᴇ:* $date | $time\n` +
    `╰━━━━━━━━━━━━━━━━━━╯\n` +
    `📝 *ᴅᴇꜱᴄ:* $desc`;

const DEFAULT_GOODBYE =
    `$pp\n` +
    `╭━━〔 *👋 ɢᴏᴏᴅʙʏᴇ* 〕━━╮\n` +
    `┃ *👤 ᴜꜱᴇʀ:* @$user\n` +
    `┃ *🏷️ ɢʀᴏᴜᴘ:* $group\n` +
    `┃ *👥 ʀᴇᴍᴀɪɴɪɴɢ:* $count\n` +
    `┃ *📅 ᴅᴀᴛᴇ:* $date | $time\n` +
    `╰━━━━━━━━━━━━━━━━━━╯`;

const DEFAULT_G3 = {
    antiadd: {},
    antikick: {},
    welcome: {},
    goodbye: {},
    warns: {},
    afk: {}
};

function loadG3() {
    const raw = typeof dbSync.getSection === 'function' ? dbSync.getSection('group3_cfg', DEFAULT_G3) : DEFAULT_G3;
    return {
        antiadd: raw?.antiadd && typeof raw.antiadd === 'object' ? { ...raw.antiadd } : {},
        antikick: raw?.antikick && typeof raw.antikick === 'object' ? { ...raw.antikick } : {},
        welcome: raw?.welcome && typeof raw.welcome === 'object' ? { ...raw.welcome } : {},
        goodbye: raw?.goodbye && typeof raw.goodbye === 'object' ? { ...raw.goodbye } : {},
        warns: raw?.warns && typeof raw.warns === 'object' ? { ...raw.warns } : {},
        afk: raw?.afk && typeof raw.afk === 'object' ? { ...raw.afk } : {}
    };
}

let g3 = loadG3();

if (typeof dbSync.onSync === 'function') {
    dbSync.onSync('group3_cfg', (fresh) => {
        if (fresh && typeof fresh === 'object') {
            g3 = {
                antiadd: fresh.antiadd || {},
                antikick: fresh.antikick || {},
                welcome: fresh.welcome || {},
                goodbye: fresh.goodbye || {},
                warns: fresh.warns || {},
                afk: fresh.afk || {}
            };
        }
    });
}

function saveG3() {
    if (typeof dbSync.saveSection === 'function') {
        dbSync.saveSection('group3_cfg', g3);
    }
}

const cleanDigits = (val) => String(val || '').split('@')[0].split(':')[0].replace(/\D/g, '');

function formatDuration(ms) {
    const sec = Math.max(1, Math.floor(ms / 1000));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    if (h > 0) return `${h}h ${m}m ${s}s`;
    if (m > 0) return `${m}m ${s}s`;
    return `${s}s`;
}

function parseRemindTime(str) {
    const m = String(str || '').trim().toLowerCase().match(/^(\d+)(s|m|h|d)$/);
    if (!m) return 0;
    const val = parseInt(m[1], 10);
    const unit = m[2];
    if (unit === 's') return val * 1000;
    if (unit === 'm') return val * 60 * 1000;
    if (unit === 'h') return val * 3600 * 1000;
    if (unit === 'd') return val * 86400 * 1000;
    return 0;
}

function getISTDateTime() {
    const now = new Date();
    const date = new Intl.DateTimeFormat('en-IN', {
        timeZone: 'Asia/Kolkata',
        day: '2-digit',
        month: 'short',
        year: 'numeric'
    }).format(now);
    const time = new Intl.DateTimeFormat('en-IN', {
        timeZone: 'Asia/Kolkata',
        hour: '2-digit',
        minute: '2-digit',
        hour12: true
    }).format(now);
    return { date, time };
}

async function sendFormattedGreet(sock, groupJid, userJid, template, gm) {
    const num = cleanDigits(userJid);
    const groupName = gm?.subject || 'this group';
    const count = gm?.participants?.length || 0;
    const desc = (gm?.desc || 'No description').trim();
    const { date, time } = getISTDateTime();

    const useUserPp = /\$pp\b/i.test(template);
    const useGroupPp = /\$gpp\b/i.test(template);

    const text = String(template)
        .replace(/\$pp\b/gi, '')
        .replace(/\$gpp\b/gi, '')
        .replace(/\$user\b/gi, num)
        .replace(/\$group\b/gi, groupName)
        .replace(/\$count\b/gi, String(count))
        .replace(/\$desc\b/gi, desc)
        .replace(/\$date\b/gi, date)
        .replace(/\$time\b/gi, time)
        .replace(/^\s*\n/, '')
        .trim();

    let ppUrl = '';
    if (useUserPp) {
        ppUrl = await sock.profilePictureUrl(userJid, 'image').catch(() => '');
        if (!ppUrl) ppUrl = await sock.profilePictureUrl(groupJid, 'image').catch(() => '');
    } else if (useGroupPp) {
        ppUrl = await sock.profilePictureUrl(groupJid, 'image').catch(() => '');
    }

    if (ppUrl) {
        await sock.sendMessage(groupJid, {
            image: { url: ppUrl },
            caption: text,
            mentions: [userJid]
        }).catch(async () => {
            await sock.sendMessage(groupJid, { text, mentions: [userJid] }).catch(() => {});
        });
    } else {
        await sock.sendMessage(groupJid, { text, mentions: [userJid] }).catch(() => {});
    }
}

function getContextInfo(msg) {
    const m = msg?.message || {};
    return (
        m.extendedTextMessage?.contextInfo ||
        m.imageMessage?.contextInfo ||
        m.videoMessage?.contextInfo ||
        m.audioMessage?.contextInfo ||
        m.documentMessage?.contextInfo ||
        {}
    );
}

function getTargetJid(msg, args) {
    const ctx = getContextInfo(msg);
    if (ctx.mentionedJid?.length) return ctx.mentionedJid[0];
    if (ctx.participant) return ctx.participant;
    const num = cleanDigits(args[0]);
    if (num && num.length >= 7) return `${num}@s.whatsapp.net`;
    return '';
}

async function checkGroupAdmin(sock, groupJid, senderNumber) {
    try {
        const meta = await sock.groupMetadata(groupJid);
        const participants = meta?.participants || [];
        const botNum = cleanDigits(sock?.user?.id);
        const botLid = cleanDigits(sock?.user?.lid);

        let isBotAdmin = false;
        let isSenderAdmin = false;

        for (const p of participants) {
            const pNums = [cleanDigits(p.id), cleanDigits(p.lid), cleanDigits(p.phoneNumber)].filter(Boolean);
            const admin = p.admin === 'admin' || p.admin === 'superadmin';
            if (!admin) continue;
            if (pNums.includes(botNum) || (botLid && pNums.includes(botLid))) isBotAdmin = true;
            if (pNums.includes(senderNumber)) isSenderAdmin = true;
        }
        return { isBotAdmin, isSenderAdmin, meta };
    } catch {
        return { isBotAdmin: false, isSenderAdmin: false, meta: null };
    }
}

function isOwnerOrBot(sock, jid, config) {
    const num = cleanDigits(jid);
    if (!num) return false;
    const botNum = cleanDigits(sock?.user?.id);
    const botLid = cleanDigits(sock?.user?.lid);
    const ownerNum = cleanDigits(config?.ownerNumber || global.noraConfig?.ownerNumber);
    const sudoList = Array.isArray(global.sudoUsers) ? global.sudoUsers.map(cleanDigits) : [];
    return num === botNum || (botLid && num === botLid) || (ownerNum && num === ownerNum) || sudoList.includes(num);
}

// ==========================================
// 📡 GROUP PARTICIPANTS LISTENER (Anti-Add, Anti-Kick, Welcome, Goodbye)
// ==========================================
function ensureGroup3Listener(sock, config) {
    if (!sock?.ev) return;
    if (sock.__noraGroup3Hooked) return;
    sock.__noraGroup3Hooked = true;

    sock.ev.on('group-participants.update', async (update) => {
        try {
            const { id, participants, action, author } = update || {};
            if (!id || !id.endsWith('@g.us') || !Array.isArray(participants) || !participants.length) return;

            let meta = null;
            const getMeta = async () => {
                if (!meta) meta = await sock.groupMetadata(id).catch(() => null);
                return meta;
            };

            // 1. ANTI-ADD
            if (action === 'add' && g3.antiadd[id]) {
                if (author && !isOwnerOrBot(sock, author, config)) {
                    const toKick = participants.filter((p) => !isOwnerOrBot(sock, p, config));
                    if (toKick.length) {
                        await sock.groupParticipantsUpdate(id, toKick, 'remove').catch(() => {});
                        await sock.sendMessage(id, {
                            text: `🚫 *ᴀɴᴛɪ-ᴀᴅᴅ ᴀᴄᴛɪᴠᴇ!*\n@${cleanDigits(author)} tried to add members. Removed automatically.`,
                            mentions: [author, ...toKick]
                        }).catch(() => {});
                        return;
                    }
                }
            }

            // 2. ANTI-KICK
            if (action === 'remove' && g3.antikick[id]) {
                if (author && !isOwnerOrBot(sock, author, config)) {
                    const authorNum = cleanDigits(author);
                    const kickedOthers = participants.filter((p) => cleanDigits(p) !== authorNum);
                    if (kickedOthers.length) {
                        await sock.groupParticipantsUpdate(id, [author], 'demote').catch(() => {});
                        await sock.groupParticipantsUpdate(id, kickedOthers, 'add').catch(() => {});
                        await sock.sendMessage(id, {
                            text: `🛡️ *ᴀɴᴛɪ-ᴋɪᴄᴋ ᴀᴄᴛɪᴠᴇ!*\n@${authorNum} kicked member(s) without permission and has been demoted.`,
                            mentions: [author, ...kickedOthers]
                        }).catch(() => {});
                        return;
                    }
                }
            }

            // 3. WELCOME
            if (action === 'add' && g3.welcome[id]?.enabled) {
                const gm = await getMeta();
                const tpl = g3.welcome[id].text || DEFAULT_WELCOME;
                for (const p of participants) {
                    await sendFormattedGreet(sock, id, p, tpl, gm);
                }
            }

            // 4. GOODBYE
            if (action === 'remove' && g3.goodbye[id]?.enabled) {
                const gm = await getMeta();
                const tpl = g3.goodbye[id].text || DEFAULT_GOODBYE;
                for (const p of participants) {
                    await sendFormattedGreet(sock, id, p, tpl, gm);
                }
            }
        } catch (err) {
            console.error('❌ [GROUP3 LISTENER]:', err.message);
        }
    });
}

// ==========================================
// 💤 AFK WATCH HOOK
// ==========================================
const afkReplyCooldown = new Map();

async function handleAfkWatch(sock, msg, ctx) {
    ensureGroup3Listener(sock, ctx.config);
    if (ctx.isProtocolEvent || !Object.keys(g3.afk).length) return;

    const senderNum = ctx.senderNumber;

    if (senderNum && g3.afk[senderNum] && !(ctx.isCmd && ctx.cmd === 'afk')) {
        const data = g3.afk[senderNum];
        delete g3.afk[senderNum];
        saveG3();
        const dur = formatDuration(Date.now() - (data.since || Date.now()));
        await ctx.reply(`👋 *ᴡᴇʟᴄᴏᴍᴇ ʙᴀᴄᴋ @${senderNum}!*\n_You were AFK for ${dur}._`, { mentions: [ctx.sender] }).catch(() => {});
    }

    if (msg.key?.fromMe) return;

    const info = getContextInfo(msg);
    const targets = new Set();
    if (Array.isArray(info.mentionedJid)) info.mentionedJid.forEach((j) => targets.add(j));
    if (info.participant) targets.add(info.participant);

    const now = Date.now();
    for (const jid of targets) {
        const num = cleanDigits(jid);
        if (!num || num === senderNum || !g3.afk[num]) continue;

        const cdKey = `${ctx.from}:${num}`;
        if (now - (afkReplyCooldown.get(cdKey) || 0) < 15000) continue;
        afkReplyCooldown.set(cdKey, now);

        const data = g3.afk[num];
        const dur = formatDuration(now - (data.since || now));
        await ctx.reply(
            `💤 *@${num} ɪꜱ ᴄᴜʀʀᴇɴᴛʟʏ ᴀꜰᴋ*\n` +
            `▸ *ʀᴇᴀꜱᴏɴ:* ${data.reason || 'Busy'}\n` +
            `▸ *ꜱɪɴᴄᴇ:* ${dur} ago`,
            { mentions: [jid] }
        ).catch(() => {});
    }
}

// ==========================================
// 📦 EXPORTED COMMANDS
// ==========================================
module.exports = [
    // 1. ANTI-ADD (group)
    {
        command: 'antiadd',
        aliases: ['noAdd'],
        category: 'group',
        watch: handleAfkWatch,
        async execute(sock, msg, args, { from, isGroup, isOwner, senderNumber, prefix, config, reply }) {
            ensureGroup3Listener(sock, config);
            if (!isGroup) return reply('⚠️ *ᴛʜɪꜱ ᴄᴏᴍᴍᴀɴᴅ ɪꜱ ꜰᴏʀ ɢʀᴏᴜᴘꜱ ᴏɴʟʏ!*');
            const { isBotAdmin, isSenderAdmin } = await checkGroupAdmin(sock, from, senderNumber);
            if (!isSenderAdmin && !isOwner) return reply('⚠️ *ᴏɴʟʏ ɢʀᴏᴜᴘ ᴀᴅᴍɪɴꜱ ᴄᴀɴ ᴜꜱᴇ ᴛʜɪꜱ!*');
            if (!isBotAdmin) return reply('⚠️ *ᴍᴀᴋᴇ ᴍᴇ ᴀᴅᴍɪɴ ꜰɪʀꜱᴛ!*');

            const p = prefix || '.';
            const arg = (args[0] || '').toLowerCase();
            if (arg !== 'on' && arg !== 'off') {
                return reply(`*🚫 ᴀɴᴛɪ-ᴀᴅᴅ:* ${g3.antiadd[from] ? 'ON ✅' : 'OFF ❌'}\n_Usage: \`${p}antiadd on\` / \`${p}antiadd off\`_`);
            }
            g3.antiadd[from] = arg === 'on';
            saveG3();
            return reply(g3.antiadd[from] ? '✅ *ᴀɴᴛɪ-ᴀᴅᴅ ᴇɴᴀʙʟᴇᴅ!* _(Unauthorized additions will be removed)_' : '❌ *ᴀɴᴛɪ-ᴀᴅᴅ ᴅɪꜱᴀʙʟᴇᴅ!*');
        }
    },

    // 2. ANTI-KICK (group)
    {
        command: 'antikick',
        aliases: ['nokick'],
        category: 'group',
        async execute(sock, msg, args, { from, isGroup, isOwner, senderNumber, prefix, config, reply }) {
            ensureGroup3Listener(sock, config);
            if (!isGroup) return reply('⚠️ *ᴛʜɪꜱ ᴄᴏᴍᴍᴀɴᴅ ɪꜱ ꜰᴏʀ ɢʀᴏᴜᴘꜱ ᴏɴʟʏ!*');
            const { isBotAdmin, isSenderAdmin } = await checkGroupAdmin(sock, from, senderNumber);
            if (!isSenderAdmin && !isOwner) return reply('⚠️ *ᴏɴʟʏ ɢʀᴏᴜᴘ ᴀᴅᴍɪɴꜱ ᴄᴀɴ ᴜꜱᴇ ᴛʜɪꜱ!*');
            if (!isBotAdmin) return reply('⚠️ *ᴍᴀᴋᴇ ᴍᴇ ᴀᴅᴍɪɴ ꜰɪʀꜱᴛ!*');

            const p = prefix || '.';
            const arg = (args[0] || '').toLowerCase();
            if (arg !== 'on' && arg !== 'off') {
                return reply(`*🛡️ ᴀɴᴛɪ-ᴋɪᴄᴋ:* ${g3.antikick[from] ? 'ON ✅' : 'OFF ❌'}\n_Usage: \`${p}antikick on\` / \`${p}antikick off\`_`);
            }
            g3.antikick[from] = arg === 'on';
            saveG3();
            return reply(g3.antikick[from] ? '✅ *ᴀɴᴛɪ-ᴋɪᴄᴋ ᴇɴᴀʙʟᴇᴅ!* _(Unauthorized kickers will be demoted)_' : '❌ *ᴀɴᴛɪ-ᴋɪᴄᴋ ᴅɪꜱᴀʙʟᴇᴅ!*');
        }
    },

    // 3. POLL / VOTE (group)
    {
        command: 'poll',
        aliases: ['vote'],
        category: 'group',
        async execute(sock, msg, args, { from, prefix, reply }) {
            const p = prefix || '.';
            const raw = args.join(' ').trim();
            if (!raw || !raw.includes('|')) {
                return reply(
                    `📊 *ᴄʀᴇᴀᴛᴇ ᴀ ᴘᴏʟʟ / ᴠᴏᴛᴇ*\n` +
                    `_Usage: \`${p}poll Question | Option 1 | Option 2 | Option 3\`_`
                );
            }
            const parts = raw.split('|').map((s) => s.trim()).filter(Boolean);
            if (parts.length < 3) return reply('⚠️ *Provide a question and at least 2 options separated by `|`!*');

            const name = parts[0];
            const values = parts.slice(1, 13);

            await sock.sendMessage(from, {
                poll: { name, values, selectableCount: 1 }
            }, { quoted: msg });
        }
    },

    // 4. WARN (group)
    {
        command: 'warn',
        category: 'group',
        async execute(sock, msg, args, { from, isGroup, isOwner, senderNumber, config, reply }) {
            if (!isGroup) return reply('⚠️ *ᴛʜɪꜱ ᴄᴏᴍᴍᴀɴᴅ ɪꜱ ꜰᴏʀ ɢʀᴏᴜᴘꜱ ᴏɴʟʏ!*');
            const { isBotAdmin, isSenderAdmin } = await checkGroupAdmin(sock, from, senderNumber);
            if (!isSenderAdmin && !isOwner) return reply('⚠️ *ᴏɴʟʏ ɢʀᴏᴜᴘ ᴀᴅᴍɪɴꜱ ᴄᴀɴ ᴡᴀʀɴ ᴍᴇᴍʙᴇʀꜱ!*');

            const target = getTargetJid(msg, args);
            if (!target) return reply('⚠️ *Reply to or mention a user to warn!*');
            if (isOwnerOrBot(sock, target, config)) return reply('⚠️ *Cannot warn Owner or Bot!*');

            const tNum = cleanDigits(target);
            const reason = args.filter((a) => !a.includes('@') && cleanDigits(a) !== tNum).join(' ').trim() || 'No reason';

            if (!g3.warns[from]) g3.warns[from] = {};
            const cur = g3.warns[from][tNum] || { count: 0, reasons: [] };
            cur.count += 1;
            cur.reasons.push(reason);
            g3.warns[from][tNum] = cur;
            saveG3();

            const maxW = 3;
            if (cur.count >= maxW) {
                delete g3.warns[from][tNum];
                saveG3();
                if (isBotAdmin) {
                    await sock.groupParticipantsUpdate(from, [target], 'remove').catch(() => {});
                    return reply(`🚫 *@${tNum} ʀᴇᴀᴄʜᴇᴅ ${maxW}/${maxW} ᴡᴀʀɴꜱ — ᴋɪᴄᴋᴇᴅ!*`, { mentions: [target] });
                }
                return reply(`⚠️ *@${tNum} ʀᴇᴀᴄʜᴇᴅ ${maxW}/${maxW} ᴡᴀʀɴꜱ!* _(Make me admin to auto-kick)_`, { mentions: [target] });
            }

            return reply(
                `⚠️ *ᴡᴀʀɴɪɴɢ (${cur.count}/${maxW})*\n` +
                `▸ *ᴜꜱᴇʀ:* @${tNum}\n` +
                `▸ *ʀᴇᴀꜱᴏɴ:* ${reason}`,
                { mentions: [target] }
            );
        }
    },

    // 5. WARNS (group)
    {
        command: 'warns',
        aliases: ['checkwarn', 'warnlist'],
        category: 'group',
        async execute(sock, msg, args, { from, isGroup, sender, senderNumber, reply }) {
            if (!isGroup) return reply('⚠️ *ᴛʜɪꜱ ᴄᴏᴍᴍᴀɴᴅ ɪꜱ ꜰᴏʀ ɢʀᴏᴜᴘꜱ ᴏɴʟʏ!*');
            const target = getTargetJid(msg, args) || sender;
            const tNum = cleanDigits(target) || senderNumber;
            const cur = g3.warns[from]?.[tNum];

            if (!cur || !cur.count) {
                return reply(`✅ *@${tNum} ʜᴀꜱ 0/3 ᴡᴀʀɴɪɴɢꜱ.*`, { mentions: [target] });
            }
            const list = (cur.reasons || []).map((r, i) => `  ${i + 1}. ${r}`).join('\n');
            return reply(`⚠️ *@${tNum} — ᴡᴀʀɴꜱ: ${cur.count}/3*\n${list}`, { mentions: [target] });
        }
    },

    // 6. RESETWARN (group)
    {
        command: 'resetwarn',
        aliases: ['clearwarn', 'delwarn'],
        category: 'group',
        async execute(sock, msg, args, { from, isGroup, isOwner, senderNumber, reply }) {
            if (!isGroup) return reply('⚠️ *ᴛʜɪꜱ ᴄᴏᴍᴍᴀɴᴅ ɪꜱ ꜰᴏʀ ɢʀᴏᴜᴘꜱ ᴏɴʟʏ!*');
            const { isSenderAdmin } = await checkGroupAdmin(sock, from, senderNumber);
            if (!isSenderAdmin && !isOwner) return reply('⚠️ *ᴏɴʟʏ ɢʀᴏᴜᴘ ᴀᴅᴍɪɴꜱ ᴄᴀɴ ʀᴇꜱᴇᴛ ᴡᴀʀɴꜱ!*');

            const target = getTargetJid(msg, args);
            if (!target) return reply('⚠️ *Reply to or mention a user to reset warns!*');

            const tNum = cleanDigits(target);
            if (g3.warns[from]?.[tNum]) {
                delete g3.warns[from][tNum];
                saveG3();
            }
            return reply(`✅ *ᴡᴀʀɴɪɴɢꜱ ʀᴇꜱᴇᴛ ꜰᴏʀ @${tNum}!*`, { mentions: [target] });
        }
    },

    // 7. WELCOME (group — Full Custom $ Variables + $pp/$gpp + test)
    {
        command: 'welcome',
        category: 'group',
        async execute(sock, msg, args, { from, sender, isGroup, isOwner, senderNumber, prefix, config, reply }) {
            ensureGroup3Listener(sock, config);
            if (!isGroup) return reply('⚠️ *ᴛʜɪꜱ ᴄᴏᴍᴍᴀɴᴅ ɪꜱ ꜰᴏʀ ɢʀᴏᴜᴘꜱ ᴏɴʟʏ!*');
            const { isSenderAdmin, meta } = await checkGroupAdmin(sock, from, senderNumber);
            if (!isSenderAdmin && !isOwner) return reply('⚠️ *ᴏɴʟʏ ɢʀᴏᴜᴘ ᴀᴅᴍɪɴꜱ ᴄᴀɴ ᴄᴏɴꜰɪɢᴜʀᴇ ᴡᴇʟᴄᴏᴍᴇ!*');

            const p = prefix || '.';
            const sub = (args[0] || '').toLowerCase();
            if (!g3.welcome[from]) g3.welcome[from] = { enabled: false, text: DEFAULT_WELCOME };

            if (sub === 'on' || sub === 'off') {
                g3.welcome[from].enabled = sub === 'on';
                saveG3();
                return reply(g3.welcome[from].enabled ? '✅ *ᴡᴇʟᴄᴏᴍᴇ ᴍᴇꜱꜱᴀɢᴇ ᴇɴᴀʙʟᴇᴅ!*' : '❌ *ᴡᴇʟᴄᴏᴍᴇ ᴍᴇꜱꜱᴀɢᴇ ᴅɪꜱᴀʙʟᴇᴅ!*');
            }
            if (sub === 'set') {
                const txt = args.slice(1).join(' ').trim();
                if (!txt) return reply(`⚠️ *Ex:* \`${p}welcome set $pp Welcome @$user to $group! Members: $count\``);
                g3.welcome[from].text = txt;
                g3.welcome[from].enabled = true;
                saveG3();
                return reply('✅ *ᴄᴜꜱᴛᴏᴍ ᴡᴇʟᴄᴏᴍᴇ ᴍᴇꜱꜱᴀɢᴇ ꜱᴀᴠᴇᴅ!*');
            }
            if (sub === 'reset') {
                g3.welcome[from].text = DEFAULT_WELCOME;
                saveG3();
                return reply('✅ *ᴡᴇʟᴄᴏᴍᴇ ᴍᴇꜱꜱᴀɢᴇ ʀᴇꜱᴇᴛ ᴛᴏ ᴅᴇꜰᴀᴜʟᴛ!*');
            }
            if (sub === 'test') {
                const tpl = g3.welcome[from].text || DEFAULT_WELCOME;
                return await sendFormattedGreet(sock, from, sender, tpl, meta);
            }

            return reply(
                `╭━━〔 *👋 ᴡᴇʟᴄᴏᴍᴇ ꜱᴇᴛᴛɪɴɢꜱ* 〕━━╮\n` +
                `┃ *ꜱᴛᴀᴛᴜꜱ:* ${g3.welcome[from].enabled ? 'ON ✅' : 'OFF ❌'}\n` +
                `╰━━━━━━━━━━━━━━━━━━━━━━╯\n` +
                `*Commands:*\n` +
                `• \`${p}welcome on\` / \`off\`\n` +
                `• \`${p}welcome set <text>\`\n` +
                `• \`${p}welcome test\` _(preview)_\n` +
                `• \`${p}welcome reset\`\n\n` +
                `*Variables:*\n` +
                `\`$user\` \`$group\` \`$count\` \`$desc\` \`$date\` \`$time\` \`$pp\` _(user DP)_ \`$gpp\` _(group DP)_`
            );
        }
    },

    // 8. GOODBYE (group — Full Custom $ Variables + $pp/$gpp + test)
    {
        command: 'goodbye',
        aliases: ['bye', 'left'],
        category: 'group',
        async execute(sock, msg, args, { from, sender, isGroup, isOwner, senderNumber, prefix, config, reply }) {
            ensureGroup3Listener(sock, config);
            if (!isGroup) return reply('⚠️ *ᴛʜɪꜱ ᴄᴏᴍᴍᴀɴᴅ ɪꜱ ꜰᴏʀ ɢʀᴏᴜᴘꜱ ᴏɴʟʏ!*');
            const { isSenderAdmin, meta } = await checkGroupAdmin(sock, from, senderNumber);
            if (!isSenderAdmin && !isOwner) return reply('⚠️ *ᴏɴʟʏ ɢʀᴏᴜᴘ ᴀᴅᴍɪɴꜱ ᴄᴀɴ ᴄᴏɴꜰɪɢᴜʀᴇ ɢᴏᴏᴅʙʏᴇ!*');

            const p = prefix || '.';
            const sub = (args[0] || '').toLowerCase();
            if (!g3.goodbye[from]) g3.goodbye[from] = { enabled: false, text: DEFAULT_GOODBYE };

            if (sub === 'on' || sub === 'off') {
                g3.goodbye[from].enabled = sub === 'on';
                saveG3();
                return reply(g3.goodbye[from].enabled ? '✅ *ɢᴏᴏᴅʙʏᴇ ᴍᴇꜱꜱᴀɢᴇ ᴇɴᴀʙʟᴇᴅ!*' : '❌ *ɢᴏᴏᴅʙʏᴇ ᴍᴇꜱꜱᴀɢᴇ ᴅɪꜱᴀʙʟᴇᴅ!*');
            }
            if (sub === 'set') {
                const txt = args.slice(1).join(' ').trim();
                if (!txt) return reply(`⚠️ *Ex:* \`${p}goodbye set $pp Bye @$user from $group! Remaining: $count\``);
                g3.goodbye[from].text = txt;
                g3.goodbye[from].enabled = true;
                saveG3();
                return reply('✅ *ᴄᴜꜱᴛᴏᴍ ɢᴏᴏᴅʙʏᴇ ᴍᴇꜱꜱᴀɢᴇ ꜱᴀᴠᴇᴅ!*');
            }
            if (sub === 'reset') {
                g3.goodbye[from].text = DEFAULT_GOODBYE;
                saveG3();
                return reply('✅ *ɢᴏᴏᴅʙʏᴇ ᴍᴇꜱꜱᴀɢᴇ ʀᴇꜱᴇᴛ ᴛᴏ ᴅᴇꜰᴀᴜʟᴛ!*');
            }
            if (sub === 'test') {
                const tpl = g3.goodbye[from].text || DEFAULT_GOODBYE;
                return await sendFormattedGreet(sock, from, sender, tpl, meta);
            }

            return reply(
                `╭━━〔 *👋 ɢᴏᴏᴅʙʏᴇ ꜱᴇᴛᴛɪɴɢꜱ* 〕━━╮\n` +
                `┃ *ꜱᴛᴀᴛᴜꜱ:* ${g3.goodbye[from].enabled ? 'ON ✅' : 'OFF ❌'}\n` +
                `╰━━━━━━━━━━━━━━━━━━━━━━╯\n` +
                `*Commands:*\n` +
                `• \`${p}goodbye on\` / \`off\`\n` +
                `• \`${p}goodbye set <text>\`\n` +
                `• \`${p}goodbye test\` _(preview)_\n` +
                `• \`${p}goodbye reset\`\n\n` +
                `*Variables:*\n` +
                `\`$user\` \`$group\` \`$count\` \`$desc\` \`$date\` \`$time\` \`$pp\` _(user DP)_ \`$gpp\` _(group DP)_`
            );
        }
    },

    // 9. AFK (Category: general)
    {
        command: 'afk',
        category: 'general',
        async execute(sock, msg, args, { sender, senderNumber, reply }) {
            const reason = args.join(' ').trim() || 'Busy';
            g3.afk[senderNumber] = { reason, since: Date.now() };
            saveG3();
            return reply(
                `💤 *@${senderNumber} ɪꜱ ɴᴏᴡ ᴀꜰᴋ!*\n` +
                `▸ *ʀᴇᴀꜱᴏɴ:* ${reason}`,
                { mentions: [sender] }
            );
        }
    },

    // 10. REMIND (Category: general — Owner Only)
    {
        command: 'remind',
        aliases: ['reminder', 'timer'],
        category: 'general',
        async execute(sock, msg, args, { from, sender, senderNumber, isOwner, prefix, footerText, reply }) {
            if (!isOwner) return reply('⚠️ *ᴏɴʟʏ ᴏᴡɴᴇʀ / ꜱᴜᴅᴏ ᴄᴀɴ ᴜꜱᴇ .ʀᴇᴍɪɴᴅ!*');
            const p = prefix || '.';
            const timeStr = (args[0] || '').trim();
            const ms = parseRemindTime(timeStr);
            const note = args.slice(1).join(' ').trim();

            if (!ms || !note) {
                return reply(
                    `⏰ *ꜱᴇᴛ ᴀ ʀᴇᴍɪɴᴅᴇʀ*\n` +
                    `_Usage: \`${p}remind <time> <message>\`_\n` +
                    `_Ex: \`${p}remind 10m Check server\` (s/m/h/d)_`
                );
            }
            if (ms > 24 * 3600 * 1000) {
                return reply('⚠️ *Max reminder duration is 24h!*');
            }

            await reply(`✅ *ʀᴇᴍɪɴᴅᴇʀ ꜱᴇᴛ ꜰᴏʀ ${timeStr}!*\n▸ *ɴᴏᴛᴇ:* ${note}`);

            const t = setTimeout(async () => {
                await sock.sendMessage(from, {
                    text: `⏰ *ʀᴇᴍɪɴᴅᴇʀ ꜰᴏʀ @${senderNumber}!*\n\n▸ ${note}${footerText || ''}`,
                    mentions: [sender]
                }, { quoted: msg }).catch(() => {});
            }, ms);
            if (typeof t.unref === 'function') t.unref();
        }
    }
];
