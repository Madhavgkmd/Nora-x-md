// File: plugins/utility/rembg.js
const axios = require('axios');
const https = require('https');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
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
const NORA_FOOTER = '\n\n_ᴘᴏᴡᴇʀᴇᴅ ʙʏ ɴᴏʀᴀ_';
const CALM_ERROR = '⚠️ Something went wrong. Please try again in a moment.';
const MAX_RETRIES = 2;
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;  // 10 MB (256 MiB RAM safe)
const MAX_UPSCALE_BYTES = 12 * 1024 * 1024; // 12 MB

// Force IPv4 to avoid broken IPv6 routing inside Docker/Spaceify containers
const ipv4Agent = new https.Agent({ family: 4, keepAlive: false });

// Skip a Render relay for 10 min only if endpoint returns 404/405 (never on 413)
const relayUnavailableUntil = new Map();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const OCR_LANGS = {
    eng: 'English',
    mal: 'Malayalam',
    'eng+mal': 'English + Malayalam',
    hin: 'Hindi',
    'eng+hin': 'English + Hindi',
    tam: 'Tamil',
    tel: 'Telugu',
    kan: 'Kannada',
    ben: 'Bengali',
    urd: 'Urdu',
    ara: 'Arabic',
    jpn: 'Japanese',
    kor: 'Korean',
    spa: 'Spanish',
    fre: 'French',
    ger: 'German',
    rus: 'Russian'
};

const OCR_ALIASES = {
    en: 'eng', english: 'eng',
    ml: 'mal', malayalam: 'mal',
    'en+ml': 'eng+mal', 'ml+en': 'eng+mal', 'mal+eng': 'eng+mal',
    hi: 'hin', hindi: 'hin',
    'en+hi': 'eng+hin', 'hi+en': 'eng+hin', 'hin+eng': 'eng+hin',
    ta: 'tam', tamil: 'tam',
    te: 'tel', telugu: 'tel',
    kn: 'kan', kannada: 'kan',
    bn: 'ben', bengali: 'ben',
    ur: 'urd', urdu: 'urd',
    ar: 'ara', arabic: 'ara',
    ja: 'jpn', japanese: 'jpn',
    ko: 'kor', korean: 'kor',
    es: 'spa', spanish: 'spa',
    fr: 'fre', french: 'fre',
    de: 'ger', german: 'ger',
    ru: 'rus', russian: 'rus'
};

function resolveOcrLang(input) {
    if (!input) return null;
    const key = String(input).toLowerCase().trim();
    if (OCR_LANGS[key]) return key;
    if (OCR_ALIASES[key]) return OCR_ALIASES[key];
    return null;
}

function unwrapMsg(m) {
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
        root?.documentMessage?.contextInfo ||
        {}
    );
}

// ==========================================
// 🔗 DIRECT LINK PARSER (Catbox / Uguu / Direct URLs)
// ==========================================
function cleanExtractedUrl(raw) {
    let url = String(raw || '').trim();
    url = url.replace(/^[<("'`\[]+/, '').replace(/[>)"'`\],;:.!?]+$/, '');
    if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
    return url;
}

function normalizeImageUrl(rawUrl) {
    const cleaned = cleanExtractedUrl(rawUrl);
    try {
        const parsed = new URL(cleaned);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
        const host = parsed.hostname.toLowerCase();

        if ((host === 'tmpfiles.org' || host === 'www.tmpfiles.org') && !parsed.pathname.startsWith('/dl/')) {
            return `https://tmpfiles.org/dl${parsed.pathname}`;
        }
        const gdFile = cleaned.match(/drive\.google\.com\/file\/d\/([a-zA-Z0-9_-]+)/i);
        if (gdFile) return `https://drive.google.com/uc?export=download&id=${gdFile[1]}`;
        const gdOpen = cleaned.match(/drive\.google\.com\/(?:open|uc)\?[^#]*\bid=([a-zA-Z0-9_-]+)/i);
        if (gdOpen) return `https://drive.google.com/uc?export=download&id=${gdOpen[1]}`;
        if (host === 'dropbox.com' || host === 'www.dropbox.com') {
            parsed.searchParams.set('dl', '1');
            return parsed.toString();
        }
        const ghBlob = cleaned.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/(.+)$/i);
        if (ghBlob) return `https://raw.githubusercontent.com/${ghBlob[1]}/${ghBlob[2]}/${ghBlob[3]}`;

        return parsed.toString();
    } catch {
        return null;
    }
}

function extractImageUrlFromText(text) {
    const s = String(text || '');
    if (!s) return null;

    const fullMatch = s.match(/https?:\/\/[^\s<>'"]+/i);
    if (fullMatch) return normalizeImageUrl(fullMatch[0]);

    const bareMatch = s.match(/\b(?:(?:files|litter)\.catbox\.moe|[a-z0-9-]+\.uguu\.se|i\.ibb\.co|tmpfiles\.org)\/[^\s<>'"]+/i);
    if (bareMatch) return normalizeImageUrl(bareMatch[0]);

    return null;
}

function sanitizeFileName(rawName, fallback = 'media.jpg') {
    const base = path.basename(String(rawName || fallback)).replace(/["\r\n]/g, '_').trim();
    return base || fallback;
}

function toJpgFileName(fileName) {
    const base = sanitizeFileName(fileName, `nora_${Date.now()}.jpg`);
    return base.replace(/\.[^.]+$/, '') + '.jpg';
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

// ==========================================
// 🗜️ IMAGE COMPRESSOR (Used ONLY on HTTP 413)
// ==========================================
async function compressImageWithFfmpeg(inputBuffer, maxWidth = 1280, quality = 5) {
    if (!FFMPEG_BIN) return null;
    const id = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const inPath = path.join(os.tmpdir(), `nora_img_in_${id}.bin`);
    const outPath = path.join(os.tmpdir(), `nora_img_out_${id}.jpg`);

    try {
        await fsp.writeFile(inPath, inputBuffer);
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
        const compressed = await fsp.readFile(outPath);
        return compressed && compressed.length > 0 ? compressed : null;
    } catch (err) {
        console.error('[UPLOAD] ffmpeg compress skipped:', err?.message || err);
        return null;
    } finally {
        await fsp.unlink(inPath).catch(() => {});
        await fsp.unlink(outPath).catch(() => {});
    }
}

// ==========================================
// 📤 MULTIPART BUILDER (Zero Extra Deps + Exact Content-Length)
// ==========================================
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
            `--${boundary}\r\nContent-Disposition: form-data; name="${name}"; filename="${fileName}"\r\nContent-Type: ${contentType || 'image/jpeg'}\r\n\r\n`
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
        const finalUrl = normalizeImageUrl(rawUrl.trim()) || rawUrl.trim();
        const host = data?.result?.host || data?.host || detectHostFromUrl(finalUrl);
        return { url: finalUrl, host: `Render(${host})` };
    }
    throw new Error(data?.error || 'No URL in Render upload response');
}

// Primary: Nora API -> Secondary: Kira API (/api/upload Raw Binary, fallback Base64 JSON on 400/415, ffmpeg compress on 413)
async function uploadToRenderRelay(buffer, fileName, mimeType = 'image/jpeg') {
    const cleanMime = String(mimeType || 'image/jpeg').split(';')[0].trim().toLowerCase() || 'image/jpeg';
    const plans = [
        { label: 'orig', maxWidth: 0, quality: 0 },
        { label: '1280px', maxWidth: 1280, quality: 5 },
        { label: '800px', maxWidth: 800, quality: 10 },
        { label: '560px', maxWidth: 560, quality: 14 }
    ];

    for (const uploadUrl of UPLOAD_API_URLS) {
        if (!uploadUrl || Date.now() < (relayUnavailableUntil.get(uploadUrl) || 0)) continue;

        let switchHost = false;
        for (let pIdx = 0; pIdx < plans.length && !switchHost; pIdx++) {
            const plan = plans[pIdx];
            let payloadBuf = buffer;
            let payloadName = sanitizeFileName(fileName, `nora_${Date.now()}.jpg`);
            let payloadMime = cleanMime;

            if (plan.maxWidth > 0) {
                const compressed = await compressImageWithFfmpeg(buffer, plan.maxWidth, plan.quality);
                if (!compressed || compressed.length >= buffer.length) continue;
                payloadBuf = compressed;
                payloadName = toJpgFileName(payloadName);
                payloadMime = 'image/jpeg';
                console.log(`[UPLOAD] RenderAPI retrying compressed (${plan.label}, ${(payloadBuf.length / 1024).toFixed(0)} KB)...`);
            }

            const rawEndpoint = `${uploadUrl}?filename=${encodeURIComponent(payloadName)}`;

            for (let attempt = 1; attempt <= 2; attempt++) {
                try {
                    const { data } = await axios.post(rawEndpoint, payloadBuf, {
                        timeout: 35000,
                        maxBodyLength: 20 * 1024 * 1024,
                        maxContentLength: 5 * 1024 * 1024,
                        httpsAgent: ipv4Agent,
                        transformRequest: [(d) => d],
                        headers: {
                            'Content-Type': payloadMime,
                            'Content-Length': payloadBuf.length,
                            'User-Agent': 'Mozilla/5.0'
                        }
                    });
                    return parseRenderUploadResponse(data);
                } catch (err) {
                    const status = err?.response?.status;
                    logUploadFail(`RenderRaw(${plan.label})#${attempt}`, err);

                    if (status === 404 || status === 405) {
                        relayUnavailableUntil.set(uploadUrl, Date.now() + 10 * 60 * 1000);
                        switchHost = true;
                        break;
                    }
                    if (status === 413) {
                        break;
                    }
                    if (status === 400 || status === 415) {
                        try {
                            const { data } = await axios.post(
                                uploadUrl,
                                {
                                    base64: payloadBuf.toString('base64'),
                                    filename: payloadName,
                                    mime: payloadMime
                                },
                                {
                                    timeout: 35000,
                                    maxBodyLength: 20 * 1024 * 1024,
                                    maxContentLength: 5 * 1024 * 1024,
                                    httpsAgent: ipv4Agent,
                                    headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0' }
                                }
                            );
                            return parseRenderUploadResponse(data);
                        } catch (err2) {
                            logUploadFail(`RenderJSON(${plan.label})`, err2);
                            if (err2?.response?.status === 413) break;
                            switchHost = true;
                            break;
                        }
                    }
                    const retryable = !status || status === 502 || status === 503 || status === 504;
                    if (attempt === 1 && retryable) {
                        await sleep(1500);
                        continue;
                    }
                    switchHost = true;
                    break;
                }
            }
        }
    }

    return null;
}

// Uploader Order: Nora/Kira RenderAPI -> Catbox -> Uguu -> Tmpfiles -> Litterbox -> ImgBB (IPv4)
async function uploadBufferMultiHost(buffer, fileName = `nora_${Date.now()}.jpg`, mimeType = 'image/jpeg') {
    const safeName = sanitizeFileName(fileName, `nora_${Date.now()}.jpg`);

    // 1. Primary: Render Relay (Nora -> Kira)
    const relayRes = await uploadToRenderRelay(buffer, safeName, mimeType);
    if (relayRes?.url) return relayRes;

    // 2. Fallback: Catbox (Permanent)
    try {
        const mp = buildMultipart(
            [{ name: 'reqtype', value: 'fileupload' }],
            [{ name: 'fileToUpload', fileName: safeName, contentType: mimeType, buffer }]
        );
        const res = await axios.post('https://catbox.moe/user/api.php', mp.body, {
            headers: mp.headers,
            timeout: 20000,
            maxBodyLength: 16 * 1024 * 1024,
            httpsAgent: ipv4Agent,
            responseType: 'text',
            transformResponse: [(d) => d]
        });
        const text = String(res.data || '').trim();
        if (text.startsWith('http')) return { url: text, host: 'Catbox' };
        throw new Error(`Unexpected response: ${text.slice(0, 60)}`);
    } catch (err) {
        logUploadFail('Catbox', err);
    }

    // 3. Fallback: Uguu
    try {
        const mp = buildMultipart(
            [],
            [{ name: 'files[]', fileName: safeName, contentType: mimeType, buffer }]
        );
        const res = await axios.post('https://uguu.se/upload', mp.body, {
            headers: mp.headers,
            timeout: 20000,
            maxBodyLength: 16 * 1024 * 1024,
            httpsAgent: ipv4Agent
        });
        const url = res.data?.files?.[0]?.url;
        if (res.data?.success && typeof url === 'string' && url.startsWith('http')) {
            return { url, host: 'Uguu' };
        }
        throw new Error('No URL in Uguu response');
    } catch (err) {
        logUploadFail('Uguu', err);
    }

    // 4. Fallback: Tmpfiles (Direct /dl/ Link)
    try {
        const mp = buildMultipart(
            [],
            [{ name: 'file', fileName: safeName, contentType: mimeType, buffer }]
        );
        const res = await axios.post('https://tmpfiles.org/api/v1/upload', mp.body, {
            headers: mp.headers,
            timeout: 20000,
            maxBodyLength: 16 * 1024 * 1024,
            httpsAgent: ipv4Agent
        });
        if (res.data?.data?.url) {
            const directUrl = normalizeImageUrl(res.data.data.url);
            if (directUrl) return { url: directUrl, host: 'Tmpfiles' };
        }
    } catch (err) {
        logUploadFail('Tmpfiles', err);
    }

    // 5. Fallback: Litterbox (72h)
    try {
        const mp = buildMultipart(
            [{ name: 'reqtype', value: 'fileupload' }, { name: 'time', value: '72h' }],
            [{ name: 'fileToUpload', fileName: safeName, contentType: mimeType, buffer }]
        );
        const res = await axios.post('https://litterbox.catbox.moe/resources/internals/api.php', mp.body, {
            headers: mp.headers,
            timeout: 20000,
            maxBodyLength: 16 * 1024 * 1024,
            httpsAgent: ipv4Agent,
            responseType: 'text',
            transformResponse: [(d) => d]
        });
        const text = String(res.data || '').trim();
        if (text.startsWith('http')) return { url: text, host: 'Litterbox' };
    } catch (err) {
        logUploadFail('Litterbox', err);
    }

    // 6. Fallback: ImgBB (requires IMGBB_API_KEY)
    if (IMGBB_KEY) {
        try {
            const mp = buildMultipart([{ name: 'image', value: buffer.toString('base64') }], []);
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

async function getImageUrlOrUpload(msg, rawArgsText = '') {
    // 1. Direct link in command args (Catbox / Uguu / any http(s) URL)
    const directUrl = extractImageUrlFromText(rawArgsText);
    if (directUrl) return { url: directUrl, host: 'DirectLink' };

    const selfMsg = unwrapMsg(msg.message);
    const selfCtx = extractContextInfo(selfMsg);
    const quoted = unwrapMsg(selfCtx?.quotedMessage);

    // 2. Direct link inside replied text message
    const qText = quoted?.conversation || quoted?.extendedTextMessage?.text || '';
    const qUrl = extractImageUrlFromText(qText);
    if (qUrl) return { url: qUrl, host: 'DirectLink' };

    // 3. Replied or attached image / image-document -> upload
    let mediaNode = null;
    let mediaType = 'image';

    if (quoted?.imageMessage) {
        mediaNode = quoted.imageMessage;
        mediaType = 'image';
    } else if (selfMsg?.imageMessage) {
        mediaNode = selfMsg.imageMessage;
        mediaType = 'image';
    } else if (quoted?.documentMessage && String(quoted.documentMessage.mimetype || '').startsWith('image/')) {
        mediaNode = quoted.documentMessage;
        mediaType = 'document';
    } else if (selfMsg?.documentMessage && String(selfMsg.documentMessage.mimetype || '').startsWith('image/')) {
        mediaNode = selfMsg.documentMessage;
        mediaType = 'document';
    }

    if (mediaNode) {
        const declared = Number(mediaNode.fileLength || 0);
        if (declared > MAX_UPLOAD_BYTES) {
            throw new Error(`image_too_large:${(declared / 1024 / 1024).toFixed(1)}`);
        }

        const stream = await downloadContentFromMessage(mediaNode, mediaType);
        const chunks = [];
        let total = 0;
        for await (const chunk of stream) {
            total += chunk.length;
            if (total > MAX_UPLOAD_BYTES) {
                if (typeof stream?.destroy === 'function') stream.destroy();
                throw new Error(`image_too_large:${(total / 1024 / 1024).toFixed(1)}`);
            }
            chunks.push(chunk);
        }
        const buffer = Buffer.concat(chunks, total);
        const mime = String(mediaNode.mimetype || 'image/jpeg').split(';')[0].trim().toLowerCase();
        const ext = mime.includes('png') ? 'png' : (mime.includes('webp') ? 'webp' : 'jpg');
        return await uploadBufferMultiHost(buffer, `nora_${Date.now()}.${ext}`, mime);
    }

    return null;
}

async function fetchWithRetry(apiPath, timeout = 45000, retries = MAX_RETRIES) {
    let lastErr = null;
    for (const base of API_BASES) {
        for (let i = 1; i <= retries; i++) {
            try {
                const { data } = await axios.get(`${base}${apiPath}`, { timeout, httpsAgent: ipv4Agent });
                if (data && data.status && data.result) return data;
                throw new Error(data?.error || 'empty');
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

async function sendCalmError(sock, from, msg, err = null, label = 'UTIL', usedHost = '') {
    if (err) {
        const status = err?.response?.status;
        const hostTag = usedHost ? ` host=${usedHost}` : '';
        console.error(`❌ [${label}]${hostTag}`, status ? `HTTP ${status}` : '', err?.message || err);
    }
    try {
        await sock.sendMessage(from, { react: { text: '❌', key: msg.key } });
        let text = CALM_ERROR;
        if (err?.message === 'upload_failed') {
            text = '⚠️ *Image upload failed right now.* Pass a direct Catbox/Uguu link (e.g. `.ocr https://files.catbox.moe/xxx.jpg`).';
        } else if (String(err?.message || '').startsWith('image_too_large:')) {
            const mb = String(err.message).split(':')[1];
            text = `⚠️ *Image is too large (${mb} MB).* Max allowed is 10 MB.`;
        }
        await sock.sendMessage(from, { text }, { quoted: msg });
    } catch {}
}

module.exports = [
    // 1. REMOVEBG (Reply Image OR Direct Catbox/Uguu Link)
    {
        command: 'removebg',
        aliases: ['rbg', 'rmbg', 'nobg'],
        category: 'utility',
        async execute(sock, msg, args, { reply, footerText, prefix }) {
            const from = msg.key.remoteJid;
            const p = prefix || '.';
            await sock.sendMessage(from, { react: { text: '🔍', key: msg.key } });

            let usedHost = '';
            try {
                const imgInfo = await getImageUrlOrUpload(msg, args.join(' ').trim());
                if (!imgInfo?.url) {
                    await sock.sendMessage(from, { react: { text: '⚠️', key: msg.key } });
                    return reply(
                        `⚠️ *Reply to an image or pass a direct link!*\n` +
                        `_Ex: \`${p}removebg https://files.catbox.moe/xxx.jpg\`_`
                    );
                }
                usedHost = imgInfo.host;

                const data = await fetchWithRetry(
                    `/api/removebg?url=${encodeURIComponent(imgInfo.url)}`,
                    45000
                );
                const outRaw = data.result?.removed_bg;
                if (!outRaw) throw new Error('empty');

                const caption = `*◈ ɴᴏʀᴀ ʀᴇᴍᴏᴠᴇ-ʙɢ*\n*⚡ ʙᴀᴄᴋɢʀᴏᴜɴᴅ ʀᴇᴍᴏᴠᴇᴅ ✓*` + (footerText || NORA_FOOTER);

                if (/^https?:\/\//i.test(outRaw)) {
                    await sock.sendMessage(from, { image: { url: outRaw }, caption }, { quoted: msg });
                } else {
                    const base64Data = outRaw.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '');
                    const imageBuffer = Buffer.from(base64Data, 'base64');
                    await sock.sendMessage(from, { image: imageBuffer, caption }, { quoted: msg });
                }

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch (err) {
                await sendCalmError(sock, from, msg, err, 'REMOVEBG', usedHost);
            }
        }
    },

    // 2. OCR (Reply Image OR Direct Link + Parallel Confidence Pick + 17 Languages)
    {
        command: 'ocr',
        aliases: ['img2text', 'readimg'],
        category: 'utility',
        async execute(sock, msg, args, { reply, footerText, prefix }) {
            const from = msg.key.remoteJid;
            const p = prefix || '.';
            const rawText = args.join(' ').trim();

            if (args[0] && ['list', 'langs', 'lang'].includes(args[0].toLowerCase())) {
                const lines = Object.entries(OCR_LANGS)
                    .map(([code, name]) => `┃ ◈ \`${code}\` — ${name}`)
                    .join('\n');
                return reply(
                    `╭━━〔 *🔤 ᴏᴄʀ ʟᴀɴɢᴜᴀɢᴇꜱ (17)* 〕━━╮\n` +
                    `${lines}\n` +
                    `╰━━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
                    `_Auto: Reply to photo with \`${p}ocr\`_\n` +
                    `_Direct link: \`${p}ocr https://files.catbox.moe/xxx.jpg [lang]\`_\n` +
                    `_Manual: \`${p}ocr mal\` or \`${p}ocr eng+mal\``
                );
            }

            await sock.sendMessage(from, { react: { text: '🔍', key: msg.key } });

            let usedHost = '';
            try {
                const imgInfo = await getImageUrlOrUpload(msg, rawText);
                if (!imgInfo?.url) {
                    await sock.sendMessage(from, { react: { text: '⚠️', key: msg.key } });
                    return reply(
                        `⚠️ *Reply to an image or pass a direct link!*\n` +
                        `_Direct: \`${p}ocr https://files.catbox.moe/xxx.jpg mal\`_\n` +
                        `_Languages: \`${p}ocr list\`_`
                    );
                }
                usedHost = imgInfo.host;

                let manualLang = null;
                for (const token of args) {
                    if (/^https?:/i.test(token) || extractImageUrlFromText(token)) continue;
                    const resolved = resolveOcrLang(token);
                    if (resolved) {
                        manualLang = resolved;
                        break;
                    }
                }

                let bestData = null;
                let finalLang = manualLang || 'eng';

                if (manualLang) {
                    bestData = await fetchWithRetry(
                        `/api/ocr?url=${encodeURIComponent(imgInfo.url)}&lang=${encodeURIComponent(manualLang)}`,
                        60000
                    );
                } else {
                    const parallelLangs = ['eng', 'eng+mal', 'eng+hin'];
                    const settled = await Promise.allSettled(
                        parallelLangs.map(async (lang) => {
                            const res = await fetchWithRetry(
                                `/api/ocr?url=${encodeURIComponent(imgInfo.url)}&lang=${encodeURIComponent(lang)}`,
                                60000,
                                2
                            );
                            return { lang, data: res };
                        })
                    );

                    let bestConf = -1;
                    let firstErr = '';
                    for (const item of settled) {
                        if (item.status !== 'fulfilled') {
                            if (!firstErr) firstErr = item.reason?.response?.status ? `HTTP ${item.reason.response.status}` : (item.reason?.message || 'failed');
                            continue;
                        }
                        const { lang, data } = item.value;
                        const text = String(data?.result?.text || '').trim();
                        if (!text) continue;
                        const conf = Number(data?.result?.confidence ?? 0);
                        if (conf > bestConf) {
                            bestConf = conf;
                            bestData = data;
                            finalLang = lang;
                        }
                    }

                    if (!bestData && firstErr) {
                        throw new Error(`ocr_failed (${firstErr})`);
                    }
                }

                if (!bestData?.result?.text?.trim()) throw new Error('empty');

                const langLabel = OCR_LANGS[finalLang] || bestData.result.language || finalLang;
                const out =
                    `*◈ ɴᴏʀᴀ ᴏᴄʀ*\n` +
                    `*ʟᴀɴɢ:* ${langLabel}${!manualLang ? ' (Auto)' : ''} • *ᴄᴏɴꜰɪᴅᴇɴᴄᴇ:* ${bestData.result.confidence ?? 'N/A'}%\n\n` +
                    `${bestData.result.text.trim()}` +
                    (footerText || NORA_FOOTER);

                await sock.sendMessage(from, { text: out }, { quoted: msg });
                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch (err) {
                await sendCalmError(sock, from, msg, err, 'OCR', usedHost);
            }
        }
    },

    // 3. UPSCALE (Reply Image OR Direct Catbox/Uguu Link)
    {
        command: 'upscale',
        aliases: ['hd', 'enhance', 'remini'],
        category: 'utility',
        async execute(sock, msg, args, { reply, footerText, prefix }) {
            const from = msg.key.remoteJid;
            const p = prefix || '.';
            await sock.sendMessage(from, { react: { text: '✨', key: msg.key } });

            let usedHost = '';
            try {
                const imgInfo = await getImageUrlOrUpload(msg, args.join(' ').trim());
                if (!imgInfo?.url) {
                    await sock.sendMessage(from, { react: { text: '⚠️', key: msg.key } });
                    return reply(
                        `⚠️ *Reply to an image or pass a direct link!*\n` +
                        `_Ex: \`${p}upscale https://files.catbox.moe/xxx.jpg\`_`
                    );
                }
                usedHost = imgInfo.host;

                const data = await fetchWithRetry(
                    `/api/upscale?url=${encodeURIComponent(imgInfo.url)}`,
                    90000
                );
                const res = data.result;
                if (!res?.upscaled) throw new Error('empty');

                const caption =
                    `*◈ ɴᴏʀᴀ ʜᴅ ᴜᴘꜱᴄᴀʟᴇ*\n` +
                    `*⚡ ꜱᴄᴀʟᴇ:* ${res.scale || 2}x • *⏱️ ᴛɪᴍᴇ:* ${res.time_taken || 'N/A'}` +
                    (footerText || NORA_FOOTER);

                if (/^data:image\//i.test(res.upscaled)) {
                    const b64 = res.upscaled.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '');
                    await sock.sendMessage(from, { image: Buffer.from(b64, 'base64'), caption }, { quoted: msg });
                } else {
                    try {
                        const imgRes = await axios.get(res.upscaled, {
                            responseType: 'arraybuffer',
                            timeout: 30000,
                            maxContentLength: MAX_UPSCALE_BYTES,
                            httpsAgent: ipv4Agent,
                            headers: { 'User-Agent': 'Mozilla/5.0' }
                        });
                        await sock.sendMessage(from, { image: Buffer.from(imgRes.data), caption }, { quoted: msg });
                    } catch {
                        await sock.sendMessage(from, { image: { url: res.upscaled }, caption }, { quoted: msg });
                    }
                }

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch (err) {
                await sendCalmError(sock, from, msg, err, 'UPSCALE', usedHost);
            }
        }
    },

    // 4. WEATHER
    {
        command: 'weather',
        aliases: ['wthr', 'forecast'],
        category: 'utility',
        async execute(sock, msg, args, { reply, footerText, prefix }) {
            const from = msg.key.remoteJid;
            const city = args.join(' ').trim();
            if (!city) {
                return reply(`⚠️ *Provide a city name!*\n_Ex: ${prefix || '.'}weather kollam_`);
            }

            await sock.sendMessage(from, { react: { text: '🌤️', key: msg.key } });

            try {
                const data = await fetchWithRetry(
                    `/api/weather?city=${encodeURIComponent(city)}&days=7`,
                    30000
                );
                if (!data.result?.current) throw new Error('empty');

                const { location: loc, current: cur, forecast = [] } = data.result;
                let text =
                    `*🌤️ ᴡᴇᴀᴛʜᴇʀ — ${loc.name}, ${loc.region || loc.country}*\n\n` +
                    `*ᴄᴏɴᴅɪᴛɪᴏɴ:* ${cur.condition}\n` +
                    `*ᴛᴇᴍᴘ:* ${cur.temp_c}°C (Feels like ${cur.feels_like_c}°C)\n` +
                    `*ʜᴜᴍɪᴅɪᴛʏ:* ${cur.humidity_percent}%\n` +
                    `*ᴡɪɴᴅ:* ${cur.wind_kmh} km/h\n` +
                    `*ᴘʀᴇꜱꜱᴜʀᴇ:* ${cur.pressure_hpa} hPa\n`;

                if (forecast.length) {
                    text += `\n*📅 ꜰᴏʀᴇᴄᴀꜱᴛ:*\n`;
                    forecast.slice(0, 5).forEach((f) => {
                        text += `• *${f.date}:* ${f.condition.trim()} (${f.min_temp_c}°C - ${f.max_temp_c}°C)\n`;
                    });
                }

                await sock.sendMessage(from, { text: text.trim() + (footerText || NORA_FOOTER) }, { quoted: msg });
                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch (err) {
                await sendCalmError(sock, from, msg, err, 'WEATHER');
            }
        }
    }
];
