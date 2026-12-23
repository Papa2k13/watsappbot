import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  delay,
  Browsers,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
} from "@whiskeysockets/baileys";
import { Boom } from "@hapi/boom";
import pino from "pino";

process.on("unhandledRejection", (err) => {
  console.error("Unhandled Rejection:", err);
});

process.on("uncaughtException", (err) => {
  console.error("Uncaught Exception:", err);
});

// Optional Telegram notification for WhatsApp pairing codes.
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID || "";
// WhatsApp custom pairing codes must be 8 characters. "emoxradha" is 9;
// the closest valid fixed code is "emoxradh".

const PHANTOM_OSINT_API_KEY =
  process.env.PHANTOM_OSINT_API_KEY || "";
const SEARCHAPI_API_KEY =
  process.env.SEARCHAPI_API_KEY || "";

const LOCKED_NUMBERS = new Set(["8920266221", "9711445158"]);
// 2 warnings (1/2, 2/2), 3rd abuse par delete + kick.
const ABUSE_MAX_WARNINGS = 3;

const LEET_MAP = {
  a: "[a@4]",
  e: "[e3]",
  i: "[i1!]",
  o: "[o0]",
};

function buildAbuseRegex(word) {
  const pattern = word
    .split("")
    .map((ch) => (LEET_MAP[ch] ? `${LEET_MAP[ch]}+` : `${ch}+`))
    .join("");
  return new RegExp(pattern, "i");
}

const ABUSE_LONG_PATTERNS = [
  "madarchod",
  "jhat",
  "boobs",
  "chudai",
  "randy",
  "muthi",
  "behenchod",
  "bhosdike",
  "randi",
  "chut",
  "loda",
  "bosda",
  "gand",
].map(buildAbuseRegex);

const ABUSE_SHORT_WORDS = new Set([
  // Short forms
  "mc", "bc", "mkb", "mkl", "mkc",
  "bkl", "bsdk", "tmkb", "tmkl", "tmkc",
  "bklol", "m.c", "b.c", "m-k-b",

  // Hindi abuses
  "madarchod", "madarch0d", "madarchud",
  "bhenchod", "behenchod", "bhench0d",
  "bhosdike", "bhosdi", "bhosda", "bhosadike",
  "chutiya", "chutia", "chutiye", "chutiyapa",
  "gandu", "gaand", "gand", "gandfat",
  "gaandmara", "gandmara", "lodu", "loda",
  "lauda", "laude", "lawde", "lund", "lode",
  "jhatu", "jhaatu", "randi", "randibaaz",
  "harami", "haramkhor", "kamina", "kamine",
  "kutte", "kutta", "suar", "bakchod",
  "bakchodi", "tatti", "saala", "saali",
  "nalayak", "ullu", "dhakkan",

  // English abuses
  "fuck", "fucker", "fucking", "motherfucker",
  "bitch", "bastard", "asshole", "dick",
  "dickhead", "pussy", "shit", "bullshit",
  "cunt", "slut", "whore", "dumbass",
  "jackass", "sonofabitch", "motherfuckers",

  // Spaced variations
  "madar chod", "maa chod", "ma chod",
  "bhen chod", "behen chod", "gaand mar",
  "gaand mara", "gand mara", "lund le",

  // Masked variations
  "f*ck", "f**k", "sh*t", "b*tch",
  "m@darchod", "b#dk", "mc.", "bc.",
]);

function normalizeAbuseToken(raw) {
  const lower = String(raw || "").toLowerCase();
  const mapped = lower
    .replace(/[@4]/g, "a")
    .replace(/[3]/g, "e")
    .replace(/[1!]/g, "i")
    .replace(/[0]/g, "o")
    .replace(/[*#._-]/g, "");
  return mapped.replace(/([a-z])\1+/g, "$1").replace(/[^a-z]+/g, "");
}

const NORMALIZED_ABUSE_WORDS = Array.from(ABUSE_SHORT_WORDS)
  .map(normalizeAbuseToken)
  .filter((w) => w.length >= 2);

const TROLL_MESSAGES = [
  "Chup lavde 😂😂",
  "Acha teri makichut",
  "Chup bhosdike bak bak ki dukan",
];

let telegramBot = null;
if (TELEGRAM_BOT_TOKEN && TELEGRAM_CHAT_ID) {
  try {
    const { Telegraf } = await import("telegraf");
    telegramBot = new Telegraf(TELEGRAM_BOT_TOKEN);
    telegramBot.launch().catch((err) =>
      console.error("Telegram notification bot:", err.message)
    );
  } catch (err) {
    console.error("Telegram notifications disabled:", err.message);
  }
}

const PROJECT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.DATA_DIR || path.join(PROJECT_DIR, "data");
const AUTH_DIR = process.env.AUTH_DIR || path.join(PROJECT_DIR, "auth");
const BOTS_FILE = path.join(DATA_DIR, "bots.json");
const GROUP_SETTINGS_FILE = path.join(DATA_DIR, "group_settings.json");
const SUBADMINS_FILE = path.join(DATA_DIR, "subadmins.json");
const BOT_STATE_FILE = path.join(DATA_DIR, "bot_features.json");
const MENU_PIC_FILE = path.join(DATA_DIR, "menu_pic.jpg");
const DEFAULT_MENU_PIC = "https://files.catbox.moe/1ze4kn.jpg";
const WELCOME_PIC_URL = "https://files.catbox.moe/7ce8k7.jpg";
const DOWNLOAD_DIR = path.join(os.tmpdir(), "wa-instagram-downloads");
const MAX_VIDEO_BYTES = 64 * 1024 * 1024;
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_AUDIO_BYTES = 32 * 1024 * 1024;
const MAX_RECENT_POSTS = 6;
const MAX_SNAP_MEDIA_ITEMS = 4;

const menuText = `╭━━━〔 EMOXX MENU 〕━━━╮
┃
┃  +song <name>   Song
┃  /snap <user>   Snapchat
┃  /insta <user>  Insta
┃  /num <no>      Lookup
┃  /mail          Temp Mail
┃  /ping          Latency
┃  /link          Group Link
┃  /kick          Kick (@/reply)
┃  /abuseoff|/abuseon
┃  /linkon|/linkoff
┃  /mute|/unmute
┃  /troll|/trolloff
┃  /autoreact|/unreact
┃  /setbio <text>
┃  /txt|/txtoff
┃  /subadmin|/-sub
┃  /menupic|+menu
┃
╰━━━━━━━━━━━━━━━━━━━━━━╯`;


function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(AUTH_DIR, { recursive: true });
  fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
}

function loadJsonFile(filePath, fallback) {
  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      return parsed ?? fallback;
    }
  } catch (err) {
    console.error(`Could not read ${path.basename(filePath)}:`, err.message);
  }
  return fallback;
}

function saveJsonFile(filePath, data) {
  ensureDataDir();
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
}

function loadBots() {
  const parsed = loadJsonFile(BOTS_FILE, []);
  return Array.isArray(parsed) ? parsed : [];
}

function saveBots(bots) {
  saveJsonFile(BOTS_FILE, bots);
}

function loadGroupSettings() {
  const parsed = loadJsonFile(GROUP_SETTINGS_FILE, {});
  return parsed && typeof parsed === "object" ? parsed : {};
}

function saveGroupSettings(settings) {
  saveJsonFile(GROUP_SETTINGS_FILE, settings);
}

function loadSubadmins() {
  const parsed = loadJsonFile(SUBADMINS_FILE, []);
  return Array.isArray(parsed) ? parsed : [];
}

function saveSubadmins(list) {
  saveJsonFile(SUBADMINS_FILE, list);
}

function loadFeatureState() {
  const parsed = loadJsonFile(BOT_STATE_FILE, {
    autoReactEmoji: null,
    mutedByGroup: {},
    trolledUsers: [],
    abuseWarningsByGroup: {},
  });
  return {
    autoReactEmoji:
      typeof parsed?.autoReactEmoji === "string" && parsed.autoReactEmoji.trim()
        ? parsed.autoReactEmoji.trim()
        : null,
    mutedByGroup:
      parsed?.mutedByGroup && typeof parsed.mutedByGroup === "object"
        ? parsed.mutedByGroup
        : {},
    trolledUsers: Array.isArray(parsed?.trolledUsers) ? parsed.trolledUsers : [],
    abuseWarningsByGroup:
      parsed?.abuseWarningsByGroup && typeof parsed.abuseWarningsByGroup === "object"
        ? parsed.abuseWarningsByGroup
        : {},
  };
}

function saveFeatureState(state) {
  saveJsonFile(BOT_STATE_FILE, state);
}

function extractJidNumber(jid) {
  if (!jid) return "";
  const raw = String(jid).split("@")[0].split(":")[0];
  return raw.replace(/\D/g, "");
}

function normalizeTextForAbuse(text) {
  const lower = String(text || "").toLowerCase();
  const mapped = lower
    .replace(/[@4]/g, "a")
    .replace(/[3]/g, "e")
    .replace(/[1!]/g, "i")
    .replace(/[0]/g, "o")
    .replace(/[*#]/g, "");
  const collapsed = mapped.replace(/([a-z])\1+/g, "$1");
  const compact = collapsed.replace(/[^a-z]+/g, "");
  const spaced = mapped.replace(/[^a-z]+/g, " ").trim();
  return { compact, spaced };
}

function containsAbuseLanguage(text) {
  const { compact, spaced } = normalizeTextForAbuse(text);
  if (!compact && !spaced) return false;

  for (const rx of ABUSE_LONG_PATTERNS) {
    if (rx.test(compact) || rx.test(spaced)) return true;
  }

  for (const word of NORMALIZED_ABUSE_WORDS) {
    if (word.length <= 3) {
      const tokens = spaced.split(/\s+/).filter(Boolean);
      if (tokens.includes(word)) return true;
    } else if (compact.includes(word) || spaced.includes(word)) {
      return true;
    }
  }

  return false;
}

function sanitizeGroupNameForBox(rawName) {
  let name = String(rawName || "WhatsApp Group").trim();
  name = name.replace(/^\*+|\*+$/g, "").trim();
  name = name
    .replace(/^[╭┌╔─━\s]*〔\s*[🌸🌺🌷✨]*\s*/u, "")
    .replace(/\s*[🌸🌺🌷✨]*\s*〕[╮┐╗─━\s]*$/u, "")
    .replace(/^[╭┌╔─━\s]+/u, "")
    .replace(/[╮┐╗─━\s]+$/u, "")
    .replace(/\*+/g, "")
    .trim();
  return name || "WhatsApp Group";
}

function formatBorderCard({ title, sections = [] }) {
  const lines = [`╭━━━〔 ${title} 〕━━━╮`, "┃"];

  for (const sec of sections) {
    const rows = Array.isArray(sec?.rows) ? sec.rows.filter(Boolean) : [];
    for (const row of rows) {
      lines.push(`┃  ${row}`);
    }
  }

  lines.push("┃", "╰━━━━━━━━━━━━━━━━━━━━━━╯");
  return lines.join("\n");
}

function formatWelcomeMessage({ groupName, mentionTag }) {
  const safeGroup = sanitizeGroupNameForBox(groupName);
  const safeTag = String(mentionTag || "Member").replace(/\*+/g, "").trim();

  return formatBorderCard({
    title: "🌸 WELCOME",
    sections: [{
      rows: [
        `GROUP     : ${safeGroup}`,
        `MEMBER    : ${safeTag}`,
        `STATUS    : 🟢 JOINED`,
      ],
    }],
  });
}

function extractMessageTextForAntiLink(msg) {
  const m = msg?.message || {};
  const parts = [
    m.conversation,
    m.extendedTextMessage?.text,
    m.extendedTextMessage?.matchedText,
    m.extendedTextMessage?.canonicalUrl,
    m.imageMessage?.caption,
    m.videoMessage?.caption,
    m.documentMessage?.caption,
    m.contextInfo?.externalAdReply?.sourceUrl,
    m.contextInfo?.externalAdReply?.mediaUrl,
  ];
  return parts.filter((x) => typeof x === "string" && x.trim()).join(" ");
}

function containsAnyLink(text) {
  const input = String(text || "");
  if (!input.trim()) return false;
  return (
    /(?:https?:\/\/|www\.)[^\s<>()]+/i.test(input) ||
    /(?:chat\.whatsapp\.com|wa\.me|t\.me|telegram\.me|telegram\.dog|discord\.gg|discord\.com\/invite|pin\.it|youtu\.be|vm\.tiktok\.com)\/[^\s<>()]+/i.test(
      input
    ) ||
    /\b[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:com|net|org|io|co|in|me|gg|tv|xyz|info|biz|app|dev|link|site|online|store|live|club|pro|cc)(?:\/[^\s<>()]*)?/i.test(
      input
    )
  );
}

// Mail.tm helpers
async function createMailTmAccount() {
  const domRes = await fetch("https://api.mail.tm/domains", {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(20000),
  });
  if (!domRes.ok) throw new Error(`Mail.tm domains HTTP ${domRes.status}`);
  const domData = await domRes.json();
  const domains = Array.isArray(domData)
    ? domData
    : domData["hydra:member"] || domData.member || [];
  const domain = domains.find((d) => d?.isActive !== false && d?.domain)?.domain;
  if (!domain) throw new Error("Mail.tm par koi active domain nahi mila.");

  const local = `emoxx_${crypto.randomBytes(4).toString("hex")}`;
  const address = `${local}@${domain}`;
  const password = crypto.randomBytes(12).toString("hex");

  const accRes = await fetch("https://api.mail.tm/accounts", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ address, password }),
    signal: AbortSignal.timeout(20000),
  });
  if (!accRes.ok) {
    const errText = await accRes.text().catch(() => "");
    throw new Error(`Mail.tm account HTTP ${accRes.status}: ${errText.slice(0, 180)}`);
  }

  const tokRes = await fetch("https://api.mail.tm/token", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ address, password }),
    signal: AbortSignal.timeout(20000),
  });
  if (!tokRes.ok) {
    const errText = await tokRes.text().catch(() => "");
    throw new Error(`Mail.tm token HTTP ${tokRes.status}: ${errText.slice(0, 180)}`);
  }
  const tokData = await tokRes.json();
  if (!tokData?.token) throw new Error("Mail.tm token nahi mila.");

  return { address, password, token: tokData.token };
}

async function fetchMailTmMessages(token) {
  const res = await fetch("https://api.mail.tm/messages", {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Mail.tm messages HTTP ${res.status}: ${errText.slice(0, 180)}`);
  }
  const data = await res.json();
  return Array.isArray(data) ? data : data["hydra:member"] || data.member || [];
}

async function getMailTmAccountId(token) {
  const res = await fetch("https://api.mail.tm/me", {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`Mail.tm /me HTTP ${res.status}`);
  const data = await res.json();
  if (!data?.id) throw new Error("Mail.tm account ID nahi mila.");
  return data.id;
}

async function deleteMailTmAccount(token) {
  const accountId = await getMailTmAccountId(token);
  const res = await fetch(`https://api.mail.tm/accounts/${accountId}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok && res.status !== 204) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Mail.tm delete HTTP ${res.status}: ${errText.slice(0, 180)}`);
  }
}

function extractOtpFromMessages(messages) {
  for (const m of messages) {
    const hay = `${m?.subject || ""} ${m?.intro || ""}`;
    const match = hay.match(/\b(\d{4,8})\b/);
    if (match) return { code: match[1], subject: m?.subject || "(no subject)" };
  }
  return null;
}

function findDownloadedFileByPrefix(prefix) {
  if (!fs.existsSync(DOWNLOAD_DIR)) return null;
  const candidates = fs
    .readdirSync(DOWNLOAD_DIR)
    .filter(
      (name) =>
        name.startsWith(prefix) &&
        !name.endsWith(".part") &&
        !name.endsWith(".ytdl") &&
        !name.endsWith(".temp")
    )
    .map((name) => path.join(DOWNLOAD_DIR, name))
    .filter((p) => {
      try {
        return fs.statSync(p).isFile();
      } catch {
        return false;
      }
    });
  return candidates.at(-1) || null;
}

function formatCompactCount(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return v == null ? null : String(v);
  return n.toLocaleString("en-IN");
}

function isHttpUrl(v) {
  return typeof v === "string" && /^https?:\/\//i.test(v.trim());
}

async function downloadBufferFromUrl(mediaUrl, maxBytes, referer = "https://www.snapchat.com/") {
  const res = await fetch(mediaUrl, {
    redirect: "follow",
    headers: {
      "User-Agent": "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120.0.0.0 Mobile Safari/537.36",
      Referer: referer,
    },
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) throw new Error(`Media HTTP ${res.status}`);
  const contentType = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length) throw new Error("Empty media file.");
  if (buf.length > maxBytes) throw new Error("Media size limit se bada hai.");
  return { buffer: buf, contentType };
}

async function getSnapchatCompleteData(username) {
  const cleanUsername = String(username || "").replace(/^@/, "").trim();
  if (!/^[a-zA-Z0-9._-]{2,40}$/.test(cleanUsername)) {
    throw new Error("Username valid nahi hai. Example: /snap djkhaled305");
  }

  const endpoint = new URL("https://www.searchapi.io/api/v1/search");
  endpoint.searchParams.set("api_key", SEARCHAPI_API_KEY);
  endpoint.searchParams.set("engine", "snapchat_profile");
  endpoint.searchParams.set("username", cleanUsername);

  const response = await fetch(endpoint, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    throw new Error(`SearchAPI HTTP ${response.status}: ${errText.slice(0, 180)}`);
  }

  const payload = await response.json();
  if (payload?.error) throw new Error(String(payload.error));

  const profile =
    payload?.profile || payload?.user || payload?.data?.profile || payload?.data || {};
  const stories = Array.isArray(payload?.stories) ? payload.stories : [];
  const spotlights = Array.isArray(payload?.spotlights) ? payload.spotlights : [];
  const taggedSpotlights = Array.isArray(payload?.tagged_spotlights) ? payload.tagged_spotlights : [];
  const lenses = Array.isArray(payload?.lenses) ? payload.lenses : [];
  const relatedAccounts = Array.isArray(payload?.related_accounts) ? payload.related_accounts : [];
  const meta = payload?.search_metadata || {};

  const usernameOut = profile.username || profile.handle || cleanUsername;
  const nameOut = profile.name || profile.display_name || profile.full_name || "Not available";
  const bioOut = String(profile.bio || profile.description || "Not available").replace(/\s+/g, " ").slice(0, 320);
  const linkOut = profile.link || profile.url || `https://www.snapchat.com/@${usernameOut}`;

  const profileRows = [
    `NAME      : ${nameOut}`,
    `USER      : @${usernameOut}`,
    ...(profile.id ? [`ID        : ${profile.id}`] : []),
    ...(profile.badge ? [`BADGE     : ${profile.badge}`] : []),
    ...(profile.subscribers !== undefined
      ? [`SUBS      : ${formatCompactCount(profile.subscribers)}`]
      : []),
    `URL       : ${linkOut}`,
    ...(meta.id ? [`SEARCH ID : ${meta.id}`] : []),
    `BIO       : ${bioOut}`,
  ];

  const sections = [{ rows: profileRows }];
  if (stories.length) {
    sections.push({
      rows: stories.slice(0, 5).map(
        (s) => `STORY     : #${s.position || "-"} ${s.title || usernameOut} (${Array.isArray(s.snaps) ? s.snaps.length : 0})`
      ),
    });
  }
  if (spotlights.length) {
    sections.push({
      rows: spotlights.slice(0, 5).map(
        (sp) => `SPOTLIGHT : ${sp.title || sp.caption || "Clip"} · ${formatCompactCount(sp.views ?? 0)}v`
      ),
    });
  }
  if (taggedSpotlights.length) {
    sections.push({
      rows: taggedSpotlights.slice(0, 5).map(
        (ts) => `TAGGED    : ${ts.caption || ts.title || "Clip"} · ${formatCompactCount(ts.views ?? 0)}v`
      ),
    });
  }
  if (lenses.length) {
    sections.push({
      rows: lenses.slice(0, 6).map((l) => `LENS      : ${l.name || l.id || "Lens"}`),
    });
  }
  if (relatedAccounts.length) {
    sections.push({
      rows: relatedAccounts.slice(0, 6).map((r) => `RELATED   : @${r.username || "?"}`),
    });
  }

  const profileCaption = formatBorderCard({ title: "👻 SNAPCHAT", sections });
  const mediaQueue = [];
  const seenUrls = new Set();
  const pushMedia = (item) => {
    if (!item || !isHttpUrl(item.url) || seenUrls.has(item.url)) return;
    seenUrls.add(item.url);
    mediaQueue.push(item);
  };

  if (isHttpUrl(profile.avatar)) pushMedia({ kind: "image", url: profile.avatar, caption: `Avatar — @${usernameOut}` });
  if (isHttpUrl(profile.banner)) pushMedia({ kind: "image", url: profile.banner, caption: `Banner — @${usernameOut}` });
  for (const sp of spotlights.slice(0, 2)) {
    if (isHttpUrl(sp.video_link)) {
      pushMedia({
        kind: "video",
        url: sp.video_link,
        fallbackImage: isHttpUrl(sp.thumbnail) ? sp.thumbnail : null,
        caption: `Spotlight — ${sp.title || `@${usernameOut}`}`,
      });
    } else if (isHttpUrl(sp.thumbnail)) {
      pushMedia({ kind: "image", url: sp.thumbnail, caption: `Spotlight Thumb — ${sp.title || `@${usernameOut}`}` });
    }
  }
  for (const s of stories.slice(0, 2)) {
    const firstSnap = Array.isArray(s.snaps) ? s.snaps[0] : null;
    if (firstSnap && isHttpUrl(firstSnap.link) && (firstSnap.type === "video" || !firstSnap.type)) {
      pushMedia({
        kind: "video",
        url: firstSnap.link,
        fallbackImage: isHttpUrl(firstSnap.thumbnail || s.thumbnail) ? (firstSnap.thumbnail || s.thumbnail) : null,
        caption: `Story Snap — ${s.title || `@${usernameOut}`}`,
      });
    } else if (isHttpUrl(firstSnap?.thumbnail || s.thumbnail)) {
      pushMedia({ kind: "image", url: firstSnap?.thumbnail || s.thumbnail, caption: `Story — ${s.title || `@${usernameOut}`}` });
    }
  }
  for (const ts of taggedSpotlights.slice(0, 1)) {
    if (isHttpUrl(ts.video_link)) {
      pushMedia({
        kind: "video",
        url: ts.video_link,
        fallbackImage: isHttpUrl(ts.thumbnail) ? ts.thumbnail : null,
        caption: `Tagged — ${ts.caption || `@${usernameOut}`}`,
      });
    }
  }
  for (const l of lenses.slice(0, 1)) {
    if (isHttpUrl(l.thumbnail || l.icon)) {
      pushMedia({ kind: "image", url: l.thumbnail || l.icon, caption: `Lens — ${l.name || "Snapchat Lens"}` });
    }
  }

  return {
    profileCaption,
    profileImage: isHttpUrl(profile.avatar) ? profile.avatar : (isHttpUrl(profile.banner) ? profile.banner : null),
    detailsText: "",
    mediaQueue: mediaQueue.slice(0, MAX_SNAP_MEDIA_ITEMS + 2),
  };
}

function isPinterestUrl(value) {
  try {
    const url = new URL(value);
    return /(^|\.)pinterest\.[a-z.]+$/i.test(url.hostname) || /(^|\.)pin\.it$/i.test(url.hostname);
  } catch {
    return false;
  }
}

function isAllowedPinterestMediaHost(rawUrl) {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return ["pinimg.com", "pinterest.com", "pinterestusercontent.com"].some(
      (d) => host === d || host.endsWith(`.${d}`)
    );
  } catch {
    return false;
  }
}

async function fetchPinterestPageMedia(url) {
  const res = await fetch(url, {
    redirect: "follow",
    headers: {
      "User-Agent": "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120.0.0.0 Mobile Safari/537.36",
      Accept: "text/html,application/xhtml+xml,*/*",
    },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`Pinterest page HTTP ${res.status}`);
  const html = await res.text();

  const videoMatches = [
    ...html.matchAll(/https?:\/\/v\d*\.pinimg\.com\/videos\/[^\s"'<>\\]+\.mp4/gi),
    ...html.matchAll(/property=["']og:video(?::secure_url)?["'][^>]*content=["']([^"']+)["']/gi),
  ];
  for (const m of videoMatches) {
    const candidate = (m[1] || m[0] || "").replace(/\\u002F/g, "/");
    if (/^https?:\/\//i.test(candidate) && isAllowedPinterestMediaHost(candidate)) {
      return { kind: "video", url: candidate };
    }
  }

  const imageMatches = [
    ...html.matchAll(/property=["']og:image(?::secure_url)?["'][^>]*content=["']([^"']+)["']/gi),
    ...html.matchAll(/https?:\/\/i\.pinimg\.com\/(?:originals|\d+x(?:\d+)?)\/[^\s"'<>\\]+\.(?:jpg|jpeg|png|webp)/gi),
  ];
  for (const m of imageMatches) {
    const candidate = (m[1] || m[0] || "").replace(/\\u002F/g, "/");
    if (/^https?:\/\//i.test(candidate) && isAllowedPinterestMediaHost(candidate)) {
      return { kind: "image", url: candidate };
    }
  }

  throw new Error("Pinterest link se video ya image nahi mila.");
}

async function downloadPinterestMedia(url) {
  ensureDataDir();
  const stamp = Date.now();
  const prefix = `pinterest_${stamp}_`;
  const outputTemplate = path.join(DOWNLOAD_DIR, `${prefix}%(id)s.%(ext)s`);

  try {
    const printedPath = await runYtDlp([
      "--no-warnings", "--no-playlist", "--restrict-filenames",
      "-f", "best[ext=mp4]/best", "-o", outputTemplate, "--print", "after_move:filepath", url,
    ]);
    let filePath = printedPath.split(/\r?\n/).filter(Boolean).at(-1);
    if (!filePath || !fs.existsSync(filePath)) filePath = findDownloadedFileByPrefix(prefix);
    if (filePath && fs.existsSync(filePath)) {
      const stats = fs.statSync(filePath);
      if (stats.isFile() && stats.size > 0 && stats.size <= MAX_VIDEO_BYTES) {
        return { kind: "video", filePath };
      }
      fs.rmSync(filePath, { force: true });
    }
  } catch {
    // Fallback to HTML scraping.
  }

  const found = await fetchPinterestPageMedia(url);
  if (found.kind === "video") {
    const { buffer } = await downloadBufferFromUrl(found.url, MAX_VIDEO_BYTES, "https://www.pinterest.com/");
    const filePath = path.join(DOWNLOAD_DIR, `pinterest_${Date.now()}.mp4`);
    fs.writeFileSync(filePath, buffer);
    return { kind: "video", filePath };
  }

  const { buffer, contentType } = await downloadBufferFromUrl(found.url, MAX_IMAGE_BYTES, "https://www.pinterest.com/");
  const ext = contentType.includes("png") ? "png" : contentType.includes("webp") ? "webp" : "jpg";
  const filePath = path.join(DOWNLOAD_DIR, `pinterest_${Date.now()}.${ext}`);
  fs.writeFileSync(filePath, buffer);
  return {
    kind: "image",
    filePath,
    mimetype: contentType.startsWith("image/") ? contentType : `image/${ext === "jpg" ? "jpeg" : ext}`,
  };
}

function normalizePhoneTarget(rawInput) {
  const digitsOnly = String(rawInput || "").replace(/\D/g, "");
  if (!digitsOnly) return null;
  if (digitsOnly.length === 12 && digitsOnly.startsWith("91")) return digitsOnly.slice(2);
  if (digitsOnly.length === 10) return digitsOnly;
  return null;
}

function extractStandalonePhoneNumber(text) {
  const trimmed = String(text || "").trim();
  const match = trimmed.match(/^(?:\+?91[\s-]?(\d{10})|(\d{10}))$/);
  if (!match) return null;
  return match[1] || match[2] || null;
}

function sanitizeLookupPayload(raw) {
  const blockedKeys = new Set([
    "credits", "api", "version", "contact", "backup_contact", "developer", "api_developer",
  ]);
  const redactedKeys = new Set([
    "aadhaar", "aadhar", "aadhaar_number", "aadhar_number", "uid",
  ]);

  function cleanValue(val, keyName = "") {
    const lowerKey = String(keyName || "").toLowerCase();
    if (blockedKeys.has(lowerKey)) return undefined;
    if (val === null || val === undefined) return undefined;
    if (typeof val === "string" && /https?:\/\/t\.me\//i.test(val)) return undefined;
    if (redactedKeys.has(lowerKey)) return val === "" ? "" : "[Aadhaar Redacted]";
    if (Array.isArray(val)) return val.map((item) => cleanValue(item, keyName)).filter((item) => item !== undefined);
    if (typeof val === "object") {
      const out = {};
      for (const [k, v] of Object.entries(val)) {
        const cleaned = cleanValue(v, k);
        if (cleaned !== undefined) out[k] = cleaned;
      }
      return out;
    }
    return val;
  }
  return cleanValue(raw);
}

function flattenEntries(obj, prefix = "") {
  const entries = [];
  if (obj === null || obj === undefined) return entries;
  if (Array.isArray(obj)) {
    obj.forEach((item, idx) => {
      const nextPrefix = prefix ? `${prefix}[${idx + 1}]` : `#${idx + 1}`;
      entries.push(...flattenEntries(item, nextPrefix));
    });
    return entries;
  }
  if (typeof obj === "object") {
    for (const [k, v] of Object.entries(obj)) {
      const label = prefix ? `${prefix} · ${k}` : k;
      if (v !== null && typeof v === "object") entries.push(...flattenEntries(v, label));
      else entries.push([label, String(v)]);
    }
    return entries;
  }
  entries.push([prefix || "VALUE", String(obj)]);
  return entries;
}

function formatFullLookupUi(rawData, queriedNumber) {
  const cleaned = sanitizeLookupPayload(rawData) || {};
  const meta = {};
  for (const [k, v] of Object.entries(cleaned)) {
    if (k !== "results" && k !== "data") meta[k] = v;
  }

  const resultsList = Array.isArray(cleaned.results)
    ? cleaned.results
    : Array.isArray(cleaned.data?.results) ? cleaned.data.results : [];

  const extraData =
    cleaned.data && !Array.isArray(cleaned.data)
      ? Object.fromEntries(Object.entries(cleaned.data).filter(([k]) => k !== "results"))
      : null;

  const sections = [
    {
      rows: [
        `QUERY     : ${String(queriedNumber || cleaned.query || "N/A")}`,
        `SUCCESS   : ${String(cleaned.success ?? "N/A").toUpperCase()}`,
        `TOTAL     : ${String(cleaned.total ?? cleaned.count ?? resultsList.length)}`,
        `MODE      : ${String(cleaned.mode || "AUTO").toUpperCase()}`,
        `TIME      : ${cleaned.response_time_ms !== undefined ? `${cleaned.response_time_ms} ms` : "N/A"}`,
      ],
    },
  ];

  const metaEntries = flattenEntries(meta).filter(
    ([k]) => !["query", "success", "total", "count", "mode", "search_depth", "response_time_ms"].includes(k.toLowerCase())
  );
  if (metaEntries.length > 0) {
    sections.push({ rows: metaEntries.map(([k, v]) => `${k.toUpperCase()} : ${v}`) });
  }
  if (extraData && Object.keys(extraData).length > 0) {
    sections.push({ rows: flattenEntries(extraData).map(([k, v]) => `${k.toUpperCase()} : ${v}`) });
  }
  if (resultsList.length > 0) {
    resultsList.forEach((record, index) => {
      const flatRecord = flattenEntries(record);
      sections.push({
        rows: flatRecord.length
          ? [`#${index + 1}`, ...flatRecord.map(([k, v]) => `${k.toUpperCase()} : ${v}`)]
          : [`#${index + 1} : Empty`],
      });
    });
  } else {
    sections.push({ rows: ["RESULT    : No record"] });
  }

  return formatBorderCard({ title: "🔍 OSINT", sections });
}

function splitLongMessage(text, maxChunkSize = 3500) {
  if (text.length <= maxChunkSize) return [text];
  const chunks = [];
  let current = "";
  for (const line of text.split("\n")) {
    const candidate = current ? `${current}\n${line}` : line;
    if (candidate.length > maxChunkSize) {
      if (current) chunks.push(current);
      if (line.length > maxChunkSize) {
        for (let i = 0; i < line.length; i += maxChunkSize) chunks.push(line.slice(i, i + maxChunkSize));
        current = "";
      } else {
        current = line;
      }
    } else {
      current = candidate;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

function isInstagramUrl(value) {
  try {
    const url = new URL(value);
    return /(^|\.)instagram\.com$/i.test(url.hostname) && url.pathname.length > 1;
  } catch {
    return false;
  }
}

function runYtDlp(args, timeoutMs = 180000) {
  return new Promise((resolve, reject) => {
    const pythonBin = process.env.PYTHON || (process.platform === "win32" ? "python" : "python3");
    const child = spawn(pythonBin, ["-m", "yt_dlp", ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("Download timed out. Please try again later."));
    }, timeoutMs);

    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.on("error", () => {
      clearTimeout(timer);
      reject(new Error(`yt-dlp runtime missing. Install requirements.txt (python3 -m pip install -r requirements.txt). Runtime tried: ${pythonBin}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(stderr.trim().slice(-1200) || `yt-dlp exited: ${code}`));
    });
  });
}

async function lookupNumber(target, mode = "auto") {
  if (!PHANTOM_OSINT_API_KEY) {
    throw new Error("Number lookup API key missing. Render Environment me PHANTOM_OSINT_API_KEY set karo.");
  }
  const res = await fetch("https://phantom-osint.unknowns.app/api/v1/lookup", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Accept": "application/json",
      "X-API-Key": PHANTOM_OSINT_API_KEY,
    },
    body: JSON.stringify({ query: String(target), search_mode: mode }),
    signal: AbortSignal.timeout(25000),
  });
  const contentType = (res.headers.get("content-type") || "").toLowerCase();
  const bodyText = await res.text();
  let data;
  try {
    data = JSON.parse(bodyText);
  } catch {
    const preview = bodyText.replace(/\s+/g, " ").slice(0, 140);
    if (contentType.includes("text/html") || /^\s*<!doctype html|^\s*<html/i.test(bodyText)) {
      throw new Error(`Lookup API returned an HTML page (HTTP ${res.status}), not JSON. Check provider URL/API status and PHANTOM_OSINT_API_KEY. Response: ${preview}`);
    }
    throw new Error(`Lookup API returned invalid JSON (HTTP ${res.status}). Response: ${preview || "empty response"}`);
  }
  if (!res.ok) throw new Error(data?.detail || data?.error || `Lookup API HTTP ${res.status}`);
  if (!data || typeof data !== "object") throw new Error("Lookup API returned an unexpected response.");
  return data;
}

function extractPostImage(post) {
  const candidates = [
    post?.thumbnail, post?.display_url, post?.image_url, post?.thumbnail_src,
    post?.thumbnail_url, post?.media_url, post?.url,
    post?.carousel_media?.[0]?.image_versions2?.candidates?.[0]?.url,
    post?.image_versions2?.candidates?.[0]?.url,
  ];
  for (const c of candidates) {
    if (typeof c === "string" && /^https?:\/\//i.test(c)) return c;
  }
  return null;
}

function extractPostCaption(post) {
  const raw =
    post?.caption?.text || post?.caption ||
    post?.edge_media_to_caption?.edges?.[0]?.node?.text ||
    post?.accessibility_caption || "";
  return String(raw || "").trim();
}

function getInstagramRecentPosts(payload) {
  const rawEdges =
    payload?.posts || payload?.data?.posts || payload?.data?.items || payload?.items ||
    payload?.data?.user?.edge_owner_to_timeline_media?.edges ||
    payload?.user?.edge_owner_to_timeline_media?.edges ||
    payload?.data?.edge_owner_to_timeline_media?.edges || [];
  if (!Array.isArray(rawEdges) || rawEdges.length === 0) return [];

  return rawEdges
    .map((entry) => entry?.node || entry)
    .filter((post) => post && typeof post === "object")
    .slice(0, MAX_RECENT_POSTS)
    .map((post, idx) => {
      const imageUrl = extractPostImage(post);
      const caption = extractPostCaption(post);
      const likes = post?.like_count ?? post?.edge_liked_by?.count ?? post?.likes;
      const comments = post?.comment_count ?? post?.edge_media_to_comment?.count ?? post?.comments;
      return {
        index: idx + 1,
        imageUrl,
        caption,
        isVideo: Boolean(post?.is_video),
        likes: Number.isFinite(Number(likes)) ? Number(likes).toLocaleString("en-IN") : null,
        comments: Number.isFinite(Number(comments)) ? Number(comments).toLocaleString("en-IN") : null,
      };
    })
    .filter((p) => Boolean(p.imageUrl));
}

async function getInstagramProfile(username) {
  const cleanUsername = username.replace(/^@/, "").trim();
  if (!/^[a-zA-Z0-9._]{1,30}$/.test(cleanUsername)) {
    throw new Error("Username valid nahi hai. Example: /insta username");
  }
  const endpoint = new URL("https://instagram-profile-info-api.froxtdevil.workers.dev/");
  endpoint.searchParams.set("type", "profile");
  endpoint.searchParams.set("username", cleanUsername);
  const response = await fetch(endpoint, {
    headers: { "User-Agent": "Mozilla/5.0", Accept: "application/json" },
    signal: AbortSignal.timeout(25000),
  });
  if (!response.ok) throw new Error(`Profile API HTTP ${response.status}`);
  const payload = await response.json();
  if (payload?.status === "error" || payload?.success === false) {
    throw new Error(payload?.message || payload?.error || "Profile nahi mila.");
  }
  const data = payload?.data?.user || payload?.data?.profile || payload?.data || payload?.user || payload?.profile || payload;
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("API se valid profile details nahi mili.");
  }
  const pick = (...values) => values.find((v) => v !== undefined && v !== null && v !== "");
  const number = (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? n.toLocaleString("en-IN") : String(v ?? "N/A");
  };
  const yesNo = (v) => (v === true ? "Yes" : v === false ? "No" : "N/A");
  const usernameOut = pick(data.username, data.user_name, cleanUsername);
  const fullName = pick(data.full_name, data.fullName, data.name, "Not available");
  const followers = pick(data.follower_count, data.followers, data.edge_followed_by?.count);
  const following = pick(data.following_count, data.following, data.edge_follow?.count);
  const posts = pick(data.media_count, data.post_count, data.posts_count, data.edge_owner_to_timeline_media?.count);
  const bio = String(pick(data.biography, data.bio, "Not available")).replace(/\s+/g, " ").slice(0, 320);
  const verified = pick(data.is_verified, data.verified);
  const isPrivate = pick(data.is_private, data.private);
  const category = pick(data.category_name, data.category, data.business_category_name);

  const text = formatBorderCard({
    title: "📸 INSTA",
    sections: [
      {
        rows: [
          `NAME      : ${String(fullName).slice(0, 120)}`,
          `USER      : @${usernameOut}`,
          `FOLLOWERS : ${followers == null ? "N/A" : number(followers)}`,
          `FOLLOWING : ${following == null ? "N/A" : number(following)}`,
          `POSTS     : ${posts == null ? "N/A" : number(posts)}`,
          `VERIFIED  : ${yesNo(verified)}`,
          `PRIVATE   : ${yesNo(isPrivate)}`,
          ...(category ? [`CATEGORY  : ${String(category).slice(0, 100)}`] : []),
          `BIO       : ${bio}`,
        ],
      },
    ],
  });

  const rawImage = pick(
    data.profile_pic, data.profile_pic_url_hd, data.profile_pic_url,
    data.profile_picture, data.profile_picture_url, data.avatar_url, data.avatar
  );
  const image = typeof rawImage === "string" ? rawImage : pick(rawImage?.url, rawImage?.src, rawImage?.uri);
  const recentPosts = getInstagramRecentPosts(payload);
  return { text, image, recentPosts, isPrivate: isPrivate === true };
}

function getInstagramPhotoCandidates(url) {
  const candidates = [];
  const add = (value) => { if (value && !candidates.includes(value)) candidates.push(value); };
  try {
    const parsed = new URL(url);
    const largerPath = parsed.pathname.replace(/s\d+x\d+/gi, "s1080x1080");
    const largerQuery = new URL(parsed);
    for (const [key, value] of largerQuery.searchParams.entries()) {
      if (/s\d+x\d+/i.test(value)) {
        largerQuery.searchParams.set(key, value.replace(/s\d+x\d+/gi, "s1080x1080"));
      }
    }
    add(`${parsed.origin}${largerPath}${parsed.search}`);
    add(largerQuery.toString());
    add(url);
  } catch {
    add(url);
  }
  return candidates;
}

async function downloadInstagramProfilePhoto(url) {
  if (!/^https?:\/\//i.test(String(url || ""))) throw new Error("Profile photo URL valid nahi hai.");
  let lastError;
  for (const photoUrl of getInstagramPhotoCandidates(url)) {
    try {
      const response = await fetch(photoUrl, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120.0.0.0 Mobile Safari/537.36",
          Accept: "image/jpeg,image/png,image/webp,image/heic,image/*,*/*;q=0.8",
          Referer: "https://www.instagram.com/",
        },
        signal: AbortSignal.timeout(20000),
      });
      if (!response.ok) throw new Error(`Profile photo HTTP ${response.status}`);
      const contentType = (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
      if (!contentType.startsWith("image/")) throw new Error("API ne profile photo ke badle image file nahi di.");
      const buffer = Buffer.from(await response.arrayBuffer());
      if (!buffer.length || buffer.length > 10 * 1024 * 1024) throw new Error("Profile photo empty hai ya 10 MB se badi hai.");

      let mimetype = contentType;
      if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) mimetype = "image/jpeg";
      else if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) mimetype = "image/png";
      else if (buffer.length >= 12 && buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP") mimetype = "image/webp";
      else if (
        buffer.length >= 12 &&
        buffer.toString("ascii", 4, 8) === "ftyp" &&
        ["heic", "heix", "hevc", "mif1"].includes(buffer.toString("ascii", 8, 12).toLowerCase())
      ) mimetype = "image/heic";
      return { buffer, mimetype };
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error("Profile photo download nahi ho payi.");
}

async function downloadInstagramVideo(url) {
  ensureDataDir();
  const stamp = Date.now();
  const prefix = `instagram_${stamp}_`;
  const outputTemplate = path.join(DOWNLOAD_DIR, `${prefix}%(id)s.%(ext)s`);

  const printedPath = await runYtDlp([
    "--no-warnings", "--no-playlist", "--restrict-filenames",
    "-f", "best[ext=mp4]/best", "-o", outputTemplate, "--print", "after_move:filepath", url,
  ]);
  let filePath = printedPath.split(/\r?\n/).filter(Boolean).at(-1);
  if (!filePath || !fs.existsSync(filePath)) filePath = findDownloadedFileByPrefix(prefix);
  if (!filePath || !fs.existsSync(filePath)) throw new Error("Downloaded file path nahi mila.");

  const stats = fs.statSync(filePath);
  if (!stats.isFile() || stats.size === 0) {
    fs.rmSync(filePath, { force: true });
    throw new Error("Instagram ne valid video file nahi di.");
  }
  if (stats.size > MAX_VIDEO_BYTES) {
    fs.rmSync(filePath, { force: true });
    throw new Error("Video 64 MB se badi hai; WhatsApp par send nahi kar sakta.");
  }
  return filePath;
}

function pickAudioUrl(song) {
  const candidates = [song?.downloadUrl, song?.download_url, song?.more_info?.download_url, song?.more_info?.downloadUrl];
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) {
      const sorted = [...candidate].sort((a, b) => Number.parseInt(b?.quality || "0", 10) - Number.parseInt(a?.quality || "0", 10));
      const found = sorted.find((item) => /^https?:\/\//i.test(item?.url || ""));
      if (found) return found.url;
    } else if (typeof candidate === "string" && /^https?:\/\//i.test(candidate)) {
      return candidate;
    }
  }
  for (const candidate of [song?.media_url, song?.more_info?.media_url]) {
    if (typeof candidate === "string" && /^https?:\/\//i.test(candidate)) return candidate;
  }
  return null;
}

function normalizeSong(item, index = 0) {
  const imageValue = item?.image;
  const image = Array.isArray(imageValue)
    ? (imageValue.find((x) => x?.url)?.url || imageValue.at(-1)?.link || null)
    : (typeof imageValue === "string" ? imageValue : imageValue?.url || null);
  return {
    id: String(item?.id || item?.song_id || index),
    title: String(item?.title || item?.name || item?.song || "Unknown Song"),
    artist: String(item?.singers || item?.subtitle || item?.primary_artists?.map((a) => a.name).join(", ") || item?.artists?.primary?.map((a) => a.name).join(", ") || "Unknown Artist"),
    album: String(item?.album?.name || item?.album || "JioSaavn"),
    image,
    audioUrl: pickAudioUrl(item),
    duration: String(item?.duration || ""),
  };
}

async function searchJioSaavn(query) {
  const headers = { "User-Agent": "Mozilla/5.0", Accept: "application/json" };
  let raw = [];
  let apiError = null;

  try {
    const endpoint = new URL("https://music-downoader-api.froxtdevil.workers.dev/search");
    endpoint.searchParams.set("song", query);
    const response = await fetch(endpoint, { headers, signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw new Error(`Music API HTTP ${response.status}`);
    const data = await response.json();
    if (data?.status && data.status !== "success") throw new Error(data?.message || "Music API error");
    raw = data?.results || data?.data?.results || [];
  } catch (err) {
    apiError = err;
    console.error("Primary music search API:", err.message);
  }

  if (!raw.length) {
    try {
      const api = new URL("https://www.jiosaavn.com/api.php");
      api.search = new URLSearchParams({
        __call: "search.getResults", _format: "json", _marker: "0",
        cc: "in", includeMetaTags: "1", q: query,
      }).toString();
      const response = await fetch(api, { headers, signal: AbortSignal.timeout(18000) });
      if (!response.ok) throw new Error(`JioSaavn HTTP ${response.status}`);
      const data = await response.json();
      raw = data?.songs?.results || data?.songs?.data || data?.results || data?.data?.results || [];
    } catch (err) {
      console.error("JioSaavn fallback search:", err.message);
    }
  }

  const songs = raw.map(normalizeSong).filter((song) => song.title && song.title !== "Unknown Song").slice(0, 10);
  if (!songs.length) {
    if (apiError) throw new Error(`Music search API se connection/result nahi mila: ${apiError.message}`);
    throw new Error("Koi result nahi mila. Song aur singer ka naam dobara bhejo.");
  }
  return songs;
}

async function downloadSong(url) {
  const response = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(60000) });
  if (!response.ok) throw new Error(`Audio server error: ${response.status}`);
  const declaredSize = Number(response.headers.get("content-length") || 0);
  if (declaredSize > MAX_AUDIO_BYTES) throw new Error("Song file 32 MB se badi hai.");
  const buffer = Buffer.from(await response.arrayBuffer());
  if (!buffer.length) throw new Error("Audio file empty mili.");
  if (buffer.length > MAX_AUDIO_BYTES) throw new Error("Song file 32 MB se badi hai.");
  return buffer;
}

class WhatsAppSession {
  constructor(botConfig, manager) {
    this.botId = botConfig.id;
    this.phoneNumber = botConfig.phone;
    this.manager = manager;
    this.secondaryOwnerJid = botConfig.secondaryOwnerJid || null;
    this.authPath = path.join(AUTH_DIR, this.botId);
    this.sock = null;
    this.connected = false;
    this.botNumber = null;
    this.botLid = null;
    this.pairingCodeRequested = false;
    this.connecting = false;
    this.reconnectTimer = null;
    this.healthCheckTimer = null;
    this.reconnectAttempts = 0;
    this.stopped = false;
    this.processedMsgIds = new Set();
    this.processedGroupEvents = new Set();
    this.pushNames = new Map();
    this.groupMetaCache = new Map();
    this.welcomePicCache = null;
    this.musicSearchPending = new Map();
    this.musicResults = new Map();
    this.mailAccountsByAddress = new Map();
    this.lastMailByChat = new Map();

    const featureState = loadFeatureState();
    this.autoReactEmoji = featureState.autoReactEmoji;
    this.mutedByGroup = featureState.mutedByGroup;
    this.trolledUsers = new Set(featureState.trolledUsers);
    this.abuseWarningsByGroup = featureState.abuseWarningsByGroup;
    this.trollIndexByUser = new Map();
    this.txtLoopsByChat = new Map();

    this.startHealthMonitor();
  }

  persistFeatures() {
    saveFeatureState({
      autoReactEmoji: this.autoReactEmoji,
      mutedByGroup: this.mutedByGroup,
      trolledUsers: Array.from(this.trolledUsers),
      abuseWarningsByGroup: this.abuseWarningsByGroup,
    });
  }

  startHealthMonitor() {
    if (this.healthCheckTimer) clearInterval(this.healthCheckTimer);
    this.healthCheckTimer = setInterval(() => {
      if (this.stopped || this.connecting || this.reconnectTimer) return;
      const wsReady = this.sock?.ws?.readyState;
      if (this.connected && wsReady !== undefined && wsReady !== 1) {
        this.connected = false;
        this.scheduleReconnect("stale socket detected");
      } else if (!this.connected && !this.sock) {
        this.scheduleReconnect("session offline check");
      }
    }, 30000);
    this.healthCheckTimer.unref?.();
  }

  isSameParticipant(jidA, jidB) {
    if (!jidA || !jidB) return false;
    if (jidA === jidB) return true;
    const numA = extractJidNumber(jidA);
    const numB = extractJidNumber(jidB);
    return Boolean(numA && numB && numA === numB);
  }

  isBotOwner(jid) {
    if (!jid) return false;
    const candidates = [this.botNumber, this.botLid, this.manager.masterJid, this.secondaryOwnerJid].filter(Boolean);
    return candidates.some((c) => this.isSameParticipant(jid, c));
  }

  isSubadmin(jid) {
    if (!jid) return false;
    const list = loadSubadmins();
    return list.some((entry) => this.isSameParticipant(jid, entry));
  }

  addSubadmin(jid) {
    const num = extractJidNumber(jid);
    const normalized = num ? `${num}@s.whatsapp.net` : String(jid || "").trim();
    if (!normalized) return null;
    const list = loadSubadmins();
    if (!list.some((entry) => this.isSameParticipant(entry, normalized))) {
      list.push(normalized);
      saveSubadmins(list);
    }
    return normalized;
  }

  removeSubadmin(jid) {
    const list = loadSubadmins();
    const filtered = list.filter((entry) => !this.isSameParticipant(entry, jid));
    const removed = filtered.length !== list.length;
    if (removed) saveSubadmins(filtered);
    return removed;
  }

  isAdmin(jid) {
    return this.isBotOwner(jid) || this.isSubadmin(jid);
  }

  canUseModCommands(msg, sender) {
    return Boolean(msg?.key?.fromMe) || this.isAdmin(sender);
  }

  getGroupConfig(groupJid) {
    const all = loadGroupSettings();
    const cfg = all[groupJid] || {};
    return {
      allowLinks: cfg.allowLinks === true,
      antiAbuse: cfg.antiAbuse === true,
    };
  }

  setGroupConfig(groupJid, patch) {
    const all = loadGroupSettings();
    all[groupJid] = {
      allowLinks: false,
      antiAbuse: false,
      ...(all[groupJid] || {}),
      ...patch,
    };
    saveGroupSettings(all);
    return all[groupJid];
  }

  recordAbuseWarning(groupJid, userJid) {
    const key = extractJidNumber(userJid) || String(userJid || "");
    if (!this.abuseWarningsByGroup[groupJid]) {
      this.abuseWarningsByGroup[groupJid] = {};
    }
    const current = Number(this.abuseWarningsByGroup[groupJid][key] || 0) + 1;
    this.abuseWarningsByGroup[groupJid][key] = current;
    this.persistFeatures();
    return current;
  }

  resetAbuseWarning(groupJid, userJid) {
    const key = extractJidNumber(userJid) || String(userJid || "");
    if (this.abuseWarningsByGroup[groupJid]?.[key] !== undefined) {
      delete this.abuseWarningsByGroup[groupJid][key];
      this.persistFeatures();
    }
  }

  async enforceAntiAbuse(msg, chatJid, senderJid, text) {
    if (!chatJid?.endsWith("@g.us") || !senderJid || msg?.key?.fromMe) return false;
    const cfg = this.getGroupConfig(chatJid);
    if (!cfg.antiAbuse) return false;
    if (!containsAbuseLanguage(text)) return false;

    const { botIsAdmin, senderIsAdmin } = await this.checkGroupAdminRoles(chatJid, senderJid, { forceRefresh: true });
    if (senderIsAdmin || this.isAdmin(senderJid)) return false;

    const warnings = this.recordAbuseWarning(chatJid, senderJid);
    const tagNum = extractJidNumber(senderJid);

    if (warnings >= ABUSE_MAX_WARNINGS) {
      this.resetAbuseWarning(chatJid, senderJid);
      if (botIsAdmin) {
        try { await this.sock.sendMessage(chatJid, { delete: msg.key }); } catch {}
        try { await this.sock.groupParticipantsUpdate(chatJid, [senderJid], "remove"); } catch {}
      }
      await this.sock.sendMessage(chatJid, {
        text: `🚫 @${tagNum || "user"} kicked after ${ABUSE_MAX_WARNINGS - 1} warnings.`,
        mentions: [senderJid],
      }).catch(() => {});
      return true;
    }

    const warningMsg = [
      `⚠️ WARNING! (${warnings}/${ABUSE_MAX_WARNINGS - 1}) @${tagNum || "user"}`,
      "",
      "Abusive language, bad words or disrespectful behaviour will NOT be tolerated in this group. Next abuse will result in IMMEDIATE KICK.",
      "",
      "Please maintain respect and keep the group clean. 🚫",
    ].join("\n");

    await this.sock.sendMessage(
      chatJid,
      { text: warningMsg, mentions: [senderJid] },
      { quoted: msg }
    ).catch(() => {});
    return false;
  }

  isUserMutedInGroup(groupJid, userJid) {
    const list = Array.isArray(this.mutedByGroup[groupJid]) ? this.mutedByGroup[groupJid] : [];
    return list.some((entry) => this.isSameParticipant(entry, userJid));
  }

  muteUserInGroup(groupJid, userJid) {
    const num = extractJidNumber(userJid);
    const normalized = num ? `${num}@s.whatsapp.net` : String(userJid || "").trim();
    if (!normalized) return null;
    const current = Array.isArray(this.mutedByGroup[groupJid]) ? this.mutedByGroup[groupJid] : [];
    if (!current.some((entry) => this.isSameParticipant(entry, normalized))) {
      current.push(normalized);
      this.mutedByGroup[groupJid] = current;
      this.persistFeatures();
    }
    return normalized;
  }

  unmuteUserInGroup(groupJid, userJid) {
    const current = Array.isArray(this.mutedByGroup[groupJid]) ? this.mutedByGroup[groupJid] : [];
    const filtered = current.filter((entry) => !this.isSameParticipant(entry, userJid));
    const changed = filtered.length !== current.length;
    if (changed) {
      this.mutedByGroup[groupJid] = filtered;
      this.persistFeatures();
    }
    return changed;
  }

  isUserTrolled(userJid) {
    if (!userJid) return false;
    for (const entry of this.trolledUsers) {
      if (this.isSameParticipant(entry, userJid)) return true;
    }
    return false;
  }

  addTrolledUser(userJid) {
    const num = extractJidNumber(userJid);
    const normalized = num ? `${num}@s.whatsapp.net` : String(userJid || "").trim();
    if (!normalized) return null;
    if (!this.isUserTrolled(normalized)) {
      this.trolledUsers.add(normalized);
      this.persistFeatures();
    }
    return normalized;
  }

  removeTrolledUser(userJid) {
    let removed = false;
    for (const entry of Array.from(this.trolledUsers)) {
      if (this.isSameParticipant(entry, userJid)) {
        this.trolledUsers.delete(entry);
        removed = true;
      }
    }
    if (removed) this.persistFeatures();
    return removed;
  }

  nextTrollLine(userJid) {
    const key = extractJidNumber(userJid) || String(userJid || "default");
    const idx = this.trollIndexByUser.get(key) || 0;
    const line = TROLL_MESSAGES[idx % TROLL_MESSAGES.length];
    this.trollIndexByUser.set(key, idx + 1);
    return line;
  }

  stopTxtLoop(chatJid) {
    const existing = this.txtLoopsByChat.get(chatJid);
    if (!existing) return false;
    existing.active = false;
    if (existing.timer) clearTimeout(existing.timer);
    this.txtLoopsByChat.delete(chatJid);
    return true;
  }

  startTxtLoop(chatJid, textToSpam) {
    this.stopTxtLoop(chatJid);
    const state = { active: true, sent: 0, timer: null };
    this.txtLoopsByChat.set(chatJid, state);

    const tick = async () => {
      if (!state.active || this.stopped || !this.sock || !this.connected) {
        this.txtLoopsByChat.delete(chatJid);
        return;
      }
      try {
        await this.sock.sendMessage(chatJid, { text: textToSpam });
        state.sent += 1;
      } catch (err) {
        console.error(`[${this.botId}] /txt error in ${chatJid}:`, err.message);
      }
      if (state.active) {
        state.timer = setTimeout(tick, 0);
        state.timer.unref?.();
      }
    };

    tick();
  }

  scheduleReconnect(reason = "connection closed") {
    if (this.stopped || this.reconnectTimer) return;
    const waitMs = Math.min(2500 * (2 ** this.reconnectAttempts), 20000);
    this.reconnectAttempts = Math.min(this.reconnectAttempts + 1, 5);
    console.log(`[${this.botId}] ${reason}; retrying in ${Math.round(waitMs / 1000)}s...`);
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      if (this.stopped) return;
      await this.connect();
    }, waitMs);
  }

  cleanupPreviousSocket() {
    const oldSock = this.sock;
    this.sock = null;
    if (oldSock) {
      try {
        oldSock.ev?.removeAllListeners?.("connection.update");
        oldSock.ev?.removeAllListeners?.("messages.upsert");
        oldSock.ev?.removeAllListeners?.("group-participants.update");
        oldSock.ev?.removeAllListeners?.("creds.update");
        oldSock.end?.(new Error("Replacing stale socket"));
      } catch {
        // Ignore cleanup errors.
      }
    }
  }

  async getGroupMetadata(groupJid, { forceRefresh = false } = {}) {
    const cached = this.groupMetaCache.get(groupJid);
    if (!forceRefresh && cached && Date.now() - cached.ts < 60 * 1000 && cached.meta) return cached.meta;
    try {
      const meta = await this.sock?.groupMetadata?.(groupJid);
      if (meta) {
        const subject = sanitizeGroupNameForBox(meta?.subject || cached?.subject || "WhatsApp Group");
        this.groupMetaCache.set(groupJid, { subject, meta, ts: Date.now() });
        return meta;
      }
      return cached?.meta || null;
    } catch {
      return cached?.meta || null;
    }
  }

  async getGroupSubject(groupJid, { forceRefresh = false } = {}) {
    const meta = await this.getGroupMetadata(groupJid, { forceRefresh });
    if (meta?.subject) return sanitizeGroupNameForBox(meta.subject);
    return this.groupMetaCache.get(groupJid)?.subject || "WhatsApp Group";
  }

  async checkGroupAdminRoles(groupJid, senderJid, { forceRefresh = false } = {}) {
    const meta = await this.getGroupMetadata(groupJid, { forceRefresh });
    const participants = Array.isArray(meta?.participants) ? meta.participants : [];
    if (!participants.length) return { botIsAdmin: false, senderIsAdmin: false };

    const botCandidates = [this.botNumber, this.botLid].filter(Boolean);
    let botIsAdmin = false;
    let senderIsAdmin = false;

    for (const p of participants) {
      const pIds = [p?.id, p?.jid, p?.lid, p?.phoneNumber].filter(Boolean);
      const isBot = botCandidates.some((b) => pIds.some((pid) => this.isSameParticipant(b, pid)));
      const isSender = senderJid && pIds.some((pid) => this.isSameParticipant(senderJid, pid));
      const roleAdmin = p?.admin === "admin" || p?.admin === "superadmin";
      if (isBot && roleAdmin) botIsAdmin = true;
      if (isSender && roleAdmin) senderIsAdmin = true;
    }
    return { botIsAdmin, senderIsAdmin };
  }

  async resolveGroupParticipantJid(groupJid, candidateJid) {
    if (!candidateJid) return null;
    const meta = await this.getGroupMetadata(groupJid, { forceRefresh: false });
    const participants = Array.isArray(meta?.participants) ? meta.participants : [];
    for (const p of participants) {
      const pIds = [p?.id, p?.jid, p?.lid, p?.phoneNumber].filter(Boolean);
      if (pIds.some((pid) => this.isSameParticipant(candidateJid, pid))) {
        return p.jid || p.id || candidateJid;
      }
    }
    return candidateJid;
  }

  extractTargetFromReplyOrArg(msg, argText = "") {
    const context =
      msg?.message?.extendedTextMessage?.contextInfo ||
      msg?.message?.imageMessage?.contextInfo ||
      msg?.message?.videoMessage?.contextInfo ||
      msg?.message?.documentMessage?.contextInfo ||
      {};

    const mentioned = Array.isArray(context.mentionedJid) ? context.mentionedJid[0] : null;
    if (mentioned) return mentioned;

    if (context.participant) return context.participant;

    const atMatch = String(argText || "").match(/@(\d{7,15})/);
    if (atMatch?.[1]) return `${atMatch[1]}@s.whatsapp.net`;

    const digits = String(argText || "").replace(/\D/g, "");
    if (digits.length >= 10) return `${digits}@s.whatsapp.net`;
    return null;
  }

  async enforceMuteInGroup(msg, chatJid, senderJid) {
    if (!chatJid?.endsWith("@g.us") || !senderJid || msg?.key?.fromMe) return false;
    if (!this.isUserMutedInGroup(chatJid, senderJid)) return false;
    if (this.isAdmin(senderJid)) return false;

    const { botIsAdmin } = await this.checkGroupAdminRoles(chatJid, senderJid);
    if (!botIsAdmin) return false;

    try {
      await this.sock.sendMessage(chatJid, { delete: msg.key });
      return true;
    } catch (err) {
      console.error(`[${this.botId}] Mute delete failed in ${chatJid}:`, err.message);
      return false;
    }
  }

  async enforceAntiLink(msg, chatJid, senderJid) {
    if (!chatJid?.endsWith("@g.us") || !senderJid || msg?.key?.fromMe) return false;
    const botCandidates = [this.botNumber, this.botLid].filter(Boolean);
    if (botCandidates.some((b) => this.isSameParticipant(b, senderJid))) return false;

    const cfg = this.getGroupConfig(chatJid);
    if (cfg.allowLinks) return false;

    const combinedText = extractMessageTextForAntiLink(msg);
    if (!containsAnyLink(combinedText)) return false;

    const { botIsAdmin, senderIsAdmin } = await this.checkGroupAdminRoles(chatJid, senderJid);
    if (!botIsAdmin) return false;
    if (senderIsAdmin || this.isAdmin(senderJid)) return false;

    try { await this.sock.sendMessage(chatJid, { delete: msg.key }); } catch {}
    try { await this.sock.groupParticipantsUpdate(chatJid, [senderJid], "remove"); } catch { return true; }

    const tagNum = extractJidNumber(senderJid);
    await this.sock.sendMessage(chatJid, {
      text: `🚫 @${tagNum || "member"} kicked (link).`,
      mentions: [senderJid],
    }).catch(() => {});
    return true;
  }

  async applyAutoReact(msg, chatJid) {
    if (!this.autoReactEmoji || !msg?.key?.id || msg?.key?.fromMe) return;
    try {
      await this.sock.sendMessage(chatJid, {
        react: { text: this.autoReactEmoji, key: msg.key },
      });
    } catch {
      // Ignore reaction errors on unsupported messages.
    }
  }

  async getWelcomePhoto() {
    if (this.welcomePicCache && Date.now() - this.welcomePicCache.ts < 30 * 60 * 1000) {
      return this.welcomePicCache.data;
    }
    try {
      const downloaded = await downloadBufferFromUrl(WELCOME_PIC_URL, MAX_IMAGE_BYTES, "https://files.catbox.moe/");
      const data = {
        buffer: downloaded.buffer,
        mimetype: downloaded.contentType.startsWith("image/") ? downloaded.contentType : "image/jpeg",
      };
      this.welcomePicCache = { data, ts: Date.now() };
      return data;
    } catch {
      return null;
    }
  }

  async resolveParticipantTag(participantJid, fallbackPhone) {
    let resolvedJid = String(participantJid || "");
    let phoneNumber = extractJidNumber(resolvedJid);
    if (resolvedJid.endsWith("@lid") && this.sock?.onWhatsApp) {
      try {
        const numGuess = fallbackPhone || phoneNumber;
        if (numGuess) {
          const [waInfo] = await this.sock.onWhatsApp(numGuess);
          if (waInfo?.jid) {
            resolvedJid = waInfo.jid;
            phoneNumber = extractJidNumber(waInfo.jid) || phoneNumber;
          }
        }
      } catch {}
    }
    const tagNumber = phoneNumber || extractJidNumber(resolvedJid);
    return { mentionJid: resolvedJid || participantJid, mentionTag: tagNumber ? `@${tagNumber}` : "@member" };
  }

  async handleGroupParticipantsUpdate(update) {
    if (!this.sock || this.stopped) return;
    const { id: groupJid, participants, action } = update || {};
    if (!groupJid || !groupJid.endsWith("@g.us")) return;
    if (action !== "add" && action !== "invite") return;
    if (!Array.isArray(participants) || !participants.length) return;

    const groupName = await this.getGroupSubject(groupJid, { forceRefresh: true });
    const welcomePhoto = await this.getWelcomePhoto();

    for (const entry of participants) {
      const participantJid = typeof entry === "string" ? entry : (entry?.id || entry?.jid || entry?.phoneNumber || "");
      const entryPhone = typeof entry === "object" ? extractJidNumber(entry?.phoneNumber || entry?.jid) : "";
      if (!participantJid) continue;
      if (this.botNumber && extractJidNumber(participantJid) === extractJidNumber(this.botNumber)) continue;

      const eventKey = `${groupJid}:${action}:${participantJid}:${Math.floor(Date.now() / 15000)}`;
      if (this.processedGroupEvents.has(eventKey)) continue;
      this.processedGroupEvents.add(eventKey);
      if (this.processedGroupEvents.size > 4000) {
        const firstKey = this.processedGroupEvents.values().next().value;
        this.processedGroupEvents.delete(firstKey);
      }

      const info = await this.resolveParticipantTag(participantJid, entryPhone);
      const welcomeText = formatWelcomeMessage({ groupName, mentionTag: info.mentionTag });
      try {
        if (welcomePhoto?.buffer) {
          await this.sock.sendMessage(groupJid, {
            image: welcomePhoto.buffer,
            mimetype: welcomePhoto.mimetype,
            caption: welcomeText,
            mentions: [info.mentionJid],
          });
        } else {
          await this.sock.sendMessage(groupJid, { image: { url: WELCOME_PIC_URL }, caption: welcomeText, mentions: [info.mentionJid] });
        }
        await delay(500);
      } catch (err) {
        console.error(`[${this.botId}] Welcome send failed in ${groupJid}:`, err.message);
      }
    }
  }

  async connect() {
    if (this.connecting || this.stopped) return;
    this.connecting = true;

    try {
      fs.mkdirSync(this.authPath, { recursive: true });
      this.cleanupPreviousSocket();

      const { state, saveCreds } = await useMultiFileAuthState(this.authPath);
      const { version } = await fetchLatestBaileysVersion();

      const sock = makeWASocket({
        auth: state,
        logger: pino({ level: "silent" }),
        browser: Browsers.appropriate("Chrome"),
        version,
        printQRInTerminal: false,
        connectTimeoutMs: 60000,
        defaultQueryTimeoutMs: 60000,
        keepAliveIntervalMs: 20000,
        retryRequestDelayMs: 500,
        syncFullHistory: false,
        markOnlineOnConnect: false,
        maxMsgRetryCount: 0,
      });

      this.sock = sock;

      sock.ev.on("creds.update", () => {
        saveCreds().catch((err) => console.error(`[${this.botId}] Could not save creds:`, err.message));
      });

      sock.ev.on("connection.update", async (update) => {
        if (this.sock !== sock || this.stopped) return;
        const { connection, lastDisconnect } = update;

        if (connection !== "open" && !state.creds.registered && this.phoneNumber && !this.pairingCodeRequested) {
          this.pairingCodeRequested = true;
          try {
            await delay(5000);
            if (this.sock !== sock || this.stopped || state.creds.registered) return;
            const code = await sock.requestPairingCode(this.phoneNumber.replace(/\D/g, ""), process.env.WHATSAPP_PAIRING_CODE || "emoxradh");
            this.pairingCode = code;
            this.pairingCodeAt = Date.now();
            console.log(`[${this.botId}] WhatsApp pairing code generated.`);
            if (telegramBot && TELEGRAM_CHAT_ID) {
              await telegramBot.telegram.sendMessage(TELEGRAM_CHAT_ID, `WhatsApp pairing code for ${this.botId}: ${code}`).catch(() => {});
            }
          } catch (err) {
            this.pairingCodeRequested = false;
            console.error(`[${this.botId}] Pairing code error:`, err.message);
          }
        }

        if (connection === "open") {
          this.connected = true;
          this.reconnectAttempts = 0;
          this.pairingCodeRequested = false;
          const rawId = sock.user?.id || state.creds?.me?.id || "";
          const cleanUser = rawId.split(":")[0]?.split("@")[0];
          if (cleanUser) {
            this.botNumber = `${cleanUser}@s.whatsapp.net`;
            if (!this.manager.masterJid) this.manager.masterJid = this.botNumber;
          }
          const rawLid = sock.user?.lid || state.creds?.me?.lid || "";
          const cleanLid = rawLid.split(":")[0]?.split("@")[0];
          if (cleanLid) this.botLid = `${cleanLid}@lid`;
          console.log(`[${this.botId}] WhatsApp connected; saved session is active.`);
          return;
        }

        if (connection === "close") {
          this.connected = false;
          const statusCode = lastDisconnect?.error instanceof Boom
            ? lastDisconnect.error.output?.statusCode
            : lastDisconnect?.error?.output?.statusCode;
          if (statusCode === DisconnectReason.loggedOut) {
            console.error(`[${this.botId}] WhatsApp logged this device out.`);
            return;
          }
          this.sock = null;
          this.scheduleReconnect(`connection closed (code ${statusCode ?? "unknown"})`);
        }
      });

      sock.ev.on("group-participants.update", async (update) => {
        if (this.sock !== sock || this.stopped) return;
        await this.handleGroupParticipantsUpdate(update).catch((err) =>
          console.error(`[${this.botId}] Group update error:`, err?.message || err)
        );
      });

      sock.ev.on("messages.upsert", async ({ messages, type }) => {
        if (this.sock !== sock || this.stopped) return;
        if (type !== "notify" && type !== "append") return;
        for (const message of messages) {
          const senderJid = message?.key?.participant || message?.key?.remoteJid;
          if (senderJid && message?.pushName) this.pushNames.set(senderJid, String(message.pushName).trim());
          const msgId = message?.key?.id;
          if (msgId) {
            if (this.processedMsgIds.has(msgId)) continue;
            this.processedMsgIds.add(msgId);
            if (this.processedMsgIds.size > 2000) {
              const firstKey = this.processedMsgIds.values().next().value;
              this.processedMsgIds.delete(firstKey);
            }
          }
          await this.handleMessage(message).catch((err) =>
            console.error(`[${this.botId}] Unhandled message error:`, err?.message || err)
          );
        }
      });
    } catch (err) {
      console.error(`[${this.botId}] Connection error:`, err.message);
      this.scheduleReconnect("connection setup failed");
    } finally {
      this.connecting = false;
    }
  }

  async performNumberLookup(chatJid, cleanNumber) {
    const normalized = normalizePhoneTarget(cleanNumber) || String(cleanNumber || "").replace(/\D/g, "");
    if (LOCKED_NUMBERS.has(normalized)) {
      await this.sendText(chatJid, "details locked");
      return;
    }
    await this.sendText(chatJid, `🔎 ${cleanNumber} lookup...`);
    try {
      const result = await lookupNumber(cleanNumber, "auto");
      const formattedUi = formatFullLookupUi(result, cleanNumber);
      for (const chunk of splitLongMessage(formattedUi, 3500)) {
        await this.sendText(chatJid, chunk);
      }
    } catch (err) {
      await this.sendText(chatJid, `❌ Lookup failed: ${String(err?.message || err).slice(0, 350)}`);
    }
  }

  async handleMessage(msg) {
    if (!msg?.message) return;

    const chatJid = msg.key.remoteJid;
    if (!chatJid || chatJid === "status@broadcast") return;
    const sender = msg.key.fromMe
      ? this.botNumber
      : (chatJid.endsWith("@g.us") ? msg.key.participant : chatJid);

    const mutedDeleted = await this.enforceMuteInGroup(msg, chatJid, sender);
    if (mutedDeleted) return;

    const kickedForLink = await this.enforceAntiLink(msg, chatJid, sender);
    if (kickedForLink) return;

    const message =
      msg.message.conversation ||
      msg.message.extendedTextMessage?.text ||
      msg.message.imageMessage?.caption ||
      msg.message.videoMessage?.caption ||
      "";
    const text = message.trim();
    const lower = text.toLowerCase();

    const kickedForAbuse = await this.enforceAntiAbuse(msg, chatJid, sender, text);
    if (kickedForAbuse) return;

    await this.applyAutoReact(msg, chatJid);

    if (!msg.key.fromMe && sender && this.isUserTrolled(sender)) {
      const replyLine = this.nextTrollLine(sender);
      await this.sock.sendMessage(chatJid, { text: replyLine }, { quoted: msg }).catch(() => {});
    }

    try {
      if (lower === "/link") {
        if (!chatJid.endsWith("@g.us")) {
          await this.sendText(chatJid, "⚠️ Group only.");
          return;
        }
        if (!this.canUseModCommands(msg, sender)) {
          await this.sendText(chatJid, "❌ Owner/subadmin only.");
          return;
        }
        const { botIsAdmin } = await this.checkGroupAdminRoles(chatJid, sender, { forceRefresh: true });
        if (!botIsAdmin) {
          await this.sendText(chatJid, "❌ Bot admin nahi hai.");
          return;
        }
        const inviteCode = await this.sock.groupInviteCode(chatJid);
        const groupName = await this.getGroupSubject(chatJid, { forceRefresh: false });
        const linkUrl = `https://chat.whatsapp.com/${inviteCode}`;
        await this.sock.sendMessage(
          chatJid,
          {
            text: formatBorderCard({
              title: "🔗 GROUP LINK",
              sections: [{
                rows: [
                  `GROUP     : ${groupName}`,
                  `LINK      : ${linkUrl}`,
                ],
              }],
            }),
          },
          { quoted: msg }
        );
        return;
      }

      if (/^\/kick(?:\s+|$)/i.test(text)) {
        if (!chatJid.endsWith("@g.us")) {
          await this.sendText(chatJid, "⚠️ Group only.");
          return;
        }
        if (!this.canUseModCommands(msg, sender)) {
          await this.sendText(chatJid, "❌ Owner/subadmin only.");
          return;
        }
        const { botIsAdmin } = await this.checkGroupAdminRoles(chatJid, sender, { forceRefresh: true });
        if (!botIsAdmin) {
          await this.sendText(chatJid, "❌ Bot admin nahi hai.");
          return;
        }

        const arg = text.replace(/^\/kick\s*/i, "").trim();
        const rawTarget = this.extractTargetFromReplyOrArg(msg, arg);
        if (!rawTarget) {
          await this.sendText(chatJid, "⚠️ Message reply/slide karo ya /kick @tag likho.");
          return;
        }

        const targetJid = await this.resolveGroupParticipantJid(chatJid, rawTarget);
        const botCandidates = [this.botNumber, this.botLid].filter(Boolean);
        if (botCandidates.some((b) => this.isSameParticipant(b, targetJid))) {
          await this.sendText(chatJid, "⚠️ Khud ko kick nahi kar sakta.");
          return;
        }
        if (this.isBotOwner(targetJid)) {
          await this.sendText(chatJid, "⚠️ Owner ko kick nahi kar sakta.");
          return;
        }

        await this.sock.groupParticipantsUpdate(chatJid, [targetJid], "remove");
        this.groupMetaCache.delete(chatJid);
        const tagNum = extractJidNumber(targetJid);
        await this.sock.sendMessage(chatJid, {
          text: formatBorderCard({
            title: "👢 KICKED",
            sections: [{
              rows: [
                `USER      : @${tagNum || "member"}`,
                "STATUS    : 🔴 REMOVED",
              ],
            }],
          }),
          mentions: [targetJid],
        });
        return;
      }

      if (lower === "/abuseoff") {
        if (!chatJid.endsWith("@g.us")) {
          await this.sendText(chatJid, "⚠️ Group only.");
          return;
        }
        if (!this.canUseModCommands(msg, sender)) {
          await this.sendText(chatJid, "❌ Owner/subadmin only.");
          return;
        }
        this.setGroupConfig(chatJid, { antiAbuse: true });
        await this.sendText(
          chatJid,
          formatBorderCard({
            title: "🛡️ ANTI ABUSE",
            sections: [{
              rows: [
                "STATUS    : 🟢 ENABLED",
                "LIMIT     : 2 WARNINGS",
                "ACTION    : ⚡ 3RD KICK",
              ],
            }],
          })
        );
        return;
      }

      if (lower === "/abuseon") {
        if (!chatJid.endsWith("@g.us")) {
          await this.sendText(chatJid, "⚠️ Group only.");
          return;
        }
        if (!this.canUseModCommands(msg, sender)) {
          await this.sendText(chatJid, "❌ Owner/subadmin only.");
          return;
        }
        this.setGroupConfig(chatJid, { antiAbuse: false });
        await this.sendText(
          chatJid,
          formatBorderCard({
            title: "🛡️ ANTI ABUSE",
            sections: [{
              rows: [
                "STATUS    : 🔴 DISABLED",
                "MODE      : 💬 FREE CHAT",
              ],
            }],
          })
        );
        return;
      }

      if (lower === "/ping") {
        if (!this.canUseModCommands(msg, sender)) {
          await this.sendText(chatJid, "❌ Owner/subadmin only.");
          return;
        }
        const start = Date.now();
        const sent = await this.sendText(chatJid, "🏓...");
        const latency = Date.now() - start;
        if (sent?.key) {
          await this.sock.sendMessage(chatJid, {
            edit: sent.key,
            text: formatBorderCard({
              title: "⚡ PING",
              sections: [{ rows: [`LATENCY   : ${latency} ms`, "STATUS    : 🟢 ONLINE"] }],
            }),
          }).catch(() => {});
        }
        return;
      }

      if (/^\/autoreact(?:\s+|$)/i.test(text)) {
        if (!this.canUseModCommands(msg, sender)) {
          await this.sendText(chatJid, "❌ Owner/subadmin only.");
          return;
        }
        const emoji = text.replace(/^\/autoreact\s*/i, "").trim() || "🔥";
        this.autoReactEmoji = emoji;
        this.persistFeatures();
        await this.sendText(
          chatJid,
          formatBorderCard({
            title: `${emoji} AUTO REACT`,
            sections: [{
              rows: [
                "STATUS    : 🟢 ENABLED",
                `REACTION  : ${emoji}`,
                "MODE      : ⚡ AUTO",
              ],
            }],
          })
        );
        return;
      }

      if (lower === "/unreact") {
        if (!this.canUseModCommands(msg, sender)) {
          await this.sendText(chatJid, "❌ Owner/subadmin only.");
          return;
        }
        this.autoReactEmoji = null;
        this.persistFeatures();
        await this.sendText(
          chatJid,
          formatBorderCard({
            title: "AUTO REACT",
            sections: [{ rows: ["STATUS    : 🔴 DISABLED"] }],
          })
        );
        return;
      }

      if (/^\/mute(?:\s+|$)/i.test(text)) {
        if (!chatJid.endsWith("@g.us")) {
          await this.sendText(chatJid, "⚠️ Group only.");
          return;
        }
        if (!this.canUseModCommands(msg, sender)) {
          await this.sendText(chatJid, "❌ Owner/subadmin only.");
          return;
        }
        const { botIsAdmin } = await this.checkGroupAdminRoles(chatJid, sender);
        if (!botIsAdmin) {
          await this.sendText(chatJid, "❌ Bot admin nahi hai.");
          return;
        }
        const arg = text.replace(/^\/mute\s*/i, "").trim();
        const target = this.extractTargetFromReplyOrArg(msg, arg);
        if (!target) {
          await this.sendText(chatJid, "⚠️ Reply karo ya @tag.");
          return;
        }
        const saved = this.muteUserInGroup(chatJid, target);
        const tagNum = extractJidNumber(saved || target);
        await this.sock.sendMessage(chatJid, {
          text: formatBorderCard({
            title: "🔇 MUTED",
            sections: [{ rows: [`USER      : @${tagNum || "user"}`, "ACTION    : 🗑️ DELETE"] }],
          }),
          mentions: [target],
        });
        return;
      }

      if (/^\/unmute(?:\s+|$)/i.test(text)) {
        if (!chatJid.endsWith("@g.us")) {
          await this.sendText(chatJid, "⚠️ Group only.");
          return;
        }
        if (!this.canUseModCommands(msg, sender)) {
          await this.sendText(chatJid, "❌ Owner/subadmin only.");
          return;
        }
        const arg = text.replace(/^\/unmute\s*/i, "").trim();
        const target = this.extractTargetFromReplyOrArg(msg, arg);
        if (!target) {
          await this.sendText(chatJid, "⚠️ Reply karo ya @tag.");
          return;
        }
        const removed = this.unmuteUserInGroup(chatJid, target);
        const tagNum = extractJidNumber(target);
        await this.sock.sendMessage(chatJid, {
          text: formatBorderCard({
            title: "🔊 UNMUTED",
            sections: [{ rows: [`USER      : @${tagNum || "user"}`, `STATUS    : ${removed ? "🟢 OK" : "⚪ NONE"}`] }],
          }),
          mentions: [target],
        });
        return;
      }

      if (/^\/troll(?:\s+|$)/i.test(text)) {
        if (!this.canUseModCommands(msg, sender)) {
          await this.sendText(chatJid, "❌ Owner/subadmin only.");
          return;
        }
        const arg = text.replace(/^\/troll\s*/i, "").trim();
        const target = this.extractTargetFromReplyOrArg(msg, arg);
        if (!target) {
          await this.sendText(chatJid, "⚠️ Reply karo ya @tag.");
          return;
        }
        const saved = this.addTrolledUser(target);
        const tagNum = extractJidNumber(saved || target);
        await this.sock.sendMessage(chatJid, {
          text: formatBorderCard({
            title: "😈 TROLL",
            sections: [{ rows: [`TARGET    : @${tagNum || "user"}`, "STATUS    : 🟢 ENABLED"] }],
          }),
          mentions: [target],
        });
        return;
      }

      if (/^\/trolloff(?:\s+|$)/i.test(text)) {
        if (!this.canUseModCommands(msg, sender)) {
          await this.sendText(chatJid, "❌ Owner/subadmin only.");
          return;
        }
        const arg = text.replace(/^\/trolloff\s*/i, "").trim();
        const target = this.extractTargetFromReplyOrArg(msg, arg);
        if (!target) {
          this.trolledUsers.clear();
          this.persistFeatures();
          await this.sendText(chatJid, "✅ Troll OFF (all).");
          return;
        }
        this.removeTrolledUser(target);
        const tagNum = extractJidNumber(target);
        await this.sock.sendMessage(chatJid, {
          text: `✅ Troll OFF: @${tagNum || "user"}`,
          mentions: [target],
        });
        return;
      }

      if (/^\/setbio(?:\s+|$)/i.test(text)) {
        if (!chatJid.endsWith("@g.us")) {
          await this.sendText(chatJid, "⚠️ Group only.");
          return;
        }
        if (!this.canUseModCommands(msg, sender)) {
          await this.sendText(chatJid, "❌ Owner/subadmin only.");
          return;
        }
        const bioText = text.replace(/^\/setbio\s*/i, "").trim();
        if (!bioText) {
          await this.sendText(chatJid, "⚠️ /setbio <text>");
          return;
        }
        await this.sock.groupUpdateDescription(chatJid, bioText);
        this.groupMetaCache.delete(chatJid);
        await this.sendText(chatJid, "✅ Bio updated.");
        return;
      }

      if (/^\/txt(?:\s+|$)/i.test(text)) {
        if (!this.canUseModCommands(msg, sender)) {
          await this.sendText(chatJid, "❌ Owner/subadmin only.");
          return;
        }
        const spamText = text.replace(/^\/txt\s*/i, "").trim();
        if (!spamText) {
          await this.sendText(chatJid, "⚠️ /txt <text>");
          return;
        }
        this.startTxtLoop(chatJid, spamText);
        return;
      }

      if (lower === "/txtoff") {
        if (!this.canUseModCommands(msg, sender)) {
          await this.sendText(chatJid, "❌ Owner/subadmin only.");
          return;
        }
        const stopped = this.stopTxtLoop(chatJid);
        await this.sendText(chatJid, stopped ? "🛑 Loop stopped." : "ℹ️ No loop.");
        return;
      }

      if (lower === "/menupic" || lower === "+menupic") {
        if (!this.canUseModCommands(msg, sender)) {
          await this.sendText(chatJid, "❌ Owner/subadmin only.");
          return;
        }
        const context = msg.message.extendedTextMessage?.contextInfo;
        const quotedMessage = context?.quotedMessage;
        if (!quotedMessage?.imageMessage) {
          await this.sendText(chatJid, "Image par reply karke /menupic bhejo.");
          return;
        }
        const buffer = await downloadMediaMessage(
          { key: { remoteJid: chatJid, id: context.stanzaId, participant: context.participant, fromMe: false }, message: quotedMessage },
          "buffer",
          {}
        );
        ensureDataDir();
        fs.writeFileSync(MENU_PIC_FILE, buffer);
        await this.sendText(chatJid, "✅ Menu pic saved.");
        return;
      }

      if (/^\/subadmin(?:\s+|$)/i.test(text)) {
        if (!this.canUseModCommands(msg, sender)) {
          await this.sendText(chatJid, "❌ Owner/subadmin only.");
          return;
        }
        const arg = text.replace(/^\/subadmin\s*/i, "").trim();
        const target = this.extractTargetFromReplyOrArg(msg, arg);
        if (!target) {
          await this.sendText(chatJid, "⚠️ Reply karo ya @tag.");
          return;
        }
        const saved = this.addSubadmin(target);
        const tagNum = extractJidNumber(saved || target);
        await this.sock.sendMessage(chatJid, {
          text: formatBorderCard({
            title: "👑 SUBADMIN",
            sections: [{ rows: [`USER      : @${tagNum || "user"}`, "STATUS    : 🟢 ADDED"] }],
          }),
          mentions: [target],
        });
        return;
      }

      if (/^\/-sub(?:\s+|$)/i.test(text)) {
        if (!this.canUseModCommands(msg, sender)) {
          await this.sendText(chatJid, "❌ Owner/subadmin only.");
          return;
        }
        const arg = text.replace(/^\/-sub\s*/i, "").trim();
        const target = this.extractTargetFromReplyOrArg(msg, arg);
        if (!target) {
          await this.sendText(chatJid, "⚠️ Reply karo ya @tag.");
          return;
        }
        const removed = this.removeSubadmin(target);
        const tagNum = extractJidNumber(target);
        await this.sock.sendMessage(chatJid, {
          text: formatBorderCard({
            title: "👑 SUBADMIN",
            sections: [{ rows: [`USER      : @${tagNum || "user"}`, `STATUS    : ${removed ? "🔴 REMOVED" : "⚪ NONE"}`] }],
          }),
          mentions: [target],
        });
        return;
      }

      if (lower === "/linkon" || lower === "/linkoff") {
        if (!chatJid.endsWith("@g.us")) {
          await this.sendText(chatJid, "⚠️ Group only.");
          return;
        }
        if (!this.canUseModCommands(msg, sender)) {
          await this.sendText(chatJid, "❌ Owner/subadmin only.");
          return;
        }
        const allowLinks = lower === "/linkon";
        this.setGroupConfig(chatJid, { allowLinks });
        await this.sendText(
          chatJid,
          formatBorderCard({
            title: "🔗 ANTI LINK",
            sections: [{
              rows: [
                `STATUS    : ${allowLinks ? "🟢 ALLOWED" : "🔴 BLOCKED"}`,
                `ACTION    : ${allowLinks ? "💬 OPEN" : "⚡ KICK"}`,
              ],
            }],
          })
        );
        return;
      }

      if (lower === "/mail") {
        await this.sendText(chatJid, "✉️ Creating mail...");
        const account = await createMailTmAccount();
        this.mailAccountsByAddress.set(account.address.toLowerCase(), account);
        this.lastMailByChat.set(chatJid, account.address);
        await this.sendText(
          chatJid,
          formatBorderCard({
            title: "✉️ TEMP MAIL",
            sections: [{
              rows: [
                `EMAIL     : ${account.address}`,
                `PASS      : ${account.password}`,
                "CMDS      : /mailinbox /mailcode /maildel",
              ],
            }],
          })
        );
        return;
      }

      if (/^\/mailinbox(?:\s+|$)/i.test(text)) {
        const argEmail = text.replace(/^\/mailinbox\s*/i, "").trim().toLowerCase();
        const address = argEmail || this.lastMailByChat.get(chatJid);
        const account = address ? this.mailAccountsByAddress.get(address.toLowerCase()) : null;
        if (!account) {
          await this.sendText(chatJid, "⚠️ Pehle /mail bhejo.");
          return;
        }
        const messages = await fetchMailTmMessages(account.token);
        if (!messages.length) {
          await this.sendText(chatJid, `📭 Empty (${account.address}).`);
          return;
        }
        await this.sendText(
          chatJid,
          formatBorderCard({
            title: `📥 INBOX (${messages.length})`,
            sections: [{
              rows: messages.slice(0, 6).map((m, i) => `#${i + 1} ${m.from?.address || "?"}: ${m.subject || "(no subject)"}`),
            }],
          })
        );
        return;
      }

      if (/^\/mailcode(?:\s+|$)/i.test(text)) {
        const argEmail = text.replace(/^\/mailcode\s*/i, "").trim().toLowerCase();
        const address = argEmail || this.lastMailByChat.get(chatJid);
        const account = address ? this.mailAccountsByAddress.get(address.toLowerCase()) : null;
        if (!account) {
          await this.sendText(chatJid, "⚠️ Pehle /mail bhejo.");
          return;
        }
        const messages = await fetchMailTmMessages(account.token);
        const found = extractOtpFromMessages(messages);
        if (!found) {
          await this.sendText(chatJid, `⏳ No OTP yet (${account.address}).`);
          return;
        }
        await this.sendText(
          chatJid,
          formatBorderCard({
            title: "🔐 OTP CODE",
            sections: [{ rows: [`CODE      : ${found.code}`, `SUBJECT   : ${found.subject}`] }],
          })
        );
        return;
      }

      if (/^\/maildel(?:\s+|$)/i.test(text)) {
        const argEmail = text.replace(/^\/maildel\s*/i, "").trim().toLowerCase();
        const address = argEmail || this.lastMailByChat.get(chatJid);
        const account = address ? this.mailAccountsByAddress.get(address.toLowerCase()) : null;
        if (!account) {
          await this.sendText(chatJid, "⚠️ No active mail.");
          return;
        }
        await deleteMailTmAccount(account.token);
        this.mailAccountsByAddress.delete(account.address.toLowerCase());
        if (this.lastMailByChat.get(chatJid) === account.address) this.lastMailByChat.delete(chatJid);
        await this.sendText(chatJid, `✅ Deleted: ${account.address}`);
        return;
      }

      if (/^\/snap(?:\s+|$)/i.test(text)) {
        const username = text.replace(/^\/snap\s*/i, "").trim();
        if (!username) {
          await this.sendText(chatJid, "Example: /snap djkhaled305");
          return;
        }
        await this.sendText(chatJid, `🔎 ${username.replace(/^@/, "")}...`);
        try {
          const snap = await getSnapchatCompleteData(username);
          if (snap.profileImage) {
            try {
              const { buffer, mimetype } = await downloadBufferFromUrl(snap.profileImage, MAX_IMAGE_BYTES);
              await this.sock.sendMessage(chatJid, {
                image: buffer,
                mimetype: mimetype.startsWith("image/") ? mimetype : "image/jpeg",
                caption: snap.profileCaption,
              }, { quoted: msg });
            } catch {
              await this.sendText(chatJid, snap.profileCaption);
            }
          } else {
            await this.sendText(chatJid, snap.profileCaption);
          }

          for (const item of snap.mediaQueue) {
            try {
              if (item.kind === "video") {
                const { buffer } = await downloadBufferFromUrl(item.url, MAX_VIDEO_BYTES);
                await this.sock.sendMessage(chatJid, { video: buffer, mimetype: "video/mp4", caption: item.caption });
              } else {
                const { buffer, mimetype } = await downloadBufferFromUrl(item.url, MAX_IMAGE_BYTES);
                await this.sock.sendMessage(chatJid, {
                  image: buffer,
                  mimetype: mimetype.startsWith("image/") ? mimetype : "image/jpeg",
                  caption: item.caption,
                });
              }
              await delay(700);
            } catch (mediaErr) {
              if (item.kind === "video" && item.fallbackImage) {
                try {
                  const { buffer, mimetype } = await downloadBufferFromUrl(item.fallbackImage, MAX_IMAGE_BYTES);
                  await this.sock.sendMessage(chatJid, {
                    image: buffer,
                    mimetype: mimetype.startsWith("image/") ? mimetype : "image/jpeg",
                    caption: `${item.caption} (thumb)`,
                  });
                } catch {
                  console.error("Snapchat fallback thumb error:", mediaErr.message);
                }
              }
            }
          }
        } catch (err) {
          await this.sendText(chatJid, `❌ Snapchat failed: ${String(err?.message || err).slice(0, 350)}`);
        }
        return;
      }

      const pinterestMatch = text.match(/https?:\/\/(?:www\.|m\.|in\.)?(?:pinterest\.[a-z.]+\/[^\s]+|pin\.it\/[^\s]+)/i);
      if (pinterestMatch) {
        const url = pinterestMatch[0].replace(/[),.]+$/, "");
        if (!isPinterestUrl(url)) {
          await this.sendText(chatJid, "❌ Invalid Pinterest link.");
          return;
        }
        const status = await this.sendText(chatJid, "⏳ Fetching Pinterest...");
        let media = null;
        try {
          media = await downloadPinterestMedia(url);
          if (media.kind === "video") {
            await this.sock.sendMessage(chatJid, { video: fs.readFileSync(media.filePath), mimetype: "video/mp4", caption: "Pinterest" }, { quoted: msg });
          } else {
            await this.sock.sendMessage(chatJid, { image: fs.readFileSync(media.filePath), mimetype: media.mimetype, caption: "Pinterest" }, { quoted: msg });
          }
          if (status?.key) await this.sock.sendMessage(chatJid, { delete: status.key }).catch(() => {});
        } catch (err) {
          await this.sendText(chatJid, `❌ ${err.message.slice(0, 350)}`);
        } finally {
          if (media?.filePath && fs.existsSync(media.filePath)) fs.rmSync(media.filePath, { force: true });
        }
        return;
      }

      const instagramMatch = text.match(/https?:\/\/(?:www\.|m\.)?instagram\.com\/[^\s]+/i);
      if (instagramMatch) {
        const url = instagramMatch[0].replace(/[),.]+$/, "");
        if (!isInstagramUrl(url)) {
          await this.sendText(chatJid, "❌ Invalid Instagram link.");
          return;
        }
        const status = await this.sendText(chatJid, "⏳ Fetching Instagram...");
        let filePath;
        try {
          filePath = await downloadInstagramVideo(url);
          await this.sock.sendMessage(chatJid, { video: fs.readFileSync(filePath), mimetype: "video/mp4", caption: "Instagram" }, { quoted: msg });
          if (status?.key) await this.sock.sendMessage(chatJid, { delete: status.key }).catch(() => {});
        } catch (err) {
          await this.sendText(chatJid, `❌ ${err.message.slice(0, 400)}`);
        } finally {
          if (filePath && fs.existsSync(filePath)) fs.rmSync(filePath, { force: true });
        }
        return;
      }

      if (lower === "+menu") {
        const menuImage = fs.existsSync(MENU_PIC_FILE) ? fs.readFileSync(MENU_PIC_FILE) : null;
        if (menuImage?.length) {
          await this.sock.sendMessage(chatJid, { image: menuImage, caption: menuText }, { quoted: msg });
        } else {
          await this.sock.sendMessage(chatJid, { image: { url: DEFAULT_MENU_PIC }, caption: menuText }, { quoted: msg });
        }
        return;
      }

      if (/^\/num(?:\s+|$)/i.test(text)) {
        const rawTarget = text.replace(/^\/num\s*/i, "").trim();
        const cleanNumber = normalizePhoneTarget(rawTarget);
        if (!cleanNumber) {
          await this.sendText(chatJid, "Example: /num 9820112233");
          return;
        }
        await this.performNumberLookup(chatJid, cleanNumber);
        return;
      }

      const directNumber = extractStandalonePhoneNumber(text);
      if (directNumber && !this.musicSearchPending.get(chatJid)) {
        await this.performNumberLookup(chatJid, directNumber);
        return;
      }

      if (/^\/insta(?:\s+|$)/i.test(text)) {
        const username = text.replace(/^\/insta\s*/i, "").trim();
        if (!username) {
          await this.sendText(chatJid, "Example: /insta Sumit_Sharma2");
          return;
        }
        await this.sendText(chatJid, `🔎 @${username.replace(/^@/, "")}...`);
        try {
          const profile = await getInstagramProfile(username);
          if (profile.image && /^https?:\/\//i.test(profile.image)) {
            try {
              const photo = await downloadInstagramProfilePhoto(profile.image);
              await this.sock.sendMessage(chatJid, { image: photo.buffer, mimetype: photo.mimetype, caption: profile.text }, { quoted: msg });
            } catch (photoError) {
              await this.sendText(chatJid, `${profile.text}\n⚠️ Photo: ${photoError.message}`);
            }
          } else {
            await this.sendText(chatJid, profile.text);
          }

          if (profile.recentPosts?.length) {
            for (const post of profile.recentPosts) {
              const captionLines = [
                `Post #${post.index}${post.isVideo ? " (Video)" : ""}`,
                ...(post.likes ? [`Likes: ${post.likes}`] : []),
                ...(post.comments ? [`Comments: ${post.comments}`] : []),
                ...(post.caption ? [post.caption.slice(0, 300)] : []),
              ];
              try {
                const postPhoto = await downloadInstagramProfilePhoto(post.imageUrl);
                if (postPhoto.mimetype !== "image/heic") {
                  await this.sock.sendMessage(chatJid, { image: postPhoto.buffer, mimetype: postPhoto.mimetype, caption: captionLines.join("\n") });
                }
                await delay(800);
              } catch {}
            }
          }
        } catch (err) {
          await this.sendText(chatJid, `❌ ${err.message.slice(0, 350)}`);
        }
        return;
      }

      if (lower === "+song" || lower.startsWith("+song ")) {
        const query = text.replace(/^\+song\s*/i, "").trim();
        if (!query) {
          this.musicSearchPending.set(chatJid, true);
          await this.sendText(chatJid, "🎵 Song naam bhejo:");
          return;
        }
        this.musicSearchPending.delete(chatJid);
        await this.sendText(chatJid, `🔎 “${query}”...`);
        const songs = await searchJioSaavn(query);
        this.musicResults.set(chatJid, songs);
        const rows = songs.map((song, i) => `${i + 1}. ${song.title} — ${song.artist}${song.duration ? ` (${song.duration})` : ""}`);
        await this.sendText(chatJid, formatBorderCard({ title: "🎵 SONGS", sections: [{ rows: [...rows, "REPLY     : NUMBER"] }] }));
        return;
      }

      if (this.musicSearchPending.get(chatJid) && text && !text.startsWith("+")) {
        this.musicSearchPending.delete(chatJid);
        await this.sendText(chatJid, `🔎 “${text}”...`);
        const songs = await searchJioSaavn(text);
        this.musicResults.set(chatJid, songs);
        const rows = songs.map((song, i) => `${i + 1}. ${song.title} — ${song.artist}${song.duration ? ` (${song.duration})` : ""}`);
        await this.sendText(chatJid, formatBorderCard({ title: "🎵 SONGS", sections: [{ rows: [...rows, "REPLY     : NUMBER"] }] }));
        return;
      }

      if (/^\d{1,2}$/.test(text)) {
        const songs = this.musicResults.get(chatJid);
        const index = Number(text) - 1;
        if (songs && index >= 0 && index < songs.length) {
          const chosen = songs[index];
          if (!chosen.audioUrl) {
            await this.sendText(chatJid, `❌ No audio URL for ${chosen.title}.`);
            return;
          }
          await this.sendText(chatJid, `⬇️ ${chosen.title}...`);
          const audio = await downloadSong(chosen.audioUrl);
          await this.sock.sendMessage(
            chatJid,
            { audio, mimetype: "audio/mp4", fileName: `${chosen.title.replace(/[\\/:*?"<>|]/g, "_").slice(0, 80)}.mp4`, ptt: false },
            { quoted: msg }
          );
          return;
        }
      }

      if (lower.startsWith("+insta")) {
        const url = text.slice(6).trim();
        if (!url || !isInstagramUrl(url)) {
          await this.sendText(chatJid, "Valid Instagram link bhejo.");
          return;
        }
        const status = await this.sendText(chatJid, "⏳ Fetching...");
        let filePath;
        try {
          filePath = await downloadInstagramVideo(url);
          await this.sock.sendMessage(chatJid, { video: fs.readFileSync(filePath), mimetype: "video/mp4", caption: "Instagram" }, { quoted: msg });
          if (status?.key) await this.sock.sendMessage(chatJid, { delete: status.key }).catch(() => {});
        } catch (err) {
          await this.sendText(chatJid, `❌ ${err.message.slice(0, 400)}`);
        } finally {
          if (filePath && fs.existsSync(filePath)) fs.rmSync(filePath, { force: true });
        }
        return;
      }
    } catch (err) {
      console.error("Message handler error:", err);
      await this.sendText(chatJid, `❌ Error: ${String(err?.message || err).slice(0, 350)}`);
    }
  }

  async sendText(jid, text) {
    if (!this.sock) return null;
    try {
      return await this.sock.sendMessage(jid, { text });
    } catch (err) {
      console.error("WhatsApp send error:", err.message);
      this.connected = false;
      this.scheduleReconnect("send failed");
      return null;
    }
  }
}

class BotManager {
  constructor() {
    this.sessions = new Map();
    this.masterJid = null;
  }


  async initializeForWeb() {
    ensureDataDir();
    const bots = loadBots();
    for (const config of bots) {
      const session = new WhatsAppSession(config, this);
      this.sessions.set(config.id, session);
      await session.connect();
    }
  }

  async reconnectAll() {
    const results = [];
    for (const session of this.sessions.values()) {
      if (session.connected || session.connecting) {
        results.push({ id: session.botId, status: session.connected ? "online" : "connecting" });
        continue;
      }
      if (session.reconnectTimer) {
        clearTimeout(session.reconnectTimer);
        session.reconnectTimer = null;
      }
      session.stopped = false;
      session.pairingCodeRequested = false;
      await session.connect();
      results.push({ id: session.botId, status: "started" });
    }
    return results;
  }

  async addSession(phone) {
    const cleanPhone = String(phone || "").replace(/\D/g, "");
    if (cleanPhone.length < 8 || cleanPhone.length > 15) {
      throw new Error("Enter a valid phone number with country code.");
    }
    const id = `Sub_Bot_${Date.now()}`;
    const bots = loadBots();
    bots.push({ id, phone: cleanPhone });
    saveBots(bots);
    const session = new WhatsAppSession({ id, phone: cleanPhone }, this);
    this.sessions.set(id, session);
    await session.connect();
    return id;
  }

}

export { BotManager, WhatsAppSession };
