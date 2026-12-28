// File: plugins/anime/anime.js
const axios = require('axios');

const API_BASES = [
    (process.env.NORA_API || 'https://nora-api-3u2w.onrender.com').replace(/\/+$/, ''),
    (process.env.KIRAXMD_API || 'https://kiraxmd-api.onrender.com').replace(/\/+$/, '')
].filter((v, i, a) => v && a.indexOf(v) === i);

const CALM_ERROR = '⚠️ Something went wrong. Please try again in a moment.';

async function sendCalmError(sock, from, msg) {
    try {
        await sock.sendMessage(from, { react: { text: '❌', key: msg.key } });
        await sock.sendMessage(from, { text: CALM_ERROR }, { quoted: msg });
    } catch {}
}

async function fetchAnimeApi(endpoint, timeoutMs = 30000) {
    let lastErr = null;
    for (const base of API_BASES) {
        try {
            const res = await fetch(`${base}/api/${endpoint}`, {
                headers: { 'User-Agent': 'Mozilla/5.0' },
                signal: AbortSignal.timeout(timeoutMs)
            });
            if (!res.ok) throw new Error('failed');
            const data = await res.json();
            if (data?.status && data?.result) return data.result;
            throw new Error('empty');
        } catch (err) {
            lastErr = err;
        }
    }
    throw lastErr || new Error('all_apis_failed');
}

async function fetchAnimeBuffer(endpoint, timeoutMs = 20000) {
    let lastErr = null;
    for (const base of API_BASES) {
        try {
            const { data } = await axios.get(`${base}/api/${endpoint}`, {
                responseType: 'arraybuffer',
                headers: { 'User-Agent': 'Mozilla/5.0' },
                timeout: timeoutMs
            });
            if (data && data.byteLength > 100) return Buffer.from(data);
        } catch (err) {
            lastErr = err;
        }
    }
    throw lastErr || new Error('all_apis_failed');
}

function createImageCommand(command, endpoint, title, aliases = []) {
    return {
        command,
        aliases,
        category: 'anime',
        async execute(sock, msg, args, { footerText }) {
            const from = msg.key.remoteJid;
            await sock.sendMessage(from, { react: { text: '⏳', key: msg.key } });

            try {
                const url = await fetchAnimeApi(endpoint);
                const caption = `*◈ ${title}*` + (footerText || '\n_ᴘᴏᴡᴇʀᴇᴅ ʙʏ ɴᴏʀᴀ_');

                await sock.sendMessage(
                    from,
                    {
                        image: { url },
                        caption
                    },
                    { quoted: msg }
                );
                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch {
                await sendCalmError(sock, from, msg);
            }
        }
    };
}

module.exports = [
    {
        command: 'astatus',
        aliases: ['animestatus', 'amv'],
        category: 'anime',
        async execute(sock, msg, args, { footerText }) {
            const from = msg.key.remoteJid;
            await sock.sendMessage(from, { react: { text: '⏳', key: msg.key } });

            try {
                const url = await fetchAnimeApi('astatus');
                const caption = `*◈ ᴀɴɪᴍᴇ ꜱᴛᴀᴛᴜꜱ*` + (footerText || '\n_ᴘᴏᴡᴇʀᴇᴅ ʙʏ ɴᴏʀᴀ_');

                await sock.sendMessage(
                    from,
                    {
                        video: { url },
                        mimetype: 'video/mp4',
                        caption
                    },
                    { quoted: msg }
                );
                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch {
                await sendCalmError(sock, from, msg);
            }
        }
    },
    {
        command: 'couplepp',
        aliases: ['cpp', 'couple'],
        category: 'anime',
        async execute(sock, msg, args, { footerText }) {
            const from = msg.key.remoteJid;
            await sock.sendMessage(from, { react: { text: '⏳', key: msg.key } });

            try {
                const result = await fetchAnimeApi('couplepp');
                const footer = footerText || '\n_ᴘᴏᴡᴇʀᴇᴅ ʙʏ ɴᴏʀᴀ_';

                if (result.male) {
                    await sock.sendMessage(
                        from,
                        {
                            image: { url: result.male },
                            caption: `*◈ ᴄᴏᴜᴘʟᴇ ᴘᴘ (ᴍᴀʟᴇ)*${footer}`
                        },
                        { quoted: msg }
                    );
                }

                if (result.female) {
                    await sock.sendMessage(
                        from,
                        {
                            image: { url: result.female },
                            caption: `*◈ ᴄᴏᴜᴘʟᴇ ᴘᴘ (ꜰᴇᴍᴀʟᴇ)*${footer}`
                        },
                        { quoted: msg }
                    );
                }

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch {
                await sendCalmError(sock, from, msg);
            }
        }
    },
    {
        command: 'waifu',
        aliases: ['waifupic'],
        category: 'anime',
        async execute(sock, msg, args, { footerText }) {
            const from = msg.key.remoteJid;
            await sock.sendMessage(from, { react: { text: '⏳', key: msg.key } });

            try {
                const buffer = await fetchAnimeBuffer('waifu');
                const caption = `*◈ ᴡᴀɪꜰᴜ*` + (footerText || '\n_ᴘᴏᴡᴇʀᴇᴅ ʙʏ ɴᴏʀᴀ_');

                await sock.sendMessage(
                    from,
                    {
                        image: buffer,
                        caption
                    },
                    { quoted: msg }
                );
                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch {
                await sendCalmError(sock, from, msg);
            }
        }
    },
    createImageCommand('itachi', 'itachi', 'ɪᴛᴀᴄʜɪ'),
    createImageCommand('itori', 'itori', 'ɪᴛᴏʀɪ'),
    createImageCommand('loli', 'loli', 'ʟᴏʟɪ'),
    createImageCommand('miku', 'miku', 'ᴍɪᴋᴜ'),
    createImageCommand('naruto', 'naruto', 'ɴᴀʀᴜᴛᴏ'),
    createImageCommand('nezuko', 'nezuko', 'ɴᴇᴢᴜᴋᴏ')
];
