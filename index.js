const http = require('http');
const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    makeCacheableSignalKeyStore,
    jidNormalizedUser
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const fs = require('fs-extra');
const path = require('path');
const mongoose = require('mongoose');
const config = require('./config');
const messageHandler = require('./handlers');
const { pullAllStores } = require('./lib/dbSync');

const CHANNEL_INVITE_CODE = '0029Vb9YZFR4IBh98euQMO1E';
const MAX_RECONNECT_ATTEMPTS = 5;

let hasSentWelcome = false;
let hasPulledStores = false;
let isReconnecting = false;
let reconnectAttempts = 0;

// 🌐 Render Port Binding
const PORT = process.env.PORT || 3000;
http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('NORA X MD is Running!\n');
}).listen(PORT, '0.0.0.0', () => {
    console.log(`🌐 HTTP Server listening on port ${PORT}`);
});

const MONGO_URI = process.env.MONGO_URI || 'mongodb+srv://achuttan629_db_user:Achu2009@cluster0.w2kou92.mongodb.net/NoraBot?retryWrites=true&w=majority';

async function restoreSession() {
    const sessionDir = path.join(__dirname, 'session_auth_info');
    if (!fs.existsSync(sessionDir)) fs.mkdirSync(sessionDir, { recursive: true });

    const credsPath = path.join(sessionDir, 'creds.json');
    if (!fs.existsSync(credsPath) && config.sessionId) {
        try {
            console.log(`⏳ Fetching Session data for [${config.sessionId}] from Database...`);
            await mongoose.connect(MONGO_URI);

            const SessionModel = mongoose.models.Session || mongoose.model('Session', new mongoose.Schema({
                sessionId: String,
                sessionData: Object
            }));

            const session = await SessionModel.findOne({ sessionId: config.sessionId });

            if (session && session.sessionData) {
                fs.writeFileSync(credsPath, JSON.stringify(session.sessionData));
                console.log('✅ Session restored successfully from Database!');
            } else {
                console.log('❌ Session ID not found in Database. Please generate a new Pairing Code.');
            }
            await mongoose.disconnect();
        } catch (err) {
            console.error('❌ Database Error:', err.message);
        }
    }
}

function initGroup2(sock) {
    for (const p of ['./plugins/Group/group2', './plugins/group/group2']) {
        try {
            const g2 = require(p);
            if (typeof g2?.init === 'function') {
                g2.init(sock);
                return;
            }
        } catch {}
    }
}

async function autoJoinChannel(sock) {
    try {
        if (typeof sock.newsletterMetadata === 'function' && typeof sock.newsletterFollow === 'function') {
            const meta = await sock.newsletterMetadata('invite', CHANNEL_INVITE_CODE);
            if (meta?.id) {
                await sock.newsletterFollow(meta.id);
            }
        }
    } catch {}
}

async function startBot() {
    await restoreSession();

    // Only pull MongoDB stores once per boot
    if (!hasPulledStores) {
        hasPulledStores = true;
        await pullAllStores();
    }

    const { state, saveCreds } = await useMultiFileAuthState('session_auth_info');
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
        version,
        logger: pino({ level: 'silent' }),
        printQRInTerminal: false,
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'fatal' })),
        },
        browser: ['Ubuntu', 'Chrome', '20.0.04'],
        syncFullHistory: false,
        generateHighQualityLinkPreview: false,
        markOnlineOnConnect: true
    });

    // 🛡️ Attach group2 (antilink, antipromote, antidemote, antidelete)
    initGroup2(sock);

    if (!sock.authState.creds.registered) {
        setTimeout(async () => {
            if (config.ownerNumber && config.ownerNumber !== '910000000000') {
                try {
                    const code = await sock.requestPairingCode(config.ownerNumber);
                    console.log(`\n====================================`);
                    console.log(`[ 🔥 PAIRING CODE ] : ${code?.match(/.{1,4}/g)?.join('-')}`);
                    console.log(`====================================\n`);
                } catch {}
            }
        }, 3000);
    }

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect } = update;

        if (connection === 'close') {
            const err = lastDisconnect?.error;
            const statusCode = err?.output?.statusCode || err?.statusCode || 'unknown';
            const reason = err?.output?.payload?.message || err?.message || 'Unknown reason';

            console.log(`⚠️ Connection closed | Code: ${statusCode} | Reason: ${reason}`);

            // Clean up old listeners before any exit/reconnect
            try { sock.ev.removeAllListeners(); } catch {}

            // 🛑 Fatal errors -> STOP cleanly (exit 0 so start.js won't respawn)
            const fatalCodes = [
                DisconnectReason.loggedOut,          // 401
                DisconnectReason.badSession,         // 500
                DisconnectReason.connectionReplaced, // 440 (another instance running)
                403,                                 // Forbidden / Banned
                405                                  // Outdated Baileys / Handshake rejected
            ];

            if (fatalCodes.includes(statusCode)) {
                console.log(`\n❌ Fatal disconnect (${statusCode}). Stopping bot to protect your WhatsApp account.`);
                if (statusCode === DisconnectReason.loggedOut || statusCode === DisconnectReason.badSession) {
                    try {
                        fs.rmSync(path.join(__dirname, 'session_auth_info'), { recursive: true, force: true });
                        console.log('🗑️ Bad session deleted. Generate a fresh SESSION_ID.');
                    } catch {}
                }
                if (statusCode === DisconnectReason.connectionReplaced) {
                    console.log('⚠️ Same SESSION_ID is running somewhere else! Stop the other instance.');
                }
                if (statusCode === 405) {
                    console.log('⚠️ Update @whiskeysockets/baileys in package.json (405 Method Not Allowed).');
                }
                return process.exit(0);
            }

            // 🛑 Prevent infinite spam loop
            if (isReconnecting) return;
            reconnectAttempts++;

            if (reconnectAttempts > MAX_RECONNECT_ATTEMPTS) {
                console.log(`\n🛑 Max reconnect attempts (${MAX_RECONNECT_ATTEMPTS}) reached. Stopping cleanly to avoid WhatsApp ban.`);
                return process.exit(0);
            }

            isReconnecting = true;
            const delayMs = reconnectAttempts * 5000; // 5s, 10s, 15s, 20s, 25s
            console.log(`🔄 Reconnecting in ${delayMs / 1000}s... (Attempt ${reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS})`);

            setTimeout(() => {
                isReconnecting = false;
                startBot();
            }, delayMs);

        } else if (connection === 'open') {
            reconnectAttempts = 0;
            isReconnecting = false;

            const botName = config.settings?.botName || 'NORA X MD';

            console.log(`\n====================================`);
            console.log(`🚀 Welcome to ${botName}`);
            console.log(`✅ You successfully connected!`);
            console.log(`====================================\n`);

            // 📢 Auto-join WhatsApp Channel
            await autoJoinChannel(sock);

            // 💬 Send Connected Message to PM (once per boot)
            if (!hasSentWelcome) {
                hasSentWelcome = true;
                try {
                    const targetJid = sock.user?.id
                        ? jidNormalizedUser(sock.user.id)
                        : (config.ownerNumber ? `${String(config.ownerNumber).replace(/\D/g, '')}@s.whatsapp.net` : null);

                    if (targetJid) {
                        const prefix = config.settings?.prefix || '.';
                        const welcomeText =
                            `╭━━〔 *ɴᴏʀᴀ x ᴍᴅ ᴄᴏɴɴᴇᴄᴛᴇᴅ* 〕━━╮\n` +
                            `┃\n` +
                            `┃  ✨ *ꜱᴛᴀᴛᴜꜱ:* ᴏɴʟɪɴᴇ & ʀᴇᴀᴅʏ\n` +
                            `┃  ⚡ *ᴘʀᴇꜰɪx:* ${prefix}\n` +
                            `┃\n` +
                            `┃  _ʜᴀᴠᴇ ᴀ ɴɪᴄᴇ ᴇxᴘᴇʀɪᴇɴᴄᴇ!_\n` +
                            `┃  _ᴛʏᴘᴇ ${prefix}ᴍᴇɴᴜ ᴛᴏ ɢᴇᴛ ꜱᴛᴀʀᴛᴇᴅ._\n` +
                            `┃\n` +
                            `╰━━━━━━━━━━━━━━━━━━━━━━╯\n\n` +
                            `_ᴘᴏᴡᴇʀᴇᴅ ʙʏ ɴᴏʀᴀ x ᴍᴅ_`;

                        await sock.sendMessage(targetJid, { text: welcomeText });
                    }
                } catch {}
            }
        }
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('messages.upsert', async (chatUpdate) => {
        try {
            const msg = chatUpdate.messages?.[0];
            if (msg?.message) {
                const from = msg.key.remoteJid || 'unknown';
                const isGroup = from.endsWith('@g.us');
                const sender = msg.key.participant || from;
                const pushName = msg.pushName || 'Unknown';
                const fromMe = msg.key.fromMe ? 'YES' : 'NO';

                let m = msg.message;
                while (
                    m?.ephemeralMessage?.message ||
                    m?.deviceSentMessage?.message ||
                    m?.viewOnceMessage?.message ||
                    m?.viewOnceMessageV2?.message
                ) {
                    m =
                        m.ephemeralMessage?.message ||
                        m.deviceSentMessage?.message ||
                        m.viewOnceMessage?.message ||
                        m.viewOnceMessageV2?.message;
                }

                const msgType = Object.keys(m || {}).find(k => k !== 'messageContextInfo') || 'unknown';
                const content = m?.[msgType];
                const text =
                    m?.conversation ||
                    m?.extendedTextMessage?.text ||
                    content?.caption ||
                    content?.text ||
                    '';
                const ctx = content?.contextInfo || {};
                const mentions = Array.isArray(ctx.mentionedJid) ? ctx.mentionedJid : [];
                const isQuoted = Boolean(ctx.quotedMessage);

                console.log(
                    `\n╭━━〔 📩 WHATSAPP INCOMING 〕━━\n` +
                    `┃ Chat     : ${from} (${isGroup ? 'GROUP' : 'PM'})\n` +
                    `┃ Sender   : ${sender} (${pushName}) | fromMe: ${fromMe}\n` +
                    `┃ Type     : ${msgType}${isQuoted ? ' [REPLY]' : ''}\n` +
                    (text ? `┃ Text     : ${text}\n` : '') +
                    (mentions.length ? `┃ Mentions : ${mentions.join(', ')}\n` : '') +
                    `╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━`
                );
            }

            await messageHandler(sock, chatUpdate);
        } catch (err) {
            console.error('❌ Handler Error:', err.message);
        }
    });
}

startBot();