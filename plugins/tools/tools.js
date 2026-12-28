// File: plugins/tools/tools.js
const axios = require('axios');
const https = require('https');
const fs = require('fs-extra');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { downloadContentFromMessage } = require('@whiskeysockets/baileys');

const execFileAsync = promisify(execFile);
let FFMPEG_BIN = 'ffmpeg';
try {
    const staticPath = require('ffmpeg-static');
    if (staticPath) FFMPEG_BIN = staticPath;
} catch {}

const API_BASES = [
    (process.env.NORA_API || 'https://nora-api-3u2w.onrender.com').replace(/\/+$/, ''),
    (process.env.KIRAXMD_API || 'https://kiraxmd-api.onrender.com').replace(/\/+$/, '')
].filter((v, i, a) => v && a.indexOf(v) === i);

const UPLOAD_API_URLS = [
    ...(process.env.UPLOAD_RELAY_URL ? [process.env.UPLOAD_RELAY_URL.trim().replace(/\/+$/, '')] : []),
    ...API_BASES.map((b) => `${b}/api/upload`)
].filter((v, i, a) => v && a.indexOf(v) === i);

const IMGBB_KEY = (process.env.IMGBB_API_KEY || '').trim();
const NORA_FOOTER = '_ᴘᴏᴡᴇʀᴇᴅ ʙʏ ɴᴏʀᴀ_';
const CALM_ERROR = '⚠️ Something went wrong. Please try again in a moment.';
const MENU_TTL_MS = 5 * 60 * 1000;
const MAX_UPLOAD_BYTES = 12 * 1024 * 1024;   // 12 MB safe limit for 256 MiB RAM
const MAX_FIND_RAW_BYTES = 25 * 1024 * 1024; // 25 MB raw clip before ffmpeg trims

// Force IPv4 to avoid broken IPv6 routing inside Docker/Spaceify containers
const ipv4Agent = new https.Agent({ family: 4, keepAlive: false });

const relayUnavailableUntil = new Map();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const pendingFontMenus = new Map();
const pendingRingtoneMenus = new Map();

function savePending(map, menuId, payload) {
    const timer = setTimeout(() => map.delete(menuId), MENU_TTL_MS);
    if (typeof timer.unref === 'function') timer.unref();
    map.set(menuId, { ...payload, timer });
    if (map.size > 100) {
        const oldest = map.keys().next().value;
        const old = map.get(oldest);
        if (old?.timer) clearTimeout(old.timer);
        map.delete(oldest);
    }
}

async function sendCalmError(sock, from, msg, err = null, label = 'TOOLS', usedHost = '') {
    if (err) {
        const status = err?.response?.status;
        const hostTag = usedHost ? ` host=${usedHost}` : '';
        console.error(`❌ [${label}]${hostTag}`, status ? `HTTP ${status}` : '', err?.message || err);
    }
    try {
        await sock.sendMessage(from, { react: { text: '❌', key: msg.key } });
        let text = CALM_ERROR;
        if (String(err?.message || '').startsWith('file_too_large:')) {
            const mb = String(err.message).split(':')[1];
            text = `⚠️ *File is too large (${mb} MB).* Max allowed is ${label === 'FIND' ? '25' : '12'} MB.`;
        } else if (err?.message === 'upload_failed') {
            text = '⚠️ *Upload failed right now.* Please try again in a moment.';
        }
        await sock.sendMessage(from, { text }, { quoted: msg });
    } catch {}
}

async function fetchWithRetry(apiPath, retries = 2, timeout = 30000) {
    let lastErr = null;
    for (const base of API_BASES) {
        for (let i = 1; i <= retries; i++) {
            try {
                const { data } = await axios.get(`${base}${apiPath}`, { timeout, httpsAgent: ipv4Agent });
                if (data && data.status && (data.result || data.styles)) {
                    return data;
                }
                throw new Error(data?.error || 'invalid');
            } catch (err) {
                lastErr = err;
                const status = err?.response?.status;
                if (status && status >= 400 && status < 500 && status !== 429) break;
                if (i < retries) await sleep(1200);
            }
        }
    }
    throw lastErr || new Error('all_apis_failed');
}

function unwrapAll(m) {
    let cur = m;
    for (let i = 0; i < 8 && cur; i++) {
        if (cur.deviceSentMessage?.message) cur = cur.deviceSentMessage.message;
        else if (cur.ephemeralMessage?.message) cur = cur.ephemeralMessage.message;
        else if (cur.viewOnceMessage?.message) cur = cur.viewOnceMessage.message;
        else if (cur.viewOnceMessageV2?.message) cur = cur.viewOnceMessageV2.message;
        else if (cur.viewOnceMessageV2Extension?.message) cur = cur.viewOnceMessageV2Extension.message;
        else if (cur.documentWithCaptionMessage?.message) cur = cur.documentWithCaptionMessage.message;
        else break;
    }
    return cur;
}

function extractContextInfo(root) {
    return (
        root?.extendedTextMessage?.contextInfo ||
        root?.imageMessage?.contextInfo ||
        root?.videoMessage?.contextInfo ||
        root?.ptvMessage?.contextInfo ||
        root?.audioMessage?.contextInfo ||
        root?.stickerMessage?.contextInfo ||
        root?.documentMessage?.contextInfo ||
        {}
    );
}

function cleanExtractedUrl(raw) {
    let url = String(raw || '').trim();
    url = url.replace(/^[<("'`\[]+/, '').replace(/[>)"'`\],;:.!?]+$/, '');
    if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
    return url;
}

function normalizeDirectUrl(rawUrl) {
    const cleaned = cleanExtractedUrl(rawUrl);
    try {
        const parsed = new URL(cleaned);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
        const host = parsed.hostname.toLowerCase();
        if ((host === 'tmpfiles.org' || host === 'www.tmpfiles.org') && !parsed.pathname.startsWith('/dl/')) {
            return `https://tmpfiles.org/dl${parsed.pathname}`;
        }
        return parsed.toString();
    } catch {
        return null;
    }
}

function extractMediaUrlFromText(text) {
    const s = String(text || '');
    if (!s) return null;
    const fullMatch = s.match(/https?:\/\/[^\s<>'"]+/i);
    if (fullMatch) return normalizeDirectUrl(fullMatch[0]);
    const bareMatch = s.match(/\b(?:(?:files|litter)\.catbox\.moe|[a-z0-9-]+\.uguu\.se|i\.ibb\.co|tmpfiles\.org)\/[^\s<>'"]+/i);
    if (bareMatch) return normalizeDirectUrl(bareMatch[0]);
    return null;
}

function isLikelyScanImageUrl(rawText) {
    const s = String(rawText || '').trim();
    if (!s || /\s/.test(s)) return false;
    const url = extractMediaUrlFromText(s);
    if (!url) return false;
    return (
        /\.(png|jpe?g|webp|jfif|gif)(\?.*)?$/i.test(url) ||
        /\/cdn\//i.test(url) ||
        /^https?:\/\/(?:(?:files|litter)\.catbox\.moe|[a-z0-9-]+\.uguu\.se|i\.ibb\.co|tmpfiles\.org)\//i.test(url)
    );
}

function sanitizeFileName(rawName, fallback = 'media.bin') {
    const base = path.basename(String(rawName || fallback)).replace(/["\r\n]/g, '_').trim();
    return base || fallback;
}

function detectMimeFromName(fileName) {
    const ext = path.extname(String(fileName || '')).toLowerCase();
    const map = {
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.png': 'image/png',
        '.webp': 'image/webp',
        '.gif': 'image/gif',
        '.bmp': 'image/bmp',
        '.mp4': 'video/mp4',
        '.mov': 'video/quicktime',
        '.mkv': 'video/x-matroska',
        '.webm': 'video/webm',
        '.mp3': 'audio/mpeg',
        '.ogg': 'audio/ogg',
        '.opus': 'audio/ogg',
        '.m4a': 'audio/mp4',
        '.wav': 'audio/wav',
        '.pdf': 'application/pdf'
    };
    return map[ext] || 'application/octet-stream';
}

function detectHostFromUrl(url) {
    const u = String(url || '').toLowerCase();
    if (u.includes('litter.catbox.moe')) return 'Litterbox';
    if (u.includes('catbox.moe')) return 'Catbox';
    if (u.includes('uguu.se')) return 'Uguu';
    if (u.includes('tmpfiles.org')) return 'Tmpfiles';
    if (u.includes('ibb.co')) return 'ImgBB';
    return 'RenderAPI';
}

function buildMultipart(fields = [], files = []) {
    const boundary = `----NoraBoundary${Date.now()}${Math.random().toString(16).slice(2)}`;
    const chunks = [];

    for (const { name, value } of fields) {
        chunks.push(Buffer.from(
            `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`
        ));
    }
    for (const { name, fileName, contentType, buffer } of files) {
        chunks.push(Buffer.from(
            `--${boundary}\r\nContent-Disposition: form-data; name="${name}"; filename="${fileName}"\r\nContent-Type: ${contentType || 'application/octet-stream'}\r\n\r\n`
        ));
        chunks.push(buffer);
        chunks.push(Buffer.from('\r\n'));
    }
    chunks.push(Buffer.from(`--${boundary}--\r\n`));

    const body = Buffer.concat(chunks);
    return {
        body,
        headers: {
            'Content-Type': `multipart/form-data; boundary=${boundary}`,
            'Content-Length': body.length,
            'User-Agent': 'Mozilla/5.0'
        }
    };
}

function logUploadFail(host, err) {
    const status = err?.response?.status;
    const remoteMsg = err?.response?.data?.error || err?.response?.data?.message || '';
    const details = Array.isArray(err?.response?.data?.details)
        ? ` [${err.response.data.details.join(' | ')}]`
        : (err?.response?.data?.details ? ` [${err.response.data.details}]` : '');
    console.error(
        `[UPLOAD] ${host} failed:`,
        status ? `HTTP ${status}${remoteMsg ? ` (${remoteMsg})` : ''}${details}` : (err?.code || err?.message || err)
    );
}

function parseRenderUploadResponse(data) {
    const rawUrl =
        data?.result?.url ||
        (typeof data?.result === 'string' ? data.result : '') ||
        data?.url ||
        '';
    if (data?.status !== false && typeof rawUrl === 'string' && /^https?:\/\//i.test(rawUrl.trim())) {
        const finalUrl = normalizeDirectUrl(rawUrl.trim()) || rawUrl.trim();
        const host = data?.result?.host || data?.host || detectHostFromUrl(finalUrl);
        return { url: finalUrl, host: `Render(${host})` };
    }
    throw new Error(data?.error || 'No URL in Render upload response');
}

async function downloadToTemp(mediaMsg, mediaType, ext, maxBytes = MAX_UPLOAD_BYTES) {
    const declared = Number(mediaMsg?.fileLength || 0);
    if (declared > maxBytes) {
        throw new Error(`file_too_large:${(declared / (1024 * 1024)).toFixed(1)}`);
    }

    const tempFile = path.join(os.tmpdir(), `nora_tool_${Date.now()}_${Math.floor(Math.random() * 10000)}.${ext}`);
    const stream = await downloadContentFromMessage(mediaMsg, mediaType);
    const writeStream = fs.createWriteStream(tempFile);
    let total = 0;

    try {
        for await (const chunk of stream) {
            total += chunk.length;
            if (total > maxBytes) {
                throw new Error(`file_too_large:${(total / (1024 * 1024)).toFixed(1)}`);
            }
            if (!writeStream.write(chunk)) {
                await new Promise((resolve, reject) => {
                    writeStream.once('drain', resolve);
                    writeStream.once('error', reject);
                });
            }
        }
        await new Promise((resolve, reject) => {
            writeStream.once('finish', resolve);
            writeStream.once('error', reject);
            writeStream.end();
        });
        return tempFile;
    } catch (err) {
        if (typeof stream?.destroy === 'function') stream.destroy();
        writeStream.destroy();
        await fs.remove(tempFile).catch(() => {});
        throw err;
    }
}

async function cleanup(...files) {
    for (const f of files) {
        if (f && await fs.pathExists(f)) await fs.remove(f).catch(() => {});
    }
}

async function convertToMp3Temp(inputPath, profile = 'standard') {
    const outPath = path.join(os.tmpdir(), `nora_shazam_${profile}_${Date.now()}_${Math.floor(Math.random() * 10000)}.mp3`);
    const args = profile === 'tiny'
        ? [
            '-y', '-fflags', '+genpts+discardcorrupt', '-err_detect', 'ignore_err',
            '-i', inputPath, '-t', '10', '-vn',
            '-ac', '1', '-ar', '22050', '-acodec', 'libmp3lame', '-ab', '48k', outPath
        ]
        : [
            '-y', '-fflags', '+genpts+discardcorrupt', '-err_detect', 'ignore_err',
            '-i', inputPath, '-t', '20', '-vn',
            '-ac', '2', '-ar', '44100', '-acodec', 'libmp3lame', '-ab', '96k', outPath
        ];

    await execFileAsync(FFMPEG_BIN, args, { timeout: 30000, maxBuffer: 2 * 1024 * 1024 });
    return outPath;
}

async function compressImageBuffer(inputBuffer, maxWidth = 1280, quality = 6) {
    const id = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const inPath = path.join(os.tmpdir(), `nora_timg_in_${id}.bin`);
    const outPath = path.join(os.tmpdir(), `nora_timg_out_${id}.jpg`);
    try {
        await fs.writeFile(inPath, inputBuffer);
        await execFileAsync(
            FFMPEG_BIN,
            [
                '-y', '-i', inPath,
                '-frames:v', '1',
                '-vf', `scale=min(${maxWidth}\\,iw):-2`,
                '-q:v', String(quality),
                outPath
            ],
            { timeout: 20000, maxBuffer: 2 * 1024 * 1024 }
        );
        const buf = await fs.readFile(outPath);
        return buf && buf.length > 0 ? buf : null;
    } catch {
        return null;
    } finally {
        await cleanup(inPath, outPath);
    }
}

async function postRawToRenderRelay(payloadBuf, safeName, mimeType, label = 'orig') {
    let lastStatus = 0;

    for (const uploadUrl of UPLOAD_API_URLS) {
        if (!uploadUrl || Date.now() < (relayUnavailableUntil.get(uploadUrl) || 0)) continue;
        const rawEndpoint = `${uploadUrl}?filename=${encodeURIComponent(safeName)}`;

        for (let attempt = 1; attempt <= 2; attempt++) {
            try {
                const { data } = await axios.post(rawEndpoint, payloadBuf, {
                    timeout: 35000,
                    maxBodyLength: 22 * 1024 * 1024,
                    maxContentLength: 5 * 1024 * 1024,
                    httpsAgent: ipv4Agent,
                    transformRequest: [(d) => d],
                    headers: {
                        'Content-Type': mimeType,
                        'Content-Length': payloadBuf.length,
                        'User-Agent': 'Mozilla/5.0'
                    }
                });
                return { uploaded: parseRenderUploadResponse(data), status: 200 };
            } catch (err) {
                const status = err?.response?.status || 0;
                lastStatus = status;
                logUploadFail(`RenderRaw(${label})#${attempt}`, err);

                if (status === 404 || status === 405) {
                    relayUnavailableUntil.set(uploadUrl, Date.now() + 10 * 60 * 1000);
                    break;
                }
                if (status === 413) {
                    return { uploaded: null, status: 413 };
                }
                if (status === 400 || status === 415) {
                    try {
                        const { data } = await axios.post(
                            uploadUrl,
                            {
                                base64: payloadBuf.toString('base64'),
                                filename: safeName,
                                mime: mimeType
                            },
                            {
                                timeout: 35000,
                                maxBodyLength: 22 * 1024 * 1024,
                                maxContentLength: 5 * 1024 * 1024,
                                httpsAgent: ipv4Agent,
                                headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0' }
                            }
                        );
                        return { uploaded: parseRenderUploadResponse(data), status: 200 };
                    } catch (err2) {
                        logUploadFail(`RenderJSON(${label})`, err2);
                        if (err2?.response?.status === 413) return { uploaded: null, status: 413 };
                        break;
                    }
                }
                const retryable = !status || status === 502 || status === 503 || status === 504;
                if (attempt === 1 && retryable) {
                    await sleep(1500);
                    continue;
                }
                break;
            }
        }
    }

    return { uploaded: null, status: lastStatus };
}

// Primary: Nora/Kira /api/upload in Raw Binary mode (bypasses express.json 100kb limit!)
// Fallback: Direct IPv4 Catbox -> Uguu -> Tmpfiles -> Litterbox -> ImgBB
async function uploadMediaUrl(filePath, fileName) {
    const stat = await fs.stat(filePath);
    if (stat.size > MAX_UPLOAD_BYTES) {
        throw new Error(`file_too_large:${(stat.size / (1024 * 1024)).toFixed(1)}`);
    }

    const safeName = sanitizeFileName(fileName, `nora_${Date.now()}.bin`);
    const mimeType = detectMimeFromName(safeName);
    const isImage = /\.(jpe?g|png|webp|gif|bmp)$/i.test(safeName);
    const fileBuf = await fs.readFile(filePath);

    // 1. Primary: Render Upload API (Nora -> Kira, optional image 413 compression)
    let relayRes = await postRawToRenderRelay(fileBuf, safeName, mimeType, 'orig');
    if (relayRes.uploaded) return relayRes.uploaded;

    if (relayRes.status === 413 && isImage) {
        const jpgName = safeName.replace(/\.[^.]+$/, '') + '.jpg';
        for (const [label, maxW, q] of [['1280px', 1280, 5], ['800px', 800, 10], ['560px', 560, 14]]) {
            const comp = await compressImageBuffer(fileBuf, maxW, q);
            if (!comp || comp.length >= fileBuf.length) continue;
            console.log(`[UPLOAD] RenderAPI retrying compressed (${label}, ${(comp.length / 1024).toFixed(0)} KB)...`);
            relayRes = await postRawToRenderRelay(comp, jpgName, 'image/jpeg', label);
            if (relayRes.uploaded) return relayRes.uploaded;
            if (relayRes.status !== 413) break;
        }
    }

    // 2. Fallback: Catbox (Permanent)
    try {
        const mp = buildMultipart(
            [{ name: 'reqtype', value: 'fileupload' }],
            [{ name: 'fileToUpload', fileName: safeName, contentType: mimeType, buffer: fileBuf }]
        );
        const res = await axios.post('https://catbox.moe/user/api.php', mp.body, {
            headers: mp.headers,
            timeout: 20000,
            maxBodyLength: 18 * 1024 * 1024,
            httpsAgent: ipv4Agent,
            responseType: 'text',
            transformResponse: [(d) => d]
        });
        const text = String(res.data || '').trim();
        if (text.startsWith('http')) return { url: text, host: 'Catbox' };
    } catch (err) {
        logUploadFail('Catbox', err);
    }

    // 3. Fallback: Uguu
    try {
        const mp = buildMultipart(
            [],
            [{ name: 'files[]', fileName: safeName, contentType: mimeType, buffer: fileBuf }]
        );
        const res = await axios.post('https://uguu.se/upload', mp.body, {
            headers: mp.headers,
            timeout: 20000,
            maxBodyLength: 18 * 1024 * 1024,
            httpsAgent: ipv4Agent
        });
        const url = res.data?.files?.[0]?.url;
        if (res.data?.success && typeof url === 'string' && url.startsWith('http')) {
            return { url, host: 'Uguu' };
        }
    } catch (err) {
        logUploadFail('Uguu', err);
    }

    // 4. Fallback: Tmpfiles (Direct /dl/ Link)
    try {
        const mp = buildMultipart(
            [],
            [{ name: 'file', fileName: safeName, contentType: mimeType, buffer: fileBuf }]
        );
        const res = await axios.post('https://tmpfiles.org/api/v1/upload', mp.body, {
            headers: mp.headers,
            timeout: 20000,
            maxBodyLength: 18 * 1024 * 1024,
            httpsAgent: ipv4Agent
        });
        if (res.data?.data?.url) {
            const directUrl = normalizeDirectUrl(res.data.data.url);
            if (directUrl) return { url: directUrl, host: 'Tmpfiles' };
        }
    } catch (err) {
        logUploadFail('Tmpfiles', err);
    }

    // 5. Fallback: Litterbox (72h)
    try {
        const mp = buildMultipart(
            [{ name: 'reqtype', value: 'fileupload' }, { name: 'time', value: '72h' }],
            [{ name: 'fileToUpload', fileName: safeName, contentType: mimeType, buffer: fileBuf }]
        );
        const res = await axios.post('https://litterbox.catbox.moe/resources/internals/api.php', mp.body, {
            headers: mp.headers,
            timeout: 20000,
            maxBodyLength: 18 * 1024 * 1024,
            httpsAgent: ipv4Agent,
            responseType: 'text',
            transformResponse: [(d) => d]
        });
        const text = String(res.data || '').trim();
        if (text.startsWith('http')) return { url: text, host: 'Litterbox' };
    } catch (err) {
        logUploadFail('Litterbox', err);
    }

    // 6. Fallback: ImgBB (Images only, requires IMGBB_API_KEY)
    if (isImage && IMGBB_KEY) {
        try {
            const mp = buildMultipart([{ name: 'image', value: fileBuf.toString('base64') }], []);
            const res = await axios.post(
                `https://api.imgbb.com/1/upload?key=${encodeURIComponent(IMGBB_KEY)}`,
                mp.body,
                { headers: mp.headers, timeout: 20000, httpsAgent: ipv4Agent }
            );
            const imgUrl = res.data?.data?.url || res.data?.data?.display_url;
            if (res.data?.success && imgUrl) return { url: imgUrl, host: 'ImgBB' };
        } catch (err) {
            logUploadFail('ImgBB', err);
        }
    }

    throw new Error('upload_failed');
}

// Dedicated Shazam uploader: retries tiny 10s/48k mono MP3 (~60 KB) if standard clip hits HTTP 413
async function uploadShazamMp3(rawPath, primaryMp3Path) {
    const firstBuf = await fs.readFile(primaryMp3Path);
    const firstName = `track_${Date.now()}.mp3`;
    const firstRelay = await postRawToRenderRelay(firstBuf, firstName, 'audio/mpeg', 'std-mp3');
    if (firstRelay.uploaded) return firstRelay.uploaded;

    if (firstRelay.status === 413) {
        let tinyPath = null;
        try {
            tinyPath = await convertToMp3Temp(rawPath, 'tiny');
            const tinyBuf = await fs.readFile(tinyPath);
            console.log(`[UPLOAD] RenderAPI retrying tiny MP3 (${(tinyBuf.length / 1024).toFixed(0)} KB)...`);
            const tinyRelay = await postRawToRenderRelay(tinyBuf, `track_s_${Date.now()}.mp3`, 'audio/mpeg', 'tiny-mp3');
            if (tinyRelay.uploaded) return tinyRelay.uploaded;
        } catch (err) {
            logUploadFail('TinyMP3', err);
        } finally {
            await cleanup(tinyPath);
        }
    }

    return uploadMediaUrl(primaryMp3Path, firstName);
}

const LANG_MAP = {
    ml: 'Malayalam', malayalam: 'ml',
    en: 'English', english: 'en',
    hi: 'Hindi', hindi: 'hi',
    ta: 'Tamil', tamil: 'ta',
    te: 'Telugu', telugu: 'te',
    kn: 'Kannada', kannada: 'kn',
    ar: 'Arabic', arabic: 'ar',
    ja: 'Japanese', japanese: 'ja',
    ko: 'Korean', korean: 'ko',
    'zh-cn': 'Chinese', chinese: 'zh-CN', zh: 'zh-CN',
    es: 'Spanish', spanish: 'es',
    fr: 'French', french: 'fr',
    de: 'German', german: 'de',
    ru: 'Russian', russian: 'ru',
    pt: 'Portuguese', portuguese: 'pt',
    it: 'Italian', italian: 'it',
    tr: 'Turkish', turkish: 'tr',
    id: 'Indonesian', indonesian: 'id',
    ur: 'Urdu', urdu: 'ur',
    bn: 'Bengali', bengali: 'bn',
    ne: 'Nepali', nepali: 'ne', nepal: 'ne'
};

const VALID_CODES = {
    ml: 'Malayalam', en: 'English', hi: 'Hindi', ta: 'Tamil', te: 'Telugu',
    kn: 'Kannada', ar: 'Arabic', ja: 'Japanese', ko: 'Korean', 'zh-CN': 'Chinese',
    es: 'Spanish', fr: 'French', de: 'German', ru: 'Russian', pt: 'Portuguese',
    it: 'Italian', tr: 'Turkish', id: 'Indonesian', ur: 'Urdu', bn: 'Bengali', ne: 'Nepali'
};

function resolveLangCode(input) {
    if (!input) return null;
    const key = input.toLowerCase().trim();
    if (key === 'zh-cn') return 'zh-CN';
    if (VALID_CODES[key]) return key;
    if (LANG_MAP[key] && VALID_CODES[LANG_MAP[key]]) return LANG_MAP[key];
    return null;
}

module.exports = [
    // 🖼️ 1. GETPP
    {
        command: 'getpp',
        aliases: ['pp', 'dp'],
        category: 'tools',
        async execute(sock, msg, args, { reply, prefix, sender }) {
            const from = msg.key.remoteJid;
            const root = unwrapAll(msg.message);
            const ctx = extractContextInfo(root);

            let targetJid = null;
            if (args.length > 0) {
                const digits = args.join('').replace(/[^0-9]/g, '');
                if (digits.length >= 7) targetJid = `${digits}@s.whatsapp.net`;
            } else if (ctx?.mentionedJid?.length > 0) {
                targetJid = ctx.mentionedJid[0];
            } else if (ctx?.participant) {
                targetJid = ctx.participant;
            } else {
                targetJid = sender;
            }

            if (!targetJid) {
                return reply(`⚠️ *ᴘʀᴏᴠɪᴅᴇ ᴀ ᴠᴀʟɪᴅ ɴᴜᴍʙᴇʀ!*\n_ᴇx: ${prefix}getpp 919876543210_`);
            }

            await sock.sendMessage(from, { react: { text: '🔍', key: msg.key } });

            try {
                let ppUrl = null;
                for (let i = 1; i <= 3; i++) {
                    try {
                        ppUrl = await sock.profilePictureUrl(targetJid, 'image');
                        if (ppUrl) break;
                    } catch (err) {
                        if (i === 3) throw err;
                        await sleep(800);
                    }
                }

                await sock.sendMessage(from, {
                    image: { url: ppUrl },
                    caption: `*👤 ᴘʀᴏꜰɪʟᴇ ᴘɪᴄᴛᴜʀᴇ*\n*ɴᴜᴍʙᴇʀ:* +${targetJid.split('@')[0]}\n\n${NORA_FOOTER}`
                }, { quoted: msg });

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch (err) {
                await sendCalmError(sock, from, msg, err, 'GETPP');
            }
        }
    },

    // 📱 2. QR
    {
        command: 'qr',
        aliases: ['qrcode', 'qrscan'],
        category: 'tools',
        async execute(sock, msg, args, { reply, prefix }) {
            const from = msg.key.remoteJid;
            const root = unwrapAll(msg.message);
            const quoted = unwrapAll(extractContextInfo(root)?.quotedMessage);
            const query = args.join(' ').trim();

            let imgNode = null;
            let imgType = 'image';
            let imgExt = 'jpg';

            if (quoted?.imageMessage) {
                imgNode = quoted.imageMessage;
                imgType = 'image';
            } else if (quoted?.documentMessage && String(quoted.documentMessage.mimetype || '').startsWith('image/')) {
                imgNode = quoted.documentMessage;
                imgType = 'document';
            } else if (!query && root?.imageMessage) {
                imgNode = root.imageMessage;
                imgType = 'image';
            }

            if (imgNode) {
                const mime = String(imgNode.mimetype || '');
                imgExt = mime.includes('png') ? 'png' : (mime.includes('webp') ? 'webp' : 'jpg');
            }

            const isRepliedImage = Boolean(imgNode);
            const isImageUrl = !isRepliedImage && isLikelyScanImageUrl(query);

            if (!query && !isRepliedImage) {
                return reply(
                    `⚠️ *ᴘʀᴏᴠɪᴅᴇ ᴛᴇxᴛ ᴏʀ ʀᴇᴘʟʏ ᴛᴏ ᴀ ǫʀ ɪᴍᴀɢᴇ!*\n` +
                    `_ɢᴇɴᴇʀᴀᴛᴇ: ${prefix}qr hello_\n` +
                    `_ꜱᴄᴀɴ: ${prefix}qr <image_url> (or reply to QR image)_`
                );
            }

            await sock.sendMessage(from, { react: { text: '⏳', key: msg.key } });
            let tempPath = null;
            let usedHost = '';

            try {
                if (isRepliedImage || isImageUrl) {
                    let scanUrl = isImageUrl ? extractMediaUrlFromText(query) : query;
                    usedHost = isImageUrl ? 'DirectLink' : '';
                    if (isRepliedImage) {
                        tempPath = await downloadToTemp(imgNode, imgType, imgExt);
                        const uploaded = await uploadMediaUrl(tempPath, `qr_${Date.now()}.${imgExt}`);
                        scanUrl = uploaded.url;
                        usedHost = uploaded.host;
                    }

                    const data = await fetchWithRetry(`/api/qr?action=generate&url=${encodeURIComponent(scanUrl)}`, 2);
                    if (!data.result?.text) throw new Error('empty');

                    await sock.sendMessage(from, {
                        text: `╭━━〔 ǫʀ ꜱᴄᴀɴɴᴇʀ 〕━━╮\n┃\n┃  ${data.result.text}\n┃\n╰━━━━━━━━━━━━━━━━━╯\n\n${NORA_FOOTER}`
                    }, { quoted: msg });

                    await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
                    return;
                }

                const data = await fetchWithRetry(`/api/qr?action=generate&text=${encodeURIComponent(query)}`, 2);

                let imgPayload;
                if (data.result?.base64) {
                    const b64 = data.result.base64.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '');
                    imgPayload = Buffer.from(b64, 'base64');
                } else if (data.result?.image_url) {
                    imgPayload = { url: data.result.image_url };
                } else {
                    throw new Error('empty');
                }

                await sock.sendMessage(from, {
                    image: imgPayload,
                    caption: `*◈ ǫʀ ɢᴇɴᴇʀᴀᴛᴇᴅ*\n*ᴅᴀᴛᴀ:* ${query}\n\n${NORA_FOOTER}`
                }, { quoted: msg });

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch (err) {
                await sendCalmError(sock, from, msg, err, 'QR', usedHost);
            } finally {
                await cleanup(tempPath);
            }
        }
    },

    // 🔗 3. TINYURL
    {
        command: 'tinyurl',
        aliases: ['tiny', 'short', 'shorten'],
        category: 'tools',
        async execute(sock, msg, args, { reply, prefix }) {
            const from = msg.key.remoteJid;
            let url = args[0]?.trim();

            if (!url) {
                const root = unwrapAll(msg.message);
                const q = unwrapAll(extractContextInfo(root)?.quotedMessage);
                const qText = q?.conversation || q?.extendedTextMessage?.text || '';
                const match = qText.match(/https?:\/\/[^\s]+/);
                if (match) url = match[0];
            }

            if (!url) {
                return reply(`⚠️ *ᴘʀᴏᴠɪᴅᴇ ᴀ ᴜʀʟ ᴛᴏ ꜱʜᴏʀᴛᴇɴ!*\n_ᴇx: ${prefix}tinyurl https://youtube.com/..._`);
            }

            if (!/^https?:\/\//i.test(url)) url = 'https://' + url;

            await sock.sendMessage(from, { react: { text: '🔗', key: msg.key } });

            try {
                const data = await fetchWithRetry(`/api/tinyurl?url=${encodeURIComponent(url)}`, 2);

                await sock.sendMessage(from, {
                    text: `*🔗 ᴛɪɴʏᴜʀʟ ꜱʜᴏʀᴛᴇɴᴇʀ*\n\n*ꜱʜᴏʀᴛ ᴜʀʟ:* ${data.result.short_url}\n*ᴏʀɪɡɪɴᴀʟ:* ${data.result.original_url}\n\n${NORA_FOOTER}`
                }, { quoted: msg });

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch (err) {
                await sendCalmError(sock, from, msg, err, 'TINYURL');
            }
        }
    },

    // 🌐 4. TRANSLATE
    {
        command: 'translate',
        aliases: ['tr', 'trt'],
        category: 'tools',
        async execute(sock, msg, args, { reply, prefix }) {
            const from = msg.key.remoteJid;

            if (!args.length || args[0].toLowerCase() === 'list' || args[0].toLowerCase() === 'langs') {
                const langLines = Object.entries(VALID_CODES)
                    .map(([code, name]) => `┃  ◈ \`${code}\` : ${name}`)
                    .join('\n');

                return reply(
                    `╭━━〔 ᴛʀᴀɴꜱʟᴀᴛᴇ ʟᴀɴɢᴜᴀɢᴇꜱ 〕━━╮\n` +
                    `${langLines}\n` +
                    `╰━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
                    `_ᴜꜱᴀɢᴇ: ${prefix}tr ml hello_\n` +
                    `_ᴏʀ ʀᴇᴘʟʏ ᴛᴏ ᴀ ᴍᴇꜱꜱᴀɢᴇ ᴡɪᴛʜ: ${prefix}tr ml_`
                );
            }

            const targetCode = resolveLangCode(args[0]);
            if (!targetCode) {
                return reply(`⚠️ *ɪɴᴠᴀʟɪᴅ ʟᴀɴɢᴜᴀɢᴇ ᴄᴏᴅᴇ!* ᴛʏᴘᴇ \`${prefix}tr list\` ᴛᴏ ꜱᴇᴇ ᴀᴠᴀɪʟᴀʙʟᴇ ʟᴀɴɢᴜᴀɢᴇꜱ.`);
            }

            let textToTranslate = args.slice(1).join(' ').trim();
            if (!textToTranslate) {
                const root = unwrapAll(msg.message);
                const q = unwrapAll(extractContextInfo(root)?.quotedMessage);
                textToTranslate = q?.conversation || q?.extendedTextMessage?.text || q?.imageMessage?.caption || q?.videoMessage?.caption || '';
            }

            if (!textToTranslate) {
                return reply(`⚠️ *ᴘʀᴏᴠɪᴅᴇ ᴛᴇxᴛ ᴏʀ ʀᴇᴘʟʏ ᴛᴏ ᴀ ᴍᴇꜱꜱᴀɢᴇ!*\n_ᴇx: ${prefix}tr ${targetCode} hey tell about india_`);
            }

            await sock.sendMessage(from, { react: { text: '🌐', key: msg.key } });

            try {
                const data = await fetchWithRetry(
                    `/api/translate?text=${encodeURIComponent(textToTranslate)}&to=${encodeURIComponent(targetCode)}`,
                    2
                );
                const res = data.result;

                await sock.sendMessage(from, {
                    text:
                        `*🌐 ᴛʀᴀɴꜱʟᴀᴛɪᴏɴ (${(res.from || 'auto').toUpperCase()} ➔ ${VALID_CODES[targetCode]})*\n\n` +
                        `${res.translated_text}\n\n${NORA_FOOTER}`
                }, { quoted: msg });

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch (err) {
                await sendCalmError(sock, from, msg, err, 'TRANSLATE');
            }
        }
    },

    // ☁️ 5. URL (Uses Nora/Kira /api/upload in Raw Binary mode first)
    {
        command: 'url',
        aliases: ['tourl', 'upload'],
        category: 'tools',
        async execute(sock, msg, args, { reply, prefix }) {
            const from = msg.key.remoteJid;
            const root = unwrapAll(msg.message);
            const target = unwrapAll(extractContextInfo(root)?.quotedMessage) || root;

            let mediaMsg = null, mediaType = null, ext = 'bin', fileName = null;

            if (target?.imageMessage) {
                const mime = String(target.imageMessage.mimetype || '');
                mediaMsg = target.imageMessage;
                mediaType = 'image';
                ext = mime.includes('png') ? 'png' : (mime.includes('webp') ? 'webp' : (mime.includes('gif') ? 'gif' : 'jpg'));
            } else if (target?.videoMessage) {
                mediaMsg = target.videoMessage;
                mediaType = 'video';
                ext = 'mp4';
            } else if (target?.ptvMessage) {
                mediaMsg = target.ptvMessage;
                mediaType = 'video';
                ext = 'mp4';
            } else if (target?.audioMessage) {
                const mime = String(target.audioMessage.mimetype || '');
                mediaMsg = target.audioMessage;
                mediaType = 'audio';
                ext = target.audioMessage.ptt || /ogg|opus/i.test(mime)
                    ? 'ogg'
                    : (/m4a|mp4/i.test(mime) ? 'm4a' : (/wav/i.test(mime) ? 'wav' : 'mp3'));
            } else if (target?.stickerMessage) {
                mediaMsg = target.stickerMessage;
                mediaType = 'sticker';
                ext = 'webp';
            } else if (target?.documentMessage) {
                mediaMsg = target.documentMessage;
                mediaType = 'document';
                fileName = sanitizeFileName(target.documentMessage.fileName, `file_${Date.now()}.bin`);
                ext = path.extname(fileName).replace('.', '') || 'bin';
            }

            if (!mediaMsg) {
                return reply(`⚠️ *ʀᴇᴘʟʏ ᴛᴏ ᴀɴ ɪᴍᴀɢᴇ, ᴠɪᴅᴇᴏ, ᴀᴜᴅɪᴏ, ꜱᴛɪᴄᴋᴇʀ, ᴏʀ ᴅᴏᴄᴜᴍᴇɴᴛ ᴡɪᴛʜ ${prefix}url*`);
            }

            await sock.sendMessage(from, { react: { text: '☁️', key: msg.key } });

            let tempPath = null;
            try {
                tempPath = await downloadToTemp(mediaMsg, mediaType, ext, MAX_UPLOAD_BYTES);
                const finalName = fileName || `nora_${Date.now()}.${ext}`;
                const sizeMB = ((await fs.stat(tempPath)).size / (1024 * 1024)).toFixed(2);
                const uploaded = await uploadMediaUrl(tempPath, finalName);

                await sock.sendMessage(from, {
                    text:
                        `*☁️ ᴍᴇᴅɪᴀ ᴜᴘʟᴏᴀᴅᴇᴅ (${uploaded.host})*\n\n` +
                        `*ᴜʀʟ:* ${uploaded.url}\n` +
                        `*ꜱɪᴢᴇ:* ${sizeMB} ᴍʙ\n\n${NORA_FOOTER}`
                }, { quoted: msg });

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch (err) {
                await sendCalmError(sock, from, msg, err, 'URL');
            } finally {
                await cleanup(tempPath);
            }
        }
    },

    // 📸 6. SS
    {
        command: 'ss',
        aliases: ['fullss', 'screenshot', 'ssweb'],
        category: 'tools',
        async execute(sock, msg, args, { reply, prefix }) {
            const from = msg.key.remoteJid;
            let url = args[0]?.trim();

            if (!url) {
                const root = unwrapAll(msg.message);
                const q = unwrapAll(extractContextInfo(root)?.quotedMessage);
                const qText = q?.conversation || q?.extendedTextMessage?.text || '';
                const match = qText.match(/https?:\/\/[^\s]+/);
                if (match) url = match[0];
            }

            if (!url) {
                return reply(`⚠️ *ᴘʀᴏᴠɪᴅᴇ ᴀ ᴡᴇʙꜱɪᴛᴇ ᴜʀʟ!*\n_ᴇx: ${prefix}ss https://google.com_`);
            }

            if (!/^https?:\/\//i.test(url)) url = 'https://' + url;

            await sock.sendMessage(from, { react: { text: '📸', key: msg.key } });

            try {
                const data = await fetchWithRetry(`/api/fullss?url=${encodeURIComponent(url)}`, 2, 45000);

                await sock.sendMessage(from, {
                    image: { url: data.result.image_url },
                    caption: `*📸 ᴡᴇʙ ꜱᴄʀᴇᴇɴꜱʜᴏᴛ*\n*ᴜʀʟ:* ${data.result.target_url || url}\n\n${NORA_FOOTER}`
                }, { quoted: msg });

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch (err) {
                await sendCalmError(sock, from, msg, err, 'SS');
            }
        }
    },

    // 📜 7. LATIN
    {
        command: 'latin',
        aliases: ['latinquote', 'latinsaying'],
        category: 'tools',
        async execute(sock, msg) {
            const from = msg.key.remoteJid;
            await sock.sendMessage(from, { react: { text: '📜', key: msg.key } });

            try {
                const data = await fetchWithRetry('/api/latin', 2);
                const r = data.result;
                await sock.sendMessage(from, {
                    text:
                        `*📜 ʟᴀᴛɪɴ ᴘʜʀᴀꜱᴇ (#${r.id})*\n\n` +
                        `*“${r.latin}”*\n` +
                        `_ᴍᴇᴀɴɪɴɢ:_ ${r.meaning}\n\n${NORA_FOOTER}`
                }, { quoted: msg });

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch (err) {
                await sendCalmError(sock, from, msg, err, 'LATIN');
            }
        }
    },

    // 📦 8. APK DOWNLOADER
    {
        command: 'apk',
        aliases: ['apkdl', 'app'],
        category: 'tools',
        async execute(sock, msg, args, { reply, prefix }) {
            const from = msg.key.remoteJid;
            const query = args.join(' ').trim();

            if (!query) {
                return reply(`⚠️ *ᴘʀᴏᴠɪᴅᴇ ᴀɴ ᴀᴘᴘ ɴᴀᴍᴇ!*\n_ᴇx: ${prefix || '.'}apk whatsapp_`);
            }

            await sock.sendMessage(from, { react: { text: '📦', key: msg.key } });

            try {
                const data = await fetchWithRetry(`/api/apk?q=${encodeURIComponent(query)}`, 2, 45000);
                const r = data.result;
                if (!r?.download_link) throw new Error('empty');

                const safeName = String(r.name || query).replace(/[\\/:*?"<>|]/g, '').trim();

                await sock.sendMessage(from, {
                    document: { url: r.download_link },
                    mimetype: 'application/vnd.android.package-archive',
                    fileName: `${safeName}.apk`,
                    caption:
                        `*📦 ɴᴏʀᴀ ᴀᴘᴋ ᴅᴏᴡɴʟᴏᴀᴅᴇʀ*\n\n` +
                        `*ᴀᴘᴘ:* ${r.name || query}\n` +
                        `*ꜱɪᴢᴇ:* ${r.size || 'N/A'}\n\n${NORA_FOOTER}`
                }, { quoted: msg });

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch (err) {
                await sendCalmError(sock, from, msg, err, 'APK');
            }
        }
    },

    // 🎶 9. LYRICS
    {
        command: 'lyrics',
        aliases: ['ly', 'lyric', 'songlyrics'],
        category: 'tools',
        async execute(sock, msg, args, { reply, prefix, footerText }) {
            const from = msg.key.remoteJid;
            const query = args.join(' ').trim();
            const p = prefix || '.';

            if (!query) {
                return reply(
                    `⚠️ *ᴘʀᴏᴠɪᴅᴇ ᴀ ꜱᴏɴɢ ɴᴀᴍᴇ!*\n` +
                    `_Ex: ${p}lyrics alone pt ll_\n` +
                    `_Ex: ${p}lyrics koodappirannor_`
                );
            }

            await sock.sendMessage(from, { react: { text: '🎵', key: msg.key } });

            try {
                const data = await fetchWithRetry(`/api/lyrics?q=${encodeURIComponent(query)}`, 2);
                const res = data.result;
                if (!res?.lyrics) throw new Error('empty');

                const title = res.title || query;
                const artist = res.artist || 'Unknown Artist';
                const album = res.album ? `\n*💿 ᴀʟʙᴜᴍ:* ${res.album}` : '';
                const duration = res.duration ? `\n*⏱️ ᴅᴜʀᴀᴛɪᴏɴ:* ${res.duration}` : '';
                const lyricsText = String(res.lyrics).trim();

                const body =
                    `*🎶 ɴᴏʀᴀ ʟʏʀɪᴄꜱ*\n` +
                    `━━━━━━━━━━━━━━━━━━\n` +
                    `*🎵 ᴛɪᴛʟᴇ:* ${title}\n` +
                    `*🎤 ᴀʀᴛɪꜱᴛ:* ${artist}` +
                    `${album}${duration}\n` +
                    `━━━━━━━━━━━━━━━━━━\n\n` +
                    `${lyricsText}\n\n` +
                    (footerText || NORA_FOOTER);

                await sock.sendMessage(from, { text: body }, { quoted: msg });
                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch (err) {
                await sendCalmError(sock, from, msg, err, 'LYRICS');
            }
        }
    },

    // 🎧 10. SONG FINDER (SHAZAM — Reply Media OR Direct Catbox/Uguu URL)
    {
        command: 'find',
        aliases: ['shazam', 'whatsong', 'songfind', 'identify'],
        category: 'tools',
        async execute(sock, msg, args, { reply, prefix, footerText }) {
            const from = msg.key.remoteJid;
            const p = prefix || '.';
            const root = unwrapAll(msg.message);
            const quoted = unwrapAll(extractContextInfo(root)?.quotedMessage);

            const argUrl = extractMediaUrlFromText(args.join(' ').trim());
            const qText = quoted?.conversation || quoted?.extendedTextMessage?.text || '';
            const directUrl = argUrl || extractMediaUrlFromText(qText);

            const pickMedia = (node) => {
                if (!node) return null;
                if (node.videoMessage) return { mediaMsg: node.videoMessage, mediaType: 'video', ext: 'mp4', isVideo: true };
                if (node.ptvMessage) return { mediaMsg: node.ptvMessage, mediaType: 'video', ext: 'mp4', isVideo: true };
                if (node.audioMessage) return { mediaMsg: node.audioMessage, mediaType: 'audio', ext: node.audioMessage.ptt ? 'ogg' : 'mp3', isVideo: false };
                if (node.documentMessage) {
                    const mime = String(node.documentMessage.mimetype || '');
                    if (mime.startsWith('video/')) return { mediaMsg: node.documentMessage, mediaType: 'document', ext: 'mp4', isVideo: true };
                    if (mime.startsWith('audio/')) return { mediaMsg: node.documentMessage, mediaType: 'document', ext: 'mp3', isVideo: false };
                }
                return null;
            };

            const picked = pickMedia(quoted) || pickMedia(root);

            if (!directUrl && !picked) {
                return reply(
                    `⚠️ *ʀᴇᴘʟʏ ᴛᴏ ᴀ ᴠɪᴅᴇᴏ, ᴀᴜᴅɪᴏ, ᴠᴏɪᴄᴇ ɴᴏᴛᴇ, ᴏʀ ɢɪᴠᴇ ᴀ ʟɪɴᴋ!*\n` +
                    `_ᴇx: ʀᴇᴘʟʏ ᴛᴏ ᴀ ʀᴇᴇʟ/ꜱᴏɴɢ ᴡɪᴛʜ \`${p}find\`_\n` +
                    `_ᴅɪʀᴇᴄᴛ: \`${p}find https://files.catbox.moe/xxx.mp3\`_`
                );
            }

            await sock.sendMessage(from, { react: { text: '🎧', key: msg.key } });

            let tempRaw = null;
            let tempMp3 = null;
            let usedHost = '';

            try {
                let targetAudioUrl = directUrl;
                usedHost = directUrl ? 'DirectLink' : '';

                if (!targetAudioUrl && picked) {
                    tempRaw = await downloadToTemp(picked.mediaMsg, picked.mediaType, picked.ext, MAX_FIND_RAW_BYTES);
                    let uploadPath = tempRaw;

                    try {
                        tempMp3 = await convertToMp3Temp(tempRaw, 'standard');
                        uploadPath = tempMp3;
                    } catch {
                        if (picked.isVideo) throw new Error('conv_failed');
                    }

                    const uploaded = await uploadShazamMp3(tempRaw, uploadPath);
                    targetAudioUrl = uploaded.url;
                    usedHost = uploaded.host;
                }

                const data = await fetchWithRetry(`/api/shazam?url=${encodeURIComponent(targetAudioUrl)}`, 2, 45000);
                const r = data.result;
                if (!r?.title) throw new Error('empty');

                const genres = Array.isArray(r.genres) && r.genres.length ? r.genres.join(', ') : null;
                const infoLines = [
                    `*🎵 ᴛɪᴛʟᴇ:* ${r.title}`,
                    r.artist ? `*🎤 ᴀʀᴛɪꜱᴛ:* ${r.artist}` : null,
                    r.album ? `*💿 ᴀʟʙᴜᴍ:* ${r.album}` : null,
                    r.duration ? `*⏱️ ᴅᴜʀᴀᴛɪᴏɴ:* ${r.duration}` : null,
                    r.release_date ? `*📅 ʀᴇʟᴇᴀꜱᴇᴅ:* ${r.release_date}` : null,
                    r.label ? `*🏷️ ʟᴀʙᴇʟ:* ${r.label}` : null,
                    genres ? `*🎼 ɢᴇɴʀᴇ:* ${genres}` : null
                ].filter(Boolean).join('\n');

                const caption =
                    `*🎧 ɴᴏʀᴀ ꜱᴏɴɢ ꜰɪɴᴅᴇʀ*\n` +
                    `━━━━━━━━━━━━━━━━━━\n` +
                    `${infoLines}\n` +
                    `━━━━━━━━━━━━━━━━━━\n` +
                    `_💡 Tip: Type \`${p}lyrics ${r.title}\` for lyrics!_\n\n` +
                    (footerText || NORA_FOOTER);

                await sock.sendMessage(from, { text: caption }, { quoted: msg });
                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch (err) {
                await sendCalmError(sock, from, msg, err, 'FIND', usedHost);
            } finally {
                await cleanup(tempRaw, tempMp3);
            }
        }
    },

    // 🔔 11. RINGTONE SEARCH (with Number Reply Handler)
    {
        command: 'ringtone',
        aliases: ['rt', 'ring'],
        category: 'tools',
        async before(sock, msg) {
            if (!pendingRingtoneMenus.size) return false;
            const root = unwrapAll(msg.message);
            const ext = root?.extendedTextMessage;
            const stanzaId = ext?.contextInfo?.stanzaId;
            if (!stanzaId || !pendingRingtoneMenus.has(stanzaId)) return false;

            const menu = pendingRingtoneMenus.get(stanzaId);
            if (menu.from !== msg.key.remoteJid) return false;

            const body = (ext?.text || '').trim();
            if (!/^\d+$/.test(body)) return false;

            const idx = parseInt(body, 10) - 1;
            if (idx < 0 || idx >= menu.items.length) return false;

            const picked = menu.items[idx];
            await sock.sendMessage(menu.from, { react: { text: '🔔', key: msg.key } });

            try {
                const safeTitle = String(picked.title || 'Ringtone').replace(/[\\/:*?"<>|]/g, '').trim();
                await sock.sendMessage(menu.from, {
                    audio: { url: picked.audio },
                    mimetype: 'audio/mpeg',
                    ptt: false,
                    fileName: `${safeTitle}.mp3`
                }, { quoted: msg });

                await sock.sendMessage(menu.from, { react: { text: '✅', key: msg.key } });
            } catch (err) {
                await sendCalmError(sock, menu.from, msg, err, 'RINGTONE');
            }
            return true;
        },
        async execute(sock, msg, args, { reply, prefix, footerText }) {
            const from = msg.key.remoteJid;
            const query = args.join(' ').trim();

            if (!query) {
                return reply(`⚠️ *ᴘʀᴏᴠɪᴅᴇ ᴀ ʀɪɴɢᴛᴏɴᴇ ɴᴀᴍᴇ!*\n_ᴇx: ${prefix || '.'}ringtone iPhone_`);
            }

            await sock.sendMessage(from, { react: { text: '🔔', key: msg.key } });

            try {
                const data = await fetchWithRetry(
                    `/api/ringtone?text=${encodeURIComponent(query)}&limit=15`,
                    2
                );
                const items = Array.isArray(data.result) ? data.result.filter((r) => r?.audio) : [];
                if (!items.length) throw new Error('empty');

                const lines = items.map((r, i) => `*${i + 1}.* ${r.title || 'Ringtone'}`).join('\n');
                const menuText =
                    `╭━━〔 *🔔 ɴᴏʀᴀ ʀɪɴɢᴛᴏɴᴇꜱ* 〕━━╮\n` +
                    `┃ *ǫᴜᴇʀʏ:* ${query}\n` +
                    `╰━━━━━━━━━━━━━━━━━━━━╯\n\n` +
                    `${lines}\n\n` +
                    `👉 _Reply with a number (1-${items.length}) to download!_\n` +
                    `${(footerText || NORA_FOOTER).trim()}`;

                const sent = await sock.sendMessage(from, { text: menuText }, { quoted: msg });
                if (sent?.key?.id) {
                    savePending(pendingRingtoneMenus, sent.key.id, { from, items });
                }

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch (err) {
                await sendCalmError(sock, from, msg, err, 'RINGTONE');
            }
        }
    },

    // ✨ 12. FANCY TEXT / FONT (Reply with number -> sends ONLY that font)
    {
        command: 'font',
        aliases: ['fancy', 'fancytext', 'style', 'fonts'],
        category: 'tools',
        async before(sock, msg) {
            if (!pendingFontMenus.size) return false;
            const root = unwrapAll(msg.message);
            const ext = root?.extendedTextMessage;
            const stanzaId = ext?.contextInfo?.stanzaId;
            if (!stanzaId || !pendingFontMenus.has(stanzaId)) return false;

            const menu = pendingFontMenus.get(stanzaId);
            if (menu.from !== msg.key.remoteJid) return false;

            const body = (ext?.text || '').trim();
            if (!/^\d+$/.test(body)) return false;

            const idx = parseInt(body, 10) - 1;
            if (idx < 0 || idx >= menu.styles.length) return false;

            const picked = menu.styles[idx];
            await sock.sendMessage(menu.from, { text: picked.styled_text }, { quoted: msg });
            return true;
        },
        async execute(sock, msg, args, { reply, prefix, footerText }) {
            const from = msg.key.remoteJid;
            let text = args.join(' ').trim();

            if (!text) {
                const root = unwrapAll(msg.message);
                const q = unwrapAll(extractContextInfo(root)?.quotedMessage);
                text = (q?.conversation || q?.extendedTextMessage?.text || '').trim();
            }

            if (!text) {
                return reply(`⚠️ *ᴘʀᴏᴠɪᴅᴇ ᴛᴇxᴛ ᴛᴏ ꜱᴛʏʟᴇ!*\n_ᴇx: ${prefix || '.'}font madhav_`);
            }

            await sock.sendMessage(from, { react: { text: '✨', key: msg.key } });

            try {
                const data = await fetchWithRetry(
                    `/api/fancytext?text=${encodeURIComponent(text)}`,
                    2
                );
                const styles = Array.isArray(data.styles) ? data.styles.filter((s) => s?.styled_text) : [];
                if (!styles.length) throw new Error('empty');

                const lines = styles.map((s, i) => `*${i + 1}.* ${s.styled_text}`).join('\n');
                const menuText =
                    `╭━━〔 *✨ ɴᴏʀᴀ ꜰᴀɴᴄʏ ꜰᴏɴᴛꜱ* 〕━━╮\n` +
                    `┃ *ᴛᴇxᴛ:* ${text}\n` +
                    `╰━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
                    `${lines}\n\n` +
                    `👉 _Reply with a number (1-${styles.length}) to get that font only!_\n` +
                    `${(footerText || NORA_FOOTER).trim()}`;

                const sent = await sock.sendMessage(from, { text: menuText }, { quoted: msg });
                if (sent?.key?.id) {
                    savePending(pendingFontMenus, sent.key.id, { from, styles });
                }

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch (err) {
                await sendCalmError(sock, from, msg, err, 'FONT');
            }
        }
    }
];
