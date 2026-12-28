// File: plugins/games/games.js
const axios = require('axios');
const { addXP, getUserXP, formatPlayerTag, formatXPBadge, getLeaderboard, cleanDigits } = require('./xpStore');

const API_BASES = [
    (process.env.NORA_API || 'https://nora-api-3u2w.onrender.com').replace(/\/+$/, ''),
    (process.env.KIRAXMD_API || 'https://kiraxmd-api.onrender.com').replace(/\/+$/, '')
].filter((v, i, a) => v && a.indexOf(v) === i);

const NORA_FOOTER = '\n\n_ᴘᴏᴡᴇʀᴇᴅ ʙʏ ɴᴏʀᴀ ᴀʀᴇɴᴀ_';
const TIMEOUT_MS = 30 * 1000; // Silent 30s timeout

const pokeByMsgId = new Map();
const scrambleByMsgId = new Map();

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

const POKE_FULL_GUIDE =
    `╭━━〔 *⚔️ ᴘᴏᴋᴇ́ᴍᴏɴ ʙᴀᴛᴛʟᴇ — ꜰᴜʟʟ ɢᴜɪᴅᴇ* 〕━━╮\n\n` +
    `*🚀 1. ʜᴏᴡ ᴛᴏ ꜱᴛᴀʀᴛ ᴀ ᴍᴀᴛᴄʜ*\n` +
    `• *ᴠꜱ ᴀɪ (ꜱᴏʟᴏ):* \`.pokebattle <pokemon>\` → Reply *start*\n` +
    `• *ᴠꜱ ꜰʀɪᴇɴᴅ (ᴘᴠᴘ):* \`.pokebattle @user <pokemon>\` → Tagged player replies *start <pokemon>* or *reject*\n` +
    `• *ᴄʜᴇᴄᴋ ꜱᴛᴀᴛꜱ:* \`.pokemon <name>\`\n\n` +
    `*📊 2. ᴜɴᴅᴇʀꜱᴛᴀɴᴅɪɴɢ ꜱᴛᴀᴛꜱ*\n` +
    `• *ʜᴘ* — Health bar. Drop enemy HP to *0* to win!\n` +
    `• *ᴀᴛᴋ* — Physical \`[PHY]\` attack power\n` +
    `• *ᴅᴇꜰ* — Blocks enemy Physical \`[PHY]\` attacks\n` +
    `• *ꜱᴘᴀ* — Special \`[SPC]\` attack power\n` +
    `• *ꜱᴘᴅ* — Blocks enemy Special \`[SPC]\` attacks\n` +
    `• *ꜱᴘᴇ* — Higher \`SPE\` strikes *first*!\n\n` +
    `*🎮 3. ʙᴀᴛᴛʟᴇ ᴍᴏᴠᴇꜱ (ʀᴇᴘʟʏ ᴛᴏ ʙᴀᴛᴛʟᴇ ᴄᴀʀᴅ)*\n` +
    `• *1* — *ᴛᴀᴄᴋʟᴇ \`[PHY]\`* _(ATK vs DEF — best vs low-DEF)_\n` +
    `• *2* — *[ᴛʏᴘᴇ] ʙʟᴀꜱᴛ \`[SPC]\`* _(SPA vs SPD + 1.5×–2× Type Boost 🔥)_\n` +
    `• *3* — *ᴘᴏᴛɪᴏɴ (+25% ʜᴘ)* _(Once per match!)_\n` +
    `• *4* — *ꜱᴜʀʀᴇɴᴅᴇʀ* | *stop* — End match\n\n` +
    `*🧠 4. ᴘʀᴏ ᴛɪᴘꜱ*\n` +
    `• Read stats! Example: *Blissey* has \`DEF:10\` & \`SPD:135\` — hit it with *1 [PHY]*, not *2 [SPC]*!\n` +
    `• Use Type Advantage (Fire > Grass/Ice/Steel, Water > Fire/Ground/Rock, Electric > Water/Flying).\n` +
    `• Save your Potion (*3*) for when HP drops below 40%.\n\n` +
    `*🏆 5. ʀᴜʟᴇꜱ & xᴘ*\n` +
    `• *ᴡɪɴ:* +100 XP _(3+ Win Streak = +20 Bonus 🔥)_\n` +
    `• *ʟᴏꜱꜱ:* +40 XP | *ꜱᴜʀʀᴇɴᴅᴇʀ:* +10 XP\n` +
    `• Only match players can reply • 30s turn timeout\n` +
    `• Check rank: \`.xp\` & \`.leaderboard\`\n` +
    `╰━━━━━━━━━━━━━━━━━━━━━━╯` +
    NORA_FOOTER;

const AI_POKEMON_POOL = [
    'charizard', 'blastoise', 'venusaur', 'gengar', 'lucario',
    'greninja', 'dragonite', 'snorlax', 'gyarados', 'alakazam',
    'machamp', 'gardevoir', 'tyranitar', 'metagross', 'scizor',
    'jolteon', 'vaporeon', 'flareon', 'arcanine', 'lapras'
];

const TYPE_ADVANTAGE = {
    fire: ['grass', 'ice', 'bug', 'steel'],
    water: ['fire', 'ground', 'rock'],
    grass: ['water', 'ground', 'rock'],
    electric: ['water', 'flying'],
    ice: ['grass', 'ground', 'flying', 'dragon'],
    fighting: ['normal', 'ice', 'rock', 'dark', 'steel'],
    poison: ['grass', 'fairy'],
    ground: ['fire', 'electric', 'poison', 'rock', 'steel'],
    flying: ['grass', 'fighting', 'bug'],
    psychic: ['fighting', 'poison'],
    bug: ['grass', 'psychic', 'dark'],
    rock: ['fire', 'ice', 'flying', 'bug'],
    ghost: ['psychic', 'ghost'],
    dragon: ['dragon'],
    dark: ['psychic', 'ghost'],
    steel: ['ice', 'rock', 'fairy'],
    fairy: ['fighting', 'dragon', 'dark']
};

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

function clearChatMatches(map, from, replierIds) {
    let removed = 0;
    for (const [k, v] of map.entries()) {
        if (v.from !== from) continue;
        const p1Ids = v.p1?.ids || v.p1Ids || [];
        const p2Ids = v.p2?.ids || v.p2Ids || [];
        if (matchesAnyId(replierIds, p1Ids) || matchesAnyId(replierIds, p2Ids)) {
            map.delete(k);
            removed++;
        }
    }
    return removed;
}

function hpBar(cur, max) {
    const filled = Math.max(0, Math.min(10, Math.round((cur / max) * 10)));
    return '🟩'.repeat(filled) + '⬜'.repeat(10 - filled);
}

function getTypeMultiplier(atkTypes = [], defTypes = []) {
    let mult = 1;
    for (const a of atkTypes) {
        const strong = TYPE_ADVANTAGE[a] || [];
        for (const d of defTypes) {
            if (strong.includes(d)) mult *= 1.5;
        }
    }
    return mult > 2 ? 2 : mult;
}

async function fetchPokemon(name) {
    const data = await fetchApiJson(`/api/pokemon?q=${encodeURIComponent(name.toLowerCase())}`, 30000);
    if (!data?.status || !data?.result) throw new Error(`Pokémon "${name}" not found.`);
    const p = data.result;
    const s = p.stats || {};
    const maxHp = Math.max(60, (s.hp || 50) * 2);
    return {
        id: p.id,
        name: String(p.name).toUpperCase(),
        types: p.types || ['normal'],
        hp: maxHp,
        maxHp,
        atk: s.attack || 50,
        def: s.defense || 50,
        spAtk: s['special-attack'] || 50,
        spDef: s['special-defense'] || 50,
        speed: s.speed || 50,
        image: p.image
    };
}

function calcDamage(attacker, defender, isSpecial = false) {
    const atkStat = isSpecial ? attacker.spAtk : attacker.atk;
    const defStat = isSpecial ? defender.spDef : defender.def;
    const mult = isSpecial ? getTypeMultiplier(attacker.types, defender.types) : 1;
    const rand = Math.floor(Math.random() * 9) - 3;
    return { dmg: Math.max(10, Math.round(((atkStat / Math.max(20, defStat)) * 22 * mult) + rand)), mult };
}

function formatBattleCard(battle, headerNote = '') {
    const p1 = battle.p1;
    const p2 = battle.p2;
    const curPlayer = battle.turn === 1 ? p1 : p2;
    const p1Tag = formatPlayerTag(p1.jid);
    const p2Tag = battle.isAI ? `🤖 *NORA AI (Lvl 15)*` : formatPlayerTag(p2.jid);
    const spType = (curPlayer.poke.types[0] || 'normal').toUpperCase();

    return (
        `${headerNote ? headerNote + '\n\n' : ''}` +
        `*⚔️ ᴘᴏᴋᴇ́ᴍᴏɴ ʙᴀᴛᴛʟᴇ*\n` +
        `━━━━━━━━━━━━━━━━━━\n` +
        `🔴 *${p1.poke.name}* — ${p1Tag}\n` +
        `HP: ${hpBar(p1.poke.hp, p1.poke.maxHp)} *${p1.poke.hp}/${p1.poke.maxHp}*\n` +
        `📊 ATK:${p1.poke.atk} • DEF:${p1.poke.def} • SPA:${p1.poke.spAtk} • SPD:${p1.poke.spDef} • SPE:${p1.poke.speed}\n\n` +
        `🔵 *${p2.poke.name}* — ${p2Tag}\n` +
        `HP: ${hpBar(p2.poke.hp, p2.poke.maxHp)} *${p2.poke.hp}/${p2.poke.maxHp}*\n` +
        `📊 ATK:${p2.poke.atk} • DEF:${p2.poke.def} • SPA:${p2.poke.spAtk} • SPD:${p2.poke.spDef} • SPE:${p2.poke.speed}\n` +
        `━━━━━━━━━━━━━━━━━━\n` +
        `🎯 *ᴛᴜʀɴ:* ${battle.turn === 1 ? p1Tag : p2Tag} (*${curPlayer.poke.name}*)\n\n` +
        `*Reply with:* *1* Tackle [PHY] | *2* ${spType} Blast [SPC] | *3* Potion (${curPlayer.healed ? 'Used' : '+25%'}) | *4* Surrender | *stop*\n` +
        `_For more information, reply *guide*_` +
        NORA_FOOTER
    );
}

async function fetchScrambleWord() {
    const data = await fetchApiJson('/api/scramble', 30000);
    if (!data?.status || !data?.scrambled || !data?.answer) throw new Error('Could not fetch scramble word.');
    return {
        scrambled: String(data.scrambled).toUpperCase(),
        answer: String(data.answer).trim(),
        hint: data.hint || `Length: ${data.answer.length} letters`
    };
}

async function sendScrambleRound(sock, match, quotedMsg, headerNote = '') {
    const wordObj = await fetchScrambleWord();
    match.word = wordObj;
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

    const text =
        `${headerNote ? headerNote + '\n\n' : ''}` +
        `*🎲 ᴡᴏʀᴅ ꜱᴄʀᴀᴍʙʟᴇ*\n` +
        `${scoreHeader}` +
        `*ᴡᴏʀᴅ:* \`${wordObj.scrambled}\`\n` +
        `*ʜɪɴᴛ:* ${wordObj.hint}\n\n` +
        `_Reply with the word, *skip*, or *stop*!_` +
        NORA_FOOTER;

    const sent = await sock.sendMessage(match.from, { text, mentions }, { quoted: quotedMsg });
    if (match.msgId) scrambleByMsgId.delete(match.msgId);
    match.msgId = sent?.key?.id;
    if (match.msgId) scrambleByMsgId.set(match.msgId, match);
}

module.exports = [
    // 1. POKEDEX INFO
    {
        command: 'pokemon',
        aliases: ['poke', 'pokedex'],
        category: 'games',
        async execute(sock, msg, args, { reply, footerText, prefix }) {
            const from = msg.key.remoteJid;
            const name = args.join(' ').trim().toLowerCase();
            if (!name) return reply(`⚠️ *Provide a Pokémon name!*\n_Ex: ${prefix || '.'}pokemon pikachu_`);

            await sock.sendMessage(from, { react: { text: '⚡', key: msg.key } });
            try {
                const data = await fetchApiJson(`/api/pokemon?q=${encodeURIComponent(name)}`, 30000);
                if (!data?.status || !data?.result) throw new Error('Pokémon not found.');

                const p = data.result;
                const s = p.stats || {};
                const caption =
                    `*⚡ ᴘᴏᴋᴇ́ᴅᴇx — ${String(p.name).toUpperCase()} (#${p.id})*\n\n` +
                    `*ᴛʏᴘᴇꜱ:* ${(p.types || []).join(', ')}\n` +
                    `*ᴀʙɪʟɪᴛɪᴇꜱ:* ${(p.abilities || []).join(', ')}\n` +
                    `*ʜᴇɪɢʜᴛ:* ${p.height} • *ᴡᴇɪɢʜᴛ:* ${p.weight}\n\n` +
                    `*📊 ʙᴀꜱᴇ ꜱᴛᴀᴛꜱ:*\n` +
                    `• HP: ${s.hp} | ATK: ${s.attack} | DEF: ${s.defense}\n` +
                    `• SP-ATK: ${s['special-attack']} | SP-DEF: ${s['special-defense']} | SPD: ${s.speed}` +
                    (footerText || NORA_FOOTER);

                await sock.sendMessage(from, { image: { url: p.image }, caption }, { quoted: msg });
                await sock.sendMessage(from, { react: { text: '✅', key: msg.key } });
            } catch (e) {
                await sock.sendMessage(from, { react: { text: '❌', key: msg.key } });
                reply(`❌ *ᴘᴏᴋᴇᴍᴏɴ ꜰᴀɪʟᴇᴅ:* ${e.message}`);
            }
        }
    },

    // 2. POKEMON BATTLE ARENA (PvP & AI)
    {
        command: 'pokebattle',
        aliases: ['pbattle', 'battle', 'pokefight'],
        category: 'games',
        async before(sock, msg, extra = {}) {
            const stanzaId = getStanzaId(msg);
            if (!stanzaId || !pokeByMsgId.has(stanzaId)) return false;

            const battle = pokeByMsgId.get(stanzaId);
            const from = msg.key.remoteJid;
            if (battle.from !== from) return false;

            const text = getMsgText(msg);
            if (!text) return false;

            const replierIds = getSenderIds(sock, msg, extra?.sender);
            const isP1 = matchesAnyId(replierIds, battle.p1.ids);
            const isP2 = !battle.isAI && matchesAnyId(replierIds, battle.p2.ids);
            if (!isP1 && !isP2) return false;

            const lower = text.toLowerCase();

            // 📖 Send full guide without ending the match
            if (['guide', 'help', 'info'].includes(lower)) {
                battle.expiresAt = Date.now() + TIMEOUT_MS;
                await sock.sendMessage(from, { text: POKE_FULL_GUIDE }, { quoted: msg });
                return true;
            }

            if (['stop', 'end', 'quit'].includes(lower)) {
                pokeByMsgId.delete(stanzaId);
                await sock.sendMessage(from, { text: `🛑 *ᴘᴏᴋᴇ́ᴍᴏɴ ʙᴀᴛᴛʟᴇ ꜱᴛᴏᴘᴘᴇᴅ!*${NORA_FOOTER}` }, { quoted: msg });
                return true;
            }

            if (Date.now() > battle.expiresAt) {
                pokeByMsgId.delete(stanzaId);
                await sock.sendMessage(from, { text: `⏰ *ᴘᴏᴋᴇ́ᴍᴏɴ ʙᴀᴛᴛʟᴇ ᴛɪᴍᴇᴏᴜᴛ!* (30s passed)${NORA_FOOTER}` }, { quoted: msg });
                return true;
            }

            // LOBBY
            if (battle.status === 'lobby') {
                if (battle.isAI) {
                    if (!isP1 || lower !== 'start') return false;
                    pokeByMsgId.delete(stanzaId);

                    const aiChoice = AI_POKEMON_POOL[Math.floor(Math.random() * AI_POKEMON_POOL.length)];
                    const aiPoke = await fetchPokemon(aiChoice);
                    battle.p2.poke = aiPoke;
                    battle.status = 'active';
                    battle.turn = battle.p1.poke.speed >= aiPoke.speed ? 1 : 2;
                    battle.expiresAt = Date.now() + TIMEOUT_MS;

                    let intro = `🤖 *ɴᴏʀᴀ ᴀɪ* sent out *${aiPoke.name}*!`;
                    if (battle.turn === 2) {
                        const { dmg } = calcDamage(aiPoke, battle.p1.poke, true);
                        battle.p1.poke.hp = Math.max(0, battle.p1.poke.hp - dmg);
                        intro += `\n⚡ *${aiPoke.name}* was faster and struck first for *${dmg} DMG*!`;
                        battle.turn = 1;
                    }

                    const sent = await sock.sendMessage(from, {
                        text: formatBattleCard(battle, intro),
                        mentions: [battle.p1.jid]
                    }, { quoted: msg });
                    battle.msgId = sent?.key?.id;
                    if (battle.msgId) pokeByMsgId.set(battle.msgId, battle);
                    return true;
                }

                if (!isP2) return false;
                if (['reject', 'decline', 'no'].includes(lower)) {
                    pokeByMsgId.delete(stanzaId);
                    await sock.sendMessage(from, { text: `❌ *ʙᴀᴛᴛʟᴇ ᴅᴇᴄʟɪɴᴇᴅ!*${NORA_FOOTER}` }, { quoted: msg });
                    return true;
                }

                const match = text.match(/^(?:(?:start|accept)\s*)?([a-z0-9-]+)$/i);
                if (!match) return false;

                const rawName = match[1].toLowerCase();
                const chosenName = (rawName === 'start' || rawName === 'accept')
                    ? AI_POKEMON_POOL[Math.floor(Math.random() * AI_POKEMON_POOL.length)]
                    : rawName;

                try {
                    const p2Poke = await fetchPokemon(chosenName);
                    pokeByMsgId.delete(stanzaId);
                    battle.p2.ids = [...new Set([...battle.p2.ids, ...replierIds])];
                    battle.p2.poke = p2Poke;
                    battle.status = 'active';
                    battle.turn = battle.p1.poke.speed >= p2Poke.speed ? 1 : 2;
                    battle.expiresAt = Date.now() + TIMEOUT_MS;

                    const sent = await sock.sendMessage(from, {
                        text: formatBattleCard(battle, `🔥 *ʙᴀᴛᴛʟᴇ ꜱᴛᴀʀᴛᴇᴅ!* (${battle.turn === 1 ? battle.p1.poke.name : p2Poke.name} goes first!)`),
                        mentions: [battle.p1.jid, battle.p2.jid]
                    }, { quoted: msg });
                    battle.msgId = sent?.key?.id;
                    if (battle.msgId) pokeByMsgId.set(battle.msgId, battle);
                } catch (err) {
                    await sock.sendMessage(from, {
                        text: `⚠️ *${err.message}* Reply with a valid Pokémon name (e.g., \`start charizard\`).`
                    }, { quoted: msg });
                }
                return true;
            }

            // ACTIVE BATTLE
            if (battle.status === 'active') {
                const isTurnPlayer = battle.turn === 1 ? isP1 : isP2;
                if (!isTurnPlayer) return false;

                const activePlayer = battle.turn === 1 ? battle.p1 : battle.p2;
                const enemyPlayer = battle.turn === 1 ? battle.p2 : battle.p1;
                const move = text.trim();
                if (!['1', '2', '3', '4'].includes(move)) return false;

                pokeByMsgId.delete(stanzaId);
                const mentions = battle.isAI ? [battle.p1.jid] : [battle.p1.jid, battle.p2.jid];

                if (move === '4') {
                    let xpNote = '';
                    if (!battle.isAI) {
                        const winXp = addXP(enemyPlayer.jid, 100, 'PvP Battle Win', 'win');
                        const loseXp = addXP(activePlayer.jid, 10, 'Battle Surrender', 'loss');
                        xpNote = `\n🏆 ${formatPlayerTag(enemyPlayer.jid)}${formatXPBadge(winXp)}\n💫 ${formatPlayerTag(activePlayer.jid)}${formatXPBadge(loseXp)}`;
                    } else {
                        xpNote = formatXPBadge(addXP(battle.p1.jid, 10, 'AI Battle Surrender', 'loss'));
                    }
                    await sock.sendMessage(from, {
                        text: `🏳️ *${formatPlayerTag(activePlayer.jid)}* surrendered!${xpNote}${NORA_FOOTER}`,
                        mentions
                    }, { quoted: msg });
                    return true;
                }

                let logLine = '';
                if (move === '3') {
                    if (activePlayer.healed) {
                        pokeByMsgId.set(stanzaId, battle);
                        await sock.sendMessage(from, { text: '⚠️ *Potion already used!* Choose *1*, *2*, or *4*.' }, { quoted: msg });
                        return true;
                    }
                    activePlayer.healed = true;
                    const healAmt = Math.round(activePlayer.poke.maxHp * 0.25);
                    activePlayer.poke.hp = Math.min(activePlayer.poke.maxHp, activePlayer.poke.hp + healAmt);
                    logLine = `🧪 *${activePlayer.poke.name}* used a Potion (*+${healAmt} HP*)!`;
                } else {
                    const isSpecial = move === '2';
                    const { dmg, mult } = calcDamage(activePlayer.poke, enemyPlayer.poke, isSpecial);
                    enemyPlayer.poke.hp = Math.max(0, enemyPlayer.poke.hp - dmg);
                    const effNote = mult > 1 ? ' *(Super Effective! 🔥)*' : '';
                    const moveLabel = isSpecial ? `${activePlayer.poke.types[0]?.toUpperCase()} Blast [SPC]` : 'Tackle [PHY]';
                    logLine = `💥 *${activePlayer.poke.name}* used *${moveLabel}* (*${dmg} DMG*)${effNote}!`;
                }

                if (enemyPlayer.poke.hp <= 0) {
                    const winnerTag = `${formatPlayerTag(activePlayer.jid)} (*${activePlayer.poke.name}*)`;
                    let xpBlock = '';
                    if (battle.isAI) {
                        xpBlock = formatXPBadge(addXP(battle.p1.jid, 100, 'AI Battle Win', 'win'));
                    } else {
                        const winRes = addXP(activePlayer.jid, 100, 'PvP Battle Win', 'win');
                        const loseRes = addXP(enemyPlayer.jid, 40, 'PvP Battle Loss', 'loss');
                        xpBlock = `\n🏆 *${winnerTag}*${formatXPBadge(winRes)}\n💫 *${formatPlayerTag(enemyPlayer.jid)}*${formatXPBadge(loseRes)}`;
                    }
                    await sock.sendMessage(from, {
                        text: `${logLine}\n\n💀 *${enemyPlayer.poke.name}* fainted!\n🏆 *ᴄʜᴀᴍᴘɪᴏɴ:* ${winnerTag} 🎉${xpBlock}${NORA_FOOTER}`,
                        mentions
                    }, { quoted: msg });
                    return true;
                }

                if (battle.isAI) {
                    const aiCanHeal = !battle.p2.healed && battle.p2.poke.hp < battle.p2.poke.maxHp * 0.4;
                    if (aiCanHeal && Math.random() < 0.6) {
                        battle.p2.healed = true;
                        const healAmt = Math.round(battle.p2.poke.maxHp * 0.25);
                        battle.p2.poke.hp = Math.min(battle.p2.poke.maxHp, battle.p2.poke.hp + healAmt);
                        logLine += `\n🧪 *NORA AI's ${battle.p2.poke.name}* used a Potion (*+${healAmt} HP*)!`;
                    } else {
                        const aiSpecial = Math.random() < 0.55;
                        const { dmg, mult } = calcDamage(battle.p2.poke, battle.p1.poke, aiSpecial);
                        battle.p1.poke.hp = Math.max(0, battle.p1.poke.hp - dmg);
                        const effNote = mult > 1 ? ' *(Super Effective!)*' : '';
                        const moveLabel = aiSpecial ? `${battle.p2.poke.types[0]?.toUpperCase()} Blast [SPC]` : 'Tackle [PHY]';
                        logLine += `\n🤖 *NORA AI's ${battle.p2.poke.name}* used *${moveLabel}* (*${dmg} DMG*)${effNote}!`;
                    }

                    if (battle.p1.poke.hp <= 0) {
                        const lossRes = addXP(battle.p1.jid, 40, 'AI Battle Loss', 'loss');
                        await sock.sendMessage(from, {
                            text: `${logLine}\n\n💀 *${battle.p1.poke.name}* fainted!\n🏆 *ᴡɪɴɴᴇʀ:* 🤖 *NORA AI* (*${battle.p2.poke.name}*)${formatXPBadge(lossRes)}${NORA_FOOTER}`,
                            mentions
                        }, { quoted: msg });
                        return true;
                    }
                    battle.turn = 1;
                } else {
                    battle.turn = battle.turn === 1 ? 2 : 1;
                }

                battle.expiresAt = Date.now() + TIMEOUT_MS;
                const sent = await sock.sendMessage(from, {
                    text: formatBattleCard(battle, logLine),
                    mentions
                }, { quoted: msg });
                battle.msgId = sent?.key?.id;
                if (battle.msgId) pokeByMsgId.set(battle.msgId, battle);
                return true;
            }
            return false;
        },
        async execute(sock, msg, args, { reply, prefix, sender }) {
            const from = msg.key.remoteJid;
            const p1Ids = getSenderIds(sock, msg, sender);

            if (['guide', 'help'].includes(args[0]?.toLowerCase())) {
                return sock.sendMessage(from, { text: POKE_FULL_GUIDE }, { quoted: msg });
            }

            if (['stop', 'end'].includes(args[0]?.toLowerCase())) {
                const n = clearChatMatches(pokeByMsgId, from, p1Ids);
                return reply(n ? '🛑 *ᴘᴏᴋᴇ́ᴍᴏɴ ʙᴀᴛᴛʟᴇ ꜱᴛᴏᴘᴘᴇᴅ!*' : '⚠️ *No active Pokémon battle found for you here.*');
            }

            const ctx = unwrapMsg(msg.message)?.extendedTextMessage?.contextInfo;
            const mentioned = ctx?.mentionedJid?.[0] || ctx?.participant || null;
            const isPvP = Boolean(mentioned && !p1Ids.includes(cleanDigits(mentioned)));

            const cleanArgs = args.filter(a => !a.startsWith('@') && a.toLowerCase() !== 'ai');
            const p1PokeName = (cleanArgs[0] || 'pikachu').toLowerCase();

            await sock.sendMessage(from, { react: { text: '⚔️', key: msg.key } });

            try {
                const p1Poke = await fetchPokemon(p1PokeName);
                const p1Tag = formatPlayerTag(sender);
                const howToPlay =
                    `*📖 ʜᴏᴡ ᴛᴏ ᴘʟᴀʏ:*\n` +
                    `• Reply *1* Tackle [PHY] _(ATK vs DEF)_, *2* Special Blast [SPC] _(SPA vs SPD + Type Boost)_, *3* Heal (+25% once), *4* Surrender, or *stop*.\n` +
                    `• Win: *+100 XP* | Loss: *+40 XP* | Surrender: *+10 XP*\n` +
                    `• _For more information, reply *guide*!_\n\n`;

                if (!isPvP) {
                    const lobbyText =
                        `*⚔️ ᴘᴏᴋᴇ́ᴍᴏɴ ʙᴀᴛᴛʟᴇ ʟᴏʙʙʏ (ᴀɪ ᴍᴏᴅᴇ)*\n` +
                        `🔴 ${p1Tag} (*${p1Poke.name}*)\n` +
                        `🔵 🤖 *NORA AI (Lvl 15)*\n\n` +
                        howToPlay +
                        `👉 *Reply \`start\` to begin, \`guide\` for full guide, or \`stop\` to cancel!*` +
                        NORA_FOOTER;

                    const sent = await sock.sendMessage(from, {
                        image: { url: p1Poke.image },
                        caption: lobbyText,
                        mentions: [sender]
                    }, { quoted: msg });

                    const battle = {
                        from,
                        status: 'lobby',
                        isAI: true,
                        turn: 1,
                        p1: { jid: sender, ids: p1Ids, poke: p1Poke, healed: false },
                        p2: { jid: 'ai', ids: [], poke: null, healed: false },
                        msgId: sent?.key?.id,
                        expiresAt: Date.now() + TIMEOUT_MS
                    };
                    if (battle.msgId) pokeByMsgId.set(battle.msgId, battle);
                    return;
                }

                const p2Tag = formatPlayerTag(mentioned);
                const lobbyText =
                    `*⚔️ ᴘᴏᴋᴇ́ᴍᴏɴ ʙᴀᴛᴛʟᴇ ʟᴏʙʙʏ (ᴘᴠᴘ)*\n` +
                    `🔴 ${p1Tag} (*${p1Poke.name}*)\n` +
                    `🔵 ${p2Tag}\n\n` +
                    howToPlay +
                    `👉 *${p2Tag}, reply \`start <pokemon>\` (e.g., \`start charizard\`), \`guide\`, or \`reject\`!*` +
                    NORA_FOOTER;

                const sent = await sock.sendMessage(from, {
                    image: { url: p1Poke.image },
                    caption: lobbyText,
                    mentions: [sender, mentioned]
                }, { quoted: msg });

                const battle = {
                    from,
                    status: 'lobby',
                    isAI: false,
                    turn: 1,
                    p1: { jid: sender, ids: p1Ids, poke: p1Poke, healed: false },
                    p2: { jid: mentioned, ids: [cleanDigits(mentioned)], poke: null, healed: false },
                    msgId: sent?.key?.id,
                    expiresAt: Date.now() + TIMEOUT_MS
                };
                if (battle.msgId) pokeByMsgId.set(battle.msgId, battle);
            } catch (e) {
                await sock.sendMessage(from, { react: { text: '❌', key: msg.key } });
                reply(`❌ *ʙᴀᴛᴛʟᴇ ꜰᴀɪʟᴇᴅ:* ${e.message}\n_AI: ${prefix}pokebattle pikachu_\n_PvP: ${prefix}pokebattle @user pikachu_`);
            }
        }
    },

    // 3. WORD SCRAMBLE ARENA (Solo / AI / PvP)
    {
        command: 'scramble',
        aliases: ['wordscramble', 'unscramble', 'scrample'],
        category: 'games',
        async before(sock, msg, extra = {}) {
            const stanzaId = getStanzaId(msg);
            if (!stanzaId || !scrambleByMsgId.has(stanzaId)) return false;

            const match = scrambleByMsgId.get(stanzaId);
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
                scrambleByMsgId.delete(stanzaId);
                await sock.sendMessage(from, { text: `🛑 *ᴡᴏʀᴅ ꜱᴄʀᴀᴍʙʟᴇ ꜱᴛᴏᴘᴘᴇᴅ!*${NORA_FOOTER}` }, { quoted: msg });
                return true;
            }

            if (Date.now() > match.expiresAt) {
                scrambleByMsgId.delete(stanzaId);
                await sock.sendMessage(from, {
                    text: `⏰ *ꜱᴄʀᴀᴍʙʟᴇ ᴛɪᴍᴇᴏᴜᴛ!* (30s passed)${match.word ? ` Word was *${match.word.answer.toUpperCase()}*.` : ''}${NORA_FOOTER}`
                }, { quoted: msg });
                return true;
            }

            // LOBBY
            if (match.state === 'lobby') {
                if (match.mode === 'pvp') {
                    if (!isP2) return false;
                    if (['reject', 'decline', 'no'].includes(lower)) {
                        scrambleByMsgId.delete(stanzaId);
                        await sock.sendMessage(from, { text: `❌ *ꜱᴄʀᴀᴍʙʟᴇ ᴄʜᴀʟʟᴇɴɢᴇ ᴅᴇᴄʟɪɴᴇᴅ!*${NORA_FOOTER}` }, { quoted: msg });
                        return true;
                    }
                    if (!['start', 'accept'].includes(lower)) return false;
                    match.p2Ids = [...new Set([...match.p2Ids, ...replierIds])];
                } else {
                    if (!isP1 || lower !== 'start') return false;
                }

                try {
                    await sendScrambleRound(sock, match, msg, `🔥 *ᴍᴀᴛᴄʜ ꜱᴛᴀʀᴛᴇᴅ!*`);
                } catch (e) {
                    scrambleByMsgId.delete(stanzaId);
                    await sock.sendMessage(from, { text: `❌ *ꜰᴀɪʟᴇᴅ:* ${e.message}` }, { quoted: msg });
                }
                return true;
            }

            if (match.mode === 'solo' && match.state === 'solved') {
                if (lower !== 'next') return false;
                try {
                    await sendScrambleRound(sock, match, msg);
                } catch (e) {
                    scrambleByMsgId.delete(stanzaId);
                    await sock.sendMessage(from, { text: `❌ *ꜰᴀɪʟᴇᴅ:* ${e.message}` }, { quoted: msg });
                }
                return true;
            }

            if (match.mode === 'pvp') {
                if (match.turn === 1 && !isP1) return false;
                if (match.turn === 2 && !isP2) return false;
            }

            const activeJid = isP1 ? match.p1 : match.p2;
            const isSkip = lower === 'skip' || lower === 'next';
            const isCorrect = !isSkip && lower === match.word.answer.toLowerCase();

            // SOLO MODE
            if (match.mode === 'solo') {
                if (isSkip) {
                    const xpRes = addXP(activeJid, 10, 'Scramble Skip', 'neutral');
                    await sock.sendMessage(from, { react: { text: '⏭️', key: msg.key } });
                    try {
                        await sendScrambleRound(sock, match, msg, `⏭️ *ꜱᴋɪᴘᴘᴇᴅ!* Word was *${match.word.answer.toUpperCase()}*${formatXPBadge(xpRes)}`);
                    } catch (e) {
                        scrambleByMsgId.delete(stanzaId);
                        await sock.sendMessage(from, { text: `❌ *ꜰᴀɪʟᴇᴅ:* ${e.message}` }, { quoted: msg });
                    }
                    return true;
                }

                if (isCorrect) {
                    const xpRes = addXP(activeJid, 100, 'Scramble Correct', 'win');
                    await sock.sendMessage(from, { react: { text: '🎉', key: msg.key } });
                    const sent = await sock.sendMessage(from, {
                        text: `✅ *ᴄᴏʀʀᴇᴄᴛ!* The word was *${match.word.answer.toUpperCase()}* 🎉${formatXPBadge(xpRes)}\n\n_Reply *next* for the next word or *stop* to end!_${NORA_FOOTER}`
                    }, { quoted: msg });

                    scrambleByMsgId.delete(stanzaId);
                    match.state = 'solved';
                    match.expiresAt = Date.now() + TIMEOUT_MS;
                    match.msgId = sent?.key?.id;
                    if (match.msgId) scrambleByMsgId.set(match.msgId, match);
                    return true;
                }

                await sock.sendMessage(from, { react: { text: '❌', key: msg.key } });
                await sock.sendMessage(from, {
                    text: `❌ *ᴡʀᴏɴɢ!* Try again, reply *skip*, or *stop*! (Hint: ${match.word.hint})`
                }, { quoted: msg });
                return true;
            }

            // AI & PvP MODE
            let roundLog = '';
            if (isSkip) {
                addXP(activeJid, 10, 'Scramble Skip', 'neutral');
                roundLog = `⏭️ *${formatPlayerTag(activeJid)}* skipped! (+10 XP) Word: *${match.word.answer.toUpperCase()}*`;
            } else if (isCorrect) {
                if (match.turn === 1) match.score1++;
                else match.score2++;
                roundLog = `✅ *${formatPlayerTag(activeJid)}* nailed it! (*${match.word.answer.toUpperCase()}*) +1 pt`;
            } else {
                roundLog = `❌ *${formatPlayerTag(activeJid)}* missed! Word: *${match.word.answer.toUpperCase()}*`;
            }

            if (match.mode === 'ai') {
                if (Math.random() < 0.55) {
                    match.score2++;
                    roundLog += `\n🤖 *NORA AI* solved its word! (+1 pt)`;
                } else {
                    roundLog += `\n🤖 *NORA AI* missed its word!`;
                }
            }

            const mentions = match.p2 ? [match.p1, match.p2] : [match.p1];
            const finished = match.round >= 5 || match.score1 >= 3 || match.score2 >= 3;

            if (finished) {
                scrambleByMsgId.delete(stanzaId);
                const p1Tag = formatPlayerTag(match.p1);
                const p2Tag = match.mode === 'ai' ? '🤖 *NORA AI*' : formatPlayerTag(match.p2);
                let resultText = `${roundLog}\n\n🏁 *ꜱᴄʀᴀᴍʙʟᴇ ᴍᴀᴛᴄʜ ᴏᴠᴇʀ!*\n📊 *ꜰɪɴᴀʟ ꜱᴄᴏʀᴇ:* ${p1Tag} *${match.score1}* — *${match.score2}* ${p2Tag}\n`;

                if (match.score1 > match.score2) {
                    resultText += `\n🏆 *ᴡɪɴɴᴇʀ:* ${p1Tag}${formatXPBadge(addXP(match.p1, 100, 'Scramble Win', 'win'))}`;
                    if (match.p2) resultText += `\n💫 ${p2Tag}${formatXPBadge(addXP(match.p2, 40, 'Scramble Loss', 'loss'))}`;
                } else if (match.score2 > match.score1) {
                    if (match.mode === 'ai') {
                        resultText += `\n🏆 *ᴡɪɴɴᴇʀ:* 🤖 *NORA AI*\n💫 ${p1Tag}${formatXPBadge(addXP(match.p1, 40, 'Scramble AI Loss', 'loss'))}`;
                    } else {
                        resultText += `\n🏆 *ᴡɪɴɴᴇʀ:* ${p2Tag}${formatXPBadge(addXP(match.p2, 100, 'Scramble Win', 'win'))}\n💫 ${p1Tag}${formatXPBadge(addXP(match.p1, 40, 'Scramble Loss', 'loss'))}`;
                    }
                } else {
                    resultText += `\n🤝 *ɪᴛ'ꜱ ᴀ ᴅʀᴀᴡ!*${formatXPBadge(addXP(match.p1, 60, 'Scramble Draw', 'neutral'))}`;
                    if (match.p2) resultText += `\n${p2Tag}${formatXPBadge(addXP(match.p2, 60, 'Scramble Draw', 'neutral'))}`;
                }

                await sock.sendMessage(from, { text: resultText + NORA_FOOTER, mentions }, { quoted: msg });
                return true;
            }

            match.round++;
            if (match.mode === 'pvp') match.turn = match.turn === 1 ? 2 : 1;

            try {
                await sendScrambleRound(sock, match, msg, roundLog);
            } catch (e) {
                scrambleByMsgId.delete(stanzaId);
                await sock.sendMessage(from, { text: `❌ *ꜰᴀɪʟᴇᴅ:* ${e.message}` }, { quoted: msg });
            }
            return true;
        },
        async execute(sock, msg, args, { reply, sender }) {
            const from = msg.key.remoteJid;
            const p1Ids = getSenderIds(sock, msg, sender);

            if (['stop', 'end'].includes(args[0]?.toLowerCase())) {
                const n = clearChatMatches(scrambleByMsgId, from, p1Ids);
                return reply(n ? '🛑 *ᴡᴏʀᴅ ꜱᴄʀᴀᴍʙʟᴇ ꜱᴛᴏᴘᴘᴇᴅ!*' : '⚠️ *No active Scramble game found for you here.*');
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
                `*🎲 ᴡᴏʀᴅ ꜱᴄʀᴀᴍʙʟᴇ ʟᴏʙʙʏ (${mode.toUpperCase()})*\n` +
                `🔴 ${p1Tag}` + (p2Tag ? `\n🔵 ${p2Tag}` : '') + `\n\n` +
                `*📖 ʜᴏᴡ ᴛᴏ ᴘʟᴀʏ:*\n` +
                `• Reply with the unscrambled word, *skip*, or *stop*.\n` +
                `• ${mode === 'solo' ? 'Correct: *+100 XP* | Skip: *+10 XP*' : 'Best of 5! Win: *+100 XP* | Loss: *+40 XP* | Skip: *+10 XP*'}\n` +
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
                word: null,
                msgId: sent?.key?.id,
                expiresAt: Date.now() + TIMEOUT_MS
            };
            if (match.msgId) scrambleByMsgId.set(match.msgId, match);
        }
    },

    // 4. XP & LEVEL PROFILE
    {
        command: 'xp',
        aliases: ['level', 'rank', 'stats'],
        category: 'games',
        async execute(sock, msg, args, { sender, footerText }) {
            const ctx = unwrapMsg(msg.message)?.extendedTextMessage?.contextInfo;
            const targetJid = ctx?.mentionedJid?.[0] || ctx?.participant || sender;
            const info = getUserXP(targetJid);
            const filled = Math.min(10, Math.round((info.currentLevelXp / 100) * 10));
            const bar = '🟦'.repeat(filled) + '⬜'.repeat(10 - filled);

            const text =
                `*✨ ɴᴏʀᴀ ᴀʀᴇɴᴀ ᴘʀᴏꜰɪʟᴇ*\n\n` +
                `• *ᴘʟᴀʏᴇʀ:* @${info.num}\n` +
                `• *ʀᴀɴᴋ:* ${info.rank}\n` +
                `• *ʟᴇᴠᴇʟ:* *${info.level}*\n` +
                `• *ᴛᴏᴛᴀʟ 🇽🇵:* *${info.xp}*\n` +
                `• *ɴᴇxᴛ ʟᴇᴠᴇʟ:* ${bar} (${info.currentLevelXp}/100)\n` +
                `• *ᴡɪɴꜱ / ᴘʟᴀʏᴇᴅ:* ${info.wins} / ${info.played} • 🔥 Streak: ${info.streak}` +
                (footerText || NORA_FOOTER);

            await sock.sendMessage(msg.key.remoteJid, { text, mentions: [targetJid] }, { quoted: msg });
        }
    },

    // 5. ARENA LEADERBOARD
    {
        command: 'leaderboard',
        aliases: ['top', 'lb'],
        category: 'games',
        async execute(sock, msg, args, { footerText }) {
            const top = getLeaderboard(10);
            if (!top.length) {
                return sock.sendMessage(msg.key.remoteJid, { text: `🏆 *ɴᴏʀᴀ ᴀʀᴇɴᴀ ʟᴇᴀᴅᴇʀʙᴏᴀʀᴅ*\n\n_No players yet! Play .pokebattle, .quiz, or .scramble to rank up._${footerText || NORA_FOOTER}` }, { quoted: msg });
            }

            const medals = ['🥇', '🥈', '🥉'];
            const mentions = top.map(u => `${u.num}@s.whatsapp.net`);
            const lines = top.map((u, i) =>
                `${medals[i] || `*${i + 1}.*`} @${u.num} — *Lvl ${u.level}* (*${u.xp} XP* • ${u.wins}W)`
            );

            await sock.sendMessage(msg.key.remoteJid, {
                text: `*🏆 ɴᴏʀᴀ ᴀʀᴇɴᴀ ʟᴇᴀᴅᴇʀʙᴏᴀʀᴅ*\n\n${lines.join('\n')}${footerText || NORA_FOOTER}`,
                mentions
            }, { quoted: msg });
        }
    }
];
