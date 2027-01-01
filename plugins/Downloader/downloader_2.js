// File: plugins/downloader/downloader_2.js
// Merged Single File: gdrive, mediafire, snapchat, terabox, spotify, tiktok, twitter
// Obfuscation-safe scraper loader + unified error messages + zero-temp streaming + silent heavyLock

const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const axios = require('axios');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { acquireHeavyLock } = require('../../lib/heavyLock');

function loadScraper(modPath, preferredNames = []) {
    try {
        const mod = require(modPath);
        if (typeof mod === 'function') return mod;
        if (mod && typeof mod === 'object') {
            for (const name of preferredNames) {
                if (typeof mod[name] === 'function') return mod[name];
            }
            if (typeof mod.default === 'function') return mod.default;
            const firstFn = Object.values(mod).find((v) => typeof v === 'function');
            if (firstFn) return firstFn;
        }
        console.warn(`[SCRAPER] No callable export found in ${modPath}`);
    } catch (err) {
        console.error(`[SCRAPER LOAD ERROR] ${modPath}:`, err.message);
    }
    return null;
}

const scrapeGdrive = loadScraper('../../lib/scraper/gdrive', ['scrapeGdrive', 'gdrive', 'drive']);
const scrapeMediaFire = loadScraper('../../lib/scraper/mediafire', ['scrapeMediaFire', 'mediafire', 'mfdl']);
const scrapeSnapchat = loadScraper('../../lib/scraper/snapchat', ['scrapeSnapchat', 'snapchat', 'snap', 'snapdl']);
const scrapeTikTok = loadScraper('../../lib/scraper/tiktok', ['scrapeTikTok', 'tiktok', 'ttdl']);
const scrapeTwitter = loadScraper('../../lib/scraper/twitter', ['scrapeTwitter', 'twitter', 'twdl']);

const API_BASES = [
    (process.env.NORA_API || 'https://nora-api-3u2w.onrender.com').replace(/\/+$/, ''),
    (process.env.KIRAXMD_API || 'https://kiraxmd-api.onrender.com').replace(/\/+$/, '')
].filter((v, i, a) => v && a.indexOf(v) === i);

const DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const MOBILE_UA = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

const MAX_DOWNLOAD_BYTES = 150 * 1024 * 1024; // 150 MB safety cap for /tmp disk-based downloads
const MAX_DOWNLOAD_MB = Math.round(MAX_DOWNLOAD_BYTES / 1024 / 1024);
const MAX_SNAP_BYTES = 150 * 1024 * 1024; // 150 MB per Snapchat item (direct stream)
const MAX_MEDIAFIRE_BYTES = 5 * 1024 * 1024 * 1024; // 5 GB limit (direct stream, no /tmp file)
const MAX_MEDIAFIRE_LABEL = '5 GB';
const DOC_THRESHOLD_MB = 50;
const MAX_MEDIA_ITEMS = 10;
const MAX_RETRIES = 2;

const ERRORS = {
    generic: '⚠️ Download failed. Please try again later.',
    invalidLink: (name) => `⚠️ Please send a valid ${name} link.`,
    notFound: '⚠️ File not found. It may have been removed or made private.',
    privateOrExpired: '⚠️ Unable to access this file. It may be private, expired, or restricted.',
    passwordProtected: '🔒 This file is password protected and cannot be downloaded.',
    folderUnsupported: '⚠️ Folder links are not supported. Please send a single file link.',
    fileTooLarge: (size, maxLabel) => `⚠️ File is too large (${size}). Maximum limit is ${maxLabel}.`,
    timeout: '⚠️ Request timed out. Please try again in a moment.',
    rateLimited: '⚠️ Too many requests right now. Please try again shortly.',
    emptyResult: '⚠️ No downloadable media found for this link.',
    spotifyPrompt: '⚠️ Please provide a Spotify song name or link.',
    spotifyEmpty: '⚠️ Could not find that song. Please check the name or link.'
};

const ipv4Agent = new https.Agent({ family: 4, keepAlive: true, maxSockets: 10 });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ==========================================
// Shared Helpers
// ==========================================
function userError(message) {
    const err = new Error(message);
    err.isUserError = true;
    return err;
}

function mapDownloadError(err) {
    if (err?.isUserError && err?.message) return err.message;

    const msg = String(err?.message || '').toLowerCase();
    const status = Number(err?.response?.status || err?.httpStatus || 0);
    const code = String(err?.code || '').toUpperCase();

    if (/password/.test(msg)) return ERRORS.passwordProtected;
    if (/folder/.test(msg)) return ERRORS.folderUnsupported;
    if (status === 429 || /429|rate limit|too many/.test(msg)) return ERRORS.rateLimited;
    if (code === 'ECONNABORTED' || code === 'ETIMEDOUT' || /timeout|timed out/.test(msg)) return ERRORS.timeout;
    if (status === 404 || /not found|deleted|removed/.test(msg)) return ERRORS.notFound;
    if (status === 403 || /private|expired|quota|html page|blocked|restricted|login/.test(msg)) return ERRORS.privateOrExpired;
    if (/empty|no downloadable|no media|direct download link not found/.test(msg)) return ERRORS.emptyResult;
    return ERRORS.generic;
}

function formatBytes(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return 'Unknown';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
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

function isMediaFireUrl(url) {
    return /^(?:https?:\/\/)?(?:[\w-]+\.)?mediafire\.com\//i.test(url);
}

function isSnapchatUrl(url) {
    return /(?:^|[\s/])(?:[\w-]+\.)?snapchat\.com\//i.test(url);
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

async function sendError(sock, from, msg, text = ERRORS.generic) {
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

async function openDirectStream(url, { referer = '', timeout = 45000, headers = {} } = {}) {
    const controller = new AbortController();
    const agent = new https.Agent({ family: 4, keepAlive: false });
    let cleaned = false;

    const cleanup = () => {
        if (!cleaned) {
            cleaned = true;
            agent.destroy();
        }
    };

    const cancel = () => {
        controller.abort();
        cleanup();
    };

    try {
        const res = await axios.get(url, {
            responseType: 'stream',
            timeout,
            maxRedirects: 5,
            httpsAgent: agent,
            signal: controller.signal,
            validateStatus: (s) => s >= 200 && s < 400,
            headers: {
                'User-Agent': DESKTOP_UA,
                'Accept': '*/*',
                'Accept-Language': 'en-US,en;q=0.9',
                ...(referer ? { Referer: referer } : {}),
                ...headers
            }
        });

        const ct = String(res.headers?.['content-type'] || '').split(';')[0].trim().toLowerCase();
        if (ct.includes('text/html')) {
            res.data?.destroy?.();
            cleanup();
            throw userError(ERRORS.privateOrExpired);
        }

        const clRaw = res.headers?.['content-length'];
        const contentLength = clRaw ? Number(clRaw) : 0;

        res.data.once('close', cleanup);
        res.data.once('end', cleanup);
        res.data.once('error', cleanup);

        return {
            stream: res.data,
            contentType: ct,
            contentLength: Number.isFinite(contentLength) ? contentLength : 0,
            filenameFromHeader: parseFilenameFromHeader(res.headers?.['content-disposition'] || ''),
            cancel
        };
    } catch (err) {
        cleanup();
        throw err;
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
        throw userError(ERRORS.privateOrExpired);
    }

    const contentLen = Number(res.headers['content-length'] || 0);
    if (contentLen > MAX_DOWNLOAD_BYTES) {
        res.data.destroy();
        throw userError(ERRORS.fileTooLarge(formatBytes(contentLen), `${MAX_DOWNLOAD_MB} MB`));
    }

    const safeName = sanitizeFileName(fileHint, 'media.bin').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80);
    const tmpFile = path.join(os.tmpdir(), `${prefixName}_${Date.now()}_${Math.floor(Math.random() * 1000)}_${safeName}`);

    let received = 0;
    const limiter = new Transform({
        transform(chunk, _enc, cb) {
            received += chunk.length;
            if (received > MAX_DOWNLOAD_BYTES) {
                return cb(userError(ERRORS.fileTooLarge(formatBytes(received), `${MAX_DOWNLOAD_MB} MB`)));
            }
            cb(null, chunk);
        }
    });

    try {
        await pipeline(res.data, limiter, fs.createWriteStream(tmpFile));
        const stat = await fs.promises.stat(tmpFile);
        if (!stat.size) {
            throw userError(ERRORS.notFound);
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
                    `┃ ${ERRORS.invalidLink('Google Drive')}\n` +
                    `╰━━━━━━━━━━━━━━━━━━━━╯\n` +
                    `_Ex: \`${prefix}gdrive https://drive.google.com/file/d/.../view\`_`
                );
            }

            await sock.sendMessage(from, { react: { text: '⏳', key: msg.key } }).catch(() => {});

            let tmpFile = '';
            let release = () => {};
            try {
                let data = null;
                const local = scrapeGdrive ? await scrapeGdrive(rawUrl) : null;
                const localUrl = local?.download_url || local?.url || local?.result?.[0];

                if (local?.status && localUrl && /^https?:\/\//i.test(localUrl)) {
                    data = local;
                } else {
                    console.warn(`[GDRIVE] local scraper failed (${local?.error || 'unavailable'}), trying API...`);
                    data = await fetchApiJson(`/api/gdrive?url=${encodeURIComponent(rawUrl)}`, 45000);
                }

                const dlUrl =
                    data?.download_url ||
                    data?.url ||
                    (Array.isArray(data?.result) ? data.result[0] : data?.result);

                if (!dlUrl || !/^https?:\/\//i.test(dlUrl)) {
                    throw new Error(local?.error || data?.message || 'empty');
                }

                let fileName = String(data.filename || `gdrive_${data.id || Date.now()}`).trim();
                let mimeType = String(data.mimetype || 'application/octet-stream').trim();
                const sizeBytes = Number(data.size_bytes || 0);

                if (sizeBytes > MAX_DOWNLOAD_BYTES) {
                    throw userError(
                        ERRORS.fileTooLarge(data.filesize || formatBytes(sizeBytes), `${MAX_DOWNLOAD_MB} MB`)
                    );
                }

                release = await acquireHeavyLock({ sizeBytes });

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
                await sendError(sock, from, msg, mapDownloadError(err));
            } finally {
                safeUnlink(tmpFile);
                release();
            }
        }
    },

    // ==========================================
    // 2. MEDIAFIRE DOWNLOADER (Local Scraper, Direct Stream up to 5 GB)
    // ==========================================
    {
        command: 'mediafire',
        aliases: ['mf', 'mfdl', 'mfire'],
        category: 'downloader',

        async execute(sock, msg, args, ctx) {
            const { from, prefix, footerText, reply } = getCtx(msg, ctx);
            const rawInput = getQueryOrQuotedUrl(
                msg,
                args,
                /(?:https?:\/\/)?(?:[\w-]+\.)?mediafire\.com\/[^\s]+/i
            );

            if (!rawInput || !isMediaFireUrl(rawInput)) {
                return reply(
                    `╭━━〔 *📦 ᴍᴇᴅɪᴀꜰɪʀᴇ ᴅʟ* 〕━━╮\n` +
                    `┃ ${ERRORS.invalidLink('MediaFire')}\n` +
                    `╰━━━━━━━━━━━━━━━━━━╯\n` +
                    `_Ex: \`${prefix}mediafire https://www.mediafire.com/file/.../file\`_`
                );
            }

            if (!scrapeMediaFire) {
                return sendError(sock, from, msg, ERRORS.generic);
            }

            const targetUrl = /^https?:\/\//i.test(rawInput) ? rawInput : `https://${rawInput}`;
            await sock.sendMessage(from, { react: { text: '⏳', key: msg.key } }).catch(() => {});

            let cancelStream = null;
            let finished = false;
            let streamErr = null;
            let release = () => {};

            try {
                const data = await scrapeMediaFire(targetUrl);
                if (!data?.status) {
                    const fail = new Error(data?.error || 'empty');
                    fail.httpStatus = data?.httpStatus;
                    throw fail;
                }

                if (data.sizeBytes > MAX_MEDIAFIRE_BYTES) {
                    throw userError(ERRORS.fileTooLarge(data.sizeText, MAX_MEDIAFIRE_LABEL));
                }

                release = await acquireHeavyLock({ sizeBytes: data.sizeBytes || 0 });

                if (data.sizeBytes > 100 * 1024 * 1024) {
                    await reply(
                        `⏳ *Downloading:* ${data.filename} (${data.sizeText})\n` +
                        `_Large files may take a few minutes to send._`
                    );
                }

                let dl = null;
                if (typeof data.openDownloadStream === 'function') {
                    dl = await data.openDownloadStream({ timeout: 60000 });
                } else if (data.downloadUrl && /^https?:\/\//i.test(data.downloadUrl)) {
                    dl = await openDirectStream(data.downloadUrl, {
                        referer: data.pageUrl || 'https://www.mediafire.com/',
                        timeout: 60000
                    });
                } else {
                    throw new Error('empty');
                }

                cancelStream = dl.cancel;
                dl.stream.on('error', (err) => {
                    streamErr = err;
                });

                const finalSize = dl.contentLength || data.sizeBytes || 0;
                if (finalSize > MAX_MEDIAFIRE_BYTES) {
                    dl.cancel();
                    cancelStream = null;
                    throw userError(ERRORS.fileTooLarge(formatBytes(finalSize), MAX_MEDIAFIRE_LABEL));
                }

                const finalName = data.filename && data.filename !== 'mediafire_file'
                    ? data.filename
                    : (dl.filenameFromHeader || 'mediafire_file');

                let finalMime = data.mimetype || 'application/octet-stream';
                if (/\.apk$/i.test(finalName)) {
                    finalMime = 'application/vnd.android.package-archive';
                } else if (finalMime === 'application/octet-stream' && dl.contentType && dl.contentType !== 'application/octet-stream') {
                    finalMime = dl.contentType;
                }

                const fileSizeText = finalSize > 0 ? formatBytes(finalSize) : (data.sizeText || 'Unknown');

                const caption =
                    `╭━━〔 *📦 ᴍᴇᴅɪᴀꜰɪʀᴇ* 〕━━╮\n` +
                    `┃ *📄 ꜰɪʟᴇ:* ${finalName}\n` +
                    `┃ *📦 ꜱɪᴢᴇ:* ${fileSizeText}\n` +
                    `┃ *🏷️ ᴛʏᴘᴇ:* ${finalMime}\n` +
                    `╰━━━━━━━━━━━━━━━━━━╯` +
                    footerText;

                await sock.sendMessage(
                    from,
                    {
                        document: { stream: dl.stream },
                        mimetype: finalMime,
                        fileName: finalName,
                        caption
                    },
                    { quoted: msg }
                );

                if (streamErr) throw streamErr;
                finished = true;

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } }).catch(() => {});
            } catch (err) {
                const activeErr = streamErr || err;
                console.error('[MEDIAFIRE ERROR]:', activeErr.message);
                await sendError(sock, from, msg, mapDownloadError(activeErr));
            } finally {
                if (!finished && typeof cancelStream === 'function') {
                    cancelStream();
                }
                release();
            }
        }
    },

    // ==========================================
    // 3. SNAPCHAT DOWNLOADER (Local Scraper, Direct Zero-Temp Stream)
    // ==========================================
    {
        command: 'snapchat',
        aliases: ['snap', 'snapdl', 'snaps'],
        category: 'downloader',

        async execute(sock, msg, args, ctx) {
            const { from, prefix, footerText, reply } = getCtx(msg, ctx);
            const rawInput = getQueryOrQuotedUrl(
                msg,
                args,
                /(?:https?:\/\/)?(?:[\w-]+\.)?snapchat\.com\/[^\s]+/i
            );

            if (!rawInput || !isSnapchatUrl(rawInput)) {
                return reply(
                    `╭━━〔 *👻 ꜱɴᴀᴘᴄʜᴀᴛ ᴅʟ* 〕━━╮\n` +
                    `┃ ${ERRORS.invalidLink('Snapchat')}\n` +
                    `╰━━━━━━━━━━━━━━━━━━╯\n` +
                    `_Ex: \`${prefix}snapchat https://www.snapchat.com/spotlight/...\`_`
                );
            }

            if (!scrapeSnapchat) {
                return sendError(sock, from, msg, ERRORS.generic);
            }

            const targetUrl = /^https?:\/\//i.test(rawInput) ? rawInput : `https://${rawInput}`;
            await sock.sendMessage(from, { react: { text: '⏳', key: msg.key } }).catch(() => {});

            let release = () => {};
            try {
                const data = await scrapeSnapchat(targetUrl);
                if (!data?.status) {
                    const fail = new Error(data?.error || 'empty');
                    fail.httpStatus = data?.httpStatus;
                    throw fail;
                }

                const rawItems = Array.isArray(data.items) && data.items.length
                    ? data.items
                    : (Array.isArray(data.result)
                        ? data.result.map((u) => (typeof u === 'string' ? { url: u, type: 'unknown' } : u))
                        : []);

                const items = rawItems
                    .filter((i) => i?.url && /^https?:\/\//i.test(i.url))
                    .slice(0, MAX_MEDIA_ITEMS);

                if (!items.length) throw new Error('empty');

                release = await acquireHeavyLock({ sizeBytes: 0 });

                let sentCount = 0;
                let lastItemErr = null;

                for (let i = 0; i < items.length; i++) {
                    const item = items[i];
                    let dl = null;
                    let finished = false;
                    let streamErr = null;

                    try {
                        if (typeof data.openMediaStream === 'function') {
                            dl = await data.openMediaStream(item.url, { timeout: 45000 });
                        } else {
                            dl = await openDirectStream(item.url, {
                                referer: data.pageUrl || 'https://www.snapchat.com/',
                                timeout: 45000
                            });
                        }

                        dl.stream.on('error', (err) => {
                            streamErr = err;
                        });

                        if (dl.contentLength > MAX_SNAP_BYTES) {
                            dl.cancel();
                            lastItemErr = userError(
                                ERRORS.fileTooLarge(formatBytes(dl.contentLength), `${Math.round(MAX_SNAP_BYTES / 1024 / 1024)} MB`)
                            );
                            continue;
                        }

                        const ct = String(dl.contentType || '').split(';')[0].trim().toLowerCase();
                        const isImage = ct.startsWith('image/') || (item.type === 'image' && !ct.startsWith('video/'));
                        const finalMime = ct || (isImage ? 'image/jpeg' : 'video/mp4');
                        const sizeMB = dl.contentLength / (1024 * 1024);

                        const caption = sentCount === 0
                            ? `╭━━〔 *👻 ꜱɴᴀᴘᴄʜᴀᴛ* 〕━━╮\n` +
                              (data.title ? `┃ *📌 ᴛɪᴛʟᴇ:* ${String(data.title).slice(0, 55)}\n` : '') +
                              (data.creator ? `┃ *👤 ᴄʀᴇᴀᴛᴏʀ:* ${String(data.creator).slice(0, 40)}\n` : '') +
                              (items.length === 1 && dl.contentLength > 0 ? `┃ *📦 ꜱɪᴢᴇ:* ${formatBytes(dl.contentLength)}\n` : '') +
                              (items.length > 1 ? `┃ *📑 ɪᴛᴇᴍꜱ:* ${items.length}\n` : '') +
                              `╰━━━━━━━━━━━━━━━━━━╯` +
                              footerText
                            : undefined;

                        if (isImage) {
                            await sock.sendMessage(
                                from,
                                { image: { stream: dl.stream }, mimetype: finalMime, ...(caption ? { caption } : {}) },
                                { quoted: msg }
                            );
                        } else if (sizeMB > DOC_THRESHOLD_MB) {
                            await sock.sendMessage(
                                from,
                                {
                                    document: { stream: dl.stream },
                                    mimetype: finalMime,
                                    fileName: `snap_${i + 1}.mp4`,
                                    ...(caption ? { caption } : {})
                                },
                                { quoted: msg }
                            );
                        } else {
                            await sock.sendMessage(
                                from,
                                { video: { stream: dl.stream }, mimetype: finalMime, ...(caption ? { caption } : {}) },
                                { quoted: msg }
                            );
                        }

                        if (streamErr) throw streamErr;
                        finished = true;
                        sentCount++;
                    } catch (itemErr) {
                        lastItemErr = streamErr || itemErr;
                        console.warn(`[SNAPCHAT ITEM ${i + 1}]:`, lastItemErr.message);
                    } finally {
                        if (!finished && typeof dl?.cancel === 'function') {
                            dl.cancel();
                        }
                    }
                }

                if (sentCount === 0) {
                    throw lastItemErr || new Error('empty');
                }

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } }).catch(() => {});
            } catch (err) {
                console.error('[SNAPCHAT ERROR]:', err.message);
                await sendError(sock, from, msg, mapDownloadError(err));
            } finally {
                release();
            }
        }
    },

    // ==========================================
    // 4. TERABOX DOWNLOADER (API + RAM/Disk-Safe /tmp Stream)
    // ==========================================
    {
        command: 'terabox',
        aliases: ['tb', 'tbdl', 'tera'],
        category: 'downloader',

        async execute(sock, msg, args, ctx) {
            const { from, footerText, reply } = getCtx(msg, ctx);
            const query = getQueryOrQuotedUrl(msg, args);

            if (!query || !/terabox|1024terabox/i.test(query)) {
                return reply(ERRORS.invalidLink('Terabox'));
            }

            await sock.sendMessage(from, { react: { text: '🔍', key: msg.key } }).catch(() => {});

            let tmpFile = '';
            let release = () => {};
            try {
                const data = await fetchApiJson(`/api/terabox?url=${encodeURIComponent(query)}`, 30000);
                if (!data?.url || !/^https?:\/\//i.test(data.url)) throw new Error('empty');

                release = await acquireHeavyLock({ sizeBytes: 0 });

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
                await sendError(sock, from, msg, mapDownloadError(err));
            } finally {
                safeUnlink(tmpFile);
                release();
            }
        }
    },

    // ==========================================
    // 5. SPOTIFY DOWNLOADER (API)
    // ==========================================
    {
        command: 'spotify',
        aliases: ['spdl', 'spotifydl', 'spsong'],
        category: 'downloader',

        async execute(sock, msg, args, ctx) {
            const { from, reply } = getCtx(msg, ctx);
            const query = getQueryOrQuotedUrl(msg, args);

            if (!query) return reply(ERRORS.spotifyPrompt);

            await sock.sendMessage(from, { react: { text: '🔍', key: msg.key } }).catch(() => {});

            let release = () => {};
            try {
                let spotifyUrl = query;

                if (!/spotify\.com/i.test(query)) {
                    const searchData = await fetchApiJson(`/api/spotifysearch?q=${encodeURIComponent(query)}&limit=1`);
                    if (!searchData.result?.length) throw userError(ERRORS.spotifyEmpty);
                    spotifyUrl = searchData.result[0].spotify_url;
                }

                const dlData = await fetchApiJson(`/api/spotify?url=${encodeURIComponent(spotifyUrl)}`);
                if (!dlData.result?.mp3) throw new Error('empty');

                release = await acquireHeavyLock({ sizeBytes: 0 });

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
                await sendError(sock, from, msg, mapDownloadError(err));
            } finally {
                release();
            }
        }
    },

    // ==========================================
    // 6. TIKTOK DOWNLOADER (Local Scraper -> API Fallback)
    // ==========================================
    {
        command: 'tiktok',
        aliases: ['tt', 'tik', 'ttdl'],
        category: 'downloader',

        async execute(sock, msg, args, ctx) {
            const { from, footerText, reply } = getCtx(msg, ctx);
            const query = getQueryOrQuotedUrl(msg, args);

            if (!query || !/tiktok\.com/i.test(query)) {
                return reply(ERRORS.invalidLink('TikTok'));
            }

            await sock.sendMessage(from, { react: { text: '🔍', key: msg.key } }).catch(() => {});

            const ttCaption = `*◈ ɴᴏʀᴀ ᴛɪᴋᴛᴏᴋ ᴅᴏᴡɴʟᴏᴀᴅᴇʀ*\n*⚡ ʜᴅ ᴅᴏᴡɴʟᴏᴀᴅ ✓*`;
            let tmpFile = '';
            let release = () => {};

            try {
                const local = scrapeTikTok ? await scrapeTikTok(query) : null;
                release = await acquireHeavyLock({ sizeBytes: 0 });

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
                console.warn(`[TIKTOK] local scraper failed (${local?.error || 'unavailable'}), trying API...`);
                const data = await fetchApiJson(`/api/tiktok?url=${encodeURIComponent(query)}`);
                if (!data?.result?.video_url) throw new Error('empty');

                await sock.sendMessage(from, {
                    video: { url: data.result.video_url },
                    caption: ttCaption + footerText
                }, { quoted: msg });

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } }).catch(() => {});
            } catch (err) {
                console.error('[TIKTOK ERROR]:', err.message);
                await sendError(sock, from, msg, mapDownloadError(err));
            } finally {
                safeUnlink(tmpFile);
                release();
            }
        }
    },

    // ==========================================
    // 7. TWITTER / X DOWNLOADER (Local Scraper -> API Fallback)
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
                return reply(ERRORS.invalidLink('Twitter/X'));
            }

            await sock.sendMessage(from, { react: { text: '⏳', key: msg.key } }).catch(() => {});

            const twCaption = `*◈ ɴᴏʀᴀ ᴛᴡɪᴛᴛᴇʀ ᴅᴏᴡɴʟᴏᴀᴅᴇʀ*\n*⚡ ʜᴅ ᴅᴏᴡɴʟᴏᴀᴅ ✓*`;
            let release = () => {};

            try {
                const local = scrapeTwitter ? await scrapeTwitter(query) : null;
                release = await acquireHeavyLock({ sizeBytes: 0 });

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
                console.warn(`[TWITTER] local scraper failed (${local?.error || 'unavailable'}), trying API...`);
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
                await sendError(sock, from, msg, mapDownloadError(err));
            } finally {
                release();
            }
        }
    }
];
