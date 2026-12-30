// File: plugins/downloader/downloader_2.js
// Merged Single File: gdrive, terabox, spotify, tiktok, twitter
// Zero plugin temp files — direct stream into Baileys, 1 GB cap, no item limit
// Local scrapers (gdrive, tiktok, twitter) with API fallback; terabox & spotify on API

const https = require('https');
const axios = require('axios');
const { Transform } = require('stream');

const gdriveMod = require('../../lib/scraper/gdrive');
const tiktokMod = require('../../lib/scraper/tiktok');
const twitterMod = require('../../lib/scraper/twitter');

const API_BASES = [
    (process.env.NORA_API || 'https://nora-api-3u2w.onrender.com').replace(/\/+$/, ''),
    (process.env.KIRAXMD_API || 'https://kiraxmd-api.onrender.com').replace(/\/+$/, '')
].filter((v, i, a) => v && a.indexOf(v) === i);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ipv4Agent = new https.Agent({ family: 4, keepAlive: false });
const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const MOBILE_UA = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

const MAX_MEDIA_BYTES = 1024 * 1024 * 1024; // 1 GB max cap
const DOC_THRESHOLD_MB = 60;                // <= 60 MB video, > 60 MB document
const MAX_RETRIES = 2;
const CALM_ERROR = '⚠️ Something went wrong. Please try again in a moment.';

// Safe resolver (works even after obfuscation)
function resolveScraper(mod, preferredNames = []) {
    if (typeof mod === 'function') return mod;
    if (mod && typeof mod === 'object') {
        for (const name of preferredNames) {
            if (typeof mod[name] === 'function') return mod[name];
        }
        const firstFn = Object.values(mod).find((v) => typeof v === 'function');
        if (firstFn) return firstFn;
    }
    return null;
}

const scrapeGdrive = resolveScraper(gdriveMod, ['scrapeGdrive', 'gdrive', 'gdrivedl', 'default']);
const scrapeTikTok = resolveScraper(tiktokMod, ['scrapeTikTok', 'ttdl', 'tiktok', 'default']);
const scrapeTwitter = resolveScraper(twitterMod, ['scrapeTwitter', 'twdl', 'twitter', 'xdl', 'default']);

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
    return {
        from: ctx.from || msg.key.remoteJid,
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
                    headers: { 'User-Agent': CHROME_UA }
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

// Opens a validated HTTP stream without saving to /tmp or buffering in RAM
async function openMediaStream(url, {
    referer = '',
    ua = CHROME_UA,
    timeout = 45000,
    maxBytes = MAX_MEDIA_BYTES,
    isGdrive = false
} = {}) {
    const headerVariants = referer
        ? [
            { 'User-Agent': ua, 'Accept': '*/*' },
            { 'User-Agent': ua, 'Accept': '*/*', 'Referer': referer }
        ]
        : [{ 'User-Agent': ua, 'Accept': '*/*' }];

    let lastErr = null;
    const totalAttempts = headerVariants.length + 1;

    for (let attempt = 1; attempt <= totalAttempts; attempt++) {
        const headers = headerVariants[(attempt - 1) % headerVariants.length];
        try {
            const res = await axios.get(url, {
                responseType: 'stream',
                timeout,
                maxRedirects: 10,
                httpsAgent: ipv4Agent,
                validateStatus: () => true,
                headers
            });

            if (res.status < 200 || res.status >= 400) {
                res.data?.destroy?.();
                const err = new Error(`Media HTTP ${res.status}`);
                if (res.status === 404 || res.status === 410) err.noRetry = true;
                throw err;
            }

            const contentType = String(res.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
            if (contentType.includes('text/html') || contentType.includes('application/json')) {
                res.data?.destroy?.();
                const msg = isGdrive
                    ? 'Received HTML page instead of file (private, deleted, or quota exceeded).'
                    : `Invalid media response (${contentType})`;
                const err = new Error(msg);
                if (isGdrive) err.noRetry = true;
                throw err;
            }

            const contentLength = Number(res.headers['content-length'] || 0);
            if (contentLength > maxBytes) {
                res.data?.destroy?.();
                const err = new Error(`File exceeds 1 GB limit (${(contentLength / (1024 * 1024)).toFixed(1)} MB)`);
                err.noRetry = true;
                err.isUserError = true;
                throw err;
            }

            if (contentLength > 0 && contentLength < 1024) {
                res.data?.destroy?.();
                throw new Error('Remote media file too small');
            }

            return {
                res,
                contentType,
                contentLength,
                headerFilename: parseFilenameFromHeader(res.headers['content-disposition'])
            };
        } catch (err) {
            lastErr = err;
            if (err.noRetry) throw err;
            if (attempt < totalAttempts) await sleep(1000);
        }
    }

    throw lastErr || new Error('Failed to open media stream');
}

// Wraps an HTTP stream with a 1 GB byte limiter and clean teardown
function createLimitedStream(source, maxBytes = MAX_MEDIA_BYTES) {
    let received = 0;
    const limitedStream = new Transform({
        transform(chunk, _enc, cb) {
            received += chunk.length;
            if (received > maxBytes) {
                const err = new Error(`File exceeds 1 GB limit (${(received / (1024 * 1024)).toFixed(1)} MB)`);
                err.isUserError = true;
                if (source && !source.destroyed) source.destroy();
                return cb(err);
            }
            cb(null, chunk);
        }
    });

    const onSourceError = (err) => {
        if (!limitedStream.destroyed) limitedStream.destroy(err);
    };
    const onLimitedClose = () => {
        if (source && !source.destroyed && !source.readableEnded) {
            source.destroy();
        }
    };

    source.on('error', onSourceError);
    limitedStream.on('close', onLimitedClose);
    source.pipe(limitedStream);

    const cleanup = () => {
        source.removeListener('error', onSourceError);
        limitedStream.removeListener('close', onLimitedClose);
        if (source && !source.destroyed && !source.readableEnded) {
            source.destroy();
        }
        if (!limitedStream.destroyed && !limitedStream.readableEnded) {
            limitedStream.destroy();
        }
    };

    return { limitedStream, cleanup };
}

// Direct stream helper for images, videos, GIFs, and documents
async function sendRemoteMedia(sock, from, msg, url, {
    referer = '',
    ua = CHROME_UA,
    timeout = 45000,
    hintType = '',
    isGif = false,
    caption = '',
    fileName = 'media.mp4',
    forceDocIfUnknown = false,
    maxBytes = MAX_MEDIA_BYTES
} = {}) {
    const { res, contentType, contentLength } = await openMediaStream(url, {
        referer,
        ua,
        timeout,
        maxBytes
    });

    const sizeInMB = contentLength > 0 ? contentLength / (1024 * 1024) : 0;
    const hint = String(hintType || '').toLowerCase();
    const isImage = contentType.startsWith('image/') || (!contentType.startsWith('video/') && /image|photo/.test(hint));
    const isVideo = !isImage && (
        contentType.startsWith('video/') ||
        /\.mp4(\?|$)/i.test(url) ||
        /\.mp4$/i.test(fileName) ||
        hint === 'video' ||
        isGif
    );

    const { limitedStream, cleanup } = createLimitedStream(res.data, maxBytes);
    try {
        if (sizeInMB > DOC_THRESHOLD_MB || (forceDocIfUnknown && !isVideo && !isImage)) {
            const docCaption = sizeInMB > DOC_THRESHOLD_MB
                ? `📄 *sᴇɴᴛ ᴀs ᴅᴏᴄᴜᴍᴇɴᴛ (${sizeInMB.toFixed(1)}ᴍʙ)*\n\n` + caption
                : caption;
            await sock.sendMessage(from, {
                document: { stream: limitedStream },
                mimetype: contentType || 'application/octet-stream',
                fileName,
                ...(docCaption ? { caption: docCaption } : {})
            }, { quoted: msg });
        } else if (isVideo) {
            await sock.sendMessage(from, {
                video: { stream: limitedStream },
                mimetype: 'video/mp4',
                ...(isGif ? { gifPlayback: true } : {}),
                ...(caption ? { caption } : {})
            }, { quoted: msg });
        } else {
            await sock.sendMessage(from, {
                image: { stream: limitedStream },
                mimetype: contentType.startsWith('image/') ? contentType : 'image/jpeg',
                ...(caption ? { caption } : {})
            }, { quoted: msg });
        }
    } finally {
        cleanup();
    }
}

module.exports = [
    // ==========================================
    // 1. GOOGLE DRIVE DOWNLOADER (Local Scraper -> API Fallback, Direct Stream)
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

            try {
                let data = null;
                let localErr = null;

                if (scrapeGdrive) {
                    const local = await scrapeGdrive(rawUrl);
                    const localUrl = local?.download_url || local?.url || local?.result?.[0];
                    if (local?.status && localUrl && /^https?:\/\//i.test(localUrl)) {
                        data = local;
                    } else {
                        localErr = local?.error || 'no url';
                        console.warn(`[GDRIVE] local scraper failed (${localErr}), trying API...`);
                    }
                }

                if (!data) {
                    data = await fetchApiJson(`/api/gdrive?url=${encodeURIComponent(rawUrl)}`, 45000);
                }

                const dlUrl =
                    data?.download_url ||
                    data?.url ||
                    (Array.isArray(data?.result) ? data.result[0] : data?.result);

                if (!dlUrl || !/^https?:\/\//i.test(dlUrl)) {
                    throw new Error(localErr || data?.message || 'Failed to fetch Google Drive download link.');
                }

                let fileName = String(data.filename || `gdrive_${data.id || Date.now()}`).trim();
                let mimeType = String(data.mimetype || 'application/octet-stream').trim();
                const sizeBytes = Number(data.size_bytes || 0);

                if (sizeBytes > MAX_MEDIA_BYTES) {
                    await sock.sendMessage(from, { react: { text: '❌', key: msg.key } }).catch(() => {});
                    return reply(
                        `⚠️ *ꜰɪʟᴇ ᴛᴏᴏ ʟᴀʀɢᴇ!* (${data.filesize || formatBytes(sizeBytes)})\n` +
                        `_Max allowed size is 1 GB._`
                    );
                }

                const { res, contentType, contentLength, headerFilename } = await openMediaStream(dlUrl, {
                    timeout: 60000,
                    isGdrive: true
                });

                if (headerFilename && (!data.filename || /^gdrive_/i.test(fileName))) {
                    fileName = headerFilename;
                }
                if (mimeType === 'application/octet-stream' && contentType && contentType !== 'application/octet-stream') {
                    mimeType = contentType;
                }

                const fileSizeText = (data.filesize && data.filesize !== 'Unknown')
                    ? data.filesize
                    : formatBytes(contentLength);

                const caption =
                    `╭━━〔 *📁 ɢᴏᴏɢʟᴇ ᴅʀɪᴠᴇ* 〕━━╮\n` +
                    `┃ *📄 ꜰɪʟᴇ:* ${fileName}\n` +
                    `┃ *📦 ꜱɪᴢᴇ:* ${fileSizeText}\n` +
                    `┃ *🏷️ ᴛʏᴘᴇ:* ${mimeType}\n` +
                    `╰━━━━━━━━━━━━━━━━━━╯` +
                    footerText;

                const { limitedStream, cleanup } = createLimitedStream(res.data, MAX_MEDIA_BYTES);
                try {
                    await sock.sendMessage(
                        from,
                        {
                            document: { stream: limitedStream },
                            mimetype: mimeType,
                            fileName,
                            caption
                        },
                        { quoted: msg }
                    );
                } finally {
                    cleanup();
                }

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } }).catch(() => {});
            } catch (err) {
                console.error('[GDRIVE ERROR]:', err.message);
                await sock.sendMessage(from, { react: { text: '❌', key: msg.key } }).catch(() => {});
                return reply(`❌ *ɢᴅʀɪᴠᴇ ᴇʀʀᴏʀ:* ${err.message}` + footerText);
            }
        }
    },

    // ==========================================
    // 2. TERABOX DOWNLOADER (API, Direct Stream)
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

            try {
                const data = await fetchApiJson(`/api/terabox?url=${encodeURIComponent(query)}`, 30000);
                if (!data?.url || !/^https?:\/\//i.test(data.url)) throw new Error('empty');

                const fileName = sanitizeFileName(data.title, 'Terabox_File.mp4');
                const tbCaption = `*◈ ɴᴏʀᴀ ᴛᴇʀᴀʙᴏx ᴍᴇᴅɪᴀ*\n*⚡ ʜᴅ ᴅᴏᴡɴʟᴏᴀᴅ ✓*` + footerText;

                await sendRemoteMedia(sock, from, msg, data.url, {
                    timeout: 90000,
                    caption: tbCaption,
                    fileName,
                    forceDocIfUnknown: true
                });

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } }).catch(() => {});
            } catch (err) {
                console.error('[TERABOX ERROR]:', err.message);
                const msgText = err.isUserError ? `⚠️ *${err.message}*` : CALM_ERROR;
                await sendCalmError(sock, from, msg, msgText);
            }
        }
    },

    // ==========================================
    // 3. SPOTIFY DOWNLOADER (API, Direct Audio Stream)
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
                    const { res } = await openMediaStream(mp3, { timeout: 45000 });
                    const { limitedStream, cleanup } = createLimitedStream(res.data, MAX_MEDIA_BYTES);
                    try {
                        await sock.sendMessage(from, {
                            audio: { stream: limitedStream },
                            mimetype: 'audio/mpeg',
                            ptt: false,
                            fileName
                        }, { quoted: msg });
                    } finally {
                        cleanup();
                    }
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
    // 4. TIKTOK DOWNLOADER (Local Scraper -> API Fallback, Direct Stream, All Items)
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

            const ttCaption = `*◈ ɴᴏʀᴀ ᴛɪᴋᴛᴏᴋ ᴅᴏᴡɴʟᴏᴀᴅᴇʀ*\n*⚡ ʜᴅ ᴅᴏᴡɴʟᴏᴀᴅ ✓*` + footerText;

            try {
                let local = null;
                if (scrapeTikTok) {
                    local = await scrapeTikTok(query);
                }

                if (local?.status && local.result?.length) {
                    if (local.type === 'slideshow') {
                        const slideUrls = (local.items || [])
                            .filter((i) => i.type === 'image' && i.url)
                            .map((i) => i.url);
                        const list = slideUrls.length ? slideUrls : local.result;
                        let sentCount = 0;

                        for (let i = 0; i < list.length; i++) {
                            try {
                                await sendRemoteMedia(sock, from, msg, list[i], {
                                    referer: 'https://ssstik.io/',
                                    ua: MOBILE_UA,
                                    hintType: 'image',
                                    caption: i === 0 ? ttCaption : '',
                                    fileName: `TikTok_Slide_${i + 1}.jpg`
                                });
                                sentCount++;
                            } catch (slideErr) {
                                console.error(`[TIKTOK SLIDE ERROR #${i + 1}]:`, slideErr.message);
                            }
                        }

                        if (sentCount === 0) {
                            throw new Error('Failed to send TikTok slideshow images.');
                        }
                    } else {
                        const videoUrl =
                            local.items?.find((i) => i.type === 'video' && i.url)?.url ||
                            local.result[0];

                        await sendRemoteMedia(sock, from, msg, videoUrl, {
                            referer: 'https://ssstik.io/',
                            ua: MOBILE_UA,
                            hintType: 'video',
                            caption: ttCaption,
                            fileName: 'TikTok_Video.mp4'
                        });
                    }

                    await sock.sendMessage(from, { react: { text: '✅', key: msg.key } }).catch(() => {});
                    return;
                }

                // Fallback to API if local scraper failed
                console.warn(`[TIKTOK] local scraper failed (${local?.error || 'no media'}), trying API...`);
                const data = await fetchApiJson(`/api/tiktok?url=${encodeURIComponent(query)}`);
                if (!data?.result?.video_url) throw new Error('empty');

                await sendRemoteMedia(sock, from, msg, data.result.video_url, {
                    hintType: 'video',
                    caption: ttCaption,
                    fileName: 'TikTok_Video.mp4'
                });

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } }).catch(() => {});
            } catch (err) {
                console.error('[TIKTOK ERROR]:', err.message);
                const msgText = err.isUserError ? `⚠️ *${err.message}*` : CALM_ERROR;
                await sendCalmError(sock, from, msg, msgText);
            }
        }
    },

    // ==========================================
    // 5. TWITTER / X DOWNLOADER (Local Scraper -> API Fallback, Direct Stream, All Items)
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

            const twCaption = `*◈ ɴᴏʀᴀ ᴛᴡɪᴛᴛᴇʀ ᴅᴏᴡɴʟᴏᴀᴅᴇʀ*\n*⚡ ʜᴅ ᴅᴏᴡɴʟᴏᴀᴅ ✓*` + footerText;

            try {
                let local = null;
                if (scrapeTwitter) {
                    local = await scrapeTwitter(query);
                }

                if (local?.status && local.items?.length) {
                    const mediaItems = local.items.filter((i) => i?.url && /^https?:\/\//i.test(i.url));
                    if (!mediaItems.length) throw new Error('empty');

                    let sentCount = 0;
                    for (let i = 0; i < mediaItems.length; i++) {
                        const item = mediaItems[i];
                        const isImg = /image|photo/i.test(item.type || '');
                        const isGif = /gif/i.test(item.type || '');

                        try {
                            await sendRemoteMedia(sock, from, msg, item.url, {
                                referer: 'https://x.com/',
                                hintType: isImg ? 'image' : 'video',
                                isGif,
                                caption: i === 0 ? twCaption : '',
                                fileName: `Twitter_Media_${i + 1}.${isImg ? 'jpg' : 'mp4'}`
                            });
                            sentCount++;
                        } catch (itemErr) {
                            console.error(`[TWITTER ITEM ERROR #${i + 1}]:`, itemErr.message);
                        }
                    }

                    if (sentCount === 0) {
                        throw new Error('Failed to send Twitter media.');
                    }

                    await sock.sendMessage(from, { react: { text: '✅', key: msg.key } }).catch(() => {});
                    return;
                }

                // Fallback to API if local scraper failed
                console.warn(`[TWITTER] local scraper failed (${local?.error || 'no media'}), trying API...`);
                const data = await fetchApiJson(`/api/twitter?url=${encodeURIComponent(query)}`, 20000);
                const videoUrl = data?.result?.video_url;
                if (!videoUrl) throw new Error('empty');

                await sendRemoteMedia(sock, from, msg, videoUrl, {
                    referer: 'https://x.com/',
                    hintType: 'video',
                    caption: twCaption,
                    fileName: 'Twitter_Video.mp4'
                });

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } }).catch(() => {});
            } catch (err) {
                console.error('[TWITTER ERROR]:', err.message);
                const msgText = err.isUserError ? `⚠️ *${err.message}*` : CALM_ERROR;
                await sendCalmError(sock, from, msg, msgText);
            }
        }
    }
];
