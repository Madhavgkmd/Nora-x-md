// File: plugins/media/audio_fx.js
// 10 Lightweight FFmpeg Audio Effects (Reaction-only UX, RAM/Disk safe + silent heavyLock)
// Commands: 8d, nightcore, deep, chipmunk, robot, reverse, echo, underwater, radio, earrape

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { pipeline } = require('stream/promises');
const { downloadContentFromMessage } = require('@whiskeysockets/baileys');
const { acquireHeavyLock } = require('../../lib/heavyLock');

const MAX_INPUT_BYTES = 25 * 1024 * 1024; // 25 MB safety cap for 256 MB RAM panel
const FFMPEG_TIMEOUT_MS = 60000;

const EFFECTS = [
    {
        command: '8d',
        aliases: ['8daudio', '8dfx'],
        filter: 'aformat=channel_layouts=stereo,apulsator=hz=0.125:amount=1,aecho=0.8:0.88:40:0.2'
    },
    {
        command: 'nightcore',
        aliases: ['nc', 'ncore'],
        filter: 'aresample=44100,asetrate=44100*1.22,aresample=44100'
    },
    {
        command: 'deep',
        aliases: ['deepvoice', 'monster'],
        filter: 'aresample=44100,asetrate=44100*0.76,aresample=44100,bass=g=5'
    },
    {
        command: 'chipmunk',
        aliases: ['squirrel', 'highpitch'],
        filter: 'aresample=44100,asetrate=44100*1.45,aresample=44100'
    },
    {
        command: 'robot',
        aliases: ['robo', 'robotic'],
        filter: "afftfilt=real='hypot(re,im)*sin(0)':imag='hypot(re,im)*cos(0)':win_size=512:overlap=0.75"
    },
    {
        command: 'reverse',
        aliases: ['rev', 'revaudio'],
        filter: 'areverse'
    },
    {
        command: 'echo',
        aliases: ['echofx'],
        filter: 'aecho=0.8:0.88:500|1000:0.4|0.25'
    },
    {
        command: 'underwater',
        aliases: ['muffled', 'waterfx'],
        filter: 'lowpass=f=350,aecho=0.8:0.88:60:0.4'
    },
    {
        command: 'radio',
        aliases: ['telephone', 'walkie'],
        filter: 'highpass=f=300,lowpass=f=3000,acrusher=bits=8:mode=lin:aa=1'
    },
    {
        command: 'earrape',
        aliases: ['blown', 'loud'],
        filter: 'acrusher=level_in=8:level_out=18:bits=8:mode=log:aa=1,bass=g=15'
    }
];

function unwrapMsg(m) {
    if (!m) return null;
    if (m.deviceSentMessage) return unwrapMsg(m.deviceSentMessage.message);
    if (m.ephemeralMessage) return unwrapMsg(m.ephemeralMessage.message);
    if (m.viewOnceMessage) return unwrapMsg(m.viewOnceMessage.message);
    if (m.viewOnceMessageV2) return unwrapMsg(m.viewOnceMessageV2.message);
    if (m.viewOnceMessageV2Extension) return unwrapMsg(m.viewOnceMessageV2Extension.message);
    return m;
}

function getCtx(msg, ctx = {}) {
    const from = ctx.from || msg.key.remoteJid;
    return {
        from,
        reply: ctx.reply || ((text) => Promise.resolve(text))
    };
}

function safeUnlink(...files) {
    for (const f of files) {
        if (f) fs.promises.unlink(f).catch(() => {});
    }
}

function extractTargetMedia(msg) {
    const root = unwrapMsg(msg?.message);
    if (!root) return null;

    const quoted = unwrapMsg(root.extendedTextMessage?.contextInfo?.quotedMessage);
    const sources = [quoted, root].filter(Boolean);

    for (const src of sources) {
        if (src.audioMessage) {
            return { media: src.audioMessage, type: 'audio', ext: 'ogg' };
        }
        if (src.videoMessage) {
            return { media: src.videoMessage, type: 'video', ext: 'mp4' };
        }
        if (src.documentMessage) {
            const mime = String(src.documentMessage.mimetype || '').toLowerCase();
            if (mime.startsWith('audio/')) {
                return { media: src.documentMessage, type: 'document', ext: 'mp3' };
            }
            if (mime.startsWith('video/')) {
                return { media: src.documentMessage, type: 'document', ext: 'mp4' };
            }
        }
    }
    return null;
}

function runFfmpeg(args) {
    return new Promise((resolve, reject) => {
        execFile('ffmpeg', args, { timeout: FFMPEG_TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (err) => {
            if (err) return reject(err);
            resolve();
        });
    });
}

async function processAudioEffect(sock, msg, ctx, fx) {
    const { from, reply } = getCtx(msg, ctx);
    const target = extractTargetMedia(msg);

    if (!target) {
        return reply('⚠️ Reply to an audio, voice note, or video.');
    }

    const fileLen = Number(target.media.fileLength || 0);
    if (fileLen > MAX_INPUT_BYTES) {
        return reply('⚠️ Media file is too large. Maximum limit is 25 MB.');
    }

    await sock.sendMessage(from, { react: { text: '⏳', key: msg.key } }).catch(() => {});

    const stamp = `${Date.now()}_${Math.floor(Math.random() * 1000)}`;
    const inFile = path.join(os.tmpdir(), `nora_fx_in_${stamp}.${target.ext}`);
    const outFile = path.join(os.tmpdir(), `nora_fx_out_${stamp}.mp3`);
    let release = () => {};

    try {
        release = await acquireHeavyLock({ sizeBytes: fileLen });

        const stream = await downloadContentFromMessage(target.media, target.type);
        await pipeline(stream, fs.createWriteStream(inFile));

        const stat = await fs.promises.stat(inFile);
        if (!stat.size) throw new Error('empty_input');
        if (stat.size > MAX_INPUT_BYTES) {
            const err = new Error('⚠️ Media file is too large. Maximum limit is 25 MB.');
            err.isUserError = true;
            throw err;
        }

        await runFfmpeg([
            '-y',
            '-threads', '1',
            '-i', inFile,
            '-vn',
            '-af', fx.filter,
            '-c:a', 'libmp3lame',
            '-b:a', '128k',
            '-ar', '44100',
            outFile
        ]);

        await sock.sendMessage(
            from,
            {
                audio: { url: outFile },
                mimetype: 'audio/mpeg',
                ptt: false,
                fileName: `${fx.command}_nora.mp3`
            },
            { quoted: msg }
        );

        await sock.sendMessage(from, { react: { text: '✅', key: msg.key } }).catch(() => {});
    } catch (err) {
        console.error(`[AUDIO_FX:${fx.command}]`, err.message);
        await sock.sendMessage(from, { react: { text: '❌', key: msg.key } }).catch(() => {});
        const msgText = err.isUserError
            ? err.message
            : '⚠️ Failed to process audio. Please try again.';
        await sock.sendMessage(from, { text: msgText }, { quoted: msg }).catch(() => {});
    } finally {
        safeUnlink(inFile, outFile);
        release();
    }
}

module.exports = EFFECTS.map((fx) => ({
    command: fx.command,
    aliases: fx.aliases,
    category: 'media',
    async execute(sock, msg, _args, ctx) {
        return processAudioEffect(sock, msg, ctx, fx);
    }
}));
