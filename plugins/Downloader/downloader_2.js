// File: plugins/downloader/downloader_2.js
// Merged Single File: gdrive, terabox, spotify, tiktok, twitter
// Local scrapers (gdrive, tiktok, twitter) with API fallback; terabox & spotify on API

const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const axios = require('axios');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');

const { scrapeGdrive } = require('../../lib/scraper/gdrive');
const { scrapeTikTok } = require('../../lib/scraper/tiktok');
const { scrapeTwitter } = require('../../lib/scraper/twitter');

const API_BASES = [
    (process.env.NORA_API || 'https://nora-api-3u2w.onrender.com').replace(/\/+$/, ''),
    (process.env.KIRAXMD_API || 'https://kiraxmd-api.onrender.com').replace(/\/+$/, '')
].filter((v, i, a) => v && a.indexOf(v) === i);

const DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const MOBILE_UA = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

const MAX_DOWNLOAD_BYTES = 150 * 1024 * 1024; // 150 MB safety cap for 256 MB RAM / 512 MB Disk
const MAX_DOWNLOAD_MB = Math.round(MAX_DOWNLOAD_BYTES / 1024 / 1024);
const DOC_THRESHOLD_MB = 50;
const MAX_MEDIA_ITEMS = 10;
const MAX_RETRIES = 2;
const CALM_ERROR = '⚠️ Something went wrong. Please try again in a moment.';

const ipv4Agent = new https.Agent({ family: 4, keepAlive: true, maxSockets: 10 });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ==========================================
// Shared Helpers
// ==========================================
function formatBytes(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return 'Unknown';
    const units = ['B', 'KB', 'MB', 'GB'];
    let i = 0;
    let val = n;
    while (val >= 1024 && i < units.length - 1) {
        val /= 1024;
        i++;
    }
    return `${val.toFixed(2)} ${units[i]}`;
}

function parseFilenameFromHeader(disposition) {
    if (!disposition) return null;
    const utf8Match = disposition.match(/filename\*=UTF-8''([^;\n]+)/i);
    if (utf8Match?.[1]) {
        try {
            return decodeURIComponent(utf8Match[1].trim());
        } catch {
            return utf8Match[1].trim();
        }
    }
    const asciiMatch = disposition.match(/filename="?([^";\n]+)"?/i);
    return asciiMatch?.[1]?.trim() || null;
}

function sanitizeFileName(name, fallback = 'file') {
    const cleaned = String(name || fallback).replace(/[\\/:*?"<>|]/g, '_').trim();
    return cleaned.slice(0, 100) || fallback;
}

function safeUnlink(filePath) {
    if (filePath) {
        fs.promises.unlink(filePath).catch(() => {});
    }
}

function unwrapMsg(m) {
    if (!m) return null;
    if (m.deviceSentMessage) return unwrapMsg(m.deviceSentMessage.message);
    if (m.ephemeralMessage) return unwrapMsg(m.ephemeralMessage.message);
    if (m.viewOnceMessage) return unwrapMsg(m.viewOnceMessage.message);
    if (m.viewOnceMessageV2) return unwrapMsg(m.viewOnceMessageV2.message);
    return m;
}

function getQueryOrQuotedUrl(msg, args, urlRegex = /https?:\/\/[^\s]+/i) {
    let query = args.join(' ').trim();
    if (!query) {
        const root = unwrapMsg(msg.message);
        const quotedMsg = unwrapMsg(root?.extendedTextMessage?.contextInfo?.quotedMessage);
        if (quotedMsg) {
            query =
                quotedMsg.conversation ||
                quotedMsg.extendedTextMessage?.text ||
                quotedMsg.imageMessage?.caption ||
                quotedMsg.videoMessage?.caption ||
                '';
            const match = query.match(urlRegex);
            if (match) query = match[0];
        }
    }
    return query.replace(/[)\]\.,!?>]+$/, '').trim();
}

function isGoogleDriveUrl(url) {
    return /^https?:\/\/(drive\.google\.com|docs\.google\.com|drive\.usercontent\.google\.com)\//i.test(url);
}

function isTwitterUrl(url) {
    return /^https?:\/\/(www\.)?(twitter\.com|x\.com|vxtwitter\.com|fxtwitter\.com)\//i.test(url);
}

function getCtx(msg, ctx = {}) {
    const from = ctx.from || msg.key.remoteJid;
    return {
        from,
        prefix: ctx.prefix || '.',
        footerText: ctx.footerText || '',
        reply: ctx.reply || ((text) => Promise.resolve(text))
    };
}

async function sendCalmError(sock, from, msg, text = CALM_ERROR) {
    try {
        await sock.sendMessage(from, { react: { text: '❌', key: msg.key } });
        await sock.sendMessage(from, { text }, { quoted: msg });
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
                const { data } = await axios.get(`${base}${apiPath}`, {
                    timeout,
                    httpsAgent: ipv4Agent,
                    headers: { 'User-Agent': DESKTOP_UA }
                });
                if (data && (data.status === true || data.status === 'success')) return data;
                throw new Error(data?.message || data?.error || 'invalid_response');
            });
        } catch (err) {
            lastErr = err;
        }
    }
    throw lastErr || new Error('all_apis_failed');
}

async function fetchBufferWithRetry(url, timeout = 45000, maxContentLength = 50 * 1024 * 1024) {
    return withRetry(async () => {
        const res = await axios.get(url, {
            responseType: 'arraybuffer',
            timeout,
            maxContentLength,
            httpsAgent: ipv4Agent,
            headers: { 'User-Agent': DESKTOP_UA }
        });
        if (res.status === 200 && res.data) {
            return {
                buffer: Buffer.from(res.data),
                contentType: String(res.headers['content-type'] || '').split(';')[0].toLowerCase()
            };
        }
        throw new Error('invalid_buffer');
    }, 3);
}

async function getRemoteSizeMB(url) {
    try {
        const headRes = await axios.head(url, {
            timeout: 10000,
            maxRedirects: 5,
            httpsAgent: ipv4Agent,
            headers: { 'User-Agent': DESKTOP_UA }
        });
        const contentLength = Number(headRes.headers['content-length'] || 0);
        return Number.isFinite(contentLength) && contentLength > 0
            ? contentLength / (1024 * 1024)
            : 0;
    } catch {
        return 0;
    }
}

async function streamToTemp(url, {
    prefixName = 'nora_dl',
    fileHint = 'media.bin',
    timeout = 120000,
    headers = {},
    rejectHtml = true
} = {}) {
    const res = await axios.get(url, {
        responseType: 'stream',
        timeout,
        maxRedirects: 5,
        httpsAgent: ipv4Agent,
        validateStatus: (s) => s >= 200 && s < 400,
        headers: { 'User-Agent': DESKTOP_UA, Accept: '*/*', ...headers }
    });

    const rawCt = String(res.headers['content-type'] || '').toLowerCase();
    const contentType = rawCt.split(';')[0].trim() || 'application/octet-stream';

    if (rejectHtml && contentType.includes('text/html')) {
        res.data.destroy();
        throw new Error('Received HTML page instead of file (private, expired, or quota exceeded).');
    }

    const contentLen = Number(res.headers['content-length'] || 0);
    if (contentLen > MAX_DOWNLOAD_BYTES) {
        res.data.destroy();
        const err = new Error(`File too large (${formatBytes(contentLen)}). Max ${MAX_DOWNLOAD_MB} MB.`);
        err.isUserError = true;
        throw err;
    }

    const safeName = sanitizeFileName(fileHint, 'media.bin').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80);
    const tmpFile = path.join(os.tmpdir(), `${prefixName}_${Date.now()}_${Math.floor(Math.random() * 1000)}_${safeName}`);

    let received = 0;
    const limiter = new Transform({
        transform(chunk, _enc, cb) {
            received += chunk.length;
            if (received > MAX_DOWNLOAD_BYTES) {
                const err = new Error(`File exceeded ${MAX_DOWNLOAD_MB} MB safety limit.`);
                err.isUserError = true;
                return cb(err);
            }
            cb(null, chunk);
        }
    });

    try {
        await pipeline(res.data, limiter, fs.createWriteStream(tmpFile));
        const stat = await fs.promises.stat(tmpFile);
        if (!stat.size) {
            throw new Error('Downloaded file is empty (private or deleted link).');
        }
        return {
            tmpFile,
            sizeBytes: stat.size,
            contentType,
            headerFilename: parseFilenameFromHeader(res.headers['content-disposition'])
        };
    } catch (err) {
        safeUnlink(tmpFile);
        throw err;
    }
}

module.exports = [
    // ==========================================
    // 1. GOOGLE DRIVE DOWNLOADER (Local Scraper -> API Fallback)
    // ==========================================
    {
        command: 'gdrive',
        aliases: ['gd', 'drive', 'googledrive', 'gdrivedl'],
        category: 'downloader',

        async execute(sock, msg, args, ctx) {
            const { from, prefix, footerText, reply } = getCtx(msg, ctx);
            const rawUrl = getQueryOrQuotedUrl(msg, args);

            if (!rawUrl || !isGoogleDriveUrl(rawUrl)) {
                return reply(
                    `╭━━〔 *📁 ɢᴏᴏɢʟᴇ ᴅʀɪᴠᴇ ᴅʟ* 〕━━╮\n` +
                    `┃ Provide a valid Google Drive link!\n` +
                    `╰━━━━━━━━━━━━━━━━━━━━╯\n` +
                    `_Ex: \`${prefix}gdrive https://drive.google.com/file/d/.../view\`_`
                );
            }

            await sock.sendMessage(from, { react: { text: '⏳', key: msg.key } }).catch(() => {});

            let tmpFile = '';
            try {
                let data = null;
                const local = await scrapeGdrive(rawUrl);
                const localUrl = local?.download_url || local?.url || local?.result?.[0];

                if (local?.status && localUrl && /^https?:\/\//i.test(localUrl)) {
                    data = local;
                } else {
                    console.warn(`[GDRIVE] local scraper failed (${local?.error || 'no url'}), trying API...`);
                    data = await fetchApiJson(`/api/gdrive?url=${encodeURIComponent(rawUrl)}`, 45000);
                }

                const dlUrl =
                    data?.download_url ||
                    data?.url ||
                    (Array.isArray(data?.result) ? data.result[0] : data?.result);

                if (!dlUrl || !/^https?:\/\//i.test(dlUrl)) {
                    throw new Error(local?.error || data?.message || 'Failed to fetch Google Drive download link.');
                }

                let fileName = String(data.filename || `gdrive_${data.id || Date.now()}`).trim();
                let mimeType = String(data.mimetype || 'application/octet-stream').trim();
                const sizeBytes = Number(data.size_bytes || 0);

                if (sizeBytes > MAX_DOWNLOAD_BYTES) {
                    await sock.sendMessage(from, { react: { text: '❌', key: msg.key } }).catch(() => {});
                    return reply(
                        `⚠️ *ꜰɪʟᴇ ᴛᴏᴏ ʟᴀʀɢᴇ!* (${data.filesize || formatBytes(sizeBytes)})\n` +
                        `_Max allowed size is ${MAX_DOWNLOAD_MB} MB._`
                    );
                }

                const dl = await streamToTemp(dlUrl, {
                    prefixName: 'nora_gd',
                    fileHint: fileName,
                    timeout: 120000,
                    headers: { 'User-Agent': DESKTOP_UA },
                    rejectHtml: true
                });
                tmpFile = dl.tmpFile;

                if (dl.headerFilename && (!data.filename || /^gdrive_/i.test(fileName))) {
                    fileName = dl.headerFilename;
                }
                if (mimeType === 'application/octet-stream' && dl.contentType && dl.contentType !== 'application/octet-stream') {
                    mimeType = dl.contentType;
                }

                const fileSizeText = (data.filesize && data.filesize !== 'Unknown')
                    ? data.filesize
                    : formatBytes(dl.sizeBytes);

                const caption =
                    `╭━━〔 *📁 ɢᴏᴏɢʟᴇ ᴅʀɪᴠᴇ* 〕━━╮\n` +
                    `┃ *📄 ꜰɪʟᴇ:* ${fileName}\n` +
                    `┃ *📦 ꜱɪᴢᴇ:* ${fileSizeText}\n` +
                    `┃ *🏷️ ᴛʏᴘᴇ:* ${mimeType}\n` +
                    `╰━━━━━━━━━━━━━━━━━━╯` +
                    footerText;

                await sock.sendMessage(
                    from,
                    {
                        document: { url: tmpFile },
                        mimetype: mimeType,
                        fileName,
                        caption
                    },
                    { quoted: msg }
                );

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } }).catch(() => {});
            } catch (err) {
                console.error('[GDRIVE ERROR]:', err.message);
                await sock.sendMessage(from, { react: { text: '❌', key: msg.key } }).catch(() => {});
                return reply(`❌ *ɢᴅʀɪᴠᴇ ᴇʀʀᴏʀ:* ${err.message}`);
            } finally {
                safeUnlink(tmpFile);
            }
        }
    },

    // ==========================================
    // 2. TERABOX DOWNLOADER (API + RAM/Disk-Safe /tmp Stream)
    // ==========================================
    {
        command: 'terabox',
        aliases: ['tb', 'tbdl', 'tera'],
        category: 'downloader',

        async execute(sock, msg, args, ctx) {
            const { from, footerText, reply } = getCtx(msg, ctx);
            const query = getQueryOrQuotedUrl(msg, args);

            if (!query || !/terabox|1024terabox/i.test(query)) {
                return reply('⚠️ *Provide a valid Terabox URL!*');
            }

            await sock.sendMessage(from, { react: { text: '🔍', key: msg.key } }).catch(() => {});

            let tmpFile = '';
            try {
                const data = await fetchApiJson(`/api/terabox?url=${encodeURIComponent(query)}`, 30000);
                if (!data?.url || !/^https?:\/\//i.test(data.url)) throw new Error('empty');

                const fileName = sanitizeFileName(data.title, 'Terabox_File.mp4');
                const tbCaption = `*◈ ɴᴏʀᴀ ᴛᴇʀᴀʙᴏx ᴍᴇᴅɪᴀ*\n*⚡ ʜᴅ ᴅᴏᴡɴʟᴏᴀᴅ ✓*`;

                const dl = await streamToTemp(data.url, {
                    prefixName: 'nora_tb',
                    fileHint: fileName,
                    timeout: 180000,
                    headers: { 'User-Agent': DESKTOP_UA },
                    rejectHtml: true
                });
                tmpFile = dl.tmpFile;

                const sizeInMB = dl.sizeBytes / (1024 * 1024);
                const ct = dl.contentType;

                if (sizeInMB > DOC_THRESHOLD_MB || (!ct.includes('video') && !ct.includes('image'))) {
                    await sock.sendMessage(from, {
                        document: { url: tmpFile },
                        mimetype: ct || 'application/octet-stream',
                        fileName,
                        caption: `📄 *sᴇɴᴛ ᴀs ᴅᴏᴄᴜᴍᴇɴᴛ (${sizeInMB.toFixed(1)}ᴍʙ)*\n\n` + tbCaption + footerText
                    }, { quoted: msg });
                } else if (ct.includes('video') || /\.mp4$/i.test(fileName)) {
                    await sock.sendMessage(from, {
                        video: { url: tmpFile },
                        mimetype: 'video/mp4',
                        caption: tbCaption + footerText
                    }, { quoted: msg });
                } else {
                    await sock.sendMessage(from, {
                        image: { url: tmpFile },
                        caption: tbCaption + footerText
                    }, { quoted: msg });
                }

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } }).catch(() => {});
            } catch (err) {
                console.error('[TERABOX ERROR]:', err.message);
                const msgText = err.isUserError
                    ? `⚠️ *${err.message}*`
                    : CALM_ERROR;
                await sendCalmError(sock, from, msg, msgText);
            } finally {
                safeUnlink(tmpFile);
            }
        }
    },

    // ==========================================
    // 3. SPOTIFY DOWNLOADER (API)
    // ==========================================
    {
        command: 'spotify',
        aliases: ['spdl', 'spotifydl', 'spsong'],
        category: 'downloader',

        async execute(sock, msg, args, ctx) {
            const { from, reply } = getCtx(msg, ctx);
            const query = getQueryOrQuotedUrl(msg, args);

            if (!query) return reply('⚠️ *Provide a Spotify Song Name or URL!*');

            await sock.sendMessage(from, { react: { text: '🔍', key: msg.key } }).catch(() => {});

            try {
                let spotifyUrl = query;

                if (!/spotify\.com/i.test(query)) {
                    const searchData = await fetchApiJson(`/api/spotifysearch?q=${encodeURIComponent(query)}&limit=1`);
                    if (!searchData.result?.length) throw new Error('empty');
                    spotifyUrl = searchData.result[0].spotify_url;
                }

                const dlData = await fetchApiJson(`/api/spotify?url=${encodeURIComponent(spotifyUrl)}`);
                if (!dlData.result?.mp3) throw new Error('empty');

                const { title, mp3 } = dlData.result;
                const fileName = `${sanitizeFileName(title, 'Spotify_Audio')}.mp3`;

                try {
                    const { buffer: audioBuffer } = await fetchBufferWithRetry(mp3, 45000, 50 * 1024 * 1024);
                    await sock.sendMessage(from, {
                        audio: audioBuffer,
                        mimetype: 'audio/mpeg',
                        ptt: false,
                        fileName
                    }, { quoted: msg });
                } catch {
                    await sock.sendMessage(from, {
                        audio: { url: mp3 },
                        mimetype: 'audio/mpeg',
                        ptt: false,
                        fileName
                    }, { quoted: msg });
                }

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } }).catch(() => {});
            } catch (err) {
                console.error('[SPOTIFY ERROR]:', err.message);
                await sendCalmError(sock, from, msg);
            }
        }
    },

    // ==========================================
    // 4. TIKTOK DOWNLOADER (Local Scraper -> API Fallback)
    // ==========================================
    {
        command: 'tiktok',
        aliases: ['tt', 'tik', 'ttdl'],
        category: 'downloader',

        async execute(sock, msg, args, ctx) {
            const { from, footerText, reply } = getCtx(msg, ctx);
            const query = getQueryOrQuotedUrl(msg, args);

            if (!query || !/tiktok\.com/i.test(query)) {
                return reply('⚠️ *Provide a valid TikTok URL!*');
            }

            await sock.sendMessage(from, { react: { text: '🔍', key: msg.key } }).catch(() => {});

            const ttCaption = `*◈ ɴᴏʀᴀ ᴛɪᴋᴛᴏᴋ ᴅᴏᴡɴʟᴏᴀᴅᴇʀ*\n*⚡ ʜᴅ ᴅᴏᴡɴʟᴏᴀᴅ ✓*`;
            let tmpFile = '';

            try {
                const local = await scrapeTikTok(query);

                if (local?.status && local.result?.length) {
                    if (local.type === 'slideshow') {
                        const slideUrls = (local.items || [])
                            .filter((i) => i.type === 'image' && i.url)
                            .map((i) => i.url);
                        const list = (slideUrls.length ? slideUrls : local.result).slice(0, MAX_MEDIA_ITEMS);

                        for (let i = 0; i < list.length; i++) {
                            await sock.sendMessage(from, {
                                image: { url: list[i] },
                                ...(i === 0 ? { caption: ttCaption + footerText } : {})
                            }, { quoted: msg });
                        }
                    } else {
                        const videoUrl =
                            local.items?.find((i) => i.type === 'video' && i.url)?.url ||
                            local.result[0];

                        try {
                            await sock.sendMessage(from, {
                                video: { url: videoUrl },
                                mimetype: 'video/mp4',
                                caption: ttCaption + footerText
                            }, { quoted: msg });
                        } catch {
                            const dl = await streamToTemp(videoUrl, {
                                prefixName: 'nora_tt',
                                fileHint: 'tiktok.mp4',
                                timeout: 60000,
                                headers: { 'User-Agent': MOBILE_UA, Referer: 'https://ssstik.io/' },
                                rejectHtml: true
                            });
                            tmpFile = dl.tmpFile;
                            const sizeInMB = dl.sizeBytes / (1024 * 1024);

                            if (sizeInMB > DOC_THRESHOLD_MB) {
                                await sock.sendMessage(from, {
                                    document: { url: tmpFile },
                                    mimetype: 'video/mp4',
                                    fileName: 'TikTok_Video.mp4',
                                    caption: `📄 *sᴇɴᴛ ᴀs ᴅᴏᴄᴜᴍᴇɴᴛ (${sizeInMB.toFixed(1)}ᴍʙ)*\n\n` + ttCaption + footerText
                                }, { quoted: msg });
                            } else {
                                await sock.sendMessage(from, {
                                    video: { url: tmpFile },
                                    mimetype: 'video/mp4',
                                    caption: ttCaption + footerText
                                }, { quoted: msg });
                            }
                        }
                    }

                    await sock.sendMessage(from, { react: { text: '✅', key: msg.key } }).catch(() => {});
                    return;
                }

                // Fallback to API if local scraper failed
                console.warn(`[TIKTOK] local scraper failed (${local?.error || 'no media'}), trying API...`);
                const data = await fetchApiJson(`/api/tiktok?url=${encodeURIComponent(query)}`);
                if (!data?.result?.video_url) throw new Error('empty');

                await sock.sendMessage(from, {
                    video: { url: data.result.video_url },
                    caption: ttCaption + footerText
                }, { quoted: msg });

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } }).catch(() => {});
            } catch (err) {
                console.error('[TIKTOK ERROR]:', err.message);
                const msgText = err.isUserError ? `⚠️ *${err.message}*` : CALM_ERROR;
                await sendCalmError(sock, from, msg, msgText);
            } finally {
                safeUnlink(tmpFile);
            }
        }
    },

    // ==========================================
    // 5. TWITTER / X DOWNLOADER (Local Scraper -> API Fallback)
    // ==========================================
    {
        command: 'twitter',
        aliases: ['tw', 'twdl', 'x'],
        category: 'downloader',

        async execute(sock, msg, args, ctx) {
            const { from, footerText, reply } = getCtx(msg, ctx);
            const query = getQueryOrQuotedUrl(
                msg,
                args,
                /https?:\/\/(?:www\.)?(?:twitter\.com|x\.com|vxtwitter\.com|fxtwitter\.com)\/[^\s]+/i
            );

            if (!query || !isTwitterUrl(query)) {
                return reply('⚠️ *Provide a valid Twitter/X URL!*');
            }

            await sock.sendMessage(from, { react: { text: '⏳', key: msg.key } }).catch(() => {});

            const twCaption = `*◈ ɴᴏʀᴀ ᴛᴡɪᴛᴛᴇʀ ᴅᴏᴡɴʟᴏᴀᴅᴇʀ*\n*⚡ ʜᴅ ᴅᴏᴡɴʟᴏᴀᴅ ✓*`;

            try {
                const local = await scrapeTwitter(query);

                if (local?.status && local.items?.length) {
                    const mediaItems = local.items
                        .filter((i) => i?.url && /^https?:\/\//i.test(i.url))
                        .slice(0, MAX_MEDIA_ITEMS);

                    if (!mediaItems.length) throw new Error('empty');

                    for (let i = 0; i < mediaItems.length; i++) {
                        const item = mediaItems[i];
                        const caption = i === 0 ? twCaption + footerText : undefined;
                        const isImg = /image|photo/i.test(item.type || '');
                        const isGif = /gif/i.test(item.type || '');

                        if (isImg) {
                            await sock.sendMessage(from, {
                                image: { url: item.url },
                                ...(caption ? { caption } : {})
                            }, { quoted: msg });
                            continue;
                        }

                        const sizeInMB = await getRemoteSizeMB(item.url);
                        if (sizeInMB > DOC_THRESHOLD_MB) {
                            await sock.sendMessage(from, {
                                document: { url: item.url },
                                mimetype: 'video/mp4',
                                fileName: `Twitter_Video_${i + 1}.mp4`,
                                caption: `📄 *sᴇɴᴛ ᴀs ᴅᴏᴄᴜᴍᴇɴᴛ (${sizeInMB.toFixed(1)}ᴍʙ)*\n\n` + twCaption + footerText
                            }, { quoted: msg });
                        } else {
                            await sock.sendMessage(from, {
                                video: { url: item.url },
                                ...(isGif ? { gifPlayback: true } : {}),
                                ...(caption ? { caption } : {})
                            }, { quoted: msg });
                        }
                    }

                    await sock.sendMessage(from, { react: { text: '✅', key: msg.key } }).catch(() => {});
                    return;
                }

                // Fallback to API if local scraper failed
                console.warn(`[TWITTER] local scraper failed (${local?.error || 'no media'}), trying API...`);
                const data = await fetchApiJson(`/api/twitter?url=${encodeURIComponent(query)}`, 20000);
                const videoUrl = data?.result?.video_url;
                if (!videoUrl) throw new Error('empty');

                const sizeInMB = await getRemoteSizeMB(videoUrl);
                if (sizeInMB > DOC_THRESHOLD_MB) {
                    await sock.sendMessage(from, {
                        document: { url: videoUrl },
                        mimetype: 'video/mp4',
                        fileName: 'Twitter_Video.mp4',
                        caption: `📄 *sᴇɴᴛ ᴀs ᴅᴏᴄᴜᴍᴇɴᴛ (${sizeInMB.toFixed(1)}ᴍʙ)*\n\n` + twCaption + footerText
                    }, { quoted: msg });
                } else {
                    await sock.sendMessage(from, {
                        video: { url: videoUrl },
                        caption: twCaption + footerText
                    }, { quoted: msg });
                }

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } }).catch(() => {});
            } catch (err) {
                console.error('[TWITTER ERROR]:', err.message);
                await sendCalmError(sock, from, msg);
            }
        }
    }
];
