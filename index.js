
require("dotenv").config();

const express = require("express");
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason
} = require("@whiskeysockets/baileys");

const { Telegraf } = require("telegraf");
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
    await bot.telegram.sendMessage(ADMIN, message);
  } catch (error) {
    console.error("Telegram Error:", error.message);
  }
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

  await ctx.reply(
    "🤖 Welcome to Bang Bot!\n\n" +
    "WhatsApp Control Panel\n\n" +
    "/status - Connection status\n" +
    "/qr <phone> - Get 8-digit WhatsApp pairing code\n" +
    "/send - Send WhatsApp message\n" +
    "/help - Commands"
  );
});

bot.help(async (ctx) => {
  if (!isAdmin(ctx)) return;

  await ctx.reply(
    "🤖 Bang Bot Commands\n\n" +
    "/status\n" +
    "/qr 201234567890 (رقم واتساب مع مفتاح الدولة)\n" +
    "/send 201XXXXXXXXX | Hello"
  );
});

bot.command("status", async (ctx) => {
  if (!isAdmin(ctx)) return;

  await ctx.reply(
    "🤖 Bang Bot Status\n\n" +
    "Telegram: 🟢 Online\n" +
    "WhatsApp: " +
    (connected ? "🟢 Connected" : "🔴 Disconnected")
  );
});

bot.command("qr", async (ctx) => {
  if (!isAdmin(ctx)) return;

  if (connected) {
    return ctx.reply("✅ WhatsApp is already connected.");
  }

  if (pairingInProgress || pendingPairingRequest) {
    return ctx.reply("⏳ A pairing-code request is already in progress.");
  }

  const phoneNumber = ctx.message.text
    .replace(/^\/qr(@\w+)?\s*/i, "")
    .trim()
    .replace(/\D/g, "");

  if (!/^\d{8,15}$/.test(phoneNumber)) {
    return ctx.reply(
      "أرسل رقم واتساب مع مفتاح الدولة، أرقام فقط.\n" +
      "مثال: /qr 201234567890"
    );
  }

  pendingPairingRequest = {
    chatId: ctx.chat.id,
    phoneNumber,
    pairingCode: String(randomInt(0, 100000000)).padStart(8, "0")
  };

  try {
    await ctx.reply(
      "⏳ جاري طلب كود الربط لرقم واتساب. سأرسله هنا فور جاهزيته.\n" +
      "في واتساب اختر الأجهزة المرتبطة > ربط باستخدام رقم الهاتف."
    );
  } catch (error) {
    console.error("Pairing Acknowledgement Error:", error.stack || error);
  }

  if (sock) {
    void processPairingRequest(sock);
  } else if (!starting) {
    connectWhatsApp().catch(console.error);
  }
});

bot.command("send", async (ctx) => {
  if (!isAdmin(ctx)) return;

  if (!connected || !sock) {
    return ctx.reply("🔴 WhatsApp is disconnected.");
  }

  const input = ctx.message.text
    .replace(/^\/send(@\w+)?\s*/i, "");

  const parts = input.split("|");

  if (parts.length < 2) {
    return ctx.reply(
      "Usage:\n/send 201XXXXXXXXX | Hello"
    );
  }

  const number = parts[0].trim().replace(/\D/g, "");
  const message = parts.slice(1).join("|").trim();

  if (!/^\d{8,15}$/.test(number) || !message) {
    return ctx.reply("❌ Invalid number or message.");
  }

  try {
    await sock.sendMessage(
      number + "@s.whatsapp.net",
      { text: message }
    );

    await ctx.reply("✅ Message sent successfully.");

  } catch (error) {
    console.error("Send Error:", error);
    await ctx.reply("❌ Failed to send message.");
  }
});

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
        String(error.message || error)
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
      "\n\nأدخله في واتساب ضمن خيار «ربط باستخدام رقم الهاتف»."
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

    newSock.ev.on("creds.update", saveCreds);

    newSock.ev.on("connection.update", async (update) => {
      if (myGeneration !== generation) return;

      const { connection, lastDisconnect } = update;

      // CONNECTED

      if (connection === "open") {
        connected = true;
        starting = false;

        await notify(
          "🟢 WhatsApp Connected Successfully!"
        );
      }

      // DISCONNECTED

      if (connection === "close") {
        connected = false;
        sock = null;

        const error = lastDisconnect?.error;
        const code = error?.output?.statusCode;
        const reason = error?.message || "Unknown";

        console.log("\n========== DISCONNECTED ==========");
        console.log("Status Code:", code);
        console.log("Reason:", reason);
        console.log("Error:", error);
        console.log("==================================\n");

        await notify(
          "🔴 WhatsApp Disconnected\n\n" +
          "Code: " + (code || "Unknown") + "\n" +
          "Reason: " + reason
        );

        starting = false;

        if (code === DisconnectReason.loggedOut) {
          await notify(
            "⚠️ WhatsApp session logged out.\n" +
            "A new pairing is required."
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
          "📩 New WhatsApp Message\n\n" +
          "From: " + jid + "\n\n" +
          "Message:\n" + text
        );
      }
    });

    void processPairingRequest(newSock);

  } catch (error) {
    starting = false;

    console.error("WhatsApp Startup Error:", error);

    await notify(
      "❌ WhatsApp Startup Error\n\n" +
      (error.message || "Unknown error")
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

    await notify("🤖 Bang Bot Server Started");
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
