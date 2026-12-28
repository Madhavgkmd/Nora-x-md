// File: plugins/nsfw/nsfw.js
const axios = require('axios');

const API_BASES = [
    (process.env.NORA_API || 'https://nora-api-3u2w.onrender.com').replace(/\/+$/, ''),
    (process.env.KIRAXMD_API || 'https://kiraxmd-api.onrender.com').replace(/\/+$/, '')
].filter((v, i, a) => v && a.indexOf(v) === i);

const CALM_ERROR = '⚠️ Something went wrong. Please try again in a moment.';
const NORA_FOOTER = '\n\n_ᴘᴏᴡᴇʀᴇᴅ ʙʏ ɴᴏʀᴀ x ᴍᴅ_';
const MAX_RETRIES = 2;

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

const NSFW_TYPES = ['sixtynine', 'anal', 'ass', 'bdsm', 'blck', 'boobs'];

async function sendCalmError(sock, from, msg) {
    try {
        await sock.sendMessage(from, { react: { text: '❌', key: msg.key } });
        await sock.sendMessage(from, { text: CALM_ERROR }, { quoted: msg });
    } catch {}
}

async function fetchNsfwMedia(type) {
    let lastErr = null;
    const apiPath = `/api/nsfw?type=${encodeURIComponent(type)}`;

    for (const base of API_BASES) {
        for (let i = 1; i <= MAX_RETRIES; i++) {
            try {
                const res = await axios.get(`${base}${apiPath}`, {
                    responseType: 'arraybuffer',
                    timeout: 45000,
                    headers: { 'User-Agent': 'Mozilla/5.0' }
                });
                const contentType = String(res.headers['content-type'] || '').toLowerCase();
                if (res.status === 200 && res.data && (contentType.includes('video') || contentType.includes('image'))) {
                    return {
                        buffer: Buffer.from(res.data),
                        isVideo: contentType.includes('video')
                    };
                }
                throw new Error('invalid_media');
            } catch (err) {
                lastErr = err;
                if (i < MAX_RETRIES) await sleep(1200);
            }
        }
    }
    throw lastErr || new Error('nsfw_failed');
}

async function sendNsfwMedia(sock, msg, type, footerText) {
    const from = msg.key.remoteJid;
    await sock.sendMessage(from, { react: { text: '⏳', key: msg.key } });

    try {
        const { buffer, isVideo } = await fetchNsfwMedia(type);
        const caption = `*🔞 ${type.toUpperCase()}*${footerText || NORA_FOOTER}`;

        if (isVideo) {
            await sock.sendMessage(from, {
                video: buffer,
                mimetype: 'video/mp4',
                caption
            }, { quoted: msg });
        } else {
            await sock.sendMessage(from, {
                image: buffer,
                caption
            }, { quoted: msg });
        }

        await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
    } catch {
        await sendCalmError(sock, from, msg);
    }
}

const nsfwCommands = NSFW_TYPES.map((type) => ({
    command: type,
    category: 'nsfw',
    async execute(sock, msg, args, { footerText }) {
        await sendNsfwMedia(sock, msg, type, footerText);
    }
}));

module.exports = [
    {
        command: 'nsfw',
        aliases: ['18+'],
        category: 'nsfw',
        async execute(sock, msg, args, { reply, prefix, footerText }) {
            const p = prefix || '.';
            const type = (args[0] || '').toLowerCase();

            if (NSFW_TYPES.includes(type)) {
                return sendNsfwMedia(sock, msg, type, footerText);
            }

            const list = NSFW_TYPES.map((t, i) => `┃ ${i + 1}. \`${p}${t}\``).join('\n');
            return reply(
                `╭━━〔 *🔞 ɴꜱꜰᴡ ᴄᴀᴛᴇɢᴏʀɪᴇꜱ* 〕━━╮\n` +
                `${list}\n` +
                `╰━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
                `_ᴇx: ${p}sixtynine_`
            );
        }
    },
    ...nsfwCommands
];
