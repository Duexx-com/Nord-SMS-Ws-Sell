import os
import re
import asyncio
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

# Bot Imports
from telegram import Update, InlineKeyboardButton, InlineKeyboardMarkup
from telegram.ext import Application, CommandHandler, CallbackQueryHandler, MessageHandler, filters, ContextTypes, ConversationHandler

# Telethon Imports
from telethon import TelegramClient, events
from telethon.sessions import StringSession

# ==========================================
# ENVIRONMENT VARIABLES (Render এ সেট করবেন)
# ==========================================
BOT_TOKEN = os.environ.get('BOT_TOKEN', 'YOUR_BOT_TOKEN_HERE')
API_ID = int(os.environ.get('API_ID', 0))
API_HASH = os.environ.get('API_HASH', '')
SESSION_STR = os.environ.get('TG_SESSION_STRING', '')
ADMIN_GROUP_ID = int(os.environ.get('ADMIN_GROUP_ID', 0))
YOUR_PERSONAL_ID = int(os.environ.get('YOUR_PERSONAL_ID', 0))
MENU_BOT = os.environ.get('MENU_BOT', 'YourMenuBot')
TARGET_BOT = os.environ.get('TARGET_BOT', 'YourTargetBot')

# ==========================================
# ১. ডামি Web সার্ভার (Render-এর জন্য)
# ==========================================
class DummyServer(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"Combined Bot is running!")

    def do_HEAD(self):
        self.send_response(200)
        self.end_headers()

def run_dummy_server():
    port = int(os.environ.get("PORT", 8080))
    server = HTTPServer(("0.0.0.0", port), DummyServer)
    server.serve_forever()

# ==========================================
# ২. টেলিগ্রাম মেনু বট
# ==========================================
ASK_AMOUNT, ASK_CONFIRM = range(2)

async def start(update: Update, context: ContextTypes.DEFAULT_TYPE):
    keyboard = [
        [InlineKeyboardButton("🛒 Sell WhatsApp", callback_data='sell_whatsapp')],
        [InlineKeyboardButton("💰 Withdraw", callback_data='withdraw')]
    ]
    await update.message.reply_text("👋 Welcome! Please choose an option:", reply_markup=InlineKeyboardMarkup(keyboard))

async def withdraw_start(update: Update, context: ContextTypes.DEFAULT_TYPE):
    query = update.callback_query
    await query.answer()
    await query.edit_message_text("💸 **Withdraw USDT (BEP20)**\n─────────────────\n💵 **Please enter the amount:**")
    return ASK_AMOUNT 

async def get_amount(update: Update, context: ContextTypes.DEFAULT_TYPE):
    user_amount = update.message.text
    context.user_data['withdraw_amount'] = user_amount 
    keyboard = [[InlineKeyboardButton("✅ CONFIRM", callback_data='confirm_wd')]]
    await update.message.reply_text(f"You requested: **${user_amount}**\nClick CONFIRM.", reply_markup=InlineKeyboardMarkup(keyboard), parse_mode='Markdown')
    return ASK_CONFIRM

async def confirm_withdraw(update: Update, context: ContextTypes.DEFAULT_TYPE):
    query = update.callback_query
    await query.answer()
    amount = context.user_data.get('withdraw_amount', '0')
    await query.edit_message_text(text=f"✅ Request for **${amount}** submitted!", parse_mode='Markdown')
    await context.bot.send_message(chat_id=query.from_user.id, text=f"Withdraw {amount}")
    return ConversationHandler.END 

async def sell_whatsapp_click(update: Update, context: ContextTypes.DEFAULT_TYPE):
    query = update.callback_query
    await query.answer()
    await query.edit_message_text("Processing...")
    await context.bot.send_message(chat_id=query.from_user.id, text="Sell WhatsApp")

async def send_group_withdraw(update: Update, context: ContextTypes.DEFAULT_TYPE):
    text_parts = update.message.text.split(' ', 1)
    if len(text_parts) > 1:
        request_details = text_parts[1]
        keyboard = [[InlineKeyboardButton("✅ Accept", callback_data='accept_wd'), InlineKeyboardButton("❌ Reject", callback_data='reject_wd')]]
        await context.bot.send_message(chat_id=ADMIN_GROUP_ID, text=f"🔔 **New Withdraw Request**\n\n{request_details}", reply_markup=InlineKeyboardMarkup(keyboard), parse_mode='Markdown')

async def admin_group_click(update: Update, context: ContextTypes.DEFAULT_TYPE):
    query = update.callback_query
    await query.answer()
    if query.data == 'accept_wd':
        await query.edit_message_text(text=f"{query.message.text}\n\n✅ **ACCEPTED**")
        await context.bot.send_message(chat_id=YOUR_PERSONAL_ID, text="Approve Withdraw")
    elif query.data == 'reject_wd':
        await query.edit_message_text(text=f"{query.message.text}\n\n❌ **REJECTED**")
        await context.bot.send_message(chat_id=YOUR_PERSONAL_ID, text="Reject Withdraw")

async def receive_userbot_reply(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if update.message.text.startswith("🤖 [Bot 2 Reply]:"):
        reply_text = update.message.text.replace('🤖 [Bot 2 Reply]:', '').strip()
        await update.message.reply_text(f"✅ Response from Bot 2:\n\n{reply_text}")

def run_telegram_bot():
    # ⚠️ মেইন থ্রেডে ইভেন্ট লুপ তৈরি করা (Python 3.14 ফিক্স)
    try:
        loop = asyncio.get_event_loop()
    except RuntimeError:
        loop = asyncio.new_event_loop()
        asyncio.set_event_loop(loop)

    app = Application.builder().token(BOT_TOKEN).build()
    withdraw_conv = ConversationHandler(
        entry_points=[CallbackQueryHandler(withdraw_start, pattern='^withdraw$')],
        states={
            ASK_AMOUNT: [MessageHandler(filters.TEXT & ~filters.COMMAND, get_amount)],
            ASK_CONFIRM: [CallbackQueryHandler(confirm_withdraw, pattern='^confirm_wd$')],
        },
        fallbacks=[],
    )
    app.add_handler(CommandHandler("start", start)) 
    app.add_handler(withdraw_conv) 
    app.add_handler(CallbackQueryHandler(sell_whatsapp_click, pattern='^sell_whatsapp$'))
    app.add_handler(CommandHandler("send_group_withdraw", send_group_withdraw))
    app.add_handler(CallbackQueryHandler(admin_group_click, pattern='^(accept_wd|reject_wd)$'))
    app.add_handler(MessageHandler(filters.TEXT & ~filters.COMMAND, receive_userbot_reply))
    
    print("Menu Bot Started!")
    app.run_polling()

# ==========================================
# ৩. ইউজারবট (Telethon) - Python 3.14 Fix
# ==========================================
def run_userbot():
    # নতুন থ্রেডে ইভেন্ট লুপ তৈরি করা
    loop = asyncio.new_event_loop()
    asyncio.set_event_loop(loop)

    client = TelegramClient(StringSession(SESSION_STR), API_ID, API_HASH)

    @client.on(events.NewMessage(from_users=MENU_BOT))
    async def send_to_target_bot(event):
        if event.message.text:
            try:
                await client.send_message(TARGET_BOT, event.message.text)
                print(f"Sent to 2nd Bot: {event.message.text}")
            except Exception as e:
                print(f"Error sending: {e}")

    @client.on(events.NewMessage(from_users=TARGET_BOT))
    async def send_reply_to_menu_bot(event):
        reply_text = event.message.text
        if not reply_text: return
        ignore_keywords = ["📤 Withdraw", "⚡ Price", "BSC BEP20 address", "/addwallet"]
        for keyword in ignore_keywords:
            if keyword in reply_text: return 
        if re.search(r"0x[a-fA-F0-9]{40}", reply_text) or re.search(r"T[a-zA-Z0-9]{33}", reply_text):
            return
        if "Withdraw" in reply_text or "withdraw" in reply_text:
            try:
                await client.send_message(MENU_BOT, f"/send_group_withdraw {reply_text}")
            except Exception as e:
                print(f"Error to group: {e}")
            return
        try:
            await client.send_message(MENU_BOT, f"🤖 [Bot 2 Reply]: {reply_text}")
        except Exception as e:
            print(f"Error forwarding: {e}")

    print("Userbot Started!")
    client.start()
    client.run_until_disconnected()

# ==========================================
# ৪. মেইন ফাংশন
# ==========================================
if __name__ == '__main__':
    threading.Thread(target=run_dummy_server, daemon=True).start()
    threading.Thread(target=run_userbot, daemon=True).start()
    run_telegram_bot()
