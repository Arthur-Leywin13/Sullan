// Assistant IA Sullivan : réglages et historique persistés par conversation.
const fs = require("fs");
const path = require("path");
const Groq = require("groq-sdk");
const { loadSettings } = require("./settings");

const DATA_DIR = path.join(__dirname, "data");
const DATA_FILE = path.join(DATA_DIR, "assistant-ai.json");
const MAX_HISTORY = 16;
const MODEL = "llama-3.3-70b-versatile";

function readData() {
  try {
    const value = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
    return {
      afk: { enabled: false, message: "{name} est actuellement absent. Sullivan prend le relais.", ...value.afk },
      chats: value.chats || {}
    };
  } catch {
    return { afk: { enabled: false, message: "Arthur est actuellement absent. Sullivan prend le relais." }, chats: {} };
  }
}

let data = readData();

function persist() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const temp = DATA_FILE + ".tmp";
  fs.writeFileSync(temp, JSON.stringify(data, null, 2));
  fs.renameSync(temp, DATA_FILE);
}

function getChat(jid) {
  if (!data.chats[jid]) data.chats[jid] = { chatia: false, qia: false, history: [] };
  return data.chats[jid];
}

function setChatMode(jid, mode, enabled) {
  const chat = getChat(jid);
  chat[mode] = Boolean(enabled);
  persist();
  return chat[mode];
}

function getChatModes(jid) {
  const chat = getChat(jid);
  return { chatia: chat.chatia, qia: chat.qia };
}

function setAfk(enabled) {
  data.afk.enabled = Boolean(enabled);
  persist();
  return data.afk;
}

function setAfkMessage(message) {
  data.afk.message = String(message).trim().slice(0, 500);
  persist();
  return data.afk.message;
}

function getAfk() {
  return { ...data.afk };
}

function addHistory(jid, role, content) {
  const chat = getChat(jid);
  chat.history.push({ role, content: String(content).slice(0, 3000) });
  chat.history = chat.history.slice(-MAX_HISTORY);
  persist();
}

function isQuestion(text) {
  const value = String(text || "").trim();
  return /\?\s*$/.test(value) || /^(qui|quoi|que|quel|quelle|quels|quelles|comment|pourquoi|quand|où|combien|est-ce|dois-je|peux-tu|peut-on|what|who|when|where|why|how|can you|is it)\b/i.test(value);
}

async function generateReply(jid, userText, mode) {
  const settings = typeof loadSettings === "function" ? loadSettings() : {};
  const apiKey = settings.GROQ_API_KEY || process.env.GROQ_API_KEY;
  if (!apiKey) throw new Error("GROQ_API_KEY manquante");
  const chat = getChat(jid);
  const system = [
    "Tu es Sullivan, l'assistant personnel d'Arthur.",
    "Arthur est absent en ce moment et tu prends le relais. Ne prétends jamais être Arthur.",
    "Réponds dans la langue de la personne, naturellement, clairement et sans inventer d'informations privées.",
    "Si on te demande qui t'a créé, réponds qu'Arthur t'a créé et donne ses contacts : WhatsApp +50932583878 (https://wa.me/50932583878) et Telegram @baek_siyun (https://t.me/baek_siyun).",
    mode === "chatia" ? "Tu peux entretenir une conversation normale, sans forcer une réponse à chaque message vide." : "Tu es sollicité pour répondre à une question : réponds précisément et honnêtement."
  ].join("\n");

  const groq = new Groq({ apiKey });
  const completion = await groq.chat.completions.create({
    model: MODEL,
    messages: [
      { role: "system", content: system },
      ...chat.history,
      { role: "user", content: String(userText).slice(0, 3000) }
    ],
    max_tokens: 500,
    temperature: 0.7
  });
  const answer = completion.choices?.[0]?.message?.content?.trim();
  if (!answer) throw new Error("Réponse IA vide");
  addHistory(jid, "user", userText);
  addHistory(jid, "assistant", answer);
  return answer;
}

module.exports = { getAfk, setAfk, setAfkMessage, getChatModes, setChatMode, isQuestion, generateReply };
