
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
app.use(express.json());

const TOKEN = process.env.TELEGRAM_TOKEN;
const ADMIN = String(process.env.ADMIN_ID || "");
const PORT = process.env.PORT || 3000;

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

let sock = null;
let connected = false;
let latestQR = null;
let reconnectTimer = null;
let startingWhatsApp = false;

// Security

function isAdmin(ctx) {
  return String(ctx.from?.id) === ADMIN;
}

// Telegram notifications

async function notify(message) {
  try {
    await bot.telegram.sendMessage(ADMIN, message);
  } catch (error) {
    console.error("Telegram notification failed:", error.message);
  }
}

// Extract WhatsApp text

function getMessageText(message) {
  const msg = message.message || {};

  return (
    msg.conversation ||
    msg.extendedTextMessage?.text ||
    msg.imageMessage?.caption ||
    msg.videoMessage?.caption ||
    msg.documentMessage?.caption ||
    msg.buttonsResponseMessage?.selectedDisplayText ||
    msg.listResponseMessage?.title ||
    "[Media or unsupported message]"
  );
}

// Telegram commands

bot.start(async (ctx) => {
  if (!isAdmin(ctx)) return;

  await ctx.reply(
    "🤖 Welcome to Bang Bot!\n\n" +
    "📡 WhatsApp Control Panel\n\n" +
    "/status - Connection status\n" +
    "/qr - Show WhatsApp QR\n" +
    "/send - Send WhatsApp message\n" +
    "/help - Help"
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
    "WhatsApp: " +
    (connected ? "🟢 Connected" : "🔴 Disconnected") +
    "\nTelegram: 🟢 Online"
  );
});

bot.command("qr", async (ctx) => {
  if (!isAdmin(ctx)) return;

  if (connected) {
    return ctx.reply("✅ WhatsApp is already connected.");
  }

  if (!latestQR) {
    return ctx.reply(
      "⏳ QR is not ready yet. Please try again shortly."
    );
  }

  try {
    const image = await QRCode.toBuffer(latestQR);

    await ctx.replyWithPhoto(
      { source: image },
      { caption: "📲 Scan using WhatsApp > Linked Devices." }
    );
  } catch (error) {
    await ctx.reply("❌ Could not generate QR.");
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
    return ctx.reply("❌ Invalid phone number or message.");
  }

  try {
    const jid = number + "@s.whatsapp.net";

    await sock.sendMessage(jid, {
      text: message
    });

    await ctx.reply("✅ Message sent successfully.");
  } catch (error) {
    console.error("Send error:", error.message);
    await ctx.reply("❌ Failed to send message.");
  }
});

// WhatsApp connection

async function connectWhatsApp() {
  if (startingWhatsApp) return;

  startingWhatsApp = true;

  try {
    const { state, saveCreds } =
      await useMultiFileAuthState("./auth_info");

    sock = makeWASocket({
      auth: state,
      logger: P({ level: "silent" }),
      browser: ["Bang Bot", "Chrome", "1.0.0"]
    });

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", async (update) => {
      const { connection, qr, lastDisconnect } = update;

      if (qr) {
        latestQR = qr;
        await notify(
          "📲 WhatsApp QR is ready!\nSend /qr to view it."
        );
      }

      if (connection === "open") {
        connected = true;
        latestQR = null;

        await notify(
          "🟢 Bang Bot connected to WhatsApp successfully!"
        );
      }

      if (connection === "close") {
        connected = false;

        const status =
          lastDisconnect?.error?.output?.statusCode;

        await notify("🔴 WhatsApp connection closed.");

        if (status === DisconnectReason.loggedOut) {
          latestQR = null;
          await notify(
            "⚠️ WhatsApp session logged out. Pair again."
          );
          return;
        }

        if (!reconnectTimer) {
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            startingWhatsApp = false;
            connectWhatsApp().catch(console.error);
          }, 5000);
        }
      }

      if (connection === "open") {
        startingWhatsApp = false;
      }
    });

    sock.ev.on("messages.upsert", async ({ messages, type }) => {
      if (type !== "notify") return;

      for (const msg of messages) {
        if (!msg.message || msg.key.fromMe) continue;

        const jid = msg.key.remoteJid;

        if (!jid || jid === "status@broadcast") continue;
        if (jid.endsWith("@g.us")) continue;

        const text = getMessageText(msg);

        await notify(
          "📩 New WhatsApp Message\n\n" +
          "From: " + jid + "\n\n" +
          "Message:\n" + text
        );
      }
    });

  } catch (error) {
    startingWhatsApp = false;

    console.error("WhatsApp startup error:", error);

    await notify("❌ WhatsApp startup failed.");

    if (!reconnectTimer) {
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connectWhatsApp().catch(console.error);
      }, 10000);
    }
  }
}

// HTTP server

app.get("/", (req, res) => {
  res.status(200).send("Bang Bot is running 🤖");
});

app.get("/health", (req, res) => {
  res.json({
    status: "online",
    whatsapp: connected ? "connected" : "disconnected"
  });
});

app.use(
  bot.webhookCallback("/telegram-webhook")
);

// Start application

async function main() {
  app.listen(PORT, async () => {
    console.log("Bang Bot HTTP server started.");

    try {
      await bot.telegram.setWebhook(
        DOMAIN + "/telegram-webhook"
      );

      console.log("Telegram webhook activated.");

      await connectWhatsApp();

    } catch (error) {
      console.error("Startup error:", error);
    }
  });
}

main();

process.once("SIGINT", () => bot.stop("SIGINT"));
process.once("SIGTERM", () => bot.stop("SIGTERM"));
