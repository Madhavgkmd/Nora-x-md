// File: plugins/Downloader/downloader.js
const axios = require('axios');
const https = require('https');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { acquireHeavyLock } = require('../../lib/heavyLock');

const igMod = require('../../lib/scraper/ig');
const fbMod = require('../../lib/scraper/fb');
const pinMod = require('../../lib/scraper/pin');

const API_BASES = [
    (process.env.NORA_API || 'https://nora-api-3u2w.onrender.com').replace(/\/+$/, ''),
    (process.env.KIRAXMD_API || 'https://kiraxmd-api.onrender.com').replace(/\/+$/, '')
].filter((v, i, a) => v && a.indexOf(v) === i);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ipv4Agent = new https.Agent({ family: 4, keepAlive: false });
const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const MAX_MEDIA_BYTES = 1024 * 1024 * 1024; // 1 GB max cap
const DOC_THRESHOLD_MB = 60;                // <= 60 MB video, > 60 MB document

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

const scrapeInstagram = resolveScraper(igMod, ['scrapeInstagram', 'igdl', 'default']);
const scrapeFacebook = resolveScraper(fbMod, ['scrapeFacebook', 'fbdl', 'default']);
const scrapePinterest = resolveScraper(pinMod, ['scrapePinterest', 'pindl', 'default']);

// Used only for lightweight pinsearch API
async function fetchApiWithFallback(apiPath, timeout = 30000, validator = null) {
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

function getQuotedText(msg) {
    const q = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
    return q?.conversation || q?.extendedTextMessage?.text || q?.imageMessage?.caption || q?.videoMessage?.caption || '';
}

function extractIgUrl(text = '') {
    const match = String(text).match(/https?:\/\/(?:www\.|m\.)?(?:instagram\.com|instagr\.am)\/[^\s<>'"]+/i);
    return match ? match[0].replace(/[)\]\.,!?>]+$/, '') : '';
}

function extractFbUrl(text = '') {
    const match = String(text).match(/https?:\/\/(?:[\w-]+\.)?(?:facebook\.com|fb\.watch|fb\.gg|fb\.com)\/[^\s<>'"]+/i);
    return match ? match[0].replace(/[)\]\.,!?>]+$/, '') : '';
}

function extractPinUrl(text = '') {
    const match = String(text).match(/https?:\/\/(?:[\w-]+\.)?(?:pinterest\.[a-z.]+|pin\.it)\/[^\s<>'"]+/i);
    return match ? match[0].replace(/[)\]\.,!?>]+$/, '') : '';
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
                    if (total < 1024) {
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
    // 📸 1. INSTAGRAM DOWNLOADER (Local Scraper)
    // ==========================================
    {
        command: 'ig',
        aliases: ['insta', 'instagram', 'igdl', 'reel', 'reels'],
        category: 'downloader',
        async execute(sock, msg, args, { reply, footerText }) {
            const from = msg.key.remoteJid;
            const query = extractIgUrl(args.join(' ').trim()) || extractIgUrl(getQuotedText(msg));

            if (!query) {
                return reply('⚠️ *Provide a valid Instagram Reel or Post URL!*');
            }

            await sock.sendMessage(from, { react: { text: '🔍', key: msg.key } }).catch(() => {});

            let release = () => {};
            try {
                if (!scrapeInstagram) throw new Error('Instagram scraper module not loaded.');

                const data = await scrapeInstagram(query);
                if (!data?.status) {
                    throw new Error(data?.error || 'Could not find any media. Make sure the account is public.');
                }

                const rawList = Array.isArray(data.result) && data.result.length
                    ? data.result
                    : (Array.isArray(data.items) ? data.items.map((i) => i?.url) : []);

                const mediaList = [...new Set(rawList.filter((u) => typeof u === 'string' && u.startsWith('http')))];
                if (!mediaList.length) {
                    throw new Error('Could not find any media. Make sure the account is public.');
                }

                release = await acquireHeavyLock({ sizeBytes: 0 });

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
            } finally {
                release();
            }
        }
    },

    // ==========================================
    // 📘 2. FACEBOOK DOWNLOADER (Local Scraper)
    // ==========================================
    {
        command: 'fb',
        aliases: ['facebook', 'fbdl', 'fbvideo'],
        category: 'downloader',
        async execute(sock, msg, args, { reply, footerText }) {
            const from = msg.key.remoteJid;
            const query = extractFbUrl(args.join(' ').trim()) || extractFbUrl(getQuotedText(msg));

            if (!query) {
                return reply('⚠️ *Provide a valid Facebook Video URL!*');
            }

            await sock.sendMessage(from, { react: { text: '🔍', key: msg.key } }).catch(() => {});

            let tempPath = null;
            let release = () => {};
            try {
                if (!scrapeFacebook) throw new Error('Facebook scraper module not loaded.');

                const data = await scrapeFacebook(query);
                if (!data?.status) {
                    throw new Error(data?.error || 'Video download link not found. Make sure the post is public.');
                }

                const videoUrls = [...new Set([
                    data.hd,
                    data.sd,
                    ...(Array.isArray(data.result) ? data.result : []),
                    ...(Array.isArray(data.items) ? data.items.map((i) => i?.url) : [])
                ].filter((u) => typeof u === 'string' && u.startsWith('http')))];

                if (!videoUrls.length) {
                    throw new Error('Video download link not found. Make sure the post is public.');
                }

                release = await acquireHeavyLock({ sizeBytes: 0 });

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
                release();
            }
        }
    },

    // ==========================================
    // 📌 3. PINTEREST DOWNLOADER (Local) & SEARCH (API)
    // ==========================================
    {
        command: 'pinterest',
        aliases: ['pin', 'pindl', 'pinsearch'],
        category: 'downloader',
        async execute(sock, msg, args, { reply, footerText, prefix }) {
            const from = msg.key.remoteJid;
            const query = (args.join(' ').trim() || getQuotedText(msg)).trim();

            if (!query) {
                return reply(
                    `⚠️ *Provide a Pinterest URL or Search Query!*\n` +
                    `_Ex: ${prefix || '.'}pin https://pin.it/..._\n` +
                    `_Ex: ${prefix || '.'}pin eren_`
                );
            }

            await sock.sendMessage(from, { react: { text: '🔍', key: msg.key } }).catch(() => {});

            let tempPath = null;
            let release = () => {};
            try {
                const pinUrl = extractPinUrl(query);

                if (pinUrl) {
                    if (!scrapePinterest) throw new Error('Pinterest scraper module not loaded.');

                    const data = await scrapePinterest(pinUrl);
                    const downloadUrl = data?.status ? (data.url || data.result?.[0]) : null;
                    if (!downloadUrl) {
                        throw new Error(data?.error || 'Could not fetch the Pinterest media.');
                    }

                    release = await acquireHeavyLock({ sizeBytes: 0 });

                    const pinCaption = `*◈ ɴᴏʀᴀ ᴘɪɴᴛᴇʀᴇsᴛ ᴍᴇᴅɪᴀ*\n*⚡ ʜᴅ ᴅᴏᴡɴʟᴏᴀᴅ ✓*`;
                    const dl = await downloadStreamToTemp(downloadUrl, 'https://www.pinterest.com/');
                    tempPath = dl.tempPath;
                    const sizeInMB = dl.size / (1024 * 1024);
                    const isVideo = dl.contentType.includes('video') || /\.mp4(\?|$)/i.test(downloadUrl) || dl.isMp4Magic || data.type === 'video';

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

                // Lightweight search stays on API
                const data = await fetchApiWithFallback(
                    `/api/pinsearch?q=${encodeURIComponent(query)}`,
                    30000,
                    (d) => Boolean(d?.status && Array.isArray(d?.result) && d.result.length)
                );

                const list = Array.isArray(data?.result) ? data.result.filter((x) => x.image_url) : [];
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
                console.error('❌ [PIN ERROR]:', e.message);
                await sock.sendMessage(from, { react: { text: '❌', key: msg.key } }).catch(() => {});
                await sock.sendMessage(from, { text: `❌ *ꜰᴀɪʟᴇᴅ:* ${e.message}` + (footerText || '') }, { quoted: msg });
            } finally {
                if (tempPath) await fsp.unlink(tempPath).catch(() => {});
                release();
            }
        }
    }
];
