// File: plugins/downloader/downloader_2.js
const axios = require('axios');

const API_BASES = [
    (process.env.NORA_API || 'https://nora-api-3u2w.onrender.com').replace(/\/+$/, ''),
    (process.env.KIRAXMD_API || 'https://kiraxmd-api.onrender.com').replace(/\/+$/, '')
].filter((v, i, a) => v && a.indexOf(v) === i);

const CALM_ERROR = '⚠️ Something went wrong. Please try again in a moment.';
const MAX_RETRIES = 2;

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function unwrapMsg(m) {
    if (!m) return null;
    if (m.deviceSentMessage) return unwrapMsg(m.deviceSentMessage.message);
    if (m.ephemeralMessage) return unwrapMsg(m.ephemeralMessage.message);
    if (m.viewOnceMessage) return unwrapMsg(m.viewOnceMessage.message);
    if (m.viewOnceMessageV2) return unwrapMsg(m.viewOnceMessageV2.message);
    return m;
}

function getQueryOrQuotedUrl(msg, args, urlRegex = /https?:\/\/[^\s]+/) {
    let query = args.join(' ').trim();
    if (!query) {
        const root = unwrapMsg(msg.message);
        const quotedMsg = unwrapMsg(root?.extendedTextMessage?.contextInfo?.quotedMessage);
        if (quotedMsg) {
            query = quotedMsg.conversation || quotedMsg.extendedTextMessage?.text || '';
            const match = query.match(urlRegex);
            if (match) query = match[0];
        }
    }
    return query.trim();
}

async function sendCalmError(sock, from, msg) {
    try {
        await sock.sendMessage(from, { react: { text: '❌', key: msg.key } });
        await sock.sendMessage(from, { text: CALM_ERROR }, { quoted: msg });
    } catch {}
}

async function withRetry(fn, retries = MAX_RETRIES, delayMs = 1500) {
    for (let attempt = 1; attempt <= retries; attempt++) {
        try {
            return await fn();
        } catch (err) {
            if (attempt >= retries) throw err;
            await sleep(delayMs);
        }
    }
}

async function fetchApiJson(apiPath, timeout = 25000) {
    let lastErr = null;
    for (const base of API_BASES) {
        try {
            return await withRetry(async () => {
                const { data } = await axios.get(`${base}${apiPath}`, { timeout });
                if (data && (data.status === true || data.status === 'success')) return data;
                throw new Error('invalid_response');
            });
        } catch (err) {
            lastErr = err;
        }
    }
    throw lastErr || new Error('all_apis_failed');
}

async function fetchBufferWithRetry(url, timeout = 45000, maxContentLength) {
    return withRetry(async () => {
        const res = await axios.get(url, {
            responseType: 'arraybuffer',
            timeout,
            ...(maxContentLength ? { maxContentLength } : {}),
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }
        });
        if (res.status === 200 && res.data) {
            return {
                buffer: Buffer.from(res.data),
                contentType: res.headers['content-type'] || ''
            };
        }
        throw new Error('invalid_buffer');
    }, 3);
}

module.exports = [
    // ==========================================
    // 📦 1. TERABOX DOWNLOADER
    // ==========================================
    {
        command: 'terabox',
        aliases: ['tb', 'tbdl', 'tera'],
        category: 'downloader',
        async execute(sock, msg, args, { reply, footerText }) {
            const from = msg.key.remoteJid;
            const query = getQueryOrQuotedUrl(msg, args);

            if (!query || (!query.includes('terabox') && !query.includes('1024terabox'))) {
                return reply('⚠️ *Provide a valid Terabox URL!*');
            }

            await sock.sendMessage(from, { react: { text: '🔍', key: msg.key } });

            try {
                const data = await fetchApiJson(`/api/terabox?url=${encodeURIComponent(query)}`, 30000);

                if (data.status !== 'success' || !data.url) throw new Error('empty');

                const downloadUrl = data.url;
                const fileName = data.title || 'Terabox_File.mp4';
                const tbCaption = `*◈ ɴᴏʀᴀ ᴛᴇʀᴀʙᴏx ᴍᴇᴅɪᴀ*\n*⚡ ʜᴅ ᴅᴏᴡɴʟᴏᴀᴅ ✓*`;

                const { buffer: mediaBuffer, contentType } = await fetchBufferWithRetry(
                    downloadUrl,
                    300000,
                    800 * 1024 * 1024
                );

                const sizeInMB = mediaBuffer.length / (1024 * 1024);

                if (sizeInMB > 50 || (!contentType.includes('video') && !contentType.includes('image'))) {
                    await sock.sendMessage(from, {
                        document: mediaBuffer,
                        mimetype: contentType || 'application/octet-stream',
                        fileName,
                        caption: `📄 *sᴇɴᴛ ᴀs ᴅᴏᴄᴜᴍᴇɴᴛ (${sizeInMB.toFixed(1)}ᴍʙ)*\n\n` + tbCaption + (footerText || '')
                    }, { quoted: msg });
                } else if (contentType.includes('video') || fileName.endsWith('.mp4')) {
                    await sock.sendMessage(from, {
                        video: mediaBuffer,
                        caption: tbCaption + (footerText || '')
                    }, { quoted: msg });
                } else {
                    await sock.sendMessage(from, {
                        image: mediaBuffer,
                        caption: tbCaption + (footerText || '')
                    }, { quoted: msg });
                }

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch {
                await sendCalmError(sock, from, msg);
            }
        }
    },

    // ==========================================
    // 🎵 2. SPOTIFY DOWNLOADER (Clean Audio)
    // ==========================================
    {
        command: 'spotify',
        aliases: ['spdl', 'spotifydl', 'spsong'],
        category: 'downloader',
        async execute(sock, msg, args, { reply }) {
            const from = msg.key.remoteJid;
            const query = getQueryOrQuotedUrl(msg, args);

            if (!query) return reply('⚠️ *Provide a Spotify Song Name or URL!*');

            await sock.sendMessage(from, { react: { text: '🔍', key: msg.key } });

            try {
                let spotifyUrl = query;

                if (!query.includes('spotify.com')) {
                    const searchData = await fetchApiJson(`/api/spotifysearch?q=${encodeURIComponent(query)}&limit=1`);

                    if (!searchData.result || searchData.result.length === 0) throw new Error('empty');
                    spotifyUrl = searchData.result[0].spotify_url;
                }

                const dlData = await fetchApiJson(`/api/spotify?url=${encodeURIComponent(spotifyUrl)}`);

                if (!dlData.result || !dlData.result.mp3) throw new Error('empty');

                const { title, mp3 } = dlData.result;

                try {
                    const { buffer: audioBuffer } = await fetchBufferWithRetry(mp3);
                    await sock.sendMessage(from, {
                        audio: audioBuffer,
                        mimetype: 'audio/mpeg',
                        ptt: false,
                        fileName: `${title}.mp3`
                    }, { quoted: msg });
                } catch {
                    await sock.sendMessage(from, {
                        audio: { url: mp3 },
                        mimetype: 'audio/mpeg',
                        ptt: false,
                        fileName: `${title}.mp3`
                    }, { quoted: msg });
                }

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch {
                await sendCalmError(sock, from, msg);
            }
        }
    },

    // ==========================================
    // 🎬 3. TIKTOK DOWNLOADER (Video Only)
    // ==========================================
    {
        command: 'tiktok',
        aliases: ['tt', 'tik', 'ttdl'],
        category: 'downloader',
        async execute(sock, msg, args, { reply, footerText }) {
            const from = msg.key.remoteJid;
            const query = getQueryOrQuotedUrl(msg, args);

            if (!query || !query.includes('tiktok.com')) {
                return reply('⚠️ *Provide a valid TikTok URL!*');
            }

            await sock.sendMessage(from, { react: { text: '🔍', key: msg.key } });

            try {
                const data = await fetchApiJson(`/api/tiktok?url=${encodeURIComponent(query)}`);

                if (!data?.result?.video_url) throw new Error('empty');

                const ttCaption = `*◈ ɴᴏʀᴀ ᴛɪᴋᴛᴏᴋ ᴅᴏᴡɴʟᴏᴀᴅᴇʀ*\n*⚡ ʜᴅ ᴅᴏᴡɴʟᴏᴀᴅ ✓*`;

                await sock.sendMessage(from, {
                    video: { url: data.result.video_url },
                    caption: ttCaption + (footerText || '')
                }, { quoted: msg });

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch {
                await sendCalmError(sock, from, msg);
            }
        }
    },

    // ==========================================
    // 🐦 4. TWITTER / X DOWNLOADER (Direct URL Stream)
    // ==========================================
    {
        command: 'twitter',
        aliases: ['tw', 'twdl', 'x'],
        category: 'downloader',
        async execute(sock, msg, args, { reply, footerText }) {
            const from = msg.key.remoteJid;
            const query = getQueryOrQuotedUrl(msg, args, /https?:\/\/(www\.)?(twitter\.com|x\.com)\/[^\s]+/);

            if (!query || (!query.includes('twitter.com') && !query.includes('x.com'))) {
                return reply('⚠️ *Provide a valid Twitter/X URL!*');
            }

            await sock.sendMessage(from, { react: { text: '⏳', key: msg.key } });

            try {
                const data = await fetchApiJson(`/api/twitter?url=${encodeURIComponent(query)}`, 20000);
                const videoUrl = data?.result?.video_url;

                if (!videoUrl) throw new Error('empty');

                let sizeInMB = 0;
                try {
                    const headRes = await axios.head(videoUrl, { timeout: 10000 });
                    const contentLength = headRes.headers['content-length'];
                    if (contentLength) {
                        sizeInMB = parseInt(contentLength, 10) / (1024 * 1024);
                    }
                } catch {}

                const twCaption = `*◈ ɴᴏʀᴀ ᴛᴡɪᴛᴛᴇʀ ᴅᴏᴡɴʟᴏᴀᴅᴇʀ*\n*⚡ ʜᴅ ᴅᴏᴡɴʟᴏᴀᴅ ✓*`;

                if (sizeInMB > 50) {
                    await sock.sendMessage(from, {
                        document: { url: videoUrl },
                        mimetype: 'video/mp4',
                        fileName: 'Twitter_Video.mp4',
                        caption: `📄 *sᴇɴᴛ ᴀs ᴅᴏᴄᴜᴍᴇɴᴛ (${sizeInMB.toFixed(1)}ᴍʙ)*\n\n` + twCaption + (footerText || '')
                    }, { quoted: msg });
                } else {
                    await sock.sendMessage(from, {
                        video: { url: videoUrl },
                        caption: twCaption + (footerText || '')
                    }, { quoted: msg });
                }

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch {
                await sendCalmError(sock, from, msg);
            }
        }
    }
];
