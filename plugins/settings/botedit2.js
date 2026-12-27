// File: plugins/settings/botedit2.js
let dbSync = {};
try {
    dbSync = require('../../lib/dbSync');
} catch {
    try {
        dbSync = require('../lib/dbSync');
    } catch {}
}

const cleanDigits = (val) => String(val || '').split('@')[0].split(':')[0].replace(/\D/g, '');

function persistSettings(activeSettings, config, patch) {
    if (activeSettings && typeof activeSettings === 'object') Object.assign(activeSettings, patch);
    if (config?.settings && typeof config.settings === 'object') Object.assign(config.settings, patch);
    if (typeof config?.saveSettings === 'function') {
        config.saveSettings();
    } else if (typeof dbSync.saveSection === 'function') {
        dbSync.saveSection('settings', config?.settings || activeSettings);
    }
}

// ==========================================
// ⏰ AUTO-MUTE / UNMUTE SCHEDULE STORE (DB Synced)
// ==========================================
let muteSchedules = typeof dbSync.getSection === 'function'
    ? dbSync.getSection('automute_schedules', {})
    : {};

if (typeof dbSync.onSync === 'function') {
    dbSync.onSync('automute_schedules', (fresh) => {
        if (fresh && typeof fresh === 'object') muteSchedules = { ...fresh };
    });
}

function saveMuteSchedules() {
    if (typeof dbSync.saveSection === 'function') {
        dbSync.saveSection('automute_schedules', muteSchedules);
    }
}

function getCurrentISTTime() {
    const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Kolkata',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
    }).formatToParts(new Date());
    const h = parts.find((p) => p.type === 'hour')?.value || '00';
    const m = parts.find((p) => p.type === 'minute')?.value || '00';
    return `${h}:${m}`;
}

function isValidHHMM(str) {
    return /^([01]\d|2[0-3]):([0-5]\d)$/.test(String(str || '').trim());
}

// ==========================================
// 👁️ AUTO STATUS VIEW & ⏰ AUTO-MUTE SCHEDULER
// ==========================================
function ensureStatusListener(sock, activeSettings) {
    if (!sock?.ev) return;
    sock.__noraStatusSettingsRef = activeSettings;
    if (sock.__noraAutoStatusHooked) return;
    sock.__noraAutoStatusHooked = true;

    const handledStatusIds = new Set();

    sock.ev.on('messages.upsert', async ({ messages }) => {
        if (!Array.isArray(messages)) return;
        const settings = sock.__noraStatusSettingsRef || activeSettings || {};
        if (!settings.autoStatusView) return;

        for (const m of messages) {
            try {
                if (!m?.key || m.key.remoteJid !== 'status@broadcast') continue;
                if (m.key.fromMe) continue;
                if (!m.message || m.message.protocolMessage || m.message.reactionMessage) continue;

                const statusId = m.key.id;
                if (!statusId || handledStatusIds.has(statusId)) continue;
                handledStatusIds.add(statusId);
                if (handledStatusIds.size > 300) {
                    handledStatusIds.delete(handledStatusIds.values().next().value);
                }

                await sock.readMessages([m.key]).catch(() => {});
            } catch {}
        }
    });

    // Auto-Mute / Auto-Unmute 60s Ticker (IST)
    if (!sock.__noraAutoMuteInterval) {
        let lastCheckedMinute = '';
        sock.__noraAutoMuteInterval = setInterval(async () => {
            const settings = sock.__noraStatusSettingsRef || activeSettings || {};
            if (settings.autoMute === false) return;

            const nowHHMM = getCurrentISTTime();
            if (nowHHMM === lastCheckedMinute) return;
            lastCheckedMinute = nowHHMM;

            for (const [jid, sch] of Object.entries(muteSchedules || {})) {
                if (!jid.endsWith('@g.us') || !sch) continue;
                try {
                    if (sch.mute && sch.mute === nowHHMM) {
                        await sock.groupSettingUpdate(jid, 'announcement');
                        await sock.sendMessage(jid, { text: `🔒 *ᴀᴜᴛᴏ-ᴍᴜᴛᴇ:* Group closed automatically (${nowHHMM} IST).` }).catch(() => {});
                    }
                    if (sch.unmute && sch.unmute === nowHHMM) {
                        await sock.groupSettingUpdate(jid, 'not_announcement');
                        await sock.sendMessage(jid, { text: `🔓 *ᴀᴜᴛᴏ-ᴜɴᴍᴜᴛᴇ:* Group opened automatically (${nowHHMM} IST).` }).catch(() => {});
                    }
                } catch {}
            }
        }, 30000);
        if (typeof sock.__noraAutoMuteInterval.unref === 'function') {
            sock.__noraAutoMuteInterval.unref();
        }
    }
}

// ==========================================
// 🛡️ ANTI-SPAM & 🤖 ANTI-BOT WATCH HOOK
// ==========================================
const spamTracker = new Map(); // key: `${from}:${senderNumber}` -> timestamps[]
const spamWarned = new Map();

async function isBotGroupAdmin(sock, groupJid) {
    try {
        const meta = await sock.groupMetadata(groupJid);
        const botNum = cleanDigits(sock?.user?.id);
        const botLid = cleanDigits(sock?.user?.lid);
        for (const p of meta?.participants || []) {
            if (p.admin !== 'admin' && p.admin !== 'superadmin') continue;
            const nums = [cleanDigits(p.id), cleanDigits(p.lid), cleanDigits(p.phoneNumber)].filter(Boolean);
            if (nums.includes(botNum) || (botLid && nums.includes(botLid))) return true;
        }
    } catch {}
    return false;
}

async function botedit2Watch(sock, msg, ctx) {
    ensureStatusListener(sock, ctx.activeSettings);
    if (ctx.isProtocolEvent || !ctx.isGroup || msg.key?.fromMe || ctx.isOwner) return;

    const from = ctx.from;
    const sender = ctx.sender;
    const senderNum = ctx.senderNumber;
    const settings = ctx.activeSettings || {};

    // 1. ANTI-BOT (Detects Baileys/MD bot message ID patterns)
    if (settings.antiBot && msg.key?.id) {
        const id = String(msg.key.id);
        const looksLikeBot =
            id.startsWith('BAE5') ||
            id.startsWith('3EB0') ||
            id.startsWith('B1E') ||
            (id.length === 16 && /^[A-F0-9]+$/.test(id));

        if (looksLikeBot) {
            const botAdmin = await isBotGroupAdmin(sock, from);
            if (botAdmin) {
                await sock.sendMessage(from, { delete: msg.key }).catch(() => {});
                await sock.groupParticipantsUpdate(from, [sender], 'remove').catch(() => {});
                await sock.sendMessage(from, {
                    text: `🤖 *ᴀɴᴛɪ-ʙᴏᴛ ᴀᴄᴛɪᴠᴇ!*\nRemoved detected bot @${senderNum}.`,
                    mentions: [sender]
                }).catch(() => {});
            }
            return;
        }
    }

    // 2. ANTI-SPAM (6 messages within 5 seconds)
    if (settings.antiSpam && senderNum) {
        const key = `${from}:${senderNum}`;
        const now = Date.now();
        const arr = (spamTracker.get(key) || []).filter((t) => now - t < 5000);
        arr.push(now);
        spamTracker.set(key, arr);
        if (spamTracker.size > 300) spamTracker.delete(spamTracker.keys().next().value);

        if (arr.length >= 6) {
            spamTracker.set(key, []);
            const lastWarn = spamWarned.get(key) || 0;
            if (now - lastWarn < 10000) return;
            spamWarned.set(key, now);

            await sock.sendMessage(from, { delete: msg.key }).catch(() => {});
            const botAdmin = await isBotGroupAdmin(sock, from);
            if (botAdmin) {
                await sock.groupParticipantsUpdate(from, [sender], 'remove').catch(() => {});
                await sock.sendMessage(from, {
                    text: `🚫 *ᴀɴᴛɪ-ꜱᴘᴀᴍ ᴀᴄᴛɪᴠᴇ!*\n@${senderNum} was removed for flooding/spamming.`,
                    mentions: [sender]
                }).catch(() => {});
            } else {
                await ctx.reply(`⚠️ *@${senderNum} ꜱᴛᴏᴘ ꜱᴘᴀᴍᴍɪɴɢ!*`, { mentions: [sender] }).catch(() => {});
            }
        }
    }
}

// ==========================================
// 📦 EXPORTED COMMANDS
// ==========================================
module.exports = [
    // 1. NOPREFIX (settings)
    {
        command: 'noprefix',
        aliases: ['handler', 'allprefix', 'withoutprefix'],
        category: 'settings',
        watch: botedit2Watch,
        async execute(sock, msg, args, { prefix, activeSettings, config, reply, isOwner }) {
            ensureStatusListener(sock, activeSettings);
            if (!isOwner) return reply('⚠️ *ᴏɴʟʏ ᴏᴡɴᴇʀ / ꜱᴜᴅᴏ ᴄᴀɴ ᴛᴏɢɢʟᴇ ɴᴏ-ᴘʀᴇꜰɪx!*');

            const p = prefix || '.';
            const arg = (args[0] || '').toLowerCase();

            if (arg !== 'on' && arg !== 'off') {
                return reply(
                    `╭━━〔 *⚡ ɴᴏ-ᴘʀᴇꜰɪx ᴍᴏᴅᴇ* 〕━━╮\n` +
                    `┃ *ꜱᴛᴀᴛᴜꜱ:* ${activeSettings?.noPrefix ? 'ON ✅' : 'OFF ❌'}\n` +
                    `╰━━━━━━━━━━━━━━━━━━╯\n` +
                    `_Usage: \`${p}noprefix on\` / \`${p}noprefix off\`_`
                );
            }

            const enabled = arg === 'on';
            persistSettings(activeSettings, config, { noPrefix: enabled });

            return reply(
                enabled
                    ? '✅ *ɴᴏ-ᴘʀᴇꜰɪx ᴇɴᴀʙʟᴇᴅ!* _(Commands work with or without prefix)_'
                    : '❌ *ɴᴏ-ᴘʀᴇꜰɪx ᴅɪꜱᴀʙʟᴇᴅ!* _(Prefix required)_'
            );
        }
    },

    // 2. AUTO STATUS VIEW (settings)
    {
        command: 'astatusview',
        aliases: ['autostatusview', 'autoview', 'statusview'],
        category: 'settings',
        async execute(sock, msg, args, { prefix, activeSettings, config, reply, isOwner }) {
            ensureStatusListener(sock, activeSettings);
            if (!isOwner) return reply('⚠️ *ᴏɴʟʏ ᴏᴡɴᴇʀ / ꜱᴜᴅᴏ ᴄᴀɴ ᴛᴏɢɢʟᴇ ᴀᴜᴛᴏ ꜱᴛᴀᴛᴜꜱ ᴠɪᴇᴡ!*');

            const p = prefix || '.';
            const arg = (args[0] || '').toLowerCase();

            if (arg !== 'on' && arg !== 'off') {
                return reply(
                    `╭━━〔 *👁️ ᴀᴜᴛᴏ ꜱᴛᴀᴛᴜꜱ ᴠɪᴇᴡ* 〕━━╮\n` +
                    `┃ *ꜱᴛᴀᴛᴜꜱ:* ${activeSettings?.autoStatusView ? 'ON ✅' : 'OFF ❌'}\n` +
                    `╰━━━━━━━━━━━━━━━━━━╯\n` +
                    `_Usage: \`${p}astatusview on\` / \`${p}astatusview off\`_`
                );
            }

            const enabled = arg === 'on';
            persistSettings(activeSettings, config, { autoStatusView: enabled });
            sock.__noraStatusSettingsRef = activeSettings;

            return reply(enabled ? '✅ *ᴀᴜᴛᴏ ꜱᴛᴀᴛᴜꜱ ᴠɪᴇᴡ ᴇɴᴀʙʟᴇᴅ!*' : '❌ *ᴀᴜᴛᴏ ꜱᴛᴀᴛᴜꜱ ᴠɪᴇᴡ ᴅɪꜱᴀʙʟᴇᴅ!*');
        }
    },

    // 3. ANTI-SPAM (owner)
    {
        command: 'antispam',
        aliases: ['antiflood', 'nospam'],
        category: 'owner',
        async execute(sock, msg, args, { prefix, activeSettings, config, reply, isOwner }) {
            if (!isOwner) return reply('⚠️ *ᴏɴʟʏ ᴏᴡɴᴇʀ / ꜱᴜᴅᴏ ᴄᴀɴ ᴛᴏɢɢʟᴇ ᴀɴᴛɪ-ꜱᴘᴀᴍ!*');
            const p = prefix || '.';
            const arg = (args[0] || '').toLowerCase();

            if (arg !== 'on' && arg !== 'off') {
                return reply(
                    `╭━━〔 *🚫 ᴀɴᴛɪ-ꜱᴘᴀᴍ* 〕━━╮\n` +
                    `┃ *ꜱᴛᴀᴛᴜꜱ:* ${activeSettings?.antiSpam ? 'ON ✅' : 'OFF ❌'}\n` +
                    `╰━━━━━━━━━━━━━━━╯\n` +
                    `_Usage: \`${p}antispam on\` / \`${p}antispam off\`_`
                );
            }

            const enabled = arg === 'on';
            persistSettings(activeSettings, config, { antiSpam: enabled });
            return reply(enabled ? '✅ *ᴀɴᴛɪ-ꜱᴘᴀᴍ ᴇɴᴀʙʟᴇᴅ!*' : '❌ *ᴀɴᴛɪ-ꜱᴘᴀᴍ ᴅɪꜱᴀʙʟᴇᴅ!*');
        }
    },

    // 4. ANTI-BOT (owner)
    {
        command: 'antibot',
        aliases: ['nobot'],
        category: 'owner',
        async execute(sock, msg, args, { prefix, activeSettings, config, reply, isOwner }) {
            if (!isOwner) return reply('⚠️ *ᴏɴʟʏ ᴏᴡɴᴇʀ / ꜱᴜᴅᴏ ᴄᴀɴ ᴛᴏɢɢʟᴇ ᴀɴᴛɪ-ʙᴏᴛ!*');
            const p = prefix || '.';
            const arg = (args[0] || '').toLowerCase();

            if (arg !== 'on' && arg !== 'off') {
                return reply(
                    `╭━━〔 *🤖 ᴀɴᴛɪ-ʙᴏᴛ* 〕━━╮\n` +
                    `┃ *ꜱᴛᴀᴛᴜꜱ:* ${activeSettings?.antiBot ? 'ON ✅' : 'OFF ❌'}\n` +
                    `╰━━━━━━━━━━━━━━╯\n` +
                    `_Usage: \`${p}antibot on\` / \`${p}antibot off\`_`
                );
            }

            const enabled = arg === 'on';
            persistSettings(activeSettings, config, { antiBot: enabled });
            return reply(enabled ? '✅ *ᴀɴᴛɪ-ʙᴏᴛ ᴇɴᴀʙʟᴇᴅ!*' : '❌ *ᴀɴᴛɪ-ʙᴏᴛ ᴅɪꜱᴀʙʟᴇᴅ!*');
        }
    },

    // 5. AUTO-MUTE (owner)
    {
        command: 'automute',
        aliases: ['amute'],
        category: 'owner',
        async execute(sock, msg, args, { from, isGroup, prefix, activeSettings, config, reply, isOwner }) {
            ensureStatusListener(sock, activeSettings);
            if (!isOwner) return reply('⚠️ *ᴏɴʟʏ ᴏᴡɴᴇʀ / ꜱᴜᴅᴏ ᴄᴀɴ ᴄᴏɴꜰɪɢᴜʀᴇ ᴀᴜᴛᴏ-ᴍᴜᴛᴇ!*');
            const p = prefix || '.';
            const arg = (args[0] || '').trim().toLowerCase();

            if (arg === 'on' || arg === 'off') {
                if (arg === 'off' && isGroup && muteSchedules[from]?.mute) {
                    delete muteSchedules[from].mute;
                    saveMuteSchedules();
                    return reply('❌ *ᴀᴜᴛᴏ-ᴍᴜᴛᴇ ꜱᴄʜᴇᴅᴜʟᴇ ᴄʟᴇᴀʀᴇᴅ ꜰᴏʀ ᴛʜɪꜱ ɢʀᴏᴜᴘ!*');
                }
                const enabled = arg === 'on';
                persistSettings(activeSettings, config, { autoMute: enabled });
                return reply(enabled ? '✅ *ᴀᴜᴛᴏ-ᴍᴜᴛᴇ ꜱᴄʜᴇᴅᴜʟᴇʀ ᴇɴᴀʙʟᴇᴅ!*' : '❌ *ᴀᴜᴛᴏ-ᴍᴜᴛᴇ ꜱᴄʜᴇᴅᴜʟᴇʀ ᴅɪꜱᴀʙʟᴇᴅ!*');
            }

            if (isValidHHMM(arg)) {
                if (!isGroup) return reply('⚠️ *Set schedule time inside a group!*');
                if (!muteSchedules[from]) muteSchedules[from] = {};
                muteSchedules[from].mute = arg;
                saveMuteSchedules();
                persistSettings(activeSettings, config, { autoMute: true });
                return reply(`✅ *ᴀᴜᴛᴏ-ᴍᴜᴛᴇ ꜱᴇᴛ:* Group will close daily at *${arg} IST* 🔒`);
            }

            const cur = isGroup ? (muteSchedules[from]?.mute || 'Not Set') : (activeSettings?.autoMute ? 'ON ✅' : 'OFF ❌');
            return reply(
                `╭━━〔 *🔒 ᴀᴜᴛᴏ-ᴍᴜᴛᴇ* 〕━━╮\n` +
                `┃ *ᴄᴜʀʀᴇɴᴛ:* ${cur}\n` +
                `╰━━━━━━━━━━━━━━━╯\n` +
                `_Ex: \`${p}automute 23:00\` (24h IST)_\n` +
                `_Off: \`${p}automute off\`_`
            );
        }
    },

    // 6. AUTO-UNMUTE (owner)
    {
        command: 'autounmute',
        aliases: ['aunmute'],
        category: 'owner',
        async execute(sock, msg, args, { from, isGroup, prefix, activeSettings, config, reply, isOwner }) {
            ensureStatusListener(sock, activeSettings);
            if (!isOwner) return reply('⚠️ *ᴏɴʟʏ ᴏᴡɴᴇʀ / ꜱᴜᴅᴏ ᴄᴀɴ ᴄᴏɴꜰɪɢᴜʀᴇ ᴀᴜᴛᴏ-ᴜɴᴍᴜᴛᴇ!*');
            const p = prefix || '.';
            const arg = (args[0] || '').trim().toLowerCase();

            if (arg === 'off') {
                if (isGroup && muteSchedules[from]?.unmute) {
                    delete muteSchedules[from].unmute;
                    saveMuteSchedules();
                    return reply('❌ *ᴀᴜᴛᴏ-ᴜɴᴍᴜᴛᴇ ꜱᴄʜᴇᴅᴜʟᴇ ᴄʟᴇᴀʀᴇᴅ ꜰᴏʀ ᴛʜɪꜱ ɢʀᴏᴜᴘ!*');
                }
                return reply('⚠️ *No auto-unmute schedule set for this group.*');
            }

            if (isValidHHMM(arg)) {
                if (!isGroup) return reply('⚠️ *Set schedule time inside a group!*');
                if (!muteSchedules[from]) muteSchedules[from] = {};
                muteSchedules[from].unmute = arg;
                saveMuteSchedules();
                persistSettings(activeSettings, config, { autoMute: true });
                return reply(`✅ *ᴀᴜᴛᴏ-ᴜɴᴍᴜᴛᴇ ꜱᴇᴛ:* Group will open daily at *${arg} IST* 🔓`);
            }

            const cur = isGroup ? (muteSchedules[from]?.unmute || 'Not Set') : 'Group Only';
            return reply(
                `╭━━〔 *🔓 ᴀᴜᴛᴏ-ᴜɴᴍᴜᴛᴇ* 〕━━╮\n` +
                `┃ *ᴄᴜʀʀᴇɴᴛ:* ${cur}\n` +
                `╰━━━━━━━━━━━━━━━━━╯\n` +
                `_Ex: \`${p}autounmute 06:00\` (24h IST)_\n` +
                `_Off: \`${p}autounmute off\`_`
            );
        }
    }
];
