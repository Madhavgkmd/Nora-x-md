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

const API_BASE = (process.env.KIRAXMD_API || 'https://kiraxmd-api.onrender.com').replace(/\/+$/, '');
const UPLOAD_API_URL = (process.env.UPLOAD_RELAY_URL || `${API_BASE}/api/upload`).trim();
const DEFAULT_MENU_IMAGE = 'https://files.catbox.moe/6vit0z.png';
const DEFAULT_BOT_NAME = 'NORA X MD';
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

const ipv4Agent = new https.Agent({ family: 4, keepAlive: false });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const toSmallCaps = (text) => {
    const map = {
        'a': 'ᴀ', 'b': 'ʙ', 'c': 'ᴄ', 'd': 'ᴅ', 'e': 'ᴇ', 'f': 'ꜰ', 'g': 'ɢ', 'h': 'ʜ',
        'i': 'ɪ', 'j': 'ᴊ', 'k': 'ᴋ', 'l': 'ʟ', 'm': 'ᴍ', 'n': 'ɴ', 'o': 'ᴏ', 'p': 'ᴘ',
        'q': 'ǫ', 'r': 'ʀ', 's': 'ꜱ', 't': 'ᴛ', 'u': 'ᴜ', 'v': 'ᴠ', 'w': 'ᴡ', 'x': 'x',
        'y': 'ʏ', 'z': 'ᴢ'
    };
    return String(text).toLowerCase().split('').map((c) => map[c] || c).join('');
};

const formatMem = (bytes) => {
    if (bytes >= 1024 ** 3) return `${(bytes / (1024 ** 3)).toFixed(1)} ɢʙ`;
    return `${(bytes / (1024 ** 2)).toFixed(0)} ᴍʙ`;
};

const detectPlatform = () => {
    const env = process.env;
    const host = (os.hostname() || '').toLowerCase();

    if (env.RENDER || env.RENDER_SERVICE_ID) return 'Render';
    if (env.RAILWAY_ENVIRONMENT || env.RAILWAY_PROJECT_ID) return 'Railway';
    if (env.KOYEB_APP_NAME || env.KOYEB_SERVICE_NAME) return 'Koyeb';
    if (env.DYNO || env.HEROKU_APP_NAME) return 'Heroku';
    if (env.KATABUMP || host.includes('katabump') || String(env.P_SERVER_LOCATION || '').toLowerCase().includes('katabump')) return 'Katabump';
    if (env.P_SERVER_UUID || env.PTERODACTYL || env.SERVER_PORT) return 'Panel';
    if (env.REPL_ID || env.REPL_SLUG) return 'Replit';
    if (env.VERCEL) return 'Vercel';
    if (env.FLY_APP_NAME) return 'Fly.io';
    if (os.platform() === 'win32') return 'Windows';
    return 'VPS';
};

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
        root?.documentMessage?.contextInfo ||
        {}
    );
}

function persistSettings(activeSettings, config, patch) {
    if (activeSettings && typeof activeSettings === 'object') {
        Object.assign(activeSettings, patch);
    }
    if (config?.settings && typeof config.settings === 'object') {
        Object.assign(config.settings, patch);
    }
    if (typeof config?.saveSettings === 'function') {
        config.saveSettings();
    } else if (typeof dbSync.saveSection === 'function') {
        dbSync.saveSection('settings', config?.settings || activeSettings);
    }
}

async function uploadImageBuffer(buffer, fileName = `menu_${Date.now()}.jpg`, mime = 'image/jpeg') {
    const cleanMime = String(mime || 'image/jpeg').split(';')[0].trim().toLowerCase() || 'image/jpeg';

    // 1. Render /api/upload Relay
    if (UPLOAD_API_URL) {
        const rawEndpoint = `${UPLOAD_API_URL}?filename=${encodeURIComponent(fileName)}`;
        for (let attempt = 1; attempt <= 2; attempt++) {
            try {
                const { data } = await axios.post(rawEndpoint, buffer, {
                    timeout: 35000,
                    maxBodyLength: 20 * 1024 * 1024,
                    httpsAgent: ipv4Agent,
                    transformRequest: [(d) => d],
                    headers: {
                        'Content-Type': cleanMime,
                        'Content-Length': buffer.length,
                        'User-Agent': 'Mozilla/5.0'
                    }
                });
                const rawUrl = data?.result?.url || (typeof data?.result === 'string' ? data.result : '') || data?.url || '';
                if (data?.status !== false && /^https?:\/\//i.test(rawUrl.trim())) {
                    return rawUrl.trim();
                }
            } catch (err) {
                const status = err?.response?.status;
                if (status === 400 || status === 415) {
                    try {
                        const { data } = await axios.post(
                            UPLOAD_API_URL,
                            { base64: buffer.toString('base64'), filename: fileName, mime: cleanMime },
                            {
                                timeout: 35000,
                                maxBodyLength: 20 * 1024 * 1024,
                                httpsAgent: ipv4Agent,
                                headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0' }
                            }
                        );
                        const rawUrl = data?.result?.url || (typeof data?.result === 'string' ? data.result : '') || data?.url || '';
                        if (data?.status !== false && /^https?:\/\//i.test(rawUrl.trim())) {
                            return rawUrl.trim();
                        }
                    } catch {}
                    break;
                }
                if (attempt === 1 && (!status || status >= 502)) {
                    await sleep(1500);
                    continue;
                }
                break;
            }
        }
    }

    const blob = new Blob([buffer], { type: cleanMime });

    // 2. Direct Catbox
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

    // 3. Uguu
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

    // 4. Tmpfiles
    try {
        const form = new FormData();
        form.append('file', blob, fileName);
        const res = await fetch('https://tmpfiles.org/api/v1/upload', {
            method: 'POST',
            body: form,
            headers: { 'User-Agent': 'Mozilla/5.0' },
            signal: AbortSignal.timeout(25000)
        });
        const data = await res.json();
        if (data?.data?.url) {
            return data.data.url.replace('http://', 'https://').replace('tmpfiles.org/', 'tmpfiles.org/dl/');
        }
    } catch {}

    throw new Error('Image upload failed. Try passing a direct image URL.');
}

module.exports = [
    {
        command: 'menu',
        aliases: ['help', 'commands'],
        category: 'general',
        execute: async (sock, msg, args, { prefix, activeSettings, commands, from, config }) => {
            await sock.sendMessage(from, { react: { text: '🦋', key: msg.key } }).catch(() => {});

            const botName = activeSettings.botName ? activeSettings.botName : toSmallCaps(DEFAULT_BOT_NAME);
            const ownerName = activeSettings.ownerName ? activeSettings.ownerName : toSmallCaps('Madhav');
            const userName = msg.pushName ? msg.pushName : toSmallCaps('User');
            const prefixStr = prefix ? prefix : toSmallCaps('None');
            const modeStr = toSmallCaps(activeSettings.mode || 'public');
            const platformStr = toSmallCaps(detectPlatform());

            const totalMem = os.totalmem();
            const usedMem = totalMem - os.freemem();
            const memStr = `${formatMem(usedMem)} / ${formatMem(totalMem)}`;

            const uptime = process.uptime();
            const h = Math.floor(uptime / 3600).toString().padStart(2, '0');
            const m = Math.floor((uptime % 3600) / 60).toString().padStart(2, '0');
            const s = Math.floor(uptime % 60).toString().padStart(2, '0');
            const uptimeStr = `${h}:${m}:${s}`;

            let visiblePluginsCount = 0;
            const categories = {};

            commands.forEach((cmd) => {
                if (cmd.category === 'hidden') return;

                const cat = (cmd.category || 'general').toUpperCase();
                if (!categories[cat]) categories[cat] = [];

                const mainCommand = cmd.command.toLowerCase();
                if (!categories[cat].includes(mainCommand)) {
                    categories[cat].push(mainCommand);
                    visiblePluginsCount++;
                }
            });

            // Put GENERAL on top, rest sorted alphabetically
            const orderedCats = Object.keys(categories).sort((a, b) => {
                if (a === 'GENERAL') return -1;
                if (b === 'GENERAL') return 1;
                return a.localeCompare(b);
            });

            const totalUsers = config.getTotalUsers ? config.getTotalUsers() : 1;

            let menuStr =
                `╭━━━『 ${botName} 』━━━╮\n` +
                `┃\n` +
                `┃  ᴜꜱᴇʀ      : ${userName}\n` +
                `┃  ᴏᴡɴᴇʀ     : ${ownerName}\n` +
                `┃  ᴘʀᴇꜰɪx    : ${prefixStr}\n` +
                `┃  ᴍᴏᴅᴇ      : ${modeStr}\n` +
                `┃  ᴘʟᴀᴛꜰᴏʀᴍ : ${platformStr}\n` +
                `┃  ʀᴀᴍ       : ${memStr}\n` +
                `┃  ᴜᴘᴛɪᴍᴇ    : ${uptimeStr}\n` +
                `┃  ᴜꜱᴇʀꜱ     : ${totalUsers}\n` +
                `┃  ᴘʟᴜɢɪɴꜱ   : ${visiblePluginsCount}\n` +
                `┃\n` +
                `╰━━━━━━━━━━━━━━━━━━━━╯\n\n` +
                `      ▰▰▰ ᴄᴏᴍᴍᴀɴᴅ ʜᴜʙ ▰▰▰\n\n`;

            for (const cat of orderedCats) {
                const catTitle = toSmallCaps(cat);

                menuStr += `╭━━〔 ${catTitle} 〕━━\n`;
                categories[cat].forEach((c) => {
                    menuStr += `┃ ◈ ${toSmallCaps(c)}\n`;
                });
                menuStr += `╰━━━━━━━━━━━━━━\n\n`;
            }

            menuStr += `> ${botName} . 2026`;

            await sock.sendMessage(from, {
                image: { url: activeSettings.menuImage || DEFAULT_MENU_IMAGE },
                caption: menuStr
            }, { quoted: msg });
        }
    },
    {
        command: 'setimage',
        aliases: ['setmenuimg', 'setmenuimage'],
        category: 'owner',
        execute: async (sock, msg, args, { prefix, activeSettings, from, config, reply, isOwner }) => {
            const sendReply = reply || ((text) => sock.sendMessage(from, { text }, { quoted: msg }));
            const p = prefix || '.';

            if (!isOwner) {
                return sendReply('⚠️ *ᴏɴʟʏ ᴏᴡɴᴇʀ / ꜱᴜᴅᴏ ᴄᴀɴ ᴄʜᴀɴɢᴇ ᴍᴇɴᴜ ɪᴍᴀɢᴇ!*');
            }

            const raw = args.join(' ').trim();
            const low = raw.toLowerCase();

            if (low === 'reset' || low === 'default') {
                persistSettings(activeSettings, config, { menuImage: DEFAULT_MENU_IMAGE });
                return sendReply('✅ *ᴍᴇɴᴜ ɪᴍᴀɢᴇ ʀᴇꜱᴇᴛ ᴛᴏ ᴅᴇꜰᴀᴜʟᴛ!*');
            }

            if (/^https?:\/\/\S+/i.test(raw)) {
                const newUrl = raw.split(/\s+/)[0];
                persistSettings(activeSettings, config, { menuImage: newUrl });
                return sendReply(`✅ *ᴍᴇɴᴜ ɪᴍᴀɢᴇ ᴜᴘᴅᴀᴛᴇᴅ ꜱᴜᴄᴄᴇꜱꜱꜰᴜʟʟʏ!*\n*🔗 ᴜʀʟ:* ${newUrl}`);
            }

            const selfMsg = unwrapMsg(msg.message);
            const quoted = unwrapMsg(extractContextInfo(selfMsg)?.quotedMessage);

            let mediaNode = null;
            let mediaType = 'image';
            if (quoted?.imageMessage) {
                mediaNode = quoted.imageMessage;
                mediaType = 'image';
            } else if (selfMsg?.imageMessage) {
                mediaNode = selfMsg.imageMessage;
                mediaType = 'image';
            } else if (quoted?.documentMessage && String(quoted.documentMessage.mimetype || '').startsWith('image/')) {
                mediaNode = quoted.documentMessage;
                mediaType = 'document';
            } else if (selfMsg?.documentMessage && String(selfMsg.documentMessage.mimetype || '').startsWith('image/')) {
                mediaNode = selfMsg.documentMessage;
                mediaType = 'document';
            }

            if (!mediaNode) {
                return sendReply(
                    `⚠️ *Reply to an image or provide a direct URL!*\n` +
                    `_Ex: \`${p}setimage https://files.catbox.moe/xxx.jpg\`_\n` +
                    `_Reset: \`${p}setimage reset\`_`
                );
            }

            await sock.sendMessage(from, { react: { text: '⏳', key: msg.key } }).catch(() => {});

            try {
                const stream = await downloadContentFromMessage(mediaNode, mediaType);
                const chunks = [];
                let total = 0;
                for await (const chunk of stream) {
                    total += chunk.length;
                    if (total > MAX_UPLOAD_BYTES) {
                        if (typeof stream?.destroy === 'function') stream.destroy();
                        throw new Error('Image is too large (max 10 MB).');
                    }
                    chunks.push(chunk);
                }
                const buffer = Buffer.concat(chunks, total);
                const mime = String(mediaNode.mimetype || 'image/jpeg').split(';')[0].trim().toLowerCase();
                const ext = mime.includes('png') ? 'png' : (mime.includes('webp') ? 'webp' : 'jpg');

                const uploadedUrl = await uploadImageBuffer(buffer, `menu_${Date.now()}.${ext}`, mime);
                persistSettings(activeSettings, config, { menuImage: uploadedUrl });

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } }).catch(() => {});
                return sendReply(`✅ *ᴍᴇɴᴜ ɪᴍᴀɢᴇ ᴜᴘᴅᴀᴛᴇᴅ ꜱᴜᴄᴄᴇꜱꜱꜰᴜʟʟʏ!*\n*🔗 ᴜʀʟ:* ${uploadedUrl}`);
            } catch (err) {
                await sock.sendMessage(from, { react: { text: '❌', key: msg.key } }).catch(() => {});
                return sendReply(`❌ *ᴇʀʀᴏʀ:* ${err.message || 'Failed to update menu image.'}`);
            }
        }
    },
    {
        command: 'setname',
        aliases: ['setbotname', 'setmenuname'],
        category: 'owner',
        execute: async (sock, msg, args, { prefix, activeSettings, from, config, reply, isOwner }) => {
            const sendReply = reply || ((text) => sock.sendMessage(from, { text }, { quoted: msg }));
            const p = prefix || '.';

            if (!isOwner) {
                return sendReply('⚠️ *ᴏɴʟʏ ᴏᴡɴᴇʀ / ꜱᴜᴅᴏ ᴄᴀɴ ᴄʜᴀɴɢᴇ ʙᴏᴛ ɴᴀᴍᴇ!*');
            }

            const raw = args.join(' ').trim();
            if (!raw) {
                return sendReply(
                    `⚠️ *Provide a new bot name!*\n` +
                    `_Ex: \`${p}setname KIRA X MD\`_\n` +
                    `_Reset: \`${p}setname reset\`_`
                );
            }

            const low = raw.toLowerCase();
            const styledName = (low === 'reset' || low === 'default')
                ? toSmallCaps(DEFAULT_BOT_NAME)
                : toSmallCaps(raw);

            persistSettings(activeSettings, config, { botName: styledName });

            return sendReply(
                low === 'reset' || low === 'default'
                    ? `✅ *ᴍᴇɴᴜ ɴᴀᴍᴇ ʀᴇꜱᴇᴛ ᴛᴏ ᴅᴇꜰᴀᴜʟᴛ:* ${styledName}`
                    : `✅ *ᴍᴇɴᴜ ɴᴀᴍᴇ ᴜᴘᴅᴀᴛᴇᴅ ꜱᴜᴄᴄᴇꜱꜱꜰᴜʟʟʏ!*\n*◈ ɴᴀᴍᴇ:* ${styledName}`
            );
        }
    }
];
