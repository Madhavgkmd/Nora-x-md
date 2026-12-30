// File: plugins/downloader/yt.js
const axios = require('axios');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');

const ytLib = require('../../lib/scraper/yt');
const ytsLib = require('../../lib/scraper/yts');


let NodeID3 = null;
try {
    NodeID3 = require('node-id3');
} catch {
    console.warn('⚠️ [YT] node-id3 not installed. Add "node-id3": "^0.2.6" to package.json for ID3 tags.');
}

let baileys = {};
try {
    baileys = require('@whiskeysockets/baileys');
} catch {
    try {
        baileys = require('baileys');
    } catch {}
}
const { decryptPollVote, jidNormalizedUser } = baileys;

const DEFAULT_FOOTER = '_ᴘᴏᴡᴇʀᴇᴅ ʙʏ ɴᴏʀᴀ x ᴍᴅ_';
const DEFAULT_OWNER_NAME = 'Madhav';
const DEFAULT_ALBUM_NAME = 'nora x md';
const CALM_ERROR = 'Something went wrong. Please try again in a moment.';
const MAX_RETRIES = 2;
const MAX_VIDEO_BYTES = 1024 * 1024 * 1024;      // 1 GB max cap
const DOC_THRESHOLD_BYTES = 60 * 1024 * 1024;    // <= 60 MB video, > 60 MB document
const MAX_AUDIO_BYTES = 100 * 1024 * 1024;       // 100 MB cap for audio
const POLL_TTL_MS = 10 * 60 * 1000;              // Poll valid for 10 mins
const CHROME_UA = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Mobile Safari/537.36';

const ipv4Agent = new https.Agent({ family: 4, keepAlive: false });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const YOUTUBE_HOSTS = new Set([
    'youtube.com',
    'www.youtube.com',
    'm.youtube.com',
    'music.youtube.com',
    'youtu.be',
    'www.youtu.be'
]);

const pendingPolls = new Map();
const handledVoteIds = new Set();
const activeDownloads = new Set();

function savePendingPoll(pollId, payload) {
    const timer = setTimeout(() => pendingPolls.delete(pollId), POLL_TTL_MS);
    if (typeof timer.unref === 'function') timer.unref();
    pendingPolls.set(pollId, {
        ...payload,
        consumed: false,
        usedOptions: new Set(),
        timer
    });
    if (pendingPolls.size > 100) {
        const oldest = pendingPolls.keys().next().value;
        const old = pendingPolls.get(oldest);
        if (old?.timer) clearTimeout(old.timer);
        pendingPolls.delete(oldest);
    }
}

function sha256Hex(text) {
    return crypto.createHash('sha256').update(String(text)).digest('hex');
}

const toSmallCaps = (text) => {
    const map = {
        'a': 'ᴀ', 'b': 'ʙ', 'c': 'ᴄ', 'd': 'ᴅ', 'e': 'ᴇ', 'f': 'ꜰ', 'g': 'ɢ', 'h': 'ʜ',
        'i': 'ɪ', 'j': 'ᴊ', 'k': 'ᴋ', 'l': 'ʟ', 'm': 'ᴍ', 'n': 'ɴ', 'o': 'ᴏ', 'p': 'ᴘ',
        'q': 'ǫ', 'r': 'ʀ', 's': 'ꜱ', 't': 'ᴛ', 'u': 'ᴜ', 'v': 'ᴠ', 'w': 'ᴡ', 'x': 'x',
        'y': 'ʏ', 'z': 'ᴢ'
    };
    return String(text || '').toLowerCase().split('').map((c) => map[c] || c).join('');
};

function cleanTitle(name) {
    return String(name || 'YouTube Video')
        .replace(/\s*[\(\[]\s*(?:\d{3,4}p|4k|2k|8k)(?:[^)\]]*)?[\)\]]/gi, '')
        .replace(/\s+/g, ' ')
        .trim() || 'YouTube Video';
}

function cleanFileName(name) {
    return cleanTitle(name)
        .replace(/[\\/:*?"<>|\r\n]+/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 100) || 'YouTube_Media';
}

function extractYoutubeId(text = '') {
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
        return /^[\w-]{11}$/.test(id || '') ? id : null;
    } catch {
        return null;
    }
}

function extractYoutubeUrl(text = '') {
    const id = extractYoutubeId(text);
    return id ? `https://www.youtube.com/watch?v=${id}` : null;
}

async function fetchThumbnailBuffer(thumbUrl, ytUrl = '') {
    const candidates = [];
    if (thumbUrl && /^https?:\/\//i.test(thumbUrl)) candidates.push(thumbUrl);
    const id = extractYoutubeId(ytUrl);
    if (id) {
        candidates.push(`https://i.ytimg.com/vi/${id}/hqdefault.jpg`);
        candidates.push(`https://i.ytimg.com/vi/${id}/mqdefault.jpg`);
    }

    for (const url of candidates) {
        try {
            const res = await axios.get(url, {
                responseType: 'arraybuffer',
                timeout: 10000,
                httpsAgent: ipv4Agent,
                headers: { 'User-Agent': CHROME_UA }
            });
            const mime = String(res.headers['content-type'] || 'image/jpeg').split(';')[0].trim().toLowerCase();
            const buf = Buffer.from(res.data || '');
            if (buf.length > 1000 && mime.startsWith('image/')) {
                return { buffer: buf, mime };
            }
        } catch {}
    }
    return null;
}

function writeAudioId3Tags(filePath, { title, artist, album, thumb }) {
    if (!NodeID3) return false;
    try {
        const tags = {
            title: String(title || 'YouTube Audio'),
            artist: String(artist || toSmallCaps(DEFAULT_OWNER_NAME)),
            album: String(album || toSmallCaps(DEFAULT_ALBUM_NAME)),
            year: String(new Date().getFullYear())
        };
        if (thumb?.buffer) {
            tags.image = {
                mime: thumb.mime || 'image/jpeg',
                type: { id: 3, name: 'front cover' },
                description: 'Cover',
                imageBuffer: thumb.buffer
            };
        }
        return NodeID3.update(tags, filePath) || NodeID3.write(tags, filePath);
    } catch (err) {
        console.warn('⚠️ [ID3 TAG ERROR]:', err.message);
        return false;
    }
}

// Local search via lib/yts.js (auto-detects export function & response format)
async function searchYts(query) {
    const fn =
        typeof ytsLib === 'function'
            ? ytsLib
            : ytsLib?.yts || ytsLib?.search || ytsLib?.searchYouTube || ytsLib?.ytSearch || ytsLib?.default;

    if (typeof fn !== 'function') {
        throw new Error('lib/yts.js does not export a search function');
    }

    const raw = await fn(query);
    const list = Array.isArray(raw)
        ? raw
        : Array.isArray(raw?.result)
            ? raw.result
            : Array.isArray(raw?.videos)
                ? raw.videos
                : Array.isArray(raw?.all)
                    ? raw.all
                    : [];

    const normalized = list
        .map((v) => {
            const id = v?.videoId || v?.id || extractYoutubeId(v?.url || '');
            const url = v?.url || (id ? `https://www.youtube.com/watch?v=${id}` : null);
            if (!url) return null;
            return {
                id,
                url,
                title: v?.title || 'YouTube Video',
                thumbnail: v?.thumbnail || v?.image || (id ? `https://i.ytimg.com/vi/${id}/hqdefault.jpg` : null),
                channel: v?.channel || v?.author?.name || (typeof v?.author === 'string' ? v.author : 'YouTube'),
                duration: v?.duration?.timestamp || v?.timestamp || (typeof v?.duration === 'string' ? v.duration : 'N/A'),
                ago: v?.ago || v?.published || v?.uploaded || ''
            };
        })
        .filter(Boolean);

    if (!normalized.length) throw new Error('empty');
    return normalized;
}

async function fetchQuickTitle(ytUrl) {
    try {
        if (typeof ytLib?.YtInfo === 'function') {
            const info = await ytLib.YtInfo(ytUrl);
            if (info?.title) return cleanTitle(info.title);
        }
    } catch {}
    try {
        const { data } = await axios.get(
            `https://www.youtube.com/oembed?url=${encodeURIComponent(ytUrl)}&format=json`,
            { timeout: 6000, httpsAgent: ipv4Agent }
        );
        if (data?.title) return cleanTitle(data.title);
    } catch {}
    return null;
}

async function downloadStreamToTemp(url, ext = 'mp4', maxBytes = MAX_VIDEO_BYTES) {
    const tempPath = path.join(os.tmpdir(), `nora_yt_${Date.now()}_${Math.floor(Math.random() * 10000)}.${ext}`);
    const reqHeaders = {
        'User-Agent': CHROME_UA,
        'Accept': '*/*'
    };

    try {
        const host = new URL(url).hostname;
        if (/ytdownloader\.tech$/i.test(host)) {
            reqHeaders['Origin'] = 'https://ytdownloader.tech';
            reqHeaders['Referer'] = 'https://ytdownloader.tech/';
        }
    } catch {}

    const res = await axios.get(url, {
        responseType: 'stream',
        timeout: 60000,
        maxRedirects: 5,
        httpsAgent: ipv4Agent,
        headers: reqHeaders
    });

    const contentType = String(res.headers['content-type'] || '').toLowerCase();
    if (contentType.includes('application/json') || contentType.includes('text/html')) {
        res.data.destroy();
        throw new Error(`Unexpected content-type: ${contentType}`);
    }

    const writer = fs.createWriteStream(tempPath);
    let total = 0;

    return await new Promise((resolve, reject) => {
        let settled = false;
        let idleTimer = null;

        const resetIdle = () => {
            if (idleTimer) clearTimeout(idleTimer);
            idleTimer = setTimeout(() => fail(new Error('stream_stall_timeout')), 45000);
        };

        const clearIdle = () => {
            if (idleTimer) clearTimeout(idleTimer);
            idleTimer = null;
        };

        const fail = (err) => {
            if (settled) return;
            settled = true;
            clearIdle();
            if (!res.data.destroyed) res.data.destroy();
            writer.destroy();
            fsp.unlink(tempPath).catch(() => {});
            reject(err);
        };

        resetIdle();

        res.data.on('data', (chunk) => {
            resetIdle();
            total += chunk.length;
            if (total > maxBytes) {
                fail(new Error(`file_too_large:${(total / (1024 * 1024)).toFixed(1)}`));
            }
        });

        res.data.on('error', fail);
        writer.on('error', fail);

        writer.on('finish', () => {
            if (settled) return;
            settled = true;
            clearIdle();
            if (total < 4096) {
                fsp.unlink(tempPath).catch(() => {});
                return reject(new Error(`downloaded_file_too_small:${total}`));
            }
            resolve({ tempPath, size: total });
        });

        res.data.pipe(writer);
    });
}

// Local scraper download via lib/yt.js
async function fetchAndDownloadWithRetry({ targetUrl, fallbackTitle, type, ext, maxBytes, quality, onTitle }) {
    let lastErr = null;
    let titleUpdated = false;

    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
        try {
            let data;
            if (type === 'audio') {
                data = typeof ytLib.ytmp3 === 'function'
                    ? await ytLib.ytmp3(targetUrl, quality || 128)
                    : await ytLib.youtube(targetUrl, 'mp3', quality || 128);
            } else {
                data = typeof ytLib.ytmp4 === 'function'
                    ? await ytLib.ytmp4(targetUrl, quality || 1080)
                    : await ytLib.youtube(targetUrl, 'mp4', quality || 1080);
            }

            if (!data?.status || !data?.url) {
                throw new Error(data?.error || `empty_${type}_url`);
            }

            const title = cleanTitle(data.title || fallbackTitle);
            const thumbnail = data.thumbnail || null;

            if (!titleUpdated && typeof onTitle === 'function') {
                titleUpdated = true;
                await onTitle(title);
            }

            const downloaded = await downloadStreamToTemp(data.url, ext, maxBytes);
            return { ...downloaded, title, thumbnail };
        } catch (err) {
            lastErr = err;
            const msgStr = String(err?.message || '');
            if (msgStr.startsWith('file_too_large:') || err?.code === 'ENOSPC' || /ENOSPC/i.test(msgStr)) {
                throw err;
            }
            if (attempt < MAX_RETRIES) {
                console.warn(`[${type.toUpperCase()}] lib/yt attempt ${attempt}/${MAX_RETRIES} failed (${msgStr}), retrying...`);
                await sleep(1500);
            }
        }
    }
    throw lastErr || new Error(`${type}_download_failed`);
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

async function sendCalmError(sock, from, msg, statusMsg = null, err = null, tag = 'YT') {
    if (err) console.error(`[${tag}]:`, err?.message || err);
    try {
        if (msg?.key) await sock.sendMessage(from, { react: { text: '❌', key: msg.key } }).catch(() => {});
        let text = `*${CALM_ERROR}*`;
        if (String(err?.message || '').startsWith('file_too_large:')) {
            const mb = String(err.message).split(':')[1];
            text = `*File exceeds 1 GB limit (${mb} MB).*`;
        } else if (err?.code === 'ENOSPC' || /ENOSPC/i.test(String(err?.message || ''))) {
            text = `*Server disk space is full for this file size.*`;
        }
        if (statusMsg?.key) {
            await sock.sendMessage(from, { text, edit: statusMsg.key });
        } else {
            await sock.sendMessage(from, { text }, msg ? { quoted: msg } : {});
        }
    } catch {}
}

async function downloadAndSendBestVideo(sock, from, targetUrl, fallbackTitle, footerText, quotedMsg = null) {
    const footer = (footerText || DEFAULT_FOOTER).trim();
    const statusMsg = await sock.sendMessage(
        from,
        { text: `*ɴᴏʀᴀ ᴅᴏᴡɴʟᴏᴀᴅɪɴɢ : ${toSmallCaps(cleanTitle(fallbackTitle || 'YouTube Video'))}*` },
        quotedMsg ? { quoted: quotedMsg } : {}
    );

    let tempPath = null;
    try {
        const result = await fetchAndDownloadWithRetry({
            targetUrl,
            fallbackTitle: fallbackTitle || 'YouTube Video',
            type: 'video',
            ext: 'mp4',
            quality: 1080,
            maxBytes: MAX_VIDEO_BYTES,
            onTitle: async (title) => {
                if (!fallbackTitle || fallbackTitle === 'YouTube Video') {
                    await sock.sendMessage(from, {
                        text: `*ɴᴏʀᴀ ᴅᴏᴡɴʟᴏᴀᴅɪɴɢ : ${toSmallCaps(title)}*`,
                        edit: statusMsg.key
                    }).catch(() => {});
                }
            }
        });

        tempPath = result.tempPath;
        const caption = `*${result.title}*\n\n${footer}`;
        const sendOpts = quotedMsg ? { quoted: quotedMsg } : {};

        if (result.size > DOC_THRESHOLD_BYTES) {
            await sock.sendMessage(
                from,
                {
                    document: { url: tempPath },
                    mimetype: 'video/mp4',
                    fileName: `${cleanFileName(result.title)}.mp4`,
                    caption
                },
                sendOpts
            );
        } else {
            await sock.sendMessage(
                from,
                {
                    video: { url: tempPath },
                    mimetype: 'video/mp4',
                    caption
                },
                sendOpts
            );
        }

        await sock.sendMessage(from, {
            text: `*ɴᴏʀᴀ ᴅᴏᴡɴʟᴏᴀᴅᴇᴅ : ${toSmallCaps(result.title)}*`,
            edit: statusMsg.key
        }).catch(() => {});
    } catch (err) {
        await sendCalmError(sock, from, quotedMsg, statusMsg, err, 'YT');
    } finally {
        if (tempPath) fsp.unlink(tempPath).catch(() => {});
    }
}

async function downloadAndSendAudio(sock, from, targetUrl, fallbackTitle, quotedMsg = null, existingStatusMsg = null, metaOpts = {}) {
    const statusMsg = existingStatusMsg || await sock.sendMessage(
        from,
        { text: `*ɴᴏʀᴀ ᴅᴏᴡɴʟᴏᴀᴅɪɴɢ : ${toSmallCaps(cleanTitle(fallbackTitle || 'YouTube Audio'))}*` },
        quotedMsg ? { quoted: quotedMsg } : {}
    );

    let tempPath = null;
    try {
        const result = await fetchAndDownloadWithRetry({
            targetUrl,
            fallbackTitle: fallbackTitle || 'YouTube Audio',
            type: 'audio',
            ext: 'mp3',
            quality: 128,
            maxBytes: MAX_AUDIO_BYTES,
            onTitle: async (title) => {
                if (!fallbackTitle || fallbackTitle === 'YouTube Audio') {
                    await sock.sendMessage(from, {
                        text: `*ɴᴏʀᴀ ᴅᴏᴡɴʟᴏᴀᴅɪɴɢ : ${toSmallCaps(title)}*`,
                        edit: statusMsg.key
                    }).catch(() => {});
                }
            }
        });

        tempPath = result.tempPath;

        const artistTag = toSmallCaps(metaOpts.ownerName || DEFAULT_OWNER_NAME);
        const albumTag = toSmallCaps(metaOpts.albumName || DEFAULT_ALBUM_NAME);
        const thumb = await fetchThumbnailBuffer(metaOpts.thumbnail || result.thumbnail, targetUrl);
        writeAudioId3Tags(tempPath, {
            title: result.title,
            artist: artistTag,
            album: albumTag,
            thumb
        });

        await sock.sendMessage(
            from,
            {
                audio: { url: tempPath },
                mimetype: 'audio/mpeg',
                ptt: false,
                fileName: `${cleanFileName(result.title)}.mp3`
            },
            quotedMsg ? { quoted: quotedMsg } : {}
        );

        await sock.sendMessage(from, {
            text: `*ɴᴏʀᴀ ᴅᴏᴡɴʟᴏᴀᴅᴇᴅ : ${toSmallCaps(result.title)}*`,
            edit: statusMsg.key
        }).catch(() => {});
    } catch (err) {
        await sendCalmError(sock, from, quotedMsg, statusMsg, err, 'YTA');
    } finally {
        if (tempPath) fsp.unlink(tempPath).catch(() => {});
    }
}

async function sendFormatPoll(sock, from, video, footerText, quotedMsg = null, ownerName = DEFAULT_OWNER_NAME) {
    const fmtOptions = ['🎬 Video', '🎵 Audio (MP3)'];
    const pollTitle = cleanTitle(video.title || 'Select Format').slice(0, 85);

    const sent = await sock.sendMessage(
        from,
        {
            poll: {
                name: pollTitle,
                values: fmtOptions,
                selectableCount: 1
            }
        },
        quotedMsg ? { quoted: quotedMsg } : {}
    );

    const pollId = sent?.key?.id;
    const encKey = sent?.message?.messageContextInfo?.messageSecret;
    if (pollId) {
        savePendingPoll(pollId, {
            pollId,
            kind: 'format',
            from,
            video,
            footerText,
            ownerName,
            encKey,
            optionHashes: fmtOptions.map(sha256Hex)
        });
    }
}

function buildSearchPollOption(video, index) {
    const channel = String(video.channel || video.author || 'YouTube').trim().slice(0, 28);
    const dur = String(video.duration || video.timestamp || 'N/A').trim();
    const ago = String(video.ago || video.uploaded || '').trim();
    const meta = ago ? `⏱️ ${dur} | 📅 ${ago}` : `⏱️ ${dur}`;
    const prefix = `${index + 1}. `;
    const suffix = `\n👤 ${channel}\n${meta}`;
    const maxTitleLen = Math.max(18, 96 - prefix.length - suffix.length);
    const rawTitle = String(video.title || 'YouTube Video').replace(/\s+/g, ' ').trim();
    const shortTitle = rawTitle.length > maxTitleLen
        ? `${rawTitle.slice(0, maxTitleLen - 1)}…`
        : rawTitle;
    return `${prefix}${shortTitle}${suffix}`;
}

function normalizeJidSafe(j) {
    if (!j) return null;
    try {
        return typeof jidNormalizedUser === 'function' ? jidNormalizedUser(j) : j.replace(/:\d+@/, '@');
    } catch {
        return j;
    }
}

function tryDecryptPollVote(vote, pollMsgId, encKey, creatorCandidates, voterCandidates) {
    if (typeof decryptPollVote !== 'function' || !encKey) return null;
    for (const pollCreatorJid of creatorCandidates) {
        for (const voterJid of voterCandidates) {
            try {
                const res = decryptPollVote(vote, {
                    pollCreatorJid,
                    pollMsgId,
                    pollEncKey: encKey,
                    voterJid
                });
                if (res?.selectedOptions?.length) return res.selectedOptions;
            } catch {}
        }
    }
    return null;
}

async function handlePollSelection(sock, pollData, selectedIdx, quotedMsg = null) {
    const ownerName = pollData.ownerName || DEFAULT_OWNER_NAME;

    if (pollData.kind === 'search') {
        if (pollData.consumed) return;
        const video = pollData.results[selectedIdx];
        if (!video?.url) return;

        pollData.consumed = true;
        if (pollData.timer) clearTimeout(pollData.timer);
        pendingPolls.delete(pollData.pollId);

        await sendFormatPoll(sock, pollData.from, video, pollData.footerText, quotedMsg, ownerName);
        return;
    }

    if (pollData.kind === 'song_search') {
        if (pollData.usedOptions.has(selectedIdx)) return;
        const video = pollData.results[selectedIdx];
        if (!video?.url) return;

        const lockKey = `${pollData.from}:${pollData.pollId}:${selectedIdx}`;
        if (activeDownloads.has(lockKey)) return;

        pollData.usedOptions.add(selectedIdx);
        if (pollData.usedOptions.size >= pollData.results.length) {
            if (pollData.timer) clearTimeout(pollData.timer);
            pendingPolls.delete(pollData.pollId);
        }

        activeDownloads.add(lockKey);
        try {
            await downloadAndSendAudio(sock, pollData.from, video.url, video.title, quotedMsg, null, {
                ownerName,
                thumbnail: video.thumbnail || video.image || null
            });
        } finally {
            activeDownloads.delete(lockKey);
        }
        return;
    }

    if (pollData.kind === 'format') {
        if (pollData.usedOptions.has(selectedIdx)) return;

        const lockKey = `${pollData.from}:${pollData.pollId}:${selectedIdx}`;
        if (activeDownloads.has(lockKey)) return;

        pollData.usedOptions.add(selectedIdx);
        if (pollData.usedOptions.size >= 2) {
            if (pollData.timer) clearTimeout(pollData.timer);
            pendingPolls.delete(pollData.pollId);
        }

        activeDownloads.add(lockKey);
        try {
            const { video, footerText } = pollData;
            if (selectedIdx === 0) {
                await downloadAndSendBestVideo(sock, pollData.from, video.url, video.title, footerText, quotedMsg);
            } else if (selectedIdx === 1) {
                await downloadAndSendAudio(sock, pollData.from, video.url, video.title, quotedMsg, null, {
                    ownerName,
                    thumbnail: video.thumbnail || video.image || null
                });
            }
        } finally {
            activeDownloads.delete(lockKey);
        }
    }
}

async function processPollUpdateMessage(sock, msg) {
    if (!pendingPolls.size) return false;
    const root = unwrapMessage(msg?.message);
    const pollUpdate = root?.pollUpdateMessage;
    if (!pollUpdate?.vote || !pollUpdate?.pollCreationMessageKey?.id) return false;

    const msgId = msg?.key?.id;
    if (msgId && handledVoteIds.has(msgId)) return true;

    const pollMsgId = pollUpdate.pollCreationMessageKey.id;
    const pollData = pendingPolls.get(pollMsgId);
    if (!pollData) return false;

    const from = msg.key.remoteJid;
    if (pollData.from !== from) return false;

    const creatorCandidates = [
        normalizeJidSafe(sock?.user?.id),
        normalizeJidSafe(sock?.user?.lid),
        normalizeJidSafe(pollUpdate.pollCreationMessageKey.participant)
    ].filter(Boolean);

    const voterCandidates = [
        normalizeJidSafe(msg.key.fromMe ? sock?.user?.id : msg.key.participant),
        normalizeJidSafe(msg.key.fromMe ? sock?.user?.lid : msg.key.participantPn),
        normalizeJidSafe(msg.key.remoteJid)
    ].filter(Boolean);

    const selectedHashes = tryDecryptPollVote(
        pollUpdate.vote,
        pollMsgId,
        pollData.encKey,
        [...new Set(creatorCandidates)],
        [...new Set(voterCandidates)]
    );

    if (!selectedHashes?.length) return false;

    if (msgId) {
        handledVoteIds.add(msgId);
        if (handledVoteIds.size > 200) handledVoteIds.clear();
    }

    const newIndices = [];
    for (const h of selectedHashes) {
        const pickedHex = Buffer.from(h).toString('hex');
        const idx = pollData.optionHashes.indexOf(pickedHex);
        if (idx !== -1 && !pollData.usedOptions.has(idx)) {
            newIndices.push(idx);
        }
    }

    if (!newIndices.length) return true;

    for (const idx of newIndices) {
        await handlePollSelection(sock, pollData, idx, null);
    }
    return true;
}

function ensurePollListener(sock) {
    if (!sock?.ev || sock.__noraYtPollHooked) return;
    sock.__noraYtPollHooked = true;
    sock.ev.on('messages.upsert', async ({ messages }) => {
        if (!pendingPolls.size || !Array.isArray(messages)) return;
        for (const m of messages) {
            try {
                await processPollUpdateMessage(sock, m);
            } catch {}
        }
    });
}

async function handlePollOrReply(sock, msg) {
    if (!pendingPolls.size) return false;
    ensurePollListener(sock);

    const handledVote = await processPollUpdateMessage(sock, msg);
    if (handledVote) return true;

    const root = unwrapMessage(msg?.message);
    const ext = root?.extendedTextMessage;
    const stanzaId = ext?.contextInfo?.stanzaId;
    if (!stanzaId || !pendingPolls.has(stanzaId)) return false;

    const pollData = pendingPolls.get(stanzaId);
    if (pollData.from !== msg.key.remoteJid) return false;

    const body = (ext?.text || '').trim();
    if (!/^\d+$/.test(body)) return false;

    const idx = parseInt(body, 10) - 1;
    const maxLen = pollData.kind === 'format' ? 2 : pollData.results.length;
    if (idx < 0 || idx >= maxLen) return false;

    await handlePollSelection(sock, pollData, idx, msg);
    return true;
}

module.exports = [
    {
        command: 'yt',
        aliases: ['ytv', 'ytmp4', 'video'],
        category: 'downloader',

        async before(sock, msg) {
            return handlePollOrReply(sock, msg);
        },

        async execute(sock, msg, args, { reply, prefix, footerText, activeSettings }) {
            const from = msg.key.remoteJid;
            const raw = args.join(' ').trim() || getQuotedText(msg);
            const ownerName = activeSettings?.ownerName || DEFAULT_OWNER_NAME;

            if (!raw) {
                return reply(
                    `*Provide a YouTube link or search query*\n` +
                    `_Ex: ${prefix || '.'}yt https://youtu.be/..._\n` +
                    `_Ex: ${prefix || '.'}yt imitadora funk_`
                );
            }

            ensurePollListener(sock);
            await sock.sendMessage(from, { react: { text: '⏳', key: msg.key } });

            try {
                let targetUrl = extractYoutubeUrl(raw);
                let videoTitle = null;
                let videoThumb = null;

                if (!targetUrl) {
                    const results = await searchYts(raw);
                    targetUrl = results[0]?.url;
                    videoTitle = results[0]?.title;
                    videoThumb = results[0]?.thumbnail || results[0]?.image || null;
                    if (!targetUrl) throw new Error('empty_search');
                } else {
                    videoTitle = await fetchQuickTitle(targetUrl);
                }

                await sendFormatPoll(
                    sock,
                    from,
                    { url: targetUrl, title: videoTitle || 'YouTube Media', thumbnail: videoThumb },
                    footerText,
                    msg,
                    ownerName
                );

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch (err) {
                await sendCalmError(sock, from, msg, null, err, 'YT');
            }
        }
    },
    {
        command: 'play',
        aliases: ['yta', 'ytmp3', 'audio'],
        category: 'downloader',
        async execute(sock, msg, args, { reply, prefix, activeSettings }) {
            const from = msg.key.remoteJid;
            const query = args.join(' ').trim() || getQuotedText(msg);
            const ownerName = activeSettings?.ownerName || DEFAULT_OWNER_NAME;

            if (!query) {
                return reply(
                    `*Provide a Song Name or YouTube Link*\n` +
                    `_Ex: ${prefix || '.'}play kiliye kiliye_\n` +
                    `_Ex: ${prefix || '.'}yta https://youtu.be/..._`
                );
            }

            const directUrl = extractYoutubeUrl(query);
            if (directUrl) {
                const quickTitle = await fetchQuickTitle(directUrl);
                return downloadAndSendAudio(sock, from, directUrl, quickTitle, msg, null, { ownerName });
            }

            const statusMsg = await sock.sendMessage(
                from,
                { text: `*ɴᴏʀᴀ ꜱᴇᴀʀᴄʜɪɴɢ : ${toSmallCaps(query)}*` },
                { quoted: msg }
            );

            try {
                const results = await searchYts(query);
                const targetUrl = results[0]?.url;
                const fullTitle = results[0]?.title;
                const thumb = results[0]?.thumbnail || results[0]?.image || null;
                if (!targetUrl) throw new Error('empty');

                if (fullTitle) {
                    await sock.sendMessage(from, {
                        text: `*ɴᴏʀᴀ ᴅᴏᴡɴʟᴏᴀᴅɪɴɢ : ${toSmallCaps(cleanTitle(fullTitle))}*`,
                        edit: statusMsg.key
                    }).catch(() => {});
                }

                await downloadAndSendAudio(sock, from, targetUrl, fullTitle, msg, statusMsg, {
                    ownerName,
                    thumbnail: thumb
                });
            } catch (err) {
                await sendCalmError(sock, from, msg, statusMsg, err, 'PLAY');
            }
        }
    },
    {
        command: 'song',
        aliases: ['songs', 'songsearch'],
        category: 'downloader',
        async execute(sock, msg, args, { reply, prefix, footerText, activeSettings }) {
            const from = msg.key.remoteJid;
            const query = args.join(' ').trim() || getQuotedText(msg);
            const ownerName = activeSettings?.ownerName || DEFAULT_OWNER_NAME;

            if (!query) {
                return reply(
                    `*Provide a song name or YouTube link*\n` +
                    `_Ex: ${prefix || '.'}song kiliye kiliye_\n` +
                    `_Ex: ${prefix || '.'}song https://youtu.be/..._`
                );
            }

            const directUrl = extractYoutubeUrl(query);
            if (directUrl) {
                const quickTitle = await fetchQuickTitle(directUrl);
                return downloadAndSendAudio(sock, from, directUrl, quickTitle, msg, null, { ownerName });
            }

            ensurePollListener(sock);
            await sock.sendMessage(from, { react: { text: '🎵', key: msg.key } });

            try {
                const results = (await searchYts(query)).slice(0, 8);
                const pollOptions = results.map((v, i) => buildSearchPollOption(v, i));

                const sent = await sock.sendMessage(
                    from,
                    {
                        poll: {
                            name: 'Song Search Results',
                            values: pollOptions,
                            selectableCount: 0
                        }
                    },
                    { quoted: msg }
                );

                const pollId = sent?.key?.id;
                const encKey = sent?.message?.messageContextInfo?.messageSecret;
                if (pollId) {
                    savePendingPoll(pollId, {
                        pollId,
                        kind: 'song_search',
                        from,
                        results,
                        footerText,
                        ownerName,
                        encKey,
                        optionHashes: pollOptions.map(sha256Hex)
                    });
                }

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch (err) {
                await sendCalmError(sock, from, msg, null, err, 'SONG');
            }
        }
    },
    {
        command: 'yts',
        aliases: ['ytsearch'],
        category: 'downloader',
        async execute(sock, msg, args, { reply, prefix, footerText, activeSettings }) {
            const from = msg.key.remoteJid;
            const query = args.join(' ').trim();
            const ownerName = activeSettings?.ownerName || DEFAULT_OWNER_NAME;
            if (!query) return reply(`*Provide a search query*\n_Ex: ${prefix || '.'}yts imitadora funk_`);

            ensurePollListener(sock);
            await sock.sendMessage(from, { react: { text: '🔎', key: msg.key } });

            try {
                const results = (await searchYts(query)).slice(0, 8);
                const pollOptions = results.map((v, i) => buildSearchPollOption(v, i));

                const sent = await sock.sendMessage(
                    from,
                    {
                        poll: {
                            name: 'YouTube Search Results',
                            values: pollOptions,
                            selectableCount: 1
                        }
                    },
                    { quoted: msg }
                );

                const pollId = sent?.key?.id;
                const encKey = sent?.message?.messageContextInfo?.messageSecret;
                if (pollId) {
                    savePendingPoll(pollId, {
                        pollId,
                        kind: 'search',
                        from,
                        results,
                        footerText,
                        ownerName,
                        encKey,
                        optionHashes: pollOptions.map(sha256Hex)
                    });
                }

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch (err) {
                await sendCalmError(sock, from, msg, null, err, 'YTS');
            }
        }
    }
];
NODE_PATH="$(npm root -g)" \
NODE_OPTIONS="--dns-result-order=ipv4first" \
GD="https://drive.google.com/file/d/.../view" \
TT="https://www.tiktok.com/@.../video/..." \
TW="https://x.com/.../status/..." \
node -e '
const fs=require("fs"),path=require("path");
const tests=[["gdrive.js","scrapeGdrive","GD"],["tiktok.js","scrapeTikTok","TT"],["twitter.js","scrapeTwitter","TW"]];
(async()=>{
  for(const [f,fn,env] of tests){
    const u=(process.env[env]||"").trim(); if(!u) continue;
    const t0=Date.now(), r=await require(path.resolve("lib/scraper",f))[fn](u);
    const s=((Date.now()-t0)/1000).toFixed(1);
    console.log(f, r?.status ? `LIVE PASS (${s}s) ${String(r.result?.[0]||r.url||"").slice(0,65)}` : `LIVE FAIL (${s}s) ${r?.error}`);
  }
})();'
