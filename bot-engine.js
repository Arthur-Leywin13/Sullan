// 📂 bot-engine.js — Toute la logique de traitement des messages, extraite d'index.js pour
// être réutilisable par PLUSIEURS sessions WhatsApp en parallèle (multi-numéro).
//
// ⚠️ Limitation connue et assumée : les réglages (antibug, antilink, mode self/public...)
// restent des "flags" globaux au process (global.xxx), donc partagés entre toutes les
// sessions connectées, plutôt que propres à chaque numéro. Séparer ça proprement par
// session demanderait de réécrire la quasi-totalité des fichiers de commandes — hors
// scope raisonnable ici.

const { handleCommand } = require("./menu/case");
const { loadSettings } = require("./settings");
const { storeMessage, handleMessageRevocation } = require("./antidelete");
const AntiLinkKick = require("./antilinkick.js");
const { antibugHandler } = require("./antibug.js");
const textfx = require("./textfx");
const store = require("./store");
const { handleNiceDownload, prefetchViewOnce } = require("./reaction");
const assistantAI = require("./assistant-ai");
const fs = require("fs");
const path = require("path");

const afkNotified = new Set();

function bindHandlers(sock) {
  const settings = typeof loadSettings === "function" ? loadSettings() : {};

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    // "notify" = message réellement nouveau (sinon : resynchronisation d'historique)
    if (type !== "notify") return;

    const msg = messages[0];
    if (!msg?.message || !msg.key?.remoteJid) return;

    store.save(msg);
    // Précharge les médias vue-unique dès leur réception.
    prefetchViewOnce(msg).catch(() => {});

    const jid = msg.key.remoteJid;
    const text = msg.message?.conversation || msg.message?.extendedTextMessage?.text ||
      msg.message?.imageMessage?.caption || msg.message?.videoMessage?.caption || "";

    // .Nice : commande réservée au compte connecté.
    if (msg.key.fromMe && text.trim().toLowerCase() === ".nice") {
      try { await handleNiceDownload(sock, msg); }
      catch (err) { console.error("❌ Nice Error:", err.message || err); }
      return;
    }

    // Ne jamais faire répondre l'IA aux messages du compte connecté.
    // Les commandes envoyées par le propriétaire continuent vers handleCommand.
    if (msg.key.fromMe && /^\\.afk(?:\\s|$)/i.test(text.trim())) afkNotified.clear();
    if (jid === "status@broadcast") return;
    if (!msg.key.fromMe && !jid.endsWith("@status")) {
      const prefix = global.prefix || ".";
      const isCommand = text.trim().startsWith(prefix);
      if (!isCommand && text.trim()) {
        const afk = assistantAI.getAfk();
        if (!afk.enabled) afkNotified.delete(jid);
        const modes = assistantAI.getChatModes(jid);

        if (afk.enabled && !afkNotified.has(jid)) {
          try {
            const accountName = sock.user?.name || "Arthur";
            await sock.sendMessage(jid, { text: afk.message.replace(/\\{name\\}/g, accountName) });
            const stickerPath = path.join(__dirname, "media", "afk-sticker.webp");
            if (fs.existsSync(stickerPath)) {
              await sock.sendMessage(jid, { sticker: fs.readFileSync(stickerPath) });
            }
            afkNotified.add(jid);
          } catch (err) {
            console.error("❌ AFK notice error:", err.message || err);
          }
        }

        const mode = modes.chatia ? "chatia" : (modes.qia && assistantAI.isQuestion(text) ? "qia" : null);
        if (mode) {
          try {
            const answer = await assistantAI.generateReply(jid, text, mode);
            await sock.sendMessage(jid, { text: answer }, { quoted: msg });
          } catch (err) {
            console.error("❌ Sullivan AI error:", err.message || err);
            if (String(err.message).includes("GROQ_API_KEY")) {
              await sock.sendMessage(jid, { text: "⚠️ L'IA Sullivan n'est pas configurée : ajoute GROQ_API_KEY dans les variables d'environnement." }, { quoted: msg });
            }
          }
        }
      }
    }

    // AntiDelete
    if (settings.ANTIDELETE === true) {
      try {
        if (msg.message) storeMessage(msg);
        if (msg.message?.protocolMessage?.type === 0) {
          await handleMessageRevocation(sock, msg);
          return;
        }
      } catch (err) { console.error("❌ AntiDelete Error:", err.message); }
    }

    // AutoTyping
    if (global.autotyping && jid !== "status@broadcast" && !msg.key.fromMe) {
      try {
        await sock.sendPresenceUpdate("composing", jid);
        await new Promise(res => setTimeout(res, 2000));
      } catch (err) { console.error("❌ AutoTyping Error:", err.message); }
    }

    // AutoReact
    if (global.autoreact && jid !== "status@broadcast" && !msg.key.fromMe) {
      try {
        const hearts = ["❤️", "☣️", "🅣", "🧡", "💛", "💚", "💙", "💜", "🖤", "🤍", "🤎", "💕", "💞", "💓", "💗", "💖", "💘", "💝", "🇵🇰", "♥️"];
        const randomHeart = hearts[Math.floor(Math.random() * hearts.length)];
        await sock.sendMessage(jid, { react: { text: randomHeart, key: msg.key } });
      } catch (err) { console.error("❌ AutoReact Error:", err.message); }
    }

    // AutoStatus View
    if (global.autostatus && jid === "status@broadcast") {
      try {
        await sock.readMessages([{ remoteJid: jid, id: msg.key.id, participant: msg.key.participant || msg.participant }]);
      } catch (err) { console.error("❌ AutoStatus View Error:", err.message); }
    }

    // AutoStatusLike
    if (global.autostatuslike && jid === "status@broadcast" && !msg.key.fromMe) {
      try {
        const participant = msg.key.participant || msg.participant;
        const emoji = settings.STATUS_LIKE_EMOJI || "❤️";
        await sock.sendMessage("status@broadcast", { react: { text: emoji, key: msg.key } }, { statusJidList: [participant] });
        if (settings.STATUS_LIKE_SEND_STICKER_DM && settings.STATUS_LIKE_STICKER_PATH) {
          const stickerBuf = fs.readFileSync(settings.STATUS_LIKE_STICKER_PATH);
          await sock.sendMessage(participant, { sticker: stickerBuf });
        }
      } catch (err) { console.error("❌ AutoStatusLike Error:", err.message); }
    }

    if (jid === "status@broadcast") return;

    // Antilink
    if (jid.endsWith("@g.us") && global.antilink[jid] === true &&
      /(chat\.whatsapp\.com|t\.me|discord\.gg|wa\.me|bit\.ly|youtu\.be|https?:\/\/)/i.test(text) && !msg.key.fromMe) {
      try {
        await sock.sendMessage(jid, { delete: { remoteJid: jid, fromMe: false, id: msg.key.id, participant: msg.key.participant || msg.participant } });
      } catch (err) { console.error("❌ Antilink Delete Error:", err.message); }
    }

    // AntilinkKick
    if (jid.endsWith("@g.us") && global.antilinkick[jid] === true &&
      /(chat\.whatsapp\.com|t\.me|discord\.gg|wa\.me|bit\.ly|youtu\.be|https?:\/\/)/i.test(text) && !msg.key.fromMe) {
      try { await AntiLinkKick.checkAntilinkKick({ conn: sock, m: msg }); }
      catch (err) { console.error("❌ AntilinkKick Error:", err.message || err); }
    }

    // AntiBug
    if (global.antibug === true && !msg.key.fromMe) {
      try {
        const isBug = await antibugHandler({ conn: sock, m: msg });
        if (isBug) return;
      } catch (err) { console.error("❌ AntiBug Error:", err.message || err); }
    }

    // Command handler
    try { await handleCommand(sock, msg, {}); }
    catch (err) { console.error("❌ Command error:", err.message || err); }
  });

  // AutoGreet
  sock.ev.on("group-participants.update", async (update) => {
    const { id, participants, action } = update;
    if (!global.autogreet?.[id]) return;
    try {
      const metadata = await sock.groupMetadata(id);
      const memberCount = metadata.participants.length;
      const groupName = metadata.subject || "Unnamed Group";
      const groupDesc = metadata.desc?.toString() || "No description set.";
      for (const user of participants) {
        const tag = `@${user.split("@")[0]}`;
        let message = "";
        const M = textfx.monospace;
        if (action === "add") {
          message = `> *╭─❮ ❍ ${M("SULLIVAN")} ❍ ❯*
> *│ ✦ ${M("BIENVENUE")} ${tag}*
> *│ ✦ ${M("GROUPE")} ➜ ${groupName}*
> *│ ✦ ${M("MEMBRES")} ➜ ${memberCount}*
> *│ ✦ ${M("DESCRIPTION")} ➜ ${groupDesc}*
> *╰┄┄┄┄┄┄┄┄┄┄┄⪼*`;
        } else if (action === "remove") {
          message = `> *╭─❮ ❍ ${M("SULLIVAN")} ❍ ❯*
> *│ ✦ ${M("DEPART")} ➜ ${tag}*
> *│ ✦ ${M("MEMBRES RESTANTS")} ➜ ${memberCount - 1}*
> *╰┄┄┄┄┄┄┄┄┄┄┄⪼*`;
        }
        if (message) await sock.sendMessage(id, { text: message, mentions: [user] });
      }
    } catch (err) { console.error("❌ AutoGreet Error:", err.message); }
  });
}

module.exports = { bindHandlers };
