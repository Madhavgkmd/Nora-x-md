// File: plugins/downloader/downloader3.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const axios = require('axios');
const { pipeline } = require('stream/promises');

const API_BASES = [
    (process.env.NORA_API || 'https://nora-api-3u2w.onrender.com').replace(/\/+$/, ''),
    (process.env.KIRAXMD_API || 'https://kiraxmd-api.onrender.com').replace(/\/+$/, '')
].filter((v, i, a) => v && a.indexOf(v) === i);

const MAX_DOWNLOAD_BYTES = 150 * 1024 * 1024; // 150 MB safety limit for 256 MB RAM / 512 MB Disk
const ipv4Agent = new https.Agent({ family: 4, keepAlive: false });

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

function isGoogleDriveUrl(url) {
    return /^https?:\/\/(drive\.google\.com|docs\.google\.com|drive\.usercontent\.google\.com)\//i.test(url);
}

module.exports = [
    {
        command: 'gdrive',
        aliases: ['gd', 'drive', 'googledrive', 'gdrivedl'],
        category: 'downloader',

        async execute(sock, msg, args, { from, prefix, footerText, reply }) {
            const p = prefix || '.';
            const rawUrl = (args[0] || '').trim();

            if (!rawUrl || !isGoogleDriveUrl(rawUrl)) {
                return reply(
                    `╭━━〔 *📁 ɢᴏᴏɢʟᴇ ᴅʀɪᴠᴇ ᴅʟ* 〕━━╮\n` +
                    `┃ Provide a valid Google Drive link!\n` +
                    `╰━━━━━━━━━━━━━━━━━━━━╯\n` +
                    `_Ex: \`${p}gdrive https://drive.google.com/file/d/.../view\`_`
                );
            }

            await sock.sendMessage(from, { react: { text: '⏳', key: msg.key } }).catch(() => {});

            let tmpFile = '';
            try {
                // 1. Fetch metadata & direct link (Primary: Nora API, Fallback: Kira API)
                let data = null;
                let lastErr = null;
                for (const base of API_BASES) {
                    try {
                        const res = await axios.get(`${base}/api/gdrive?url=${encodeURIComponent(rawUrl)}`, {
                            timeout: 45000,
                            httpsAgent: ipv4Agent,
                            headers: { 'User-Agent': 'Mozilla/5.0' }
                        });
                        const candidate = Array.isArray(res.data?.result) ? res.data.result[0] : res.data?.result;
                        if (res.data?.status && candidate && /^https?:\/\//i.test(candidate)) {
                            data = res.data;
                            break;
                        }
                    } catch (err) {
                        lastErr = err;
                    }
                }

                const dlUrl = Array.isArray(data?.result) ? data.result[0] : data?.result;
                if (!data?.status || !dlUrl || !/^https?:\/\//i.test(dlUrl)) {
                    throw lastErr || new Error(data?.message || 'Failed to fetch Google Drive download link.');
                }

                const fileName = String(data.filename || `gdrive_${data.id || Date.now()}`).trim();
                const mimeType = String(data.mimetype || 'application/octet-stream').trim();
                const sizeBytes = Number(data.size_bytes || 0);
                const fileSizeText = data.filesize || formatBytes(sizeBytes);

                if (sizeBytes > MAX_DOWNLOAD_BYTES) {
                    await sock.sendMessage(from, { react: { text: '❌', key: msg.key } }).catch(() => {});
                    return reply(
                        `⚠️ *ꜰɪʟᴇ ᴛᴏᴏ ʟᴀʀɢᴇ!* (${fileSizeText})\n` +
                        `_Max allowed size is ${Math.round(MAX_DOWNLOAD_BYTES / 1024 / 1024)} MB._`
                    );
                }

                // 2. Stream download directly to /tmp (RAM-safe)
                const safeName = fileName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80);
                tmpFile = path.join(os.tmpdir(), `nora_gd_${Date.now()}_${safeName}`);

                const res = await axios.get(dlUrl, {
                    responseType: 'stream',
                    timeout: 120000,
                    maxRedirects: 5,
                    httpsAgent: ipv4Agent,
                    headers: { 'User-Agent': 'Mozilla/5.0' }
                });

                const contentLen = Number(res.headers['content-length'] || 0);
                if (contentLen > MAX_DOWNLOAD_BYTES) {
                    res.data.destroy();
                    throw new Error(`File too large (${formatBytes(contentLen)}). Max 150 MB.`);
                }

                await pipeline(res.data, fs.createWriteStream(tmpFile));

                const stat = await fs.promises.stat(tmpFile);
                if (!stat.size) throw new Error('Downloaded file is empty (private or deleted link).');

                const caption =
                    `╭━━〔 *📁 ɢᴏᴏɢʟᴇ ᴅʀɪᴠᴇ* 〕━━╮\n` +
                    `┃ *📄 ꜰɪʟᴇ:* ${fileName}\n` +
                    `┃ *📦 ꜱɪᴢᴇ:* ${fileSizeText}\n` +
                    `┃ *🏷️ ᴛʏᴘᴇ:* ${mimeType}\n` +
                    `╰━━━━━━━━━━━━━━━━━━╯` +
                    (footerText || '');

                // 3. Send as document (keeps original filename & zero compression)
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
                console.error('❌ [GDRIVE ERROR]:', err.message);
                await sock.sendMessage(from, { react: { text: '❌', key: msg.key } }).catch(() => {});
                return reply(`❌ *ɢᴅʀɪᴠᴇ ᴇʀʀᴏʀ:* ${err.message}`);
            } finally {
                if (tmpFile) {
                    fs.promises.unlink(tmpFile).catch(() => {});
                }
            }
        }
    }
];
