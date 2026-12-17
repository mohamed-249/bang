
require("dotenv").config();

const express = require("express");
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason
} = require("@whiskeysockets/baileys");

const { Markup, Telegraf } = require("telegraf");
const { randomInt } = require("node:crypto");
const P = require("pino");

const app = express();

const TOKEN = process.env.TELEGRAM_TOKEN;
const ADMIN = String(process.env.ADMIN_ID || "");
const PORT = process.env.PORT || 3000;
const WEBHOOK_PATH = "/telegram-webhook";
const DOMAIN = (
  process.env.RENDER_EXTERNAL_URL ||
  process.env.PUBLIC_URL ||
  ""
).replace(/\/$/, "");

if (!TOKEN || !ADMIN || !DOMAIN) {
  throw new Error(
    "Missing TELEGRAM_TOKEN, ADMIN_ID or PUBLIC_URL"
  );
}

const bot = new Telegraf(TOKEN);
const MAIN_MENU = Markup.keyboard([
  ["🔗 ربط واتساب", "📊 حالة الاتصال"],
  ["📨 إرسال رسالة", "ℹ️ المساعدة"],
  ["❌ إلغاء"]
]).resize().persistent();

bot.catch((error, ctx) => {
  console.error(
    "Telegram update error:",
    error?.stack || error,
    "Update:",
    ctx?.update?.update_id || "unknown"
  );
});

let sock = null;
let connected = false;
let reconnectTimer = null;
let starting = false;
let generation = 0;
let pendingPairingRequest = null;
let pairingInProgress = false;
let awaitingPairingPhone = false;
let pairingSocketReady = false;
let pendingSend = null;

// =================================
// SECURITY
// =================================

function isAdmin(ctx) {
  return String(ctx.from?.id) === ADMIN;
}

// =================================
// TELEGRAM NOTIFICATIONS
// =================================

async function notify(message) {
  try {
    await bot.telegram.sendMessage(ADMIN, message, MAIN_MENU);
  } catch (error) {
    console.error("Telegram Error:", error.message);
  }
}

function replyWithMenu(ctx, message) {
  return ctx.reply(message, MAIN_MENU);
}

// =================================
// MESSAGE EXTRACTION
// =================================

function getMessageText(message) {
  const msg = message.message || {};

  return (
    msg.conversation ||
    msg.extendedTextMessage?.text ||
    msg.imageMessage?.caption ||
    msg.videoMessage?.caption ||
    msg.documentMessage?.caption ||
    "[Media or unsupported message]"
  );
}

// =================================
// TELEGRAM COMMANDS
// =================================

bot.start(async (ctx) => {
  if (!isAdmin(ctx)) return;

  awaitingPairingPhone = false;
  pendingSend = null;
  await replyWithMenu(
    ctx,
    "🤖 أهلاً بك في بوت بانغ!\n\n" +
    "استخدم الأزرار للتحكم بواتساب."
  );
});

async function showHelp(ctx) {
  if (!isAdmin(ctx)) return;

  await replyWithMenu(
    ctx,
    "🤖 المساعدة\n\n" +
    "🔗 ربط واتساب: أرسل رقم الهاتف مع مفتاح الدولة، ثم أدخل كود الربط في واتساب.\n" +
    "📊 حالة الاتصال: تعرض حالة واتساب.\n" +
    "📨 إرسال رسالة: أدخل الرقم ثم نص الرسالة.\n\n" +
    "يمكنك أيضًا استخدام /qr لبدء الربط."
  );
}

bot.help(showHelp);

async function showStatus(ctx) {
  if (!isAdmin(ctx)) return;

  await replyWithMenu(
    ctx,
    "📊 حالة الاتصال\n\n" +
    "تيليجرام: 🟢 متصل\n" +
    "واتساب: " +
    (connected ? "🟢 متصل" : "🔴 غير متصل")
  );
}

bot.command("status", showStatus);
bot.hears("📊 حالة الاتصال", showStatus);

async function promptForPairingPhone(ctx) {
  if (!isAdmin(ctx)) return;

  pendingSend = null;
  if (connected) {
    return replyWithMenu(ctx, "✅ واتساب متصل بالفعل.");
  }

  if (pairingInProgress || pendingPairingRequest || awaitingPairingPhone) {
    return replyWithMenu(ctx, "⏳ يوجد طلب ربط قيد التنفيذ بالفعل.");
  }

  awaitingPairingPhone = true;
  await replyWithMenu(
    ctx,
    "📱 أرسل رقم واتساب المراد ربطه مع مفتاح الدولة، أرقام فقط.\n" +
    "مثال: 201234567890"
  );
}

bot.command("qr", promptForPairingPhone);
bot.hears("🔗 ربط واتساب", promptForPairingPhone);

async function promptToSendMessage(ctx) {
  if (!isAdmin(ctx)) return;
  awaitingPairingPhone = false;
  if (!connected || !sock) {
    return replyWithMenu(ctx, "🔴 واتساب غير متصل حاليًا.");
  }

  pendingSend = { step: "phone" };
  await replyWithMenu(
    ctx,
    "📱 أرسل رقم المستلم مع مفتاح الدولة، أرقام فقط."
  );
}

bot.hears("📨 إرسال رسالة", promptToSendMessage);

bot.hears("ℹ️ المساعدة", async (ctx) => {
  if (!isAdmin(ctx)) return;
  await showHelp(ctx);
});

async function handlePairingPhone(ctx, input) {
  const phoneNumber = input.trim().replace(/\D/g, "");
  if (!/^\d{8,15}$/.test(phoneNumber)) {
    await replyWithMenu(
      ctx,
      "❌ الرقم غير صحيح. أرسل 8 إلى 15 رقمًا مع مفتاح الدولة."
    );
    return;
  }

  pendingPairingRequest = {
    chatId: ctx.chat.id,
    phoneNumber,
    pairingCode: String(randomInt(0, 100000000)).padStart(8, "0")
  };
  awaitingPairingPhone = false;

  try {
    await replyWithMenu(
      ctx,
      "⏳ استلمت الرقم. جاري طلب كود الربط، وسأرسله هنا فور جاهزيته.\n" +
      "في واتساب اختر: الأجهزة المرتبطة > ربط باستخدام رقم الهاتف."
    );
  } catch (error) {
    console.error("Pairing Acknowledgement Error:", error.stack || error);
  }

  if (sock && pairingSocketReady) {
    void processPairingRequest(sock);
  } else if (!starting) {
    connectWhatsApp().catch(console.error);
  }
}

async function handleText(ctx) {
  if (!isAdmin(ctx)) return;
  const text = ctx.message.text.trim();

  if (text === "إلغاء" || text === "❌ إلغاء") {
    awaitingPairingPhone = false;
    pendingSend = null;
    return replyWithMenu(ctx, "✅ تم إلغاء العملية.");
  }

  if (awaitingPairingPhone) {
    return handlePairingPhone(ctx, text);
  }

  if (pendingSend) {
    if (pendingSend.step === "phone") {
      const phoneNumber = text.replace(/\D/g, "");
      if (!/^\d{8,15}$/.test(phoneNumber)) {
        return replyWithMenu(ctx, "❌ الرقم غير صحيح. أعد إرسال الرقم مع مفتاح الدولة.");
      }

      pendingSend = { step: "message", phoneNumber };
      return replyWithMenu(ctx, "✉️ أرسل نص الرسالة الآن.");
    }

    const request = pendingSend;
    pendingSend = null;
    try {
      await sock.sendMessage(
        request.phoneNumber + "@s.whatsapp.net",
        { text }
      );
      return replyWithMenu(ctx, "✅ تم إرسال الرسالة.");
    } catch (error) {
      console.error("Send Error:", error);
      return replyWithMenu(ctx, "❌ تعذر إرسال الرسالة.");
    }
  }

  return replyWithMenu(ctx, "اختر أمرًا من الأزرار الموجودة أسفل المحادثة.");
}

bot.command("send", async (ctx) => {
  if (!isAdmin(ctx)) return;

  if (!connected || !sock) {
    return replyWithMenu(ctx, "🔴 واتساب غير متصل حاليًا.");
  }

  const input = ctx.message.text
    .replace(/^\/send(@\w+)?\s*/i, "");

  const parts = input.split("|");

  if (parts.length < 2) {
    return replyWithMenu(
      ctx,
      "طريقة الاستخدام:\n/send 201XXXXXXXXX | نص الرسالة"
    );
  }

  const number = parts[0].trim().replace(/\D/g, "");
  const message = parts.slice(1).join("|").trim();

  if (!/^\d{8,15}$/.test(number) || !message) {
    return replyWithMenu(ctx, "❌ الرقم أو نص الرسالة غير صحيح.");
  }

  try {
    await sock.sendMessage(
      number + "@s.whatsapp.net",
      { text: message }
    );

    await replyWithMenu(ctx, "✅ تم إرسال الرسالة.");

  } catch (error) {
    console.error("Send Error:", error);
    await replyWithMenu(ctx, "❌ تعذر إرسال الرسالة.");
  }
});

bot.on("text", handleText);

async function processPairingRequest(targetSock) {
  if (!pendingPairingRequest || pairingInProgress) return;

  const request = pendingPairingRequest;
  pendingPairingRequest = null;
  pairingInProgress = true;

  let code;
  try {
    code = await targetSock.requestPairingCode(
      request.phoneNumber,
      request.pairingCode
    );
  } catch (error) {
    console.error("Pairing Code Error:", error.stack || error);

    try {
      await bot.telegram.sendMessage(
        request.chatId,
        "❌ تعذر طلب كود الربط: " +
        String(error.message || error),
        MAIN_MENU
      );
    } catch (telegramError) {
      console.error("Pairing Error Notification Failed:", telegramError);
    }
    pairingInProgress = false;
    return;
  }

  try {
    await bot.telegram.sendMessage(
      request.chatId,
      "🔐 كود ربط واتساب:\n\n" +
      code +
      "\n\nأدخله في واتساب ضمن خيار «ربط باستخدام رقم الهاتف».",
      MAIN_MENU
    );
  } catch (error) {
    console.error("Pairing Code Delivery Error:", error.stack || error);
  } finally {
    pairingInProgress = false;
  }
}

// =================================
// WHATSAPP CONNECTION
// =================================

async function connectWhatsApp() {
  if (starting) return;

  starting = true;
  const myGeneration = ++generation;

  try {
    const { state, saveCreds } =
      await useMultiFileAuthState("./auth_info");

    const newSock = makeWASocket({
      auth: state,
      logger: P({ level: "silent" }),
      browser: ["Bang Bot", "Chrome", "1.0.0"],
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
      qrTimeout: 60000
    });

    sock = newSock;
    pairingSocketReady = false;

    newSock.ev.on("creds.update", saveCreds);

    newSock.ev.on("connection.update", async (update) => {
      if (myGeneration !== generation) return;

      const { connection, qr, lastDisconnect } = update;

      if (qr) {
        pairingSocketReady = true;
        if (pendingPairingRequest) {
          void processPairingRequest(newSock);
        }
      }

      // CONNECTED

      if (connection === "open") {
        connected = true;
        starting = false;

        await notify(
          "🟢 تم ربط واتساب بنجاح!"
        );
      }

      // DISCONNECTED

      if (connection === "close") {
        connected = false;
        sock = null;
        pairingSocketReady = false;

        const error = lastDisconnect?.error;
        const code = error?.output?.statusCode;
        const reason = error?.message || "Unknown";

        console.log("\n========== DISCONNECTED ==========");
        console.log("Status Code:", code);
        console.log("Reason:", reason);
        console.log("Error:", error);
        console.log("==================================\n");

        await notify(
          "🔴 انقطع اتصال واتساب\n\n" +
          "رمز الحالة: " + (code || "غير معروف") + "\n" +
          "السبب: " + reason
        );

        starting = false;

        if (code === DisconnectReason.loggedOut) {
          await notify(
            "⚠️ تم تسجيل الخروج من واتساب.\n" +
            "يلزم بدء الربط من جديد."
          );

          return;
        }

        if (!reconnectTimer) {
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;

            if (myGeneration === generation) {
              connectWhatsApp().catch(console.error);
            }
          }, 10000);
        }
      }
    });

    // INCOMING MESSAGES

    newSock.ev.on("messages.upsert", async ({ messages, type }) => {
      if (type !== "notify") return;
      if (myGeneration !== generation) return;

      for (const msg of messages) {
        if (!msg.message || msg.key.fromMe) continue;

        const jid = msg.key.remoteJid;

        if (!jid || jid === "status@broadcast") continue;

        const text = getMessageText(msg);

        await notify(
          "📩 رسالة واتساب جديدة\n\n" +
          "من: " + jid + "\n\n" +
          "الرسالة:\n" + text
        );
      }
    });

  } catch (error) {
    starting = false;

    console.error("WhatsApp Startup Error:", error);

    await notify(
      "❌ تعذر بدء اتصال واتساب\n\n" +
      (error.message || "خطأ غير معروف")
    );

    if (!reconnectTimer) {
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connectWhatsApp().catch(console.error);
      }, 15000);
    }
  }
}

// =================================
// HTTP SERVER
// =================================

app.get("/", (req, res) => {
  res.status(200).send("Bang Bot is running 🤖");
});

app.get("/health", (req, res) => {
  res.json({
    telegram: "online",
    whatsapp: connected ? "connected" : "disconnected",
    uptime: process.uptime()
  });
});

app.use(express.json({ limit: "1mb" }));

const telegramWebhook = bot.webhookCallback(WEBHOOK_PATH);

app.use(telegramWebhook);

// =================================
// START
// =================================

async function main() {
  app.listen(PORT, async () => {
    console.log("HTTP Server Started");

    try {
      await bot.telegram.setWebhook(
        DOMAIN + WEBHOOK_PATH
      );

      console.log("Telegram Webhook Activated");
    } catch (error) {
      console.error("Telegram Webhook Setup Error:", error);
    }

    await notify("🤖 تم تشغيل البوت بنجاح.");
    await connectWhatsApp();
  });
}

main().catch(console.error);

function stopServer(signal) {
  console.log(`Received ${signal}, shutting down.`);
  process.exit(0);
}

process.once("SIGINT", () => stopServer("SIGINT"));
process.once("SIGTERM", () => stopServer("SIGTERM"));
