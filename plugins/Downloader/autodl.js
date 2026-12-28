// File: plugins/downloader/autodl.js
const axios = require('axios');
const { getSection, saveSection, onSync } = require('../../lib/dbSync');

const API_BASES = [
    (process.env.NORA_API || 'https://nora-api-3u2w.onrender.com').replace(/\/+$/, ''),
    (process.env.KIRAXMD_API || 'https://kiraxmd-api.onrender.com').replace(/\/+$/, '')
].filter((v, i, a) => v && a.indexOf(v) === i);

const NORA_FOOTER = '\n\n_ᴘᴏᴡᴇʀᴇᴅ ʙʏ ɴᴏʀᴀ x ᴍᴅ_';
const CALM_ERROR = '⚠️ Something went wrong. Please try again in a moment.';
const MAX_RETRIES = 3;

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// 💾 Unified DB (nora_database.json + MongoDB)
const DEFAULT_DL = {
    allDms: false,
    allGroups: false,
    chats: [] // Specific chat/group JIDs where ".autodl on" was run
};

let dlCfg = Object.assign({}, DEFAULT_DL, getSection('autodl', DEFAULT_DL));
if (!Array.isArray(dlCfg.chats)) dlCfg.chats = [];

onSync('autodl', (fresh) => {
    if (fresh && typeof fresh === 'object') {
        dlCfg = {
            allDms: Boolean(fresh.allDms),
            allGroups: Boolean(fresh.allGroups),
            chats: Array.isArray(fresh.chats) ? fresh.chats : []
        };
    }
});

function saveCfg() {
    saveSection('autodl', dlCfg);
}

function isEnabledForChat(from) {
    if (!from || from === 'status@broadcast') return false;
    if (dlCfg.chats.includes(from)) return true;
    const isGroup = from.endsWith('@g.us');
    if (isGroup && dlCfg.allGroups) return true;
    if (!isGroup && dlCfg.allDms) return true;
    return false;
}

function unwrapMsg(m) {
    if (!m) return null;
    if (m.deviceSentMessage) return unwrapMsg(m.deviceSentMessage.message);
    if (m.ephemeralMessage) return unwrapMsg(m.ephemeralMessage.message);
    if (m.viewOnceMessage) return unwrapMsg(m.viewOnceMessage.message);
    if (m.viewOnceMessageV2) return unwrapMsg(m.viewOnceMessageV2.message);
    return m;
}

function extractText(msg) {
    const m = unwrapMsg(msg?.message);
    if (!m) return '';
    return (
        m.conversation ||
        m.extendedTextMessage?.text ||
        m.imageMessage?.caption ||
        m.videoMessage?.caption ||
        ''
    ).trim();
}

async function sendCalmError(sock, from, msg) {
    try {
        await sock.sendMessage(from, { react: { text: '❌', key: msg.key } });
        await sock.sendMessage(from, { text: CALM_ERROR }, { quoted: msg });
    } catch {}
}

async function withRetry(fn, retries = MAX_RETRIES) {
    for (let attempt = 1; attempt <= retries; attempt++) {
        try {
            return await fn();
        } catch (err) {
            if (attempt >= retries) throw err;
            await sleep(1500);
        }
    }
}

// 🔗 Platform Detectors + Existing Plugin Aliases + API Fallback
const PLATFORMS = [
    {
        name: 'Instagram',
        regex: /https?:\/\/(?:www\.)?(?:instagram\.com\/(?:reel|reels|p|tv|stories)\/\S+|instagr\.am\/\S+)/i,
        cmdAliases: ['ig', 'insta', 'instagram', 'igdl'],
        apiPath: '/api/igdl?url='
    },
    {
        name: 'TikTok',
        regex: /https?:\/\/(?:(?:www|vm|vt|m)\.)?tiktok\.com\/\S+/i,
        cmdAliases: ['tt', 'tiktok', 'ttdl'],
        apiPath: '/api/tiktok?url='
    },
    {
        name: 'Facebook',
        regex: /https?:\/\/(?:(?:www|m|web)\.)?(?:facebook\.com\/\S+|fb\.watch\/\S+|fb\.gg\/\S+)/i,
        cmdAliases: ['fb', 'fbdl', 'facebook'],
        apiPath: '/api/fbdl?url='
    },
    {
        name: 'YouTube',
        regex: /https?:\/\/(?:(?:www|m)\.)?(?:youtube\.com\/(?:watch\?v=|shorts\/)\S+|youtu\.be\/\S+)/i,
        cmdAliases: ['ytmp4', 'ytv', 'yt', 'video'],
        apiPath: '/api/ytv2?quality=720&url='
    },
    {
        name: 'X / Twitter',
        regex: /https?:\/\/(?:(?:www|mobile)\.)?(?:twitter\.com|x\.com)\/\S+\/status\/\d+\S*/i,
        cmdAliases: ['x', 'twitter', 'twdl', 'xdl'],
        apiPath: '/api/twitter?url='
    },
    {
        name: 'Threads',
        regex: /https?:\/\/(?:www\.)?(?:threads\.net|threads\.com)\/\S+/i,
        cmdAliases: ['threads', 'thdl'],
        apiPath: '/api/threads?url='
    },
    {
        name: 'Snapchat',
        regex: /https?:\/\/(?:www\.)?(?:snapchat\.com\/(?:spotlight|t|add)\/\S+|t\.snapchat\.com\/\S+)/i,
        cmdAliases: ['snap', 'snapchat', 'snapdl'],
        apiPath: '/api/snapchat?url=',
        future: true
    }
];

// Prevent duplicate triggers on same chat+url within 15s
const recentHits = new Map();

function isDuplicate(from, url) {
    const key = `${from}:${url}`;
    const now = Date.now();
    if (recentHits.has(key) && now - recentHits.get(key) < 15000) return true;
    recentHits.set(key, now);
    if (recentHits.size > 200) {
        const first = recentHits.keys().next().value;
        recentHits.delete(first);
    }
    return false;
}

async function fallbackApiDownload(sock, msg, from, platform, url) {
    let mediaUrl = null;
    let lastErr = null;

    for (const base of API_BASES) {
        try {
            const { data } = await axios.get(`${base}${platform.apiPath}${encodeURIComponent(url)}`, { timeout: 30000 });
            const res = data?.result || data?.data || data;
            const candidate =
                res?.download ||
                res?.stream_url ||
                res?.url ||
                res?.video ||
                res?.hd ||
                res?.sd ||
                res?.download_url ||
                (Array.isArray(res) ? (res[0]?.url || res[0]?.video) : null);

            if (candidate && typeof candidate === 'string') {
                mediaUrl = candidate;
                break;
            }
        } catch (err) {
            lastErr = err;
        }
    }

    if (!mediaUrl) throw lastErr || new Error('empty');

    const isImage = /\.(jpg|jpeg|png|webp)(\?|$)/i.test(mediaUrl);
    if (isImage) {
        await sock.sendMessage(from, { image: { url: mediaUrl }, caption: `*📥 ${platform.name}*${NORA_FOOTER}` }, { quoted: msg });
    } else {
        await sock.sendMessage(from, { video: { url: mediaUrl }, mimetype: 'video/mp4', caption: `*📥 ${platform.name}*${NORA_FOOTER}` }, { quoted: msg });
    }
}

module.exports = [
    {
        command: 'autodl',
        aliases: ['adl', 'autodownload'],
        category: 'downloader',

        // 🤖 Auto-detect links in messages (including fromMe)
        async before(sock, msg, extra = {}) {
            if (msg?.key?.id && String(msg.key.id).startsWith('BAE5')) return false;

            const from = msg?.key?.remoteJid;
            if (!isEnabledForChat(from)) return false;

            const text = extractText(msg);
            if (!text || !text.includes('http')) return false;

            let matchedPlatform = null;
            let matchedUrl = null;

            for (const p of PLATFORMS) {
                const m = text.match(p.regex);
                if (m) {
                    matchedPlatform = p;
                    matchedUrl = m[0];
                    break;
                }
            }

            if (!matchedPlatform || !matchedUrl) return false;
            if (isDuplicate(from, matchedUrl)) return false;

            // 1️⃣ Delegate to an existing installed downloader plugin if present (with 3 retries)
            const cmds = extra.commands;
            if (cmds && typeof cmds.get === 'function') {
                for (const alias of matchedPlatform.cmdAliases) {
                    const plugin = cmds.get(alias);
                    if (plugin && typeof plugin.execute === 'function') {
                        await sock.sendMessage(from, { react: { text: '📥', key: msg.key } }).catch(() => {});
                        try {
                            await withRetry(() => plugin.execute(sock, msg, [matchedUrl], {
                                ...extra,
                                prefix: extra.prefix || '.'
                            }));
                            await sock.sendMessage(from, { react: { text: '✅', key: msg.key } }).catch(() => {});
                            return true;
                        } catch {
                            await sendCalmError(sock, from, msg);
                            return true;
                        }
                    }
                }
            }

            if (matchedPlatform.future) return false;

            // 2️⃣ Direct API Fallback (with 3 retries)
            try {
                await sock.sendMessage(from, { react: { text: '📥', key: msg.key } }).catch(() => {});
                await withRetry(() => fallbackApiDownload(sock, msg, from, matchedPlatform, matchedUrl));
                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } }).catch(() => {});
                return true;
            } catch {
                await sendCalmError(sock, from, msg);
                return true;
            }
        },

        // ⚙️ Control Command: .autodl on | .autodl on groups | .autodl on dms | .autodl off
        async execute(sock, msg, args, { reply, isOwner, prefix }) {
            if (!isOwner) return reply('⚠️ *ᴏɴʟʏ ᴏᴡɴᴇʀ / ꜱᴜᴅᴏ ᴄᴀɴ ᴄᴏɴꜰɪɢᴜʀᴇ ᴀᴜᴛᴏ-ᴅʟ!*');

            const from = msg.key.remoteJid;
            const tokens = args.map(a => a.toLowerCase());
            const p = prefix || '.';

            if (!tokens.length || tokens[0] === 'status') {
                const hereActive = isEnabledForChat(from);
                return reply(
                    `*📥 ᴀᴜᴛᴏ-ᴅᴏᴡɴʟᴏᴀᴅᴇʀ ꜱᴛᴀᴛᴜꜱ*\n` +
                    `• *ʜᴇʀᴇ:* ${hereActive ? 'ON ✅' : 'OFF ❌'}\n` +
                    `• *ᴀʟʟ ɢʀᴏᴜᴘꜱ:* ${dlCfg.allGroups ? 'ON ✅' : 'OFF ❌'}\n` +
                    `• *ᴀʟʟ ᴅᴍꜱ:* ${dlCfg.allDms ? 'ON ✅' : 'OFF ❌'}\n` +
                    `• *ꜱᴘᴇᴄɪꜰɪᴄ ᴄʜᴀᴛꜱ:* ${dlCfg.chats.length}\n\n` +
                    `_Usage:_\n` +
                    `• \`${p}autodl on\` — ON for this chat/group only\n` +
                    `• \`${p}autodl on groups\` — ON for all groups\n` +
                    `• \`${p}autodl on dms\` — ON for all DMs\n` +
                    `• \`${p}autodl off\` — OFF here (or \`${p}autodl off all\`)`
                );
            }

            if (tokens.includes('off')) {
                if (tokens.includes('all')) {
                    dlCfg.allDms = false;
                    dlCfg.allGroups = false;
                    dlCfg.chats = [];
                    saveCfg();
                    return reply('❌ *ᴀᴜᴛᴏ-ᴅᴏᴡɴʟᴏᴀᴅᴇʀ ᴛᴜʀɴᴇᴅ ᴏꜰꜰ ᴇᴠᴇʀʏᴡʜᴇʀᴇ!*');
                }
                dlCfg.chats = dlCfg.chats.filter(j => j !== from);
                if (from.endsWith('@g.us')) dlCfg.allGroups = false;
                else dlCfg.allDms = false;
                saveCfg();
                return reply('❌ *ᴀᴜᴛᴏ-ᴅᴏᴡɴʟᴏᴀᴅᴇʀ ᴏꜰꜰ ꜰᴏʀ ᴛʜɪꜱ ᴄʜᴀᴛ!*');
            }

            if (tokens.includes('groups') || tokens.includes('group')) {
                dlCfg.allGroups = true;
                saveCfg();
                return reply('✅ *ᴀᴜᴛᴏ-ᴅᴏᴡɴʟᴏᴀᴅᴇʀ:* ON (**ALL GROUPS**)');
            }

            if (tokens.includes('dms') || tokens.includes('dm')) {
                dlCfg.allDms = true;
                saveCfg();
                return reply('✅ *ᴀᴜᴛᴏ-ᴅᴏᴡɴʟᴏᴀᴅᴇʀ:* ON (**ALL DMs**)');
            }

            if (tokens.includes('on')) {
                if (!dlCfg.chats.includes(from)) dlCfg.chats.push(from);
                saveCfg();
                return reply('✅ *ᴀᴜᴛᴏ-ᴅᴏᴡɴʟᴏᴀᴅᴇʀ:* ON (**THIS CHAT ONLY**)');
            }

            return reply(`⚠️ *Invalid option!* Use \`${p}autodl on\`, \`${p}autodl on groups\`, \`${p}autodl on dms\`, or \`${p}autodl off\`.`);
        }
    }
];
