const API_BASE = (process.env.KIRAXMD_API || 'https://kiraxmd-api.onrender.com').replace(/\/+$/, '');
const DEFAULT_FOOTER = '_ᴘᴏᴡᴇʀᴇᴅ ʙʏ ɴᴏʀᴀ x ᴍᴅ_';
const CALM_ERROR = '⚠️ Something went wrong. Please try again in a moment.';
const MAX_RETRIES = 3;

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

const YOUTUBE_HOSTS = new Set([
    'youtube.com',
    'www.youtube.com',
    'm.youtube.com',
    'music.youtube.com',
    'youtu.be',
    'www.youtu.be'
]);

const toSmallCaps = (text) => {
    const map = {
        'a': 'ᴀ', 'b': 'ʙ', 'c': 'ᴄ', 'd': 'ᴅ', 'e': 'ᴇ', 'f': 'ꜰ', 'g': 'ɢ', 'h': 'ʜ',
        'i': 'ɪ', 'j': 'ᴊ', 'k': 'ᴋ', 'l': 'ʟ', 'm': 'ᴍ', 'n': 'ɴ', 'o': 'ᴏ', 'p': 'ᴘ',
        'q': 'ǫ', 'r': 'ʀ', 's': 'ꜱ', 't': 'ᴛ', 'u': 'ᴜ', 'v': 'ᴠ', 'w': 'ᴡ', 'x': 'x',
        'y': 'ʏ', 'z': 'ᴢ'
    };
    return String(text || '').toLowerCase().split('').map(c => map[c] || c).join('');
};

function cleanName(name) {
    return String(name || 'YouTube_Media')
        .replace(/[\\/:*?"<>|\r\n]+/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 100) || 'YouTube_Media';
}

function extractYoutubeUrl(text = '') {
    const match = String(text).match(/\bhttps?:\/\/\S+/i)?.[0];
    if (!match) return null;
    try {
        const u = new URL(match.replace(/[)\]\.,!?>]*$/, ''));
        const host = u.hostname.toLowerCase();
        if (!YOUTUBE_HOSTS.has(host)) return null;
        const [first, second] = u.pathname.split('/').filter(Boolean);
        let id = null;
        if (host.endsWith('youtu.be')) id = first;
        else if (first === 'watch') id = u.searchParams.get('v');
        else if (['shorts', 'live', 'embed', 'v'].includes(first)) id = second;
        return /^[\w-]{11}$/.test(id || '') ? `https://www.youtube.com/watch?v=${id}` : null;
    } catch {
        return null;
    }
}

function unwrapMessage(message) {
    let m = message;
    while (m) {
        if (m.deviceSentMessage?.message) m = m.deviceSentMessage.message;
        else if (m.ephemeralMessage?.message) m = m.ephemeralMessage.message;
        else if (m.viewOnceMessage?.message) m = m.viewOnceMessage.message;
        else if (m.viewOnceMessageV2?.message) m = m.viewOnceMessageV2.message;
        else break;
    }
    return m;
}

function getQuotedText(msg) {
    const q = unwrapMessage(msg.message)?.extendedTextMessage?.contextInfo?.quotedMessage;
    return (
        q?.conversation ||
        q?.extendedTextMessage?.text ||
        q?.imageMessage?.caption ||
        q?.videoMessage?.caption ||
        ''
    );
}

async function sendCalmError(sock, from, msg, statusMsg = null) {
    try {
        await sock.sendMessage(from, { react: { text: '❌', key: msg.key } });
        if (statusMsg?.key) {
            await sock.sendMessage(from, { text: CALM_ERROR, edit: statusMsg.key });
        } else {
            await sock.sendMessage(from, { text: CALM_ERROR }, { quoted: msg });
        }
    } catch {}
}

async function fetchJsonWithRetry(url, timeoutMs = 45000, retries = MAX_RETRIES) {
    for (let i = 1; i <= retries; i++) {
        try {
            const res = await fetch(url, {
                headers: { 'User-Agent': 'Mozilla/5.0' },
                signal: AbortSignal.timeout(timeoutMs)
            });
            if (!res.ok) throw new Error('http_error');
            const data = await res.json();
            if (data && data.status) return data;
            throw new Error('empty');
        } catch (err) {
            if (i === retries) throw err;
            await sleep(1200);
        }
    }
}

async function searchYts(query) {
    const data = await fetchJsonWithRetry(`${API_BASE}/api/yts?q=${encodeURIComponent(query)}`);
    if (!Array.isArray(data.result) || !data.result.length) {
        throw new Error('empty');
    }
    return data.result;
}

module.exports = [
    {
        command: 'yt',
        aliases: ['ytv', 'ytmp4', 'video'],
        category: 'downloader',
        async execute(sock, msg, args, { reply, prefix, footerText }) {
            const from = msg.key.remoteJid;
            const raw = args.join(' ').trim() || getQuotedText(msg);

            if (!raw) {
                return reply(`⚠️ *Provide a YouTube link or search query!*\n_Ex: ${prefix || '.'}yt (Yt Link)`);
            }

            await sock.sendMessage(from, { react: { text: '⏳', key: msg.key } });

            try {
                let targetUrl = extractYoutubeUrl(raw);
                let searchTitle = null;

                if (!targetUrl) {
                    const results = await searchYts(raw);
                    targetUrl = results[0]?.url;
                    searchTitle = results[0]?.title;
                    if (!targetUrl) throw new Error('empty');
                }

                const data = await fetchJsonWithRetry(
                    `${API_BASE}/api/ytv?url=${encodeURIComponent(targetUrl)}&quality=720`
                );
                const info = data?.result;
                const videoUrl = info?.download || info?.stream_url;

                if (!videoUrl) throw new Error('empty');

                await sock.sendMessage(from, { react: { text: '⬇️', key: msg.key } });

                const title = info.title || searchTitle || 'YouTube Video';
                const footer = (footerText || `\n\n${DEFAULT_FOOTER}`).trim();
                const caption = `*${title}*\n\n${footer}`;

                await sock.sendMessage(
                    from,
                    {
                        video: { url: videoUrl },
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
        command: 'play',
        aliases: ['yta', 'ytmp3', 'song', 'audio'],
        category: 'downloader',
        async execute(sock, msg, args, { reply, prefix }) {
            const from = msg.key.remoteJid;
            const query = args.join(' ').trim() || getQuotedText(msg);

            if (!query) {
                return reply(
                    `⚠️ *Provide a Song Name or YouTube Link!*\n` +
                    `_Ex: ${prefix || '.'}play kiliye kiliye_\n` +
                    `_Ex: ${prefix || '.'}play https://youtu.be/..._`
                );
            }

            await sock.sendMessage(from, { react: { text: '🎵', key: msg.key } });
            const statusMsg = await sock.sendMessage(
                from,
                { text: `*ɴᴏʀᴀ ꜱᴇᴀʀᴄʜɪɴɢ : ${toSmallCaps(query)}*` },
                { quoted: msg }
            );

            try {
                let targetUrl = extractYoutubeUrl(query);
                let fullTitle = null;

                if (!targetUrl) {
                    const results = await searchYts(query);
                    targetUrl = results[0]?.url;
                    fullTitle = results[0]?.title;
                    if (!targetUrl) throw new Error('empty');
                }

                if (fullTitle) {
                    await sock.sendMessage(from, {
                        text: `*ɴᴏʀᴀ ᴅᴏᴡɴʟᴏᴀᴅɪɴɢ : ${toSmallCaps(fullTitle)}*`,
                        edit: statusMsg.key
                    }).catch(() => {});
                }

                const data = await fetchJsonWithRetry(
                    `${API_BASE}/api/yta?url=${encodeURIComponent(targetUrl)}`
                );
                const info = data?.result;
                const audioUrl = info?.audio_url || info?.download;

                if (!audioUrl) throw new Error('empty');

                const finalTitle = info.title || fullTitle || 'YouTube Audio';

                if (!fullTitle) {
                    await sock.sendMessage(from, {
                        text: `*ɴᴏʀᴀ ᴅᴏᴡɴʟᴏᴀᴅɪɴɢ : ${toSmallCaps(finalTitle)}*`,
                        edit: statusMsg.key
                    }).catch(() => {});
                }

                await sock.sendMessage(from, { react: { text: '⬇️', key: msg.key } });

                await sock.sendMessage(
                    from,
                    {
                        audio: { url: audioUrl },
                        mimetype: 'audio/mpeg',
                        ptt: false,
                        fileName: `${cleanName(finalTitle)}.mp3`
                    },
                    { quoted: msg }
                );

                await sock.sendMessage(from, {
                    text: `*ɴᴏʀᴀ ᴅᴏᴡɴʟᴏᴀᴅᴇᴅ : ${toSmallCaps(finalTitle)}*`,
                    edit: statusMsg.key
                }).catch(() => {});

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch {
                await sendCalmError(sock, from, msg, statusMsg);
            }
        }
    },
    {
        command: 'yts',
        aliases: ['ytsearch'],
        category: 'downloader',
        async execute(sock, msg, args, { reply, prefix }) {
            const from = msg.key.remoteJid;
            const query = args.join(' ').trim();
            if (!query) return reply(`⚠️ *Provide a search query!*\n_Ex: ${prefix || '.'}yts kiliye kiliye_`);

            await sock.sendMessage(from, { react: { text: '🔎', key: msg.key } });
            try {
                const results = (await searchYts(query)).slice(0, 5);
                let out = `*◈ ʏᴏᴜᴛᴜʙᴇ ꜱᴇᴀʀᴄʜ*\n\n`;
                results.forEach((v, i) => {
                    out += `*${i + 1}. ${v.title}*\n⏱️ ${v.duration || 'N/A'} • 👤 ${v.channel || 'YouTube'}\n🔗 ${v.url}\n\n`;
                });
                await reply(out.trim());
                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch {
                await sendCalmError(sock, from, msg);
            }
        }
    }
];