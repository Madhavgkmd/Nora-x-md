// File: plugins/games/tod.js
const https = require('https');
const axios = require('axios');

const API_BASES = [
    (process.env.NORA_API || 'https://nora-api-3u2w.onrender.com').replace(/\/+$/, ''),
    (process.env.KIRAXMD_API || 'https://kiraxmd-api.onrender.com').replace(/\/+$/, '')
].filter((v, i, a) => v && a.indexOf(v) === i);

const ipv4Agent = new https.Agent({ family: 4, keepAlive: false });

async function fetchTod(type) {
    const cleanType = type === 'dare' ? 'dare' : 'truth';
    let lastErr = null;

    for (const base of API_BASES) {
        try {
            const url = `${base}/api/tod?type=${cleanType}`;
            const { data } = await axios.get(url, {
                timeout: 35000,
                httpsAgent: ipv4Agent,
                headers: { 'User-Agent': 'Mozilla/5.0' }
            });

            const question = data?.question || (Array.isArray(data?.result) ? data.result[0] : data?.result);
            if (data?.status && question) {
                return {
                    type: String(data.type || cleanType).toUpperCase(),
                    rating: String(data.rating || 'PG').toUpperCase(),
                    question: String(question).trim()
                };
            }
            throw new Error('Failed to fetch question from API.');
        } catch (err) {
            lastErr = err;
        }
    }

    throw lastErr || new Error('Failed to fetch question from API.');
}

async function sendTod(sock, msg, from, reply, type) {
    await sock.sendMessage(from, { react: { text: '⏳', key: msg.key } }).catch(() => {});
    try {
        const res = await fetchTod(type);
        const icon = res.type === 'DARE' ? '🔥' : '🤫';
        const title = res.type === 'DARE' ? 'ᴅᴀʀᴇ' : 'ᴛʀᴜᴛʜ';

        await sock.sendMessage(from, { react: { text: icon, key: msg.key } }).catch(() => {});
        return reply(
            `╭━━〔 *${icon} ${title}* 〕━━╮\n` +
            `┃ *🏷️ ʀᴀᴛɪɴɢ:* ${res.rating}\n` +
            `╰━━━━━━━━━━━━━━╯\n\n` +
            `*${res.question}*`
        );
    } catch (err) {
        await sock.sendMessage(from, { react: { text: '❌', key: msg.key } }).catch(() => {});
        return reply(`❌ *ᴛᴏᴅ ᴇʀʀᴏʀ:* ${err.message}`);
    }
}

module.exports = [
    // 1. TRUTH
    {
        command: 'truth',
        aliases: ['t'],
        category: 'games',
        async execute(sock, msg, args, { from, reply }) {
            return await sendTod(sock, msg, from, reply, 'truth');
        }
    },

    // 2. DARE
    {
        command: 'dare',
        aliases: ['d'],
        category: 'games',
        async execute(sock, msg, args, { from, reply }) {
            return await sendTod(sock, msg, from, reply, 'dare');
        }
    },

    // 3. TOD (Random Truth or Dare)
    {
        command: 'tod',
        aliases: ['truthordare'],
        category: 'games',
        async execute(sock, msg, args, { from, reply }) {
            const arg = (args[0] || '').toLowerCase();
            const type = (arg === 'truth' || arg === 't')
                ? 'truth'
                : (arg === 'dare' || arg === 'd')
                    ? 'dare'
                    : (Math.random() < 0.5 ? 'truth' : 'dare');
            return await sendTod(sock, msg, from, reply, type);
        }
    }
];
