const axios = require('axios');
const https = require('https');
const fs = require('fs-extra');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { downloadContentFromMessage, jidNormalizedUser } = require('@whiskeysockets/baileys');
const { getSection, saveSection, onSync } = require('../../lib/dbSync');
const config = require('../../config');

// Debug logs venamenkil true aakkuka
const DEBUG_LOG = false;

function dlog(tag, ...args) {
    if (!DEBUG_LOG) return;
    const t = new Date().toLocaleTimeString('en-IN', { hour12: false });
    console.log(`[${t}] [MENTION:${tag}]`, ...args);
}

function derr(tag, err) {
    const t = new Date().toLocaleTimeString('en-IN', { hour12: false });
    const status = err?.response?.status ? ` (HTTP ${err.response.status})` : '';
    const extra = err?.stderr ? `\n   stderr: ${String(err.stderr).slice(0, 300)}` : '';
    console.error(`[${t}] [MENTION:${tag}:ERROR]${status} ${err?.message || err}${extra}`);
}

const execFileAsync = promisify(execFile);
let FFMPEG_BIN = 'ffmpeg';
try {
    const staticPath = require('ffmpeg-static');
    if (staticPath) FFMPEG_BIN = staticPath;
} catch {}

const API_BASE = (process.env.KIRAXMD_API || 'https://kiraxmd-api.onrender.com').replace(/\/+$/, '');
const UPLOAD_API_URL = (process.env.UPLOAD_RELAY_URL || `${API_BASE}/api/upload`).trim();
const IMGBB_KEY = (process.env.IMGBB_API_KEY || '').trim();
const DEFAULT_THUMB_URL = 'https://files.catbox.moe/6vit0z.png';
const DEFAULT_SOURCE_URL = 'https://whatsapp.com/channel/0029Vb9YZFR4IBh98euQMO1E';
const GROUP_META_TTL_MS = 60 * 1000;
const TMP_FALLBACK_DIR = path.join(__dirname, '../../temp');

const ipv4Agent = new https.Agent({ family: 4, keepAlive: false });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let relayUnavailableUntil = 0;

// Safe download limits for 256 MiB RAM containers
const MAX_AUDIO_DL_BYTES = 20 * 1024 * 1024;
const MAX_VIDEO_DL_BYTES = 35 * 1024 * 1024;
const MAX_IMAGE_DL_BYTES = 12 * 1024 * 1024;

const AUDIO_EXT_RE = /\.(ogg|oga|opus|mp3|mpga|mp2|m4a|m4b|wav|aac|flac|amr|wma|weba|aiff?|caf|mid|midi)(\?|$|#)/i;
const VIDEO_EXT_RE = /\.(mp4|mov|mkv|avi|flv|wmv|m4v|ogv|ts|mts|m2ts|vob|asf|3g2)(\?|$|#)/i;
const AMBIGUOUS_EXT_RE = /\.(mpeg|mpg|mpe|webm|3gp)(\?|$|#)/i;
const STICKER_EXT_RE = /\.(webp)(\?|$|#)/i;
const IMAGE_EXT_RE = /\.(jpe?g|jfif|png|gif|bmp|tiff?|avif|heic)(\?|$|#)/i;

const VALID_CARD_STYLES = ['status', 'contact', 'text', 'adreply', 'reply', 'off'];
const SETTING_KEYS = new Set([
    'help', 'config', 'info', 'card', 'wave', 'ptv',
    'name', 'text', 'title', 'body', 'style',
    'thumb', 'dp', 'img', 'image', 'source',
    'verified', 'resetcard'
]);
const STANDALONE_SETTING_KEYS = new Set([
    'help', 'config', 'info', 'resetcard',
    'ptv', 'wave', 'card', 'verified', 'style'
]);

const DEFAULT_MENTION = {
    enabled: false,
    wave: true,
    ptv: false, // false = normal video, true = round PTV video note
    card: {
        enabled: true,
        style: 'status',            // 'status' | 'contact' | 'text' | 'adreply' | 'reply' | 'off'
        name: 'NORA X MD',          // Displayed as "Contact: <name>"
        text: '',                   // Custom full card body (overrides "Contact: <name>")
        title: 'WhatsApp Business', // Used in 'adreply' / 'text' styles
        body: '',                   // Used in 'adreply' style
        thumb: 'auto',              // 'auto' (menuImage), direct URL, or '' (off)
        sourceUrl: DEFAULT_SOURCE_URL,
        verified: true              // true -> 0@s.whatsapp.net ("WhatsApp Business ✓")
    },
    items: [
        {
            type: 'text',
            text: '👋 *ʜᴇʏ! ᴍʏ ᴏᴡɴᴇʀ ɪꜱ ʙᴜꜱʏ ʀɪɢʜᴛ ɴᴏᴡ. ɪ ᴡɪʟʟ ʟᴇᴛ ʜɪᴍ ᴋɴᴏᴡ!*'
        }
    ]
};

function normalizeCfg(raw) {
    const baseCard = DEFAULT_MENTION.card;
    const rawCard = raw?.card && typeof raw.card === 'object' ? raw.card : {};
    const rawStyle = String(rawCard.style || baseCard.style).toLowerCase();

    const cfg = {
        enabled: raw?.enabled !== undefined ? Boolean(raw.enabled) : DEFAULT_MENTION.enabled,
        wave: raw?.wave !== undefined ? Boolean(raw.wave) : DEFAULT_MENTION.wave,
        ptv: raw?.ptv !== undefined ? Boolean(raw.ptv) : DEFAULT_MENTION.ptv,
        card: {
            enabled: rawCard.enabled !== undefined ? Boolean(rawCard.enabled) : baseCard.enabled,
            style: VALID_CARD_STYLES.includes(rawStyle) ? rawStyle : baseCard.style,
            name: typeof rawCard.name === 'string' && rawCard.name.trim()
                ? rawCard.name.trim()
                : baseCard.name,
            text: typeof rawCard.text === 'string' ? rawCard.text : baseCard.text,
            title: typeof rawCard.title === 'string' && rawCard.title.trim()
                ? rawCard.title.trim()
                : baseCard.title,
            body: typeof rawCard.body === 'string' ? rawCard.body : baseCard.body,
            thumb: typeof rawCard.thumb === 'string' ? rawCard.thumb.trim() : baseCard.thumb,
            sourceUrl: typeof rawCard.sourceUrl === 'string' && rawCard.sourceUrl.trim()
                ? rawCard.sourceUrl.trim()
                : baseCard.sourceUrl,
            verified: rawCard.verified !== undefined ? Boolean(rawCard.verified) : baseCard.verified
        },
        items: []
    };

    if (!Array.isArray(raw?.items)) {
        if (raw?.mediaUrl || raw?.url || raw?.text) {
            cfg.items = [{
                type: raw.type || 'text',
                url: raw.url || raw.mediaUrl || '',
                caption: raw.caption || '',
                text: raw.text || ''
            }];
        } else {
            cfg.items = [...DEFAULT_MENTION.items];
        }
    } else {
        cfg.items = raw.items.map((it) => ({
            ...it,
            url: it?.url || it?.mediaUrl || ''
        }));
    }

    return cfg;
}

let mentionCfg = normalizeCfg(getSection('auto_mention', DEFAULT_MENTION));
dlog('LOAD', `enabled=${mentionCfg.enabled} | wave=${mentionCfg.wave} | ptv=${mentionCfg.ptv} | card=${mentionCfg.card.style} | items=${mentionCfg.items.length}`);

let cachedThumbBuf = null;
let cachedThumbUrl = '';

function clearThumbCache() {
    cachedThumbBuf = null;
    cachedThumbUrl = '';
}

onSync('auto_mention', (fresh) => {
    if (fresh && typeof fresh === 'object') {
        mentionCfg = normalizeCfg(fresh);
        clearThumbCache();
        dlog('SYNC', `enabled=${mentionCfg.enabled} | wave=${mentionCfg.wave} | ptv=${mentionCfg.ptv} | card=${mentionCfg.card.style} | items=${mentionCfg.items.length}`);
    }
});

function saveMentionCfg() {
    saveSection('auto_mention', mentionCfg);
    dlog('SAVE', `enabled=${mentionCfg.enabled} | wave=${mentionCfg.wave} | ptv=${mentionCfg.ptv} | card=${mentionCfg.card.style} | items=${mentionCfg.items.length}`);
}

async function getSafeTmpDir() {
    const candidates = [os.tmpdir(), TMP_FALLBACK_DIR];
    for (const dir of candidates) {
        try {
            await fs.ensureDir(dir);
            return dir;
        } catch {}
    }
    return os.tmpdir();
}

function unwrapMsg(m) {
    if (!m) return null;
    if (m.deviceSentMessage?.message) return unwrapMsg(m.deviceSentMessage.message);
    if (m.ephemeralMessage?.message) return unwrapMsg(m.ephemeralMessage.message);
    if (m.viewOnceMessage?.message) return unwrapMsg(m.viewOnceMessage.message);
    if (m.viewOnceMessageV2?.message) return unwrapMsg(m.viewOnceMessageV2.message);
    if (m.viewOnceMessageV2Extension?.message) return unwrapMsg(m.viewOnceMessageV2Extension.message);
    if (m.documentWithCaptionMessage?.message) return unwrapMsg(m.documentWithCaptionMessage.message);
    if (m.editedMessage?.message) return unwrapMsg(m.editedMessage.message);
    return m;
}

function extractText(root) {
    return (
        root?.conversation ||
        root?.extendedTextMessage?.text ||
        root?.imageMessage?.caption ||
        root?.videoMessage?.caption ||
        root?.documentMessage?.caption ||
        ''
    );
}

function extractContextInfo(root) {
    return (
        root?.extendedTextMessage?.contextInfo ||
        root?.imageMessage?.contextInfo ||
        root?.videoMessage?.contextInfo ||
        root?.audioMessage?.contextInfo ||
        root?.stickerMessage?.contextInfo ||
        root?.documentMessage?.contextInfo ||
        root?.buttonsResponseMessage?.contextInfo ||
        root?.templateButtonReplyMessage?.contextInfo ||
        {}
    );
}

const cleanDigits = (val) => String(val || '').split('@')[0].split(':')[0].replace(/\D/g, '');

function addIdentifierDigits(set, raw) {
    if (!raw) return;
    const str = String(raw).trim();
    if (!str) return;
    const d = cleanDigits(str);
    if (d && d !== '910000000000') set.add(d);
    try {
        const norm = jidNormalizedUser(str);
        const nd = cleanDigits(norm);
        if (nd && nd !== '910000000000') set.add(nd);
    } catch {}
}

// Includes Owner + Bot + Sudo numbers (live synced via handlers.js global.sudoUsers)
function getBaseOwnerNumbers(sock) {
    const nums = new Set();
    const cfgOwners = Array.isArray(config.ownerNumber)
        ? config.ownerNumber
        : String(config.ownerNumber || '').split(',');

    const sudoList = Array.isArray(global.sudoUsers)
        ? global.sudoUsers
        : String(global.sudoUsers || '').split(',');

    const rawSources = {
        configOwner: cfgOwners,
        sudoUsers: sudoList,
        sockUserId: sock?.user?.id || null,
        sockUserLid: sock?.user?.lid || null,
        credsMeId: sock?.authState?.creds?.me?.id || null,
        credsMeLid: sock?.authState?.creds?.me?.lid || null
    };

    const rawList = [
        ...cfgOwners,
        ...sudoList,
        sock?.user?.id,
        sock?.user?.lid,
        sock?.authState?.creds?.me?.id,
        sock?.authState?.creds?.me?.lid
    ];

    for (const item of rawList) {
        addIdentifierDigits(nums, item);
    }
    return { nums, rawSources };
}

function getOwnerReplyJid(sock) {
    if (sock?.user?.id) {
        try { return jidNormalizedUser(sock.user.id); } catch {}
    }
    const raw = Array.isArray(config.ownerNumber) ? config.ownerNumber[0] : config.ownerNumber;
    const digits = cleanDigits(raw);
    return digits ? `${digits}@s.whatsapp.net` : '0@s.whatsapp.net';
}

const groupMetaCache = new Map();

async function getGroupMetaCached(sock, groupJid) {
    const now = Date.now();
    const cached = groupMetaCache.get(groupJid);
    if (cached && now - cached.ts < GROUP_META_TTL_MS) {
        dlog('META', `cache hit (${cached.meta?.participants?.length || 0} members)`);
        return cached.meta;
    }
    try {
        const meta = await sock.groupMetadata(groupJid);
        if (meta) {
            groupMetaCache.set(groupJid, { meta, ts: now });
            if (groupMetaCache.size > 100) {
                groupMetaCache.delete(groupMetaCache.keys().next().value);
            }
            dlog('META', `fetched fresh (${meta?.participants?.length || 0} members)`);
            return meta;
        }
    } catch (err) {
        derr('META', err);
    }
    return cached?.meta || null;
}

async function resolveOwnerAndCheckTag(sock, groupJid, mentionedJids) {
    const { nums: ownerNums, rawSources } = getBaseOwnerNumbers(sock);
    const mentionedDigits = mentionedJids.map(cleanDigits).filter(Boolean);

    dlog('IDS', `rawSources=${JSON.stringify(rawSources)} | targetNums=[${[...ownerNums].join(', ')}]`);

    let isOwnerTagged = mentionedDigits.some((d) => ownerNums.has(d));
    let meta = null;

    if (isOwnerTagged) {
        dlog('MATCH', 'Direct base JID/LID match found (owner/bot/sudo)!');
    }

    if (!isOwnerTagged && mentionedJids.length > 0) {
        meta = await getGroupMetaCached(sock, groupJid);
        const participants = meta?.participants || [];

        for (const p of participants) {
            const ids = [p.id, p.lid, p.phoneNumber, p.jid].filter(Boolean);
            const digits = ids.map(cleanDigits).filter(Boolean);
            if (digits.some((d) => ownerNums.has(d))) {
                for (const d of digits) ownerNums.add(d);
            }
        }

        isOwnerTagged = mentionedDigits.some((d) => ownerNums.has(d));
    }

    if (!isOwnerTagged && typeof sock?.signalRepository?.lidMapping?.getPNForLID === 'function') {
        for (const mJid of mentionedJids) {
            if (String(mJid).endsWith('@lid')) {
                try {
                    const pn = await sock.signalRepository.lidMapping.getPNForLID(mJid);
                    dlog('LID_MAP', `${mJid} -> ${pn || 'null'}`);
                    if (pn && ownerNums.has(cleanDigits(pn))) {
                        addIdentifierDigits(ownerNums, pn);
                        addIdentifierDigits(ownerNums, mJid);
                        isOwnerTagged = true;
                        break;
                    }
                } catch (err) {
                    derr('LID_MAP', err);
                }
            }
        }
    }

    return { ownerNums, isOwnerTagged, meta };
}

async function streamToBuffer(stream) {
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    return Buffer.concat(chunks);
}

// ==========================================
// 🌐 UNIVERSAL URL NORMALIZATION & DOWNLOAD
// ==========================================
function normalizeMediaUrl(rawUrl) {
    let url = String(rawUrl || '').replace(/[,;>\]]+$/, '').trim();
    if (!/^https?:\/\/\S+/i.test(url)) return '';

    // 1. Tmpfiles page -> direct download link
    if (/^https?:\/\/(www\.)?tmpfiles\.org\/(?!dl\/)/i.test(url)) {
        return url.replace(/^https?:\/\/(www\.)?tmpfiles\.org\//i, 'https://tmpfiles.org/dl/');
    }

    // 2. Google Drive share link -> direct download link
    const gdFile = url.match(/drive\.google\.com\/file\/d\/([a-zA-Z0-9_-]+)/i);
    if (gdFile) {
        return `https://drive.google.com/uc?export=download&id=${gdFile[1]}`;
    }
    const gdOpen = url.match(/drive\.google\.com\/(?:open|uc)\?[^#]*\bid=([a-zA-Z0-9_-]+)/i);
    if (gdOpen) {
        return `https://drive.google.com/uc?export=download&id=${gdOpen[1]}`;
    }

    // 3. Dropbox share link -> direct dl=1
    if (/^https?:\/\/(www\.)?dropbox\.com\//i.test(url)) {
        try {
            const parsed = new URL(url);
            parsed.searchParams.set('dl', '1');
            return parsed.toString();
        } catch {}
    }

    // 4. GitHub blob -> raw.githubusercontent.com
    const ghBlob = url.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/(.+)$/i);
    if (ghBlob) {
        return `https://raw.githubusercontent.com/${ghBlob[1]}/${ghBlob[2]}/${ghBlob[3]}`;
    }

    // 5. GitLab blob -> raw
    const glBlob = url.match(/^https?:\/\/gitlab\.com\/(.+)\/-\/blob\/(.+)$/i);
    if (glBlob) {
        return `https://gitlab.com/${glBlob[1]}/-/raw/${glBlob[2]}`;
    }

    // 6. Pixeldrain page -> direct API file link
    const pdMatch = url.match(/^https?:\/\/pixeldrain\.com\/u\/([a-zA-Z0-9_-]+)/i);
    if (pdMatch) {
        return `https://pixeldrain.com/api/file/${pdMatch[1]}`;
    }

    return url;
}

function isHtmlBuffer(buf) {
    if (!buf || buf.length < 10) return false;
    const head = buf.subarray(0, 160).toString('utf8').trimStart().toLowerCase();
    return (
        head.startsWith('<!doctype') ||
        head.startsWith('<html') ||
        head.startsWith('<head') ||
        head.startsWith('<body') ||
        head.startsWith('<script')
    );
}

function extractGDriveConfirmUrl(html) {
    const text = String(html || '');
    const formMatch = text.match(/<form[^>]+id=["']download-form["'][^>]+action=["']([^"']+)["'][^>]*>([\s\S]*?)<\/form>/i);
    if (formMatch) {
        try {
            const u = new URL(formMatch[1]);
            const inputs = [...formMatch[2].matchAll(/<input[^>]+name=["']([^"']+)["'][^>]+value=["']([^"']*)["']/gi)];
            for (const m of inputs) {
                u.searchParams.set(m[1], m[2]);
            }
            return u.toString();
        } catch {}
    }
    const hrefMatch = text.match(/href=["']([^"']*confirm=[^"']+)["']/i);
    if (hrefMatch) {
        const clean = hrefMatch[1].replace(/&amp;/g, '&');
        return clean.startsWith('http') ? clean : `https://drive.google.com${clean}`;
    }
    return '';
}

function getOriginReferer(url) {
    try {
        return `${new URL(url).origin}/`;
    } catch {
        return '';
    }
}

async function downloadMediaToBuffer(rawUrl, maxBytes = MAX_VIDEO_DL_BYTES) {
    const url = normalizeMediaUrl(rawUrl);
    if (!url) throw new Error('Invalid media URL');

    const baseHeaders = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        'Accept': '*/*',
        'Accept-Encoding': 'identity'
    };

    const fetchOnce = async (targetUrl, extraHeaders = {}) => {
        const res = await axios.get(targetUrl, {
            responseType: 'arraybuffer',
            maxRedirects: 10,
            timeout: 45000,
            maxContentLength: maxBytes,
            maxBodyLength: maxBytes,
            headers: { ...baseHeaders, ...extraHeaders }
        });
        const buf = Buffer.isBuffer(res.data) ? res.data : Buffer.from(res.data);
        res.data = null;
        return {
            buffer: buf,
            contentType: String(res.headers['content-type'] || '').toLowerCase(),
            finalUrl: res.request?.res?.responseUrl || targetUrl
        };
    };

    let result;
    try {
        result = await fetchOnce(url);
    } catch (err) {
        const status = err?.response?.status;
        if (status === 403 || status === 401) {
            const ref = getOriginReferer(url);
            dlog('DL_RETRY', `HTTP ${status}, retry with Referer=${ref}`);
            result = await fetchOnce(url, ref ? { Referer: ref } : {});
        } else {
            throw err;
        }
    }

    // Handle Google Drive virus-scan HTML confirm page automatically
    if (
        (result.contentType.includes('text/html') || isHtmlBuffer(result.buffer)) &&
        /drive\.(google|usercontent\.google)\.com/i.test(result.finalUrl)
    ) {
        const confirmUrl = extractGDriveConfirmUrl(result.buffer.toString('utf8'));
        if (confirmUrl) {
            dlog('DL_GDRIVE', `following confirm url`);
            result = await fetchOnce(confirmUrl);
        }
    }

    return result;
}

// Fetch up to 256 KB only (keeps RAM tiny on large remote files) for type detection
async function downloadPartialSample(rawUrl, maxSampleBytes = 256 * 1024) {
    const url = normalizeMediaUrl(rawUrl);
    if (!url) throw new Error('Invalid media URL');

    const controller = new AbortController();
    const res = await axios.get(url, {
        responseType: 'stream',
        maxRedirects: 10,
        timeout: 15000,
        signal: controller.signal,
        headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
            'Accept': '*/*',
            'Accept-Encoding': 'identity',
            'Range': `bytes=0-${maxSampleBytes - 1}`
        }
    });

    const contentType = String(res.headers['content-type'] || '').toLowerCase();
    const finalUrl = res.request?.res?.responseUrl || url;
    const chunks = [];
    let total = 0;

    const buffer = await new Promise((resolve, reject) => {
        let settled = false;
        const done = (buf) => {
            if (settled) return;
            settled = true;
            resolve(buf);
        };
        const fail = (err) => {
            if (settled) return;
            settled = true;
            reject(err);
        };

        res.data.on('data', (chunk) => {
            chunks.push(chunk);
            total += chunk.length;
            if (total >= maxSampleBytes) {
                const out = Buffer.concat(chunks, total).subarray(0, maxSampleBytes);
                try { res.data.destroy(); } catch {}
                try { controller.abort(); } catch {}
                done(out);
            }
        });
        res.data.on('end', () => done(Buffer.concat(chunks)));
        res.data.on('error', (err) => {
            if (total > 0) done(Buffer.concat(chunks));
            else fail(err);
        });
    });

    return { buffer, contentType, finalUrl };
}

// ==========================================
// 🔍 MAGIC-BYTE & FFMPEG MEDIA PROBE
// ==========================================
function isMp4CompatibleContainer(buf) {
    if (!buf || buf.length < 12) return false;
    if (buf.subarray(4, 8).toString('latin1') !== 'ftyp') return false;
    const brand = buf.subarray(8, 12).toString('latin1');
    // QuickTime .mov ('qt  ') and audio-only brands should be remuxed/converted
    if (brand === 'qt  ' || /^M4A |^M4B |^F4A /i.test(brand)) return false;
    return true;
}

function detectKindByMagic(buf) {
    if (!buf || buf.length < 12) return null;

    if (isHtmlBuffer(buf)) return 'html';

    // Images
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image';
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image';
    if (buf.subarray(0, 4).toString('latin1') === 'GIF8') return 'image';
    if (buf[0] === 0x42 && buf[1] === 0x4d) return 'image';
    if (
        buf.subarray(0, 4).toString('latin1') === 'RIFF' &&
        buf.subarray(8, 12).toString('latin1') === 'WEBP'
    ) {
        return 'webp';
    }

    // RIFF WAVE / AVI
    if (buf.subarray(0, 4).toString('latin1') === 'RIFF') {
        const form = buf.subarray(8, 12).toString('latin1');
        if (form === 'WAVE') return 'audio';
        if (form === 'AVI ') return 'video';
    }

    // Pure Audio signatures
    const ascii4 = buf.subarray(0, 4).toString('latin1');
    if (ascii4 === 'OggS' || ascii4 === 'fLaC' || ascii4 === 'MThd') return 'audio';
    if (buf.subarray(0, 5).toString('latin1') === '#!AMR') return 'audio';
    if (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) return 'audio'; // ID3 (MP3/MPEG audio)

    // MPEG-PS / MPEG-TS containers (probe via ffmpeg to know video vs audio-only)
    if (buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x01 && (buf[3] === 0xba || buf[3] === 0xb3)) {
        return 'mpeg_container';
    }
    if (buf.length > 376 && buf[0] === 0x47 && buf[188] === 0x47 && buf[376] === 0x47) {
        return 'mpeg_container';
    }

    // Raw MPEG audio frame header (MP3/MP2/MP1 - Catbox often labels these .mpeg!)
    if (
        buf[0] === 0xff &&
        (buf[1] & 0xe0) === 0xe0 &&
        (buf[1] & 0x18) !== 0x08 && // version != reserved
        (buf[1] & 0x06) !== 0x00 && // layer != reserved
        (buf[2] & 0xf0) !== 0xf0 && // bitrate != invalid
        (buf[2] & 0x0c) !== 0x0c    // samplerate != reserved
    ) {
        return 'audio';
    }

    // MP4 / M4A / MOV family
    if (buf.subarray(4, 8).toString('latin1') === 'ftyp') {
        const brand = buf.subarray(8, 12).toString('latin1');
        if (/^(M4A |M4B |F4A )/i.test(brand)) return 'audio';
        return 'mp4_family';
    }

    // WebM / MKV
    if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
        return 'ebml_container';
    }

    // FLV
    if (buf[0] === 0x46 && buf[1] === 0x4c && buf[2] === 0x56) return 'video';

    return null;
}

function parseDurationSeconds(stderr) {
    const txt = String(stderr || '');
    const durMatch = txt.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/i);
    if (durMatch) {
        return Math.max(
            1,
            Math.round(
                parseInt(durMatch[1], 10) * 3600 +
                parseInt(durMatch[2], 10) * 60 +
                parseFloat(durMatch[3])
            )
        );
    }
    const timeMatches = [...txt.matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/gi)];
    if (timeMatches.length) {
        const m = timeMatches[timeMatches.length - 1];
        return Math.max(
            1,
            Math.round(
                parseInt(m[1], 10) * 3600 +
                parseInt(m[2], 10) * 60 +
                parseFloat(m[3])
            )
        );
    }
    return 0;
}

function parseMediaInfoFromStderr(stderr) {
    const txt = String(stderr || '');
    const lines = txt.split(/\r?\n/);
    let hasVideo = false;
    let hasAudio = false;
    let videoCodec = '';
    let audioCodec = '';
    let videoLine = '';

    for (const line of lines) {
        const vm = line.match(/Stream\s+#\d+:\d+.*?:\s*Video:\s*([a-z0-9_]+)/i);
        if (vm) {
            const codec = vm[1].toLowerCase();
            const isAttachedPic = /\(attached pic\)/i.test(line);
            const isStaticImg = /^(mjpeg|png|bmp|webp)$/i.test(codec) && !/\b\d+(?:\.\d+)?\s*fps\b/i.test(line);
            if (!isAttachedPic && !isStaticImg && !hasVideo) {
                hasVideo = true;
                videoCodec = codec;
                videoLine = line;
            }
            continue;
        }
        const am = line.match(/Stream\s+#\d+:\d+.*?:\s*Audio:\s*([a-z0-9_]+)/i);
        if (am && !hasAudio) {
            hasAudio = true;
            audioCodec = am[1].toLowerCase();
        }
    }

    return {
        hasVideo,
        hasAudio,
        videoCodec,
        audioCodec,
        videoLine,
        seconds: parseDurationSeconds(txt)
    };
}

async function runFfmpegProbeFile(filePath) {
    try {
        const { stderr } = await execFileAsync(
            FFMPEG_BIN,
            ['-hide_banner', '-i', filePath],
            { timeout: 15000, maxBuffer: 2 * 1024 * 1024 }
        );
        return parseMediaInfoFromStderr(stderr);
    } catch (err) {
        // ffmpeg -i without output always exits non-zero; stderr contains stream info
        return parseMediaInfoFromStderr(err?.stderr || '');
    }
}

async function probeMediaBuffer(buf, contentType = '', url = '', hintType = '') {
    const ct = String(contentType || '').toLowerCase();
    const magic = detectKindByMagic(buf);

    if (magic === 'html') return { kind: 'html', info: null };
    if (magic === 'image') return { kind: 'image', info: null };
    if (magic === 'webp') {
        return { kind: hintType === 'sticker' || STICKER_EXT_RE.test(url) ? 'sticker' : 'image', info: null };
    }

    // Fast path for unambiguous pure-audio magic
    if (magic === 'audio' && !VIDEO_EXT_RE.test(url)) {
        return { kind: 'audio', info: null };
    }

    // Probe container accurately with ffmpeg for mpeg/mp4/webm/mkv/unknown
    let info = null;
    if (buf && buf.length >= 128) {
        const tmpDir = await getSafeTmpDir();
        const probePath = path.join(tmpDir, `mprobe_${Date.now()}_${Math.floor(Math.random() * 10000)}.bin`);
        try {
            await fs.writeFile(probePath, buf);
            info = await runFfmpegProbeFile(probePath);
        } catch (err) {
            derr('PROBE', err);
        } finally {
            await fs.remove(probePath).catch(() => {});
        }
    }

    if (info?.hasVideo) {
        if (/^(mjpeg|png|bmp|webp)$/i.test(info.videoCodec) && !info.hasAudio && info.seconds <= 1) {
            return { kind: 'image', info };
        }
        return { kind: 'video', info };
    }
    if (info?.hasAudio) {
        return { kind: 'audio', info };
    }

    // Fallback hints if ffmpeg couldn't determine from partial chunk
    if (magic === 'mp4_family' || magic === 'video') return { kind: 'video', info };
    if (AUDIO_EXT_RE.test(url) || ct.startsWith('audio/')) return { kind: 'audio', info };
    if (VIDEO_EXT_RE.test(url) || (ct.startsWith('video/') && !/mpeg|mpg/i.test(ct))) return { kind: 'video', info };
    if (STICKER_EXT_RE.test(url) || ct.includes('webp')) return { kind: 'sticker', info };
    if (IMAGE_EXT_RE.test(url) || ct.startsWith('image/')) return { kind: 'image', info };
    if (magic === 'audio') return { kind: 'audio', info };

    return { kind: hintType || 'unknown', info };
}

// ==========================================
// 🎵 AUDIO CONVERSION (Opus PTT + Waveform, MP3 Fallback)
// ==========================================
function buildWaveform64(pcmBuf, totalSamples) {
    const bars = 64;
    const blockSize = Math.max(1, Math.floor(totalSamples / bars));
    const rawPeaks = new Array(bars).fill(0);
    let maxVal = 0.0001;

    for (let i = 0; i < bars; i++) {
        const start = i * blockSize;
        const end = i === bars - 1 ? totalSamples : Math.min(totalSamples, start + blockSize);
        let sumSq = 0;
        let count = 0;

        for (let j = start; j < end; j++) {
            const sample = pcmBuf.readInt16LE(j * 2) / 32768;
            sumSq += sample * sample;
            count++;
        }

        const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
        rawPeaks[i] = rms;
        if (rms > maxVal) maxVal = rms;
    }

    const bytes = new Uint8Array(bars);
    for (let i = 0; i < bars; i++) {
        const norm = rawPeaks[i] / maxVal;
        const curved = Math.pow(norm, 0.72);
        bytes[i] = Math.max(4, Math.min(100, Math.round(curved * 100)));
    }
    return bytes;
}

// Convert any audio (including .mpeg, .mpga, .mp2, .wav, .m4a, .flac, etc.) to OGG Opus PTT + 64-bar waveform
async function analyzeAudioAndConvert(inputBuffer, withWave = true) {
    const tmpDir = await getSafeTmpDir();
    const id = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const inPath = path.join(tmpDir, `mention_in_${id}.audio`);
    const outPath = path.join(tmpDir, `mention_out_${id}.ogg`);

    try {
        await fs.writeFile(inPath, inputBuffer);
        dlog('FFMPEG_AUDIO', `start bin=${FFMPEG_BIN} | inBytes=${inputBuffer.length}`);

        const { stderr } = await execFileAsync(
            FFMPEG_BIN,
            [
                '-y',
                '-fflags', '+genpts+discardcorrupt',
                '-err_detect', 'ignore_err',
                '-i', inPath,
                '-vn',
                '-map', '0:a:0',
                '-c:a', 'libopus',
                '-b:a', '48k',
                '-ar', '48000',
                '-ac', '1',
                '-f', 'ogg',
                outPath
            ],
            { timeout: 30000, maxBuffer: 2 * 1024 * 1024 }
        );

        const outBuf = await fs.readFile(outPath);
        let seconds = parseDurationSeconds(stderr);
        let waveform = null;

        if (withWave) {
            try {
                // Lightweight 1kHz mono PCM keeps RAM usage tiny (~120 KB per minute)
                const { stdout: pcmBuf } = await execFileAsync(
                    FFMPEG_BIN,
                    [
                        '-v', 'error',
                        '-i', outPath,
                        '-vn',
                        '-ac', '1',
                        '-ar', '1000',
                        '-f', 's16le',
                        'pipe:1'
                    ],
                    {
                        encoding: 'buffer',
                        maxBuffer: 4 * 1024 * 1024,
                        timeout: 15000
                    }
                );

                if (Buffer.isBuffer(pcmBuf) && pcmBuf.length >= 128) {
                    const totalSamples = Math.floor(pcmBuf.length / 2);
                    if (!seconds) {
                        seconds = Math.max(1, Math.round(totalSamples / 1000));
                    }
                    waveform = buildWaveform64(pcmBuf, totalSamples);
                    dlog('WAVE', `64 bars ready | samples=${totalSamples} | seconds=${seconds}`);
                }
            } catch (wErr) {
                derr('WAVE', wErr);
            }
        }

        dlog('FFMPEG_AUDIO', `done outBytes=${outBuf.length} | seconds=${seconds} | hasWave=${Boolean(waveform)}`);
        return { buffer: outBuf, seconds, waveform };
    } finally {
        await fs.remove(inPath).catch(() => {});
        await fs.remove(outPath).catch(() => {});
    }
}

// Convert any audio (including .mpeg, .mpg, .mpga, .mp2, .wav, .m4a, etc.) to clean standard MP3
async function convertAudioToMp3(inputBuffer) {
    const tmpDir = await getSafeTmpDir();
    const id = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const inPath = path.join(tmpDir, `mmp3_in_${id}.audio`);
    const outPath = path.join(tmpDir, `mmp3_out_${id}.mp3`);

    try {
        await fs.writeFile(inPath, inputBuffer);
        const { stderr } = await execFileAsync(
            FFMPEG_BIN,
            [
                '-y',
                '-fflags', '+genpts+discardcorrupt',
                '-err_detect', 'ignore_err',
                '-i', inPath,
                '-vn',
                '-map', '0:a:0',
                '-c:a', 'libmp3lame',
                '-b:a', '128k',
                '-ar', '44100',
                '-ac', '2',
                '-f', 'mp3',
                outPath
            ],
            { timeout: 30000, maxBuffer: 2 * 1024 * 1024 }
        );
        const outBuf = await fs.readFile(outPath);
        const seconds = parseDurationSeconds(stderr);
        dlog('FFMPEG_MP3', `done outBytes=${outBuf.length} | seconds=${seconds}`);
        return { buffer: outBuf, seconds };
    } finally {
        await fs.remove(inPath).catch(() => {});
        await fs.remove(outPath).catch(() => {});
    }
}

// ==========================================
// 🎬 VIDEO & IMAGE CONVERSION (Low-RAM MP4 / JPEG)
// ==========================================
async function convertVideoToMp4(inputBuffer, knownInfo = null) {
    const tmpDir = await getSafeTmpDir();
    const id = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const inPath = path.join(tmpDir, `mvid_in_${id}.bin`);
    const outPath = path.join(tmpDir, `mvid_out_${id}.mp4`);

    try {
        await fs.writeFile(inPath, inputBuffer);
        const info = knownInfo || (await runFfmpegProbeFile(inPath));
        const isCleanMp4 = isMp4CompatibleContainer(inputBuffer);
        const isH264 = info.videoCodec === 'h264';
        const isAacOrSilent = !info.hasAudio || info.audioCodec === 'aac';
        const isYuv420 = /(yuv420p|yuvj420p)/i.test(info.videoLine || '');

        // Fast path: already WhatsApp-ready MP4 (H.264 + AAC/silent)
        if (isCleanMp4 && isH264 && isAacOrSilent) {
            dlog('FFMPEG_VID', `already clean H.264 MP4 (${inputBuffer.length}B)`);
            return { buffer: inputBuffer, seconds: info.seconds || 0 };
        }

        // Fast remux path: H.264 inside MKV/MOV/AVI/TS/FLV/MPEG -> copy video stream to MP4 (tiny RAM)
        if (isH264 && isYuv420) {
            try {
                dlog('FFMPEG_VID', `remux H.264 -> MP4 (audio=${info.audioCodec || 'none'})`);
                await execFileAsync(
                    FFMPEG_BIN,
                    [
                        '-y',
                        '-fflags', '+genpts+discardcorrupt',
                        '-err_detect', 'ignore_err',
                        '-i', inPath,
                        '-map', '0:v:0',
                        '-map', '0:a:0?',
                        '-c:v', 'copy',
                        ...(isAacOrSilent
                            ? ['-c:a', 'copy']
                            : ['-c:a', 'aac', '-b:a', '96k', '-ac', '2', '-ar', '44100']),
                        '-movflags', '+faststart',
                        '-f', 'mp4',
                        outPath
                    ],
                    { timeout: 30000, maxBuffer: 2 * 1024 * 1024 }
                );
                const remuxed = await fs.readFile(outPath);
                if (remuxed.length > 1024) {
                    dlog('FFMPEG_VID', `remux OK -> ${remuxed.length}B`);
                    return { buffer: remuxed, seconds: info.seconds || 0 };
                }
            } catch (rmErr) {
                derr('FFMPEG_REMUX', rmErr);
            }
        }

        // Full low-RAM transcode path for VP8/VP9/HEVC/MPEG-2/XviD/WMV/etc.
        dlog('FFMPEG_VID', `transcode ${info.videoCodec || 'unknown'} -> H.264 MP4`);
        await execFileAsync(
            FFMPEG_BIN,
            [
                '-y',
                '-fflags', '+genpts+discardcorrupt',
                '-err_detect', 'ignore_err',
                '-i', inPath,
                '-map', '0:v:0',
                '-map', '0:a:0?',
                '-c:v', 'libx264',
                '-preset', 'ultrafast',
                '-crf', '28',
                '-threads', '1',
                '-vf', 'scale=trunc(min(640\\,iw)/2)*2:-2',
                '-pix_fmt', 'yuv420p',
                '-c:a', 'aac',
                '-b:a', '96k',
                '-ac', '2',
                '-ar', '44100',
                '-movflags', '+faststart',
                '-f', 'mp4',
                outPath
            ],
            { timeout: 55000, maxBuffer: 2 * 1024 * 1024 }
        );

        const outBuf = await fs.readFile(outPath);
        dlog('FFMPEG_VID', `transcode OK -> ${outBuf.length}B`);
        return { buffer: outBuf, seconds: info.seconds || 0 };
    } finally {
        await fs.remove(inPath).catch(() => {});
        await fs.remove(outPath).catch(() => {});
    }
}

async function convertImageToJpeg(inputBuffer) {
    const tmpDir = await getSafeTmpDir();
    const id = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const inPath = path.join(tmpDir, `mimg_in_${id}.img`);
    const outPath = path.join(tmpDir, `mimg_out_${id}.jpg`);

    try {
        await fs.writeFile(inPath, inputBuffer);
        await execFileAsync(
            FFMPEG_BIN,
            ['-y', '-i', inPath, '-frames:v', '1', '-q:v', '4', outPath],
            { timeout: 15000, maxBuffer: 2 * 1024 * 1024 }
        );
        return await fs.readFile(outPath);
    } finally {
        await fs.remove(inPath).catch(() => {});
        await fs.remove(outPath).catch(() => {});
    }
}

// Resize any image to a tiny 160x160 square JPEG (~6-12 KB) to save RAM & render cleanly
async function resizeThumbToJpeg(inputBuffer) {
    const tmpDir = await getSafeTmpDir();
    const id = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const inPath = path.join(tmpDir, `mthumb_in_${id}.img`);
    const outPath = path.join(tmpDir, `mthumb_out_${id}.jpg`);

    try {
        await fs.writeFile(inPath, inputBuffer);
        await execFileAsync(
            FFMPEG_BIN,
            [
                '-y', '-i', inPath,
                '-vf', 'scale=160:160:force_original_aspect_ratio=increase,crop=160:160',
                '-q:v', '6',
                '-frames:v', '1',
                outPath
            ],
            { timeout: 15000, maxBuffer: 2 * 1024 * 1024 }
        );
        const jpg = await fs.readFile(outPath);
        dlog('THUMB', `resized ${inputBuffer.length}B -> ${jpg.length}B`);
        return jpg;
    } finally {
        await fs.remove(inPath).catch(() => {});
        await fs.remove(outPath).catch(() => {});
    }
}

function getEffectiveThumbUrl() {
    const raw = mentionCfg.card.thumb;
    if (!raw) return '';
    if (raw.toLowerCase() === 'auto') {
        return config?.settings?.menuImage || DEFAULT_THUMB_URL;
    }
    return normalizeMediaUrl(raw);
}

async function resolveThumbBuffer() {
    const thumbUrl = getEffectiveThumbUrl();
    if (!thumbUrl) return null;

    if (cachedThumbBuf && cachedThumbUrl === thumbUrl) {
        dlog('THUMB', `cache hit bytes=${cachedThumbBuf.length}`);
        return cachedThumbBuf;
    }

    try {
        dlog('THUMB', `GET ${thumbUrl}`);
        const { buffer: rawBuf } = await downloadMediaToBuffer(thumbUrl, MAX_IMAGE_DL_BYTES);

        let finalBuf = null;
        try {
            finalBuf = await resizeThumbToJpeg(rawBuf);
        } catch (rErr) {
            derr('THUMB_RESIZE', rErr);
            if (rawBuf.length <= 100 * 1024 && !isHtmlBuffer(rawBuf)) {
                finalBuf = rawBuf;
            }
        }

        if (finalBuf) {
            cachedThumbBuf = finalBuf;
            cachedThumbUrl = thumbUrl;
            return cachedThumbBuf;
        }
    } catch (err) {
        derr('THUMB', err);
    }

    return null;
}

function fakeCardId() {
    return '3EB0' + Math.random().toString(16).slice(2, 14).toUpperCase().padEnd(12, '0');
}

function getCardBodyText() {
    const card = mentionCfg.card;
    if (card.text && card.text.trim()) return card.text.trim();
    return `👤 Contact: ${card.name || 'NORA X MD'}`;
}

// Build quoted Business/Status card or adReply contextInfo
async function buildCardDecoration(sock, realQuotedMsg) {
    const card = mentionCfg.card;
    if (!card.enabled || card.style === 'off') {
        return { quoted: undefined, contextInfo: undefined };
    }

    if (card.style === 'reply') {
        return { quoted: realQuotedMsg, contextInfo: undefined };
    }

    const thumbBuf = await resolveThumbBuffer();
    const cardText = getCardBodyText();
    const participantJid = card.verified ? '0@s.whatsapp.net' : getOwnerReplyJid(sock);

    if (card.style === 'adreply') {
        const bodyText = card.body && card.body.trim() ? card.body.trim() : cardText;
        const thumbUrl = getEffectiveThumbUrl();
        return {
            quoted: realQuotedMsg,
            contextInfo: {
                externalAdReply: {
                    title: card.title || 'WhatsApp Business',
                    body: bodyText,
                    mediaType: 1,
                    renderLargerThumbnail: false,
                    showAdAttribution: false,
                    ...(thumbBuf
                        ? { thumbnail: thumbBuf }
                        : (thumbUrl ? { thumbnailUrl: thumbUrl } : {})),
                    sourceUrl: card.sourceUrl || DEFAULT_SOURCE_URL
                }
            }
        };
    }

    if (card.style === 'contact') {
        const ownerDigits = cleanDigits(getOwnerReplyJid(sock)) || '0';
        const displayName = (card.text && card.text.trim()) || card.name || 'NORA X MD';
        return {
            quoted: {
                key: {
                    fromMe: false,
                    participant: participantJid,
                    remoteJid: 'status@broadcast',
                    id: fakeCardId()
                },
                message: {
                    contactMessage: {
                        displayName,
                        vcard:
                            `BEGIN:VCARD\nVERSION:3.0\nFN:${displayName}\n` +
                            `TEL;type=CELL;type=VOICE;waid=${ownerDigits}:+${ownerDigits}\nEND:VCARD`
                    }
                }
            },
            contextInfo: undefined
        };
    }

    if (card.style === 'text') {
        return {
            quoted: {
                key: {
                    fromMe: false,
                    participant: participantJid,
                    remoteJid: 'status@broadcast',
                    id: fakeCardId()
                },
                message: {
                    extendedTextMessage: {
                        text: cardText,
                        title: card.title || 'WhatsApp Business',
                        ...(thumbBuf ? { jpegThumbnail: thumbBuf } : {})
                    }
                }
            },
            contextInfo: undefined
        };
    }

    // Default: 'status' -> WhatsApp Business ✓ • Status + Contact text + right square thumbnail
    return {
        quoted: {
            key: {
                fromMe: false,
                participant: participantJid,
                remoteJid: 'status@broadcast',
                id: fakeCardId()
            },
            message: {
                imageMessage: {
                    mimetype: 'image/jpeg',
                    caption: cardText,
                    ...(thumbBuf ? { jpegThumbnail: thumbBuf } : {})
                }
            }
        },
        contextInfo: undefined
    };
}

async function sendWithCardFallback(sock, from, msgContent, quotedMsg) {
    const deco = await buildCardDecoration(sock, quotedMsg).catch((err) => {
        derr('CARD_BUILD', err);
        return { quoted: quotedMsg, contextInfo: undefined };
    });

    const fullContent = deco.contextInfo
        ? { ...msgContent, contextInfo: { ...(msgContent.contextInfo || {}), ...deco.contextInfo } }
        : msgContent;

    const opts = deco.quoted ? { quoted: deco.quoted } : {};

    try {
        return await sock.sendMessage(from, fullContent, opts);
    } catch (cardErr) {
        derr('SEND_CARD', cardErr);
        return await sock.sendMessage(from, msgContent, { quoted: quotedMsg });
    }
}

async function sendAudioFromBuffer(sock, from, rawBuf, quotedMsg) {
    let content;
    try {
        const converted = await analyzeAudioAndConvert(rawBuf, mentionCfg.wave);
        content = {
            audio: converted.buffer,
            mimetype: 'audio/ogg; codecs=opus',
            ptt: true,
            ...(converted.seconds > 0 ? { seconds: converted.seconds } : {}),
            ...(converted.waveform ? { waveform: converted.waveform } : {})
        };
    } catch (opusErr) {
        derr('FFMPEG_OPUS', opusErr);
        // Convert .mpeg / any audio cleanly to real MP3 instead of sending raw incompatible bytes
        const mp3 = await convertAudioToMp3(rawBuf);
        content = {
            audio: mp3.buffer,
            mimetype: 'audio/mpeg',
            ptt: false,
            fileName: 'mention.mp3',
            ...(mp3.seconds > 0 ? { seconds: mp3.seconds } : {})
        };
    }

    const sent = await sendWithCardFallback(sock, from, content, quotedMsg);
    dlog('SEND_OK', `audio sent msgId=${sent?.key?.id || 'unknown'} | mime=${content.mimetype}`);
    return sent;
}

async function sendVideoFromBuffer(sock, from, rawBuf, knownInfo, caption, quotedMsg) {
    const isPtv = Boolean(mentionCfg.ptv);
    let mp4Buf = rawBuf;
    let seconds = knownInfo?.seconds || 0;

    try {
        const converted = await convertVideoToMp4(rawBuf, knownInfo);
        mp4Buf = converted.buffer;
        seconds = converted.seconds || seconds;
    } catch (convErr) {
        derr('FFMPEG_VID', convErr);
    }

    const videoPayload = {
        video: mp4Buf,
        mimetype: 'video/mp4',
        ...(seconds > 0 ? { seconds } : {}),
        ...(isPtv
            ? { ptv: true }
            : (caption ? { caption } : {}))
    };

    let sent;
    try {
        sent = await sendWithCardFallback(sock, from, videoPayload, quotedMsg);
    } catch (vErr) {
        if (isPtv) {
            derr('SEND_PTV', vErr);
            sent = await sendWithCardFallback(
                sock,
                from,
                {
                    video: mp4Buf,
                    mimetype: 'video/mp4',
                    ...(seconds > 0 ? { seconds } : {}),
                    ...(caption ? { caption } : {})
                },
                quotedMsg
            );
        } else {
            throw vErr;
        }
    }
    dlog('SEND_OK', `video sent (ptv=${isPtv}) msgId=${sent?.key?.id || 'unknown'}`);
    return sent;
}

async function sendImageFromBuffer(sock, from, rawBuf, caption, quotedMsg) {
    let imgBuf = rawBuf;
    const isStdImg =
        (rawBuf[0] === 0xff && rawBuf[1] === 0xd8 && rawBuf[2] === 0xff) ||
        (rawBuf[0] === 0x89 && rawBuf[1] === 0x50 && rawBuf[2] === 0x4e && rawBuf[3] === 0x47) ||
        rawBuf.subarray(0, 4).toString('latin1') === 'GIF8';

    if (!isStdImg) {
        try {
            imgBuf = await convertImageToJpeg(rawBuf);
        } catch (imgErr) {
            derr('FFMPEG_IMG', imgErr);
        }
    }

    const sent = await sendWithCardFallback(
        sock,
        from,
        {
            image: imgBuf,
            ...(caption ? { caption } : {})
        },
        quotedMsg
    );
    dlog('SEND_OK', `image sent msgId=${sent?.key?.id || 'unknown'}`);
    return sent;
}

async function sendChosenItem(sock, from, chosen, quotedMsg) {
    const rawUrl = chosen.url || chosen.mediaUrl || '';
    const itemUrl = normalizeMediaUrl(rawUrl);
    dlog('SEND', `type=${chosen.type} | url=${itemUrl || 'none'} | hasText=${Boolean(chosen.text)}`);

    if (itemUrl && ['audio', 'video', 'image', 'sticker'].includes(chosen.type)) {
        const dlLimit = chosen.type === 'image' || chosen.type === 'sticker'
            ? MAX_IMAGE_DL_BYTES
            : MAX_VIDEO_DL_BYTES;

        try {
            dlog('MEDIA_DL', `GET ${itemUrl}`);
            const dl = await downloadMediaToBuffer(itemUrl, dlLimit);
            const rawBuf = dl.buffer;
            dlog('MEDIA_DL', `OK ct=${dl.contentType || 'none'} | bytes=${rawBuf.length}`);

            const probed = await probeMediaBuffer(rawBuf, dl.contentType, dl.finalUrl || itemUrl, chosen.type);
            dlog('MEDIA_PROBE', `saved=${chosen.type} -> detected=${probed.kind}`);

            if (probed.kind === 'html') {
                throw new Error('URL returned an HTML webpage instead of a direct media file');
            }

            if (probed.kind === 'audio') {
                return await sendAudioFromBuffer(sock, from, rawBuf, quotedMsg);
            }
            if (probed.kind === 'video') {
                return await sendVideoFromBuffer(sock, from, rawBuf, probed.info, chosen.caption, quotedMsg);
            }
            if (probed.kind === 'sticker') {
                const sent = await sendWithCardFallback(sock, from, { sticker: rawBuf }, quotedMsg);
                dlog('SEND_OK', `sticker sent msgId=${sent?.key?.id || 'unknown'}`);
                return sent;
            }
            if (probed.kind === 'image') {
                return await sendImageFromBuffer(sock, from, rawBuf, chosen.caption, quotedMsg);
            }

            // Unknown fallback follows saved type
            if (chosen.type === 'audio') {
                return await sendAudioFromBuffer(sock, from, rawBuf, quotedMsg);
            }
            if (chosen.type === 'video') {
                return await sendVideoFromBuffer(sock, from, rawBuf, probed.info, chosen.caption, quotedMsg);
            }
            if (chosen.type === 'sticker') {
                return await sendWithCardFallback(sock, from, { sticker: rawBuf }, quotedMsg);
            }
            return await sendImageFromBuffer(sock, from, rawBuf, chosen.caption, quotedMsg);
        } catch (dlErr) {
            derr('MEDIA_DL', dlErr);
            if (/HTML webpage/i.test(dlErr.message)) throw dlErr;

            // Fallback to direct URL if download failed transiently
            if (chosen.type === 'audio') {
                return await sendWithCardFallback(
                    sock,
                    from,
                    { audio: { url: itemUrl }, mimetype: 'audio/mpeg', ptt: false },
                    quotedMsg
                );
            }
            if (chosen.type === 'video') {
                return await sendWithCardFallback(
                    sock,
                    from,
                    {
                        video: { url: itemUrl },
                        mimetype: 'video/mp4',
                        ...(mentionCfg.ptv ? { ptv: true } : (chosen.caption ? { caption: chosen.caption } : {}))
                    },
                    quotedMsg
                );
            }
            if (chosen.type === 'sticker') {
                return await sendWithCardFallback(sock, from, { sticker: { url: itemUrl } }, quotedMsg);
            }
            return await sendWithCardFallback(
                sock,
                from,
                { image: { url: itemUrl }, ...(chosen.caption ? { caption: chosen.caption } : {}) },
                quotedMsg
            );
        }
    }

    if (chosen.text) {
        const sent = await sendWithCardFallback(sock, from, { text: chosen.text }, quotedMsg);
        dlog('SEND_OK', `text sent msgId=${sent?.key?.id || 'unknown'}`);
        return sent;
    }

    dlog('SEND_SKIP', 'chosen item has no valid url or text:', JSON.stringify(chosen));
    return null;
}

function parseRenderUploadResponse(data) {
    const rawUrl =
        data?.result?.url ||
        (typeof data?.result === 'string' ? data.result : '') ||
        data?.url ||
        '';
    if (data?.status !== false && typeof rawUrl === 'string' && /^https?:\/\//i.test(rawUrl.trim())) {
        const finalUrl = normalizeMediaUrl(rawUrl.trim()) || rawUrl.trim();
        return { url: finalUrl, host: 'Catbox' };
    }
    throw new Error(data?.error || 'No URL in Render upload response');
}

// Primary: Render /api/upload in Raw Binary mode (fallback to Base64 JSON on 400/415)
async function uploadToRenderRelay(buffer, fileName, mimeType = 'application/octet-stream') {
    if (!UPLOAD_API_URL || Date.now() < relayUnavailableUntil) return null;

    const cleanMime = String(mimeType || 'application/octet-stream').split(';')[0].trim().toLowerCase() || 'application/octet-stream';
    const safeName = path.basename(String(fileName || `mention_${Date.now()}.bin`)).replace(/["\r\n]/g, '_').trim();
    const rawEndpoint = `${UPLOAD_API_URL}?filename=${encodeURIComponent(safeName)}`;

    for (let attempt = 1; attempt <= 2; attempt++) {
        try {
            dlog('UPLOAD', `try Render /api/upload (${safeName}, ${buffer.length}B) #${attempt}`);
            const { data } = await axios.post(rawEndpoint, buffer, {
                timeout: 35000,
                maxBodyLength: 35 * 1024 * 1024,
                maxContentLength: 5 * 1024 * 1024,
                httpsAgent: ipv4Agent,
                transformRequest: [(d) => d],
                headers: {
                    'Content-Type': cleanMime,
                    'Content-Length': buffer.length,
                    'User-Agent': 'Mozilla/5.0'
                }
            });
            return parseRenderUploadResponse(data);
        } catch (err) {
            const status = err?.response?.status;
            derr(`UPLOAD_RENDER#${attempt}`, err);

            if (status === 404 || status === 405) {
                relayUnavailableUntil = Date.now() + 10 * 60 * 1000;
                return null;
            }
            if (status === 413) {
                return null;
            }
            if (status === 400 || status === 415) {
                try {
                    const { data } = await axios.post(
                        UPLOAD_API_URL,
                        {
                            base64: buffer.toString('base64'),
                            filename: safeName,
                            mime: cleanMime
                        },
                        {
                            timeout: 35000,
                            maxBodyLength: 35 * 1024 * 1024,
                            maxContentLength: 5 * 1024 * 1024,
                            httpsAgent: ipv4Agent,
                            headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0' }
                        }
                    );
                    return parseRenderUploadResponse(data);
                } catch (err2) {
                    derr('UPLOAD_RENDER_JSON', err2);
                    return null;
                }
            }
            const retryable = !status || status === 502 || status === 503 || status === 504;
            if (attempt === 1 && retryable) {
                await sleep(1500);
                continue;
            }
            return null;
        }
    }

    return null;
}

// 6-Tier Uploader: Render /api/upload -> Catbox -> Uguu -> Tmpfiles -> Litterbox -> ImgBB
async function uploadMediaBuffer(buffer, fileName, mime) {
    const blob = new Blob([buffer], { type: mime || 'application/octet-stream' });
    const isImage = /\.(jpe?g|png|webp|gif|bmp)$/i.test(fileName);
    const errors = [];

    // 1. Render /api/upload Relay (Catbox -> Uguu)
    const relayRes = await uploadToRenderRelay(buffer, fileName, mime);
    if (relayRes?.url) {
        dlog('UPLOAD', `Render relay OK -> ${relayRes.url}`);
        return relayRes;
    }

    // 2. Catbox
    try {
        dlog('UPLOAD', `try Catbox (${fileName}, ${buffer.length}B)`);
        const form = new FormData();
        form.append('reqtype', 'fileupload');
        form.append('fileToUpload', blob, fileName);
        const res = await fetch('https://catbox.moe/user/api.php', {
            method: 'POST',
            body: form,
            headers: { 'User-Agent': 'Mozilla/5.0' },
            signal: AbortSignal.timeout(25000)
        });
        const text = (await res.text()).trim();
        if (res.ok && text.startsWith('http')) {
            dlog('UPLOAD', `Catbox OK -> ${text}`);
            return { url: text, host: 'Catbox' };
        }
        errors.push(`Catbox: HTTP ${res.status}`);
    } catch (e) {
        errors.push(`Catbox: ${e.message || 'failed'}`);
        derr('UPLOAD_CATBOX', e);
    }

    // 3. Uguu
    try {
        dlog('UPLOAD', 'try Uguu');
        const form = new FormData();
        form.append('files[]', blob, fileName);
        const res = await fetch('https://uguu.se/upload', {
            method: 'POST',
            body: form,
            headers: { 'User-Agent': 'Mozilla/5.0' },
            signal: AbortSignal.timeout(25000)
        });
        const data = await res.json();
        if (data?.success && data?.files?.[0]?.url) {
            dlog('UPLOAD', `Uguu OK -> ${data.files[0].url}`);
            return { url: data.files[0].url, host: 'Uguu' };
        }
        errors.push(`Uguu: HTTP ${res.status}`);
    } catch (e) {
        errors.push(`Uguu: ${e.message || 'failed'}`);
        derr('UPLOAD_UGUU', e);
    }

    // 4. Tmpfiles
    try {
        dlog('UPLOAD', 'try Tmpfiles');
        const form = new FormData();
        form.append('file', blob, fileName);
        const res = await fetch('https://tmpfiles.org/api/v1/upload', {
            method: 'POST',
            body: form,
            headers: { 'User-Agent': 'Mozilla/5.0' },
            signal: AbortSignal.timeout(25000)
        });
        const data = await res.json();
        if (data?.data?.url) {
            const directUrl = data.data.url
                .replace('http://', 'https://')
                .replace('tmpfiles.org/', 'tmpfiles.org/dl/');
            dlog('UPLOAD', `Tmpfiles OK -> ${directUrl}`);
            return { url: directUrl, host: 'Tmpfiles' };
        }
        errors.push(`Tmpfiles: HTTP ${res.status}`);
    } catch (e) {
        errors.push(`Tmpfiles: ${e.message || 'failed'}`);
        derr('UPLOAD_TMPFILES', e);
    }

    // 5. Litterbox (72h)
    try {
        dlog('UPLOAD', 'try Litterbox');
        const form = new FormData();
        form.append('reqtype', 'fileupload');
        form.append('time', '72h');
        form.append('fileToUpload', blob, fileName);
        const res = await fetch('https://litterbox.catbox.moe/resources/internals/api.php', {
            method: 'POST',
            body: form,
            headers: { 'User-Agent': 'Mozilla/5.0' },
            signal: AbortSignal.timeout(25000)
        });
        const text = (await res.text()).trim();
        if (res.ok && text.startsWith('http')) {
            dlog('UPLOAD', `Litterbox OK -> ${text}`);
            return { url: text, host: 'Litterbox' };
        }
        errors.push(`Litterbox: HTTP ${res.status}`);
    } catch (e) {
        errors.push(`Litterbox: ${e.message || 'failed'}`);
        derr('UPLOAD_LITTERBOX', e);
    }

    // 6. ImgBB (Images only)
    if (isImage && IMGBB_KEY) {
        try {
            dlog('UPLOAD', 'try ImgBB');
            const form = new FormData();
            form.append('image', buffer.toString('base64'));
            const res = await fetch(`https://api.imgbb.com/1/upload?key=${encodeURIComponent(IMGBB_KEY)}`, {
                method: 'POST',
                body: form,
                headers: { 'User-Agent': 'Mozilla/5.0' },
                signal: AbortSignal.timeout(25000)
            });
            const data = await res.json();
            const imgUrl = data?.data?.url || data?.data?.display_url;
            if (data?.success && imgUrl) {
                dlog('UPLOAD', `ImgBB OK -> ${imgUrl}`);
                return { url: imgUrl, host: 'ImgBB' };
            }
            errors.push(`ImgBB: HTTP ${res.status}`);
        } catch (e) {
            errors.push(`ImgBB: ${e.message || 'failed'}`);
            derr('UPLOAD_IMGBB', e);
        }
    }

    throw new Error(`Failed to upload link (${errors.join(' | ')})`);
}

async function detectItemFromUrl(rawUrl, extraCap = '') {
    const cleanUrl = normalizeMediaUrl(rawUrl);
    if (!cleanUrl) return null;

    // Unambiguous extensions (fast path)
    if (AUDIO_EXT_RE.test(cleanUrl)) {
        return { type: 'audio', url: cleanUrl, label: 'Audio URL' };
    }
    if (VIDEO_EXT_RE.test(cleanUrl)) {
        return { type: 'video', url: cleanUrl, caption: extraCap, label: 'Video URL' };
    }
    if (STICKER_EXT_RE.test(cleanUrl)) {
        return { type: 'sticker', url: cleanUrl, label: 'Sticker URL' };
    }
    if (IMAGE_EXT_RE.test(cleanUrl)) {
        return { type: 'image', url: cleanUrl, caption: extraCap, label: 'Image URL' };
    }

    // Ambiguous (.mpeg, .mpg, .webm, .3gp) or extensionless URLs -> HEAD + partial magic/ffmpeg probe
    let headCt = '';
    try {
        const head = await axios.head(cleanUrl, {
            maxRedirects: 10,
            timeout: 10000,
            headers: { 'User-Agent': 'Mozilla/5.0' }
        });
        headCt = String(head.headers['content-type'] || '').toLowerCase();
        if (headCt.includes('audio/') && !AMBIGUOUS_EXT_RE.test(cleanUrl)) {
            return { type: 'audio', url: cleanUrl, label: 'Audio URL' };
        }
        if (headCt.includes('image/webp')) {
            return { type: 'sticker', url: cleanUrl, label: 'Sticker URL' };
        }
        if (headCt.includes('image/')) {
            return { type: 'image', url: cleanUrl, caption: extraCap, label: 'Image URL' };
        }
    } catch (err) {
        derr('URL_HEAD', err);
    }

    try {
        const sample = await downloadPartialSample(cleanUrl);
        const probed = await probeMediaBuffer(sample.buffer, sample.contentType || headCt, sample.finalUrl || cleanUrl, '');
        dlog('URL_PROBE', `${cleanUrl} -> ${probed.kind} (ct=${sample.contentType || headCt})`);

        if (probed.kind === 'html') {
            if (/drive\.(google|usercontent\.google)\.com/i.test(sample.finalUrl || cleanUrl)) {
                return { type: 'video', url: cleanUrl, caption: extraCap, label: 'Drive Media URL' };
            }
            return { type: 'html', url: cleanUrl, label: 'Webpage' };
        }
        if (probed.kind === 'audio') {
            return { type: 'audio', url: cleanUrl, label: 'Audio URL' };
        }
        if (probed.kind === 'video') {
            return { type: 'video', url: cleanUrl, caption: extraCap, label: 'Video URL' };
        }
        if (probed.kind === 'sticker') {
            return { type: 'sticker', url: cleanUrl, label: 'Sticker URL' };
        }
        if (probed.kind === 'image') {
            return { type: 'image', url: cleanUrl, caption: extraCap, label: 'Image URL' };
        }
    } catch (err) {
        derr('URL_PROBE', err);
    }

    // Fallback hints if remote server blocked partial probe
    if (headCt.includes('audio/') || AMBIGUOUS_EXT_RE.test(cleanUrl)) {
        return { type: 'audio', url: cleanUrl, label: 'Audio URL' };
    }
    if (headCt.includes('video/')) {
        return { type: 'video', url: cleanUrl, caption: extraCap, label: 'Video URL' };
    }

    return { type: 'audio', url: cleanUrl, label: 'Audio URL' };
}

function extractUrls(text) {
    if (!text) return [];
    const matches = text.match(/https?:\/\/[^\s,]+/gi) || [];
    return matches.map((u) => u.replace(/[,;>\]]+$/, '').trim()).filter(Boolean);
}

async function prepareQuotedAudioUpload(rawBuf) {
    try {
        const res = await analyzeAudioAndConvert(rawBuf, false);
        return { buf: res.buffer, ext: 'ogg', mime: 'audio/ogg' };
    } catch {
        try {
            const mp3 = await convertAudioToMp3(rawBuf);
            return { buf: mp3.buffer, ext: 'mp3', mime: 'audio/mpeg' };
        } catch {
            return { buf: rawBuf, ext: 'mp3', mime: 'audio/mpeg' };
        }
    }
}

async function buildItemsFromInput(quoted, restText) {
    if (quoted?.audioMessage) {
        const stream = await downloadContentFromMessage(quoted.audioMessage, 'audio');
        const rawBuf = await streamToBuffer(stream);
        const audioOut = await prepareQuotedAudioUpload(rawBuf);
        const uploaded = await uploadMediaBuffer(audioOut.buf, `mention_${Date.now()}.${audioOut.ext}`, audioOut.mime);
        return [{ type: 'audio', url: uploaded.url, host: uploaded.host, label: 'Voice / Audio' }];
    }

    if (quoted?.imageMessage) {
        const stream = await downloadContentFromMessage(quoted.imageMessage, 'image');
        const buf = await streamToBuffer(stream);
        const uploaded = await uploadMediaBuffer(buf, `mention_${Date.now()}.jpg`, 'image/jpeg');
        return [{
            type: 'image',
            url: uploaded.url,
            host: uploaded.host,
            caption: restText || quoted.imageMessage.caption || '',
            label: 'Image'
        }];
    }

    const videoNode = quoted?.videoMessage || quoted?.ptvMessage;
    if (videoNode) {
        const stream = await downloadContentFromMessage(videoNode, 'video');
        let buf = await streamToBuffer(stream);
        try {
            const conv = await convertVideoToMp4(buf);
            buf = conv.buffer;
        } catch (err) {
            derr('QUOTED_VID_MP4', err);
        }
        const uploaded = await uploadMediaBuffer(buf, `mention_${Date.now()}.mp4`, 'video/mp4');
        return [{
            type: 'video',
            url: uploaded.url,
            host: uploaded.host,
            caption: restText || videoNode.caption || '',
            label: quoted?.ptvMessage ? 'PTV Video' : 'Video'
        }];
    }

    if (quoted?.stickerMessage) {
        const stream = await downloadContentFromMessage(quoted.stickerMessage, 'sticker');
        const buf = await streamToBuffer(stream);
        const uploaded = await uploadMediaBuffer(buf, `mention_${Date.now()}.webp`, 'image/webp');
        return [{ type: 'sticker', url: uploaded.url, host: uploaded.host, label: 'Sticker' }];
    }

    if (quoted?.documentMessage) {
        const mime = String(quoted.documentMessage.mimetype || '').toLowerCase();
        const docName = String(quoted.documentMessage.fileName || '');
        const looksAudio = mime.startsWith('audio/') || AUDIO_EXT_RE.test(docName);
        const looksVideo = mime.startsWith('video/') || VIDEO_EXT_RE.test(docName);
        const looksAmbiguous = AMBIGUOUS_EXT_RE.test(docName) || /mpeg/i.test(mime);
        const looksImage = mime.startsWith('image/') || IMAGE_EXT_RE.test(docName);

        if (looksAudio || looksVideo || looksAmbiguous || looksImage) {
            const stream = await downloadContentFromMessage(quoted.documentMessage, 'document');
            const rawBuf = await streamToBuffer(stream);
            const probed = await probeMediaBuffer(rawBuf, mime, docName, looksAudio ? 'audio' : (looksVideo ? 'video' : ''));

            if (probed.kind === 'audio' || (looksAudio && probed.kind !== 'video')) {
                const audioOut = await prepareQuotedAudioUpload(rawBuf);
                const uploaded = await uploadMediaBuffer(audioOut.buf, `mention_${Date.now()}.${audioOut.ext}`, audioOut.mime);
                return [{ type: 'audio', url: uploaded.url, host: uploaded.host, label: 'Audio' }];
            }
            if (probed.kind === 'video' || looksVideo) {
                let vidBuf = rawBuf;
                try {
                    const conv = await convertVideoToMp4(rawBuf, probed.info);
                    vidBuf = conv.buffer;
                } catch (err) {
                    derr('DOC_VID_MP4', err);
                }
                const uploaded = await uploadMediaBuffer(vidBuf, `mention_${Date.now()}.mp4`, 'video/mp4');
                return [{
                    type: 'video',
                    url: uploaded.url,
                    host: uploaded.host,
                    caption: restText || quoted.documentMessage.caption || '',
                    label: 'Video'
                }];
            }
            if (probed.kind === 'image' || looksImage) {
                const uploaded = await uploadMediaBuffer(rawBuf, `mention_${Date.now()}.jpg`, 'image/jpeg');
                return [{
                    type: 'image',
                    url: uploaded.url,
                    host: uploaded.host,
                    caption: restText || quoted.documentMessage.caption || '',
                    label: 'Image'
                }];
            }
        }
    }

    const quotedText = quoted?.conversation || quoted?.extendedTextMessage?.text || '';
    const combinedText = restText || quotedText;
    const urls = extractUrls(combinedText);

    if (urls.length > 0) {
        const items = [];
        const extraCap = urls.length === 1 ? combinedText.replace(urls[0], '').trim() : '';
        for (const u of urls) {
            const item = await detectItemFromUrl(u, extraCap);
            if (!item) continue;
            if (item.type === 'html') {
                if (urls.length === 1 && !extraCap) {
                    throw new Error('This URL opened a webpage (HTML), not a direct media file. Use a direct audio/video/image link.');
                }
                continue;
            }
            items.push(item);
        }
        if (items.length > 0) return items;
    }

    if (combinedText) {
        return [{ type: 'text', text: combinedText, label: 'Text' }];
    }

    return [];
}

function formatCompactMenu(p) {
    const c = mentionCfg.card;
    const cardState = c.enabled && c.style !== 'off'
        ? `ON • ${c.style.toUpperCase()} (${c.name})`
        : 'OFF';

    return (
        `╭━━〔 *🔔 ᴀᴜᴛᴏ-ᴍᴇɴᴛɪᴏɴ ʀᴇᴘʟʏ* 〕━━╮\n` +
        `┃ *ꜱᴛᴀᴛᴜꜱ:* ${mentionCfg.enabled ? 'ON ✅' : 'OFF ❌'}\n` +
        `┃ *ꜱᴀᴠᴇᴅ:* ${mentionCfg.items.length} items (Random)\n` +
        `┃ *ᴄᴀʀᴅ:* ${cardState}\n` +
        `┃ *ᴡᴀᴠᴇ:* ${mentionCfg.wave ? 'ON ✅' : 'OFF ❌'}\n` +
        `┃ *ᴠɪᴅᴇᴏ:* ${mentionCfg.ptv ? 'PTV (Round) ✅' : 'NORMAL'}\n` +
        `╰━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
        `*◈ ǫᴜɪᴄᴋ ᴄᴏᴍᴍᴀɴᴅꜱ:*\n` +
        `• \`${p}mention on\` / \`off\` — Toggle auto-reply\n` +
        `• \`${p}mention add\` — Add Media or \`url1, url2\`\n` +
        `• \`${p}mention set\` — Replace all with Media/URLs\n` +
        `• \`${p}mention list\` — View saved replies\n` +
        `• \`${p}mention del 1\` — Delete item #1\n` +
        `• \`${p}mention test\` — Preview reply now\n\n` +
        `_Full settings guide: \`${p}mentionset help\`_`
    );
}

function formatConfigInfo(p) {
    const c = mentionCfg.card;
    const thumbShow = !c.thumb ? 'OFF' : (c.thumb === 'auto' ? 'AUTO (menuImage)' : c.thumb);
    return (
        `╭━━〔 *⚙️ ᴍᴇɴᴛɪᴏɴ ꜱᴇᴛᴛɪɴɢꜱ* 〕━━╮\n` +
        `┃ *ꜱᴛᴀᴛᴜꜱ:* ${mentionCfg.enabled ? 'ON ✅' : 'OFF ❌'}\n` +
        `┃ *ᴠɪᴅᴇᴏ ᴍᴏᴅᴇ:* ${mentionCfg.ptv ? 'PTV (Round) ✅' : 'NORMAL'}\n` +
        `┃ *ᴡᴀᴠᴇꜰᴏʀᴍ:* ${mentionCfg.wave ? 'ON ✅' : 'OFF ❌'}\n` +
        `┃\n` +
        `┃ *ᴄᴀʀᴅ:* ${c.enabled ? 'ON ✅' : 'OFF ❌'}\n` +
        `┃ *ꜱᴛʏʟᴇ:* ${c.style.toUpperCase()}\n` +
        `┃ *ɴᴀᴍᴇ:* ${c.name}\n` +
        `┃ *ᴛᴇxᴛ:* ${c.text || `(Contact: ${c.name})`}\n` +
        `┃ *ᴠᴇʀɪꜰɪᴇᴅ:* ${c.verified ? 'ON ✅' : 'OFF ❌'}\n` +
        `┃ *ᴛʜᴜᴍʙ:* ${thumbShow}\n` +
        `┃\n` +
        `┃ *ᴛɪᴛʟᴇ:* ${c.title}\n` +
        `┃ *ʙᴏᴅʏ:* ${c.body || '(auto)'}\n` +
        `┃ *ꜱᴏᴜʀᴄᴇ:* ${c.sourceUrl || '(default)'}\n` +
        `╰━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
        `_Edit guide: \`${p}mentionset help\`_`
    );
}

function formatFullHelp(p) {
    return (
        `╭━━〔 *🛠️ ᴍᴇɴᴛɪᴏɴ ʜᴇʟᴘ ɢᴜɪᴅᴇ* 〕━━╮\n` +
        `┃  Use *${p}mentionset* or *${p}mention set*\n` +
        `╰━━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
        `*1. ᴍᴇɴᴛɪᴏɴ ᴄᴏɴᴛʀᴏʟ*\n` +
        `• \`${p}mention on\`  — Start auto-reply\n` +
        `• \`${p}mention off\` — Stop auto-reply\n` +
        `• \`${p}mention test\` — Preview now\n\n` +
        `*2. ᴀᴅᴅ / ʀᴇᴘʟᴀᴄᴇ ʀᴇᴘʟʏ*\n` +
        `• \`${p}mention add\`\n` +
        `  ↳ Reply to Voice, Song, Video, Image,\n` +
        `    Sticker, or paste \`url1, url2\`\n` +
        `  ↳ Supports Catbox, Drive, Dropbox,\n` +
        `    GitHub, Uguu, Tmpfiles & direct URLs\n` +
        `  ↳ Auto-converts .mpeg/audio & video→MP4\n` +
        `• \`${p}mentionset\`\n` +
        `  ↳ Same as add, but replaces old items\n` +
        `• \`${p}mention list\` — Show saved list\n` +
        `• \`${p}mention del 1\` — Delete item #1\n` +
        `• \`${p}mention clear\` — Delete everything\n\n` +
        `*3. ᴠɪᴅᴇᴏ & ᴀᴜᴅɪᴏ ᴍᴏᴅᴇ*\n` +
        `• \`${p}mentionset ptv on\`  — Round video note\n` +
        `• \`${p}mentionset ptv off\` — Normal video\n` +
        `• \`${p}mentionset wave on\` — Voice waveform ON\n` +
        `• \`${p}mentionset wave off\` — Voice waveform OFF\n\n` +
        `*4. ᴛᴏᴘ ᴄᴀʀᴅ ꜱᴛʏʟᴇ*\n` +
        `• \`${p}mentionset card on\` / \`off\`\n` +
        `  ↳ Show or hide the card on top\n` +
        `• \`${p}mentionset style status\`\n` +
        `  ↳ Verified Business • Status + photo _(default)_\n` +
        `• \`${p}mentionset style contact\`\n` +
        `  ↳ Contact icon card _(no photo)_\n` +
        `• \`${p}mentionset style text\`\n` +
        `  ↳ Text status card + photo\n` +
        `• \`${p}mentionset style adreply\`\n` +
        `  ↳ Link preview card _(title/body/link)_\n` +
        `• \`${p}mentionset style reply\`\n` +
        `  ↳ Normal reply to who tagged you\n` +
        `• \`${p}mentionset style off\`\n` +
        `  ↳ No card (media only)\n\n` +
        `*5. ᴄᴀʀᴅ ᴇᴅɪᴛ (Name, Text, Photo)*\n` +
        `• \`${p}mentionset name NORA X MD\`\n` +
        `  ↳ Change the Contact name\n` +
        `• \`${p}mentionset text <msg>\`\n` +
        `  ↳ Custom text _(\`reset\` = default)_\n` +
        `• \`${p}mentionset thumb <url>\`\n` +
        `  ↳ Set photo _(or reply to a photo)_\n` +
        `• \`${p}mentionset thumb auto\` — Bot menu photo\n` +
        `• \`${p}mentionset thumb off\`  — Hide photo\n` +
        `• \`${p}mentionset verified on\` / \`off\`\n` +
        `  ↳ Blue Verified badge toggle\n\n` +
        `*6. ᴏɴʟʏ ꜰᴏʀ "adreply" ꜱᴛʏʟᴇ*\n` +
        `• \`${p}mentionset title <text>\`\n` +
        `• \`${p}mentionset body <text>\` _(\`reset\` = auto)_\n` +
        `• \`${p}mentionset source <url>\`\n\n` +
        `*7. ᴄʜᴇᴄᴋ & ʀᴇꜱᴇᴛ*\n` +
        `• \`${p}mentionset config\` — View saved settings\n` +
        `• \`${p}mentionset resetcard\` — Reset card, wave & PTV`
    );
}

async function handleSettings(sock, msg, settingKey, rawVal, quoted, { reply, prefix }) {
    const from = msg.key.remoteJid;
    const p = prefix || '.';
    const key = settingKey.toLowerCase();
    const val = String(rawVal || '').trim();
    const valLow = val.toLowerCase();

    if (key === 'help') {
        return reply(formatFullHelp(p));
    }

    if (key === 'config' || key === 'info') {
        return reply(formatConfigInfo(p));
    }

    if (key === 'resetcard') {
        mentionCfg.wave = DEFAULT_MENTION.wave;
        mentionCfg.ptv = DEFAULT_MENTION.ptv;
        mentionCfg.card = { ...DEFAULT_MENTION.card };
        clearThumbCache();
        saveMentionCfg();
        return reply('✅ *ᴄᴀʀᴅ, ᴡᴀᴠᴇꜰᴏʀᴍ & ᴠɪᴅᴇᴏ ᴘᴛᴠ ʀᴇꜱᴇᴛ ᴛᴏ ᴅᴇꜰᴀᴜʟᴛ!*');
    }

    // Nested `.mentionset card <subkey> <value>` forwarding
    if (key === 'card') {
        const parts = val.split(/\s+/).filter(Boolean);
        const first = (parts[0] || '').toLowerCase();
        if (first === 'on' || first === 'off') {
            mentionCfg.card.enabled = first === 'on';
            saveMentionCfg();
            return reply(`✅ *ᴍᴇɴᴛɪᴏɴ ᴄᴀʀᴅ:* ${mentionCfg.card.enabled ? 'ON ✅' : 'OFF ❌'}`);
        }
        if (first === 'reset') {
            return handleSettings(sock, msg, 'resetcard', '', quoted, { reply, prefix });
        }
        if (SETTING_KEYS.has(first) && first !== 'card') {
            return handleSettings(sock, msg, first, parts.slice(1).join(' '), quoted, { reply, prefix });
        }
        return reply(
            `⚠️ *Usage:* \`${p}mentionset card on/off\` or \`${p}mentionset style status\`\n` +
            `_See all options: \`${p}mentionset help\`_`
        );
    }

    if (key === 'ptv') {
        if (valLow === 'on' || valLow === 'off') {
            mentionCfg.ptv = valLow === 'on';
            saveMentionCfg();
            return reply(
                mentionCfg.ptv
                    ? '✅ *ᴠɪᴅᴇᴏ ᴍᴏᴅᴇ:* PTV (Round Video Note)'
                    : '✅ *ᴠɪᴅᴇᴏ ᴍᴏᴅᴇ:* NORMAL'
            );
        }
        return reply(
            `⚠️ *Choose ON or OFF:*\n` +
            `• \`${p}mentionset ptv on\` — Round video note\n` +
            `• \`${p}mentionset ptv off\` — Normal video`
        );
    }

    if (key === 'wave') {
        if (valLow === 'on' || valLow === 'off') {
            mentionCfg.wave = valLow === 'on';
            saveMentionCfg();
            return reply(`✅ *ᴀᴜᴅɪᴏ ᴡᴀᴠᴇꜰᴏʀᴍ:* ${mentionCfg.wave ? 'ON ✅' : 'OFF ❌'}`);
        }
        return reply(`⚠️ *Usage:* \`${p}mentionset wave on\` or \`${p}mentionset wave off\``);
    }

    if (key === 'verified') {
        if (valLow === 'on' || valLow === 'off') {
            mentionCfg.card.verified = valLow === 'on';
            saveMentionCfg();
            return reply(`✅ *ᴠᴇʀɪꜰɪᴇᴅ ʙᴜꜱɪɴᴇꜱꜱ ʙᴀᴅɢᴇ (0@):* ${mentionCfg.card.verified ? 'ON ✅' : 'OFF ❌'}`);
        }
        return reply(`⚠️ *Usage:* \`${p}mentionset verified on\` or \`${p}mentionset verified off\``);
    }

    if (key === 'style') {
        if (!VALID_CARD_STYLES.includes(valLow)) {
            return reply(
                `⚠️ *Invalid style! Choose one:*\n` +
                `\`status\` • \`contact\` • \`text\` • \`adreply\` • \`reply\` • \`off\`\n` +
                `_Ex: \`${p}mentionset style status\`_`
            );
        }
        mentionCfg.card.style = valLow;
        mentionCfg.card.enabled = valLow !== 'off';
        saveMentionCfg();
        return reply(`✅ *ᴍᴇɴᴛɪᴏɴ ᴄᴀʀᴅ ꜱᴛʏʟᴇ:* *${valLow.toUpperCase()}*`);
    }

    if (key === 'name') {
        if (!val) {
            return reply(`⚠️ *Provide a contact name!*\n_Ex: \`${p}mentionset name NORA X MD\`_`);
        }
        mentionCfg.card.name = val;
        mentionCfg.card.text = '';
        mentionCfg.card.enabled = true;
        saveMentionCfg();
        return reply(`✅ *ᴄᴀʀᴅ ɴᴀᴍᴇ ᴜᴘᴅᴀᴛᴇᴅ:* 👤 Contact: *${val}*`);
    }

    if (key === 'text') {
        if (!val) {
            return reply(`⚠️ *Provide custom card text or \`reset\`!*\n_Ex: \`${p}mentionset text Hey there!\`_`);
        }
        mentionCfg.card.text = valLow === 'reset' || valLow === 'clear' || valLow === 'default' ? '' : val;
        mentionCfg.card.enabled = true;
        saveMentionCfg();
        return reply(
            mentionCfg.card.text
                ? `✅ *ᴄᴀʀᴅ ᴛᴇxᴛ ᴜᴘᴅᴀᴛᴇᴅ:* ${mentionCfg.card.text}`
                : `✅ *ᴄᴀʀᴅ ᴛᴇxᴛ ʀᴇꜱᴇᴛ!* (Now: 👤 Contact: *${mentionCfg.card.name}*)`
        );
    }

    if (key === 'title') {
        if (!val) {
            return reply(`⚠️ *Provide a card title!*\n_Ex: \`${p}mentionset title WhatsApp Business\`_`);
        }
        mentionCfg.card.title = val;
        saveMentionCfg();
        return reply(`✅ *ᴄᴀʀᴅ ᴛɪᴛʟᴇ ᴜᴘᴅᴀᴛᴇᴅ:* *${val}*`);
    }

    if (key === 'body') {
        if (!val) {
            return reply(`⚠️ *Provide a body text or \`reset\`!*\n_Ex: \`${p}mentionset body NORA X MD • Verified\`_`);
        }
        mentionCfg.card.body = valLow === 'reset' || valLow === 'clear' || valLow === 'default' ? '' : val;
        saveMentionCfg();
        return reply(
            mentionCfg.card.body
                ? `✅ *ᴄᴀʀᴅ ʙᴏᴅʏ ᴜᴘᴅᴀᴛᴇᴅ:* ${mentionCfg.card.body}`
                : '✅ *ᴄᴀʀᴅ ʙᴏᴅʏ ʀᴇꜱᴇᴛ ᴛᴏ ᴀᴜᴛᴏ!*'
        );
    }

    if (key === 'source') {
        if (!/^https?:\/\/\S+/i.test(val)) {
            return reply(`⚠️ *Provide a valid URL!*\n_Ex: \`${p}mentionset source https://whatsapp.com/...\`_`);
        }
        mentionCfg.card.sourceUrl = val;
        saveMentionCfg();
        return reply(`✅ *ᴄᴀʀᴅ ꜱᴏᴜʀᴄᴇ ᴜʀʟ ᴜᴘᴅᴀᴛᴇᴅ:*\n${val}`);
    }

    if (key === 'thumb' || key === 'dp' || key === 'img' || key === 'image') {
        if (valLow === 'off' || valLow === 'none' || valLow === 'remove') {
            mentionCfg.card.thumb = '';
            clearThumbCache();
            saveMentionCfg();
            return reply('✅ *ᴄᴀʀᴅ ᴛʜᴜᴍʙɴᴀɪʟ:* OFF');
        }
        if (valLow === 'auto' || valLow === 'default' || valLow === 'reset') {
            mentionCfg.card.thumb = 'auto';
            clearThumbCache();
            saveMentionCfg();
            return reply('✅ *ᴄᴀʀᴅ ᴛʜᴜᴍʙɴᴀɪʟ:* AUTO (menuImage)');
        }
        if (/^https?:\/\/\S+/i.test(val)) {
            mentionCfg.card.thumb = normalizeMediaUrl(val.split(/\s+/)[0]);
            clearThumbCache();
            saveMentionCfg();
            return reply(`✅ *ᴄᴀʀᴅ ᴛʜᴜᴍʙɴᴀɪʟ ᴜᴘᴅᴀᴛᴇᴅ ꜱᴜᴄᴄᴇꜱꜱꜰᴜʟʟʏ!*\n*🔗 ᴜʀʟ:* ${mentionCfg.card.thumb}`);
        }

        let imgNode = null;
        let imgType = 'image';
        if (quoted?.imageMessage) {
            imgNode = quoted.imageMessage;
            imgType = 'image';
        } else if (quoted?.documentMessage && String(quoted.documentMessage.mimetype || '').startsWith('image/')) {
            imgNode = quoted.documentMessage;
            imgType = 'document';
        }

        if (!imgNode) {
            return reply(
                `⚠️ *Reply to an image with \`${p}mentionset thumb\` or give a URL!*\n` +
                `_Ex: \`${p}mentionset thumb https://files.catbox.moe/abc.jpg\`_\n` +
                `_Reset: \`${p}mentionset thumb auto\` | Hide: \`${p}mentionset thumb off\`_`
            );
        }

        await sock.sendMessage(from, { react: { text: '⏳', key: msg.key } });
        try {
            const stream = await downloadContentFromMessage(imgNode, imgType);
            const rawBuf = await streamToBuffer(stream);
            const jpgBuf = await resizeThumbToJpeg(rawBuf).catch(() => rawBuf);
            const uploaded = await uploadMediaBuffer(jpgBuf, `mention_thumb_${Date.now()}.jpg`, 'image/jpeg');
            mentionCfg.card.thumb = uploaded.url;
            cachedThumbBuf = jpgBuf.length <= 100 * 1024 ? jpgBuf : null;
            cachedThumbUrl = cachedThumbBuf ? uploaded.url : '';
            saveMentionCfg();
            await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            return reply(`✅ *ᴄᴀʀᴅ ᴛʜᴜᴍʙɴᴀɪʟ ᴜᴘᴅᴀᴛᴇᴅ ꜱᴜᴄᴄᴇꜱꜱꜰᴜʟʟʏ!*\n*🔗 ᴜʀʟ:* ${uploaded.url}`);
        } catch (err) {
            derr('THUMB_UPLOAD', err);
            await sock.sendMessage(from, { react: { text: '❌', key: msg.key } });
            return reply(`❌ *ᴛʜᴜᴍʙ ᴇʀʀᴏʀ:* ${err.message}`);
        }
    }

    return reply(formatCompactMenu(p));
}

const recentCooldown = new Map();
const processedMsgIds = new Set();
let lastPickedIdx = -1;

function checkDuplicateOrCooling(chatJid, senderDigits, msgId) {
    if (msgId && processedMsgIds.has(msgId)) return { blocked: true, reason: `duplicate msgId=${msgId}` };
    const key = `${chatJid}:${senderDigits || 'unknown'}`;
    const now = Date.now();
    const last = recentCooldown.get(key) || 0;
    const diff = now - last;
    if (diff < 1500) return { blocked: true, reason: `cooldown (${diff}ms < 1500ms)` };
    return { blocked: false, reason: '' };
}

function markTriggered(chatJid, senderDigits, msgId) {
    const key = `${chatJid}:${senderDigits || 'unknown'}`;
    recentCooldown.set(key, Date.now());
    if (msgId) {
        processedMsgIds.add(msgId);
        if (processedMsgIds.size > 300) {
            processedMsgIds.delete(processedMsgIds.values().next().value);
        }
    }
    if (recentCooldown.size > 300) {
        recentCooldown.delete(recentCooldown.keys().next().value);
    }
}

function pickRandomItem(items) {
    if (items.length === 1) return { item: items[0], idx: 0 };
    let idx = Math.floor(Math.random() * items.length);
    if (idx === lastPickedIdx) {
        idx = (idx + 1) % items.length;
    }
    lastPickedIdx = idx;
    return { item: items[idx], idx };
}

async function handleMentionCommand(sock, msg, args, ctx, isMentionSetAlias = false) {
    const { reply, isOwner, prefix } = ctx;
    const p = prefix || '.';
    const rawSub = (args[0] || '').toLowerCase();
    const sub = isMentionSetAlias && !rawSub ? 'set' : rawSub;

    dlog('CMD', `cmd=${isMentionSetAlias ? 'mentionset' : 'mention'} | sub=${sub || 'menu'} | isOwner=${isOwner} | args=${JSON.stringify(args)}`);

    if (!isOwner) return reply('⚠️ *ᴏɴʟʏ ᴏᴡɴᴇʀ / ꜱᴜᴅᴏ ᴄᴀɴ ᴄᴏɴꜰɪɢᴜʀᴇ ᴍᴇɴᴛɪᴏɴ ʀᴇᴘʟʏ!*');

    const from = msg.key.remoteJid;
    const root = unwrapMsg(msg.message);
    const quoted = unwrapMsg(extractContextInfo(root)?.quotedMessage);

    // Direct setting subcommands on `.mentionset <setting> ...` or `.mention <setting> ...`
    if (SETTING_KEYS.has(sub)) {
        return handleSettings(sock, msg, sub, args.slice(1).join(' '), quoted, ctx);
    }

    // `.mention set <setting> ...` (e.g. `.mention set help`, `.mention set ptv on`, `.mention set name NORA X MD`)
    if (sub === 'set' && args[1]) {
        const nextKey = args[1].toLowerCase();
        const isStandaloneSetting = STANDALONE_SETTING_KEYS.has(nextKey);
        const isThumbQuoteSetting = ['thumb', 'dp', 'img', 'image'].includes(nextKey) && (quoted?.imageMessage || quoted?.documentMessage);
        if (SETTING_KEYS.has(nextKey) && (isStandaloneSetting || isThumbQuoteSetting || args.length >= 3)) {
            return handleSettings(sock, msg, nextKey, args.slice(2).join(' '), quoted, ctx);
        }
    }

    if (sub === 'on') {
        mentionCfg.enabled = true;
        saveMentionCfg();
        return reply(`✅ *ᴀᴜᴛᴏ-ᴍᴇɴᴛɪᴏɴ ʀᴇᴘʟʏ:* ON (${mentionCfg.items.length} saved)`);
    }

    if (sub === 'off') {
        mentionCfg.enabled = false;
        saveMentionCfg();
        return reply('❌ *ᴀᴜᴛᴏ-ᴍᴇɴᴛɪᴏɴ ʀᴇᴘʟʏ:* OFF');
    }

    if (sub === 'test') {
        if (!mentionCfg.items.length) {
            return reply(`⚠️ *ɴᴏ ᴍᴇɴᴛɪᴏɴ ʀᴇᴘʟɪᴇꜱ ꜱᴀᴠᴇᴅ!* Use \`${p}mention add\`.`);
        }
        await sock.sendMessage(from, { react: { text: '⏳', key: msg.key } });
        try {
            const { item: chosen, idx } = pickRandomItem(mentionCfg.items);
            dlog('TEST', `item #${idx + 1}/${mentionCfg.items.length}`, JSON.stringify(chosen));
            await sendChosenItem(sock, from, chosen, msg);
            await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            return;
        } catch (err) {
            derr('TEST', err);
            await sock.sendMessage(from, { react: { text: '❌', key: msg.key } });
            return reply(`❌ *ᴍᴇɴᴛɪᴏɴ ᴛᴇꜱᴛ ᴇʀʀᴏʀ:* ${err.message}`);
        }
    }

    if (sub === 'add') {
        const restText = args.slice(1).join(' ').trim();
        await sock.sendMessage(from, { react: { text: '⏳', key: msg.key } });
        try {
            const newItems = await buildItemsFromInput(quoted, restText);
            if (!newItems.length) {
                await sock.sendMessage(from, { react: { text: '⚠️', key: msg.key } });
                return reply(
                    `⚠️ *ʀᴇᴘʟʏ ᴛᴏ ᴀ ᴠᴏɪᴄᴇ / ꜱᴏɴɢ / ɪᴍᴀɢᴇ / ᴠɪᴅᴇᴏ / ꜱᴛɪᴄᴋᴇʀ ᴏʀ ɢɪᴠᴇ ᴛᴇxᴛ / ᴜʀʟꜱ!*\n` +
                    `_Ex: \`${p}mention add url1, url2, url3\`_`
                );
            }

            for (const it of newItems) {
                const { host, label, ...cleanItem } = it;
                mentionCfg.items.push(cleanItem);
            }
            mentionCfg.enabled = true;
            saveMentionCfg();

            await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });

            if (newItems.length === 1) {
                const it = newItems[0];
                const urlLine = it.url ? `\n*🔗 ᴜʀʟ:* ${it.url}` : '';
                return reply(
                    `✅ *ᴍᴇɴᴛɪᴏɴ ᴜᴘᴅᴀᴛᴇᴅ ꜱᴜᴄᴄᴇꜱꜱꜰᴜʟʟʏ!*${urlLine}\n` +
                    `*📦 ᴛᴏᴛᴀʟ ꜱᴀᴠᴇᴅ:* ${mentionCfg.items.length}`
                );
            }

            const summary = newItems
                .map((it, idx) => `*${idx + 1}.* [${it.type.toUpperCase()}] ${it.url || it.text}`)
                .join('\n');

            return reply(
                `✅ *ᴍᴇɴᴛɪᴏɴ ᴜᴘᴅᴀᴛᴇᴅ ꜱᴜᴄᴄᴇꜱꜱꜰᴜʟʟʏ!* (${newItems.length} added • Total: *${mentionCfg.items.length}*)\n\n${summary}`
            );
        } catch (err) {
            derr('ADD', err);
            await sock.sendMessage(from, { react: { text: '❌', key: msg.key } });
            return reply(`❌ *ᴍᴇɴᴛɪᴏɴ ᴇʀʀᴏʀ:* ${err.message}`);
        }
    }

    if (sub === 'set') {
        const restText = (isMentionSetAlias && rawSub !== 'set' ? args : args.slice(1)).join(' ').trim();

        // Compact menu when `.mention set` or `.mentionset` is called with no input
        if (!restText && !quoted) {
            return reply(formatCompactMenu(p));
        }

        await sock.sendMessage(from, { react: { text: '⏳', key: msg.key } });
        try {
            const newItems = await buildItemsFromInput(quoted, restText);
            if (!newItems.length) {
                await sock.sendMessage(from, { react: { text: '⚠️', key: msg.key } });
                return reply(formatCompactMenu(p));
            }

            mentionCfg.items = newItems.map(({ host, label, ...cleanItem }) => cleanItem);
            mentionCfg.enabled = true;
            saveMentionCfg();

            await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });

            if (newItems.length === 1) {
                const it = newItems[0];
                const urlLine = it.url ? `\n*🔗 ᴜʀʟ:* ${it.url}` : '';
                return reply(`✅ *ᴍᴇɴᴛɪᴏɴ ᴜᴘᴅᴀᴛᴇᴅ ꜱᴜᴄᴄᴇꜱꜱꜰᴜʟʟʏ!*${urlLine}`);
            }

            const summary = newItems
                .map((it, idx) => `*${idx + 1}.* [${it.type.toUpperCase()}] ${it.url || it.text}`)
                .join('\n');

            return reply(`✅ *ᴍᴇɴᴛɪᴏɴ ᴜᴘᴅᴀᴛᴇᴅ ꜱᴜᴄᴄᴇꜱꜱꜰᴜʟʟʏ!* (${newItems.length} items)\n\n${summary}`);
        } catch (err) {
            derr('SET', err);
            await sock.sendMessage(from, { react: { text: '❌', key: msg.key } });
            return reply(`❌ *ᴍᴇɴᴛɪᴏɴ ᴇʀʀᴏʀ:* ${err.message}`);
        }
    }

    if (sub === 'list') {
        if (!mentionCfg.items.length) {
            return reply(`⚠️ *ɴᴏ ᴍᴇɴᴛɪᴏɴ ʀᴇᴘʟɪᴇꜱ ꜱᴀᴠᴇᴅ!* Use \`${p}mention add\`.`);
        }
        const lines = mentionCfg.items.map((it, i) => {
            const detail = it.type === 'text'
                ? it.text.slice(0, 35)
                : (it.url || it.mediaUrl || '');
            return `*${i + 1}.* [${it.type.toUpperCase()}] ${detail}`;
        }).join('\n');

        return reply(
            `╭━━〔 *📋 ꜱᴀᴠᴇᴅ ᴍᴇɴᴛɪᴏɴ ʀᴇᴘʟɪᴇꜱ (${mentionCfg.items.length})* 〕━━╮\n\n` +
            `${lines}\n\n` +
            `_Delete one: \`${p}mention del <number>\`_\n` +
            `_Clear all: \`${p}mention clear\`_`
        );
    }

    if (sub === 'del' || sub === 'delete' || sub === 'remove') {
        const idx = parseInt(args[1], 10) - 1;
        if (isNaN(idx) || idx < 0 || idx >= mentionCfg.items.length) {
            return reply(`⚠️ *Provide a valid number (1-${mentionCfg.items.length})!*`);
        }
        const removed = mentionCfg.items.splice(idx, 1)[0];
        saveMentionCfg();
        return reply(`🗑️ *ʀᴇᴍᴏᴠᴇᴅ #${idx + 1} (${removed.type.toUpperCase()})!* Remaining: *${mentionCfg.items.length}*`);
    }

    if (sub === 'clear' || sub === 'reset') {
        mentionCfg.items = [];
        mentionCfg.enabled = false;
        saveMentionCfg();
        return reply('🗑️ *ᴀʟʟ ᴍᴇɴᴛɪᴏɴ ʀᴇᴘʟɪᴇꜱ ᴄʟᴇᴀʀᴇᴅ & ᴅɪꜱᴀʙʟᴇᴅ!*');
    }

    // Fallback: if called as `.mentionset <url1, url2>` or replying to media, replace items
    if (isMentionSetAlias) {
        return handleMentionCommand(sock, msg, ['set', ...args], ctx, false);
    }

    return reply(formatCompactMenu(p));
}

module.exports = [
    {
        command: 'mention',
        aliases: ['automent', 'mentionreply', 'tagreply'],
        category: 'group',

        async before(sock, msg) {
            const from = msg?.key?.remoteJid || 'none';
            if (!from.endsWith('@g.us')) return false;

            const msgId = msg?.key?.id ? String(msg.key.id) : '';
            if (!mentionCfg.enabled || !mentionCfg.items.length) return false;
            if (!msg?.message || msg?.key?.fromMe) return false;
            if (msgId.startsWith('BAE5')) return false;

            const root = unwrapMsg(msg.message);
            if (!root) return false;

            const text = extractText(root);
            const ctx = extractContextInfo(root);
            const mentionedJids = Array.isArray(ctx.mentionedJid) ? ctx.mentionedJid : [];
            const hasAllKeyword = /(^|\s)@(all|everyone|here)\b/i.test(text);

            if (!mentionedJids.length && !hasAllKeyword) return false;

            const senderJid = msg.key.participant || msg.key.participantAlt || from;
            const senderDigits = cleanDigits(senderJid);

            const { ownerNums, isOwnerTagged, meta } = await resolveOwnerAndCheckTag(
                sock,
                from,
                mentionedJids
            );

            let isMassTag = false;
            if (!isOwnerTagged && !hasAllKeyword && mentionedJids.length >= 5) {
                const groupMeta = meta || (await getGroupMetaCached(sock, from));
                const totalMembers = groupMeta?.participants?.length || 0;
                if (totalMembers > 0 && mentionedJids.length >= Math.max(5, Math.floor(totalMembers * 0.6))) {
                    isMassTag = true;
                }
            }

            dlog('CHECK', `sender=${senderJid} | ownerOrSudoTag=${isOwnerTagged} | all=${hasAllKeyword} | mass=${isMassTag} | targetNums=[${[...ownerNums].join(', ')}]`);

            if (!isOwnerTagged && !hasAllKeyword && !isMassTag) return false;

            const guard = checkDuplicateOrCooling(from, senderDigits, msgId);
            if (guard.blocked) {
                dlog('SKIP', guard.reason);
                return false;
            }

            const { item: chosen, idx } = pickRandomItem(mentionCfg.items);
            dlog('PICK', `item #${idx + 1}/${mentionCfg.items.length}`, JSON.stringify(chosen));

            try {
                const sent = await sendChosenItem(sock, from, chosen, msg);
                if (sent) {
                    markTriggered(from, senderDigits, msgId);
                    dlog('DONE', `reply triggered for ${senderJid} in ${from}`);
                    return true;
                }
                return false;
            } catch (err) {
                derr('SEND', err);
                return false;
            }
        },

        async execute(sock, msg, args, ctx) {
            return handleMentionCommand(sock, msg, args, ctx, false);
        }
    },
    {
        command: 'mentionset',
        aliases: ['setmention', 'mset'],
        category: 'group',

        async execute(sock, msg, args, ctx) {
            return handleMentionCommand(sock, msg, args, ctx, true);
        }
    }
];
