const os = require('os');

const DEFAULT_MENU_IMAGE = 'https://files.catbox.moe/6vit0z.png';
const DEFAULT_BOT_NAME = 'NORA X MD';
const DEFAULT_OWNER_NAME = 'Madhav';

const toSmallCaps = (text) => {
    const map = {
        'a': 'ᴀ', 'b': 'ʙ', 'c': 'ᴄ', 'd': 'ᴅ', 'e': 'ᴇ', 'f': 'ꜰ', 'g': 'ɢ', 'h': 'ʜ',
        'i': 'ɪ', 'j': 'ᴊ', 'k': 'ᴋ', 'l': 'ʟ', 'm': 'ᴍ', 'n': 'ɴ', 'o': 'ᴏ', 'p': 'ᴘ',
        'q': 'ǫ', 'r': 'ʀ', 's': 'ꜱ', 't': 'ᴛ', 'u': 'ᴜ', 'v': 'ᴠ', 'w': 'ᴡ', 'x': 'x',
        'y': 'ʏ', 'z': 'ᴢ'
    };
    return String(text).toLowerCase().split('').map((c) => map[c] || c).join('');
};

const formatMem = (bytes) => {
    if (bytes >= 1024 ** 3) return `${(bytes / (1024 ** 3)).toFixed(1)} ɢʙ`;
    return `${(bytes / (1024 ** 2)).toFixed(0)} ᴍʙ`;
};

const detectPlatform = () => {
    const env = process.env;
    const host = (os.hostname() || '').toLowerCase();

    if (env.RENDER || env.RENDER_SERVICE_ID) return 'Render';
    if (env.RAILWAY_ENVIRONMENT || env.RAILWAY_PROJECT_ID) return 'Railway';
    if (env.KOYEB_APP_NAME || env.KOYEB_SERVICE_NAME) return 'Koyeb';
    if (env.DYNO || env.HEROKU_APP_NAME) return 'Heroku';
    if (env.KATABUMP || host.includes('katabump') || String(env.P_SERVER_LOCATION || '').toLowerCase().includes('katabump')) return 'Katabump';
    if (env.P_SERVER_UUID || env.PTERODACTYL || env.SERVER_PORT) return 'Panel';
    if (env.REPL_ID || env.REPL_SLUG) return 'Replit';
    if (env.VERCEL) return 'Vercel';
    if (env.FLY_APP_NAME) return 'Fly.io';
    if (os.platform() === 'win32') return 'Windows';
    return 'VPS';
};

module.exports = {
    command: 'menu',
    aliases: ['help', 'commands'],
    category: 'general',
    execute: async (sock, msg, args, { prefix, activeSettings, commands, from, config }) => {
        await sock.sendMessage(from, { react: { text: '🦋', key: msg.key } }).catch(() => {});

        const botName = activeSettings.botName ? activeSettings.botName : toSmallCaps(DEFAULT_BOT_NAME);
        const ownerName = activeSettings.ownerName ? activeSettings.ownerName : toSmallCaps(DEFAULT_OWNER_NAME);
        const userName = msg.pushName ? msg.pushName : toSmallCaps('User');
        const prefixStr = prefix ? prefix : toSmallCaps('None');
        const modeStr = toSmallCaps(activeSettings.mode || 'public');
        const platformStr = toSmallCaps(detectPlatform());

        const totalMem = os.totalmem();
        const usedMem = totalMem - os.freemem();
        const memStr = `${formatMem(usedMem)} / ${formatMem(totalMem)}`;

        const uptime = process.uptime();
        const h = Math.floor(uptime / 3600).toString().padStart(2, '0');
        const m = Math.floor((uptime % 3600) / 60).toString().padStart(2, '0');
        const s = Math.floor(uptime % 60).toString().padStart(2, '0');
        const uptimeStr = `${h}:${m}:${s}`;

        let visiblePluginsCount = 0;
        const categories = {};

        commands.forEach((cmd) => {
            if (cmd.category === 'hidden') return;

            const cat = (cmd.category || 'general').toUpperCase();
            if (!categories[cat]) categories[cat] = [];

            const mainCommand = cmd.command.toLowerCase();
            if (!categories[cat].includes(mainCommand)) {
                categories[cat].push(mainCommand);
                visiblePluginsCount++;
            }
        });

        const orderedCats = Object.keys(categories).sort((a, b) => {
            if (a === 'GENERAL') return -1;
            if (b === 'GENERAL') return 1;
            return a.localeCompare(b);
        });

        const totalUsers = config.getTotalUsers ? config.getTotalUsers() : 1;

        let menuStr =
            `╭━━━『 ${botName} 』━━━╮\n` +
            `┃\n` +
            `┃  ᴜꜱᴇʀ      : ${userName}\n` +
            `┃  ᴏᴡɴᴇʀ     : ${ownerName}\n` +
            `┃  ᴘʀᴇꜰɪx    : ${prefixStr}\n` +
            `┃  ᴍᴏᴅᴇ      : ${modeStr}\n` +
            `┃  ᴘʟᴀᴛꜰᴏʀᴍ : ${platformStr}\n` +
            `┃  ʀᴀᴍ       : ${memStr}\n` +
            `┃  ᴜᴘᴛɪᴍᴇ    : ${uptimeStr}\n` +
            `┃  ᴜꜱᴇʀꜱ     : ${totalUsers}\n` +
            `┃  ᴘʟᴜɢɪɴꜱ   : ${visiblePluginsCount}\n` +
            `┃\n` +
            `╰━━━━━━━━━━━━━━━━━━━━╯\n\n` +
            `      ▰▰▰ ᴄᴏᴍᴍᴀɴᴅ ʜᴜʙ ▰▰▰\n\n`;

        for (const cat of orderedCats) {
            const catTitle = toSmallCaps(cat);

            menuStr += `╭━━〔 ${catTitle} 〕━━\n`;
            categories[cat].forEach((c) => {
                menuStr += `┃ ◈ ${toSmallCaps(c)}\n`;
            });
            menuStr += `╰━━━━━━━━━━━━━━\n\n`;
        }

        menuStr += `> ${botName} . 2026`;

        await sock.sendMessage(from, {
            image: { url: activeSettings.menuImage || DEFAULT_MENU_IMAGE },
            caption: menuStr
        }, { quoted: msg });
    }
};
