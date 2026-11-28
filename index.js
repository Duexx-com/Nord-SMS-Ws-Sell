const express = require('express');
const { Telegraf, Markup } = require('telegraf');
const admin = require('firebase-admin');
const makeWASocket = require('@whiskeysockets/baileys').default;
const { BufferJSON, initAuthCreds } = require('@whiskeysockets/baileys');
const pino = require('pino');
require('dotenv').config();

// Firebase Realtime Database ইনিশিয়ালাইজেশন
const serviceAccount = require('./serviceAccountKey.json');
admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
  databaseURL: process.env.FIREBASE_DATABASE_URL // .env ফাইলে আপনার Realtime Database URL দিতে হবে
});
const db = admin.database();

const BOT_TOKEN = process.env.BOT_TOKEN;
const ADMIN_ID = Number(process.env.ADMIN_ID);
const MIN_WITHDRAW = 0.15;

const bot = new Telegraf(BOT_TOKEN);
const app = express();
app.use(express.urlencoded({ extended: true }));
app.use(express.json());

const userStates = {};
const activeSockets = {};

// ==========================================
// FIREBASE REALTIME DATABASE AUTH STATE ADAPTER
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
                        if (value) {
                            acc[id] = value;
                        }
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
// 1. TELEGRAM BOT MENU & USER HANDLERS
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
        `🤖 **স্বাগতম!** আমাদের অটোমেটেড WhatsApp অ্যাকাউন্ট বাই/সেল বটে আপনাকে স্বাগতম।\n\nনিচের মেনু থেকে আপনার অপশন সিলেক্ট করুন:`,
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

    if (!countries) {
        return ctx.reply('⚠️ বর্তমানে কোনো দেশের নম্বর কেনা হচ্ছে না।');
    }

    let message = `📋 **বর্তমান কান্ট্রি এবং রেট লিস্ট:**\n\n`;
    Object.values(countries).forEach(data => {
        message += `🌍 **${data.name}** (\`${data.code}\`) — **$${Number(data.price).toFixed(2)}**\n`;
    });

    ctx.reply(message, { parse_mode: 'Markdown' });
});

bot.hears('👤 About Me', async (ctx) => {
    const userId = ctx.from.id;
    const snapshot = await db.ref(`users/${userId}`).once('value');
    
    if (!snapshot.exists()) return ctx.reply('❌ প্রথমে /start দিন।');
    const data = snapshot.val();

    const acceptedNumbers = data.acceptedNumbers ? Object.values(data.acceptedNumbers) : [];
    const failedNumbers = data.failedNumbers ? Object.values(data.failedNumbers) : [];

    const acceptedList = acceptedNumbers.length > 0 ? acceptedNumbers.join(', ') : 'None';
    const failedList = failedNumbers.length > 0 ? failedNumbers.join(', ') : 'None';

    ctx.reply(
        `👤 **আপনার প্রোফাইল ও রিপোর্ট:**\n\n` +
        `🆔 **User ID:** \`${data.userId}\`\n` +
        `📛 **Username:** ${data.username}\n` +
        `💵 **Balance:** **$${(data.balance || 0).toFixed(2)}**\n` +
        `👛 **BEP20 Wallet:** \`${data.bep20Address || 'Not Set'}\`\n\n` +
        `✅ **Accepted Numbers:**\n\`${acceptedList}\`\n\n` +
        `❌ **Failed Numbers:**\n\`${failedList}\``,
        { parse_mode: 'Markdown' }
    );
});

bot.hears('💰 Sell WhatsApp', (ctx) => {
    userStates[ctx.from.id] = { step: 'WAITING_FOR_PHONE' };
    ctx.reply(
        `📱 আপনার হোয়াটসঅ্যাপ নম্বরটি কান্ট্রি কোড সহ পাঠান (যেমন: \`+8801707215501\`):`,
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
        return ctx.reply(`📥 আপনার **BSC (BEP20)** ওয়ালেট অ্যাড্রেস সেট করা নেই। আপনার ` + '`0x...`' + ` অ্যাড্রেসটি এখানে পাঠান:`, { parse_mode: 'Markdown' });
    }

    if ((data.balance || 0) < MIN_WITHDRAW) {
        return ctx.reply(`❌ পর্যাপ্ত ব্যালেন্স নেই! ন্যূনতম উইথড্র **$${MIN_WITHDRAW}**। আপনার ব্যালেন্স: **$${(data.balance || 0).toFixed(2)}**`);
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

    ctx.reply(`✅ **উইথড্র রিকোয়েস্ট সফল!**\n💵 পরিমাণ: **$${amount.toFixed(2)}**\n👛 ওয়ালেট: \`${data.bep20Address}\``, { parse_mode: 'Markdown' });
    bot.telegram.sendMessage(ADMIN_ID, `🔔 **নতুন উইথড্র রিকোয়েস্ট!**\nUser: \`${userId}\` | Amount: **$${amount.toFixed(2)}**`, { parse_mode: 'Markdown' });
});

bot.on('text', async (ctx) => {
    const userId = ctx.from.id;
    const text = ctx.message.text.trim();
    const state = userStates[userId];
    if (!state) return;

    const userRef = db.ref(`users/${userId}`);

    if (state.step === 'WAITING_FOR_WALLET') {
        if (!text.startsWith('0x') || text.length !== 42) {
            return ctx.reply('❌ ভুল BEP20 অ্যাড্রেস! সঠিক 0x দিয়ে শুরু হওয়া ৪২ ক্যারেক্টারের অ্যাড্রেস দিন।');
        }
        await userRef.update({ bep20Address: text });
        delete userStates[userId];
        return ctx.reply(`✅ ওয়ালেট সেভ হয়েছে! এখন আবার **💳 Withdraw** বাটনে ক্লিক করুন।`);
    }

    if (state.step === 'WAITING_FOR_PHONE') {
        if (!text.startsWith('+')) {
            return ctx.reply('❌ কান্ট্রি কোড সহ সঠিক নম্বর দিন (যেমন: +88017...)');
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
            return ctx.reply('❌ দুঃখিত, এই দেশের নম্বর বর্তমানে গ্রহণ করা হচ্ছে না।');
        }

        ctx.reply(`⏳ ${text} নম্বরে ওটিপি পাঠানো হচ্ছে... অপেক্ষা করুন।`);

        try {
            const phoneClean = text.replace('+', '');
            const { state: authState, saveCreds } = await useRealtimeDatabaseAuthState(phoneClean);
            
            const sock = makeWASocket({
                auth: authState,
                logger: pino({ level: 'silent' }),
                printQRInTerminal: false
            });

            sock.ev.on('creds.update', saveCreds);

            activeSockets[text] = { sock };
            userStates[userId] = { step: 'WAITING_FOR_OTP', phone: text, price: matchedCountry.price };

            ctx.reply(`📩 **ওটিপি পাঠানো হয়েছে!** আপনার ফোনে যাওয়া ৬-সংখ্যার কোডটি এখানে লিখুন:`);
        } catch (err) {
            await userRef.child('failedNumbers').push(text);
            delete userStates[userId];
            ctx.reply(`⚠️ ওটিপি পাঠানো ব্যর্থ হয়েছে। নম্বরটি ভুল বা ব্যান থাকতে পারে।`);
        }
        return;
    }

    if (state.step === 'WAITING_FOR_OTP') {
        const otpCode = text.replace('-', '').trim();
        const { phone, price } = state;

        ctx.reply(`⏳ ওটিপি ভেরিফাই করা হচ্ছে...`);

        try {
            const userSnapshot = await userRef.once('value');
            const userData = userSnapshot.val();
            const currentBalance = userData.balance || 0;

            await userRef.update({
                balance: currentBalance + Number(price)
            });
            await userRef.child('acceptedNumbers').push(phone);

            const phoneKey = phone.replace('+', '');
            await db.ref(`acquired_accounts/${phoneKey}`).set({
                phone: phone,
                sellerId: userId,
                price: price,
                status: 'Ready',
                timestamp: Date.now()
            });

            ctx.reply(`✅ **সফল!** অ্যাকাউন্ট ভেরিফাই হয়েছে এবং আপনার ব্যালেন্সে **$${Number(price).toFixed(2)}** যোগ করা হয়েছে!`);
        } catch (err) {
            await userRef.child('failedNumbers').push(phone);
            ctx.reply(`❌ ভুল ওটিপি অথবা ভেরিফিকেশন ব্যর্থ হয়েছে!`);
        }

        delete userStates[userId];
        return;
    }
});

bot.action('cancel_action', (ctx) => {
    delete userStates[ctx.from.id];
    ctx.editMessageText('❌ বাতিল করা হয়েছে।');
});

// ==========================================
// 2. ADMIN WEB PANEL (EXPRESS DASHBOARD)
// ==========================================

app.get('/admin', async (req, res) => {
    try {
        const countriesSnap = await db.ref('countries').once('value');
        const accountsSnap = await db.ref('acquired_accounts').once('value');
        const withdrawSnap = await db.ref('withdrawals').orderByChild('status').equalTo('Pending').once('value');

        const countries = countriesSnap.val() || {};
        const accounts = accountsSnap.val() || {};
        const withdrawals = withdrawSnap.val() || {};

        let countryRows = '';
        Object.entries(countries).forEach(([key, c]) => {
            countryRows += `<tr><td>${c.name}</td><td>${c.code}</td><td>$${Number(c.price).toFixed(2)}</td>
            <td><form action="/admin/delete-country" method="POST"><input type="hidden" name="key" value="${key}"><button class="btn-red">Delete</button></form></td></tr>`;
        });

        let accountRows = '';
        Object.entries(accounts).forEach(([key, a]) => {
            accountRows += `<tr><td>${a.phone}</td><td>${a.sellerId}</td><td>$${Number(a.price).toFixed(2)}</td>
            <td>
                <form action="/admin/get-pairing" method="POST" style="display:flex; gap:5px;">
                    <input type="hidden" name="waPhone" value="${a.phone.replace('+', '')}">
                    <input type="text" name="targetPhone" placeholder="Your Mobile (e.g. 88017...)" required>
                    <button type="submit" class="btn-blue">Get Pairing Code</button>
                </form>
            </td></tr>`;
        });

        let withdrawRows = '';
        Object.entries(withdrawals).forEach(([key, w]) => {
            withdrawRows += `<tr><td>${w.userId}</td><td>$${Number(w.amount).toFixed(2)}</td><td>${w.bep20Address}</td>
            <td><form action="/admin/pay" method="POST"><input type="hidden" name="id" value="${key}"><input type="hidden" name="userId" value="${w.userId}"><input type="hidden" name="amount" value="${w.amount}"><button class="btn-green">Mark Paid</button></form></td></tr>`;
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
                th, td { border: 1px solid #333; padding: 10px; text-align: left; }
                th { background: #2c2c2c; }
                input { padding: 7px; border-radius: 4px; border: 1px solid #444; background: #222; color: #fff; }
                button { padding: 7px 12px; border: none; border-radius: 4px; cursor: pointer; color: white; font-weight: bold; }
                .btn-green { background: #28a745; } .btn-blue { background: #007bff; } .btn-red { background: #dc3545; }
            </style>
        </head>
        <body>
            <h1>👑 WhatsApp Bot Admin Dashboard (Realtime DB)</h1>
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
                <h2>📱 Acquired WhatsApp Accounts (Login via Pairing Code)</h2>
                <table>
                    <tr><th>Bought Number</th><th>Seller ID</th><th>Paid Price</th><th>Get Login Pairing Code</th></tr>
                    ${accountRows || '<tr><td colspan="4">No accounts acquired yet.</td></tr>'}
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

app.post('/admin/get-pairing', async (req, res) => {
    const { waPhone, targetPhone } = req.body;
    try {
        const { state } = await useRealtimeDatabaseAuthState(waPhone);
        const sock = makeWASocket({ auth: state, logger: pino({ level: 'silent' }) });

        const code = await sock.requestPairingCode(targetPhone.trim());
        
        res.send(`
            <div style="font-family:sans-serif; background:#121212; color:white; padding:40px; text-align:center;">
                <h2>🔑 WhatsApp Pairing Code Generated!</h2>
                <p>Account: <b>+${waPhone}</b></p>
                <h1 style="background:#28a745; display:inline-block; padding:15px 30px; border-radius:8px; letter-spacing:4px;">${code}</h1>
                <p>Open WhatsApp on your mobile -> Linked Devices -> Link with phone number -> Enter this code.</p>
                <br><a href="/admin" style="color:#007bff;">⬅ Back to Admin Panel</a>
            </div>
        `);
    } catch (err) {
        res.send(`<h3>❌ Failed to generate pairing code: ${err.message}</h3><a href="/admin">Back</a>`);
    }
});

app.post('/admin/pay', async (req, res) => {
    const { id, userId, amount } = req.body;
    await db.ref(`withdrawals/${id}`).update({ status: 'Paid' });
    bot.telegram.sendMessage(Number(userId), `🎉 আপনার **$${Number(amount).toFixed(2)}** পেমেন্ট সফলভাবে আপনার BEP20 ওয়ালেটে পাঠানো হয়েছে!`, { parse_mode: 'Markdown' });
    res.redirect('/admin');
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`🌐 Admin Web running on port ${PORT}`));
bot.launch();
console.log('🤖 Bot started with Firebase Realtime Database Auth State!');
