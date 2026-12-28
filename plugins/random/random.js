// File: plugins/random/random.js
const axios = require('axios');

const API_BASES = [
    (process.env.NORA_API || 'https://nora-api-3u2w.onrender.com').replace(/\/+$/, ''),
    (process.env.KIRAXMD_API || 'https://kiraxmd-api.onrender.com').replace(/\/+$/, '')
].filter((v, i, a) => v && a.indexOf(v) === i);

const CALM_ERROR = '⚠️ Something went wrong. Please try again in a moment.';
const NORA_FOOTER = '\n\n_ᴘᴏᴡᴇʀᴇᴅ ʙʏ ɴᴏʀᴀ x ᴍᴅ_';
const MAX_RETRIES = 2;

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

const RANDOM_TYPES = [
    'bluearchive', 'boypic', 'car', 'cat', 'dog',
    'chinagirl', 'hijabgirl', 'indonesiagirl', 'japangirl',
    'koreangirl', 'malaysiagirl', 'thailandgirl', 'vietnamgirl'
];

async function sendCalmError(sock, from, msg) {
    try {
        await sock.sendMessage(from, { react: { text: '❌', key: msg.key } });
        await sock.sendMessage(from, { text: CALM_ERROR }, { quoted: msg });
    } catch {}
}

async function fetchRandomImage(type) {
    let lastErr = null;
    const apiPath = `/api/randompic?type=${encodeURIComponent(type)}`;

    for (const base of API_BASES) {
        for (let i = 1; i <= MAX_RETRIES; i++) {
            try {
                const res = await axios.get(`${base}${apiPath}`, {
                    responseType: 'arraybuffer',
                    timeout: 30000,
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
    throw lastErr || new Error('randompic_failed');
}

async function sendRandomPic(sock, msg, type, footerText) {
    const from = msg.key.remoteJid;
    await sock.sendMessage(from, { react: { text: '📸', key: msg.key } });

    try {
        const imgBuffer = await fetchRandomImage(type);
        await sock.sendMessage(from, {
            image: imgBuffer,
            caption: `*◈ ${type.toUpperCase()}*${footerText || NORA_FOOTER}`
        }, { quoted: msg });

        await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
    } catch {
        await sendCalmError(sock, from, msg);
    }
}

const randomCommands = RANDOM_TYPES.map((type) => ({
    command: type,
    category: 'random',
    async execute(sock, msg, args, { footerText }) {
        await sendRandomPic(sock, msg, type, footerText);
    }
}));

module.exports = [
    {
        command: 'randompic',
        aliases: ['rpic', 'random'],
        category: 'random',
        async execute(sock, msg, args, { reply, prefix, footerText }) {
            const p = prefix || '.';
            const type = (args[0] || '').toLowerCase();

            if (RANDOM_TYPES.includes(type)) {
                return sendRandomPic(sock, msg, type, footerText);
            }

            const list = RANDOM_TYPES.map((t, i) => `┃ ${i + 1}. \`${p}${t}\``).join('\n');
            return reply(
                `╭━━〔 *📸 ʀᴀɴᴅᴏᴍ ᴘʜᴏᴛᴏꜱ (13)* 〕━━╮\n` +
                `${list}\n` +
                `╰━━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
                `_ᴇx: ${p}car_`
            );
        }
    },
    ...randomCommands
];
