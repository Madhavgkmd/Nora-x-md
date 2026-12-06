const fs = require('fs-extra');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { downloadContentFromMessage, jidNormalizedUser } = require('@whiskeysockets/baileys');
const { getSection, saveSection, onSync } = require('../../lib/dbSync');
const config = require('../../config');

const execFileAsync = promisify(execFile);
let FFMPEG_BIN = 'ffmpeg';
try {
    const staticPath = require('ffmpeg-static');
    if (staticPath) FFMPEG_BIN = staticPath;
} catch {}

const CALM_ERROR = '⚠️ Something went wrong. Please try again in a moment.';
const DEFAULT_THUMB_URL = 'https://files.catbox.moe/6vit0z.png';
const DEFAULT_MENTION = {
    enabled: false,
    items: [
        {
            type: 'text',
            text: '👋 *ʜᴇʏ! ᴍʏ ᴏᴡɴᴇʀ ɪꜱ ʙᴜꜱʏ ʀɪɢʜᴛ ɴᴏᴡ. ɪ ᴡɪʟʟ ʟᴇᴛ ʜɪᴍ ᴋɴᴏᴡ!*'
        }
    ]
};

function normalizeCfg(raw) {
    const cfg = Object.assign({}, DEFAULT_MENTION, raw || {});
    if (!Array.isArray(cfg.items)) {
        if (raw?.mediaUrl || raw?.text) {
            cfg.items = [{
                type: raw.type || 'text',
                url: raw.mediaUrl || '',
                caption: raw.caption || '',
                text: raw.text || ''
            }];
        } else {
            cfg.items = [...DEFAULT_MENTION.items];
        }
    }
    return cfg;
}

let mentionCfg = normalizeCfg(getSection('auto_mention', DEFAULT_MENTION));

onSync('auto_mention', (fresh) => {
    if (fresh && typeof fresh === 'object') {
        mentionCfg = normalizeCfg(fresh);
    }
});

function saveMentionCfg() {
    saveSection('auto_mention', mentionCfg);
}

function unwrapMsg(m) {
    if (!m) return null;
    if (m.deviceSentMessage) return unwrapMsg(m.deviceSentMessage.message);
    if (m.ephemeralMessage) return unwrapMsg(m.ephemeralMessage.message);
    if (m.viewOnceMessage) return unwrapMsg(m.viewOnceMessage.message);
    if (m.viewOnceMessageV2) return unwrapMsg(m.viewOnceMessageV2.message);
    if (m.viewOnceMessageV2Extension) return unwrapMsg(m.viewOnceMessageV2Extension.message);
    if (m.documentWithCaptionMessage) return unwrapMsg(m.documentWithCaptionMessage.message);
    return m;
}

const cleanDigits = (val) => String(val || '').split('@')[0].split(':')[0].replace(/\D/g, '');

function getBaseOwnerNumbers(sock) {
    const nums = new Set();
    const rawList = [config.ownerNumber, sock?.user?.id, sock?.user?.lid];
    for (const item of rawList) {
        if (!item) continue;
        const d = cleanDigits(item);
        if (d) nums.add(d);
        try {
            const norm = jidNormalizedUser(String(item));
            const nd = cleanDigits(norm);
            if (nd) nums.add(nd);
        } catch {}
    }
    return nums;
}

async function streamToBuffer(stream) {
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    return Buffer.concat(chunks);
}

// Convert any audio buffer (mp3/m4a/wav/ogg) -> WhatsApp-playable OGG Opus PTT
async function convertToOpusPtt(inputBuffer) {
    const id = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const inPath = path.join(os.tmpdir(), `mention_in_${id}.audio`);
    const outPath = path.join(os.tmpdir(), `mention_out_${id}.ogg`);

    try {
        await fs.writeFile(inPath, inputBuffer);
        await execFileAsync(FFMPEG_BIN, [
            '-y', '-i', inPath,
            '-vn',
            '-c:a', 'libopus',
            '-b:a', '64k',
            '-vbr', 'on',
            '-compression_level', '10',
            '-ar', '48000',
            '-ac', '1',
            '-f', 'ogg',
            outPath
        ]);
        return await fs.readFile(outPath);
    } finally {
        await fs.remove(inPath).catch(() => {});
        await fs.remove(outPath).catch(() => {});
    }
}

// Short thumbnail + WhatsApp Business Blue Tick context
let cachedThumb = null;
let cachedThumbUrl = '';

async function getAdReplyContext() {
    const thumbUrl = config?.settings?.menuImage || DEFAULT_THUMB_URL;

    if (!cachedThumb || cachedThumbUrl !== thumbUrl) {
        try {
            const res = await fetch(thumbUrl, {
                headers: { 'User-Agent': 'Mozilla/5.0' },
                signal: AbortSignal.timeout(15000)
            });
            if (res.ok) {
                cachedThumb = Buffer.from(await res.arrayBuffer());
                cachedThumbUrl = thumbUrl;
            }
        } catch {}
    }

    return {
        externalAdReply: {
            title: 'ɴᴏʀᴀ x ᴍᴅ ☑️',
            body: 'ᴡʜᴀᴛꜱᴀᴘᴘ ʙᴜꜱɪɴᴇꜱꜱ • ᴠᴇʀɪꜰɪᴇᴅ',
            mediaType: 1,
            renderLargerThumbnail: false,
            showAdAttribution: false,
            ...(cachedThumb ? { thumbnail: cachedThumb } : { thumbnailUrl: thumbUrl }),
            sourceUrl: 'https://whatsapp.com/channel/0029Vb9YZFR4IBh98euQMO1E'
        }
    };
}

// Permanent URL hosting: Catbox -> Uguu -> Tmpfiles -> Litterbox
async function uploadMediaBuffer(buffer, fileName, mime) {
    const blob = new Blob([buffer], { type: mime || 'application/octet-stream' });

    // 1. Catbox (Permanent)
    try {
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
        if (res.ok && text.startsWith('http')) return text;
    } catch {}

    // 2. Uguu
    try {
        const form = new FormData();
        form.append('files[]', blob, fileName);
        const res = await fetch('https://uguu.se/upload', {
            method: 'POST',
            body: form,
            headers: { 'User-Agent': 'Mozilla/5.0' },
            signal: AbortSignal.timeout(25000)
        });
        const data = await res.json();
        if (data?.success && data?.files?.[0]?.url) return data.files[0].url;
    } catch {}

    // 3. Tmpfiles (Direct Link)
    try {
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
            return data.data.url.replace('http://', 'https://').replace('tmpfiles.org/', 'tmpfiles.org/dl/');
        }
    } catch {}

    // 4. Litterbox (72h)
    try {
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
        if (res.ok && text.startsWith('http')) return text;
    } catch {}

    throw new Error('upload_failed');
}

async function buildItemFromMessage(quoted, restText) {
    // 1. Replied Voice Note / Audio
    if (quoted?.audioMessage) {
        const stream = await downloadContentFromMessage(quoted.audioMessage, 'audio');
        const rawBuf = await streamToBuffer(stream);
        let finalBuf = rawBuf;
        // Native WhatsApp PTT is already OGG Opus; only convert MP3/non-PTT audio
        if (!quoted.audioMessage.ptt) {
            try {
                finalBuf = await convertToOpusPtt(rawBuf);
            } catch {}
        }
        const url = await uploadMediaBuffer(finalBuf, `mention_${Date.now()}.ogg`, 'audio/ogg');
        return { type: 'audio', url, label: 'Voice Note' };
    }

    // Audio sent as Document
    if (quoted?.documentMessage && String(quoted.documentMessage.mimetype || '').startsWith('audio/')) {
        const stream = await downloadContentFromMessage(quoted.documentMessage, 'document');
        const rawBuf = await streamToBuffer(stream);
        let finalBuf = rawBuf;
        try {
            finalBuf = await convertToOpusPtt(rawBuf);
        } catch {}
        const url = await uploadMediaBuffer(finalBuf, `mention_${Date.now()}.ogg`, 'audio/ogg');
        return { type: 'audio', url, label: 'Voice Note' };
    }

    // 2. Replied Image
    if (quoted?.imageMessage) {
        const stream = await downloadContentFromMessage(quoted.imageMessage, 'image');
        const buf = await streamToBuffer(stream);
        const url = await uploadMediaBuffer(buf, `mention_${Date.now()}.jpg`, 'image/jpeg');
        return {
            type: 'image',
            url,
            caption: restText || quoted.imageMessage.caption || '',
            label: 'Image'
        };
    }

    // 3. Replied Video
    if (quoted?.videoMessage) {
        const stream = await downloadContentFromMessage(quoted.videoMessage, 'video');
        const buf = await streamToBuffer(stream);
        const url = await uploadMediaBuffer(buf, `mention_${Date.now()}.mp4`, 'video/mp4');
        return {
            type: 'video',
            url,
            caption: restText || quoted.videoMessage.caption || '',
            label: 'Video'
        };
    }

    // 4. Replied Sticker
    if (quoted?.stickerMessage) {
        const stream = await downloadContentFromMessage(quoted.stickerMessage, 'sticker');
        const buf = await streamToBuffer(stream);
        const url = await uploadMediaBuffer(buf, `mention_${Date.now()}.webp`, 'image/webp');
        return { type: 'sticker', url, label: 'Sticker' };
    }

    // 5. Direct URL passed as text (e.g. `.mention add https://files.catbox.moe/abc.ogg`)
    if (/^https?:\/\/\S+/i.test(restText)) {
        const directUrl = restText.split(/\s+/)[0];
        const extraCap = restText.slice(directUrl.length).trim();
        if (/\.(ogg|opus|mp3|m4a|wav|aac)(\?|$)/i.test(directUrl)) {
            return { type: 'audio', url: directUrl, label: 'Voice URL' };
        }
        if (/\.(mp4|mov|webm)(\?|$)/i.test(directUrl)) {
            return { type: 'video', url: directUrl, caption: extraCap, label: 'Video URL' };
        }
        if (/\.(webp)(\?|$)/i.test(directUrl)) {
            return { type: 'sticker', url: directUrl, label: 'Sticker URL' };
        }
        if (/\.(jpe?g|png|gif)(\?|$)/i.test(directUrl)) {
            return { type: 'image', url: directUrl, caption: extraCap, label: 'Image URL' };
        }
    }

    // 6. Plain Text (direct or replied)
    const quotedText = quoted?.conversation || quoted?.extendedTextMessage?.text || '';
    const finalText = restText || quotedText;
    if (finalText) {
        return { type: 'text', text: finalText, label: 'Text' };
    }

    return null;
}

const recentCooldown = new Map();
const sentReplyIds = new Set();
let lastPickedIdx = -1;

function trackSentId(id) {
    if (!id) return;
    sentReplyIds.add(id);
    if (sentReplyIds.size > 100) {
        sentReplyIds.delete(sentReplyIds.values().next().value);
    }
}

function isCoolingDown(chatJid) {
    const now = Date.now();
    const last = recentCooldown.get(chatJid) || 0;
    if (now - last < 5000) return true;
    recentCooldown.set(chatJid, now);
    if (recentCooldown.size > 200) {
        recentCooldown.delete(recentCooldown.keys().next().value);
    }
    return false;
}

function pickRandomItem(items) {
    if (items.length === 1) return items[0];
    let idx = Math.floor(Math.random() * items.length);
    if (idx === lastPickedIdx) {
        idx = (idx + 1) % items.length;
    }
    lastPickedIdx = idx;
    return items[idx];
}

module.exports = [
    {
        command: 'mention',
        aliases: ['automent', 'mentionreply', 'tagreply'],
        category: 'group',

        // 🔔 Auto-reply when owner or @all is mentioned in a group
        async before(sock, msg) {
            if (!mentionCfg.enabled || !mentionCfg.items.length) return false;
            if (!msg?.message) return false;
            if (msg.key?.id && sentReplyIds.has(msg.key.id)) return false;

            const from = msg.key.remoteJid;
            if (!from || !from.endsWith('@g.us')) return false;

            const root = unwrapMsg(msg.message);
            if (!root) return false;

            const text =
                root.conversation ||
                root.extendedTextMessage?.text ||
                root.imageMessage?.caption ||
                root.videoMessage?.caption ||
                '';

            // Ignore if it's a mention command itself
            if (/^[.!#/]?(mention|automent|mentionreply|tagreply)\b/i.test(text.trim())) return false;

            const ctx =
                root.extendedTextMessage?.contextInfo ||
                root.imageMessage?.contextInfo ||
                root.videoMessage?.contextInfo ||
                root.audioMessage?.contextInfo ||
                root.stickerMessage?.contextInfo ||
                {};

            const mentionedJids = Array.isArray(ctx.mentionedJid) ? ctx.mentionedJid : [];
            const ownerNums = getBaseOwnerNumbers(sock);

            let isOwnerTagged = mentionedJids.some(jid => ownerNums.has(cleanDigits(jid)));
            const hasAllKeyword = /(^|\s)@(all|everyone|here)\b/i.test(text);

            // Check text direct @number mention as well
            if (!isOwnerTagged && text.includes('@')) {
                for (const num of ownerNums) {
                    if (num.length >= 7 && text.includes(`@${num}`)) {
                        isOwnerTagged = true;
                        break;
                    }
                }
            }

            // Baileys v7 LID resolution via groupMetadata + mass-tag detection
            let isMassTag = false;
            if (!isOwnerTagged && !hasAllKeyword && mentionedJids.length > 0) {
                try {
                    const meta = await sock.groupMetadata(from);
                    const participants = meta?.participants || [];

                    // Map owner's phone number <-> LID from group participants
                    for (const p of participants) {
                        const pIds = [p.id, p.lid, p.phoneNumber].filter(Boolean).map(cleanDigits);
                        if (pIds.some(d => ownerNums.has(d))) {
                            pIds.forEach(d => ownerNums.add(d));
                        }
                    }

                    isOwnerTagged = mentionedJids.some(jid => ownerNums.has(cleanDigits(jid)));

                    if (!isOwnerTagged && mentionedJids.length >= 5 && participants.length > 0) {
                        if (mentionedJids.length >= Math.max(5, Math.floor(participants.length * 0.6))) {
                            isMassTag = true;
                        }
                    }
                } catch {}
            }

            if (!isOwnerTagged && !hasAllKeyword && !isMassTag) return false;
            if (isCoolingDown(from)) return false;

            const chosen = pickRandomItem(mentionCfg.items);

            try {
                let sent = null;
                if (chosen.type === 'audio' && chosen.url) {
                    const res = await fetch(chosen.url, {
                        headers: { 'User-Agent': 'Mozilla/5.0' },
                        signal: AbortSignal.timeout(30000)
                    });
                    if (!res.ok) throw new Error(`audio_fetch_${res.status}`);

                    const rawBuf = Buffer.from(await res.arrayBuffer());
                    let pttBuf = rawBuf;
                    // Convert non-OGG URLs (e.g. .mp3) to proper WhatsApp OGG Opus
                    if (!/\.ogg(\?|$)/i.test(chosen.url)) {
                        try {
                            pttBuf = await convertToOpusPtt(rawBuf);
                        } catch {}
                    }

                    const contextInfo = await getAdReplyContext();

                    sent = await sock.sendMessage(from, {
                        audio: pttBuf,
                        mimetype: 'audio/ogg; codecs=opus',
                        ptt: true,
                        contextInfo
                    }, { quoted: msg });
                } else if (chosen.type === 'image' && chosen.url) {
                    sent = await sock.sendMessage(from, {
                        image: { url: chosen.url },
                        ...(chosen.caption ? { caption: chosen.caption } : {})
                    }, { quoted: msg });
                } else if (chosen.type === 'video' && chosen.url) {
                    sent = await sock.sendMessage(from, {
                        video: { url: chosen.url },
                        mimetype: 'video/mp4',
                        ...(chosen.caption ? { caption: chosen.caption } : {})
                    }, { quoted: msg });
                } else if (chosen.type === 'sticker' && chosen.url) {
                    sent = await sock.sendMessage(from, {
                        sticker: { url: chosen.url }
                    }, { quoted: msg });
                } else if (chosen.text) {
                    sent = await sock.sendMessage(from, {
                        text: chosen.text
                    }, { quoted: msg });
                }

                if (sent?.key?.id) trackSentId(sent.key.id);
                return true;
            } catch (err) {
                console.error('❌ [MENTION SEND ERROR]:', err.message);
                return false;
            }
        },

        // ⚙️ Owner Configuration Command
        async execute(sock, msg, args, { reply, isOwner, prefix }) {
            if (!isOwner) return reply('⚠️ *ᴏɴʟʏ ᴏᴡɴᴇʀ / ꜱᴜᴅᴏ ᴄᴀɴ ᴄᴏɴꜰɪɢᴜʀᴇ ᴍᴇɴᴛɪᴏɴ ʀᴇᴘʟʏ!*');

            const from = msg.key.remoteJid;
            const p = prefix || '.';
            const sub = (args[0] || '').toLowerCase();
            const restText = args.slice(1).join(' ').trim();

            const root = unwrapMsg(msg.message);
            const quoted = unwrapMsg(root?.extendedTextMessage?.contextInfo?.quotedMessage);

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

            // Add single item OR multiple comma/newline-separated URLs
            if (sub === 'add') {
                await sock.sendMessage(from, { react: { text: '⏳', key: msg.key } });
                try {
                    const urlMatches = !quoted ? restText.match(/https?:\/\/[^\s,]+/gi) : null;

                    if (urlMatches && urlMatches.length > 1) {
                        let addedCount = 0;
                        for (const rawUrl of urlMatches) {
                            const cleanUrl = rawUrl.replace(/,+$/, '');
                            const item = await buildItemFromMessage(null, cleanUrl);
                            if (item) {
                                mentionCfg.items.push(item);
                                addedCount++;
                            }
                        }

                        if (!addedCount) {
                            await sock.sendMessage(from, { react: { text: '⚠️', key: msg.key } });
                            return reply('⚠️ *No valid media URLs found!*');
                        }

                        mentionCfg.enabled = true;
                        saveMentionCfg();

                        await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
                        return reply(`✅ *ᴀᴅᴅᴇᴅ ${addedCount} ɪᴛᴇᴍꜱ!* (Total saved: *${mentionCfg.items.length}*)`);
                    }

                    const item = await buildItemFromMessage(quoted, restText);
                    if (!item) {
                        await sock.sendMessage(from, { react: { text: '⚠️', key: msg.key } });
                        return reply(
                            `⚠️ *ʀᴇᴘʟʏ ᴛᴏ ᴀ ᴠᴏɪᴄᴇ / ɪᴍᴀɢᴇ / ᴠɪᴅᴇᴏ / ꜱᴛɪᴄᴋᴇʀ ᴏʀ ɢɪᴠᴇ ᴛᴇxᴛ / ᴜʀʟ!*\n` +
                            `_Ex: Reply to voice with \`${p}mention add\` or \`${p}mention add url1, url2\`_`
                        );
                    }

                    mentionCfg.items.push(item);
                    mentionCfg.enabled = true;
                    saveMentionCfg();

                    await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
                    return reply(
                        `✅ *ᴀᴅᴅᴇᴅ ${item.label.toUpperCase()}!* (Total saved: *${mentionCfg.items.length}*)\n` +
                        (item.url ? `🔗 ${item.url}` : '')
                    );
                } catch (err) {
                    console.error('❌ [MENTION ADD ERROR]:', err.message);
                    await sock.sendMessage(from, { react: { text: '❌', key: msg.key } });
                    return sock.sendMessage(from, { text: CALM_ERROR }, { quoted: msg });
                }
            }

            // Replace everything with a single item
            if (sub === 'set') {
                await sock.sendMessage(from, { react: { text: '⏳', key: msg.key } });
                try {
                    const item = await buildItemFromMessage(quoted, restText);
                    if (!item) {
                        await sock.sendMessage(from, { react: { text: '⚠️', key: msg.key } });
                        return reply(
                            `⚠️ *ʀᴇᴘʟʏ ᴛᴏ ᴀ ᴠᴏɪᴄᴇ / ɪᴍᴀɢᴇ / ᴠɪᴅᴇᴏ / ꜱᴛɪᴄᴋᴇʀ ᴏʀ ɢɪᴠᴇ ᴛᴇxᴛ / ᴜʀʟ!*\n` +
                            `_Ex: \`${p}mention set Hey! I am busy.\`_`
                        );
                    }

                    mentionCfg.items = [item];
                    mentionCfg.enabled = true;
                    saveMentionCfg();

                    await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
                    return reply(
                        `✅ *ᴍᴇɴᴛɪᴏɴ ${item.label.toUpperCase()} ꜱᴇᴛ & ᴇɴᴀʙʟᴇᴅ!*\n` +
                        (item.url ? `🔗 ${item.url}` : '')
                    );
                } catch (err) {
                    console.error('❌ [MENTION SET ERROR]:', err.message);
                    await sock.sendMessage(from, { react: { text: '❌', key: msg.key } });
                    return sock.sendMessage(from, { text: CALM_ERROR }, { quoted: msg });
                }
            }

            // List all saved items
            if (sub === 'list') {
                if (!mentionCfg.items.length) {
                    return reply(`⚠️ *ɴᴏ ᴍᴇɴᴛɪᴏɴ ʀᴇᴘʟɪᴇꜱ ꜱᴀᴠᴇᴅ!* Use \`${p}mention add\`.`);
                }
                const lines = mentionCfg.items.map((it, i) => {
                    const detail = it.type === 'text'
                        ? it.text.slice(0, 35)
                        : (it.url || '');
                    return `*${i + 1}.* [${it.type.toUpperCase()}] ${detail}`;
                }).join('\n');

                return reply(
                    `╭━━〔 *📋 ꜱᴀᴠᴇᴅ ᴍᴇɴᴛɪᴏɴ ʀᴇᴘʟɪᴇꜱ (${mentionCfg.items.length})* 〕━━╮\n\n` +
                    `${lines}\n\n` +
                    `_Delete one: \`${p}mention del <number>\`_\n` +
                    `_Clear all: \`${p}mention clear\`_`
                );
            }

            // Delete specific item by number
            if (sub === 'del' || sub === 'delete' || sub === 'remove') {
                const idx = parseInt(args[1], 10) - 1;
                if (isNaN(idx) || idx < 0 || idx >= mentionCfg.items.length) {
                    return reply(`⚠️ *Provide a valid number (1-${mentionCfg.items.length})!*`);
                }
                const removed = mentionCfg.items.splice(idx, 1)[0];
                saveMentionCfg();
                return reply(`🗑️ *ʀᴇᴍᴏᴠᴇᴅ #${idx + 1} (${removed.type.toUpperCase()})!* Remaining: *${mentionCfg.items.length}*`);
            }

            // Clear all items
            if (sub === 'clear' || sub === 'reset') {
                mentionCfg.items = [];
                mentionCfg.enabled = false;
                saveMentionCfg();
                return reply('🗑️ *ᴀʟʟ ᴍᴇɴᴛɪᴏɴ ʀᴇᴘʟɪᴇꜱ ᴄʟᴇᴀʀᴇᴅ & ᴅɪꜱᴀʙʟᴇᴅ!*');
            }

            // Default: Status & Help
            return reply(
                `╭━━〔 *🔔 ᴀᴜᴛᴏ-ᴍᴇɴᴛɪᴏɴ ʀᴇᴘʟʏ* 〕━━╮\n` +
                `┃ *ꜱᴛᴀᴛᴜꜱ:* ${mentionCfg.enabled ? 'ON ✅' : 'OFF ❌'}\n` +
                `┃ *ꜱᴀᴠᴇᴅ ɪᴛᴇᴍꜱ:* ${mentionCfg.items.length} (Random Shuffle)\n` +
                `╰━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
                `*◈ ᴄᴏᴍᴍᴀɴᴅꜱ:*\n` +
                `• \`${p}mention add\` — Reply to Voice/Image/Video/Sticker (or pass text / url1, url2)\n` +
                `• \`${p}mention set\` — Replace all with one item\n` +
                `• \`${p}mention list\` — View all saved replies & URLs\n` +
                `• \`${p}mention del 1\` — Delete item #1\n` +
                `• \`${p}mention on\` / \`off\` — Toggle`
            );
        }
    }
];