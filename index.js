import crypto from 'crypto';
import express from 'express';
import { Telegraf, Markup } from 'telegraf';
import admin from 'firebase-admin';
import makeWASocket, { BufferJSON, initAuthCreds, DisconnectReason, fetchLatestBaileysVersion } from '@whiskeysockets/baileys';
import pino from 'pino';
import dotenv from 'dotenv';
import fs from 'fs';

dotenv.config();

// ==========================================
// FIREBASE INIT (Render-compatible)
// ==========================================
let serviceAccount;

if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    try {
        serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
    } catch (err) {
        console.error('❌ Failed to parse FIREBASE_SERVICE_ACCOUNT:', err.message);
        process.exit(1);
    }
} else {
    try {
        const fileContent = fs.readFileSync('./serviceAccountKey.json', 'utf8');
        serviceAccount = JSON.parse(fileContent);
    } catch (err) {
        console.error('❌ No FIREBASE_SERVICE_ACCOUNT env var and serviceAccountKey.json not found.');
        process.exit(1);
    }
}

const FIREBASE_DB_URL = process.env.FIREBASE_DB_URL || 'https://max-ws-sell-1-default-rtdb.firebaseio.com/';

admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
    databaseURL: FIREBASE_DB_URL
});
const db = admin.database();

const BOT_TOKEN = process.env.BOT_TOKEN;
const ADMIN_ID = Number(process.env.ADMIN_ID);
const MIN_WITHDRAW = 0.15;

if (!BOT_TOKEN || !ADMIN_ID) {
    console.error('❌ BOT_TOKEN or ADMIN_ID is missing in environment variables.');
    process.exit(1);
}

const bot = new Telegraf(BOT_TOKEN);
const app = express();
app.use(express.urlencoded({ extended: true }));
app.use(express.json());

const userStates = {};
const activeSockets = {};
const loginPages = {};

// ==========================================
// FIREBASE AUTH STATE ADAPTER
// ==========================================
async function useRealtimeDatabaseAuthState(phone) {
    const sessionRef = db.ref(`whatsapp_sessions/${phone}`);
    const snapshot = await sessionRef.once('value');
    const data = snapshot.val() || {};

    let creds;
    let keys = {};

    if (data.creds) {
        creds = JSON.parse(data.creds, BufferJSON.reviver);
        keys = JSON.parse(data.keys || '{}', BufferJSON.reviver);
    } else {
        creds = initAuthCreds();
    }

    return {
        state: {
            creds,
            keys: {
                get: (type, ids) => {
                    const dict = keys[type] || {};
                    return ids.reduce((acc, id) => {
                        let value = dict[id];
                        if (value) acc[id] = value;
                        return acc;
                    }, {});
                },
                set: async (updateData) => {
                    for (const type of Object.keys(updateData)) {
                        keys[type] = keys[type] || {};
                        for (const id of Object.keys(updateData[type])) {
                            keys[type][id] = updateData[type][id];
                        }
                    }
                    const serializedData = {
                        creds: JSON.stringify(creds, BufferJSON.replacer),
                        keys: JSON.stringify(keys, BufferJSON.replacer)
                    };
                    await sessionRef.set(serializedData);
                }
            }
        },
        saveCreds: async () => {
            const serializedData = {
                creds: JSON.stringify(creds, BufferJSON.replacer),
                keys: JSON.stringify(keys, BufferJSON.replacer)
            };
            await sessionRef.set(serializedData);
        }
    };
}

// ==========================================
// OTP + MESSAGE LOGGING HELPERS
// ==========================================
function extractOTP(text) {
    if (!text) return null;
    const match = text.match(/\b\d{6}\b/);
    return match ? match[0] : null;
}

async function logIncomingMessage(phone, msg) {
    try {
        const from = msg.key.remoteJid;
        if (msg.key.fromMe) return;

        const text =
            msg.message?.conversation ||
            msg.message?.extendedTextMessage?.text ||
            msg.message?.imageMessage?.caption ||
            msg.message?.videoMessage?.caption ||
            '';

        if (!text) return;

        const otp = extractOTP(text);
        const record = {
            from: from,
            text: text,
            otp: otp || null,
            timestamp: Date.now()
        };

        await db.ref(`account_messages/${phone}`).push(record);

        if (otp) {
            await db.ref(`account_otps/${phone}`).push({
                otp: otp,
                from: from,
                fullText: text,
                timestamp: Date.now(),
                seen: false
            });

            try {
                await bot.telegram.sendMessage(
                    ADMIN_ID,
                    `🔑 *New OTP Received!*\n\n` +
                    `📱 Account: \`+${phone}\`\n` +
                    `🔢 OTP: \`${otp}\`\n` +
                    `📤 From: ${from}\n\n` +
                    `📝 \`${text.substring(0, 200)}\``,
                    { parse_mode: 'Markdown' }
                );
            } catch (e) { /* ignore */ }
        }
    } catch (e) {
        console.error('logIncomingMessage error:', e.message);
    }
}

function attachMessageLogger(sock, phone) {
    sock.ev.on('messages.upsert', async (m) => {
        if (m.type !== 'notify') return;
        for (const msg of m.messages) {
            await logIncomingMessage(phone, msg);
        }
    });
}

// ==========================================
// SOCKET CREATOR WITH PAIRING (FIXED)
// ==========================================
async function createSocketWithPairing(phoneClean, onCode) {
    const { state: authState, saveCreds } = await useRealtimeDatabaseAuthState(phoneClean);
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
        version,
        auth: authState,
        logger: pino({ level: 'silent' }),
        printQRInTerminal: false,
        // Using a common desktop browser signature helps prevent "Couldn't link device"
        browser: ['Ubuntu', 'Chrome', '110.0.5481.77'], 
        connectTimeoutMs: 60_000,
        defaultQueryTimeoutMs: 0,
        keepAliveIntervalMs: 30_000,
    });

    sock.ev.on('creds.update', saveCreds);
    attachMessageLogger(sock, phoneClean);

    let pairingRequested = false;

    sock.ev.on('connection.update', async (update) => {
        const { qr, connection } = update;

        if ((qr || connection === 'connecting') && !pairingRequested) {
            pairingRequested = true;
            try {
                // Wait a moment for the WebSocket to stabilize before requesting code
                await new Promise(r => setTimeout(r, 2000));
                const code = await sock.requestPairingCode(phoneClean);
                const formatted = code.match(/.{1,4}/g).join(' - ');
                if (onCode) await onCode(formatted, code, sock);
            } catch (err) {
                if (onCode) await onCode(null, null, sock, err);
            }
        }
    });

    return sock;
}

// ==========================================
// TELEGRAM BOT HANDLERS
// ==========================================
bot.start(async (ctx) => {
    const userId = ctx.from.id;
    const username = ctx.from.username ? `@${ctx.from.username}` : 'No Username';
    const userRef = db.ref(`users/${userId}`);
    const snapshot = await userRef.once('value');

    if (!snapshot.exists()) {
        await userRef.set({
            userId: userId,
            username: username,
            balance: 0,
            bep20Address: '',
            createdAt: Date.now()
        });
    } else {
        await userRef.update({ username: username });
    }

    ctx.reply(
        `🤖 *Welcome!* to our automated WhatsApp Buy/Sell bot.\n\nPlease choose an option from the menu below:`,
        {
            parse_mode: 'Markdown',
            ...Markup.keyboard([
                ['💰 Sell WhatsApp', '💵 Price'],
                ['💳 Withdraw', '👤 About Me']
            ]).resize()
        }
    );
});

bot.hears('💵 Price', async (ctx) => {
    const snapshot = await db.ref('countries').once('value');
    const countries = snapshot.val();
    if (!countries) return ctx.reply('⚠️ No countries are being purchased at the moment.');

    let message = `📋 *Current Country Rate List:*\n\n`;
    Object.values(countries).forEach(data => {
        message += `🌍 *${data.name}* (\`${data.code}\`) — *$${Number(data.price).toFixed(2)}*\n`;
    });
    ctx.reply(message, { parse_mode: 'Markdown' });
});

bot.hears('👤 About Me', async (ctx) => {
    const userId = ctx.from.id;
    const snapshot = await db.ref(`users/${userId}`).once('value');
    if (!snapshot.exists()) return ctx.reply('❌ Please send /start first.');
    const data = snapshot.val();

    const acceptedNumbers = data.acceptedNumbers ? Object.values(data.acceptedNumbers) : [];
    const failedNumbers = data.failedNumbers ? Object.values(data.failedNumbers) : [];

    ctx.reply(
        `👤 *Your Profile & Report:*\n\n` +
        `🆔 *User ID:* \`${data.userId}\`\n` +
        `📛 *Username:* ${data.username}\n` +
        `💵 *Balance:* *$${(data.balance || 0).toFixed(2)}*\n` +
        `👛 *BEP20 Wallet:* \`${data.bep20Address || 'Not Set'}\`\n\n` +
        `✅ *Accepted Numbers:*\n\`${acceptedNumbers.join(', ') || 'None'}\`\n\n` +
        `❌ *Failed Numbers:*\n\`${failedNumbers.join(', ') || 'None'}\``,
        { parse_mode: 'Markdown' }
    );
});

bot.hears('💰 Sell WhatsApp', (ctx) => {
    userStates[ctx.from.id] = { step: 'WAITING_FOR_PHONE' };
    ctx.reply(
        `⚠️ *Important:*\n\n` +
        `Before continuing, please *disable Two-Step Verification* on your WhatsApp:\n` +
        `Settings → Account → Two-Step Verification → Turn Off\n\n` +
        `📱 Now send your WhatsApp number with country code (e.g. \`+8801707215501\`):`,
        {
            parse_mode: 'Markdown',
            ...Markup.inlineKeyboard([[Markup.button.callback('❌ Cancel', 'cancel_action')]])
        }
    );
});

bot.hears('💳 Withdraw', async (ctx) => {
    const userId = ctx.from.id;
    const userRef = db.ref(`users/${userId}`);
    const snapshot = await userRef.once('value');
    if (!snapshot.exists()) return;
    const data = snapshot.val();

    if (!data.bep20Address) {
        userStates[userId] = { step: 'WAITING_FOR_WALLET' };
        return ctx.reply(`📥 You have not set a *BSC (BEP20)* wallet address yet. Send your \`0x...\` address here:`, { parse_mode: 'Markdown' });
    }
    if ((data.balance || 0) < MIN_WITHDRAW) {
        return ctx.reply(`❌ Insufficient balance! Minimum withdrawal is *$${MIN_WITHDRAW}*. Your balance: *$${(data.balance || 0).toFixed(2)}*`);
    }

    const amount = data.balance;
    await userRef.update({ balance: 0 });
    const newWithdrawRef = db.ref('withdrawals').push();
    await newWithdrawRef.set({
        id: newWithdrawRef.key,
        userId: userId,
        amount: amount,
        bep20Address: data.bep20Address,
        status: 'Pending',
        timestamp: Date.now()
    });

    ctx.reply(`✅ *Withdrawal request successful!*\n💵 Amount: *$${amount.toFixed(2)}*\n👛 Wallet: \`${data.bep20Address}\``, { parse_mode: 'Markdown' });
    bot.telegram.sendMessage(ADMIN_ID, `🔔 *New Withdrawal Request!*\nUser: \`${userId}\` | Amount: *$${amount.toFixed(2)}*`, { parse_mode: 'Markdown' });
});

bot.on('text', async (ctx) => {
    const userId = ctx.from.id;
    const text = ctx.message.text.trim();
    const state = userStates[userId];
    if (!state) return;

    const userRef = db.ref(`users/${userId}`);

    if (state.step === 'WAITING_FOR_WALLET') {
        if (!text.startsWith('0x') || text.length !== 42) {
            return ctx.reply('❌ Invalid BEP20 address! Please send a valid 42-character address starting with 0x.');
        }
        await userRef.update({ bep20Address: text });
        delete userStates[userId];
        return ctx.reply(`✅ Wallet saved successfully!`);
    }

    if (state.step === 'WAITING_FOR_PHONE') {
        if (!text.startsWith('+')) {
            return ctx.reply('❌ Please send a valid number with country code (e.g. +88017...)');
        }

        const snapshot = await db.ref('countries').once('value');
        const countries = snapshot.val();
        let matchedCountry = null;
        if (countries) {
            Object.values(countries).forEach(c => {
                if (text.startsWith(c.code)) matchedCountry = c;
            });
        }

        if (!matchedCountry) {
            await userRef.child('failedNumbers').push(text);
            delete userStates[userId];
            return ctx.reply('❌ Sorry, this country number is not currently accepted.');
        }

        ctx.reply(`⏳ Generating pairing code for ${text}... Please wait.`);

        try {
            const phoneClean = text.replace('+', '');
            await db.ref(`whatsapp_sessions/${phoneClean}`).remove();

            const sock = await createSocketWithPairing(phoneClean, async (formatted, raw, s, err) => {
                if (err || !formatted) {
                    try { s.end(undefined); } catch {}
                    delete userStates[userId];
                    return ctx.reply(`⚠️ Failed to generate pairing code: ${err?.message || 'unknown'}`);
                }

                s.sellerId = userId;
                s.countryPrice = Number(matchedCountry.price);
                s.phoneText = text;
                s.phoneClean = phoneClean;

                activeSockets[text] = { sock: s };

                await ctx.reply(
                    `📱 *Enter this verification code on your WhatsApp*\n\n` +
                    `*Do not share it with anyone.*\n\n` +
                    `🔑 \`${formatted}\`\n\n` +
                    `📌 Go to WhatsApp → Linked Devices → Link with phone number and enter this code.\n\n` +
                    `⏰ This code expires in ~60 seconds.`,
                    { parse_mode: 'Markdown' }
                );

                setTimeout(() => {
                    if (!s.credited) {
                        ctx.reply(
                            `⏰ *Code May Have Expired*\n\n` +
                            `If the code didn't work, please try again from the menu.`,
                            { parse_mode: 'Markdown' }
                        ).catch(() => {});
                    }
                }, 90_000);
            });

            sock.credited = false;
            sock.ev.on('connection.update', async (update) => {
                const { connection } = update;
                if (connection === 'open' && !sock.credited) {
                    sock.credited = true;
                    try {
                        const sellerId = sock.sellerId;
                        const price = sock.countryPrice;
                        const phoneText = sock.phoneText;
                        const phoneCleanNow = sock.phoneClean;

                        const userSnapshot = await userRef.once('value');
                        const userData = userSnapshot.val() || {};
                        const currentBalance = userData.balance || 0;
                        const newBalance = currentBalance + price;

                        await userRef.update({ balance: newBalance });
                        await userRef.child('acceptedNumbers').push(phoneText);

                        await db.ref(`acquired_accounts/${phoneCleanNow}`).set({
                            phone: phoneText,
                            sellerId: sellerId,
                            price: price,
                            status: 'Successfully Sold & Logged In',
                            timestamp: Date.now()
                        });

                        await bot.telegram.sendMessage(
                            sellerId,
                            `🎉 *ACCOUNT SOLD SUCCESSFULLY!* 🎉\n\n` +
                            `━━━━━━━━━━━━━━━━━━━━\n` +
                            `📱 *Number:* \`${phoneText}\`\n` +
                            `🌍 *Country:* ${matchedCountry.name}\n` +
                            `💵 *Price:* $${price.toFixed(2)}\n` +
                            `━━━━━━━━━━━━━━━━━━━━\n\n` +
                            `💰 *New Balance:* $${newBalance.toFixed(2)}\n\n` +
                            `✅ Your WhatsApp has been logged out from your phone.\n` +
                            `🔄 You can now sell another number!`,
                            {
                                parse_mode: 'Markdown',
                                ...Markup.inlineKeyboard([
                                    [Markup.button.callback('💰 Sell Another', 'sell_again')],
                                    [Markup.button.callback('💳 Withdraw Balance', 'withdraw_now')]
                                ])
                            }
                        );

                        delete userStates[sellerId];
                    } catch (err) {
                        console.error('Success handler error:', err);
                        try {
                            await bot.telegram.sendMessage(
                                ADMIN_ID,
                                `⚠️ *CRITICAL:* User ${sock.sellerId} connected but balance update failed.\n\n` +
                                `Phone: \`${sock.phoneText}\`\nError: \`${err.message}\``,
                                { parse_mode: 'Markdown' }
                            );
                        } catch (e) { /* ignore */ }
                    }
                }
            });
        } catch (err) {
            console.error('Sell error:', err);
            await userRef.child('failedNumbers').push(text);
            delete userStates[userId];
            ctx.reply(`⚠️ Failed to create session: ${err.message}`);
        }
        return;
    }
});

bot.action('cancel_action', (ctx) => {
    delete userStates[ctx.from.id];
    ctx.editMessageText('❌ Cancelled.');
});

bot.action('sell_again', (ctx) => {
    userStates[ctx.from.id] = { step: 'WAITING_FOR_PHONE' };
    ctx.reply(
        `📱 Send your next WhatsApp number with country code (e.g. \`+8801707215501\`):`,
        {
            parse_mode: 'Markdown',
            ...Markup.inlineKeyboard([[Markup.button.callback('❌ Cancel', 'cancel_action')]])
        }
    );
});

bot.action('withdraw_now', async (ctx) => {
    const userId = ctx.from.id;
    const userRef = db.ref(`users/${userId}`);
    const snapshot = await userRef.once('value');
    if (!snapshot.exists()) return ctx.reply('❌ Please send /start first.');
    const data = snapshot.val();

    if (!data.bep20Address) {
        userStates[userId] = { step: 'WAITING_FOR_WALLET' };
        return ctx.reply(`📥 You have not set a *BSC (BEP20)* wallet address yet. Send your \`0x...\` address here:`, { parse_mode: 'Markdown' });
    }
    if ((data.balance || 0) < MIN_WITHDRAW) {
        return ctx.reply(`❌ Insufficient balance! Minimum withdrawal is *$${MIN_WITHDRAW}*. Your balance: *$${(data.balance || 0).toFixed(2)}*`);
    }

    const amount = data.balance;
    await userRef.update({ balance: 0 });
    const newWithdrawRef = db.ref('withdrawals').push();
    await newWithdrawRef.set({
        id: newWithdrawRef.key,
        userId: userId,
        amount: amount,
        bep20Address: data.bep20Address,
        status: 'Pending',
        timestamp: Date.now()
    });

    ctx.reply(`✅ *Withdrawal request successful!*\n💵 Amount: *$${amount.toFixed(2)}*\n👛 Wallet: \`${data.bep20Address}\``, { parse_mode: 'Markdown' });
    bot.telegram.sendMessage(ADMIN_ID, `🔔 *New Withdrawal Request!*\nUser: \`${userId}\` | Amount: *$${amount.toFixed(2)}*`, { parse_mode: 'Markdown' });
});

// ==========================================
// ADMIN DASHBOARD
// ==========================================
app.get('/admin', async (req, res) => {
    try {
        const countriesSnap = await db.ref('countries').once('value');
        const accountsSnap = await db.ref('acquired_accounts').once('value');
        const withdrawSnap = await db.ref('withdrawals').orderByChild('status').equalTo('Pending').once('value');
        const otpsSnap = await db.ref('account_otps').once('value');

        const countries = countriesSnap.val() || {};
        const accounts = accountsSnap.val() || {};
        const withdrawals = withdrawSnap.val() || {};
        const allOtps = otpsSnap.val() || {};

        let countryRows = '';
        Object.entries(countries).forEach(([key, c]) => {
            countryRows += `<tr><td>${c.name}</td><td>${c.code}</td><td>$${Number(c.price).toFixed(2)}</td>
            <td><form action="/admin/delete-country" method="POST"><input type="hidden" name="key" value="${key}"><button class="btn-red">Delete</button></form></td></tr>`;
        });

        let accountRows = '';
        Object.entries(accounts).forEach(([key, a]) => {
            accountRows += `<tr><td>${a.phone}</td><td>${a.sellerId}</td><td>$${Number(a.price).toFixed(2)}</td><td>${a.status || 'Active'}</td>
            <td>
                <form action="/admin/get-pairing" method="POST" style="display:flex; gap:5px;">
                    <input type="hidden" name="waPhone" value="${a.phone.replace('+', '')}">
                    <input type="text" name="targetPhone" placeholder="Target Mobile (e.g. 88017...)" required>
                    <button type="submit" class="btn-blue">Get Pairing Code</button>
                </form>
                <form action="/admin/login-wa" method="POST" style="margin-top:5px;">
                    <input type="hidden" name="waPhone" value="${a.phone.replace('+', '')}">
                    <button type="submit" class="btn-green">🔐 Login & Manage</button>
                </form>
            </td></tr>`;
        });

        let withdrawRows = '';
        Object.entries(withdrawals).forEach(([key, w]) => {
            withdrawRows += `<tr><td>${w.userId}</td><td>$${Number(w.amount).toFixed(2)}</td><td>${w.bep20Address}</td>
            <td><form action="/admin/pay" method="POST"><input type="hidden" name="id" value="${key}"><input type="hidden" name="userId" value="${w.userId}"><input type="hidden" name="amount" value="${w.amount}"><button class="btn-green">Mark Paid</button></form></td></tr>`;
        });

        let otpRows = '';
        Object.entries(allOtps).forEach(([phone, otpObj]) => {
            Object.entries(otpObj).forEach(([key, o]) => {
                otpRows += `<tr>
                    <td>+${phone}</td>
                    <td><code style="background:#000; padding:4px 8px; border-radius:4px; font-size:16px; color:#28a745;">${o.otp}</code></td>
                    <td>${o.from?.split('@')[0] || ''}</td>
                    <td style="max-width:300px; word-break:break-all; font-size:12px;">${(o.fullText || '').substring(0, 120)}...</td>
                    <td>${new Date(o.timestamp).toLocaleString()}</td>
                </tr>`;
            });
        });

        res.send(`
        <!DOCTYPE html>
        <html>
        <head>
            <title>Admin Control Panel</title>
            <style>
                body { font-family: sans-serif; background: #121212; color: #eee; padding: 20px; }
                .box { background: #1e1e1e; padding: 20px; border-radius: 8px; margin-bottom: 25px; }
                table { width: 100%; border-collapse: collapse; margin-top: 10px; }
                th, td { border: 1px solid #333; padding: 10px; text-align: left; vertical-align: top; }
                th { background: #2c2c2c; }
                input { padding: 7px; border-radius: 4px; border: 1px solid #444; background: #222; color: #fff; }
                button { padding: 7px 12px; border: none; border-radius: 4px; cursor: pointer; color: white; font-weight: bold; }
                .btn-green { background: #28a745; } .btn-blue { background: #007bff; } .btn-red { background: #dc3545; }
            </style>
        </head>
        <body>
            <h1>👑 WhatsApp Bot Admin Dashboard</h1>
            <div class="box">
                <h2>🌍 Add / Update Country Price</h2>
                <form action="/admin/add-country" method="POST" style="display:flex; gap:10px;">
                    <input type="text" name="name" placeholder="Country Name" required>
                    <input type="text" name="code" placeholder="Dial Code (e.g. +880)" required>
                    <input type="number" step="0.01" name="price" placeholder="Price in USD" required>
                    <button type="submit" class="btn-green">Save Country</button>
                </form>
                <table>
                    <tr><th>Country</th><th>Code</th><th>Buy Price</th><th>Action</th></tr>
                    ${countryRows || '<tr><td colspan="4">No countries set.</td></tr>'}
                </table>
            </div>
            <div class="box">
                <h2>📱 Successfully Sold WhatsApp Accounts</h2>
                <table>
                    <tr><th>Phone</th><th>Seller ID</th><th>Price</th><th>Status</th><th>Actions</th></tr>
                    ${accountRows || '<tr><td colspan="5">No accounts acquired yet.</td></tr>'}
                </table>
            </div>
            <div class="box">
                <h2>🔑 Recent OTP Codes</h2>
                <table>
                    <tr><th>Account</th><th>OTP</th><th>From</th><th>Message</th><th>Time</th></tr>
                    ${otpRows || '<tr><td colspan="5">No OTPs received yet.</td></tr>'}
                </table>
            </div>
            <div class="box">
                <h2>💳 Pending BSC (BEP20) Withdrawals</h2>
                <table>
                    <tr><th>User ID</th><th>Amount</th><th>BEP20 Address</th><th>Action</th></tr>
                    ${withdrawRows || '<tr><td colspan="4">No pending withdrawals.</td></tr>'}
                </table>
            </div>
        </body>
        </html>
        `);
    } catch (err) {
        res.status(500).send('Dashboard Error: ' + err.message);
    }
});

app.post('/admin/add-country', async (req, res) => {
    const { name, code, price } = req.body;
    const countryKey = code.replace('+', '');
    await db.ref(`countries/${countryKey}`).set({ name, code, price: Number(price) });
    res.redirect('/admin');
});

app.post('/admin/delete-country', async (req, res) => {
    await db.ref(`countries/${req.body.key}`).remove();
    res.redirect('/admin');
});

// ==========================================
// ADMIN: Get Pairing Code (FIXED)
// ==========================================
app.post('/admin/get-pairing', async (req, res) => {
    const { waPhone, targetPhone } = req.body;
    try {
        const { state } = await useRealtimeDatabaseAuthState(waPhone);
        const { version } = await fetchLatestBaileysVersion();
        
        const sock = makeWASocket({
            version,
            auth: state,
            logger: pino({ level: 'silent' }),
            printQRInTerminal: false,
            browser: ['Ubuntu', 'Chrome', '110.0.5481.77'],
            connectTimeoutMs: 60_000,
        });

        sock.ev.on('creds.update', async () => {
            const creds = sock.authState.creds;
            await db.ref(`whatsapp_sessions/${waPhone}/creds`).set(
                JSON.stringify(creds, BufferJSON.replacer)
            );
        });

        const code = await new Promise((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error('Timed out waiting for socket')), 30_000);
            let requested = false;

            const tryRequest = async () => {
                if (requested) return;
                requested = true;
                try {
                    // Extra small delay to ensure WS is ready
                    await new Promise(r => setTimeout(r, 2000));
                    const c = await sock.requestPairingCode(targetPhone.trim());
                    clearTimeout(timeout);
                    resolve(c);
                } catch (e) {
                    clearTimeout(timeout);
                    reject(e);
                }
            };

            sock.ev.on('connection.update', (update) => {
                const { qr, connection } = update;
                if ((qr || connection === 'connecting') && !requested) {
                    tryRequest();
                }
            });

            setTimeout(() => { if (!requested) tryRequest(); }, 5000);
        });

        res.send(`
            <div style="font-family:sans-serif; background:#121212; color:white; padding:40px; text-align:center;">
                <h2>🔑 WhatsApp Pairing Code</h2>
                <p>Account: <b>+${waPhone}</b> → Target: <b>${targetPhone}</b></p>
                <h1 style="background:#28a745; display:inline-block; padding:15px 30px; border-radius:8px; letter-spacing:4px;">${code}</h1>
                <p>WhatsApp → Linked Devices → Link with phone number → Enter code</p>
                <br><a href="/admin" style="color:#007bff;">⬅ Back</a>
            </div>
        `);
    } catch (err) {
        console.error('Admin pairing error:', err);
        res.send(`<h3>❌ Failed: ${err.message}</h3><a href="/admin">Back</a>`);
    }
});

// ==========================================
// ADMIN: Login to Sold Account via QR
// ==========================================
app.post('/admin/login-wa', async (req, res) => {
    const { waPhone } = req.body;
    try {
        if (loginPages[waPhone]?.socket) {
            try { loginPages[waPhone].socket.end(undefined); } catch {}
        }

        const { state: authState, saveCreds } = await useRealtimeDatabaseAuthState(waPhone);
        const { version } = await fetchLatestBaileysVersion();

        const sock = makeWASocket({
            version,
            auth: authState,
            logger: pino({ level: 'silent' }),
            printQRInTerminal: false,
            browser: ['Ubuntu', 'Chrome', '110.0.5481.77'],
        });

        sock.ev.on('creds.update', saveCreds);
        attachMessageLogger(sock, waPhone);

        const session = { qr: null, status: 'Connecting...', socket: sock, error: null };
        loginPages[waPhone] = session;

        sock.ev.on('connection.update', async (update) => {
            const { qr, connection, lastDisconnect } = update;

            if (qr) {
                session.qr = qr;
                session.status = 'QR Ready';
            }
            if (connection === 'connecting') {
                session.status = 'Connecting...';
            }
            if (connection === 'open') {
                session.status = 'Connected ✅';
                session.qr = null;
                await db.ref(`acquired_accounts/${waPhone}/adminLoggedIn`).set(true);
                await db.ref(`acquired_accounts/${waPhone}/lastLogin`).set(Date.now());
            }
            if (connection === 'close') {
                const code = lastDisconnect?.error?.output?.statusCode;
                if (code === DisconnectReason.loggedOut) {
                    session.status = 'Logged Out ❌ (need re-pair)';
                } else {
                    session.status = 'Disconnected, retrying...';
                }
            }
        });

        res.redirect(`/admin/wa/${waPhone}`);
    } catch (err) {
        res.send(`<h3>❌ Error: ${err.message}</h3><a href="/admin">Back</a>`);
    }
});

// ==========================================
// ADMIN: QR Render Page
// ==========================================
app.get('/admin/wa/:phone', (req, res) => {
    const waPhone = req.params.phone;
    const session = loginPages[waPhone];

    if (!session) {
        return res.send(`<h3>Session not found. <a href="/admin">Back</a></h3>`);
    }

    const qrHtml = session.qr
        ? `<img src="https://api.qrserver.com/v1/create-qr-code/?size=300x300&data=${encodeURIComponent(session.qr)}" 
             style="background:white; padding:10px; border-radius:8px;" />`
        : session.status.includes('Connected')
            ? `<h2 style="color:#28a745;">✅ Account Connected!</h2>`
            : `<p>⏳ Waiting for QR code...</p>`;

    res.send(`
        <!DOCTYPE html>
        <html>
        <head>
            <title>WhatsApp Login - ${waPhone}</title>
            <meta http-equiv="refresh" content="3">
            <style>
                body { font-family:sans-serif; background:#121212; color:white; padding:40px; text-align:center; }
                .card { background:#1e1e1e; padding:30px; border-radius:10px; display:inline-block; min-width:400px; }
                .btn { padding:10px 20px; background:#007bff; color:white; border:none; border-radius:5px; text-decoration:none; display:inline-block; margin-top:20px; }
            </style>
        </head>
        <body>
            <div class="card">
                <h1>📱 Login to +${waPhone}</h1>
                <p><b>Status:</b> ${session.status}</p>
                <div>${qrHtml}</div>
                <p style="color:#aaa; font-size:14px;">
                    WhatsApp → Linked Devices → Link a Device → Scan QR
                </p>
                <a href="/admin" class="btn">⬅ Back to Admin</a>
                <p style="color:#888; font-size:12px; margin-top:20px;">
                    This page auto-refreshes every 3 seconds.
                </p>
            </div>
        </body>
        </html>
    `);
});

app.post('/admin/pay', async (req, res) => {
    const { id, userId, amount } = req.body;
    await db.ref(`withdrawals/${id}`).update({ status: 'Paid' });
    bot.telegram.sendMessage(Number(userId), `🎉 Your *$${Number(amount).toFixed(2)}* payment has been sent to your BEP20 wallet successfully!`, { parse_mode: 'Markdown' });
    res.redirect('/admin');
});

// ==========================================
// HEALTH CHECK (Render needs this)
// ==========================================
app.get('/', (req, res) => {
    res.send('✅ WhatsApp Sell Bot is running!');
});

// ==========================================
// START
// ==========================================
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`🌐 Server running on port ${PORT}`));

bot.launch()
    .then(() => console.log('🤖 Bot started successfully!'))
    .catch(err => console.error('❌ Bot launch failed:', err));

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
