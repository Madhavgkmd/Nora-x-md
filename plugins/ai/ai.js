const axios = require('axios');
const { downloadContentFromMessage } = require('@whiskeysockets/baileys');

const API_BASE = (process.env.KIRAXMD_API || 'https://kiraxmd-api.onrender.com').replace(/\/+$/, '');
const CALM_ERROR = '⚠️ Something went wrong. Please try again in a moment.';
const MAX_RETRIES = 3;
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function unwrapMsg(m) {
    if (!m) return null;
    if (m.deviceSentMessage) return unwrapMsg(m.deviceSentMessage.message);
    if (m.ephemeralMessage) return unwrapMsg(m.ephemeralMessage.message);
    if (m.viewOnceMessage) return unwrapMsg(m.viewOnceMessage.message);
    if (m.viewOnceMessageV2) return unwrapMsg(m.viewOnceMessageV2.message);
    if (m.documentWithCaptionMessage) return unwrapMsg(m.documentWithCaptionMessage.message);
    return m;
}

function getQuery(msg, args) {
    let query = args.join(' ').trim();
    if (!query) {
        const root = unwrapMsg(msg.message);
        const q = unwrapMsg(root?.extendedTextMessage?.contextInfo?.quotedMessage);
        query = q?.conversation || q?.extendedTextMessage?.text || q?.imageMessage?.caption || '';
    }
    return query.trim();
}

function getImageMedia(msg) {
    const root = unwrapMsg(msg.message);
    const quoted = unwrapMsg(root?.extendedTextMessage?.contextInfo?.quotedMessage);
    if (quoted?.imageMessage) return { node: quoted.imageMessage, type: 'image' };
    if (root?.imageMessage) return { node: root.imageMessage, type: 'image' };
    if (quoted?.documentMessage && String(quoted.documentMessage.mimetype || '').startsWith('image/')) {
        return { node: quoted.documentMessage, type: 'document' };
    }
    if (root?.documentMessage && String(root.documentMessage.mimetype || '').startsWith('image/')) {
        return { node: root.documentMessage, type: 'document' };
    }
    return null;
}

async function sendCalmError(sock, from, msg) {
    try {
        await sock.sendMessage(from, { react: { text: '❌', key: msg.key } });
        await sock.sendMessage(from, { text: CALM_ERROR }, { quoted: msg });
    } catch {}
}

async function withRetry(fn, retries = MAX_RETRIES, delayMs = 1200) {
    for (let attempt = 1; attempt <= retries; attempt++) {
        try {
            return await fn();
        } catch (err) {
            if (attempt >= retries) throw err;
            await sleep(delayMs);
        }
    }
}

async function streamToBuffer(stream) {
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    return Buffer.concat(chunks);
}

async function uploadImageBuffer(buffer, prefix = 'img') {
    const blob = new Blob([buffer], { type: 'image/jpeg' });
    const fileName = `${prefix}_${Date.now()}.jpg`;

    // 1. Tmpfiles (fast direct link)
    try {
        const form = new FormData();
        form.append('file', blob, fileName);
        const res = await fetch('https://tmpfiles.org/api/v1/upload', {
            method: 'POST',
            body: form,
            headers: { 'User-Agent': 'Mozilla/5.0' },
            signal: AbortSignal.timeout(20000)
        });
        const data = await res.json();
        if (data?.data?.url) {
            return data.data.url.replace('http://', 'https://').replace('tmpfiles.org/', 'tmpfiles.org/dl/');
        }
    } catch {}

    // 2. Catbox
    try {
        const form = new FormData();
        form.append('reqtype', 'fileupload');
        form.append('fileToUpload', blob, fileName);
        const res = await fetch('https://catbox.moe/user/api.php', {
            method: 'POST',
            body: form,
            headers: { 'User-Agent': 'Mozilla/5.0' },
            signal: AbortSignal.timeout(20000)
        });
        const text = (await res.text()).trim();
        if (res.ok && text.startsWith('http')) return text;
    } catch {}

    // 3. Litterbox (72h)
    try {
        const form = new FormData();
        form.append('reqtype', 'fileupload');
        form.append('time', '72h');
        form.append('fileToUpload', blob, fileName);
        const res = await fetch('https://litterbox.catbox.moe/resources/internals/api.php', {
            method: 'POST',
            body: form,
            headers: { 'User-Agent': 'Mozilla/5.0' },
            signal: AbortSignal.timeout(20000)
        });
        const text = (await res.text()).trim();
        if (res.ok && text.startsWith('http')) return text;
    } catch {}

    // 4. Uguu
    try {
        const form = new FormData();
        form.append('files[]', blob, fileName);
        const res = await fetch('https://uguu.se/upload', {
            method: 'POST',
            body: form,
            headers: { 'User-Agent': 'Mozilla/5.0' },
            signal: AbortSignal.timeout(20000)
        });
        const data = await res.json();
        if (data?.success && data?.files?.[0]?.url) return data.files[0].url;
    } catch {}

    // 5. Qu.ax
    try {
        const form = new FormData();
        form.append('files[]', blob, fileName);
        const res = await fetch('https://qu.ax/upload.php', {
            method: 'POST',
            body: form,
            headers: { 'User-Agent': 'Mozilla/5.0' },
            signal: AbortSignal.timeout(20000)
        });
        const data = await res.json();
        if (data?.success && data?.files?.[0]?.url) return data.files[0].url;
    } catch {}

    throw new Error('upload_failed');
}

function createAiChatCommand(command, model, emoji, aliases = []) {
    return {
        command,
        aliases,
        category: 'ai',
        async execute(sock, msg, args, { reply, prefix }) {
            const from = msg.key.remoteJid;
            const query = getQuery(msg, args);
            if (!query) {
                return reply(`⚠️ *Provide a prompt!*\n_Ex: ${prefix || '.'}${command} hey_`); }  await sock.sendMessage(from, { react: { text: emoji, key: msg.key } }); try { const answer = await withRetry(async () => { const { data } = await axios.get( `${API_BASE}/api/aichat?prompt=${encodeURIComponent(query)}&model=${encodeURIComponent(model)}`,
                        { timeout: 60000 }
                    );
                    const resText = data?.result?.response;
                    if (data?.status && resText) return String(resText).trim();
                    throw new Error('empty');
                });

                await sock.sendMessage(from, { react: { text: '✨', key: msg.key } });
                await sock.sendMessage(from, { text: answer }, { quoted: msg });
            } catch {
                await sendCalmError(sock, from, msg);
            }
        }
    };
}

module.exports = [
    // 1. GPT-4 (Text Only, model=5.6)
    {
        command: 'chatgpt4',
        aliases: ['gpt', 'gpt4'],
        category: 'ai',
        async execute(sock, msg, args, { reply }) {
            const from = msg.key.remoteJid;
            const query = getQuery(msg, args);
            if (!query) {
                return reply('⚠️ ᴡʜᴀᴛ ᴅᴏ ʏᴏᴜ ᴡᴀɴᴛ ᴛᴏ ᴀsᴋ?\n_ᴇxᴀᴍᴘʟᴇ: .ɢᴘᴛ ᴡʀɪᴛᴇ ᴀɴ ᴇꜱꜱᴀʏ ᴀʙᴏᴜᴛ ɪɴᴅɪᴀ_');
            }

            await sock.sendMessage(from, { react: { text: '🧠', key: msg.key } });
            try {
                let aiResponse = await withRetry(async () => {
                    const { data } = await axios.get(
                        `${API_BASE}/api/gpt4?prompt=${encodeURIComponent(query)}&model=5.6`,
                        { timeout: 60000 }
                    );
                    if (data?.status && data?.result) return String(data.result);
                    throw new Error('empty');
                });

                aiResponse = aiResponse
                    .replace(/---\s*<Carousel[^>]*>[\s\S]*?<\/Carousel>/gi, '')
                    .replace(/<Carousel[^>]*>[\s\S]*?<\/Carousel>/gi, '')
                    .replace(/<Image[^>]*>/gi, '')
                    .replace(/<ElicitationsGroup[^>]*>[\s\S]*?<\/ElicitationsGroup>/gi, '')
                    .replace(/<Elicitation[^>]*>/gi, '')
                    .trim();

                await sock.sendMessage(from, { react: { text: '✨', key: msg.key } });
                await sock.sendMessage(from, { text: aiResponse }, { quoted: msg });
            } catch {
                await sendCalmError(sock, from, msg);
            }
        }
    },

    // 2. CLAUDE
    {
        command: 'claude',
        aliases: ['claudeai'],
        category: 'ai',
        async execute(sock, msg, args, { reply, prefix }) {
            const from = msg.key.remoteJid;
            const query = getQuery(msg, args);
            if (!query) {
                return reply(`⚠️ *Provide a prompt for Claude!*\n_Ex: ${prefix || '.'}claude essay about india_`);
            }

            await sock.sendMessage(from, { react: { text: '🤖', key: msg.key } });
            try {
                const text = await withRetry(async () => {
                    const { data } = await axios.get(`${API_BASE}/api/claude?text=${encodeURIComponent(query)}`, { timeout: 60000 });
                    if (data?.status && data?.result) return String(data.result).trim();
                    throw new Error('empty');
                });

                await sock.sendMessage(from, { react: { text: '✨', key: msg.key } });
                await sock.sendMessage(from, { text }, { quoted: msg });
            } catch {
                await sendCalmError(sock, from, msg);
            }
        }
    },

    // 3. AI (GPT-3)
    {
        command: 'ai',
        aliases: ['gpt3', 'ask'],
        category: 'ai',
        async execute(sock, msg, args, { reply, prefix }) {
            const from = msg.key.remoteJid;
            const query = getQuery(msg, args);
            if (!query) {
                return reply(`⚠️ *Ask something!*\n_Ex: ${prefix || '.'}ai hey_`);
            }

            await sock.sendMessage(from, { react: { text: '✨', key: msg.key } });
            try {
                const text = await withRetry(async () => {
                    const { data } = await axios.get(`${API_BASE}/api/ai?q=${encodeURIComponent(query)}`, { timeout: 60000 });
                    if (data?.status && data?.result) return String(data.result).trim();
                    throw new Error('empty');
                });

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
                await sock.sendMessage(from, { text }, { quoted: msg });
            } catch {
                await sendCalmError(sock, from, msg);
            }
        }
    },

    // 4. DEEPSEEK
    {
        command: 'deepseek',
        aliases: ['ds', 'deepseekai'],
        category: 'ai',
        async execute(sock, msg, args, { reply, prefix }) {
            const from = msg.key.remoteJid;
            const query = getQuery(msg, args);
            if (!query) {
                return reply(`⚠️ *Provide a prompt for DeepSeek!*\n_Ex: ${prefix || '.'}deepseek hey_`);
            }

            await sock.sendMessage(from, { react: { text: '🐋', key: msg.key } });
            try {
                const answer = await withRetry(async () => {
                    const { data } = await axios.get(`${API_BASE}/api/deepseek?prompt=${encodeURIComponent(query)}`, { timeout: 60000 });
                    if (data?.status && data?.result?.response) return String(data.result.response).trim();
                    throw new Error('empty');
                });

                await sock.sendMessage(from, { react: { text: '✨', key: msg.key } });
                await sock.sendMessage(from, { text: answer }, { quoted: msg });
            } catch {
                await sendCalmError(sock, from, msg);
            }
        }
    },

    // 5. GEMINI
    {
        command: 'gemini',
        aliases: ['geminiai', 'bard'],
        category: 'ai',
        async execute(sock, msg, args, { reply, prefix }) {
            const from = msg.key.remoteJid;
            const query = getQuery(msg, args);
            if (!query) {
                return reply(`⚠️ *Provide a prompt for Gemini!*\n_Ex: ${prefix || '.'}gemini heyy_`);
            }

            await sock.sendMessage(from, { react: { text: '💎', key: msg.key } });
            try {
                const text = await withRetry(async () => {
                    const { data } = await axios.get(`${API_BASE}/api/gemini?q=${encodeURIComponent(query)}`, { timeout: 60000 });
                    if (data?.status && data?.result) return String(data.result).trim();
                    throw new Error('empty');
                });

                await sock.sendMessage(from, { react: { text: '✨', key: msg.key } });
                await sock.sendMessage(from, { text }, { quoted: msg });
            } catch {
                await sendCalmError(sock, from, msg);
            }
        }
    },

    // 6. MATHGPT (Text & Image Solver)
    {
        command: 'mathgpt',
        aliases: ['math', 'solve'],
        category: 'ai',
        async execute(sock, msg, args, { reply, prefix }) {
            const from = msg.key.remoteJid;
            const p = prefix || '.';
            const imgMedia = getImageMedia(msg);

            const query = args.join(' ').trim();
            const isUrl = /^https?:\/\/\S+/i.test(query);

            if (!query && !imgMedia) {
                return reply(
                    `⚠️ *Provide a math problem or reply to a math image!*\n` +
                    `_Text: ${p}mathgpt 2+2_\n` +
                    `_Image: Reply to a math photo with ${p}mathgpt_` ); }  await sock.sendMessage(from, { react: { text: '🧮', key: msg.key } }); try { let apiUrl; if (imgMedia) { const stream = await downloadContentFromMessage(imgMedia.node, imgMedia.type); const buf = await streamToBuffer(stream); const imgUrl = await uploadImageBuffer(buf, 'math'); apiUrl = `${API_BASE}/api/mathgpt?image=${encodeURIComponent(imgUrl)}` + (query ? `&q=${encodeURIComponent(query)}` : '');
                } else if (isUrl) {
                    apiUrl = `${API_BASE}/api/mathgpt?image=${encodeURIComponent(query)}`;
                } else {
                    apiUrl = `${API_BASE}/api/mathgpt?q=${encodeURIComponent(query)}`;
                }

                const answer = await withRetry(async () => {
                    const { data } = await axios.get(apiUrl, { timeout: 60000 });
                    if (data?.status && data?.result?.answer) return String(data.result.answer).trim();
                    throw new Error('empty');
                });

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
                await sock.sendMessage(from, { text: answer }, { quoted: msg });
            } catch {
                await sendCalmError(sock, from, msg);
            }
        }
    },

    // 7. NOTEGPT
    {
        command: 'notegpt',
        aliases: ['note', 'notes'],
        category: 'ai',
        async execute(sock, msg, args, { reply, prefix }) {
            const from = msg.key.remoteJid;
            const query = getQuery(msg, args);
            if (!query) {
                return reply(`⚠️ *Provide a topic for NoteGPT!*\n_Ex: ${prefix || '.'}notegpt tea_`);
            }

            await sock.sendMessage(from, { react: { text: '📝', key: msg.key } });
            try {
                const text = await withRetry(async () => {
                    const { data } = await axios.get(`${API_BASE}/api/notegpt?prompt=${encodeURIComponent(query)}`, { timeout: 60000 });
                    if (data?.status && data?.result?.text) return String(data.result.text).trim();
                    throw new Error('empty');
                });

                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
                await sock.sendMessage(from, { text }, { quoted: msg });
            } catch {
                await sendCalmError(sock, from, msg);
            }
        }
    },

    // 8. STORY AI
    {
        command: 'storyai',
        aliases: [ 'writestory'],
        category: 'ai',
        async execute(sock, msg, args, { reply, prefix }) {
            const from = msg.key.remoteJid;
            const query = getQuery(msg, args);
            if (!query) {
                return reply(`⚠️ *Provide a topic for Story AI!*\n_Ex: ${prefix || '.'}storyai man_`);
            }

            await sock.sendMessage(from, { react: { text: '📖', key: msg.key } });
            try {
                const story = await withRetry(async () => {
                    const { data } = await axios.get(`${API_BASE}/api/storyai?text=${encodeURIComponent(query)}`, { timeout: 60000 });
                    if (data?.status && data?.result?.story) return String(data.result.story).trim();
                    throw new Error('empty');
                });

                await sock.sendMessage(from, { react: { text: '✨', key: msg.key } });
                await sock.sendMessage(from, { text: story }, { quoted: msg });
            } catch {
                await sendCalmError(sock, from, msg);
            }
        }
    },

    // 9. TALK AI
    {
        command: 'talkai',
        aliases: ['talk', 'chat'],
        category: 'ai',
        async execute(sock, msg, args, { reply, prefix }) {
            const from = msg.key.remoteJid;
            const query = getQuery(msg, args);
            if (!query) {
                return reply(`⚠️ *Say something to Talk AI!*\n_Ex: ${prefix || '.'}talkai heyy_`);
            }

            await sock.sendMessage(from, { react: { text: '💬', key: msg.key } });
            try {
                const response = await withRetry(async () => {
                    const { data } = await axios.get(`${API_BASE}/api/talkai?q=${encodeURIComponent(query)}`, { timeout: 60000 });
                    if (data?.status && data?.result?.response) return String(data.result.response).trim();
                    throw new Error('empty');
                });

                await sock.sendMessage(from, { react: { text: '✨', key: msg.key } });
                await sock.sendMessage(from, { text: response }, { quoted: msg });
            } catch {
                await sendCalmError(sock, from, msg);
            }
        }
    },

    // 10. AI CHAT HUB (Auto Fallback + 6 Models)
    createAiChatCommand('aichat', 'auto', '⚡', ['chatbox', 'hub']),
    createAiChatCommand('ark', 'ark', '🚀', ['arkai']),
    createAiChatCommand('zag', 'zag', '⚡', ['zagai']),
    createAiChatCommand('seek', 'seek', '🔎', ['seekai']),
    createAiChatCommand('voiceai', 'voiceai', '🎙️', ['vai']),
    createAiChatCommand('writer', 'writer', '✍️', ['writerai']),
    createAiChatCommand('serv', 'serv', '🤖', ['servai'])
];