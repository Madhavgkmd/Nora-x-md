// File: plugins/general/alive.js
const os = require('os');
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

const MAX_UPLOAD_BYTES = 15 * 1024 * 1024; // 15 MB
const ipv4Agent = new https.Agent({ family: 4, keepAlive: false });

const DEFAULT_MENU_IMAGE = 'https://files.catbox.moe/6vit0z.png';
const DEFAULT_ALIVE_TEXT =
    `*🦋 $botname ɪꜱ ᴀʟɪᴠᴇ 🦋*\n\n` +
    `ʜᴇʏ $user ✨\n\n` +
    `*📅 ᴅᴀᴛᴇ   : $date ($day)*\n` +
    `*⏰ ᴛɪᴍᴇ   : $time*\n` +
    `*⏳ ᴜᴘᴛɪᴍᴇ : $uptime*\n` +
    `*⚡ ᴘɪɴɢ   : $ping*\n` +
    `*💾 ʀᴀᴍ    : $ram*\n` +
    `*👨‍💻 ᴏᴡɴᴇʀ  : $owner*\n\n` +
    `_$quote_`;

const QUOTES = [
    'Stay focused, stay humble.',
    'Code is like humor. When you have to explain it, it’s bad.',
    'Dream big, work quiet, let results make the noise.',
    'Consistency beats talent every single time.',
    'Simplicity is the soul of efficiency.',
    'Built different. Running 24/7.'
];

const toSmallCaps = (text) => {
    const map = {
        'a': 'ᴀ', 'b': 'ʙ', 'c': 'ᴄ', 'd': 'ᴅ', 'e': 'ᴇ', 'f': 'ꜰ', 'g': 'ɢ', 'h': 'ʜ',
        'i': 'ɪ', 'j': 'ᴊ', 'k': 'ᴋ', 'l': 'ʟ', 'm': 'ᴍ', 'n': 'ɴ', 'o': 'ᴏ', 'p': 'ᴘ',
        'q': 'ǫ', 'r': 'ʀ', 's': 'ꜱ', 't': 'ᴛ', 'u': 'ᴜ', 'v': 'ᴠ', 'w': 'ᴡ', 'x': 'x',
        'y': 'ʏ', 'z': 'ᴢ'
    };
    return String(text || '').toLowerCase().split('').map((c) => map[c] || c).join('');
};

const formatMem = (bytes) => {
    if (bytes >= 1024 ** 3) return `${(bytes / (1024 ** 3)).toFixed(1)} GB`;
    return `${(bytes / (1024 ** 2)).toFixed(0)} MB`;
};

const detectPlatform = () => {
    const env = process.env;
    if (env.RENDER || env.RENDER_SERVICE_ID) return 'Render';
    if (env.RAILWAY_ENVIRONMENT) return 'Railway';
    if (env.KOYEB_APP_NAME) return 'Koyeb';
    if (env.P_SERVER_UUID || env.PTERODACTYL || env.SERVER_PORT) return 'Panel';
    if (env.VERCEL) return 'Vercel';
    return 'VPS';
};

// Persistent Alive Config
const DEFAULT_ALIVE_CFG = {
    text: DEFAULT_ALIVE_TEXT,
    mediaUrl: '' // Optional direct image/video URL
};

let aliveCfg = {
    ...DEFAULT_ALIVE_CFG,
    ...(typeof dbSync.getSection === 'function' ? dbSync.getSection('alive_cfg', DEFAULT_ALIVE_CFG) : {})
};

if (typeof dbSync.onSync === 'function') {
    dbSync.onSync('alive_cfg', (fresh) => {
        if (fresh && typeof fresh === 'object') {
            aliveCfg = { ...DEFAULT_ALIVE_CFG, ...fresh };
        }
    });
}

function saveAliveCfg() {
    if (typeof dbSync.saveSection === 'function') {
        dbSync.saveSection('alive_cfg', aliveCfg);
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
        root?.documentMessage?.contextInfo ||
        {}
    );
}

function getReplyOrSelfMedia(msg) {
    const selfMsg = unwrapMsg(msg.message);
    const quoted = unwrapMsg(extractContextInfo(selfMsg)?.quotedMessage);

    if (quoted?.imageMessage) return { node: quoted.imageMessage, type: 'image', mime: quoted.imageMessage.mimetype || 'image/jpeg' };
    if (quoted?.videoMessage) return { node: quoted.videoMessage, type: 'video', mime: quoted.videoMessage.mimetype || 'video/mp4' };
    if (selfMsg?.imageMessage) return { node: selfMsg.imageMessage, type: 'image', mime: selfMsg.imageMessage.mimetype || 'image/jpeg' };
    if (selfMsg?.videoMessage) return { node: selfMsg.videoMessage, type: 'video', mime: selfMsg.videoMessage.mimetype || 'video/mp4' };
    return null;
}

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

async function uploadMediaBuffer(buffer, fileName, mime = 'image/jpeg') {
    const cleanMime = String(mime || 'image/jpeg').split(';')[0].trim().toLowerCase() || 'image/jpeg';

    // 1. Try Nora API (1st) & Kira API (2nd) /api/upload
    for (const base of API_BASES) {
        const endpoint = `${base}/api/upload?filename=${encodeURIComponent(fileName)}`;
        try {
            const { data } = await axios.post(endpoint, buffer, {
                timeout: 35000,
                maxBodyLength: 20 * 1024 * 1024,
                httpsAgent: ipv4Agent,
                transformRequest: [(d) => d],
                headers: { 'Content-Type': cleanMime, 'Content-Length': buffer.length, 'User-Agent': 'Mozilla/5.0' }
            });
            const rawUrl = data?.result?.url || (typeof data?.result === 'string' ? data.result : '') || data?.url || '';
            if (data?.status !== false && /^https?:\/\//i.test(rawUrl.trim())) return rawUrl.trim();
        } catch {}
    }

    // 2. Direct Catbox Fallback
    const blob = new Blob([buffer], { type: cleanMime });
    try {
        const form = new FormData();
        form.append('reqtype', 'fileupload');
        form.append('fileToUpload', blob, fileName);
        const res = await fetch('https://catbox.moe/user/api.php', {
            method: 'POST',
            body: form,
            headers: { 'User-Agent': 'Mozilla/5.0' },
            signal: AbortSignal.timeout(25000)
        });
        const text = (await res.text()).trim();
        if (res.ok && text.startsWith('http')) return text;
    } catch {}

    // 3. Uguu Fallback
    try {
        const form = new FormData();
        form.append('files[]', blob, fileName);
        const res = await fetch('https://uguu.se/upload', {
            method: 'POST',
            body: form,
            headers: { 'User-Agent': 'Mozilla/5.0' },
            signal: AbortSignal.timeout(25000)
        });
        const data = await res.json();
        if (data?.success && data?.files?.[0]?.url) return data.files[0].url;
    } catch {}

    throw new Error('Media upload failed. Try passing a direct URL.');
}

function getExactRawArgs(msg) {
    const raw =
        msg.message?.conversation ||
        msg.message?.extendedTextMessage?.text ||
        msg.message?.imageMessage?.caption ||
        msg.message?.videoMessage?.caption ||
        msg.message?.ephemeralMessage?.message?.conversation ||
        msg.message?.ephemeralMessage?.message?.extendedTextMessage?.text ||
        '';
    const match = raw.match(/^\S+?(?: |\n)([\s\S]*)$/);
    return match ? match[1] : '';
}

module.exports = [
    // ==========================================
    // ✨ 1. ALIVE COMMAND
    // ==========================================
    {
        command: 'alive',
        aliases: ['on', 'status'],
        category: 'general',
        execute: async (sock, msg, args, { from, sender, config, activeSettings, commands, prefix, reply }) => {
            const startTs = Date.now();
            const sub = (args[0] || '').toLowerCase();

            if (sub === 'help' || sub === 'vars') {
                const p = prefix || '.';
                return reply(
                    `╭━━〔 *✨ ᴀʟɪᴠᴇ ᴠᴀʀɪᴀʙʟᴇꜱ* 〕━━╮\n` +
                    `┃ \`$user\` — Mention user\n` +
                    `┃ \`$name\` — User pushName\n` +
                    `┃ \`$botname\` — Bot name\n` +
                    `┃ \`$owner\` — Owner name\n` +
                    `┃ \`$time\` / \`$date\` / \`$day\`\n` +
                    `┃ \`$uptime\` / \`$ping\` / \`$ram\`\n` +
                    `┃ \`$mode\` / \`$prefix\` / \`$plugins\`\n` +
                    `┃ \`$platform\` / \`$quote\`\n` +
                    `┃ \`$pp\` — Send with user's DP\n` +
                    `┃ \`$botpp\` — Send with bot's DP\n` +
                    `┃ \`$menuimg\` — Send with menu image\n` +
                    `╰━━━━━━━━━━━━━━━━━━━━╯\n\n` +
                    `_Edit: \`${p}setalive Hey $user! $botname is alive $pp\`_\n` +
                    `_Reset: \`${p}setalive reset\`_`
                );
            }

            await sock.sendMessage(from, { react: { text: '✨', key: msg.key } }).catch(() => {});

            const uptime = process.uptime();
            const h = Math.floor(uptime / 3600).toString().padStart(2, '0');
            const m = Math.floor((uptime % 3600) / 60).toString().padStart(2, '0');
            const s = Math.floor(uptime % 60).toString().padStart(2, '0');
            const uptimeStr = `${h}ʜ ${m}ᴍ ${s}s`;

            const now = new Date();
            const dateStr = now.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric' });
            const timeStr = now.toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: true });
            const dayStr = now.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'long' });

            const totalMem = os.totalmem();
            const usedMem = totalMem - os.freemem();
            const ramStr = `${formatMem(usedMem)} / ${formatMem(totalMem)}`;

            let visiblePlugins = 0;
            if (commands && typeof commands.forEach === 'function') {
                const seen = new Set();
                commands.forEach((cmd) => {
                    if (cmd.category === 'hidden') return;
                    const n = String(cmd.command || '').toLowerCase();
                    if (n && !seen.has(n)) { seen.add(n); visiblePlugins++; }
                });
            }

            const settings = activeSettings || config?.settings || {};
            const botName = settings.botName || toSmallCaps('NORA X MD');
            const ownerName = settings.ownerName || toSmallCaps('Madhav');
            const targetJid = sender || msg.key.participant || msg.key.remoteJid;
            const userNum = String(targetJid || '').split('@')[0].split(':')[0];
            const pushName = msg.pushName || 'User';
            const pingStr = `${Math.max(1, Date.now() - startTs)}ms`;
            const quoteStr = QUOTES[Math.floor(Math.random() * QUOTES.length)];

            let template = aliveCfg.text || DEFAULT_ALIVE_TEXT;

            const useUserPP = /\$pp\b/i.test(template);
            const useBotPP = /\$botpp\b/i.test(template);
            const useMenuImg = /\$menuimg\b/i.test(template);

            const finalCaption = template
                .replace(/\$pp\b/gi, '')
                .replace(/\$botpp\b/gi, '')
                .replace(/\$menuimg\b/gi, '')
                .replace(/\$user\b/gi, `@${userNum}`)
                .replace(/\$name\b/gi, pushName)
                .replace(/\$botname\b/gi, botName)
                .replace(/\$owner\b/gi, ownerName)
                .replace(/\$uptime\b/gi, uptimeStr)
                .replace(/\$date\b/gi, dateStr)
                .replace(/\$time\b/gi, timeStr)
                .replace(/\$day\b/gi, dayStr)
                .replace(/\$ram\b/gi, ramStr)
                .replace(/\$ping\b/gi, pingStr)
                .replace(/\$mode\b/gi, (settings.mode || 'public').toUpperCase())
                .replace(/\$prefix\b/gi, prefix || '.')
                .replace(/\$plugins\b/gi, String(visiblePlugins))
                .replace(/\$platform\b/gi, detectPlatform())
                .replace(/\$quote\b/gi, quoteStr)
                .trim();

            const mentions = /\$user\b/i.test(template) ? [targetJid] : [];

            let imageUrl = '';
            if (useUserPP) {
                try { imageUrl = await sock.profilePictureUrl(targetJid, 'image'); } catch {}
            } else if (useBotPP) {
                try { imageUrl = await sock.profilePictureUrl(sock.user.id, 'image'); } catch {}
            } else if (useMenuImg) {
                imageUrl = settings.menuImage || DEFAULT_MENU_IMAGE;
            } else if (aliveCfg.mediaUrl) {
                imageUrl = aliveCfg.mediaUrl;
            }

            if (imageUrl) {
                const isVideo = /\.(mp4|mov|mkv)(\?|$)/i.test(imageUrl);
                if (isVideo) {
                    await sock.sendMessage(from, {
                        video: { url: imageUrl },
                        caption: finalCaption,
                        mentions
                    }, { quoted: msg });
                } else {
                    await sock.sendMessage(from, {
                        image: { url: imageUrl },
                        caption: finalCaption,
                        mentions
                    }, { quoted: msg });
                }
            } else {
                await sock.sendMessage(from, {
                    text: finalCaption,
                    mentions
                }, { quoted: msg });
            }
        }
    },

    // ==========================================
    // ⚙️ 2. SETALIVE COMMAND (Owner Only)
    // ==========================================
    {
        command: 'setalive',
        aliases: ['aliveset', 'editalive'],
        category: 'settings',
        execute: async (sock, msg, args, { from, reply, isOwner, prefix }) => {
            if (!isOwner) return reply('⚠️ *ᴏɴʟʏ ᴏᴡɴᴇʀ / ꜱᴜᴅᴏ ᴄᴀɴ ᴇᴅɪᴛ ᴀʟɪᴠᴇ ᴍᴇꜱꜱᴀɢᴇ!*');
            const p = prefix || '.';
            const rawText = getExactRawArgs(msg).trim();
            const low = rawText.toLowerCase();
            const attachedMedia = getReplyOrSelfMedia(msg);

            // Reply to photo/video with `.setalive media` or just `.setalive`
            if (attachedMedia && (!rawText || low === 'media')) {
                await sock.sendMessage(from, { react: { text: '⏳', key: msg.key } }).catch(() => {});
                try {
                    const stream = await downloadContentFromMessage(attachedMedia.node, attachedMedia.type);
                    const buffer = await streamToBufferBounded(stream, MAX_UPLOAD_BYTES);
                    const mime = String(attachedMedia.mime || '').split(';')[0].trim().toLowerCase();
                    const ext = attachedMedia.type === 'video'
                        ? 'mp4'
                        : (mime.includes('png') ? 'png' : (mime.includes('webp') ? 'webp' : 'jpg'));

                    const uploadedUrl = await uploadMediaBuffer(buffer, `alive_${Date.now()}.${ext}`, mime);
                    aliveCfg.mediaUrl = uploadedUrl;
                    saveAliveCfg();

                    await sock.sendMessage(from, { react: { text: '✅', key: msg.key } }).catch(() => {});
                    return reply(`✅ *ᴀʟɪᴠᴇ ᴍᴇᴅɪᴀ ᴜᴘʟᴏᴀᴅᴇᴅ & ꜱᴀᴠᴇᴅ!*\n*🔗 ᴜʀʟ:* ${uploadedUrl}`);
                } catch (err) {
                    await sock.sendMessage(from, { react: { text: '❌', key: msg.key } }).catch(() => {});
                    return reply(`❌ *ᴜᴘʟᴏᴀᴅ ᴇʀʀᴏʀ:* ${err.message}`);
                }
            }

            if (!rawText) {
                return reply(
                    `╭━━〔 *⚙️ ꜱᴇᴛ ᴀʟɪᴠᴇ* 〕━━╮\n` +
                    `┃ • \`${p}setalive <text>\` — Set custom text\n` +
                    `┃ • \`${p}setalive media\` — Reply to photo/video\n` +
                    `┃ • \`${p}setalive media <url>\` — Set image/video URL\n` +
                    `┃ • \`${p}setalive media off\` — Remove custom media\n` +
                    `┃ • \`${p}setalive reset\` — Reset to default\n` +
                    `┃ • \`${p}alive vars\` — View all $variables\n` +
                    `╰━━━━━━━━━━━━━━━━━━╯\n\n` +
                    `_Ex: \`${p}setalive Hey $user! $botname is online • $time $pp\`_`
                );
            }

            if (low === 'reset' || low === 'default') {
                aliveCfg = { ...DEFAULT_ALIVE_CFG };
                saveAliveCfg();
                return reply('✅ *ᴀʟɪᴠᴇ ᴍᴇꜱꜱᴀɢᴇ ʀᴇꜱᴇᴛ ᴛᴏ ᴅᴇꜰᴀᴜʟᴛ!*');
            }

            if (low.startsWith('media ')) {
                const mediaArg = rawText.slice(6).trim();
                if (['off', 'none', 'clear', 'remove'].includes(mediaArg.toLowerCase())) {
                    aliveCfg.mediaUrl = '';
                    saveAliveCfg();
                    return reply('✅ *ᴄᴜꜱᴛᴏᴍ ᴀʟɪᴠᴇ ᴍᴇᴅɪᴀ ʀᴇᴍᴏᴠᴇᴅ!*');
                }
                if (!/^https?:\/\/\S+/i.test(mediaArg)) {
                    return reply(`⚠️ *Provide a valid image/video URL or reply to a photo!*\n_Ex: \`${p}setalive media https://files.catbox.moe/xxx.jpg\`_`);
                }
                aliveCfg.mediaUrl = mediaArg.split(/\s+/)[0];
                saveAliveCfg();
                return reply(`✅ *ᴀʟɪᴠᴇ ᴍᴇᴅɪᴀ ᴜᴘᴅᴀᴛᴇᴅ!*\n*🔗 ᴜʀʟ:* ${aliveCfg.mediaUrl}`);
            }

            aliveCfg.text = rawText;
            saveAliveCfg();
            return reply(`✅ *ᴀʟɪᴠᴇ ᴍᴇꜱꜱᴀɢᴇ ᴜᴘᴅᴀᴛᴇᴅ!*\n\n_Test it now with \`${p}alive\`!_`);
        }
    }
];
