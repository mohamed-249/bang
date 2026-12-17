
require("dotenv").config();

const express = require("express");
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason
} = require("@whiskeysockets/baileys");

const { Telegraf } = require("telegraf");
const QRCode = require("qrcode");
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
let latestQR = null;
let reconnectTimer = null;
let starting = false;
let generation = 0;
let lastQR = null;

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

function isRetryableTelegramError(error) {
  const code = error?.code || error?.cause?.code;
  return (
    ["ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "ECONNREFUSED", "ENOTFOUND"].includes(code) ||
    /socket hang up|network error|timed out/i.test(error?.message || "")
  );
}

async function sendQrPhoto(chatId, image, options) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      return await bot.telegram.sendPhoto(
        chatId,
        { source: image },
        options
      );
    } catch (error) {
      if (attempt === 3 || !isRetryableTelegramError(error)) {
        throw error;
      }

      console.error(
        `Telegram QR photo send failed (attempt ${attempt}); retrying:`,
        error.message
      );
      await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
    }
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
    "/qr - Show pairing QR\n" +
    "/send - Send WhatsApp message\n" +
    "/help - Commands"
  );
});

bot.help(async (ctx) => {
  if (!isAdmin(ctx)) return;

  await ctx.reply(
    "🤖 Bang Bot Commands\n\n" +
    "/status\n" +
    "/qr\n" +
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

  if (!latestQR) {
    return ctx.reply(
      "⏳ QR is not available yet.\nCheck Render Logs."
    );
  }

  try {
    const image = await QRCode.toBuffer(latestQR);

    await sendQrPhoto(
      ctx.chat.id,
      image,
      {
        caption:
          "📲 Scan using WhatsApp > Linked Devices."
      }
    );
  } catch (error) {
  console.error("QR ERROR DETAILS:", error.stack || error);

  await ctx.reply(
    "❌ QR Error\n\n" +
    String(error.message || error)
  );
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

      const {
        connection,
        qr,
        lastDisconnect
      } = update;

      // QR CODE



      
      if (qr && qr !== lastQR) {
  latestQR = qr;
  lastQR = qr;

  console.log("New WhatsApp QR generated");

  try {
    const image = await QRCode.toBuffer(qr);

    await sendQrPhoto(
      ADMIN,
      image,
      {
        caption:
          "📲 Bang Bot - WhatsApp Pairing\n\n" +
          "افتح واتساب > الأجهزة المرتبطة > ربط جهاز\n" +
          "امسح رمز QR الآن."
      }
    );

    console.log("QR sent to Telegram");

  } catch (error) {
    console.error("QR Send Error:", error);
  }
      }

      // CONNECTED

      if (connection === "open") {
  connected = true;
  latestQR = null;
  lastQR = null;
  starting = false;

  await notify(
    "🟢 WhatsApp Connected Successfully!"
  );
      }

      // DISCONNECTED

      if (connection === "close") {
        connected = false;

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
          latestQR = null;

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
