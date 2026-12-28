// File: plugins/knowledge/knowledge.js
const axios = require('axios');
const { addXP, formatPlayerTag, formatXPBadge, cleanDigits } = require('../games/xpStore');

const API_BASES = [
    (process.env.NORA_API || 'https://nora-api-3u2w.onrender.com').replace(/\/+$/, ''),
    (process.env.KIRAXMD_API || 'https://kiraxmd-api.onrender.com').replace(/\/+$/, '')
].filter((v, i, a) => v && a.indexOf(v) === i);

const NORA_FOOTER = '\n\n_ᴘᴏᴡᴇʀᴇᴅ ʙʏ ɴᴏʀᴀ ᴀʀᴇɴᴀ_';
const TIMEOUT_MS = 30 * 1000; // Silent 30s timeout

const quizByMsgId = new Map();

async function fetchApiJson(apiPath, timeout = 30000) {
    let lastErr = null;
    for (const base of API_BASES) {
        try {
            const { data } = await axios.get(`${base}${apiPath}`, { timeout });
            if (data && data.status) return data;
            throw new Error('empty');
        } catch (err) {
            lastErr = err;
        }
    }
    throw lastErr || new Error('API request failed.');
}

function unwrapMsg(m) {
    if (!m) return null;
    if (m.ephemeralMessage) return unwrapMsg(m.ephemeralMessage.message);
    if (m.viewOnceMessage) return unwrapMsg(m.viewOnceMessage.message);
    if (m.viewOnceMessageV2) return unwrapMsg(m.viewOnceMessageV2.message);
    return m;
}

function getMsgText(msg) {
    const m = unwrapMsg(msg?.message);
    return (m?.conversation || m?.extendedTextMessage?.text || '').trim();
}

function getStanzaId(msg) {
    const m = unwrapMsg(msg?.message);
    return m?.extendedTextMessage?.contextInfo?.stanzaId || '';
}

function getSenderIds(sock, msg, ctxSender = '') {
    const ids = new Set();
    const list = [
        ctxSender,
        msg?.key?.participantPn,
        msg?.key?.participant,
        msg?.key?.fromMe ? sock?.user?.id : '',
        msg?.key?.fromMe ? sock?.user?.lid : '',
        !msg?.key?.remoteJid?.endsWith('@g.us') ? msg?.key?.remoteJid : ''
    ];
    for (const c of list) {
        const d = cleanDigits(c);
        if (d) ids.add(d);
    }
    return [...ids];
}

function matchesAnyId(replierIds = [], targetIds = []) {
    return replierIds.some(id => targetIds.includes(id));
}

async function fetchQuizQuestion() {
    const data = await fetchApiJson('/api/quiz', 30000);
    const list = Array.isArray(data?.result) ? data.result : [];
    if (!data?.status || !list.length) throw new Error('Could not fetch quiz question.');
    const q = list[Math.floor(Math.random() * list.length)];
    const correctObj = (q.answers || []).find(a => a.correct);
    if (!correctObj) throw new Error('Quiz answer missing.');
    return {
        category: q.category || 'General',
        difficulty: (q.difficulty || 'medium').toUpperCase(),
        question: q.question,
        answers: q.answers,
        correctOption: String(correctObj.option).toUpperCase(),
        correctText: correctObj.text
    };
}

async function sendQuizRound(sock, match, quotedMsg, headerNote = '') {
    const q = await fetchQuizQuestion();
    match.q = q;
    match.state = 'active';
    match.expiresAt = Date.now() + TIMEOUT_MS;

    const p1Tag = formatPlayerTag(match.p1);
    const p2Tag = match.mode === 'ai' ? '🤖 *NORA AI (Lvl 15)*' : (match.p2 ? formatPlayerTag(match.p2) : '');
    const mentions = match.p2 ? [match.p1, match.p2] : [match.p1];

    let scoreHeader = '';
    if (match.mode === 'ai' || match.mode === 'pvp') {
        scoreHeader =
            `📊 *ʀᴏᴜɴᴅ ${match.round}/5* | ${p1Tag}: *${match.score1}* vs ${p2Tag}: *${match.score2}*\n` +
            `🎯 *ᴛᴜʀɴ:* ${match.turn === 1 ? p1Tag : p2Tag}\n\n`;
    }

    const optionsText = q.answers.map(a => `*${a.option}.* ${a.text}`).join('\n');
    const text =
        `${headerNote ? headerNote + '\n\n' : ''}` +
        `*🧠 ɴᴏʀᴀ ǫᴜɪᴢ*\n` +
        `${scoreHeader}` +
        `*ᴄᴀᴛᴇɢᴏʀʏ:* ${q.category} • *ʟᴇᴠᴇʟ:* ${q.difficulty}\n\n` +
        `*ǫ:* ${q.question}\n\n` +
        `${optionsText}\n\n` +
        `_Reply *A*, *B*, *C*, *D*, *skip*, or *stop*!_` +
        NORA_FOOTER;

    const sent = await sock.sendMessage(match.from, { text, mentions }, { quoted: quotedMsg });
    if (match.msgId) quizByMsgId.delete(match.msgId);
    match.msgId = sent?.key?.id;
    if (match.msgId) quizByMsgId.set(match.msgId, match);
}

module.exports = [
    // 1. QUIZ ARENA (Solo / AI / PvP)
    {
        command: 'quiz',
        aliases: ['trivia'],
        category: 'knowledge',
        async before(sock, msg, extra = {}) {
            const stanzaId = getStanzaId(msg);
            if (!stanzaId || !quizByMsgId.has(stanzaId)) return false;

            const match = quizByMsgId.get(stanzaId);
            const from = msg.key.remoteJid;
            if (match.from !== from) return false;

            const text = getMsgText(msg);
            if (!text) return false;

            const replierIds = getSenderIds(sock, msg, extra?.sender);
            const isP1 = matchesAnyId(replierIds, match.p1Ids);
            const isP2 = match.p2 ? matchesAnyId(replierIds, match.p2Ids) : false;
            if (!isP1 && !isP2) return false;

            const lower = text.toLowerCase();
            if (['stop', 'end', 'quit'].includes(lower)) {
                quizByMsgId.delete(stanzaId);
                await sock.sendMessage(from, { text: `🛑 *ǫᴜɪᴢ ꜱᴛᴏᴘᴘᴇᴅ!*${NORA_FOOTER}` }, { quoted: msg });
                return true;
            }

            if (Date.now() > match.expiresAt) {
                quizByMsgId.delete(stanzaId);
                await sock.sendMessage(from, {
                    text: `⏰ *ǫᴜɪᴢ ᴛɪᴍᴇᴏᴜᴛ!* (30s passed)${match.q ? ` Answer was *${match.q.correctOption}. ${match.q.correctText}*.` : ''}${NORA_FOOTER}`
                }, { quoted: msg });
                return true;
            }

            const upper = text.toUpperCase();

            // LOBBY
            if (match.state === 'lobby') {
                if (match.mode === 'pvp') {
                    if (!isP2) return false;
                    if (['reject', 'decline', 'no'].includes(lower)) {
                        quizByMsgId.delete(stanzaId);
                        await sock.sendMessage(from, { text: `❌ *ǫᴜɪᴢ ᴄʜᴀʟʟᴇɴɢᴇ ᴅᴇᴄʟɪɴᴇᴅ!*${NORA_FOOTER}` }, { quoted: msg });
                        return true;
                    }
                    if (!['start', 'accept'].includes(lower)) return false;
                    match.p2Ids = [...new Set([...match.p2Ids, ...replierIds])];
                } else {
                    if (!isP1 || lower !== 'start') return false;
                }

                try {
                    await sendQuizRound(sock, match, msg, `🔥 *ǫᴜɪᴢ ᴍᴀᴛᴄʜ ꜱᴛᴀʀᴛᴇᴅ!*`);
                } catch (e) {
                    quizByMsgId.delete(stanzaId);
                    await sock.sendMessage(from, { text: `❌ *ǫᴜɪᴢ ꜰᴀɪʟᴇᴅ:* ${e.message}` }, { quoted: msg });
                }
                return true;
            }

            if (match.mode === 'solo' && match.state === 'answered') {
                if (upper !== 'NEXT') return false;
                try {
                    await sendQuizRound(sock, match, msg);
                } catch (e) {
                    quizByMsgId.delete(stanzaId);
                    await sock.sendMessage(from, { text: `❌ *ǫᴜɪᴢ ꜰᴀɪʟᴇᴅ:* ${e.message}` }, { quoted: msg });
                }
                return true;
            }

            if (match.mode === 'pvp') {
                if (match.turn === 1 && !isP1) return false;
                if (match.turn === 2 && !isP2) return false;
            }

            const isSkip = upper === 'SKIP' || upper === 'NEXT';
            if (!isSkip && !/^[A-D]$/.test(upper)) return false;

            const activeJid = isP1 ? match.p1 : match.p2;
            const isCorrect = !isSkip && upper === match.q.correctOption;

            // SOLO MODE
            if (match.mode === 'solo') {
                if (isSkip) {
                    const xpRes = addXP(activeJid, 10, 'Quiz Skip', 'neutral');
                    await sock.sendMessage(from, { react: { text: '⏭️', key: msg.key } });
                    try {
                        await sendQuizRound(sock, match, msg, `⏭️ *ꜱᴋɪᴘᴘᴇᴅ!* Answer: *${match.q.correctOption}. ${match.q.correctText}*${formatXPBadge(xpRes)}`);
                    } catch (e) {
                        quizByMsgId.delete(stanzaId);
                        await sock.sendMessage(from, { text: `❌ *ǫᴜɪᴢ ꜰᴀɪʟᴇᴅ:* ${e.message}` }, { quoted: msg });
                    }
                    return true;
                }

                const xpBlock = isCorrect ? formatXPBadge(addXP(activeJid, 100, 'Quiz Correct', 'win')) : '\n_0 XP (Wrong answer)_';
                const resultLine = isCorrect
                    ? `✅ *ᴄᴏʀʀᴇᴄᴛ!* (${match.q.correctOption}. ${match.q.correctText}) 🎉`
                    : `❌ *ᴡʀᴏɴɢ!* Correct answer is *${match.q.correctOption}. ${match.q.correctText}*`;

                await sock.sendMessage(from, { react: { text: isCorrect ? '🎉' : '❌', key: msg.key } });
                const sent = await sock.sendMessage(from, {
                    text: `${resultLine}${xpBlock}\n\n_Reply *next* for next question or *stop* to end!_${NORA_FOOTER}`
                }, { quoted: msg });

                quizByMsgId.delete(stanzaId);
                match.state = 'answered';
                match.expiresAt = Date.now() + TIMEOUT_MS;
                match.msgId = sent?.key?.id;
                if (match.msgId) quizByMsgId.set(match.msgId, match);
                return true;
            }

            // AI & PvP MODE
            let roundLog = '';
            if (isSkip) {
                addXP(activeJid, 10, 'Quiz Skip', 'neutral');
                roundLog = `⏭️ *${formatPlayerTag(activeJid)}* skipped! (+10 XP) Answer: *${match.q.correctOption}. ${match.q.correctText}*`;
            } else if (isCorrect) {
                if (match.turn === 1) match.score1++;
                else match.score2++;
                roundLog = `✅ *${formatPlayerTag(activeJid)}* got it right! (*${match.q.correctOption}*) +1 pt`;
            } else {
                roundLog = `❌ *${formatPlayerTag(activeJid)}* missed! Answer: *${match.q.correctOption}. ${match.q.correctText}*`;
            }

            if (match.mode === 'ai') {
                if (Math.random() < 0.6) {
                    match.score2++;
                    roundLog += `\n🤖 *NORA AI* answered correctly! (+1 pt)`;
                } else {
                    roundLog += `\n🤖 *NORA AI* got it wrong!`;
                }
            }

            const mentions = match.p2 ? [match.p1, match.p2] : [match.p1];
            const finished = match.round >= 5 || match.score1 >= 3 || match.score2 >= 3;

            if (finished) {
                quizByMsgId.delete(stanzaId);
                const p1Tag = formatPlayerTag(match.p1);
                const p2Tag = match.mode === 'ai' ? '🤖 *NORA AI*' : formatPlayerTag(match.p2);
                let resultText = `${roundLog}\n\n🏁 *ǫᴜɪᴢ ᴍᴀᴛᴄʜ ᴏᴠᴇʀ!*\n📊 *ꜰɪɴᴀʟ ꜱᴄᴏʀᴇ:* ${p1Tag} *${match.score1}* — *${match.score2}* ${p2Tag}\n`;

                if (match.score1 > match.score2) {
                    resultText += `\n🏆 *ᴡɪɴɴᴇʀ:* ${p1Tag}${formatXPBadge(addXP(match.p1, 100, 'Quiz Win', 'win'))}`;
                    if (match.p2) resultText += `\n💫 ${p2Tag}${formatXPBadge(addXP(match.p2, 40, 'Quiz Loss', 'loss'))}`;
                } else if (match.score2 > match.score1) {
                    if (match.mode === 'ai') {
                        resultText += `\n🏆 *ᴡɪɴɴᴇʀ:* 🤖 *NORA AI*\n💫 ${p1Tag}${formatXPBadge(addXP(match.p1, 40, 'Quiz AI Loss', 'loss'))}`;
                    } else {
                        resultText += `\n🏆 *ᴡɪɴɴᴇʀ:* ${p2Tag}${formatXPBadge(addXP(match.p2, 100, 'Quiz Win', 'win'))}\n💫 ${p1Tag}${formatXPBadge(addXP(match.p1, 40, 'Quiz Loss', 'loss'))}`;
                    }
                } else {
                    resultText += `\n🤝 *ɪᴛ'ꜱ ᴀ ᴅʀᴀᴡ!*${formatXPBadge(addXP(match.p1, 60, 'Quiz Draw', 'neutral'))}`;
                    if (match.p2) resultText += `\n${p2Tag}${formatXPBadge(addXP(match.p2, 60, 'Quiz Draw', 'neutral'))}`;
                }

                await sock.sendMessage(from, { text: resultText + NORA_FOOTER, mentions }, { quoted: msg });
                return true;
            }

            match.round++;
            if (match.mode === 'pvp') match.turn = match.turn === 1 ? 2 : 1;

            try {
                await sendQuizRound(sock, match, msg, roundLog);
            } catch (e) {
                quizByMsgId.delete(stanzaId);
                await sock.sendMessage(from, { text: `❌ *ǫᴜɪᴢ ꜰᴀɪʟᴇᴅ:* ${e.message}` }, { quoted: msg });
            }
            return true;
        },
        async execute(sock, msg, args, { reply, sender }) {
            const from = msg.key.remoteJid;
            const p1Ids = getSenderIds(sock, msg, sender);

            if (['stop', 'end'].includes(args[0]?.toLowerCase())) {
                let removed = 0;
                for (const [k, v] of quizByMsgId.entries()) {
                    if (v.from === from && (matchesAnyId(p1Ids, v.p1Ids) || matchesAnyId(p1Ids, v.p2Ids))) {
                        quizByMsgId.delete(k);
                        removed++;
                    }
                }
                return reply(removed ? '🛑 *ǫᴜɪᴢ ꜱᴛᴏᴘᴘᴇᴅ!*' : '⚠️ *No active Quiz found for you here.*');
            }

            const ctx = unwrapMsg(msg.message)?.extendedTextMessage?.contextInfo;
            const mentioned = ctx?.mentionedJid?.[0] || ctx?.participant || null;
            const isPvP = Boolean(mentioned && !p1Ids.includes(cleanDigits(mentioned)));
            const isAI = !isPvP && args[0]?.toLowerCase() === 'ai';
            const mode = isPvP ? 'pvp' : (isAI ? 'ai' : 'solo');

            const p1Tag = formatPlayerTag(sender);
            const p2Tag = isPvP ? formatPlayerTag(mentioned) : (isAI ? '🤖 *NORA AI (Lvl 15)*' : '');
            const mentions = isPvP ? [sender, mentioned] : [sender];

            const lobbyText =
                `*🧠 ɴᴏʀᴀ ǫᴜɪᴢ ʟᴏʙʙʏ (${mode.toUpperCase()})*\n` +
                `🔴 ${p1Tag}` + (p2Tag ? `\n🔵 ${p2Tag}` : '') + `\n\n` +
                `*📖 ʜᴏᴡ ᴛᴏ ᴘʟᴀʏ:*\n` +
                `• Reply *A*, *B*, *C*, *D*, *skip*, or *stop*.\n` +
                `• ${mode === 'solo' ? 'Correct: *+100 XP* | Skip: *+10 XP* | Wrong: *0 XP*' : 'Best of 5! Win: *+100 XP* | Loss: *+40 XP* | Skip: *+10 XP*'}\n` +
                `• _Only match player(s) can reply. 30s timeout._\n\n` +
                (isPvP
                    ? `👉 *${p2Tag}, reply \`start\` to accept or \`reject\`!*`
                    : `👉 *Reply \`start\` to begin or \`stop\` to cancel!*`) +
                NORA_FOOTER;

            const sent = await sock.sendMessage(from, { text: lobbyText, mentions }, { quoted: msg });
            const match = {
                from,
                mode,
                state: 'lobby',
                p1: sender,
                p1Ids,
                p2: isPvP ? mentioned : null,
                p2Ids: isPvP ? [cleanDigits(mentioned)] : [],
                turn: 1,
                round: 1,
                score1: 0,
                score2: 0,
                q: null,
                msgId: sent?.key?.id,
                expiresAt: Date.now() + TIMEOUT_MS
            };
            if (match.msgId) quizByMsgId.set(match.msgId, match);
        }
    },

    // 2. THISDAY
    {
        command: 'thisday',
        aliases: ['onthisday', 'otd'],
        category: 'knowledge',
        async execute(sock, msg, args, { reply, footerText }) {
            const from = msg.key.remoteJid;
            await sock.sendMessage(from, { react: { text: '📜', key: msg.key } });

            try {
                const data = await fetchApiJson('/api/thisday', 30000);
                if (!data?.status || !data?.result) throw new Error('Could not fetch history data.');

                const r = data.result;
                let text = `*📜 ᴏɴ ᴛʜɪꜱ ᴅᴀʏ (${r.date})*\n\n`;
                if (r.selected) text += `*⭐ ʜɪɢʜʟɪɢʜᴛ (${r.selected.year}):*\n${r.selected.text}\n\n`;
                if (Array.isArray(r.events) && r.events.length) {
                    text += `*📌 ᴇᴠᴇɴᴛꜱ:*\n`;
                    r.events.slice(0, 3).forEach(ev => { text += `• *${ev.year}:* ${ev.text}\n`; });
                    text += '\n';
                }
                if (Array.isArray(r.births) && r.births.length) {
                    text += `*🎂 ʙɪʀᴛʜꜱ:*\n`;
                    r.births.slice(0, 2).forEach(b => { text += `• *${b.year}:* ${b.text}\n`; });
                    text += '\n';
                }
                if (Array.isArray(r.deaths) && r.deaths.length) {
                    text += `*🕊️ ᴅᴇᴀᴛʜꜱ:*\n`;
                    r.deaths.slice(0, 2).forEach(d => { text += `• *${d.year}:* ${d.text}\n`; });
                }

                const thumb = r.selected?.pages?.[0]?.thumbnail;
                if (thumb) {
                    await sock.sendMessage(from, { image: { url: thumb }, caption: text.trim() + (footerText || NORA_FOOTER) }, { quoted: msg });
                } else {
                    await sock.sendMessage(from, { text: text.trim() + (footerText || NORA_FOOTER) }, { quoted: msg });
                }
                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch (e) {
                await sock.sendMessage(from, { react: { text: '❌', key: msg.key } });
                reply(`❌ *ᴛʜɪꜱᴅᴀʏ ꜰᴀɪʟᴇᴅ:* ${e.message}`);
            }
        }
    },

    // 3. WIKISUM
    {
        command: 'wikisum',
        aliases: ['wiki', 'wikipedia'],
        category: 'knowledge',
        async execute(sock, msg, args, { reply, footerText, prefix }) {
            const from = msg.key.remoteJid;
            const query = args.join(' ').trim();
            if (!query) return reply(`⚠️ *Provide a topic to search!*\n_Ex: ${prefix || '.'}wiki kerala_`);

            await sock.sendMessage(from, { react: { text: '📚', key: msg.key } });
            try {
                const data = await fetchApiJson(`/api/wikisum?q=${encodeURIComponent(query)}`, 30000);
                if (!data?.status || !data?.result) throw new Error('Wikipedia summary not found.');

                const r = data.result;
                const caption =
                    `*📚 ᴡɪᴋɪᴘᴇᴅɪᴀ — ${r.title}*\n` +
                    (r.description ? `_${r.description}_\n\n` : '\n') +
                    `${r.extract}\n\n` +
                    (r.url ? `🔗 ${r.url}` : '') +
                    (footerText || NORA_FOOTER);

                if (r.thumbnail || r.original_image) {
                    await sock.sendMessage(from, { image: { url: r.thumbnail || r.original_image }, caption: caption.trim() }, { quoted: msg });
                } else {
                    await sock.sendMessage(from, { text: caption.trim() }, { quoted: msg });
                }
                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch (e) {
                await sock.sendMessage(from, { react: { text: '❌', key: msg.key } });
                reply(`❌ *ᴡɪᴋɪ ꜰᴀɪʟᴇᴅ:* ${e.message}`);
            }
        }
    }
];
