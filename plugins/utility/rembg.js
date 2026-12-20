const axios = require('axios');
const { downloadContentFromMessage } = require('@whiskeysockets/baileys');

const API_BASE = (process.env.KIRAXMD_API || 'https://kiraxmd-api.onrender.com').replace(/\/+$/, '');
const IMGBB_KEY = (process.env.IMGBB_API_KEY || '').trim();
const NORA_FOOTER = '\n\n_ᴘᴏᴡᴇʀᴇᴅ ʙʏ ɴᴏʀᴀ_';
const CALM_ERROR = '⚠️ Something went wrong. Please try again in a moment.';
const MAX_RETRIES = 3;

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

const OCR_LANGS = {
    eng: 'English',
    mal: 'Malayalam',
    'eng+mal': 'English + Malayalam',
    hin: 'Hindi',
    'eng+hin': 'English + Hindi',
    tam: 'Tamil',
    tel: 'Telugu',
    kan: 'Kannada',
    ben: 'Bengali',
    urd: 'Urdu',
    ara: 'Arabic',
    jpn: 'Japanese',
    kor: 'Korean',
    spa: 'Spanish',
    fre: 'French',
    ger: 'German',
    rus: 'Russian'
};

const OCR_ALIASES = {
    en: 'eng', english: 'eng',
    ml: 'mal', malayalam: 'mal',
    'en+ml': 'eng+mal', 'ml+en': 'eng+mal', 'mal+eng': 'eng+mal',
    hi: 'hin', hindi: 'hin',
    'en+hi': 'eng+hin', 'hi+en': 'eng+hin', 'hin+eng': 'eng+hin',
    ta: 'tam', tamil: 'tam',
    te: 'tel', telugu: 'tel',
    kn: 'kan', kannada: 'kan',
    bn: 'ben', bengali: 'ben',
    ur: 'urd', urdu: 'urd',
    ar: 'ara', arabic: 'ara',
    ja: 'jpn', japanese: 'jpn',
    ko: 'kor', korean: 'kor',
    es: 'spa', spanish: 'spa',
    fr: 'fre', french: 'fre',
    de: 'ger', german: 'ger',
    ru: 'rus', russian: 'rus'
};

function resolveOcrLang(input) {
    if (!input) return null;
    const key = input.toLowerCase().trim();
    if (OCR_LANGS[key]) return key;
    if (OCR_ALIASES[key]) return OCR_ALIASES[key];
    return null;
}

function unwrapMsg(m) {
    if (!m) return null;
    if (m.deviceSentMessage) return unwrapMsg(m.deviceSentMessage.message);
    if (m.ephemeralMessage) return unwrapMsg(m.ephemeralMessage.message);
    if (m.viewOnceMessage) return unwrapMsg(m.viewOnceMessage.message);
    if (m.viewOnceMessageV2) return unwrapMsg(m.viewOnceMessageV2.message);
    if (m.viewOnceMessageV2Extension) return unwrapMsg(m.viewOnceMessageV2Extension.message);
    if (m.documentWithCaptionMessage) return unwrapMsg(m.documentWithCaptionMessage.message);
    return m;
}

async function sendCalmError(sock, from, msg) {
    try {
        await sock.sendMessage(from, { react: { text: '❌', key: msg.key } });
        await sock.sendMessage(from, { text: CALM_ERROR }, { quoted: msg });
    } catch {}
}

async function fetchWithRetry(url, timeout = 45000, retries = MAX_RETRIES) {
    for (let i = 1; i <= retries; i++) {
        try {
            const { data } = await axios.get(url, { timeout });
            if (data && data.status && data.result) return data;
            throw new Error('empty');
        } catch (err) {
            if (i === retries) throw err;
            await sleep(1200);
        }
    }
}

// Strict Uploader Order: Catbox -> Uguu -> Tmpfiles -> Litterbox -> ImgBB
async function uploadBufferMultiHost(buffer, fileName = `nora_${Date.now()}.jpg`) {
    const blob = new Blob([buffer], { type: 'image/jpeg' });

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
        if (res.ok && text.startsWith('http')) return text;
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
        if (data?.success && data?.files?.[0]?.url) return data.files[0].url;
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
            return data.data.url
                .replace('http://', 'https://')
                .replace('tmpfiles.org/', 'tmpfiles.org/dl/');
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
        if (res.ok && text.startsWith('http')) return text;
    } catch {}

    // 5. ImgBB (requires IMGBB_API_KEY)
    if (IMGBB_KEY) {
        try {
            const form = new FormData();
            form.append('image', buffer.toString('base64'));
            const res = await fetch(`https://api.imgbb.com/1/upload?key=${encodeURIComponent(IMGBB_KEY)}`, {
                method: 'POST',
                body: form,
                headers: { 'User-Agent': 'Mozilla/5.0' },
                signal: AbortSignal.timeout(25000)
            });
            const data = await res.json();
            const imgUrl = data?.data?.url || data?.data?.display_url;
            if (data?.success && imgUrl) return imgUrl;
        } catch {}
    }

    throw new Error('upload_failed');
}

async function getImageUrlOrUpload(msg, rawArgsText = '') {
    const urlMatch = rawArgsText.match(/https?:\/\/[^\s]+/i);
    if (urlMatch) return urlMatch[0];

    const selfMsg = unwrapMsg(msg.message);
    const quoted = unwrapMsg(selfMsg?.extendedTextMessage?.contextInfo?.quotedMessage);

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

    if (mediaNode) {
        const stream = await downloadContentFromMessage(mediaNode, mediaType);
        const chunks = [];
        for await (const chunk of stream) chunks.push(chunk);
        const buffer = Buffer.concat(chunks);
        return await uploadBufferMultiHost(buffer, `nora_${Date.now()}.jpg`);
    }

    const qText = quoted?.conversation || quoted?.extendedTextMessage?.text || '';
    const qUrl = qText.match(/https?:\/\/[^\s]+/i);
    if (qUrl) return qUrl[0];

    return null;
}

module.exports = [
    // 1. REMOVEBG
    {
        command: 'removebg',
        aliases: ['rbg', 'rmbg', 'nobg'],
        category: 'utility',
        async execute(sock, msg, args, { reply, footerText }) {
            const from = msg.key.remoteJid;
            await sock.sendMessage(from, { react: { text: '🔍', key: msg.key } });

            try {
                const imgUrl = await getImageUrlOrUpload(msg, args.join(' ').trim());
                if (!imgUrl) {
                    await sock.sendMessage(from, { react: { text: '⚠️', key: msg.key } });
                    return reply('⚠️ *Reply to an image or provide a valid Image URL!*');
                }

                const data = await fetchWithRetry(
                    `${API_BASE}/api/removebg?url=${encodeURIComponent(imgUrl)}`,
                    45000
                );
                if (!data.result?.removed_bg) throw new Error('empty');

                const base64Data = data.result.removed_bg.replace(/^data:image\/\w+;base64,/, '');
                const imageBuffer = Buffer.from(base64Data, 'base64');

                await sock.sendMessage(from, {
                    image: imageBuffer,
                    caption: `*◈ ɴᴏʀᴀ ʀᴇᴍᴏᴠᴇ-ʙɢ*\n*⚡ ʙᴀᴄᴋɢʀᴏᴜɴᴅ ʀᴇᴍᴏᴠᴇᴅ ✓*` + (footerText || NORA_FOOTER)
                }, { quoted: msg });

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch {
                await sendCalmError(sock, from, msg);
            }
        }
    },

    // 2. OCR (Parallel Confidence Pick + Manual 17 Languages)
    {
        command: 'ocr',
        aliases: ['img2text', 'readimg'],
        category: 'utility',
        async execute(sock, msg, args, { reply, footerText, prefix }) {
            const from = msg.key.remoteJid;
            const p = prefix || '.';
            const rawText = args.join(' ').trim();

            if (args[0] && ['list', 'langs', 'lang'].includes(args[0].toLowerCase())) {
                const lines = Object.entries(OCR_LANGS)
                    .map(([code, name]) => `┃ ◈ \`${code}\` — ${name}`)
                    .join('\n');
                return reply(
                    `╭━━〔 *🔤 ᴏᴄʀ ʟᴀɴɢᴜᴀɢᴇꜱ (17)* 〕━━╮\n` +
                    `${lines}\n` +
                    `╰━━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
                    `_Auto (Best Confidence): Reply to photo with \`${p}ocr\`_\n` +
                    `_Manual: Reply to photo with \`${p}ocr mal\` or \`${p}ocr eng+mal\`_`
                );
            }

            await sock.sendMessage(from, { react: { text: '🔍', key: msg.key } });

            try {
                const imgUrl = await getImageUrlOrUpload(msg, rawText);
                if (!imgUrl) {
                    await sock.sendMessage(from, { react: { text: '⚠️', key: msg.key } });
                    return reply(
                        `⚠️ *Reply to an image or provide an Image URL!*\n` +
                        `_Auto: ${p}ocr (reply to photo)_\n` +
                        `_Languages: ${p}ocr list_`
                    );
                }

                let manualLang = null;
                for (const token of args) {
                    if (/^https?:/i.test(token)) continue;
                    const resolved = resolveOcrLang(token);
                    if (resolved) {
                        manualLang = resolved;
                        break;
                    }
                }

                let bestData = null;
                let finalLang = manualLang || 'eng';

                if (manualLang) {
                    bestData = await fetchWithRetry(
                        `${API_BASE}/api/ocr?url=${encodeURIComponent(imgUrl)}&lang=${encodeURIComponent(manualLang)}`,
                        60000
                    );
                } else {
                    const parallelLangs = ['eng', 'eng+mal', 'eng+hin'];
                    const settled = await Promise.allSettled(
                        parallelLangs.map(async (lang) => {
                            const res = await fetchWithRetry(
                                `${API_BASE}/api/ocr?url=${encodeURIComponent(imgUrl)}&lang=${encodeURIComponent(lang)}`,
                                60000,
                                2
                            );
                            return { lang, data: res };
                        })
                    );

                    let bestConf = -1;
                    for (const item of settled) {
                        if (item.status !== 'fulfilled') continue;
                        const { lang, data } = item.value;
                        const text = String(data?.result?.text || '').trim();
                        if (!text) continue;
                        const conf = Number(data?.result?.confidence ?? 0);
                        if (conf > bestConf) {
                            bestConf = conf;
                            bestData = data;
                            finalLang = lang;
                        }
                    }
                }

                if (!bestData?.result?.text?.trim()) throw new Error('empty');

                const langLabel = OCR_LANGS[finalLang] || bestData.result.language || finalLang;
                const out =
                    `*◈ ɴᴏʀᴀ ᴏᴄʀ*\n` +
                    `*ʟᴀɴɢ:* ${langLabel}${!manualLang ? ' (Auto)' : ''} • *ᴄᴏɴꜰɪᴅᴇɴᴄᴇ:* ${bestData.result.confidence ?? 'N/A'}%\n\n` +
                    `${bestData.result.text.trim()}` +
                    (footerText || NORA_FOOTER);

                await sock.sendMessage(from, { text: out }, { quoted: msg });
                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch {
                await sendCalmError(sock, from, msg);
            }
        }
    },

    // 3. UPSCALE
    {
        command: 'upscale',
        aliases: ['hd', 'enhance', 'remini'],
        category: 'utility',
        async execute(sock, msg, args, { reply, footerText, prefix }) {
            const from = msg.key.remoteJid;
            await sock.sendMessage(from, { react: { text: '✨', key: msg.key } });

            try {
                const imgUrl = await getImageUrlOrUpload(msg, args.join(' ').trim());
                if (!imgUrl) {
                    await sock.sendMessage(from, { react: { text: '⚠️', key: msg.key } });
                    return reply(`⚠️ *Reply to an image or provide an Image URL!*\n_Ex: ${prefix || '.'}upscale (reply to photo)_`);
                }

                const data = await fetchWithRetry(
                    `${API_BASE}/api/upscale?url=${encodeURIComponent(imgUrl)}`,
                    90000
                );
                if (!data.result?.upscaled) throw new Error('empty');

                const res = data.result;
                const caption =
                    `*◈ ɴᴏʀᴀ ʜᴅ ᴜᴘꜱᴄᴀʟᴇ*\n` +
                    `*⚡ ꜱᴄᴀʟᴇ:* ${res.scale || 2}x • *⏱️ ᴛɪᴍᴇ:* ${res.time_taken || 'N/A'}` +
                    (footerText || NORA_FOOTER);

                await sock.sendMessage(from, {
                    image: { url: res.upscaled },
                    caption
                }, { quoted: msg });

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch {
                await sendCalmError(sock, from, msg);
            }
        }
    },

    // 4. WEATHER
    {
        command: 'weather',
        aliases: ['wthr', 'forecast'],
        category: 'utility',
        async execute(sock, msg, args, { reply, footerText, prefix }) {
            const from = msg.key.remoteJid;
            const city = args.join(' ').trim();
            if (!city) {
                return reply(`⚠️ *Provide a city name!*\n_Ex: ${prefix || '.'}weather kollam_`);
            }

            await sock.sendMessage(from, { react: { text: '🌤️', key: msg.key } });

            try {
                const data = await fetchWithRetry(
                    `${API_BASE}/api/weather?city=${encodeURIComponent(city)}&days=7`,
                    30000
                );
                if (!data.result?.current) throw new Error('empty');

                const { location: loc, current: cur, forecast = [] } = data.result;
                let text =
                    `*🌤️ ᴡᴇᴀᴛʜᴇʀ — ${loc.name}, ${loc.region || loc.country}*\n\n` +
                    `*ᴄᴏɴᴅɪᴛɪᴏɴ:* ${cur.condition}\n` +
                    `*ᴛᴇᴍᴘ:* ${cur.temp_c}°C (Feels like ${cur.feels_like_c}°C)\n` +
                    `*ʜᴜᴍɪᴅɪᴛʏ:* ${cur.humidity_percent}%\n` +
                    `*ᴡɪɴᴅ:* ${cur.wind_kmh} km/h\n` +
                    `*ᴘʀᴇꜱꜱᴜʀᴇ:* ${cur.pressure_hpa} hPa\n`;

                if (forecast.length) {
                    text += `\n*📅 ꜰᴏʀᴇᴄᴀꜱᴛ:*\n`;
                    forecast.slice(0, 5).forEach(f => {
                        text += `• *${f.date}:* ${f.condition.trim()} (${f.min_temp_c}°C - ${f.max_temp_c}°C)\n`;
                    });
                }

                await sock.sendMessage(from, { text: text.trim() + (footerText || NORA_FOOTER) }, { quoted: msg });
                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch {
                await sendCalmError(sock, from, msg);
            }
        }
    }
];
