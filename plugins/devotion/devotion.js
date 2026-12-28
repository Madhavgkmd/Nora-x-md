// File: plugins/devotion/devotion.js
const axios = require('axios');

const API_BASES = [
    (process.env.NORA_API || 'https://nora-api-3u2w.onrender.com').replace(/\/+$/, ''),
    (process.env.KIRAXMD_API || 'https://kiraxmd-api.onrender.com').replace(/\/+$/, '')
].filter((v, i, a) => v && a.indexOf(v) === i);

const CALM_ERROR = '⚠️ Something went wrong. Please try again in a moment.';
const NORA_FOOTER = '\n\n_ᴘᴏᴡᴇʀᴇᴅ ʙʏ ɴᴏʀᴀ x ᴍᴅ_';
const MAX_RETRIES = 2;
const MAX_MSG_LEN = 3800;

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function unwrapMsg(m) {
    if (!m) return null;
    if (m.deviceSentMessage) return unwrapMsg(m.deviceSentMessage.message);
    if (m.ephemeralMessage) return unwrapMsg(m.ephemeralMessage.message);
    if (m.viewOnceMessage) return unwrapMsg(m.viewOnceMessage.message);
    if (m.viewOnceMessageV2) return unwrapMsg(m.viewOnceMessageV2.message);
    return m;
}

function getInput(msg, args) {
    let text = args.join(' ').trim();
    if (!text) {
        const root = unwrapMsg(msg.message);
        const q = unwrapMsg(root?.extendedTextMessage?.contextInfo?.quotedMessage);
        text = (q?.conversation || q?.extendedTextMessage?.text || '').trim();
    }
    return text;
}

async function sendCalmError(sock, from, msg) {
    try {
        await sock.sendMessage(from, { react: { text: '❌', key: msg.key } });
        await sock.sendMessage(from, { text: CALM_ERROR }, { quoted: msg });
    } catch {}
}

async function fetchWithRetry(apiPath, timeout = 30000) {
    let lastErr = null;
    for (const base of API_BASES) {
        for (let i = 1; i <= MAX_RETRIES; i++) {
            try {
                const { data } = await axios.get(`${base}${apiPath}`, { timeout });
                if (data && data.status && data.result) return data;
                throw new Error('empty');
            } catch (err) {
                lastErr = err;
                if (i < MAX_RETRIES) await sleep(1200);
            }
        }
    }
    throw lastErr || new Error('all_apis_failed');
}

async function sendLongText(sock, from, msg, text, footer) {
    const cleanFooter = (footer || NORA_FOOTER).trim();
    const fullText = `${text.trim()}\n\n${cleanFooter}`;

    if (fullText.length <= MAX_MSG_LEN) {
        await sock.sendMessage(from, { text: fullText }, { quoted: msg });
        return;
    }

    const lines = text.trim().split('\n');
    const chunks = [];
    let current = '';

    for (const line of lines) {
        if ((current + '\n' + line).length > MAX_MSG_LEN) {
            if (current) chunks.push(current.trim());
            current = line;
        } else {
            current = current ? `${current}\n${line}` : line;
        }
    }
    if (current) chunks.push(current.trim());

    for (let i = 0; i < chunks.length; i++) {
        const isLast = i === chunks.length - 1;
        const body = isLast ? `${chunks[i]}\n\n${cleanFooter}` : chunks[i];
        await sock.sendMessage(from, { text: body }, i === 0 ? { quoted: msg } : {});
        if (!isLast) await sleep(500);
    }
}

module.exports = [
    // ==========================================
    // 🕉️ 1. BHAGAVAD GITA
    // ==========================================
    {
        command: 'gita',
        aliases: ['bhagavadgita', 'bg'],
        category: 'devotion',
        async execute(sock, msg, args, { reply, prefix, footerText }) {
            const from = msg.key.remoteJid;
            const p = prefix || '.';
            const raw = getInput(msg, args);

            if (!raw) {
                return reply(
                    `⚠️ *ᴘʀᴏᴠɪᴅᴇ ᴄʜᴀᴘᴛᴇʀ ᴏʀ ᴄʜᴀᴘᴛᴇʀ:ᴠᴇʀꜱᴇ!*\n` +
                    `_ᴄʜᴀᴘᴛᴇʀ ꜱᴜᴍᴍᴀʀʏ: ${p}gita 1_\n` +
                    `_ꜱᴘᴇᴄɪꜰɪᴄ ᴠᴇʀꜱᴇ: ${p}gita 1:1 (or ${p}gita 1 1)_`
                );
            }

            const parts = raw.replace(/[:.\-/]+/g, ' ').trim().split(/\s+/);
            const chapter = parseInt(parts[0], 10);
            const verse = parts[1] ? parseInt(parts[1], 10) : null;

            if (!chapter || chapter < 1 || chapter > 18) {
                return reply(`⚠️ *ɪɴᴠᴀʟɪᴅ ᴄʜᴀᴘᴛᴇʀ!* Choose between \`1\` and \`18\`.`);
            }

            await sock.sendMessage(from, { react: { text: '🕉️', key: msg.key } });

            try {
                const apiPath = verse
                    ? `/api/gita?chapter=${chapter}&verse=${verse}`
                    : `/api/gita?chapter=${chapter}`;

                const data = await fetchWithRetry(apiPath);
                const r = data.result;

                let out = '';
                if (data.type === 'verse' || r.slok) {
                    out =
                        `*🕉️ ʙʜᴀɢᴀᴠᴀᴅ ɢɪᴛᴀ — ᴄʜᴀᴘᴛᴇʀ ${r.chapter}, ᴠᴇʀꜱᴇ ${r.verse}*\n` +
                        `━━━━━━━━━━━━━━━━━━━━━━\n` +
                        (r.slok ? `*📜 ꜱʜʟᴏᴋᴀ:*\n${r.slok}\n\n` : '') +
                        (r.transliteration ? `*🔤 ᴛʀᴀɴꜱʟɪᴛᴇʀᴀᴛɪᴏɴ:*\n_${r.transliteration}_\n\n` : '') +
                        (r.translation ? `*📖 ᴍᴇᴀɴɪɴɢ:*\n${r.translation}` : '');
                } else {
                    out =
                        `*🕉️ ʙʜᴀɢᴀᴠᴀᴅ ɢɪᴛᴀ — ᴄʜᴀᴘᴛᴇʀ ${r.chapter}*\n` +
                        `━━━━━━━━━━━━━━━━━━━━━━\n` +
                        (r.name ? `*📜 ɴᴀᴍᴇ:* ${r.name}\n` : '') +
                        (r.title ? `*🏷️ ᴛɪᴛʟᴇ:* ${r.title}\n` : '') +
                        (r.verses_count ? `*🔢 ᴠᴇʀꜱᴇꜱ:* ${r.verses_count}\n` : '') +
                        `\n*📖 ꜱᴜᴍᴍᴀʀʏ:*\n${r.summary || ''}`;
                }

                await sendLongText(sock, from, msg, out, footerText);
                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch {
                await sendCalmError(sock, from, msg);
            }
        }
    },

    // ==========================================
    // ☪️ 2. THE NOBLE QURAN
    // ==========================================
    {
        command: 'quran',
        aliases: ['alquran', 'ayah', 'surah'],
        category: 'devotion',
        async execute(sock, msg, args, { reply, prefix, footerText }) {
            const from = msg.key.remoteJid;
            const p = prefix || '.';
            const raw = getInput(msg, args);

            if (!raw) {
                return reply(
                    `⚠️ *ᴘʀᴏᴠɪᴅᴇ ꜱᴜʀᴀʜ ᴏʀ ꜱᴜʀᴀʜ:ᴀʏᴀʜ!*\n` +
                    `_ꜱᴘᴇᴄɪꜰɪᴄ ᴀʏᴀʜ: ${p}quran 2:255 (or ${p}quran 2 255)_\n` +
                    `_ꜰᴜʟʟ ꜱᴜʀᴀʜ: ${p}quran 1_`
                );
            }

            const parts = raw.replace(/[:.\-/]+/g, ' ').trim().split(/\s+/);
            const surah = parseInt(parts[0], 10);
            const ayah = parts[1] ? parseInt(parts[1], 10) : null;

            if (!surah || surah < 1 || surah > 114) {
                return reply(`⚠️ *ɪɴᴠᴀʟɪᴅ ꜱᴜʀᴀʜ!* Choose between \`1\` and \`114\`.`);
            }

            await sock.sendMessage(from, { react: { text: '☪️', key: msg.key } });

            try {
                const apiPath = ayah
                    ? `/api/quran?surah=${surah}&ayah=${ayah}`
                    : `/api/quran?surah=${surah}`;

                const data = await fetchWithRetry(apiPath, 45000);
                const r = data.result;

                let out = '';
                if (data.type === 'ayah' || r.text) {
                    out =
                        `*☪️ ᴛʜᴇ ɴᴏʙʟᴇ Qᴜʀᴀɴ*\n` +
                        `━━━━━━━━━━━━━━━━━━━━━━\n` +
                        `*📖 ꜱᴜʀᴀʜ:* ${r.surah_name || `Surah ${r.surah}`} (${r.surah}:${r.ayah})\n\n` +
                        `${r.text}`;
                } else if (Array.isArray(r.ayahs)) {
                    const versesText = r.ayahs
                        .map(a => `*${a.number}.* ${a.text}`)
                        .join('\n\n');

                    out =
                        `*☪️ ꜱᴜʀᴀʜ ${r.surah_name || r.surah} (${r.surah})*\n` +
                        `*🔢 ᴛᴏᴛᴀʟ ᴀʏᴀʜꜱ:* ${r.total_ayahs || r.ayahs.length}\n` +
                        `━━━━━━━━━━━━━━━━━━━━━━\n\n` +
                        `${versesText}`;
                } else {
                    throw new Error('empty');
                }

                await sendLongText(sock, from, msg, out, footerText);
                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch {
                await sendCalmError(sock, from, msg);
            }
        }
    },

    // ==========================================
    // ✝️ 3. HOLY BIBLE
    // ==========================================
    {
        command: 'bible',
        aliases: ['holybible', 'verse', 'scripture'],
        category: 'devotion',
        async execute(sock, msg, args, { reply, prefix, footerText }) {
            const from = msg.key.remoteJid;
            const p = prefix || '.';
            const query = getInput(msg, args);

            if (!query) {
                return reply(
                    `⚠️ *ᴘʀᴏᴠɪᴅᴇ ᴀ ʙɪʙʟᴇ ᴠᴇʀꜱᴇ ᴏʀ ᴄʜᴀᴘᴛᴇʀ!*\n` +
                    `_ᴠᴇʀꜱᴇ: ${p}bible John 3:16_\n` +
                    `_ᴄʜᴀᴘᴛᴇʀ: ${p}bible Genesis 1_`
                );
            }

            await sock.sendMessage(from, { react: { text: '✝️', key: msg.key } });

            try {
                const data = await fetchWithRetry(
                    `/api/bible?q=${encodeURIComponent(query)}`,
                    45000
                );
                const r = data.result;
                if (!r?.text) throw new Error('empty');

                const out =
                    `*✝️ ʜᴏʟʏ ʙɪʙʟᴇ — ${r.reference || query}*\n` +
                    (r.translation ? `_📖 ${r.translation}_\n` : '') +
                    `━━━━━━━━━━━━━━━━━━━━━━\n\n` +
                    `${String(r.text).trim()}`;

                await sendLongText(sock, from, msg, out, footerText);
                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch {
                await sendCalmError(sock, from, msg);
            }
        }
    },

    // ==========================================
    // 🏹 4. VALMIKI RAMAYANA
    // ==========================================
    {
        command: 'ramayana',
        aliases: ['ramayan', 'valmiki'],
        category: 'devotion',
        async execute(sock, msg, args, { reply, prefix, footerText }) {
            const from = msg.key.remoteJid;
            const p = prefix || '.';
            const raw = getInput(msg, args);

            if (!raw) {
                return reply(
                    `⚠️ *ᴘʀᴏᴠɪᴅᴇ ᴋᴀɴᴅᴀ, ᴄʜᴀᴘᴛᴇʀ & ᴠᴇʀꜱᴇ!*\n` +
                    `• \`${p}ramayana list\` — List all 7 Kandas\n` +
                    `• \`${p}ramayana 3 1\` — Full Chapter\n` +
                    `• \`${p}ramayana 3 1:1\` — Single Verse\n` +
                    `_Kandas: 1=Bala, 2=Ayodhya, 3=Aranya, 4=Kishkindha, 5=Sundara, 6=Yuddha, 7=Uttara_`
                );
            }

            await sock.sendMessage(from, { react: { text: '🏹', key: msg.key } });

            try {
                const tokens = raw.replace(/[:.\-/]+/g, ' ').trim().split(/\s+/);
                const kanda = tokens[0].toLowerCase();

                if (kanda === 'list' || kanda === 'kandas') {
                    const data = await fetchWithRetry('/api/ramayana?kanda=list');
                    const list = Array.isArray(data.result) ? data.result : [];
                    if (!list.length) throw new Error('empty');

                    const lines = list.map(k => `*${k.id}.* ${k.name} (\`${k.key}\`)`).join('\n');
                    const out =
                        `*🏹 ᴠᴀʟᴍɪᴋɪ ʀᴀᴍᴀʏᴀɴᴀ — 7 ᴋᴀɴᴅᴀꜱ*\n` +
                        `━━━━━━━━━━━━━━━━━━━━━━\n\n` +
                        `${lines}\n\n` +
                        `_ᴇx: ${p}ramayana 3 1:1_`;

                    await sendLongText(sock, from, msg, out, footerText);
                    await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
                    return;
                }

                const chapter = tokens[1] ? parseInt(tokens[1], 10) : 1;
                const verse = tokens[2] ? parseInt(tokens[2], 10) : null;

                const apiPath = verse
                    ? `/api/ramayana?kanda=${encodeURIComponent(kanda)}&chapter=${chapter}&verse=${verse}`
                    : `/api/ramayana?kanda=${encodeURIComponent(kanda)}&chapter=${chapter}`;

                const data = await fetchWithRetry(apiPath, 45000);
                const r = data.result;

                const kandaTitle = String(r.kanda || kanda)
                    .replace(/_/g, ' ')
                    .replace(/\b\w/g, c => c.toUpperCase());

                let out = '';
                if (data.type === 'verse' || r.text) {
                    out =
                        `*🏹 ᴠᴀʟᴍɪᴋɪ ʀᴀᴍᴀʏᴀɴᴀ*\n` +
                        `*📜 ${kandaTitle} — Chapter ${r.chapter}, Verse ${r.verse}*\n` +
                        `━━━━━━━━━━━━━━━━━━━━━━\n\n` +
                        `${r.text}`;
                } else if (Array.isArray(r.verses)) {
                    const versesText = r.verses
                        .map(v => `*${v.verse}.* ${v.text}`)
                        .join('\n\n');

                    out =
                        `*🏹 ᴠᴀʟᴍɪᴋɪ ʀᴀᴍᴀʏᴀɴᴀ*\n` +
                        `*📜 ${kandaTitle} — Chapter ${r.chapter}*\n` +
                        `*🔢 ᴛᴏᴛᴀʟ ᴠᴇʀꜱᴇꜱ:* ${r.total_verses || r.verses.length}\n` +
                        `━━━━━━━━━━━━━━━━━━━━━━\n\n` +
                        `${versesText}`;
                } else {
                    throw new Error('empty');
                }

                await sendLongText(sock, from, msg, out, footerText);
                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch {
                await sendCalmError(sock, from, msg);
            }
        }
    }
];
