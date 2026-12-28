// File: plugins/logo/logo.js
const axios = require('axios');

const API_BASES = [
    (process.env.NORA_API || 'https://nora-api-3u2w.onrender.com').replace(/\/+$/, ''),
    (process.env.KIRAXMD_API || 'https://kiraxmd-api.onrender.com').replace(/\/+$/, '')
].filter((v, i, a) => v && a.indexOf(v) === i);

const CALM_ERROR = '⚠️ Something went wrong. Please try again in a moment.';
const NORA_FOOTER = '\n\n_ᴘᴏᴡᴇʀᴇᴅ ʙʏ ɴᴏʀᴀ x ᴍᴅ_';
const MAX_RETRIES = 2;

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

const LOGO_TYPES = [
    'firelogo', 'luxurygold', 'gradienttext', 'freecreate',
    'advancedglow', 'flag3dtext', 'logomaker', 'blackpinklogo',
    'blackpinkstyle', 'cartoonstyle', 'effectclouds', 'deletingtext',
    'makingneon', 'galaxystyle', 'galaxywallpaper', 'glitchtext',
    'glowingtext', 'lighteffects', 'neonglitch', 'papercutstyle',
    'pixelglitch', 'royaltext', 'sandsummer', 'summerbeach',
    'typographytext', 'underwatertext', 'watercolortext', 'writetext'
];

function unwrapMsg(m) {
    if (!m) return null;
    if (m.deviceSentMessage) return unwrapMsg(m.deviceSentMessage.message);
    if (m.ephemeralMessage) return unwrapMsg(m.ephemeralMessage.message);
    if (m.viewOnceMessage) return unwrapMsg(m.viewOnceMessage.message);
    if (m.viewOnceMessageV2) return unwrapMsg(m.viewOnceMessageV2.message);
    return m;
}

function getText(msg, args) {
    let text = args.join(' ').trim();
    if (!text) {
        const root = unwrapMsg(msg.message);
        const q = unwrapMsg(root?.extendedTextMessage?.contextInfo?.quotedMessage);
        text = (q?.conversation || q?.extendedTextMessage?.text || '').trim();
    }
    return text;
}

async function sendCalmError(sock, from, msg) {
    try {
        await sock.sendMessage(from, { react: { text: '❌', key: msg.key } });
        await sock.sendMessage(from, { text: CALM_ERROR }, { quoted: msg });
    } catch {}
}

async function fetchLogoBuffer(text, type) {
    let lastErr = null;
    const apiPath = `/api/textmaker?text=${encodeURIComponent(text)}&type=${encodeURIComponent(type)}`;

    for (const base of API_BASES) {
        for (let i = 1; i <= MAX_RETRIES; i++) {
            try {
                const res = await axios.get(`${base}${apiPath}`, {
                    responseType: 'arraybuffer',
                    timeout: 45000,
                    headers: { 'User-Agent': 'Mozilla/5.0' }
                });
                const ctype = String(res.headers['content-type'] || '');
                if (res.status === 200 && res.data && ctype.startsWith('image/')) {
                    return Buffer.from(res.data);
                }
                throw new Error('not_image');
            } catch (err) {
                lastErr = err;
                if (i < MAX_RETRIES) await sleep(1200);
            }
        }
    }
    throw lastErr || new Error('logo_failed');
}

async function generateAndSendLogo(sock, msg, type, text, footerText) {
    const from = msg.key.remoteJid;
    await sock.sendMessage(from, { react: { text: '🎨', key: msg.key } });

    try {
        const imgBuffer = await fetchLogoBuffer(text, type);
        await sock.sendMessage(from, {
            image: imgBuffer,
            caption: `*🎨 ${type.toUpperCase()}*${footerText || NORA_FOOTER}`
        }, { quoted: msg });

        await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
    } catch {
        await sendCalmError(sock, from, msg);
    }
}

const logoCommands = LOGO_TYPES.map((type) => ({
    command: type,
    category: 'logo',
    async execute(sock, msg, args, { reply, prefix, footerText }) {
        const text = getText(msg, args);
        if (!text) {
            return reply(`⚠️ *ᴘʀᴏᴠɪᴅᴇ ᴛᴇxᴛ ꜰᴏʀ ʟᴏɢᴏ!*\n_ᴇx: ${prefix || '.'}${type} madhav_`);
        }
        await generateAndSendLogo(sock, msg, type, text, footerText);
    }
}));

module.exports = [
    {
        command: 'logo',
        aliases: ['textmaker', 'logos'],
        category: 'logo',
        async execute(sock, msg, args, { reply, prefix, footerText }) {
            const p = prefix || '.';
            const first = (args[0] || '').toLowerCase();

            if (LOGO_TYPES.includes(first)) {
                const text = getText(msg, args.slice(1));
                if (!text) return reply(`⚠️ *ᴘʀᴏᴠɪᴅᴇ ᴛᴇxᴛ!*\n_ᴇx: ${p}logo ${first} madhav_`);
                return generateAndSendLogo(sock, msg, first, text, footerText);
            }

            const list = LOGO_TYPES.map((t, i) => `┃ ${i + 1}. \`${p}${t} <text>\``).join('\n');
            return reply(
                `╭━━〔 *🎨 ɴᴏʀᴀ ʟᴏɢᴏ ᴍᴀᴋᴇʀ (28)* 〕━━╮\n` +
                `${list}\n` +
                `╰━━━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
                `_ᴇx: ${p}luxurygold madhav_`
            );
        }
    },
    ...logoCommands
];
