const fs = require('fs-extra');
const path = require('path');
const config = require('./config');
const { jidNormalizedUser } = require('@whiskeysockets/baileys');
const { getSection, saveSection, onSync } = require('./lib/dbSync');

// --- ⚙️ DYNAMIC PLUGIN ENGINE ---
const commands = new Map();
global.noraCommands = commands;
global.noraConfig = config;

const pluginsDir = path.join(__dirname, 'plugins');

const loadPluginFile = (filePath, category) => {
    try {
        const plugin = require(filePath);
        const processCmd = (cmd) => {
            if (cmd && (cmd.command || cmd.name)) {
                const cmdName = (cmd.command || cmd.name).toLowerCase();
                cmd.category = cmd.category || category;
                commands.set(cmdName, cmd);

                const aliases = cmd.aliases || cmd.alias;
                if (aliases && Array.isArray(aliases)) {
                    aliases.forEach(a => commands.set(a.toLowerCase(), cmd));
                }
            }
        };

        if (Array.isArray(plugin)) {
            plugin.forEach(processCmd);
        } else if (typeof plugin === 'object' && plugin !== null) {
            processCmd(plugin);
        }
    } catch (err) {
        console.error(`❌ Failed to load plugin: ${path.basename(filePath)}`, err.message);
    }
};

const loadPlugins = () => {
    if (!fs.existsSync(pluginsDir)) fs.mkdirSync(pluginsDir, { recursive: true });
    const items = fs.readdirSync(pluginsDir);

    items.forEach(item => {
        const itemPath = path.join(pluginsDir, item);

        if (fs.statSync(itemPath).isDirectory()) {
            const files = fs.readdirSync(itemPath).filter(f => f.endsWith('.js'));
            files.forEach(file => loadPluginFile(path.join(itemPath, file), item));
        } else if (item.endsWith('.js')) {
            loadPluginFile(itemPath, 'general');
        }
    });
    console.log(`✅ Loaded ${new Set([...commands.values()]).size} unique plugins automatically!`);
};

loadPlugins();

const toSmallCaps = (text) => {
    const map = {'a':'ᴀ','b':'ʙ','c':'ᴄ','d':'ᴅ','e':'ᴇ','f':'ꜰ','g':'ɢ','h':'ʜ','i':'ɪ','j':'ᴊ','k':'ᴋ','l':'ʟ','m':'ᴍ','n':'ɴ','o':'ᴏ','p':'ᴘ','q':'ǫ','r':'ʀ','s':'ꜱ','t':'ᴛ','u':'ᴜ','v':'ᴠ','w':'ᴡ','x':'x','y':'ʏ','z':'ᴢ','A':'ᴀ','B':'ʙ','C':'ᴄ','D':'ᴅ','E':'ᴇ','F':'ꜰ','G':'ɢ','H':'ʜ','I':'ɪ','J':'ᴊ','K':'ᴋ','L':'ʟ','M':'ᴍ','N':'ɴ','O':'ᴏ','P':'ᴘ','Q':'ǫ','R':'ʀ','S':'ꜱ','T':'ᴛ','U':'ᴜ','V':'ᴠ','W':'ᴡ','X':'x','Y':'ʏ','Z':'ᴢ'};
    return text.split('').map(c => map[c] || c).join('');
};

const cleanDigits = (val) => String(val || '').split('@')[0].split(':')[0].replace(/\D/g, '');

const collectNumbers = (jids) => {
    const nums = new Set();
    for (const jid of jids) {
        if (!jid || typeof jid !== 'string') continue;
        const digits = cleanDigits(jid);
        if (digits) nums.add(digits);
        try {
            const norm = jidNormalizedUser(jid);
            if (norm) {
                const nd = cleanDigits(norm);
                if (nd) nums.add(nd);
            }
        } catch (_) {}
    }
    return [...nums];
};

// Stop before stripping `editedMessage` so edit/revoke protocol packets are detected reliably
const unwrapForProto = (m) => {
    let cur = m;
    for (let i = 0; i <= 8 && cur; i++) {
        if (cur.deviceSentMessage?.message) cur = cur.deviceSentMessage.message;
        else if (cur.ephemeralMessage?.message) cur = cur.ephemeralMessage.message;
        else if (cur.viewOnceMessage?.message) cur = cur.viewOnceMessage.message;
        else if (cur.viewOnceMessageV2?.message) cur = cur.viewOnceMessageV2.message;
        else if (cur.viewOnceMessageV2Extension?.message) cur = cur.viewOnceMessageV2Extension.message;
        else if (cur.documentWithCaptionMessage?.message) cur = cur.documentWithCaptionMessage.message;
        else break;
    }
    return cur;
};

const unwrapMsg = (m) => {
    if (!m) return null;
    if (m.deviceSentMessage?.message) return unwrapMsg(m.deviceSentMessage.message);
    if (m.ephemeralMessage?.message) return unwrapMsg(m.ephemeralMessage.message);
    if (m.viewOnceMessage?.message) return unwrapMsg(m.viewOnceMessage.message);
    if (m.viewOnceMessageV2?.message) return unwrapMsg(m.viewOnceMessageV2.message);
    if (m.viewOnceMessageV2Extension?.message) return unwrapMsg(m.viewOnceMessageV2Extension.message);
    if (m.documentWithCaptionMessage?.message) return unwrapMsg(m.documentWithCaptionMessage.message);
    if (m.editedMessage?.message) return unwrapMsg(m.editedMessage.message);
    return m;
};

// Always keep moderation hooks active even if mode is private
const ALWAYS_RUN_BEFORE = new Set(['antimentiongrp', 'antistatus']);
const attachedAntiGroupSockets = new WeakSet();

// ==========================================
// 💾 UNIFIED JSON DATABASE (nora_database.json + MongoDB)
// ==========================================
const noraData = getSection('nora_db', { bannedUsers: [], sudoUsers: [] });
global.bannedUsers = Array.isArray(noraData.bannedUsers) ? noraData.bannedUsers.map(cleanDigits).filter(Boolean) : [];
global.sudoUsers = Array.isArray(noraData.sudoUsers) ? noraData.sudoUsers.map(cleanDigits).filter(Boolean) : [];

onSync('nora_db', (fresh) => {
    if (fresh && typeof fresh === 'object') {
        global.bannedUsers = Array.isArray(fresh.bannedUsers) ? fresh.bannedUsers.map(cleanDigits).filter(Boolean) : [];
        global.sudoUsers = Array.isArray(fresh.sudoUsers) ? fresh.sudoUsers.map(cleanDigits).filter(Boolean) : [];
    }
});

global.saveDB = () => {
    global.bannedUsers = (global.bannedUsers || []).map(cleanDigits).filter(Boolean);
    global.sudoUsers = (global.sudoUsers || []).map(cleanDigits).filter(Boolean);
    saveSection('nora_db', { bannedUsers: global.bannedUsers, sudoUsers: global.sudoUsers });
};
// ==========================================

// --- 🚀 MAIN HANDLER EXPORT ---
module.exports = async (sock, chatUpdate) => {
    const { messages } = chatUpdate || {};
    if (!messages || messages.length === 0) return;

    const uniquePlugins = Array.from(new Set(commands.values()));

    // Attach antigroup `messages.update` listener immediately on first upsert per socket
    if (sock && !attachedAntiGroupSockets.has(sock)) {
        attachedAntiGroupSockets.add(sock);
        const ag = commands.get('antigroup');
        if (ag && typeof ag.init === 'function') {
            try { ag.init(sock); } catch {}
        }
    }

    for (const msg of messages) {
        if (!msg?.message) continue;
        if (msg.key?.id && String(msg.key.id).startsWith('BAE5')) continue;

        const from = msg.key?.remoteJid;
        if (!from || from === 'status@broadcast') continue;

        const isGroup = from.endsWith('@g.us');

        // 🔍 Comprehensive JID harvester (groups + DMs, LID-aware)
        const harvestJids = () => {
            const set = new Set();

            const fields = [
                [msg.key, 'participant'],
                [msg.key, 'participantPn'],
                [msg.key, 'participantAlt'],
                [msg.key, 'remoteJid'],
                [msg.key, 'remoteJidAlt'],
                [msg.key, 'senderPn'],
                [msg.key, 'senderLid'],
                [msg, 'participant'],
                [msg, 'participantPn'],
                [msg, 'participantAlt'],
                [msg, 'senderPn'],
                [msg, 'senderLid'],
                [msg, 'sender'],
                [chatUpdate, 'sender'],
                [chatUpdate, 'senderPn'],
                [chatUpdate, 'senderLid'],
            ];

            for (const [obj, key] of fields) {
                if (obj && typeof obj[key] === 'string' && obj[key].includes('@')) {
                    set.add(obj[key]);
                }
            }

            if (msg.key && typeof msg.key === 'object') {
                for (const v of Object.values(msg.key)) {
                    if (typeof v === 'string' && v.includes('@')) set.add(v);
                }
            }

            return [...set];
        };

        const rawJids = harvestJids();
        const candidateIds = collectNumbers(rawJids);

        const bestJid =
            msg.key.participantPn ||
            msg.key.participantAlt ||
            msg.key.participant ||
            msg.key.senderPn ||
            msg.key.senderLid ||
            msg.key.remoteJidAlt ||
            msg.participantPn ||
            msg.senderPn ||
            msg.key.remoteJid ||
            '';

        const sender = (() => {
            try { return jidNormalizedUser(bestJid) || bestJid; }
            catch (_) { return bestJid; }
        })();

        const senderNumber = cleanDigits(bestJid) || candidateIds[0] || '';
        const rawNumber    = cleanDigits(msg.key.participant || msg.key.participantPn || msg.key.remoteJid || '');

        const ownerClean = cleanDigits(config.ownerNumber);
        const sudoCleanList = Array.isArray(global.sudoUsers)
            ? global.sudoUsers.map(cleanDigits).filter(Boolean)
            : [];
        const bannedCleanList = Array.isArray(global.bannedUsers)
            ? global.bannedUsers.map(cleanDigits).filter(Boolean)
            : [];

        const isSudo = candidateIds.some(id => sudoCleanList.includes(id));

        const isDirectOwner =
            Boolean(msg.key.fromMe) ||
            Boolean(ownerClean && candidateIds.some(id => id === ownerClean));

        const isOwner = isDirectOwner || isSudo;
        const isBanned = candidateIds.some(id => bannedCleanList.includes(id)) && !isOwner;

        const activeSettings = config.getSettings ? config.getSettings() : (config.settings || {});
        const rawBotName = activeSettings.botName || 'Nora x md';
        const footerText = `\n\n_ᴘᴏᴡᴇʀᴇᴅ ʙʏ ${toSmallCaps(rawBotName)}_`;
        const isPrivateBlocked = activeSettings.mode === 'private' && !isOwner;

        const reply = async (text, opts = {}) => {
            await sock.sendMessage(from, { text: text + footerText, ...opts }, { quoted: msg });
        };

        // 👁️ Universal `watch` hooks (antidelete, antiedit, autoreact, autotyping, autovoice)
        const runWatchHooks = async (extraCtx = {}) => {
            for (const plugin of uniquePlugins) {
                if (typeof plugin.watch !== 'function') continue;
                const pName = (plugin.command || plugin.name || '').toLowerCase();
                try {
                    await plugin.watch(sock, msg, {
                        reply, activeSettings, commands, from, sender, senderNumber,
                        isOwner, isDirectOwner, isSudo, isBanned, isPrivateBlocked,
                        isGroup, config, footerText,
                        isCmd: false, cmd: '', args: [], prefix: '', content: '',
                        ...extraCtx
                    });
                } catch (err) {
                    console.error(`❌ Error in watch hook (${pName}):`, err.message);
                }
            }
        };

        const runBeforeHooks = async () => {
            for (const plugin of uniquePlugins) {
                if (typeof plugin.before !== 'function') continue;
                const pName = (plugin.command || plugin.name || '').toLowerCase();
                if (isPrivateBlocked && !ALWAYS_RUN_BEFORE.has(pName)) continue;

                try {
                    const handled = await plugin.before(sock, msg, {
                        reply, activeSettings, commands, from, sender, senderNumber,
                        isOwner, isDirectOwner, isSudo, isGroup, config, footerText
                    });
                    if (handled) return true;
                } catch (err) {
                    console.error(`❌ Error in before hook (${pName}):`, err.message);
                }
            }
            return false;
        };

        // 🛡️ Intercept REVOKE / MESSAGE_EDIT even inside ephemeral / deviceSent wrappers
        const protoRoot = unwrapForProto(msg.message);
        const proto = protoRoot?.protocolMessage;
        const protoType = proto?.type;
        const isRevokeProto = protoType === 0 || protoType === 'REVOKE';
        const isEditProto = Boolean(
            protoType === 14 ||
            protoType === 'MESSAGE_EDIT' ||
            proto?.editedMessage ||
            protoRoot?.editedMessage
        );

        if (isRevokeProto || isEditProto) {
            await runWatchHooks({ isProtocolEvent: true });
            continue;
        }

        const unwrapped = unwrapMsg(msg.message);
        const content = unwrapped?.conversation ||
                        unwrapped?.extendedTextMessage?.text ||
                        unwrapped?.imageMessage?.caption ||
                        unwrapped?.videoMessage?.caption ||
                        unwrapped?.documentMessage?.caption || '';

        if (!content) {
            await runWatchHooks({ isCmd: false, content: '' });
            if (!isBanned) {
                await runBeforeHooks();
            }
            continue;
        }

        if (isBanned) {
            await runWatchHooks({ isCmd: false, content });
            continue;
        }

        if (isGroup && activeSettings.antiLink && !isOwner) {
            const linkPattern = /(https?:\/\/[^\s]+|chat\.whatsapp\.com\/[^\s]+)/gi;
            if (linkPattern.test(content)) {
                await runWatchHooks({ isCmd: false, content });
                try {
                    await sock.sendMessage(from, { delete: msg.key });
                } catch {}
                await reply(`⚠️ @${senderNumber} Links are not allowed here!`, { mentions: [sender] });
                continue;
            }
        }

        let prefixList = activeSettings.prefix || ['.'];
        if (typeof prefixList === 'string') prefixList = prefixList.split(/\s+/);

        let isCmd = false;
        let usedPrefix = '';
        let cmd = '';
        let args = [];

        const allValidCmds = Array.from(commands.keys());
        const isEvalTrigger = content.trimStart().startsWith('>');

        if (!isEvalTrigger && (activeSettings.noPrefix || prefixList.includes('all') || prefixList.includes('ALL') || prefixList.includes(''))) {
            const match = content.trim().match(/^([\s\S]{0,4}?)([a-zA-Z0-9_]+)(?:\s+(.*))?$/i);
            if (match) {
                const possibleCmd = match[2].toLowerCase();
                if (allValidCmds.includes(possibleCmd)) {
                    usedPrefix = match[1].trim();
                    cmd = possibleCmd;
                    args = match[3] ? match[3].split(/\s+/) : [];
                    isCmd = true;
                }
            }
        }

        if (!isCmd && !isEvalTrigger) {
            const strictPrefixes = prefixList.filter(p => p.toLowerCase() !== 'all' && p !== '').sort((a, b) => b.length - a.length);
            usedPrefix = strictPrefixes.find(p => content.startsWith(p));

            if (usedPrefix !== undefined) {
                const splitArgs = content.slice(usedPrefix.length).trim().split(/\s+/);
                const rawCmd = splitArgs.shift();
                const possibleCmd = rawCmd ? rawCmd.toLowerCase() : '';
                if (possibleCmd && allValidCmds.includes(possibleCmd)) {
                    cmd = possibleCmd;
                    args = splitArgs;
                    isCmd = true;
                }
            }
        }

        await runWatchHooks({ isCmd, cmd, args, prefix: usedPrefix, content });

        if (!isCmd) {
            await runBeforeHooks();
            continue;
        }

        if (isPrivateBlocked) {
            continue;
        }

        if (config.saveUser) config.saveUser(senderNumber);
        console.log(`\n[⚡ COMMAND EXECUTED] Command: '${cmd}' | Prefix: '${usedPrefix}' | By: ${senderNumber} (raw: ${rawNumber}) | Mode: ${activeSettings.mode || 'public'} | isOwner: ${isOwner} | isSudo: ${isSudo}`);

        if (commands.has(cmd)) {
            try {
                await commands.get(cmd).execute(sock, msg, args, {
                    reply, prefix: usedPrefix, activeSettings, commands, from, sender, senderNumber,
                    isOwner, isDirectOwner, isSudo, isGroup, config, footerText
                });
            } catch (err) {
                console.error(`❌ Error in plugin ${cmd}:`, err);
            }
        }
    }
};
