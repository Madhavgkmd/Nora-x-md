const axios = require('axios');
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

const IMGBB_KEY = (process.env.IMGBB_API_KEY || '').trim();
const DEFAULT_THUMB_URL = 'https://files.catbox.moe/6vit0z.png';
const DEFAULT_SOURCE_URL = 'https://whatsapp.com/channel/0029Vb9YZFR4IBh98euQMO1E';
const GROUP_META_TTL_MS = 60 * 1000;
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

// Compute 64-bar WhatsApp audio waveform (values 0..100) from 1kHz mono s16le PCM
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

// Convert audio to OGG Opus PTT + optionally compute real 64-bar waveform & exact duration
async function analyzeAudioAndConvert(inputBuffer, withWave = true) {
    const id = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const inPath = path.join(os.tmpdir(), `mention_in_${id}.audio`);
    const outPath = path.join(os.tmpdir(), `mention_out_${id}.ogg`);

    try {
        await fs.writeFile(inPath, inputBuffer);
        dlog('FFMPEG', `start bin=${FFMPEG_BIN} | inBytes=${inputBuffer.length}`);

        const { stderr } = await execFileAsync(
            FFMPEG_BIN,
            [
                '-y', '-i', inPath,
                '-vn',
                '-c:a', 'libopus',
                '-b:a', '48k',
                '-ar', '48000',
                '-ac', '1',
                '-f', 'ogg',
                outPath
            ],
            { timeout: 25000 }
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

        dlog('FFMPEG', `done outBytes=${outBuf.length} | seconds=${seconds} | hasWave=${Boolean(waveform)}`);
        return { buffer: outBuf, seconds, waveform };
    } finally {
        await fs.remove(inPath).catch(() => {});
        await fs.remove(outPath).catch(() => {});
    }
}

// Resize any image to a tiny 160x160 square JPEG (~6-12 KB) to save RAM & render cleanly
async function resizeThumbToJpeg(inputBuffer) {
    const id = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const inPath = path.join(os.tmpdir(), `mthumb_in_${id}.img`);
    const outPath = path.join(os.tmpdir(), `mthumb_out_${id}.jpg`);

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
            { timeout: 15000 }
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
    return raw;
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
        const res = await axios.get(thumbUrl, {
            responseType: 'arraybuffer',
            timeout: 15000,
            headers: { 'User-Agent': 'Mozilla/5.0' }
        });
        const rawBuf = Buffer.from(res.data);

        let finalBuf = null;
        try {
            finalBuf = await resizeThumbToJpeg(rawBuf);
        } catch (rErr) {
            derr('THUMB_RESIZE', rErr);
            if (rawBuf.length <= 100 * 1024) {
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

function getFallbackAudioMime(url, contentType = '') {
    const ct = String(contentType || '').toLowerCase();
    if (ct.includes('ogg') || ct.includes('opus') || /\.(ogg|opus)(\?|$)/i.test(url)) {
        return { mimetype: 'audio/ogg; codecs=opus', ptt: true };
    }
    if (ct.includes('mp4') || ct.includes('m4a') || ct.includes('aac') || /\.(m4a|aac)(\?|$)/i.test(url)) {
        return { mimetype: 'audio/mp4', ptt: false };
    }
    if (ct.includes('wav') || /\.wav(\?|$)/i.test(url)) {
        return { mimetype: 'audio/wav', ptt: false };
    }
    return { mimetype: 'audio/mpeg', ptt: false };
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

async function sendChosenItem(sock, from, chosen, quotedMsg) {
    const itemUrl = chosen.url || chosen.mediaUrl || '';
    dlog('SEND', `type=${chosen.type} | url=${itemUrl || 'none'} | hasText=${Boolean(chosen.text)}`);

    if (chosen.type === 'audio' && itemUrl) {
        let audioPayload = null;
        let mime = 'audio/ogg; codecs=opus';
        let ptt = true;
        let seconds = 0;
        let waveform = null;

        try {
            dlog('AUDIO_DL', `GET ${itemUrl}`);
            const res = await axios.get(itemUrl, {
                responseType: 'arraybuffer',
                timeout: 30000,
                headers: { 'User-Agent': 'Mozilla/5.0' }
            });
            const rawBuf = Buffer.from(res.data);
            dlog('AUDIO_DL', `HTTP ${res.status} | ct=${res.headers['content-type']} | bytes=${rawBuf.length}`);

            try {
                const converted = await analyzeAudioAndConvert(rawBuf, mentionCfg.wave);
                audioPayload = converted.buffer;
                seconds = converted.seconds;
                waveform = converted.waveform;
                mime = 'audio/ogg; codecs=opus';
                ptt = true;
            } catch (ffErr) {
                derr('FFMPEG', ffErr);
                const fb = getFallbackAudioMime(itemUrl, res.headers['content-type']);
                audioPayload = rawBuf;
                mime = fb.mimetype;
                ptt = fb.ptt;
                dlog('AUDIO_FALLBACK', `using raw buffer | mime=${mime} | ptt=${ptt}`);
            }
        } catch (dlErr) {
            derr('AUDIO_DL', dlErr);
            const fb = getFallbackAudioMime(itemUrl);
            audioPayload = { url: itemUrl };
            mime = fb.mimetype;
            ptt = fb.ptt;
            dlog('AUDIO_FALLBACK', `using direct url | mime=${mime} | ptt=${ptt}`);
        }

        const content = {
            audio: audioPayload,
            mimetype: mime,
            ptt,
            ...(seconds > 0 ? { seconds } : {}),
            ...(waveform ? { waveform } : {})
        };

        const sent = await sendWithCardFallback(sock, from, content, quotedMsg);
        dlog('SEND_OK', `audio sent msgId=${sent?.key?.id || 'unknown'} | sec=${seconds} | wave=${Boolean(waveform)}`);
        return sent;
    }

    if (chosen.type === 'image' && itemUrl) {
        const sent = await sendWithCardFallback(
            sock,
            from,
            {
                image: { url: itemUrl },
                ...(chosen.caption ? { caption: chosen.caption } : {})
            },
            quotedMsg
        );
        dlog('SEND_OK', `image sent msgId=${sent?.key?.id || 'unknown'}`);
        return sent;
    }

    if (chosen.type === 'video' && itemUrl) {
        const isPtv = Boolean(mentionCfg.ptv);
        const videoPayload = {
            video: { url: itemUrl },
            mimetype: 'video/mp4',
            ...(isPtv
                ? { ptv: true }
                : (chosen.caption ? { caption: chosen.caption } : {}))
        };

        let sent;
        try {
            sent = await sendWithCardFallback(sock, from, videoPayload, quotedMsg);
        } catch (vErr) {
            if (isPtv) {
                derr('SEND_PTV', vErr);
                // Fallback to normal video if WhatsApp/Baileys rejects PTV for this file/URL
                sent = await sendWithCardFallback(
                    sock,
                    from,
                    {
                        video: { url: itemUrl },
                        mimetype: 'video/mp4',
                        ...(chosen.caption ? { caption: chosen.caption } : {})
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

    if (chosen.type === 'sticker' && itemUrl) {
        const sent = await sendWithCardFallback(
            sock,
            from,
            { sticker: { url: itemUrl } },
            quotedMsg
        );
        dlog('SEND_OK', `sticker sent msgId=${sent?.key?.id || 'unknown'}`);
        return sent;
    }

    if (chosen.text) {
        const sent = await sendWithCardFallback(
            sock,
            from,
            { text: chosen.text },
            quotedMsg
        );
        dlog('SEND_OK', `text sent msgId=${sent?.key?.id || 'unknown'}`);
        return sent;
    }

    dlog('SEND_SKIP', 'chosen item has no valid url or text:', JSON.stringify(chosen));
    return null;
}

// 5-Tier Uploader: Catbox -> Uguu -> Tmpfiles -> Litterbox -> ImgBB
async function uploadMediaBuffer(buffer, fileName, mime) {
    const blob = new Blob([buffer], { type: mime || 'application/octet-stream' });
    const isImage = /\.(jpe?g|png|webp|gif|bmp)$/i.test(fileName);
    const errors = [];

    // 1. Catbox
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

    // 2. Uguu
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

    // 3. Tmpfiles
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

    // 4. Litterbox (72h)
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

    // 5. ImgBB (Images only)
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
    const cleanUrl = rawUrl.replace(/[,;]+$/, '').trim();
    if (!/^https?:\/\/\S+/i.test(cleanUrl)) return null;

    if (/\.(ogg|opus|mp3|m4a|wav|aac)(\?|$)/i.test(cleanUrl)) {
        return { type: 'audio', url: cleanUrl, label: 'Voice URL' };
    }
    if (/\.(mp4|mov|webm|mkv)(\?|$)/i.test(cleanUrl)) {
        return { type: 'video', url: cleanUrl, caption: extraCap, label: 'Video URL' };
    }
    if (/\.(webp)(\?|$)/i.test(cleanUrl)) {
        return { type: 'sticker', url: cleanUrl, label: 'Sticker URL' };
    }
    if (/\.(jpe?g|png|gif)(\?|$)/i.test(cleanUrl)) {
        return { type: 'image', url: cleanUrl, caption: extraCap, label: 'Image URL' };
    }

    try {
        const head = await axios.head(cleanUrl, {
            timeout: 10000,
            headers: { 'User-Agent': 'Mozilla/5.0' }
        });
        const ct = String(head.headers['content-type'] || '').toLowerCase();
        if (ct.includes('audio')) return { type: 'audio', url: cleanUrl, label: 'Voice URL' };
        if (ct.includes('video')) return { type: 'video', url: cleanUrl, caption: extraCap, label: 'Video URL' };
        if (ct.includes('webp')) return { type: 'sticker', url: cleanUrl, label: 'Sticker URL' };
        if (ct.includes('image')) return { type: 'image', url: cleanUrl, caption: extraCap, label: 'Image URL' };
    } catch (err) {
        derr('URL_HEAD', err);
    }

    return { type: 'audio', url: cleanUrl, label: 'Voice URL' };
}

function extractUrls(text) {
    if (!text) return [];
    const matches = text.match(/https?:\/\/[^\s,]+/gi) || [];
    return matches.map((u) => u.replace(/[,;]+$/, '').trim()).filter(Boolean);
}

async function buildItemsFromInput(quoted, restText) {
    if (quoted?.audioMessage) {
        const stream = await downloadContentFromMessage(quoted.audioMessage, 'audio');
        const rawBuf = await streamToBuffer(stream);
        const buf = await analyzeAudioAndConvert(rawBuf, false).then((r) => r.buffer).catch(() => rawBuf);
        const uploaded = await uploadMediaBuffer(buf, `mention_${Date.now()}.ogg`, 'audio/ogg');
        return [{ type: 'audio', url: uploaded.url, host: uploaded.host, label: 'Voice Note' }];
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
        const buf = await streamToBuffer(stream);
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
        if (mime.startsWith('audio/')) {
            const stream = await downloadContentFromMessage(quoted.documentMessage, 'document');
            const rawBuf = await streamToBuffer(stream);
            const buf = await analyzeAudioAndConvert(rawBuf, false).then((r) => r.buffer).catch(() => rawBuf);
            const uploaded = await uploadMediaBuffer(buf, `mention_${Date.now()}.ogg`, 'audio/ogg');
            return [{ type: 'audio', url: uploaded.url, host: uploaded.host, label: 'Voice Note' }];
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
            if (item) items.push(item);
        }
        return items;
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
        mentionCfg.card.text = ''; // Switch back to "Contact: <name>"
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
            mentionCfg.card.thumb = val.split(/\s+/)[0];
            clearThumbCache();
            saveMentionCfg();
            return reply(`✅ *ᴄᴀʀᴅ ᴛʜᴜᴍʙɴᴀɪʟ ᴜᴘᴅᴀᴛᴇᴅ!*\n*🔗 ᴜʀʟ:* ${mentionCfg.card.thumb}`);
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
            return reply(`✅ *ᴄᴀʀᴅ ᴛʜᴜᴍʙɴᴀɪʟ ꜱᴀᴠᴇᴅ (${uploaded.host})!*\n*🔗 ᴜʀʟ:* ${uploaded.url}`);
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
                const hostTag = it.host ? ` (${it.host})` : '';
                const urlLine = it.url ? `\n*🔗 ᴜʀʟ:* ${it.url}` : '';
                return reply(
                    `✅ *ᴀᴅᴅᴇᴅ ${it.label.toUpperCase()}${hostTag}!*${urlLine}\n` +
                    `*📦 ᴛᴏᴛᴀʟ ꜱᴀᴠᴇᴅ:* ${mentionCfg.items.length}`
                );
            }

            const summary = newItems
                .map((it, idx) => `*${idx + 1}.* [${it.type.toUpperCase()}] ${it.url || it.text}`)
                .join('\n');

            return reply(
                `✅ *ᴀᴅᴅᴇᴅ ${newItems.length} ɪᴛᴇᴍꜱ!* (Total saved: *${mentionCfg.items.length}*)\n\n${summary}`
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
                const hostTag = it.host ? ` (${it.host})` : '';
                const urlLine = it.url ? `\n*🔗 ᴜʀʟ:* ${it.url}` : '';
                return reply(`✅ *ᴍᴇɴᴛɪᴏɴ ${it.label.toUpperCase()} ꜱᴇᴛ${hostTag} & ᴇɴᴀʙʟᴇᴅ!*${urlLine}`);
            }

            const summary = newItems
                .map((it, idx) => `*${idx + 1}.* [${it.type.toUpperCase()}] ${it.url || it.text}`)
                .join('\n');

            return reply(`✅ *ᴍᴇɴᴛɪᴏɴ ${newItems.length} ɪᴛᴇᴍꜱ ꜱᴇᴛ & ᴇɴᴀʙʟᴇᴅ!*\n\n${summary}`);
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
