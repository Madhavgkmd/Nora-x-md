// File: plugins/downloader/downloader.js
const axios = require('axios');
const https = require('https');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');

const API_BASES = [
    (process.env.NORA_API || 'https://nora-api-3u2w.onrender.com').replace(/\/+$/, ''),
    (process.env.KIRAXMD_API || 'https://kiraxmd-api.onrender.com').replace(/\/+$/, '')
].filter((v, i, a) => v && a.indexOf(v) === i);

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const ipv4Agent = new https.Agent({ family: 4, keepAlive: false });
const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const MAX_MEDIA_BYTES = 1024 * 1024 * 1024; // 1 GB max cap
const DOC_THRESHOLD_MB = 60;                // <= 60 MB video, > 60 MB document

async function fetchApiWithFallback(apiPath, timeout = 35000, validator = null) {
    let lastErr = null;
    for (const base of API_BASES) {
        for (let i = 1; i <= 2; i++) {
            try {
                const { data } = await axios.get(`${base}${apiPath}`, {
                    timeout,
                    httpsAgent: ipv4Agent,
                    headers: { 'User-Agent': CHROME_UA }
                });
                if (typeof validator === 'function') {
                    if (validator(data)) return data;
                    throw new Error(data?.error || 'Invalid API response');
                }
                if (data) return data;
                throw new Error('Empty API response');
            } catch (err) {
                lastErr = err;
                if (i < 2) await sleep(1000);
            }
        }
    }
    throw lastErr || new Error('API request failed.');
}

function extractFbUrl(text = '') {
    const match = String(text).match(/https?:\/\/(?:[\w-]+\.)?(?:facebook\.com|fb\.watch|fb\.gg)\/[^\s<>'"]+/i);
    return match ? match[0].replace(/[)\]\.,!?>]+$/, '') : '';
}

function extractFbVideoUrls(data) {
    const candidates = [];
    const seen = new Set();

    const addUrl = (u, priority = 1) => {
        if (typeof u !== 'string') return;
        const clean = u.trim();
        if (!/^https?:\/\//i.test(clean) || seen.has(clean)) return;
        seen.add(clean);
        candidates.push({ url: clean, priority });
    };

    const scan = (node, depth = 0) => {
        if (!node || depth > 4) return;
        if (typeof node === 'string') {
            addUrl(node, 1);
            return;
        }
        if (Array.isArray(node)) {
            for (const item of node) {
                if (typeof item === 'string') {
                    addUrl(item, 1);
                } else if (item && typeof item === 'object') {
                    const q = String(item.quality || item.resolution || item.label || item.type || '').toLowerCase();
                    const prio = /1080|hd|high/.test(q) ? 3 : (/720/.test(q) ? 2 : 1);
                    addUrl(item.hd || item.hd_url || item.high, 3);
                    addUrl(item.url || item.download || item.download_url || item.download_link || item.video || item.video_url || item.link, prio);
                    addUrl(item.sd || item.sd_url || item.low, 0);
                }
            }
            return;
        }
        if (typeof node === 'object') {
            addUrl(node.hd || node.hd_url || node.HD || node.high, 3);
            addUrl(node.video || node.video_url || node.download || node.download_url || node.download_link || node.url || node.link, 2);
            addUrl(node.sd || node.sd_url || node.SD || node.low, 1);

            for (const key of ['result', 'data', 'videos', 'media', 'links', 'formats', 'downloads']) {
                if (node[key]) scan(node[key], depth + 1);
            }
        }
    };

    scan(data);
    return candidates.sort((a, b) => b.priority - a.priority).map((c) => c.url);
}

// Streams remote media directly to /tmp (uses almost 0 MB RAM -> prevents 256 MiB SIGKILL)
async function downloadStreamToTemp(url, referer = '', maxBytes = MAX_MEDIA_BYTES) {
    const headerVariants = referer
        ? [
            { 'User-Agent': CHROME_UA, 'Accept': '*/*' },
            { 'User-Agent': CHROME_UA, 'Accept': '*/*', 'Referer': referer }
        ]
        : [{ 'User-Agent': CHROME_UA, 'Accept': '*/*' }];

    let lastErr = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
        const tempPath = path.join(os.tmpdir(), `nora_dl_${Date.now()}_${Math.floor(Math.random() * 10000)}.bin`);
        const headers = headerVariants[(attempt - 1) % headerVariants.length];

        try {
            const res = await axios.get(url, {
                responseType: 'stream',
                timeout: 45000,
                maxRedirects: 10,
                httpsAgent: ipv4Agent,
                headers
            });

            const contentType = String(res.headers['content-type'] || '').toLowerCase();
            if (contentType.includes('text/html') || contentType.includes('application/json')) {
                res.data.destroy();
                throw new Error(`Invalid media response (${contentType})`);
            }

            const writer = fs.createWriteStream(tempPath);
            let total = 0;
            let firstChunk = null;

            const result = await new Promise((resolve, reject) => {
                let settled = false;
                const fail = (err) => {
                    if (settled) return;
                    settled = true;
                    if (!res.data.destroyed) res.data.destroy();
                    writer.destroy();
                    fsp.unlink(tempPath).catch(() => {});
                    reject(err);
                };

                res.data.on('data', (chunk) => {
                    if (!firstChunk) firstChunk = chunk.subarray(0, 16);
                    total += chunk.length;
                    if (total > maxBytes) {
                        fail(new Error(`File exceeds 1 GB limit (${(total / (1024 * 1024)).toFixed(1)} MB)`));
                    }
                });

                res.data.on('error', fail);
                writer.on('error', (err) => {
                    if (err?.code === 'ENOSPC' || /ENOSPC/i.test(String(err?.message || ''))) {
                        return fail(new Error('Server disk space is full for this file size.'));
                    }
                    fail(err);
                });
                writer.on('finish', () => {
                    if (settled) return;
                    settled = true;
                    if (total < 4096) {
                        fsp.unlink(tempPath).catch(() => {});
                        return reject(new Error('Downloaded file too small'));
                    }
                    const isMp4Magic = firstChunk && firstChunk.length >= 8 && firstChunk.subarray(4, 8).toString('utf8') === 'ftyp';
                    resolve({ tempPath, size: total, contentType, isMp4Magic });
                });

                res.data.pipe(writer);
            });

            return result;
        } catch (err) {
            lastErr = err;
            await fsp.unlink(tempPath).catch(() => {});
            const msgStr = String(err?.message || '');
            if (/exceeds 1 GB|disk space is full/i.test(msgStr)) throw err;
            if (attempt < 3) await sleep(1500);
        }
    }
    throw lastErr || new Error('Failed to download media');
}

module.exports = [
    // ==========================================
    // 📸 1. INSTAGRAM DOWNLOADER (RAM-Safe Streaming)
    // ==========================================
    {
        command: 'ig',
        aliases: ['insta', 'instagram', 'igdl', 'reel', 'reels'],
        category: 'downloader',
        async execute(sock, msg, args, { reply, footerText }) {
            const from = msg.key.remoteJid;
            let query = args.join(' ').trim();

            if (!query) {
                const quotedMsg = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
                if (quotedMsg) {
                    query = quotedMsg.conversation || quotedMsg.extendedTextMessage?.text || '';
                    const match = query.match(/https?:\/\/(www\.)?instagram\.com\/[^\s]+/);
                    if (match) query = match[0];
                }
            }

            if (!query || !query.includes('instagram.com')) {
                return reply('⚠️ *Provide a valid Instagram Reel or Post URL!*');
            }

            await sock.sendMessage(from, { react: { text: '🔍', key: msg.key } }).catch(() => {});

            try {
                const data = await fetchApiWithFallback(
                    `/api/insta?url=${encodeURIComponent(query)}`,
                    30000,
                    (d) => Boolean(d?.status && d?.result)
                );

                const rawList = Array.isArray(data?.result) ? data.result : (data?.result ? [data.result] : []);
                const mediaList = rawList
                    .map((item) => (typeof item === 'string' ? item : (item?.url || item?.download_link || item?.video || item?.image)))
                    .filter((u) => typeof u === 'string' && u.startsWith('http'));

                if (!data?.status || mediaList.length === 0) {
                    throw new Error('Could not find any media. Make sure the account is public.');
                }

                const instaCaption = `*◈ ɴᴏʀᴀ ɪɴsᴛᴀ ᴅᴏᴡɴʟᴏᴀᴅᴇʀ*\n*⚡ ʜᴅ ᴅᴏᴡɴʟᴏᴀᴅ ✓*`;
                let sentCount = 0;

                for (let i = 0; i < mediaList.length; i++) {
                    const mediaUrl = mediaList[i];
                    let tempPath = null;

                    try {
                        const dl = await downloadStreamToTemp(mediaUrl, 'https://www.instagram.com/');
                        tempPath = dl.tempPath;
                        const sizeInMB = dl.size / (1024 * 1024);
                        const isVideo = dl.contentType.includes('video') || /\.mp4(\?|$)/i.test(mediaUrl) || dl.isMp4Magic;

                        if (isVideo) {
                            if (sizeInMB > DOC_THRESHOLD_MB) {
                                await sock.sendMessage(from, {
                                    document: { url: tempPath },
                                    mimetype: 'video/mp4',
                                    fileName: `IG_Video_${i + 1}.mp4`,
                                    caption: `📄 *sᴇɴᴛ ᴀs ᴅᴏᴄᴜᴍᴇɴᴛ (${sizeInMB.toFixed(1)}ᴍʙ)*\n\n` + instaCaption + (footerText || '')
                                }, { quoted: msg });
                            } else {
                                await sock.sendMessage(from, {
                                    video: { url: tempPath },
                                    mimetype: 'video/mp4',
                                    caption: instaCaption + (footerText || '')
                                }, { quoted: msg });
                            }
                        } else {
                            await sock.sendMessage(from, {
                                image: { url: tempPath },
                                caption: instaCaption + (footerText || '')
                            }, { quoted: msg });
                        }
                        sentCount++;
                    } catch (sendErr) {
                        console.error(`❌ [IG SEND ERROR #${i + 1}]:`, sendErr.message);
                    } finally {
                        if (tempPath) await fsp.unlink(tempPath).catch(() => {});
                    }
                }

                if (sentCount === 0) {
                    throw new Error('Media downloaded but failed to send to WhatsApp.');
                }

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } }).catch(() => {});
            } catch (e) {
                console.error('❌ [IG ERROR]:', e.message);
                await sock.sendMessage(from, { react: { text: '❌', key: msg.key } }).catch(() => {});
                await sock.sendMessage(from, { text: `❌ *ꜰᴀɪʟᴇᴅ:* ${e.message}` + (footerText || '') }, { quoted: msg });
            }
        }
    },

    // ==========================================
    // 📘 2. FACEBOOK DOWNLOADER (RAM-Safe /tmp Streaming)
    // ==========================================
    {
        command: 'fb',
        aliases: ['facebook', 'fbdl', 'fbvideo'],
        category: 'downloader',
        async execute(sock, msg, args, { reply, footerText }) {
            const from = msg.key.remoteJid;
            const quotedMsg = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
            const quotedText = quotedMsg?.conversation || quotedMsg?.extendedTextMessage?.text || quotedMsg?.imageMessage?.caption || quotedMsg?.videoMessage?.caption || '';

            const query = extractFbUrl(args.join(' ').trim()) || extractFbUrl(quotedText);

            if (!query) {
                return reply('⚠️ *Provide a valid Facebook Video URL!*');
            }

            await sock.sendMessage(from, { react: { text: '🔍', key: msg.key } }).catch(() => {});

            let tempPath = null;
            try {
                const data = await fetchApiWithFallback(
                    `/api/fb?url=${encodeURIComponent(query)}`,
                    45000,
                    (d) => Boolean(d?.status && d?.result)
                );

                const videoUrls = extractFbVideoUrls(data);
                if (!videoUrls.length) {
                    throw new Error('Video download link not found. Make sure the post is public.');
                }

                let downloaded = null;
                let lastDlErr = null;
                for (const videoUrl of videoUrls) {
                    try {
                        downloaded = await downloadStreamToTemp(videoUrl, 'https://www.facebook.com/');
                        if (downloaded) break;
                    } catch (err) {
                        lastDlErr = err;
                    }
                }

                if (!downloaded) {
                    throw lastDlErr || new Error('Failed to download Facebook video.');
                }

                tempPath = downloaded.tempPath;
                const fbCaption = `*◈ ɴᴏʀᴀ ꜰʙ ᴅᴏᴡɴʟᴏᴀᴅᴇʀ*\n*⚡ ʜᴅ ᴅᴏᴡɴʟᴏᴀᴅ ✓*`;
                const sizeInMB = downloaded.size / (1024 * 1024);

                if (sizeInMB > DOC_THRESHOLD_MB) {
                    await sock.sendMessage(from, {
                        document: { url: tempPath },
                        mimetype: 'video/mp4',
                        fileName: 'FB_Video.mp4',
                        caption: `📄 *sᴇɴᴛ ᴀs ᴅᴏᴄᴜᴍᴇɴᴛ (${sizeInMB.toFixed(1)}ᴍʙ)*\n\n` + fbCaption + (footerText || '')
                    }, { quoted: msg });
                } else {
                    await sock.sendMessage(from, {
                        video: { url: tempPath },
                        mimetype: 'video/mp4',
                        caption: fbCaption + (footerText || '')
                    }, { quoted: msg });
                }

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } }).catch(() => {});
            } catch (e) {
                console.error('❌ [FB ERROR]:', e.message);
                await sock.sendMessage(from, { react: { text: '❌', key: msg.key } }).catch(() => {});
                await sock.sendMessage(from, { text: `❌ *ꜰᴀɪʟᴇᴅ:* ${e.message}` + (footerText || '') }, { quoted: msg });
            } finally {
                if (tempPath) await fsp.unlink(tempPath).catch(() => {});
            }
        }
    },

    // ==========================================
    // 📌 3. PINTEREST DOWNLOADER & SEARCH (RAM-Safe)
    // ==========================================
    {
        command: 'pinterest',
        aliases: ['pin', 'pindl', 'pinsearch'],
        category: 'downloader',
        async execute(sock, msg, args, { reply, footerText, prefix }) {
            const from = msg.key.remoteJid;
            let query = args.join(' ').trim();

            if (!query) {
                const quotedMsg = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
                if (quotedMsg) {
                    query = (quotedMsg.conversation || quotedMsg.extendedTextMessage?.text || '').trim();
                }
            }

            if (!query) {
                return reply(
                    `⚠️ *Provide a Pinterest URL or Search Query!*\n` +
                    `_Ex: ${prefix || '.'}pin https://pin.it/..._\n` +
                    `_Ex: ${prefix || '.'}pin eren_`
                );
            }

            await sock.sendMessage(from, { react: { text: '🔍', key: msg.key } }).catch(() => {});

            let tempPath = null;
            try {
                const urlMatch = query.match(/https?:\/\/(www\.)?(pinterest\.com|pin\.it)\/[^\s]+/i);

                if (urlMatch) {
                    const pinUrl = urlMatch[0];
                    const data = await fetchApiWithFallback(
                        `/api/pinterest?url=${encodeURIComponent(pinUrl)}`,
                        30000,
                        (d) => Boolean(d?.url || d?.result?.url || d?.result?.video || d?.result?.image)
                    );

                    const downloadUrl = data?.url || data?.result?.url || data?.result?.video || data?.result?.image;
                    if (!downloadUrl) throw new Error('Could not fetch the Pinterest media.');

                    const pinCaption = `*◈ ɴᴏʀᴀ ᴘɪɴᴛᴇʀᴇsᴛ ᴍᴇᴅɪᴀ*\n*⚡ ʜᴅ ᴅᴏᴡɴʟᴏᴀᴅ ✓*`;
                    const dl = await downloadStreamToTemp(downloadUrl, 'https://www.pinterest.com/');
                    tempPath = dl.tempPath;
                    const sizeInMB = dl.size / (1024 * 1024);
                    const isVideo = dl.contentType.includes('video') || downloadUrl.includes('.mp4') || dl.isMp4Magic;

                    if (isVideo) {
                        if (sizeInMB > DOC_THRESHOLD_MB) {
                            await sock.sendMessage(from, {
                                document: { url: tempPath },
                                mimetype: 'video/mp4',
                                fileName: 'Pinterest_Video.mp4',
                                caption: `📄 *sᴇɴᴛ ᴀs ᴅᴏᴄᴜᴍᴇɴᴛ (${sizeInMB.toFixed(1)}ᴍʙ)*\n\n` + pinCaption + (footerText || '')
                            }, { quoted: msg });
                        } else {
                            await sock.sendMessage(from, {
                                video: { url: tempPath },
                                mimetype: 'video/mp4',
                                caption: pinCaption + (footerText || '')
                            }, { quoted: msg });
                        }
                    } else {
                        await sock.sendMessage(from, { image: { url: tempPath }, caption: pinCaption + (footerText || '') }, { quoted: msg });
                    }
                    await sock.sendMessage(from, { react: { text: '✅', key: msg.key } }).catch(() => {});
                    return;
                }

                const data = await fetchApiWithFallback(
                    `/api/pinsearch?q=${encodeURIComponent(query)}`,
                    30000,
                    (d) => Boolean(d?.status && Array.isArray(d?.result) && d.result.length)
                );

                const list = Array.isArray(data?.result) ? data.result.filter(x => x.image_url) : [];
                if (!data?.status || !list.length) {
                    throw new Error('No Pinterest images found for that query.');
                }

                const picked = list.sort(() => 0.5 - Math.random()).slice(0, 5);
                for (let i = 0; i < picked.length; i++) {
                    await sock.sendMessage(from, {
                        image: { url: picked[i].image_url },
                        caption: `*◈ ɴᴏʀᴀ ᴘɪɴᴛᴇʀᴇsᴛ sᴇᴀʀᴄʜ*\n*🔍 ${query}* (${i + 1}/${picked.length})` + (footerText || '')
                    }, { quoted: msg });
                }

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } }).catch(() => {});
            } catch (e) {
                await sock.sendMessage(from, { react: { text: '❌', key: msg.key } }).catch(() => {});
                await sock.sendMessage(from, { text: `❌ *ꜰᴀɪʟᴇᴅ:* ${e.message}` + (footerText || '') }, { quoted: msg });
            } finally {
                if (tempPath) await fsp.unlink(tempPath).catch(() => {});
            }
        }
    }
];
