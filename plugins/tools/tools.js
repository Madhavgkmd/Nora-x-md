const axios = require('axios');
const fs = require('fs-extra');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { downloadContentFromMessage } = require('@whiskeysockets/baileys');

const execFileAsync = promisify(execFile);
let FFMPEG_BIN = 'ffmpeg';
try {
    const staticPath = require('ffmpeg-static');
    if (staticPath) FFMPEG_BIN = staticPath;
} catch {}

const API_BASE = (process.env.KIRAXMD_API || 'https://kiraxmd-api.onrender.com').replace(/\/+$/, '');
const IMGBB_KEY = (process.env.IMGBB_API_KEY || '').trim();
const NORA_FOOTER = '_ᴘᴏᴡᴇʀᴇᴅ ʙʏ ɴᴏʀᴀ_';
const CALM_ERROR = '⚠️ Something went wrong. Please try again in a moment.';
const MENU_TTL_MS = 5 * 60 * 1000;

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// Reply-handler caches (auto-expire after 5 mins)
const pendingFontMenus = new Map();
const pendingRingtoneMenus = new Map();

function savePending(map, menuId, payload) {
    const timer = setTimeout(() => map.delete(menuId), MENU_TTL_MS);
    if (typeof timer.unref === 'function') timer.unref();
    map.set(menuId, { ...payload, timer });
    if (map.size > 100) {
        const oldest = map.keys().next().value;
        const old = map.get(oldest);
        if (old?.timer) clearTimeout(old.timer);
        map.delete(oldest);
    }
}

async function sendCalmError(sock, from, msg) {
    try {
        await sock.sendMessage(from, { react: { text: '❌', key: msg.key } });
        await sock.sendMessage(from, { text: CALM_ERROR }, { quoted: msg });
    } catch {}
}

async function fetchWithRetry(url, retries = 3, timeout = 30000) {
    for (let i = 1; i <= retries; i++) {
        try {
            const { data } = await axios.get(url, { timeout });
            if (data && data.status && (data.result || data.styles)) {
                return data;
            }
            throw new Error('invalid');
        } catch (err) {
            if (i === retries) throw err;
            await sleep(1200);
        }
    }
}

function unwrapAll(m) {
    if (!m) return null;
    if (m.deviceSentMessage) return unwrapAll(m.deviceSentMessage.message);
    if (m.ephemeralMessage) return unwrapAll(m.ephemeralMessage.message);
    if (m.viewOnceMessage) return unwrapAll(m.viewOnceMessage.message);
    if (m.viewOnceMessageV2) return unwrapAll(m.viewOnceMessageV2.message);
    if (m.viewOnceMessageV2Extension) return unwrapAll(m.viewOnceMessageV2Extension.message);
    if (m.documentWithCaptionMessage) return unwrapAll(m.documentWithCaptionMessage.message);
    return m;
}

async function downloadToTemp(mediaMsg, mediaType, ext) {
    const tempFile = path.join(os.tmpdir(), `nova_tool_${Date.now()}_${Math.floor(Math.random() * 10000)}.${ext}`);
    const stream = await downloadContentFromMessage(mediaMsg, mediaType);
    const writeStream = fs.createWriteStream(tempFile);
    await new Promise((resolve, reject) => {
        stream.pipe(writeStream);
        stream.on('error', reject);
        writeStream.on('finish', resolve);
        writeStream.on('error', reject);
    });
    return tempFile;
}

async function cleanup(...files) {
    for (const f of files) {
        if (f && await fs.pathExists(f)) await fs.remove(f).catch(() => {});
    }
}

async function convertToMp3Temp(inputPath) {
    const outPath = path.join(os.tmpdir(), `nova_shazam_${Date.now()}_${Math.floor(Math.random() * 10000)}.mp3`);
    await execFileAsync(FFMPEG_BIN, [
        '-y', '-i', inputPath, '-t', '25', '-vn',
        '-acodec', 'libmp3lame', '-ab', '128k', '-ar', '44100', outPath
    ]);
    return outPath;
}

// Strict Uploader Order: Catbox -> Uguu -> Tmpfiles -> Litterbox -> ImgBB (images)
async function uploadMediaUrl(filePath, fileName) {
    const fileBuf = await fs.readFile(filePath);
    const blob = new Blob([fileBuf]);
    const isImage = /\.(jpe?g|png|webp|gif|bmp)$/i.test(fileName);

    // 1. Catbox (Permanent)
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
        if (res.ok && text.startsWith('http')) return { url: text, host: 'Catbox' };
    } catch {}

    // 2. Uguu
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
        if (data?.success && data?.files?.[0]?.url) return { url: data.files[0].url, host: 'Uguu' };
    } catch {}

    // 3. Tmpfiles (Direct Link)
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
            const directUrl = data.data.url
                .replace('http://', 'https://')
                .replace('tmpfiles.org/', 'tmpfiles.org/dl/');
            return { url: directUrl, host: 'Tmpfiles' };
        }
    } catch {}

    // 4. Litterbox (72h)
    try {
        const form = new FormData();
        form.append('reqtype', 'fileupload');
        form.append('time', '72h');
        form.append('fileToUpload', blob, fileName);
        const res = await fetch('https://litterbox.catbox.moe/resources/internals/api.php', {
            method: 'POST',
            body: form,
            headers: { 'User-Agent': 'Mozilla/5.0' },
            signal: AbortSignal.timeout(25000)
        });
        const text = (await res.text()).trim();
        if (res.ok && text.startsWith('http')) return { url: text, host: 'Litterbox' };
    } catch {}

    // 5. ImgBB (Images only, requires IMGBB_API_KEY)
    if (isImage && IMGBB_KEY) {
        try {
            const form = new FormData();
            form.append('image', fileBuf.toString('base64'));
            const res = await fetch(`https://api.imgbb.com/1/upload?key=${encodeURIComponent(IMGBB_KEY)}`, {
                method: 'POST',
                body: form,
                headers: { 'User-Agent': 'Mozilla/5.0' },
                signal: AbortSignal.timeout(25000)
            });
            const data = await res.json();
            const imgUrl = data?.data?.url || data?.data?.display_url;
            if (data?.success && imgUrl) return { url: imgUrl, host: 'ImgBB' };
        } catch {}
    }

    throw new Error('upload_failed');
}

async function uploadShazamMp3(filePath, fileName) {
    return uploadMediaUrl(filePath, fileName);
}

const LANG_MAP = {
    ml: 'Malayalam', malayalam: 'ml',
    en: 'English', english: 'en',
    hi: 'Hindi', hindi: 'hi',
    ta: 'Tamil', tamil: 'ta',
    te: 'Telugu', telugu: 'te',
    kn: 'Kannada', kannada: 'kn',
    ar: 'Arabic', arabic: 'ar',
    ja: 'Japanese', japanese: 'ja',
    ko: 'Korean', korean: 'ko',
    'zh-cn': 'Chinese', chinese: 'zh-CN', zh: 'zh-CN',
    es: 'Spanish', spanish: 'es',
    fr: 'French', french: 'fr',
    de: 'German', german: 'de',
    ru: 'Russian', russian: 'ru',
    pt: 'Portuguese', portuguese: 'pt',
    it: 'Italian', italian: 'it',
    tr: 'Turkish', turkish: 'tr',
    id: 'Indonesian', indonesian: 'id',
    ur: 'Urdu', urdu: 'ur',
    bn: 'Bengali', bengali: 'bn',
    ne: 'Nepali', nepali: 'ne', nepal: 'ne'
};

const VALID_CODES = {
    ml: 'Malayalam', en: 'English', hi: 'Hindi', ta: 'Tamil', te: 'Telugu',
    kn: 'Kannada', ar: 'Arabic', ja: 'Japanese', ko: 'Korean', 'zh-CN': 'Chinese',
    es: 'Spanish', fr: 'French', de: 'German', ru: 'Russian', pt: 'Portuguese',
    it: 'Italian', tr: 'Turkish', id: 'Indonesian', ur: 'Urdu', bn: 'Bengali', ne: 'Nepali'
};

function resolveLangCode(input) {
    if (!input) return null;
    const key = input.toLowerCase().trim();
    if (key === 'zh-cn') return 'zh-CN';
    if (VALID_CODES[key]) return key;
    if (LANG_MAP[key] && VALID_CODES[LANG_MAP[key]]) return LANG_MAP[key];
    return null;
}

module.exports = [
    // 🖼️ 1. GETPP
    {
        command: 'getpp',
        aliases: ['pp', 'dp'],
        category: 'tools',
        async execute(sock, msg, args, { reply, prefix, sender }) {
            const from = msg.key.remoteJid;
            const root = unwrapAll(msg.message);
            const ctx = root?.extendedTextMessage?.contextInfo;

            let targetJid = null;
            if (args.length > 0) {
                const digits = args.join('').replace(/[^0-9]/g, '');
                if (digits.length >= 7) targetJid = `${digits}@s.whatsapp.net`;
            } else if (ctx?.mentionedJid?.length > 0) {
                targetJid = ctx.mentionedJid[0];
            } else if (ctx?.participant) {
                targetJid = ctx.participant;
            } else {
                targetJid = sender;
            }

            if (!targetJid) {
                return reply(`⚠️ *ᴘʀᴏᴠɪᴅᴇ ᴀ ᴠᴀʟɪᴅ ɴᴜᴍʙᴇʀ!*\n_ᴇx: ${prefix}getpp 919876543210_`);
            }

            await sock.sendMessage(from, { react: { text: '🔍', key: msg.key } });

            try {
                let ppUrl = null;
                for (let i = 1; i <= 3; i++) {
                    try {
                        ppUrl = await sock.profilePictureUrl(targetJid, 'image');
                        if (ppUrl) break;
                    } catch (err) {
                        if (i === 3) throw err;
                        await sleep(800);
                    }
                }

                await sock.sendMessage(from, {
                    image: { url: ppUrl },
                    caption: `*👤 ᴘʀᴏꜰɪʟᴇ ᴘɪᴄᴛᴜʀᴇ*\n*ɴᴜᴍʙᴇʀ:* +${targetJid.split('@')[0]}\n\n${NORA_FOOTER}`
                }, { quoted: msg });

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch {
                await sendCalmError(sock, from, msg);
            }
        }
    },

    // 📱 2. QR
    {
        command: 'qr',
        aliases: ['qrcode', 'qrscan'],
        category: 'tools',
        async execute(sock, msg, args, { reply, prefix }) {
            const from = msg.key.remoteJid;
            const root = unwrapAll(msg.message);
            const quoted = unwrapAll(root?.extendedTextMessage?.contextInfo?.quotedMessage);
            const query = args.join(' ').trim();

            const isRepliedImage = Boolean(quoted?.imageMessage);
            const isImageUrl = /^https?:\/\/.+\.(png|jpe?g|webp|jfif|gif)(\?.*)?$/i.test(query) || /^https?:\/\/.+\/cdn\/.+/i.test(query);

            if (!query && !isRepliedImage) {
                return reply(
                    `⚠️ *ᴘʀᴏᴠɪᴅᴇ ᴛᴇxᴛ ᴏʀ ʀᴇᴘʟʏ ᴛᴏ ᴀ ǫʀ ɪᴍᴀɢᴇ!*\n` +
                    `_ɢᴇɴᴇʀᴀᴛᴇ: ${prefix}qr hello_\n` +
                    `_ꜱᴄᴀɴ: ${prefix}qr <image_url> (or reply to QR image)_`
                );
            }

            await sock.sendMessage(from, { react: { text: '⏳', key: msg.key } });
            let tempPath = null;

            try {
                if (isRepliedImage || isImageUrl) {
                    let scanUrl = query;
                    if (isRepliedImage) {
                        tempPath = await downloadToTemp(quoted.imageMessage, 'image', 'jpg');
                        const uploaded = await uploadMediaUrl(tempPath, `qr_${Date.now()}.jpg`);
                        scanUrl = uploaded.url;
                    }

                    const data = await fetchWithRetry(`${API_BASE}/api/qr?action=generate&url=${encodeURIComponent(scanUrl)}`, 3);
                    if (!data.result?.text) throw new Error('empty');

                    await sock.sendMessage(from, {
                        text: `╭━━〔 ǫʀ ꜱᴄᴀɴɴᴇʀ 〕━━╮\n┃\n┃  ${data.result.text}\n┃\n╰━━━━━━━━━━━━━━━━━╯\n\n${NORA_FOOTER}`
                    }, { quoted: msg });

                    await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
                    return;
                }

                const data = await fetchWithRetry(`${API_BASE}/api/qr?action=generate&text=${encodeURIComponent(query)}`, 3);

                let imgPayload;
                if (data.result?.base64) {
                    const b64 = data.result.base64.replace(/^data:image\/\w+;base64,/, '');
                    imgPayload = Buffer.from(b64, 'base64');
                } else if (data.result?.image_url) {
                    imgPayload = { url: data.result.image_url };
                } else {
                    throw new Error('empty');
                }

                await sock.sendMessage(from, {
                    image: imgPayload,
                    caption: `*◈ ǫʀ ɢᴇɴᴇʀᴀᴛᴇᴅ*\n*ᴅᴀᴛᴀ:* ${query}\n\n${NORA_FOOTER}`
                }, { quoted: msg });

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch {
                await sendCalmError(sock, from, msg);
            } finally {
                await cleanup(tempPath);
            }
        }
    },

    // 🔗 3. TINYURL
    {
        command: 'tinyurl',
        aliases: ['tiny', 'short', 'shorten'],
        category: 'tools',
        async execute(sock, msg, args, { reply, prefix }) {
            const from = msg.key.remoteJid;
            let url = args[0]?.trim();

            if (!url) {
                const root = unwrapAll(msg.message);
                const q = unwrapAll(root?.extendedTextMessage?.contextInfo?.quotedMessage);
                const qText = q?.conversation || q?.extendedTextMessage?.text || '';
                const match = qText.match(/https?:\/\/[^\s]+/);
                if (match) url = match[0];
            }

            if (!url) {
                return reply(`⚠️ *ᴘʀᴏᴠɪᴅᴇ ᴀ ᴜʀʟ ᴛᴏ ꜱʜᴏʀᴛᴇɴ!*\n_ᴇx: ${prefix}tinyurl https://youtube.com/..._`);
            }

            if (!/^https?:\/\//i.test(url)) url = 'https://' + url;

            await sock.sendMessage(from, { react: { text: '🔗', key: msg.key } });

            try {
                const data = await fetchWithRetry(`${API_BASE}/api/tinyurl?url=${encodeURIComponent(url)}`, 3);

                await sock.sendMessage(from, {
                    text: `*🔗 ᴛɪɴʏᴜʀʟ ꜱʜᴏʀᴛᴇɴᴇʀ*\n\n*ꜱʜᴏʀᴛ ᴜʀʟ:* ${data.result.short_url}\n*ᴏʀɪɡɪɴᴀʟ:* ${data.result.original_url}\n\n${NORA_FOOTER}`
                }, { quoted: msg });

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch {
                await sendCalmError(sock, from, msg);
            }
        }
    },

    // 🌐 4. TRANSLATE
    {
        command: 'translate',
        aliases: ['tr', 'trt'],
        category: 'tools',
        async execute(sock, msg, args, { reply, prefix }) {
            const from = msg.key.remoteJid;

            if (!args.length || args[0].toLowerCase() === 'list' || args[0].toLowerCase() === 'langs') {
                const langLines = Object.entries(VALID_CODES)
                    .map(([code, name]) => `┃  ◈ \`${code}\` : ${name}`)
                    .join('\n');

                return reply(
                    `╭━━〔 ᴛʀᴀɴꜱʟᴀᴛᴇ ʟᴀɴɢᴜᴀɢᴇꜱ 〕━━╮\n` +
                    `${langLines}\n` +
                    `╰━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
                    `_ᴜꜱᴀɢᴇ: ${prefix}tr ml hello_\n` +
                    `_ᴏʀ ʀᴇᴘʟʏ ᴛᴏ ᴀ ᴍᴇꜱꜱᴀɢᴇ ᴡɪᴛʜ: ${prefix}tr ml_`
                );
            }

            const targetCode = resolveLangCode(args[0]);
            if (!targetCode) {
                return reply(`⚠️ *ɪɴᴠᴀʟɪᴅ ʟᴀɴɢᴜᴀɢᴇ ᴄᴏᴅᴇ!* ᴛʏᴘᴇ \`${prefix}tr list\` ᴛᴏ ꜱᴇᴇ ᴀᴠᴀɪʟᴀʙʟᴇ ʟᴀɴɢᴜᴀɢᴇꜱ.`);
            }

            let textToTranslate = args.slice(1).join(' ').trim();
            if (!textToTranslate) {
                const root = unwrapAll(msg.message);
                const q = unwrapAll(root?.extendedTextMessage?.contextInfo?.quotedMessage);
                textToTranslate = q?.conversation || q?.extendedTextMessage?.text || q?.imageMessage?.caption || q?.videoMessage?.caption || '';
            }

            if (!textToTranslate) {
                return reply(`⚠️ *ᴘʀᴏᴠɪᴅᴇ ᴛᴇxᴛ ᴏʀ ʀᴇᴘʟʏ ᴛᴏ ᴀ ᴍᴇꜱꜱᴀɢᴇ!*\n_ᴇx: ${prefix}tr ${targetCode} hey tell about india_`);
            }

            await sock.sendMessage(from, { react: { text: '🌐', key: msg.key } });

            try {
                const data = await fetchWithRetry(
                    `${API_BASE}/api/translate?text=${encodeURIComponent(textToTranslate)}&to=${encodeURIComponent(targetCode)}`,
                    3
                );
                const res = data.result;

                await sock.sendMessage(from, {
                    text:
                        `*🌐 ᴛʀᴀɴꜱʟᴀᴛɪᴏɴ (${(res.from || 'auto').toUpperCase()} ➔ ${VALID_CODES[targetCode]})*\n\n` +
                        `${res.translated_text}\n\n${NORA_FOOTER}`
                }, { quoted: msg });

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch {
                await sendCalmError(sock, from, msg);
            }
        }
    },

    // ☁️ 5. URL
    {
        command: 'url',
        aliases: ['tourl', 'upload'],
        category: 'tools',
        async execute(sock, msg, args, { reply, prefix }) {
            const from = msg.key.remoteJid;
            const root = unwrapAll(msg.message);
            const target = unwrapAll(root?.extendedTextMessage?.contextInfo?.quotedMessage) || root;

            let mediaMsg = null, mediaType = null, ext = 'bin', fileName = null;

            if (target?.imageMessage) {
                mediaMsg = target.imageMessage; mediaType = 'image'; ext = 'jpg';
            } else if (target?.videoMessage) {
                mediaMsg = target.videoMessage; mediaType = 'video'; ext = 'mp4';
            } else if (target?.audioMessage) {
                mediaMsg = target.audioMessage; mediaType = 'audio'; ext = target.audioMessage.ptt ? 'ogg' : 'mp3';
            } else if (target?.stickerMessage) {
                mediaMsg = target.stickerMessage; mediaType = 'sticker'; ext = 'webp';
            } else if (target?.documentMessage) {
                mediaMsg = target.documentMessage; mediaType = 'document';
                fileName = target.documentMessage.fileName || `file_${Date.now()}.bin`;
                ext = path.extname(fileName).replace('.', '') || 'bin';
            }

            if (!mediaMsg) {
                return reply(`⚠️ *ʀᴇᴘʟʏ ᴛᴏ ᴀɴ ɪᴍᴀɢᴇ, ᴠɪᴅᴇᴏ, ᴀᴜᴅɪᴏ, ꜱᴛɪᴄᴋᴇʀ, ᴏʀ ᴅᴏᴄᴜᴍᴇɴᴛ ᴡɪᴛʜ ${prefix}url*`);
            }

            await sock.sendMessage(from, { react: { text: '☁️', key: msg.key } });

            let tempPath = null;
            try {
                tempPath = await downloadToTemp(mediaMsg, mediaType, ext);
                const finalName = fileName || `nora_${Date.now()}.${ext}`;
                const sizeMB = ((await fs.stat(tempPath)).size / (1024 * 1024)).toFixed(2);
                const uploaded = await uploadMediaUrl(tempPath, finalName);

                await sock.sendMessage(from, {
                    text:
                        `*☁️ ᴍᴇᴅɪᴀ ᴜᴘʟᴏᴀᴅᴇᴅ (${uploaded.host})*\n\n` +
                        `*ᴜʀʟ:* ${uploaded.url}\n` +
                        `*ꜱɪᴢᴇ:* ${sizeMB} ᴍʙ\n\n${NORA_FOOTER}`
                }, { quoted: msg });

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch {
                await sendCalmError(sock, from, msg);
            } finally {
                await cleanup(tempPath);
            }
        }
    },

    // 📸 6. SS
    {
        command: 'ss',
        aliases: ['fullss', 'screenshot', 'ssweb'],
        category: 'tools',
        async execute(sock, msg, args, { reply, prefix }) {
            const from = msg.key.remoteJid;
            let url = args[0]?.trim();

            if (!url) {
                const root = unwrapAll(msg.message);
                const q = unwrapAll(root?.extendedTextMessage?.contextInfo?.quotedMessage);
                const qText = q?.conversation || q?.extendedTextMessage?.text || '';
                const match = qText.match(/https?:\/\/[^\s]+/);
                if (match) url = match[0];
            }

            if (!url) {
                return reply(`⚠️ *ᴘʀᴏᴠɪᴅᴇ ᴀ ᴡᴇʙꜱɪᴛᴇ ᴜʀʟ!*\n_ᴇx: ${prefix}ss https://google.com_`);
            }

            if (!/^https?:\/\//i.test(url)) url = 'https://' + url;

            await sock.sendMessage(from, { react: { text: '📸', key: msg.key } });

            try {
                const data = await fetchWithRetry(`${API_BASE}/api/fullss?url=${encodeURIComponent(url)}`, 3, 45000);

                await sock.sendMessage(from, {
                    image: { url: data.result.image_url },
                    caption: `*📸 ᴡᴇʙ ꜱᴄʀᴇᴇɴꜱʜᴏᴛ*\n*ᴜʀʟ:* ${data.result.target_url || url}\n\n${NORA_FOOTER}`
                }, { quoted: msg });

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch {
                await sendCalmError(sock, from, msg);
            }
        }
    },

    // 📜 7. LATIN
    {
        command: 'latin',
        aliases: ['latinquote', 'latinsaying'],
        category: 'tools',
        async execute(sock, msg) {
            const from = msg.key.remoteJid;
            await sock.sendMessage(from, { react: { text: '📜', key: msg.key } });

            try {
                const data = await fetchWithRetry(`${API_BASE}/api/latin`, 3);
                const r = data.result;
                await sock.sendMessage(from, {
                    text:
                        `*📜 ʟᴀᴛɪɴ ᴘʜʀᴀꜱᴇ (#${r.id})*\n\n` +
                        `*“${r.latin}”*\n` +
                        `_ᴍᴇᴀɴɪɴɢ:_ ${r.meaning}\n\n${NORA_FOOTER}`
                }, { quoted: msg });

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch {
                await sendCalmError(sock, from, msg);
            }
        }
    },

    // 📦 8. APK DOWNLOADER
    {
        command: 'apk',
        aliases: ['apkdl', 'app'],
        category: 'tools',
        async execute(sock, msg, args, { reply, prefix }) {
            const from = msg.key.remoteJid;
            const query = args.join(' ').trim();

            if (!query) {
                return reply(`⚠️ *ᴘʀᴏᴠɪᴅᴇ ᴀɴ ᴀᴘᴘ ɴᴀᴍᴇ!*\n_ᴇx: ${prefix || '.'}apk whatsapp_`);
            }

            await sock.sendMessage(from, { react: { text: '📦', key: msg.key } });

            try {
                const data = await fetchWithRetry(`${API_BASE}/api/apk?q=${encodeURIComponent(query)}`, 3, 45000);
                const r = data.result;
                if (!r?.download_link) throw new Error('empty');

                const safeName = String(r.name || query).replace(/[\\/:*?"<>|]/g, '').trim();

                await sock.sendMessage(from, {
                    document: { url: r.download_link },
                    mimetype: 'application/vnd.android.package-archive',
                    fileName: `${safeName}.apk`,
                    caption:
                        `*📦 ɴᴏʀᴀ ᴀᴘᴋ ᴅᴏᴡɴʟᴏᴀᴅᴇʀ*\n\n` +
                        `*ᴀᴘᴘ:* ${r.name || query}\n` +
                        `*ꜱɪᴢᴇ:* ${r.size || 'N/A'}\n\n${NORA_FOOTER}`
                }, { quoted: msg });

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch {
                await sendCalmError(sock, from, msg);
            }
        }
    },

    // 🎶 9. LYRICS
    {
        command: 'lyrics',
        aliases: ['ly', 'lyric', 'songlyrics'],
        category: 'tools',
        async execute(sock, msg, args, { reply, prefix, footerText }) {
            const from = msg.key.remoteJid;
            const query = args.join(' ').trim();
            const p = prefix || '.';

            if (!query) {
                return reply(
                    `⚠️ *ᴘʀᴏᴠɪᴅᴇ ᴀ ꜱᴏɴɢ ɴᴀᴍᴇ!*\n` +
                    `_Ex: ${p}lyrics alone pt ll_\n` +
                    `_Ex: ${p}lyrics koodappirannor_`
                );
            }

            await sock.sendMessage(from, { react: { text: '🎵', key: msg.key } });

            try {
                const data = await fetchWithRetry(`${API_BASE}/api/lyrics?q=${encodeURIComponent(query)}`, 3);
                const res = data.result;
                if (!res?.lyrics) throw new Error('empty');

                const title = res.title || query;
                const artist = res.artist || 'Unknown Artist';
                const album = res.album ? `\n*💿 ᴀʟʙᴜᴍ:* ${res.album}` : '';
                const duration = res.duration ? `\n*⏱️ ᴅᴜʀᴀᴛɪᴏɴ:* ${res.duration}` : '';
                const lyricsText = String(res.lyrics).trim();

                const body =
                    `*🎶 ɴᴏʀᴀ ʟʏʀɪᴄꜱ*\n` +
                    `━━━━━━━━━━━━━━━━━━\n` +
                    `*🎵 ᴛɪᴛʟᴇ:* ${title}\n` +
                    `*🎤 ᴀʀᴛɪꜱᴛ:* ${artist}` +
                    `${album}${duration}\n` +
                    `━━━━━━━━━━━━━━━━━━\n\n` +
                    `${lyricsText}\n\n` +
                    (footerText || NORA_FOOTER);

                await sock.sendMessage(from, { text: body }, { quoted: msg });
                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch {
                await sendCalmError(sock, from, msg);
            }
        }
    },

    // 🎧 10. SONG FINDER (SHAZAM)
    {
        command: 'find',
        aliases: ['shazam', 'whatsong', 'songfind', 'identify'],
        category: 'tools',
        async execute(sock, msg, args, { reply, prefix, footerText }) {
            const from = msg.key.remoteJid;
            const p = prefix || '.';
            const root = unwrapAll(msg.message);
            const quoted = unwrapAll(root?.extendedTextMessage?.contextInfo?.quotedMessage);

            let mediaMsg = null, mediaType = null, ext = 'mp3', isVideo = false;

            if (quoted?.videoMessage) {
                mediaMsg = quoted.videoMessage; mediaType = 'video'; ext = 'mp4'; isVideo = true;
            } else if (quoted?.audioMessage) {
                mediaMsg = quoted.audioMessage; mediaType = 'audio'; ext = quoted.audioMessage.ptt ? 'ogg' : 'mp3';
            } else if (quoted?.documentMessage) {
                const mime = String(quoted.documentMessage.mimetype || '');
                if (mime.startsWith('video/')) {
                    mediaMsg = quoted.documentMessage; mediaType = 'document'; ext = 'mp4'; isVideo = true;
                } else if (mime.startsWith('audio/')) {
                    mediaMsg = quoted.documentMessage; mediaType = 'document'; ext = 'mp3';
                }
            }

            if (!mediaMsg) {
                return reply(
                    `⚠️ *ʀᴇᴘʟʏ ᴛᴏ ᴀ ᴠɪᴅᴇᴏ, ᴀᴜᴅɪᴏ, ᴏʀ ᴠᴏɪᴄᴇ ɴᴏᴛᴇ!*\n` +
                    `_ᴇx: ʀᴇᴘʟʏ ᴛᴏ ᴀ ʀᴇᴇʟ/ꜱᴏɴɢ ᴡɪᴛʜ \`${p}find\`_`
                );
            }

            await sock.sendMessage(from, { react: { text: '🎧', key: msg.key } });

            let tempRaw = null;
            let tempMp3 = null;

            try {
                tempRaw = await downloadToTemp(mediaMsg, mediaType, ext);
                let uploadPath = tempRaw;

                try {
                    tempMp3 = await convertToMp3Temp(tempRaw);
                    uploadPath = tempMp3;
                } catch {
                    if (isVideo) throw new Error('conv_failed');
                }

                const uploaded = await uploadShazamMp3(uploadPath, `track_${Date.now()}.mp3`);
                const data = await fetchWithRetry(`${API_BASE}/api/shazam?url=${encodeURIComponent(uploaded.url)}`, 3, 45000);
                const r = data.result;
                if (!r?.title) throw new Error('empty');

                const genres = Array.isArray(r.genres) && r.genres.length ? r.genres.join(', ') : null;
                const infoLines = [
                    `*🎵 ᴛɪᴛʟᴇ:* ${r.title}`,
                    r.artist ? `*🎤 ᴀʀᴛɪꜱᴛ:* ${r.artist}` : null,
                    r.album ? `*💿 ᴀʟʙᴜᴍ:* ${r.album}` : null,
                    r.duration ? `*⏱️ ᴅᴜʀᴀᴛɪᴏɴ:* ${r.duration}` : null,
                    r.release_date ? `*📅 ʀᴇʟᴇᴀꜱᴇᴅ:* ${r.release_date}` : null,
                    r.label ? `*🏷️ ʟᴀʙᴇʟ:* ${r.label}` : null,
                    genres ? `*🎼 ɢᴇɴʀᴇ:* ${genres}` : null
                ].filter(Boolean).join('\n');

                const caption =
                    `*🎧 ɴᴏʀᴀ ꜱᴏɴɢ ꜰɪɴᴅᴇʀ*\n` +
                    `━━━━━━━━━━━━━━━━━━\n` +
                    `${infoLines}\n` +
                    `━━━━━━━━━━━━━━━━━━\n` +
                    `_💡 Tip: Type \`${p}lyrics ${r.title}\` for lyrics!_\n\n` +
                    (footerText || NORA_FOOTER);

                await sock.sendMessage(from, { text: caption }, { quoted: msg });
                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch {
                await sendCalmError(sock, from, msg);
            } finally {
                await cleanup(tempRaw, tempMp3);
            }
        }
    },

    // 🔔 11. RINGTONE SEARCH (with Number Reply Handler)
    {
        command: 'ringtone',
        aliases: ['rt', 'ring'],
        category: 'tools',
        async before(sock, msg) {
            if (!pendingRingtoneMenus.size) return false;
            const root = unwrapAll(msg.message);
            const ext = root?.extendedTextMessage;
            const stanzaId = ext?.contextInfo?.stanzaId;
            if (!stanzaId || !pendingRingtoneMenus.has(stanzaId)) return false;

            const menu = pendingRingtoneMenus.get(stanzaId);
            if (menu.from !== msg.key.remoteJid) return false;

            const body = (ext?.text || '').trim();
            if (!/^\d+$/.test(body)) return false;

            const idx = parseInt(body, 10) - 1;
            if (idx < 0 || idx >= menu.items.length) return false;

            const picked = menu.items[idx];
            await sock.sendMessage(menu.from, { react: { text: '🔔', key: msg.key } });

            try {
                const safeTitle = String(picked.title || 'Ringtone').replace(/[\\/:*?"<>|]/g, '').trim();
                await sock.sendMessage(menu.from, {
                    audio: { url: picked.audio },
                    mimetype: 'audio/mpeg',
                    ptt: false,
                    fileName: `${safeTitle}.mp3`
                }, { quoted: msg });

                await sock.sendMessage(menu.from, { react: { text: '✅', key: msg.key } });
            } catch {
                await sendCalmError(sock, menu.from, msg);
            }
            return true;
        },
        async execute(sock, msg, args, { reply, prefix, footerText }) {
            const from = msg.key.remoteJid;
            const query = args.join(' ').trim();

            if (!query) {
                return reply(`⚠️ *ᴘʀᴏᴠɪᴅᴇ ᴀ ʀɪɴɢᴛᴏɴᴇ ɴᴀᴍᴇ!*\n_ᴇx: ${prefix || '.'}ringtone iPhone_`);
            }

            await sock.sendMessage(from, { react: { text: '🔔', key: msg.key } });

            try {
                const data = await fetchWithRetry(
                    `${API_BASE}/api/ringtone?text=${encodeURIComponent(query)}&limit=15`,
                    3
                );
                const items = Array.isArray(data.result) ? data.result.filter(r => r?.audio) : [];
                if (!items.length) throw new Error('empty');

                const lines = items.map((r, i) => `*${i + 1}.* ${r.title || 'Ringtone'}`).join('\n');
                const menuText =
                    `╭━━〔 *🔔 ɴᴏʀᴀ ʀɪɴɢᴛᴏɴᴇꜱ* 〕━━╮\n` +
                    `┃ *ǫᴜᴇʀʏ:* ${query}\n` +
                    `╰━━━━━━━━━━━━━━━━━━━━╯\n\n` +
                    `${lines}\n\n` +
                    `👉 _Reply with a number (1-${items.length}) to download!_\n` +
                    `${(footerText || NORA_FOOTER).trim()}`;

                const sent = await sock.sendMessage(from, { text: menuText }, { quoted: msg });
                if (sent?.key?.id) {
                    savePending(pendingRingtoneMenus, sent.key.id, { from, items });
                }

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch {
                await sendCalmError(sock, from, msg);
            }
        }
    },

    // ✨ 12. FANCY TEXT / FONT (Reply with number -> sends ONLY that font)
    {
        command: 'font',
        aliases: ['fancy', 'fancytext', 'style', 'fonts'],
        category: 'tools',
        async before(sock, msg) {
            if (!pendingFontMenus.size) return false;
            const root = unwrapAll(msg.message);
            const ext = root?.extendedTextMessage;
            const stanzaId = ext?.contextInfo?.stanzaId;
            if (!stanzaId || !pendingFontMenus.has(stanzaId)) return false;

            const menu = pendingFontMenus.get(stanzaId);
            if (menu.from !== msg.key.remoteJid) return false;

            const body = (ext?.text || '').trim();
            if (!/^\d+$/.test(body)) return false;

            const idx = parseInt(body, 10) - 1;
            if (idx < 0 || idx >= menu.styles.length) return false;

            const picked = menu.styles[idx];
            await sock.sendMessage(menu.from, { text: picked.styled_text }, { quoted: msg });
            return true;
        },
        async execute(sock, msg, args, { reply, prefix, footerText }) {
            const from = msg.key.remoteJid;
            let text = args.join(' ').trim();

            if (!text) {
                const root = unwrapAll(msg.message);
                const q = unwrapAll(root?.extendedTextMessage?.contextInfo?.quotedMessage);
                text = (q?.conversation || q?.extendedTextMessage?.text || '').trim();
            }

            if (!text) {
                return reply(`⚠️ *ᴘʀᴏᴠɪᴅᴇ ᴛᴇxᴛ ᴛᴏ ꜱᴛʏʟᴇ!*\n_ᴇx: ${prefix || '.'}font madhav_`);
            }

            await sock.sendMessage(from, { react: { text: '✨', key: msg.key } });

            try {
                const data = await fetchWithRetry(
                    `${API_BASE}/api/fancytext?text=${encodeURIComponent(text)}`,
                    3
                );
                const styles = Array.isArray(data.styles) ? data.styles.filter(s => s?.styled_text) : [];
                if (!styles.length) throw new Error('empty');

                const lines = styles.map((s, i) => `*${i + 1}.* ${s.styled_text}`).join('\n');
                const menuText =
                    `╭━━〔 *✨ ɴᴏʀᴀ ꜰᴀɴᴄʏ ꜰᴏɴᴛꜱ* 〕━━╮\n` +
                    `┃ *ᴛᴇxᴛ:* ${text}\n` +
                    `╰━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
                    `${lines}\n\n` +
                    `👉 _Reply with a number (1-${styles.length}) to get that font only!_\n` +
                    `${(footerText || NORA_FOOTER).trim()}`;

                const sent = await sock.sendMessage(from, { text: menuText }, { quoted: msg });
                if (sent?.key?.id) {
                    savePending(pendingFontMenus, sent.key.id, { from, styles });
                }

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch {
                await sendCalmError(sock, from, msg);
            }
        }
    }
];
