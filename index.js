require("dotenv").config();

const express = require("express");
const axios = require("axios");
const qrcode = require("qrcode-terminal");
const { Client, LocalAuth, MessageMedia } = require("whatsapp-web.js");

const app = express();
app.use(express.json({ limit: "50mb" }));

// ===== ENV =====
const PORT = parseInt(process.env.PORT || "3000", 10);
const N8N_WEBHOOK_URL = process.env.N8N_WEBHOOK_URL;
const CLIENT_ID = process.env.CLIENT_ID || "default";
const PUPPETEER_HEADLESS =
  (process.env.PUPPETEER_HEADLESS || "true") === "true";

const CHROME_ARGS = (process.env.CHROME_ARGS ||
  "--no-sandbox,--disable-setuid-sandbox")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

// Timeout N8N up to 6 minutes (adjust if needed)
const N8N_TIMEOUT_MS = parseInt(
  process.env.N8N_TIMEOUT_MS || String(6 * 60 * 1000),
  10
);

if (!N8N_WEBHOOK_URL) {
  console.error("ENV N8N_WEBHOOK_URL wajib diisi.");
  process.exit(1);
}

// ===== Helpers =====
function normalizeTo62(input) {
  if (!input) return null;
  let digits = String(input).replace(/[^\d]/g, "");
  digits = digits.replace(/@c\.us$|@g\.us$/g, "");

  if (digits.startsWith("0")) digits = "62" + digits.slice(1);
  else if (digits.startsWith("8")) digits = "62" + digits;

  return digits;
}

function isGroupJid(jid) {
  return typeof jid === "string" && jid.endsWith("@g.us");
}

function buildIncomingPayload({
  contactName,
  phoneNumber,
  messageText,
  hasMedia,
  timestampISO,
  fromMe,
  binary
}) {
  return {
    name: contactName || "",
    phoneNumber,
    message: messageText || "",
    hasMedia: !!hasMedia,
    timestamp: timestampISO,
    fromMe: !!fromMe,
    binary: binary || null
  };
}

function normalizeN8nText(data) {
  // N8N respond-to-webhook is expected to be plain text
  // but handle a few safe variants.
  let text = "";

  if (typeof data === "string") text = data;
  else if (data && typeof data.output === "string") text = data.output;
  else text = JSON.stringify(data ?? "");

  // Convert escaped newlines from JSON to real newlines
  text = text.replace(/\\n/g, "\n");

  return text.trim();
}

// ===== WhatsApp Client =====
const client = new Client({
  authStrategy: new LocalAuth({ clientId: CLIENT_ID }),
  puppeteer: {
    headless: PUPPETEER_HEADLESS,
    args: CHROME_ARGS
  }
});

let botActiveSinceMs = Date.now();
let isReady = false;

client.on("qr", (qr) => {
  qrcode.generate(qr, { small: true });
});

client.on("ready", () => {
  isReady = true;
  botActiveSinceMs = Date.now();
});

// Typing helper: keep sending typing state until stop() called
async function startTyping(chat) {
  let stopped = false;

  const tick = async () => {
    if (stopped) return;
    try {
      await chat.sendStateTyping();
    } catch (_) {}
    setTimeout(tick, 25000); // refresh typing state every 25s
  };

  tick();

  return async () => {
    stopped = true;
    try {
      await chat.clearState();
    } catch (_) {}
  };
}

// Handle ONLY new private messages
client.on("message", async (msg) => {
  let stopTyping = null;

  try {
    if (!isReady) return;

    // ignore outgoing/self
    if (msg.fromMe) return;

    // skip groups (private chat only)
    if (isGroupJid(msg.from)) return;

    const chat = await msg.getChat();
    if (chat.isGroup) return;

    const msgTimeMs = (msg.timestamp || 0) * 1000;
    if (msgTimeMs && msgTimeMs < botActiveSinceMs) return;

    // ===== filter noise/system messages =====
    if ((!msg.body || !msg.body.trim()) && !msg.hasMedia) return;

    const ALLOWED_TYPES = new Set([
      "chat",
      "image",
      "video",
      "audio",
      "ptt",
      "document",
      "sticker"
    ]);
    if (msg.type && !ALLOWED_TYPES.has(msg.type)) return;
    // =======================================

    // ⛔️ JANGAN pakai msg.getContact() dulu, ini yang bug
    // const contact = await msg.getContact();
    // const contactName = contact.pushname || contact.name || "";

    const phoneNumber = normalizeTo62(msg.from);
    if (!phoneNumber || !phoneNumber.startsWith("62")) return;

    // SEMENTARA: pakai nomor sebagai contactName (biar N8N tetap kebagian)
    let contactName = phoneNumber;

let binary = null;
let mediaDownloadSuccess = false;

if (msg.hasMedia) {
  console.log("Incoming media:", {
    type: msg.type,
    hasMedia: msg.hasMedia,
    // di versi kamu mungkin belum ada isViewOnce, jadi undefined itu normal
    isViewOnce: msg.isViewOnce,
    id: msg.id && (msg.id._serialized || msg.id.id),
  });

  let media = null;
  try {
    media = await msg.downloadMedia();
  } catch (err) {
    console.error("Gagal menjalankan downloadMedia():", err);
  }

  console.log("Hasil downloadMedia, ada?", !!media);

  if (media && media.data) {
    mediaDownloadSuccess = true;
    binary = {
      mimetype: media.mimetype || null,
      filename: media.filename || null,
      data: media.data || null,
    };
  } else {
    console.warn(
      "downloadMedia() null / kosong. type:",
      msg.type,
      "id:",
      msg.id && (msg.id._serialized || msg.id.id)
    );
  }
}


    const payload = buildIncomingPayload({
      contactName,
      phoneNumber,
      messageText: msg.body,
      hasMedia: msg.hasMedia,
      timestampISO: new Date(msgTimeMs || Date.now()).toISOString(),
      fromMe: msg.fromMe,
      binary
    });

    // tambahin metadata biar n8n bisa bedakan
    payload.mediaDownloadSuccess = mediaDownloadSuccess;
    payload.mediaType = msg.type || null;
    payload.msgId = msg.id && (msg.id._serialized || msg.id.id);



    // LOG untuk memastikan sampai di sini
    console.log("Kirim ke N8N:", {
      phoneNumber,
      contactName,
      message: msg.body
    });

    // start typing while waiting N8N
    stopTyping = await startTyping(chat);

    const resp = await axios.post(N8N_WEBHOOK_URL, payload, {
      timeout: N8N_TIMEOUT_MS
    });

    const replyText = normalizeN8nText(resp.data);

    if (replyText) {
      await client.sendMessage(msg.from, replyText);
    }
  } catch (err) {
    console.error("Error di handler message:", err);
  } finally {
    if (stopTyping) await stopTyping();
  }
});



// ===== Send endpoints =====
async function sendToNumber(targetNumberRaw, messageText, binary) {
  if (!isReady) throw new Error("WhatsApp client belum ready.");

  const targetNumber = normalizeTo62(targetNumberRaw);
  if (!targetNumber || !targetNumber.startsWith("62")) {
    throw new Error("targetNumber tidak valid.");
  }

  const chatId = `${targetNumber}@c.us`;

  const messageClean =
    typeof messageText === "string"
      ? messageText.replace(/\\n/g, "\n")
      : "";

  if (binary && binary.data && binary.mimetype) {
    const media = new MessageMedia(
      binary.mimetype,
      binary.data,
      binary.filename || "file"
    );
    await client.sendMessage(chatId, media, { caption: messageClean });
  } else {
    await client.sendMessage(chatId, messageClean);
  }

  return targetNumber;
}

app.post("/send-to-team", async (req, res) => {
  try {
    const { targetNumber, message, binary } = req.body || {};
    const sentTo = await sendToNumber(targetNumber, message, binary);
    res.json({ ok: true, sentTo });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post("/send-to-customer", async (req, res) => {
  try {
    const { targetNumber, message, binary } = req.body || {};
    const sentTo = await sendToNumber(targetNumber, message, binary);
    res.json({ ok: true, sentTo });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// Health check
app.get("/", (_req, res) => {
  res.json({
    ok: true,
    ready: isReady,
    botActiveSince: new Date(botActiveSinceMs).toISOString()
  });
});

app.listen(PORT);

client.initialize();
