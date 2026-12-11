// ─────────────────────────────────────────────────────────────────────────────
// 너굴라이언트 - 메인 프로세스
// Nova Client 의 로그인(msmc) · 자바/Fabric 준비 · 실행(mclc) · servers.dat 코드를 가져와
// 너굴마을(mcng.kr, 26.1.2 Fabric) 하나만 쓰도록 줄인 버전.
// 계정 서버 같은 건 없고, 모든 데이터는 이 PC 의 %APPDATA%\Nugulient 에만 저장됩니다.
// ─────────────────────────────────────────────────────────────────────────────
const { app, BrowserWindow, ipcMain, shell, dialog, clipboard, powerMonitor, safeStorage, nativeImage } = require("electron");
const crypto = require("crypto");
const os = require("os");
const path = require("path");
const fs = require("fs");
const fsp = fs.promises;
const net = require("net");
const dns = require("dns").promises;
const fetch = require("node-fetch");
const AdmZip = require("adm-zip");
const MODCOMPAT = require("./modcompat");
const extractZip = require("extract-zip");
const tar = require("tar");
const Store = require("electron-store");
const { Auth, tokenUtils } = require("msmc");
const { Client } = require("minecraft-launcher-core");
const MclcHandler = require("minecraft-launcher-core/components/handler");

const {
  SERVER,
  IMAGES,
  LINKS,
  CONTENTS,
  WIKI_SECTIONS,
  NEOGUL_MODS,
  NEOGUL_RESOURCEPACK,
  MANGO_PICKS,
} = require("./catalog");
const COSMETICS = require("./src/cosmetics");
const { autoUpdater } = require("electron-updater");

const APP_VERSION = require("./package.json").version;
const USER_AGENT = `Sil2ntium7012/nugulient/${APP_VERSION}`;
const MODRINTH = "https://api.modrinth.com/v2";

// ─── 폴더 ────────────────────────────────────────────────────────────────────
// 개발 중(npm start)에는 -Dev 폴더를 써서 설치본과 섞이지 않게 함 (노바클과 같은 방식)
const ROOT = path.join(app.getPath("appData"), app.isPackaged ? "Nugulient" : "Nugulient-Dev");
const GAME_DIR = path.join(ROOT, "minecraft");
const DIRS = {
  mod: path.join(GAME_DIR, "mods"),
  resourcepack: path.join(GAME_DIR, "resourcepacks"),
  shader: path.join(GAME_DIR, "shaderpacks"),
};
for (const d of [ROOT, GAME_DIR, ...Object.values(DIRS)]) fs.mkdirSync(d, { recursive: true });

const store = new Store({ cwd: ROOT });

// ─── 암호화 저장소 (계정 · 보관함 · 뽑기 기록) ─────────────────────────────────
// config.json 은 누구나 메모장으로 열어 고칠 수 있어서, 고치면 안 되는 것만 secure.dat 에
// AES-256-GCM 으로 암호화해서 따로 저장한다.
//  - 열쇠는 설치할 때 무작위로 만들고, 윈도우 계정 보호(DPAPI, Electron safeStorage)로 감싸서
//    보관한다 → 다른 PC 로 파일을 복사해 가도 안 열리고, 열쇠 없이는 내용을 볼 수도 없다.
//  - GCM 은 한 글자라도 바뀌면 열리지 않는다 → 고친 흔적이 있으면 보관함을 초기화한다.
const SECURE_FILE = path.join(ROOT, "secure.dat");
const SECURE_AAD = Buffer.from("nugulient-secure-v1");
const SECURE_KEYS = ["account", "collection", "skipNova"]; // 예전엔 config.json 에 평문으로 있던 것들
let secureKey = null;
let secureData = null;
let secureTampered = false;

function getSecureKey() {
  if (secureKey) return secureKey;
  // 앱 안에 박힌 값과 섞어서, 감싼 열쇠를 꺼내더라도 그것만으로는 바로 못 쓰게 함
  const pepper = (raw) => crypto.createHmac("sha256", "nugulient::secure::pepper::v1").update(raw).digest();
  const fallback = () => pepper(Buffer.from(`${os.hostname()}|${os.userInfo().username}|${app.getPath("appData")}`));
  const canProtect = (() => { try { return safeStorage.isEncryptionAvailable(); } catch (_) { return false; } })();
  const blob = store.get("secureKey");
  if (blob?.dpapi && canProtect) {
    try { secureKey = pepper(Buffer.from(safeStorage.decryptString(Buffer.from(blob.data, "base64")), "base64")); }
    catch (err) { log("[암호화] 열쇠를 열지 못함: " + (err?.message || err)); }
  } else if (blob && !blob.dpapi) {
    secureKey = fallback();
  }
  if (!secureKey) {
    if (canProtect) {
      const raw = crypto.randomBytes(32);
      store.set("secureKey", { dpapi: true, data: safeStorage.encryptString(raw.toString("base64")).toString("base64") });
      secureKey = pepper(raw);
    } else {
      store.set("secureKey", { dpapi: false });
      secureKey = fallback();
    }
  }
  return secureKey;
}

function loadSecure() {
  if (secureData) return secureData;
  secureData = {};
  if (fs.existsSync(SECURE_FILE)) {
    try {
      const box = JSON.parse(fs.readFileSync(SECURE_FILE, "utf8"));
      const d = crypto.createDecipheriv("aes-256-gcm", getSecureKey(), Buffer.from(box.iv, "base64"));
      d.setAAD(SECURE_AAD);
      d.setAuthTag(Buffer.from(box.tag, "base64"));
      const plain = Buffer.concat([d.update(Buffer.from(box.data, "base64")), d.final()]);
      secureData = JSON.parse(plain.toString("utf8"));
    } catch (err) {
      // 고쳤거나, 다른 PC 에서 가져왔거나, 열쇠가 바뀜 → 믿을 수 없으니 버리고 새로 시작
      secureTampered = true;
      log("[암호화] secure.dat 을 열지 못해 초기화함 (변조 또는 다른 PC 파일): " + (err?.message || err));
      try { fs.renameSync(SECURE_FILE, SECURE_FILE + `.broken-${Date.now()}`); } catch (_) {}
      secureData = {};
    }
  }
  // 예전 버전이 config.json 에 평문으로 남긴 값은 한 번만 옮기고 지움
  let moved = false;
  for (const k of SECURE_KEYS) {
    if (store.has(k)) {
      if (secureData[k] === undefined && !secureTampered) secureData[k] = store.get(k);
      store.delete(k);
      moved = true;
    }
  }
  if (moved) saveSecure();
  return secureData;
}

function saveSecure() {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", getSecureKey(), iv);
  c.setAAD(SECURE_AAD);
  const data = Buffer.concat([c.update(JSON.stringify(secureData || {}), "utf8"), c.final()]);
  const box = { v: 1, iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), data: data.toString("base64") };
  const tmp = SECURE_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(box));
  fs.renameSync(tmp, SECURE_FILE);
}

const secure = {
  get: (k) => loadSecure()[k],
  set: (k, v) => { loadSecure()[k] = v; saveSecure(); },
  delete: (k) => { const d = loadSecure(); if (k in d) { delete d[k]; saveSecure(); } },
};
const LOG_PATH = path.join(ROOT, "launcher.log");

// 로그가 너무 커지면(게임 출력까지 다 들어감) 켤 때 한 번 예전 것으로 넘김
try {
  if (fs.existsSync(LOG_PATH) && fs.statSync(LOG_PATH).size > 20 * 1024 * 1024) fs.renameSync(LOG_PATH, LOG_PATH.replace(/\.log$/, ".old.log"));
} catch (_) {}
function log(msg) {
  try {
    const t = String(msg);
    if (/^\[(실행|자바|debug|내장 모드|호환 검사|버전 맞추기|진단|로그인|가져오기)\]|^게임 종료/.test(t)) { launcherTail.push(t.slice(0, 300)); if (launcherTail.length > 60) launcherTail.shift(); }
  } catch (_) {}
  try {
    fs.appendFileSync(LOG_PATH, `[${new Date().toISOString()}] ${msg}\n`);
  } catch (_) {}
}
process.on("uncaughtException", (e) => log("[예외] " + (e?.stack || e)));
process.on("unhandledRejection", (e) => log("[거부] " + (e?.stack || e)));

const DEFAULT_SETTINGS = {
  memoryGB: 4,
  width: 1280,
  height: 720,
  fullscreen: false,
  hideOnLaunch: true,
  baseMode: "gray", // "gray" | "white"
  font: "suit",
  fontSize: 14,
};
function getSettings() {
  return { ...DEFAULT_SETTINGS, ...(store.get("settings") || {}) };
}

// ─── mclc 동시 다운로드 제한 (노바클 24-181차 그대로) ─────────────────────────
// 에셋 수천 개를 한꺼번에 열다가 윈도우 파일 핸들 한도(EMFILE)에 걸려 죽는 걸 막음
const MCLC_MAX_PARALLEL = 12;
let mclcActive = 0;
const mclcWaiting = [];
const mclcAcquire = () =>
  mclcActive < MCLC_MAX_PARALLEL ? (mclcActive++, Promise.resolve()) : new Promise((r) => mclcWaiting.push(r));
function mclcRelease() {
  const next = mclcWaiting.shift();
  if (next) next();
  else mclcActive--;
}
const origDownloadAsync = MclcHandler.prototype.downloadAsync;
MclcHandler.prototype.downloadAsync = async function (url, dir, name, retry, type) {
  if (retry !== true) return origDownloadAsync.call(this, url, dir, name, retry, type);
  await mclcAcquire();
  try {
    return await origDownloadAsync.call(this, url, dir, name, retry, type);
  } finally {
    mclcRelease();
  }
};
if (typeof MclcHandler.prototype.checkSum === "function") {
  const origCheckSum = MclcHandler.prototype.checkSum;
  MclcHandler.prototype.checkSum = async function (...args) {
    await mclcAcquire();
    try {
      return await origCheckSum.apply(this, args);
    } finally {
      mclcRelease();
    }
  };
}

// ─── 창 ──────────────────────────────────────────────────────────────────────
let mainWindow = null;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    resizable: false,
    maximizable: false,
    frame: false,
    backgroundColor: "#15110d",
    show: false,
    icon: path.join(__dirname, "build", "icon.png"),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  mainWindow.setMenuBarVisibility(false);
  mainWindow.loadFile(path.join(__dirname, "src", "index.html"));
  mainWindow.once("ready-to-show", () => mainWindow.show());
  // 게임이 켜져 있는 동안 창을 닫으면 끄지 않고 숨겨만 둠: 런처가 꺼지면 게임 안의
  // [세션 새로고침 후 재접속] · 듣고 있는 노래 · 모드 미리 받기가 전부 멈춤. 게임을 끄면 그때 같이 꺼짐.
  mainWindow.on("close", (e) => {
    if ((gameProcess || launching) && !quittingForReal) {
      e.preventDefault();
      closedWhileGame = true;
      mainWindow.hide();
      log("[창] 게임 중이라 창만 숨김 (게임을 끄면 런처도 꺼짐)");
    }
  });
  // 화면 안의 링크는 전부 외부 브라우저로
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    openExternalSafe(url);
    return { action: "deny" };
  });
  mainWindow.webContents.on("will-navigate", (e, url) => {
    if (!url.startsWith("file://")) {
      e.preventDefault();
      openExternalSafe(url);
    }
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    closedWhileGame = false; // 다시 열었으면 게임을 꺼도 런처는 남김
  });
  app.on("before-quit", () => { quittingForReal = true; });
  app.whenReady().then(() => {
    createWindow();
    setupAutoUpdate();
    startCookSchedule();
    startSiteInfoSchedule();
    startBuiltinModSchedule();
  });
  app.on("window-all-closed", () => { if (!gameProcess || quittingForReal) app.quit(); });
  app.on("will-quit", () => { try { stopNowPlayingBridge(); } catch (_) {} });
}

function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}
function progress(stage, pct, text) {
  send("launch:progress", { stage, pct: Math.max(0, Math.min(100, Math.round(pct))), text });
}

// 외부 링크는 아는 주소만 연다
const SAFE_HOSTS = ["mcng.kr", "github.com", "discord.com", "discord.gg", "minelist.kr", "modrinth.com", "namemc.com", "www.minecraft.net", "minecraft.net"];
function openExternalSafe(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== "https:") return false;
    const ok = SAFE_HOSTS.some((h) => u.hostname === h || u.hostname.endsWith("." + h));
    if (!ok) return false;
    shell.openExternal(u.toString());
    return true;
  } catch (_) {
    return false;
  }
}

ipcMain.handle("app:info", () => ({
  version: APP_VERSION,
  server: SERVER,
  images: IMAGES,
  links: LINKS,
  contents: CONTENTS,
  wikiSections: WIKI_SECTIONS,
  gameDir: GAME_DIR,
}));
ipcMain.on("win:minimize", () => mainWindow?.minimize());
ipcMain.on("win:close", () => mainWindow?.close());
ipcMain.handle("open:external", (_e, url) => openExternalSafe(url));
ipcMain.handle("open:folder", (_e, which) => {
  const extra = { root: GAME_DIR, screenshots: path.join(GAME_DIR, "screenshots"), logs: path.join(GAME_DIR, "logs"), launcher: ROOT };
  const target = extra[which] || DIRS[which] || GAME_DIR;
  fs.mkdirSync(target, { recursive: true });
  return shell.openPath(target);
});

// ─── 기능: 스크린샷 · 리소스팩 깨짐 해결 ─────────────────────────────────────
ipcMain.handle("tools:screenshots", async () => {
  const dir = path.join(GAME_DIR, "screenshots");
  const names = (await fsp.readdir(dir).catch(() => [])).filter((n) => /\.png$/i.test(n));
  const withTime = await Promise.all(names.map(async (n) => ({ n, t: (await fsp.stat(path.join(dir, n)).catch(() => ({ mtimeMs: 0 }))).mtimeMs })));
  withTime.sort((a, b) => b.t - a.t);
  return withTime.slice(0, 24).map(({ n, t }) => {
    let thumb = null;
    try { thumb = nativeImage.createFromPath(path.join(dir, n)).resize({ width: 320 }).toDataURL(); } catch (_) {}
    return { name: n, at: t, thumb };
  });
});
ipcMain.handle("tools:open-screenshot", (_e, name) => shell.openPath(path.join(GAME_DIR, "screenshots", path.basename(String(name)))));
// 위키 안내대로: downloads 폴더(서버 리소스팩이 받아지는 곳)를 지우면 다음 접속 때 새로 받음
ipcMain.handle("tools:clear-rp-cache", async () => {
  if (gameProcess) return { ok: false, error: "게임을 끈 다음에 해 주십시오." };
  const dir = path.join(GAME_DIR, "downloads");
  if (!fs.existsSync(dir)) return { ok: true, empty: true };
  await fsp.rm(dir, { recursive: true, force: true });
  log("[기능] 서버 리소스팩 캐시(downloads) 삭제");
  return { ok: true };
});
// ─── 정보 수집 동의 (너굴마을 안내: 이용자 수 확인을 위해 게임 실행 정보 수집) ──────
// 동의해야 PLAY 가 됨. 안내 문구가 바뀌면 CONSENT_VERSION 을 올려서 다시 묻기.
const CONSENT_VERSION = 1;
const consentOk = () => (store.get("consent")?.version || 0) >= CONSENT_VERSION;
ipcMain.handle("consent:get", () => ({ ok: consentOk(), at: store.get("consent")?.at || 0 }));
ipcMain.handle("consent:set", (_e, agree) => {
  if (agree) store.set("consent", { version: CONSENT_VERSION, at: Date.now() });
  else store.delete("consent");
  log(`[동의] 정보 수집 ${agree ? "동의" : "동의 철회"}`);
  return { ok: consentOk() };
});
ipcMain.handle("settings:get", () => getSettings());
ipcMain.handle("settings:set", (_e, partial) => {
  const s = { ...getSettings(), ...(partial || {}) };
  s.memoryGB = Math.max(2, Math.min(32, Number(s.memoryGB) || 4));
  s.width = Math.max(640, Math.min(7680, Number(s.width) || 1280));
  s.height = Math.max(480, Math.min(4320, Number(s.height) || 720));
  s.fullscreen = !!s.fullscreen;
  s.hideOnLaunch = !!s.hideOnLaunch;
  s.baseMode = s.baseMode === "white" ? "white" : "gray";
  s.font = COSMETICS.FONTS[s.font] ? s.font : "suit";
  s.fontSize = [13, 14, 15, 16].includes(Number(s.fontSize)) ? Number(s.fontSize) : 14;
  store.set("settings", s);
  return s;
});
ipcMain.handle("system:memory", () => Math.floor(require("os").totalmem() / 1024 ** 3));

// ─── 계정 (마이크로소프트 로그인, 이 PC 에만 저장) ─────────────────────────────
// 자동 로그인 순서
//   1) 이 클라이언트에 저장된 계정
//   2) 노바 클라이언트에 로그인한 기록 (%APPDATA%\NovaClient\config.json, 읽기만 함)
//   3) 둘 다 없으면 PLAY 누를 때 마이크로소프트 로그인 창
let cachedAuth = null; // mclc 에 넘길 인증 정보 (메모리에만)

function profileFrom(mclcAuth, fallbackUuid) {
  return {
    name: mclcAuth?.profile?.name || mclcAuth?.name || "플레이어",
    uuid: String(mclcAuth?.profile?.id || mclcAuth?.uuid || fallbackUuid || "").replace(/-/g, ""),
  };
}

async function restoreFromSavedToken(savedToken, fallbackUuid) {
  const auth = new Auth("select_account");
  let mc = await tokenUtils.fromMclcToken(auth, savedToken);
  if (!mc) throw new Error("저장된 로그인 정보를 갱신할 수 없습니다.");
  mc = await mc.refresh(false); // 만료됐을 때만 실제로 갱신
  const mclcAuth = mc.mclc();
  return { mclcAuth, refreshable: mc.mclc(true), profile: profileFrom(mclcAuth, fallbackUuid) };
}

function saveAccount(profile, refreshable, source) {
  secure.set("account", { ...profile, savedToken: refreshable, source, savedAt: Date.now() });
}

// 노바 클라이언트의 저장 파일에서 활성 계정을 찾아 돌려줌 (파일은 절대 건드리지 않음)
function readNovaAccount() {
  const candidates = [path.join(app.getPath("appData"), "NovaClient", "config.json")];
  for (const file of candidates) {
    try {
      if (!fs.existsSync(file)) continue;
      const data = JSON.parse(fs.readFileSync(file, "utf-8"));
      const accounts = data.accounts || {};
      const active = data.active_uuid && accounts[data.active_uuid];
      const acc = active || Object.values(accounts)[0];
      if (acc?.savedToken) return { uuid: acc.uuid, name: acc.name, savedToken: acc.savedToken };
    } catch (err) {
      log("[노바 계정] 읽기 실패: " + (err?.message || err));
    }
  }
  return null;
}

ipcMain.handle("auth:init", async () => {
  // 1) 내 저장 계정
  const mine = secure.get("account");
  if (mine?.savedToken) {
    try {
      const r = await restoreFromSavedToken(mine.savedToken, mine.uuid);
      cachedAuth = r.mclcAuth;
      saveAccount(r.profile, r.refreshable, mine.source || "microsoft");
      log("[자동 로그인] 저장된 계정: " + r.profile.name);
      return { ok: true, profile: r.profile, source: "saved" };
    } catch (err) {
      log("[자동 로그인] 저장된 계정 갱신 실패: " + loginErrorCode(err));
    }
  }
  // 2) 노바 클라이언트 로그인 기록 (여기서 로그아웃한 적이 있으면 다시 가져오지 않음)
  const nova = secure.get("skipNova") ? null : readNovaAccount();
  if (nova) {
    try {
      const r = await restoreFromSavedToken(nova.savedToken, nova.uuid);
      cachedAuth = r.mclcAuth;
      saveAccount(r.profile, r.refreshable, "nova");
      log("[자동 로그인] 노바 클라이언트 계정: " + r.profile.name);
      return { ok: true, profile: r.profile, source: "nova" };
    } catch (err) {
      log("[자동 로그인] 노바 계정 갱신 실패: " + loginErrorCode(err));
    }
  }
  // 갱신은 실패했어도 이름은 보여줄 수 있게
  return { ok: false, lastName: mine?.name || null };
});

async function checkOwnership(accessToken) {
  try {
    const res = await fetch("https://api.minecraftservices.com/minecraft/profile", {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (res.status === 404) return { ok: false, error: "마인크래프트 자바 에디션이 없는 계정입니다." };
    return { ok: true };
  } catch (_) {
    return { ok: true }; // 네트워크 문제면 막지 않음
  }
}

// mode: 기본은 런처 안 로그인 창, "browser" 는 PC 의 Edge/Chrome 창(로그인 창에서 오류가 날 때 쓰는 다른 길)
ipcMain.handle("auth:login", async (_e, mode) => {
  try {
    const auth = new Auth("select_account");
    // 로그인 창은 매번 새 세션으로 엶: 예전 로그인 쿠키가 남아 있으면 마이크로소프트가
    // "Bad user credential or too many signin attempts" 만 계속 보여 주는 경우가 있음
    const xbox = mode === "browser"
      ? await auth.launch("raw")
      : await auth.launch("electron", { width: 500, height: 650, resizable: false, webPreferences: { partition: "ms-login-" + Date.now() } });
    const token = await xbox.getMinecraft();
    const mclcAuth = token.mclc();
    const own = await checkOwnership(mclcAuth?.access_token);
    if (!own.ok) return own;
    cachedAuth = mclcAuth;
    const profile = profileFrom(mclcAuth);
    saveAccount(profile, token.mclc(true), "microsoft");
    secure.delete("skipNova");
    log("[로그인] " + profile.name);
    return { ok: true, profile };
  } catch (err) {
    const code = loginErrorCode(err);
    log("[로그인] 실패: " + code + (err?.response?.status ? ` (HTTP ${err.response.status})` : "") + (err?.stack ? " | " + String(err.stack).split("\n")[0] : ""));
    if (/cancel|error\.gui\.closed/i.test(code)) return { ok: false, cancelled: true, mode: mode || "window" };
    if (mode === "browser" && /noBrowser/i.test(code)) return { ok: false, error: "Edge 나 Chrome 을 찾지 못했습니다. 런처 안 로그인 창으로 다시 해 주십시오." };
    return { ok: false, error: loginErrorText(code) };
  }
});

// msmc 는 오류를 "error.xxx" 문자열이나 { ts, response } 객체로 던짐
function loginErrorCode(err) {
  if (typeof err === "string") return err;
  if (err?.ts) return String(err.ts);
  if (err?.name && String(err.name).startsWith("error.")) return String(err.name);
  return String(err?.message || err?.code || err || "unknown");
}

function loginErrorText(code) {
  const c = String(code);
  if (c.includes("xsts.userNotFound")) return "이 마이크로소프트 계정에 Xbox 프로필이 없습니다. xbox.com 에 한 번 로그인해서 프로필을 만든 뒤 다시 해 주십시오.";
  if (c.includes("xsts.child")) return "만 18세 미만 계정은 보호자가 Xbox 가족 설정에서 허락해 줘야 로그인할 수 있습니다.";
  if (c.includes("xsts.bannedCountry")) return "Xbox Live 를 쓸 수 없는 지역의 계정입니다.";
  if (c.includes("minecraft.entitlements")) return "이 계정은 마인크래프트 자바 에디션을 갖고 있지 않습니다. (게임패스면 공식 런처를 한 번 실행해 주십시오)";
  if (c.includes("minecraft.profile")) return "마인크래프트 프로필(닉네임)이 아직 없습니다. 공식 런처에서 닉네임을 먼저 만들어 주십시오.";
  if (c.includes("error.auth.microsoft")) return "마이크로소프트 로그인이 만료됐습니다. 다시 로그인해 주십시오.";
  if (c.includes("error.auth.xboxLive") || c.includes("error.auth.xsts")) return "Xbox 서버에 로그인하지 못했습니다. 잠시 뒤 다시 해 주십시오.";
  if (c.includes("error.auth.minecraft")) return "마인크래프트 서버에 로그인하지 못했습니다. 잠시 뒤 다시 해 주십시오.";
  if (c.includes("error.state") || c.includes("error.gui")) return "로그인 창을 열지 못했습니다. 런처를 껐다 켜고 다시 해 주십시오.";
  if (/ENOTFOUND|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|network|fetch failed/i.test(c)) return "인터넷 연결을 확인해 주십시오. (마이크로소프트 서버에 닿지 않았습니다)";
  return "로그인하지 못했습니다. 다시 시도해 주십시오. (" + c.slice(0, 60) + ")";
}

ipcMain.handle("auth:logout", () => {
  cachedAuth = null;
  secure.delete("account");
  // 노바 계정을 다시 자동으로 가져오지 않게 표시 (다시 로그인하면 풀림)
  secure.set("skipNova", true);
  return { ok: true };
});

function accessToken() {
  return cachedAuth?.access_token || cachedAuth?.accessToken || null;
}

// ─── 서버 상태 (마인크래프트 서버 목록 핑, 외부 API 없이 직접) ─────────────────
function varint(n) {
  const out = [];
  n = n >>> 0;
  do {
    let b = n & 0x7f;
    n >>>= 7;
    if (n) b |= 0x80;
    out.push(b);
  } while (n);
  return Buffer.from(out);
}
function readVarint(buf, offset) {
  let num = 0, shift = 0, pos = offset;
  for (;;) {
    if (pos >= buf.length) return null;
    const b = buf[pos++];
    num |= (b & 0x7f) << shift;
    if (!(b & 0x80)) return { value: num, size: pos - offset };
    shift += 7;
    if (shift > 35) throw new Error("varint 너무 김");
  }
}
function packet(id, payload) {
  const body = Buffer.concat([varint(id), payload]);
  return Buffer.concat([varint(body.length), body]);
}

async function resolveServer(host, port) {
  try {
    const srv = await dns.resolveSrv(`_minecraft._tcp.${host}`);
    if (srv?.length) return { host: srv[0].name, port: srv[0].port };
  } catch (_) {}
  return { host, port };
}

async function pingServer() {
  const target = await resolveServer(SERVER.host, SERVER.port);
  return new Promise((resolve) => {
    const started = Date.now();
    const sock = net.createConnection({ host: target.host, port: target.port });
    let buf = Buffer.alloc(0);
    const done = (result) => {
      sock.destroy();
      resolve(result);
    };
    sock.setTimeout(6000, () => done({ online: false }));
    sock.on("error", () => done({ online: false }));
    sock.on("connect", () => {
      const hostBuf = Buffer.from(SERVER.host, "utf8");
      const portBuf = Buffer.alloc(2);
      portBuf.writeUInt16BE(SERVER.port);
      const handshake = Buffer.concat([varint(0xffffffff), varint(hostBuf.length), hostBuf, portBuf, varint(1)]);
      sock.write(packet(0x00, handshake));
      sock.write(packet(0x00, Buffer.alloc(0)));
    });
    sock.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      try {
        const len = readVarint(buf, 0);
        if (!len || buf.length < len.size + len.value) return;
        let o = len.size;
        const id = readVarint(buf, o);
        o += id.size;
        const sLen = readVarint(buf, o);
        o += sLen.size;
        const json = JSON.parse(buf.toString("utf8", o, o + sLen.value));
        done({
          online: true,
          players: json.players?.online ?? 0,
          max: json.players?.max ?? 0,
          version: json.version?.name || SERVER.mcVersion,
          latency: Date.now() - started,
        });
      } catch (err) {
        done({ online: false });
      }
    });
  });
}
ipcMain.handle("server:status", () => pingServer());

// ─── 다운로드 공통 ───────────────────────────────────────────────────────────
async function download(url, dest, onProgress, headers = {}) {
  const res = await fetch(url, { redirect: "follow", headers: { "User-Agent": USER_AGENT, ...headers } });
  if (!res.ok) throw new Error(`다운로드 실패 (${res.status})`);
  const total = Number(res.headers.get("content-length") || 0);
  let got = 0;
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const tmp = dest + ".part";
  const out = fs.createWriteStream(tmp);
  await new Promise((resolve, reject) => {
    res.body.on("data", (c) => {
      got += c.length;
      if (total && onProgress) onProgress((got / total) * 100);
    });
    res.body.on("error", reject);
    out.on("error", reject);
    out.on("finish", resolve);
    res.body.pipe(out);
  }).catch(async (err) => {
    out.close();
    await fsp.unlink(tmp).catch(() => {});
    throw err;
  });
  await fsp.rename(tmp, dest);
  return dest;
}

async function downloadBuffer(url) {
  const res = await fetch(url, { redirect: "follow", headers: { "User-Agent": USER_AGENT } });
  if (!res.ok) throw new Error(`다운로드 실패 (${res.status})`);
  return res.buffer();
}

// ─── 자바 25 (26.x 는 자바 25 필요) ───────────────────────────────────────────
const JAVA_VERSION = 25;
function findFile(dir, names) {
  if (!fs.existsSync(dir)) return null;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const found = findFile(full, names);
      if (found) return found;
    } else if (names.includes(entry.name.toLowerCase())) {
      return full;
    }
  }
  return null;
}
function javaIn(dir) {
  return process.platform === "win32" ? findFile(dir, ["javaw.exe"]) || findFile(dir, ["java.exe"]) : findFile(dir, ["java"]);
}
// 자바가 실제로 켜지는지 (덜 풀린 압축 · 백신이 지운 파일이면 게임이 아무 말 없이 바로 꺼짐)
function javaWorks(bin) {
  return new Promise((resolve) => {
    try {
      const exe = process.platform === "win32" ? path.join(path.dirname(bin), "java.exe") : bin;
      const p = require("child_process").spawn(fs.existsSync(exe) ? exe : bin, ["-version"], { windowsHide: true });
      let out = "";
      p.stderr.on("data", (d) => (out += d));
      p.stdout.on("data", (d) => (out += d));
      const t = setTimeout(() => { try { p.kill(); } catch (_) {} resolve(false); }, 20000);
      p.on("error", (err) => { clearTimeout(t); log("[자바] 실행 확인 실패: " + (err?.message || err)); resolve(false); });
      p.on("close", (code) => {
        clearTimeout(t);
        if (code !== 0) log(`[자바] 실행 확인 실패 (코드 ${code}): ${out.trim().slice(0, 300)}`);
        resolve(code === 0);
      });
    } catch (err) {
      log("[자바] 실행 확인 실패: " + (err?.message || err));
      resolve(false);
    }
  });
}
async function ensureJava() {
  const own = path.join(ROOT, "runtime", `jre-${JAVA_VERSION}`);
  const existing = javaIn(own);
  if (existing) {
    if (await javaWorks(existing)) return existing;
    log("[자바] 받아 둔 자바가 켜지지 않아 다시 받음");
    await fsp.rm(own, { recursive: true, force: true }).catch(() => {});
  }
  // 노바 클라이언트가 이미 받아둔 자바가 있으면 그대로 씀 (다시 안 받음) - 켜질 때만
  const novaJava = javaIn(path.join(app.getPath("appData"), "NovaClient", "runtime", `jre-${JAVA_VERSION}`));
  if (novaJava && (await javaWorks(novaJava))) return novaJava;

  const osKey = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "mac" : "linux";
  const arch = process.arch === "arm64" ? "aarch64" : "x64";
  const ext = osKey === "windows" ? "zip" : "tar.gz";
  const url = `https://api.adoptium.net/v3/binary/latest/${JAVA_VERSION}/ga/${osKey}/${arch}/jre/hotspot/normal/eclipse`;
  await fsp.mkdir(own, { recursive: true });
  const archive = path.join(own, `jre.${ext}`);
  await download(url, archive, (p) => progress("java", p, `자바 ${JAVA_VERSION} 받는 중`));
  progress("java", 100, "자바 압축 푸는 중");
  if (ext === "zip") await extractZip(archive, { dir: own });
  else await tar.x({ file: archive, cwd: own });
  await fsp.unlink(archive).catch(() => {});
  const bin = javaIn(own);
  if (!bin) throw new Error("자바를 설치하지 못했습니다.");
  if (process.platform !== "win32") fs.chmodSync(bin, 0o755);
  if (!(await javaWorks(bin))) throw new Error("받은 자바가 켜지지 않습니다. 백신(보안 프로그램)이 막고 있는지 확인해 주십시오.");
  return bin;
}

// ─── Fabric ──────────────────────────────────────────────────────────────────
async function ensureFabric() {
  const cached = store.get("fabricVersionId");
  if (cached && fs.existsSync(path.join(GAME_DIR, "versions", cached, `${cached}.json`))) {
    // 새 로더가 나왔는지 가끔만 확인 (실패하면 있는 걸로 실행)
    const lastCheck = store.get("fabricCheckedAt") || 0;
    if (Date.now() - lastCheck < 24 * 3600 * 1000) return cached;
  }
  try {
    progress("fabric", 20, "Fabric 로더 확인 중");
    const res = await fetch(`https://meta.fabricmc.net/v2/versions/loader/${SERVER.mcVersion}`, {
      headers: { "User-Agent": USER_AGENT },
    });
    if (!res.ok) throw new Error("Fabric 정보를 받지 못했습니다.");
    const loaders = await res.json();
    const pick = loaders.find((l) => l.loader.stable) || loaders[0];
    if (!pick) throw new Error(`${SERVER.mcVersion} 용 Fabric 로더가 없습니다.`);
    const id = `fabric-loader-${pick.loader.version}-${SERVER.mcVersion}`;
    const jsonPath = path.join(GAME_DIR, "versions", id, `${id}.json`);
    if (!fs.existsSync(jsonPath)) {
      progress("fabric", 60, "Fabric 프로필 받는 중");
      const pr = await fetch(
        `https://meta.fabricmc.net/v2/versions/loader/${SERVER.mcVersion}/${pick.loader.version}/profile/json`,
        { headers: { "User-Agent": USER_AGENT } }
      );
      if (!pr.ok) throw new Error("Fabric 프로필을 받지 못했습니다.");
      await fsp.mkdir(path.dirname(jsonPath), { recursive: true });
      await fsp.writeFile(jsonPath, await pr.text(), "utf-8");
    }
    store.set("fabricVersionId", id);
    store.set("fabricCheckedAt", Date.now());
    progress("fabric", 100, "Fabric 준비 완료");
    return id;
  } catch (err) {
    if (cached) return cached;
    throw err;
  }
}

// ─── servers.dat (멀티플레이 목록에 너굴마을 넣기) - 노바클 NBT 코드 그대로 ─────
const T = { END: 0, BYTE: 1, SHORT: 2, INT: 3, LONG: 4, FLOAT: 5, DOUBLE: 6, BYTE_ARRAY: 7, STRING: 8, LIST: 9, COMPOUND: 10, INT_ARRAY: 11, LONG_ARRAY: 12 };

function nbtRead(buf) {
  let o = 0;
  const u1 = () => buf.readUInt8(o++);
  const i4 = () => { const v = buf.readInt32BE(o); o += 4; return v; };
  const str = () => { const n = buf.readUInt16BE(o); o += 2; const s = buf.toString("utf8", o, o + n); o += n; return s; };
  const payload = (t) => {
    switch (t) {
      case T.BYTE: return buf.readInt8(o++);
      case T.SHORT: { const v = buf.readInt16BE(o); o += 2; return v; }
      case T.INT: return i4();
      case T.LONG: { const v = buf.readBigInt64BE(o); o += 8; return v; }
      case T.FLOAT: { const v = buf.readFloatBE(o); o += 4; return v; }
      case T.DOUBLE: { const v = buf.readDoubleBE(o); o += 8; return v; }
      case T.BYTE_ARRAY: { const n = i4(); const v = buf.slice(o, o + n); o += n; return v; }
      case T.STRING: return str();
      case T.LIST: { const et = u1(); const n = i4(); const items = []; for (let i = 0; i < n; i++) items.push(payload(et)); return { __list: true, type: et, items }; }
      case T.COMPOUND: { const entries = []; for (;;) { const tt = u1(); if (tt === T.END) break; const name = str(); entries.push({ type: tt, name, value: payload(tt) }); } return { __compound: true, entries }; }
      case T.INT_ARRAY: { const n = i4(); const a = []; for (let i = 0; i < n; i++) a.push(i4()); return { __intArray: true, items: a }; }
      case T.LONG_ARRAY: { const n = i4(); const a = []; for (let i = 0; i < n; i++) { a.push(buf.readBigInt64BE(o)); o += 8; } return { __longArray: true, items: a }; }
      default: throw new Error("알 수 없는 NBT 태그: " + t);
    }
  };
  if (u1() !== T.COMPOUND) throw new Error("servers.dat 형식이 아닙니다");
  const name = str();
  return { name, root: payload(T.COMPOUND) };
}

function nbtWrite(doc) {
  const parts = [];
  const u1 = (v) => { const b = Buffer.alloc(1); b.writeUInt8(v & 0xff); parts.push(b); };
  const i4 = (v) => { const b = Buffer.alloc(4); b.writeInt32BE(v); parts.push(b); };
  const str = (s) => { const sb = Buffer.from(String(s), "utf8"); const b = Buffer.alloc(2); b.writeUInt16BE(sb.length); parts.push(b, sb); };
  const payload = (t, v) => {
    switch (t) {
      case T.BYTE: { const b = Buffer.alloc(1); b.writeInt8(v); parts.push(b); return; }
      case T.SHORT: { const b = Buffer.alloc(2); b.writeInt16BE(v); parts.push(b); return; }
      case T.INT: return i4(v);
      case T.LONG: { const b = Buffer.alloc(8); b.writeBigInt64BE(BigInt(v)); parts.push(b); return; }
      case T.FLOAT: { const b = Buffer.alloc(4); b.writeFloatBE(v); parts.push(b); return; }
      case T.DOUBLE: { const b = Buffer.alloc(8); b.writeDoubleBE(v); parts.push(b); return; }
      case T.BYTE_ARRAY: { i4(v.length); parts.push(Buffer.from(v)); return; }
      case T.STRING: return str(v);
      case T.LIST: { u1(v.type); i4(v.items.length); for (const it of v.items) payload(v.type, it); return; }
      case T.COMPOUND: { for (const e of v.entries) { u1(e.type); str(e.name); payload(e.type, e.value); } u1(T.END); return; }
      case T.INT_ARRAY: { i4(v.items.length); for (const n of v.items) i4(n); return; }
      case T.LONG_ARRAY: { i4(v.items.length); for (const n of v.items) { const b = Buffer.alloc(8); b.writeBigInt64BE(BigInt(n)); parts.push(b); } return; }
      default: throw new Error("알 수 없는 NBT 태그: " + t);
    }
  };
  u1(T.COMPOUND); str(doc.name || ""); payload(T.COMPOUND, doc.root);
  return Buffer.concat(parts);
}
const nbtFind = (c, name) => c.entries.find((e) => e.name === name) || null;
function nbtSet(c, type, name, value) {
  const e = nbtFind(c, name);
  if (e) { e.type = type; e.value = value; } else c.entries.push({ type, name, value });
}

// 너굴마을을 멀티 목록 "맨 위"에 두고, 리소스팩은 묻지 않고 사용으로 고정
function ensureServerInList() {
  const datPath = path.join(GAME_DIR, "servers.dat");
  try {
    let doc;
    try {
      let raw = fs.readFileSync(datPath);
      if (raw.length > 1 && raw[0] === 0x1f && raw[1] === 0x8b) raw = require("zlib").gunzipSync(raw);
      doc = nbtRead(raw);
    } catch (_) {
      doc = { name: "", root: { __compound: true, entries: [] } };
    }
    let servers = nbtFind(doc.root, "servers");
    if (!servers || !servers.value?.__list) {
      servers = { type: T.LIST, name: "servers", value: { __list: true, type: T.COMPOUND, items: [] } };
      doc.root.entries.push(servers);
    }
    if (servers.value.items.length === 0) servers.value.type = T.COMPOUND;
    const host = SERVER.host.toLowerCase();
    const isOurs = (c) => {
      const ip = c?.__compound ? nbtFind(c, "ip") : null;
      const v = String(ip?.value || "").trim().toLowerCase();
      return v === host || v === `${host}:25565` || v === `${host}:${SERVER.port}`;
    };
    let entry = servers.value.items.find(isOurs);
    servers.value.items = servers.value.items.filter((c) => !isOurs(c));
    if (!entry) entry = { __compound: true, entries: [] };
    nbtSet(entry, T.STRING, "name", SERVER.name);
    nbtSet(entry, T.STRING, "ip", SERVER.host);
    nbtSet(entry, T.BYTE, "acceptTextures", 1);
    servers.value.items.unshift(entry);
    fs.writeFileSync(datPath, nbtWrite(doc));
  } catch (err) {
    log("[servers.dat] 기록 실패(무시): " + (err?.message || err));
  }
}

// ─── 실행 ────────────────────────────────────────────────────────────────────
let gameProcess = null;
// ─── 게임이 비정상 종료됐을 때 원인 짚기 ─────────────────────────────────────
// 게임이 마지막으로 내놓은 줄들에서 흔한 원인을 찾아 사람 말로 알려 줌. 못 찾으면 로그를 보내 달라고 안내.
const gameTail = [];
const launcherTail = []; // 게임 출력이 아닌 런처 자신의 기록 (자바 · 다운로드 · 실행 실패 등)
let lastExitCode = null;
let gameStartedAt = 0;
function diagnoseCrash(code) {
  const text = gameTail.join("\n");
  const has = (rx) => rx.test(text);
  const pick = (rx) => (text.match(rx) || [])[1] || "";
  let reason = "";
  let hint = "";
  let fixable = false;
  if (has(/Incompatible mods found|호환되지 않는 모드/)) {
    reason = "호환되지 않는 모드가 있습니다.";
    hint = "'오류 해결'을 누르면 맞는 버전으로 바꾸거나(올리기 · 낮추기) 안 맞는 모드를 꺼 둡니다.";
    fixable = true;
  } else if (has(/Failed to read classTweaker file from mod (\S+)/)) {
    reason = `모드 '${pick(/Failed to read classTweaker file from mod (\S+)/)}' 가 26.1.2 용이 아닙니다.`;
    hint = "모드 탭 > 설치됨에서 그 모드를 지워 주십시오.";
  } else if (has(/Could not reserve enough space|Invalid maximum heap size|There is insufficient memory|OutOfMemoryError/)) {
    reason = "게임에 줄 메모리가 모자랍니다.";
    hint = "PLAY 옆 메모리를 낮춰 보십시오(4GB 또는 2GB). 다른 프로그램을 끄는 것도 도움이 됩니다.";
  } else if (has(/EXCEPTION_ACCESS_VIOLATION/) && has(/(ig\w+\.dll|atio\w+\.dll|atig\w+\.dll|nvoglv\w+\.dll|amd\w*\.dll|opengl32\.dll)/i)) {
    reason = `그래픽 드라이버(${pick(/(ig\w+\.dll|atio\w+\.dll|atig\w+\.dll|nvoglv\w+\.dll|amd\w*\.dll|opengl32\.dll)/i)})에서 오류가 났습니다.`;
    hint = "그래픽 드라이버를 최신으로 업데이트해 주십시오. 새 PC면 드라이버가 아직 안 깔렸을 수 있습니다.";
  } else if (has(/GLFW error|WGL: |Failed to create window|does not appear to support OpenGL|Pixel format not accelerated|OpenGL \d\.\d is not supported/i)) {
    reason = "게임 창(그래픽)을 만들지 못했습니다.";
    hint = "그래픽 드라이버를 설치하거나 최신으로 업데이트해 주십시오. 새 PC에서 드라이버가 없을 때 자주 납니다.";
  } else if (has(/UnsupportedClassVersionError|Could not create the Java Virtual Machine|Unrecognized (VM )?option|Error: could not find java/i)) {
    reason = "자바를 실행하지 못했습니다.";
    hint = "설정 > 게임 폴더에서 runtime 폴더를 지우고 다시 PLAY 하면 자바를 새로 받습니다.";
  } else if (has(/Mixin apply (?:for mod (\S+) )?failed|MixinApplyError|InvalidInjectionException|Mixin transformation of .* failed/)) {
    const mod = pick(/from mod ([\w-]+)/) || pick(/Mixin apply for mod (\S+) failed/);
    reason = mod ? `모드 '${mod}' 가 게임과 맞지 않아 꺼졌습니다.` : "모드 하나가 게임과 맞지 않아 꺼졌습니다.";
    hint = "모드 탭 > 설치됨에서 그 모드를 끄거나 업데이트해 주십시오.";
  } else if (has(/Could not find or load main class|NoClassDefFoundError: net\/fabricmc|ClassNotFoundException: net\.fabricmc/)) {
    reason = "게임 파일이 덜 받아졌습니다.";
    hint = "인터넷 연결을 확인하고 다시 PLAY 해 주십시오. 백신이 파일을 지웠을 수도 있습니다.";
  } else if (has(/crash-reports[\\/](crash-[^\s]+\.txt)/)) {
    reason = "게임이 실행 중에 오류로 꺼졌습니다.";
    hint = "아래 '오류 내용 복사'를 눌러 디스코드에 붙여 주시면 원인을 찾을 수 있습니다.";
  } else if (gameTail.filter((l) => !l.startsWith("[런처]")).length < 5) {
    reason = "게임이 켜지자마자 꺼졌습니다 (게임이 아무 말도 남기지 않음).";
    hint = "게임 파일이나 자바가 덜 받아졌거나 백신이 막은 경우가 많습니다. '오류 해결'을 누르면 자바 · 게임 파일을 다시 받을 준비를 합니다.";
    fixable = "repair";
  } else {
    reason = "게임이 비정상적으로 꺼졌습니다.";
    hint = "'오류 내용 복사'를 눌러 디스코드에 붙여 주시면 원인을 찾을 수 있습니다.";
  }
  return { reason, hint, code, fixable };
}
// 문의할 때 붙여 넣을 내용: 런처 · PC 정보 + 게임이 마지막으로 남긴 줄 (계정 토큰은 넣지 않음)
// 게임을 켜기 전 실패 이유 → 사람 말
function launchFailText(raw, fallback) {
  const t = String(raw || "");
  if (/ENOTFOUND|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|getaddrinfo|socket hang up|network|fetch failed|timeout/i.test(t))
    return "게임 파일을 받지 못했습니다. 인터넷 연결을 확인해 주십시오. (마인크래프트 서버에 닿지 않음)";
  if (/EPERM|EACCES|EBUSY|operation not permitted|access is denied|액세스가 거부/i.test(t))
    return "파일을 쓰지 못했습니다. 백신(보안 프로그램)이 막고 있을 수 있습니다. %APPDATA%\\Nugulient 폴더를 예외로 넣어 주십시오.";
  if (/ENOSPC|no space/i.test(t)) return "디스크 공간이 모자랍니다. C 드라이브 공간을 비워 주십시오.";
  if (/java|javaw|is not recognized|지정된 파일|cannot find/i.test(t))
    return "자바를 실행하지 못했습니다. '오류 해결'을 눌러 자바를 다시 받아 주십시오.";
  if (/Unexpected end|invalid|corrupt|zip|JSON/i.test(t))
    return "게임 파일이 깨졌습니다. '오류 해결'을 눌러 다시 받아 주십시오.";
  return fallback || ("게임을 실행하지 못했습니다." + (t ? ` (${t.slice(0, 120)})` : "") + " '오류 해결'을 눌러 보십시오.");
}
// 오류 해결(아무 말 없이 꺼질 때): 자바 · 게임 본체 · 에셋 목록을 지워서 다음 PLAY 때 새로 받게 함 (모드 · 설정 · 월드는 그대로)
ipcMain.handle("launch:repair", async () => {
  if (gameProcess) return { ok: false, error: "게임을 끈 뒤에 해 주십시오." };
  const rm = (p) => fsp.rm(p, { recursive: true, force: true }).catch(() => {});
  await rm(path.join(ROOT, "runtime"));
  await rm(path.join(GAME_DIR, "versions", SERVER.mcVersion));
  const fid = store.get("fabricVersionId");
  if (fid) await rm(path.join(GAME_DIR, "versions", fid));
  store.delete("fabricVersionId");
  await rm(path.join(GAME_DIR, "assets", "indexes"));
  await rm(path.join(GAME_DIR, "natives"));
  log("[실행] 오류 해결: 자바 · 게임 파일을 지움 (다음 PLAY 때 새로 받음)");
  return { ok: true };
});
ipcMain.handle("launch:copy-crash", () => {
  const os2 = require("os");
  const files = (() => { try { return fs.readdirSync(DIRS.mod).filter((n) => /\.jar$/i.test(n)); } catch (_) { return []; } })();
  const head = [
    `너굴라이언트 ${APP_VERSION} · ${os2.version?.() || os2.release()} · RAM ${Math.round(os2.totalmem() / 1024 ** 3)}GB · 설정 메모리 ${getSettings().memoryGB}GB`,
    `CPU ${(os2.cpus()[0]?.model || "?").trim()} · 종료 코드 ${lastExitCode ?? "?"}`,
    `모드 ${files.length}개: ${files.join(", ")}`,
    "──── 런처 기록 ────",
    ...launcherTail.slice(-25),
    "──── 게임이 마지막으로 남긴 줄 ────",
  ];
  const tail = gameTail.slice(-120).map((l) => l.replace(/(--accessToken[ ,]+)\S+/g, "$1***").replace(/eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "***"));
  clipboard.writeText("```\n" + [...head, ...tail].join("\n").slice(-6000) + "\n```");
  return { ok: true };
});

let closedWhileGame = false; // 게임 중에 창을 닫아서 숨겨 둔 상태
let quittingForReal = false; // 업데이트 설치 등으로 정말 끄는 중
let launching = false;

ipcMain.handle("launch:status", () => ({ running: !!gameProcess, launching }));

ipcMain.handle("launch:start", async () => {
  if (gameProcess || launching) return { ok: false, error: "이미 실행 중입니다." };
  if (!consentOk()) return { ok: false, needConsent: true };
  if (!cachedAuth) return { ok: false, needLogin: true };
  launching = true;
  try {
    // 실행 직전에 토큰을 한 번 더 갱신 (켜둔 채로 오래 지났을 때 대비)
    const acc = secure.get("account");
    if (acc?.savedToken) {
      try {
        const r = await restoreFromSavedToken(acc.savedToken, acc.uuid);
        cachedAuth = r.mclcAuth;
        saveAccount(r.profile, r.refreshable, acc.source);
      } catch (err) {
        log("[실행] 토큰 갱신 실패: " + loginErrorCode(err));
      }
    }

    progress("java", 0, "자바 확인 중");
    const javaPath = await ensureJava();
    const fabricId = await ensureFabric();
    ensureServerInList();
    // 내 클라이언트 모드(Luna's Light) · Fabric API 를 항상 넣어 둠
    await prepareBuiltinMods();

    const s = getSettings();
    const launcher = new Client();
    const opts = {
      authorization: cachedAuth,
      root: GAME_DIR,
      version: { number: SERVER.mcVersion, type: "release", custom: fabricId },
      memory: { max: `${s.memoryGB}G`, min: "1G" },
      javaPath,
      window: { width: s.width, height: s.height, fullscreen: s.fullscreen },
      // 플레이는 첫 실행부터 무조건 너굴마을로 바로 접속
      quickPlay: { type: "multiplayer", identifier: `${SERVER.host}:${SERVER.port}` },
    };
    await importOwnMinecraftOptions();
    await applyFirstRunOptions();
    await writeModLaunchFile(false);

    let lastPct = 0;
    launcher.on("progress", (e) => {
      if (!e?.total) return;
      const pct = (e.task / e.total) * 100;
      const label = { assets: "에셋", natives: "네이티브", classes: "라이브러리", "classes-custom": "Fabric 라이브러리", "classes-maven-custom": "Fabric 라이브러리" }[e.type] || "게임 파일";
      if (Math.abs(pct - lastPct) >= 1 || pct >= 100) {
        lastPct = pct;
        progress("game", pct, `${label} 받는 중`);
      }
    });
    gameTail.length = 0;
    gameStartedAt = Date.now();
    launcher.on("data", (line) => {
      const text = String(line).trimEnd();
      log(text);
      for (const l of text.split(/\r?\n/)) { gameTail.push(l); if (gameTail.length > 500) gameTail.shift(); }
      watchRecommend(text);
    });
    let mclcFail = null; // 게임을 켜기도 전에 실패한 이유 (자바 확인 실패 · 파일 받기 실패 등)
    launcher.on("debug", (line) => {
      const text = String(line).trimEnd();
      log("[debug] " + text);
      const fm = text.match(/Couldn't start Minecraft due to: (.+)|Failed to start due to (.+?), closing/);
      if (fm) mclcFail = fm[1] || fm[2];
      if (/error|fail|exception|denied|cannot|ENOENT|EPERM|EACCES/i.test(text)) { gameTail.push("[런처] " + text); if (gameTail.length > 500) gameTail.shift(); }
    });
    launcher.on("close", (code) => {
      log("게임 종료, 코드 " + code);
      lastExitCode = code;
      gameProcess = null;
      stopNowPlayingBridge();
      stopReloginWatcher();
      stopRecordWatcher();
      if (pendingAutoInstall && updateState.status === "ready") {
        pendingAutoInstall = false;
        autoInstallSoon(updateState.version);
      }
      else checkUpdateNow(true);
      if (closedWhileGame && !pendingAutoInstall && updateState.status !== "ready") {
        // 게임 중에 창을 닫아 두었으면, 게임이 꺼질 때 런처도 끔
        closedWhileGame = false;
        quittingForReal = true;
        app.quit();
        return;
      }
      closedWhileGame = false;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.show();
        mainWindow.focus();
      }
      // 켜기도 전에 실패한 경우는 아래 실행 실패 알림 하나로만 알림
      const diag = code && code !== 0 && !mclcFail ? diagnoseCrash(code) : null;
      if (diag) log("[진단] " + diag.reason);
      send("launch:closed", { code, diag, early: !!mclcFail });
    });

    progress("game", 0, "게임 파일 확인 중");
    gameProcess = await launcher.launch(opts);
    startNowPlayingBridge(GAME_DIR); // 듣고 있는 노래를 게임 폴더에 적어 줌 (모드가 읽음)
    startReloginWatcher(GAME_DIR); // 게임 안 [세션 새로고침 후 재접속] 요청 처리
    startRecordWatcher(GAME_DIR, gameProcess && gameProcess.pid); // 게임 안 [녹화] 요청 처리
    if (!gameProcess) {
      log("[실행] 게임을 켜기 전에 실패: " + (mclcFail || "이유 없음"));
      throw Object.assign(new Error(launchFailText(mclcFail)), { repairable: true });
    }
    progress("done", 100, "너굴마을로 접속 중");
    send("launch:started", {});
    if (s.hideOnLaunch) setTimeout(() => mainWindow?.hide(), 2500);
    return { ok: true };
  } catch (err) {
    log("[실행] 실패: " + (err?.stack || err));
    gameProcess = null;
    const msg = err?.repairable ? String(err.message) : launchFailText(String(err?.message || err), String(err?.message || err));
    return { ok: false, error: msg, repairable: true };
  } finally {
    launching = false;
  }
});

ipcMain.handle("launch:stop", () => {
  if (!gameProcess) return { ok: false };
  try {
    if (process.platform === "win32") require("child_process").exec(`taskkill /pid ${gameProcess.pid} /T /F`);
    else gameProcess.kill("SIGTERM");
  } catch (_) {}
  return { ok: true };
});

// ─── 설치된 파일 목록 (모드/리소스팩/쉐이더) ──────────────────────────────────
// 모드는 끄면 .jar.disabled 로 이름만 바꿈
function installedMeta() {
  return store.get("installed") || {}; // { [fileName]: { projectId, title, icon, kind } }
}
function setInstalledMeta(fileName, meta) {
  const all = installedMeta();
  if (meta) all[fileName] = meta;
  else delete all[fileName];
  store.set("installed", all);
}

const KIND_EXT = { mod: [".jar", ".jar.disabled"], resourcepack: [".zip"], shader: [".zip"] };

async function listInstalled(kind) {
  const dir = DIRS[kind];
  const meta = installedMeta();
  const names = await fsp.readdir(dir).catch(() => []);
  const out = [];
  for (const name of names) {
    const lower = name.toLowerCase();
    const full = path.join(dir, name);
    const st = await fsp.stat(full).catch(() => null);
    if (!st) continue;
    const isDir = st.isDirectory();
    if (!isDir && !KIND_EXT[kind].some((e) => lower.endsWith(e))) continue;
    if (isDir && kind === "mod") continue;
    const enabled = !lower.endsWith(".disabled");
    const baseName = enabled ? name : name.replace(/\.disabled$/i, "");
    const m = meta[baseName] || {};
    out.push({
      fileName: name,
      baseName,
      enabled,
      size: isDir ? 0 : st.size,
      title: m.title || baseName.replace(/\.(jar|zip)$/i, ""),
      icon: m.icon || null,
      projectId: m.projectId || null,
      neogul: m.neogul || null,
    });
  }
  out.sort((a, b) => a.title.localeCompare(b.title, "ko"));
  return out;
}

ipcMain.handle("installed:list", (_e, kind) => listInstalled(kind));

function safeName(name) {
  const base = path.basename(String(name || ""));
  if (!base || base === "." || base === "..") throw new Error("파일 이름이 이상합니다.");
  return base;
}

ipcMain.handle("installed:toggle", async (_e, kind, fileName) => {
  if (kind !== "mod") return { ok: false };
  const name = safeName(fileName);
  const from = path.join(DIRS.mod, name);
  const to = name.endsWith(".disabled") ? from.replace(/\.disabled$/, "") : from + ".disabled";
  await fsp.rename(from, to);
  return { ok: true };
});

ipcMain.handle("installed:remove", async (_e, kind, fileName) => {
  const name = safeName(fileName);
  const full = path.join(DIRS[kind], name);
  await fsp.rm(full, { recursive: true, force: true });
  setInstalledMeta(name.replace(/\.disabled$/i, ""), null);
  if (kind === "resourcepack") setResourcePackEnabled(name, false);
  if (kind === "shader" && activeShader() === name) setShader(null);
  return { ok: true };
});

// 파일 직접 추가 (끌어다 놓기/파일 선택)
ipcMain.handle("installed:add-files", async (_e, kind) => {
  const filters = kind === "mod" ? [{ name: "모드", extensions: ["jar"] }] : [{ name: "압축 파일", extensions: ["zip"] }];
  const r = await dialog.showOpenDialog(mainWindow, { properties: ["openFile", "multiSelections"], filters });
  if (r.canceled) return { ok: false };
  for (const f of r.filePaths) await fsp.copyFile(f, path.join(DIRS[kind], path.basename(f)));
  return { ok: true, count: r.filePaths.length };
});

// ─── 리소스팩 적용 (options.txt) / 쉐이더 적용 (iris.properties) ──────────────
const OPTIONS = path.join(GAME_DIR, "options.txt");

function readOptions() {
  try {
    return fs.readFileSync(OPTIONS, "utf-8").split(/\r?\n/);
  } catch (_) {
    return [];
  }
}
function getOption(lines, key) {
  const line = lines.find((l) => l.startsWith(key + ":"));
  return line ? line.slice(key.length + 1) : null;
}
function setOption(lines, key, value) {
  const i = lines.findIndex((l) => l.startsWith(key + ":"));
  if (i >= 0) lines[i] = `${key}:${value}`;
  else lines.push(`${key}:${value}`);
}
function enabledResourcePacks() {
  try {
    return JSON.parse(getOption(readOptions(), "resourcePacks") || "[]");
  } catch (_) {
    return [];
  }
}
function setResourcePackEnabled(fileName, on) {
  const lines = readOptions().filter((l) => l !== "");
  let packs = enabledResourcePacks();
  if (!packs.includes("vanilla")) packs.unshift("vanilla");
  const id = `file/${fileName}`;
  packs = packs.filter((p) => p !== id);
  if (on) packs.push(id); // 목록 뒤쪽일수록 위에 덮어씌워짐
  setOption(lines, "resourcePacks", JSON.stringify(packs));
  let incompatible = [];
  try { incompatible = JSON.parse(getOption(lines, "incompatibleResourcePacks") || "[]"); } catch (_) {}
  setOption(lines, "incompatibleResourcePacks", JSON.stringify(incompatible.filter((p) => p !== id)));
  fs.writeFileSync(OPTIONS, lines.join("\n") + "\n");
}

const IRIS_PROPS = path.join(GAME_DIR, "config", "iris.properties");
function readProps() {
  try {
    return fs.readFileSync(IRIS_PROPS, "utf-8").split(/\r?\n/);
  } catch (_) {
    return [];
  }
}
function activeShader() {
  const lines = readProps();
  const enabled = lines.find((l) => l.startsWith("enableShaders="));
  if (enabled && enabled.split("=")[1].trim() === "false") return null;
  const pack = lines.find((l) => l.startsWith("shaderPack="));
  return pack ? pack.slice("shaderPack=".length).trim() || null : null;
}
function setShader(fileName) {
  const lines = readProps().filter((l) => l && !l.startsWith("shaderPack=") && !l.startsWith("enableShaders="));
  lines.push(`enableShaders=${fileName ? "true" : "false"}`);
  if (fileName) lines.push(`shaderPack=${fileName}`);
  fs.mkdirSync(path.dirname(IRIS_PROPS), { recursive: true });
  fs.writeFileSync(IRIS_PROPS, lines.join("\n") + "\n");
}

// ─── 폰트 리소스팩 만들기 (Nova Client 와 같은 방식) ─────────────────────────
// 폰트 파일(.ttf/.otf) 하나로 "게임 글꼴을 그 폰트로 바꾸는 리소스팩"을 만들어 넣고 바로 적용함.
const FONT_PACK_FORMAT = 84; // 26.1 리소스팩 형식 (1.21.9 부터는 min_format/max_format 로 적음)
// 리소스 이름은 [a-z0-9/._-] 만 됨 - 한글·대문자가 들어간 파일 이름 그대로 쓰면 글꼴 정의가 통째로 버려짐
function safeFontResourceName(fileName) {
  const raw = String(fileName || "");
  const ext = (path.extname(raw).toLowerCase() || ".ttf").replace(/[^a-z0-9.]/g, "");
  const base = path.basename(raw, path.extname(raw)).toLowerCase().replace(/[^a-z0-9._-]+/g, "_").replace(/_{2,}/g, "_").replace(/^[._-]+|[._-]+$/g, "");
  return (base || "nugul_font") + (ext || ".ttf");
}
function uniquePackPath(destDir, baseName) {
  let candidate = path.join(destDir, baseName + ".zip");
  for (let i = 2; fs.existsSync(candidate) && i < 1000; i++) candidate = path.join(destDir, `${baseName} (${i}).zip`);
  return candidate;
}
ipcMain.handle("fontpack:pick", async () => {
  const r = await dialog.showOpenDialog(mainWindow, { title: "폰트 파일 고르기", properties: ["openFile"], filters: [{ name: "폰트", extensions: ["ttf", "otf"] }] });
  if (r.canceled || !r.filePaths[0]) return { ok: false, cancelled: true };
  const filePath = r.filePaths[0];
  return { ok: true, filePath, fileName: path.basename(filePath), baseName: path.basename(filePath, path.extname(filePath)) };
});
ipcMain.handle("fontpack:build", async (_e, o = {}) => {
  try {
    const sourcePath = String(o.filePath || "");
    const ext = path.extname(sourcePath).toLowerCase();
    if (![".ttf", ".otf"].includes(ext)) return { ok: false, error: "폰트는 .ttf 또는 .otf 파일만 넣을 수 있습니다." };
    if (!fs.existsSync(sourcePath)) return { ok: false, error: "폰트 파일을 찾지 못했습니다." };
    const name = String(o.name || "").replace(/[\\/:*?"<>|]/g, "").replace(/\s+/g, " ").trim() || "너굴 폰트 팩";
    const zip = new AdmZip();
    zip.addFile("pack.mcmeta", Buffer.from(JSON.stringify({ pack: { min_format: FONT_PACK_FORMAT, max_format: FONT_PACK_FORMAT, description: `${name} (너굴라이언트에서 만든 폰트 팩)` } }, null, 2), "utf-8"));
    try { zip.addFile("pack.png", fs.readFileSync(path.join(__dirname, "build", "icon.png"))); } catch (_) {}
    const fontName = safeFontResourceName(path.basename(sourcePath));
    zip.addFile(`assets/minecraft/font/${fontName}`, await fsp.readFile(sourcePath));
    // providers 는 앞쪽이 우선: [내 폰트] → [바닐라 글자들]. 고른 폰트에 없는 글자는 바닐라와 똑같이 나옴.
    // file 값에 "font/" 를 붙이면 안 됨(게임이 스스로 붙임).
    const size = Math.min(16, Math.max(6, Number(o.size) || 11));
    const providers = [
      { type: "ttf", file: `minecraft:${fontName}`, size, oversample: 2, shift: [0, 0] },
      { type: "reference", id: "minecraft:include/space" },
      { type: "reference", id: "minecraft:include/default" },
      { type: "reference", id: "minecraft:include/unifont" },
    ];
    zip.addFile("assets/minecraft/font/default.json", Buffer.from(JSON.stringify({ providers }, null, 2), "utf-8"));
    const dest = uniquePackPath(DIRS.resourcepack, name);
    zip.writeZip(dest);
    const fileName = path.basename(dest);
    setInstalledMeta(fileName, { title: `${name} (폰트 팩)`, kind: "resourcepack" });
    if (o.apply !== false && !gameProcess) setResourcePackEnabled(fileName, true);
    log(`[폰트 팩] 만듦: ${fileName} (${path.basename(sourcePath)}, 크기 ${size})`);
    return { ok: true, fileName, applied: o.apply !== false && !gameProcess };
  } catch (err) {
    log("[폰트 팩] 실패: " + (err?.stack || err));
    return { ok: false, error: String(err?.message || err) };
  }
});

ipcMain.handle("apply:state", () => ({
  resourcePacks: enabledResourcePacks().filter((p) => p.startsWith("file/")).map((p) => p.slice(5)),
  shader: activeShader(),
}));
ipcMain.handle("apply:resourcepack", (_e, fileName, on) => {
  setResourcePackEnabled(safeName(fileName), !!on);
  return { ok: true };
});
ipcMain.handle("apply:shader", async (_e, fileName) => {
  if (fileName) {
    // 쉐이더는 Iris(+Sodium)가 있어야 돌아감 - 없으면 같이 설치
    await ensureShaderLoader();
  }
  setShader(fileName ? safeName(fileName) : null);
  return { ok: true };
});

// ─── 너굴마을 전용 모드 ──────────────────────────────────────────────────────
const re = (list) => (list || []).map((p) => new RegExp(p, "i"));
const plain = (n) => n.replace(/\.disabled$/i, "");

async function modFiles() {
  return (await fsp.readdir(DIRS.mod).catch(() => [])).filter((n) => /\.jar(\.disabled)?$/i.test(n));
}

ipcMain.handle("neogul:list", async () => {
  const files = await modFiles();
  const rpInstalled = fs.existsSync(path.join(DIRS.resourcepack, NEOGUL_RESOURCEPACK.fileName));
  return {
    mods: NEOGUL_MODS.map((m) => {
      const pats = re(m.patterns);
      const found = pats.map((rx) => files.find((f) => rx.test(plain(f))));
      return {
        id: m.id,
        name: m.name,
        sub: m.sub,
        desc: m.desc,
        wiki: m.wiki,
        installed: found.every(Boolean),
        enabled: found.every((f) => f && !/\.disabled$/i.test(f)),
        update: neogulUpdates.some((u) => u.id === m.id),
      };
    }),
    resourcepack: { ...NEOGUL_RESOURCEPACK, installed: rpInstalled },
  };
});

ipcMain.handle("neogul:install", async (_e, id) => {
  const r = await installNeogulMod(id);
  checkNeogulUpdates().catch(() => {});
  return r;
});
async function installNeogulMod(id) {
  const mod = NEOGUL_MODS.find((m) => m.id === id);
  if (!mod) return { ok: false, error: "모르는 모드입니다." };
  try {
    const pats = re(mod.patterns);
    const shared = re(mod.shared);
    const files = await modFiles();
    // 옛 버전 정리 (구버전과 신버전을 같이 넣으면 안 됨)
    for (const f of files) if (pats.some((rx) => rx.test(plain(f)))) await fsp.rm(path.join(DIRS.mod, f), { force: true });

    for (const dl of mod.downloads) {
      const fileName = safeName(decodeURIComponent(new URL(dl.url).pathname.split("/").pop()));
      if (dl.kind === "jar") {
        // 같이 쓰는 라이브러리(Fabric API)는 이미 있으면 건너뜀
        if (shared.some((rx) => rx.test(fileName)) && files.some((f) => shared.some((rx) => rx.test(plain(f))))) continue;
        await download(dl.url, path.join(DIRS.mod, fileName));
        setInstalledMeta(fileName, { title: shared.some((rx) => rx.test(fileName)) ? "Fabric API" : mod.sub, neogul: mod.id });
      } else {
        const zip = new AdmZip(await downloadBuffer(dl.url));
        let extracted = 0;
        for (const entry of zip.getEntries()) {
          if (entry.isDirectory) continue;
          const base = path.basename(entry.entryName);
          if (!/\.jar$/i.test(base) || !pats.some((rx) => rx.test(base))) continue;
          await fsp.writeFile(path.join(DIRS.mod, safeName(base)), entry.getData());
          setInstalledMeta(base, { title: `${mod.name} (${base.replace(/\.jar$/i, "")})`, neogul: mod.id });
          extracted++;
        }
        if (!extracted) throw new Error("압축 파일 안에서 모드를 찾지 못했습니다.");
      }
    }
    log(`[너굴 모드] 설치: ${mod.name}`);
    return { ok: true };
  } catch (err) {
    log(`[너굴 모드] 설치 실패 ${mod.name}: ` + (err?.stack || err));
    return { ok: false, error: String(err?.message || err) };
  }
}

ipcMain.handle("neogul:remove", async (_e, id) => {
  const mod = NEOGUL_MODS.find((m) => m.id === id);
  if (!mod) return { ok: false };
  const pats = re(mod.patterns);
  for (const f of await modFiles()) {
    if (pats.some((rx) => rx.test(plain(f)))) {
      await fsp.rm(path.join(DIRS.mod, f), { force: true });
      setInstalledMeta(plain(f), null);
    }
  }
  return { ok: true };
});

// ─── 너굴마을 전용 모드 업데이트 확인 ─────────────────────────────────────────
// 위키에 올라온 파일(주소는 refreshWikiInfo 가 따라감)과 mods 폴더에 깔린 파일 이름을 비교.
//   jar 주소  → 주소의 파일 이름이 깔려 있지 않으면 새 버전
//   zip 주소  → ETag 가 바뀌었을 때만 받아서 안의 jar 이름을 적어 두고, 그 이름이 깔려 있지 않으면 새 버전
let neogulUpdates = []; // [{ id, name, files: [새 파일 이름] }]
let neogulCheckBusy = false;
async function zipJarNames(dl, pats) {
  const cache = store.get("neogulZipCache") || {};
  const c = cache[dl.url];
  let etag = null;
  try {
    const head = await fetch(dl.url, { method: "HEAD", headers: { "User-Agent": USER_AGENT }, timeout: 8000 });
    if (head.ok) etag = head.headers.get("etag") || head.headers.get("last-modified") || head.headers.get("content-length");
  } catch (_) {}
  if (c && (!etag || c.etag === etag)) return c.jars; // 못 물어봤으면 전에 본 걸로
  const zip = new AdmZip(await downloadBuffer(dl.url));
  const jars = zip.getEntries().filter((e) => !e.isDirectory).map((e) => path.basename(e.entryName)).filter((b) => /\.jar$/i.test(b) && pats.some((rx) => rx.test(b)));
  cache[dl.url] = { etag, jars, at: Date.now() };
  store.set("neogulZipCache", cache);
  return jars;
}
async function checkNeogulUpdates() {
  if (neogulCheckBusy) return neogulUpdates;
  neogulCheckBusy = true;
  try {
    const files = (await modFiles()).map(plain);
    const out = [];
    for (const m of NEOGUL_MODS) {
      const pats = re(m.patterns);
      const shared = re(m.shared);
      if (!pats.every((rx) => files.some((f) => rx.test(f)))) continue; // 안 깐 모드는 알리지 않음
      const want = [];
      for (const dl of m.downloads) {
        try {
          if (dl.kind === "jar") {
            const name = safeName(decodeURIComponent(new URL(dl.url).pathname.split("/").pop()));
            if (shared.some((rx) => rx.test(name))) continue; // 같이 쓰는 Fabric API 는 제외
            want.push(name);
          } else {
            want.push(...(await zipJarNames(dl, pats)).map(safeName));
          }
        } catch (err) {
          log(`[너굴 모드] 업데이트 확인 실패 ${m.name}: ` + (err?.message || err));
        }
      }
      const missing = want.filter((n) => !files.includes(n));
      if (missing.length) out.push({ id: m.id, name: m.name, files: missing });
    }
    const before = neogulUpdates.map((u) => u.id + ":" + u.files.join(",")).join("|");
    neogulUpdates = out;
    const after = out.map((u) => u.id + ":" + u.files.join(",")).join("|");
    if (before !== after) {
      if (out.length) log("[너굴 모드] 업데이트 있음: " + out.map((u) => `${u.name} → ${u.files.join(", ")}`).join(" / "));
      send("neogul:updates", out);
    }
    return out;
  } finally {
    neogulCheckBusy = false;
  }
}
ipcMain.handle("neogul:updates", () => neogulUpdates);
ipcMain.handle("neogul:check-updates", () => checkNeogulUpdates());
ipcMain.handle("neogul:update-all", async () => {
  if (gameProcess) return { ok: false, error: "게임을 끈 뒤에 업데이트해 주십시오." };
  const failed = [];
  let count = 0;
  for (const u of [...neogulUpdates]) {
    const mod = NEOGUL_MODS.find((m) => m.id === u.id);
    const pats = re(mod.patterns);
    // 꺼 둔 모드는 업데이트한 뒤에도 꺼 둠
    const wasOff = (await modFiles()).some((f) => /\.disabled$/i.test(f) && pats.some((rx) => rx.test(plain(f))));
    const r = await installNeogulMod(u.id);
    if (!r.ok) { failed.push(u.name); continue; }
    count++;
    if (wasOff) {
      for (const f of await modFiles()) {
        if (!/\.disabled$/i.test(f) && pats.some((rx) => rx.test(f))) await fsp.rename(path.join(DIRS.mod, f), path.join(DIRS.mod, f + ".disabled")).catch(() => {});
      }
    }
  }
  await checkNeogulUpdates();
  send("neogul:updated", {});
  return { ok: true, updated: count, failed };
});

ipcMain.handle("neogul:install-resourcepack", async () => {
  try {
    const dest = path.join(DIRS.resourcepack, NEOGUL_RESOURCEPACK.fileName);
    await download(NEOGUL_RESOURCEPACK.url, dest, (p) => send("dl:progress", { id: "neogul-rp", pct: Math.round(p) }));
    setInstalledMeta(NEOGUL_RESOURCEPACK.fileName, { title: NEOGUL_RESOURCEPACK.name, neogul: "resourcepack" });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
});

// ─── Modrinth (모드 / 리소스팩 / 쉐이더 검색 · 원클릭 설치) ────────────────────
async function mr(pathAndQuery) {
  const res = await fetch(MODRINTH + pathAndQuery, { headers: { "User-Agent": USER_AGENT } });
  if (!res.ok) throw new Error(`Modrinth 응답 오류 (${res.status})`);
  return res.json();
}
const MR_TYPE = { mod: "mod", resourcepack: "resourcepack", shader: "shader" };
const MR_LOADERS = { mod: ["fabric"], resourcepack: ["minecraft"], shader: ["iris"] };

ipcMain.handle("modrinth:search", async (_e, { kind, query, offset = 0, sort = "relevance" }) => {
  try {
    const facets = [[`project_type:${MR_TYPE[kind]}`], [`versions:${SERVER.mcVersion}`]];
    if (kind === "mod") facets.push(["categories:fabric"]);
    if (kind === "shader") facets.push(["categories:iris"]);
    const q = new URLSearchParams({
      query: query || "",
      facets: JSON.stringify(facets),
      index: ["relevance", "downloads", "follows", "newest", "updated"].includes(sort) ? sort : "relevance",
      limit: "20",
      offset: String(Math.max(0, Number(offset) || 0)),
    });
    const data = await mr(`/search?${q}`);
    const meta = installedMeta();
    const installedIds = new Set(Object.values(meta).map((m) => m.projectId).filter(Boolean));
    return {
      ok: true,
      total: data.total_hits,
      hits: data.hits.map((h) => ({
        id: h.project_id,
        slug: h.slug,
        title: h.title,
        author: h.author,
        desc: h.description,
        icon: h.icon_url || null,
        downloads: h.downloads,
        follows: h.follows,
        gallery: h.featured_gallery || h.gallery?.[0] || null,
        installed: installedIds.has(h.project_id),
      })),
    };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
});

ipcMain.handle("modrinth:project", async (_e, id) => {
  try {
    const p = await mr(`/project/${encodeURIComponent(id)}`);
    return {
      ok: true,
      project: {
        id: p.id,
        slug: p.slug,
        type: p.project_type,
        title: p.title,
        desc: p.description,
        body: p.body,
        icon: p.icon_url,
        downloads: p.downloads,
        follows: p.followers,
        categories: p.categories,
        gallery: (p.gallery || []).map((g) => g.url).slice(0, 8),
        url: `https://modrinth.com/${p.project_type}/${p.slug}`,
      },
    };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
});

// 이 프로젝트에서 26.1.2 에 맞는 가장 좋은 버전 (정식 > 베타 > 알파)
async function bestVersion(projectId, kind) {
  const q = new URLSearchParams({
    game_versions: JSON.stringify([SERVER.mcVersion]),
    loaders: JSON.stringify(MR_LOADERS[kind]),
  });
  let versions = await mr(`/project/${encodeURIComponent(projectId)}/version?${q}`);
  if (!versions.length && kind !== "mod") {
    // 리소스팩/쉐이더는 로더 표기가 제각각이라 버전만으로 한 번 더
    versions = await mr(`/project/${encodeURIComponent(projectId)}/version?game_versions=${encodeURIComponent(JSON.stringify([SERVER.mcVersion]))}`);
  }
  const rank = { release: 0, beta: 1, alpha: 2 };
  versions.sort((a, b) => (rank[a.version_type] ?? 3) - (rank[b.version_type] ?? 3) || new Date(b.date_published) - new Date(a.date_published));
  return versions[0] || null;
}

async function installProject(projectId, kind, seen = new Set()) {
  if (seen.has(projectId)) return [];
  seen.add(projectId);
  const version = await bestVersion(projectId, kind);
  if (!version) throw new Error(`${SERVER.mcVersion} 용 파일이 없습니다.`);
  const file = version.files.find((f) => f.primary) || version.files[0];
  const fileName = safeName(file.filename);
  const project = await mr(`/project/${encodeURIComponent(projectId)}`);
  const realId = project.id || projectId; // slug 로 불러도 진짜 id 로 기록
  seen.add(realId);

  // 같은 프로젝트의 예전 파일 지우기
  const meta = installedMeta();
  for (const [name, m] of Object.entries(meta)) {
    if (m.projectId === realId && name !== fileName) {
      await fsp.rm(path.join(DIRS[kind], name), { force: true });
      await fsp.rm(path.join(DIRS[kind], name + ".disabled"), { force: true });
      setInstalledMeta(name, null);
    }
  }
  await download(file.url, path.join(DIRS[kind], fileName), (p) =>
    send("dl:progress", { id: projectId, pct: Math.round(p) })
  );
  setInstalledMeta(fileName, { projectId: realId, versionId: version.id, slug: project.slug || null, title: project.title, icon: project.icon_url || null, kind });
  const installed = [project.title];

  // 모드는 꼭 필요한 의존 모드(Fabric API 등)도 같이
  if (kind === "mod") {
    for (const dep of version.dependencies || []) {
      if (dep.dependency_type !== "required" || !dep.project_id) continue;
      if (Object.values(installedMeta()).some((m) => m.projectId === dep.project_id)) continue;
      try {
        installed.push(...(await installProject(dep.project_id, "mod", seen)));
      } catch (err) {
        log(`[Modrinth] 의존 모드 설치 실패 ${dep.project_id}: ` + (err?.message || err));
      }
    }
  }
  return installed;
}

// 쉐이더용 Iris + Sodium
const IRIS_ID = "YL57xq9U";
const SODIUM_ID = "AANobbMI";
async function ensureShaderLoader() {
  const meta = Object.values(installedMeta());
  const files = await modFiles();
  const has = (projectId, rx) => meta.some((m) => m.projectId === projectId) || files.some((f) => rx.test(f));
  const added = [];
  if (!has(SODIUM_ID, /^sodium-/i)) added.push(...(await installProject(SODIUM_ID, "mod")));
  if (!has(IRIS_ID, /^iris-/i)) added.push(...(await installProject(IRIS_ID, "mod")));
  return added;
}

ipcMain.handle("modrinth:install", async (_e, { id, kind, apply }) => {
  try {
    const installed = await installProject(id, kind);
    let extra = [];
    let warning = null;
    if (kind === "shader") {
      try {
        extra = await ensureShaderLoader();
      } catch (err) {
        warning = `쉐이더용 Iris/Sodium 을 받지 못했습니다 (${err?.message || err}). 나중에 모드 탭에서 직접 설치해 주십시오.`;
      }
    }
    // "넣기까지" - 리소스팩/쉐이더는 설치하자마자 게임에 적용
    if (apply) {
      const fileName = Object.entries(installedMeta()).find(([, m]) => m.projectId === id)?.[0];
      if (fileName && kind === "resourcepack") setResourcePackEnabled(fileName, true);
      if (fileName && kind === "shader") setShader(fileName);
    }
    return { ok: true, installed: [...installed, ...extra], warning };
  } catch (err) {
    log(`[Modrinth] 설치 실패 ${id}: ` + (err?.stack || err));
    return { ok: false, error: String(err?.message || err) };
  }
});

// ─── 스킨 ────────────────────────────────────────────────────────────────────
ipcMain.handle("skin:current", async () => {
  const token = accessToken();
  if (!token) return { ok: false, needLogin: true };
  try {
    const res = await fetch("https://api.minecraftservices.com/minecraft/profile", {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) throw new Error(`프로필을 못 불러왔습니다 (${res.status})`);
    const p = await res.json();
    const skin = (p.skins || []).find((s) => s.state === "ACTIVE") || p.skins?.[0];
    const cape = (p.capes || []).find((c) => c.state === "ACTIVE");
    const toData = async (url) => (url ? "data:image/png;base64," + (await downloadBuffer(url)).toString("base64") : null);
    return {
      ok: true,
      name: p.name,
      variant: skin?.variant === "SLIM" ? "slim" : "classic",
      skin: await toData(skin?.url),
      cape: await toData(cape?.url),
    };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
});

ipcMain.handle("skin:pick", async () => {
  const r = await dialog.showOpenDialog(mainWindow, {
    properties: ["openFile"],
    filters: [{ name: "스킨 (PNG)", extensions: ["png"] }],
  });
  if (r.canceled || !r.filePaths[0]) return { ok: false };
  const buf = await fsp.readFile(r.filePaths[0]);
  // 64x64 또는 64x32 PNG 인지 확인 (IHDR 의 가로/세로)
  const isPng = buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const w = isPng ? buf.readUInt32BE(16) : 0;
  const h = isPng ? buf.readUInt32BE(20) : 0;
  if (!isPng || w !== 64 || (h !== 64 && h !== 32)) {
    return { ok: false, error: "64×64 크기의 PNG 스킨 파일만 쓸 수 있습니다." };
  }
  return { ok: true, path: r.filePaths[0], name: path.basename(r.filePaths[0]), dataUrl: "data:image/png;base64," + buf.toString("base64") };
});

ipcMain.handle("skin:upload", async (_e, { filePath, variant }) => {
  const token = accessToken();
  if (!token) return { ok: false, needLogin: true };
  try {
    const buf = await fsp.readFile(filePath);
    const form = new FormData();
    form.append("variant", variant === "slim" ? "slim" : "classic");
    form.append("file", new Blob([buf], { type: "image/png" }), path.basename(filePath));
    const res = await globalThis.fetch("https://api.minecraftservices.com/minecraft/profile/skins", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
    if (!res.ok) throw new Error(`스킨을 바꾸지 못했습니다 (${res.status})`);
    // 최근에 쓴 스킨 목록(이 PC 에만, 최대 12개)
    const dir = path.join(ROOT, "skins");
    await fsp.mkdir(dir, { recursive: true });
    const id = `skin-${Date.now()}`;
    const saved = path.join(dir, `${id}.png`);
    await fsp.writeFile(saved, buf);
    const list = (store.get("recentSkins") || []).slice(0, 11);
    list.unshift({ id, path: saved, variant: variant === "slim" ? "slim" : "classic", name: path.basename(filePath, ".png") });
    store.set("recentSkins", list);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
});

ipcMain.handle("skin:recent", async () => {
  const list = (store.get("recentSkins") || []).filter((s) => fs.existsSync(s.path));
  return Promise.all(
    list.map(async (s) => ({ ...s, dataUrl: "data:image/png;base64," + (await fsp.readFile(s.path)).toString("base64") }))
  );
});

// ─── 꾸미기: 주 1회 뽑기 · 보관함 · 도감 ──────────────────────────────────────
// 모든 기록은 마크 계정(uuid)별로 이 PC 에만 저장. 계정은 1개만 쓰므로 사실상 한 사람 것.
const WEEK_MS = 7 * 24 * 3600 * 1000;
const KST = 9 * 3600 * 1000;

// 한국 시간 월요일 0시를 기준으로 한 주
function weekStart(ts = Date.now()) {
  const k = new Date(ts + KST);
  const daysSinceMonday = (k.getUTCDay() + 6) % 7;
  return Date.UTC(k.getUTCFullYear(), k.getUTCMonth(), k.getUTCDate() - daysSinceMonday) - KST;
}

function currentUuid() {
  return String(secure.get("account")?.uuid || "").replace(/-/g, "") || null;
}
function getCollection(uuid) {
  const all = secure.get("collection") || {};
  const c = all[uuid] || {};
  c.owned = c.owned || {};
  if (!c.owned["nugul-orange"]) c.owned["nugul-orange"] = { count: 1, at: Date.now(), from: "기본" };
  c.history = c.history || [];
  return c;
}
function saveCollection(uuid, c) {
  const all = secure.get("collection") || {};
  all[uuid] = c;
  secure.set("collection", all);
}

// 노바 클라이언트 보관함(색상 · 테마) 읽기 - 노바클 파일은 읽기만 함
function readNovaCosmetics(uuid) {
  try {
    const file = path.join(app.getPath("appData"), "NovaClient", "config.json");
    if (!fs.existsSync(file)) return null;
    const data = JSON.parse(fs.readFileSync(file, "utf-8"));
    const all = data.player_data || {};
    const key = Object.keys(all).find((k) => k.replace(/-/g, "") === uuid);
    const pd = key ? all[key] : null;
    const owned = (pd?.ownedColors || []).filter((id) => COSMETICS.byId(id));
    return {
      owned,
      equippedColor: COSMETICS.byId(pd?.equippedColor)?.kind === "color" ? pd.equippedColor : null,
      equippedTheme: COSMETICS.byId(pd?.equippedThemeMode)?.kind === "theme" ? pd.equippedThemeMode : null,
      baseMode: data.settings?.theme === "light" ? "white" : null,
    };
  } catch (err) {
    log("[노바 보관함] 읽기 실패: " + (err?.message || err));
    return null;
  }
}

function importNova(uuid, c) {
  const nova = readNovaCosmetics(uuid);
  const added = [];
  if (nova) {
    for (const id of nova.owned) {
      if (c.owned[id]) continue;
      c.owned[id] = { count: 1, at: Date.now(), from: "노바클" };
      added.push(id);
    }
    if (!c.novaImported) {
      // 처음 가져올 때만 노바클에서 쓰던 그대로 장착
      if (nova.equippedColor && c.owned[nova.equippedColor]) c.equippedColor = nova.equippedColor;
      if (nova.equippedTheme && c.owned[nova.equippedTheme]) c.equippedTheme = nova.equippedTheme;
      if (nova.baseMode && !store.get("settings")?.baseMode) store.set("settings", { ...getSettings(), baseMode: nova.baseMode });
    }
  }
  c.novaImported = true;
  return { found: !!nova, added };
}

function collectionState(uuid, c, extra = {}) {
  const ws = weekStart();
  return {
    loggedIn: true,
    owned: c.owned,
    equippedColor: c.equippedColor || "nugul-orange",
    equippedTheme: c.equippedTheme || null,
    canPull: (c.lastPullWeek || 0) < ws,
    lastPull: c.history[0] || null,
    nextResetAt: ws + WEEK_MS,
    novaFound: !!readNovaCosmetics(uuid),
    ...extra,
    tampered: takeTamperNotice(),
  };
}

function takeTamperNotice() {
  loadSecure();
  const t = secureTampered;
  secureTampered = false;
  return t;
}

ipcMain.handle("cosmetics:state", () => {
  const uuid = currentUuid();
  if (!uuid) return { tampered: takeTamperNotice(), loggedIn: false, owned: { "nugul-orange": { count: 1, from: "기본" } }, equippedColor: "nugul-orange", equippedTheme: null, nextResetAt: weekStart() + WEEK_MS };
  const c = getCollection(uuid);
  let imported = [];
  if (!c.novaImported) imported = importNova(uuid, c).added; // 처음 한 번은 자동으로 가져옴
  saveCollection(uuid, c);
  return collectionState(uuid, c, { imported });
});

ipcMain.handle("cosmetics:import-nova", () => {
  const uuid = currentUuid();
  if (!uuid) return { ok: false, error: "먼저 로그인해 주십시오." };
  const c = getCollection(uuid);
  const r = importNova(uuid, c);
  saveCollection(uuid, c);
  if (!r.found) return { ok: false, error: "이 계정의 노바 클라이언트 보관함을 찾지 못했습니다." };
  return { ok: true, added: r.added };
});

function rollOnce() {
  const tiers = Object.entries(COSMETICS.RARITY).filter(([, r]) => r.weight > 0);
  const total = tiers.reduce((a, [, r]) => a + r.weight, 0);
  let roll = Math.random() * total;
  let tier = tiers[0][0];
  for (const [key, r] of tiers) {
    if ((roll -= r.weight) < 0) {
      tier = key;
      break;
    }
  }
  const pool = COSMETICS.ITEMS.filter((i) => i.rarity === tier);
  return pool[Math.floor(Math.random() * pool.length)];
}

// 뽑기는 PC 시계가 아니라 인터넷 시각으로 판단 (PC 날짜를 바꿔서 다시 뽑는 것 방지)
async function networkNow() {
  for (const url of ["https://mcng.kr/", "https://api.modrinth.com/", "https://www.google.com/"]) {
    try {
      const r = await fetch(url, { method: "HEAD", timeout: 8000, headers: { "User-Agent": USER_AGENT } });
      const t = Date.parse(r.headers.get("date") || "");
      if (Number.isFinite(t)) return t;
    } catch (_) {}
  }
  return null;
}

ipcMain.handle("cosmetics:pull", async () => {
  const uuid = currentUuid();
  if (!uuid) return { ok: false, needLogin: true };
  const now = await networkNow();
  if (!now) return { ok: false, error: "뽑기는 인터넷에 연결돼 있을 때만 할 수 있습니다." };
  if (Math.abs(now - Date.now()) > 10 * 60 * 1000) log(`[뽑기] PC 시계가 ${Math.round((Date.now() - now) / 60000)}분 어긋나 있음 - 인터넷 시각으로 판단`);
  const c = getCollection(uuid);
  const ws = weekStart(now);
  if ((c.lastPullWeek || 0) >= ws) return { ok: false, error: "이번 주 뽑기는 이미 했습니다." };
  // 겹치면 두 번까지 다시 굴려서 도감이 너무 안 차지 않게
  let item = rollOnce();
  for (let i = 0; i < 2 && c.owned[item.id]; i++) item = rollOnce();
  const isNew = !c.owned[item.id];
  const prev = c.owned[item.id];
  c.owned[item.id] = { count: (prev?.count || 0) + 1, at: prev?.at || Date.now(), from: prev?.from || "뽑기" };
  c.lastPullWeek = ws;
  c.history.unshift({ id: item.id, at: now, isNew });
  c.history = c.history.slice(0, 60);
  saveCollection(uuid, c);
  log(`[뽑기] ${item.name} (${item.rarity}${isNew ? ", 새로 얻음" : ""})`);
  return { ok: true, id: item.id, isNew, count: c.owned[item.id].count, state: collectionState(uuid, c) };
});

ipcMain.handle("cosmetics:equip", (_e, kind, id) => {
  const uuid = currentUuid();
  if (!uuid) return { ok: false, needLogin: true };
  const c = getCollection(uuid);
  if (id && (!c.owned[id] || COSMETICS.byId(id)?.kind !== kind)) return { ok: false, error: "갖고 있지 않은 아이템입니다." };
  if (kind === "color") c.equippedColor = id || "nugul-orange";
  if (kind === "theme") c.equippedTheme = id || null;
  saveCollection(uuid, c);
  return { ok: true, state: collectionState(uuid, c) };
});

// ─── 자동 업데이트 (GitHub Releases) ─────────────────────────────────────────
let updateState = { status: "idle" }; // idle | checking | none | downloading | ready | error
function setUpdate(st) {
  updateState = { ...updateState, ...st };
  send("update:state", updateState);
}
let pendingAutoInstall = false;
function autoInstallSoon(version) {
  log(`[업데이트] ${version || ""} 자동 설치 시작`);
  send("update:installing", { version });
  // 화면에 "업데이트 중" 알림이 잠깐 보이게 하고 완전히 종료 → 설치 → 다시 실행
  setTimeout(() => {
    if (gameProcess || launching) { pendingAutoInstall = true; return; }
    try { autoUpdater.quitAndInstall(true, true); } catch (err) { log("[업데이트] 설치 실패: " + (err?.message || err)); }
  }, 2500);
}
function setupAutoUpdate() {
  if (!app.isPackaged) return; // npm start 로 켤 땐 안 함
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true; // 받아만 두면 다음에 끌 때 설치됨
  autoUpdater.on("checking-for-update", () => setUpdate({ status: "checking" }));
  autoUpdater.on("update-not-available", () => setUpdate({ status: "none" }));
  autoUpdater.on("update-available", (info) => setUpdate({ status: "downloading", version: info.version, pct: 0 }));
  autoUpdater.on("download-progress", (p) => setUpdate({ status: "downloading", pct: Math.round(p.percent) }));
  autoUpdater.on("update-downloaded", (info) => {
    setUpdate({ status: "ready", version: info.version });
    // 노바클처럼: 마크가 꺼져 있으면 바로 조용히 설치하고 다시 켬, 켜져 있으면 끈 직후에
    if (gameProcess || launching) {
      pendingAutoInstall = true;
      log(`[업데이트] ${info.version} 받음 - 게임을 끄면 설치`);
    } else {
      autoInstallSoon(info.version);
    }
  });
  autoUpdater.on("error", (err) => {
    log("[업데이트] " + (err?.message || err));
    setUpdate({ status: "error" });
  });
  checkUpdateNow(true);
  // 5분마다 + 창을 다시 볼 때 + 게임을 껐을 때 확인 (받는 중이거나 이미 받아 둔 때는 건너뜀)
  setInterval(() => checkUpdateNow(), 5 * 60 * 1000);
  app.on("browser-window-focus", () => checkUpdateNow());
}
let lastUpdateCheck = 0;
function checkUpdateNow(force) {
  if (!app.isPackaged) return;
  if (["checking", "downloading", "ready"].includes(updateState.status)) return;
  if (!force && Date.now() - lastUpdateCheck < 60 * 1000) return; // 너무 잦지 않게 1분 간격은 둠
  lastUpdateCheck = Date.now();
  autoUpdater.checkForUpdates().catch(() => {});
}
// ─── 서버 추천 여부: 게임 채팅에 뜨는 서버 안내로 알아냄 ─────────────────────────
//   "<내 닉네임>님이 오늘 N번째로 서버를 추천해주셨습니다!" / "추천 보상이 /우편함으로 지급되었습니다!"
function watchRecommend(text) {
  if (!text.includes("[CHAT]") || !text.includes("추천")) return;
  if (!/\[System\] \[CHAT\]/.test(text)) return; // 다른 유저가 채팅으로 따라 친 건 무시
  const name = secure.get("account")?.name;
  const mine = name && text.includes(`${name}님이 오늘`) && text.includes("서버를 추천해주셨습니다");
  if (!mine && !text.includes("추천 보상이 /우편함으로 지급되었습니다")) return;
  const day = (ms) => new Date(ms + 9 * 3600 * 1000).toISOString().slice(0, 10);
  if (day(store.get("recommendAt") || 0) === day(Date.now())) return; // 오늘 이미 기록함 (안내가 두 줄 연달아 옴)
  store.set("recommendAt", Date.now());
  log("[추천] 오늘 서버 추천 확인");
  send("rec:done", { at: Date.now() });
}
ipcMain.handle("rec:get", () => ({ at: store.get("recommendAt") || 0 }));

ipcMain.handle("update:state", () => ({ ...updateState, packaged: app.isPackaged }));
ipcMain.handle("update:check", async () => {
  if (!app.isPackaged) return { ok: false, error: "설치한 버전에서만 업데이트를 확인할 수 있습니다." };
  try {
    await autoUpdater.checkForUpdates();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
});
ipcMain.handle("update:install", () => {
  if (gameProcess) return { ok: false, error: "게임을 끈 다음 업데이트할 수 있습니다." };
  setImmediate(() => autoUpdater.quitAndInstall(true, true)); // 조용히 설치하고 다시 켜짐
  return { ok: true };
});

// ─── 계산기 (요리 시세) · 질문 도우미 (위키) ─────────────────────────────────
// 요리 시세는 매일 00시에 바뀌고, 00:30(한국 시간)에 받아와서 화면에 바로 반영합니다.
// 위키 · 규칙 페이지는 질문 도우미가 찾아볼 수 있게 받아서 PC에 저장해 둡니다(12시간마다 새로).
const COOK_API = "https://mcng.kr/api/v1/public/cook/prices";
const COOK_HISTORY = "https://mcng.kr/data/cook-price-history.json";
const KB_PAGES = { wiki: "https://mcng.kr/wiki", rules: "https://mcng.kr/rules" };
const KST_MS = 9 * 3600 * 1000;
const TOOLS_DIR = path.join(ROOT, "tools");
const cookFile = path.join(TOOLS_DIR, "cook-prices.json");
const kbFile = (k) => path.join(TOOLS_DIR, `kb-${k}.html`);
const kbMeta = path.join(TOOLS_DIR, "kb-meta.json");

const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch (_) { return d; } };
const writeFile = (f, data) => { try { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data); } catch (e) { log("[도구] 저장 실패 " + e.message); } };
const kstToday = () => new Date(Date.now() + KST_MS).toISOString().slice(0, 10);

let cook = Object.assign({ prices: null, history: null, fetchedAt: 0, error: null, nextRefresh: 0 }, readJson(cookFile, {}));
let cookTimer = null, cookRetry = null;

function nextCookRefresh() {
  const k = new Date(Date.now() + KST_MS);
  let t = Date.UTC(k.getUTCFullYear(), k.getUTCMonth(), k.getUTCDate(), 0, 30) - KST_MS;
  if (t <= Date.now()) t += 24 * 3600 * 1000;
  return t;
}
async function getJsonFrom(url) {
  const r = await fetch(url, { headers: { Accept: "application/json", "User-Agent": "Nugulient" }, timeout: 15000 });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}
async function refreshCook(reason) {
  try {
    const [p, h] = await Promise.all([getJsonFrom(COOK_API), getJsonFrom(COOK_HISTORY).catch(() => null)]);
    if (!p || !p.success || !p.data) throw new Error("시세 응답 형식이 다릅니다");
    cook.prices = p.data;
    if (h && h.days) cook.history = h;
    cook.fetchedAt = Date.now();
    cook.error = null;
    writeFile(cookFile, JSON.stringify({ prices: cook.prices, history: cook.history, fetchedAt: cook.fetchedAt }));
    clearTimeout(cookRetry);
    if (reason === "schedule" && cook.prices.date !== kstToday()) cookRetry = setTimeout(() => refreshCook("schedule"), 5 * 60 * 1000);
  } catch (e) {
    cook.error = String(e.message || e);
    clearTimeout(cookRetry);
    cookRetry = setTimeout(() => refreshCook(reason), 5 * 60 * 1000);
  }
  scheduleCook();
  send("calc:data", cook);
  return cook;
}
function scheduleCook() {
  clearTimeout(cookTimer);
  cook.nextRefresh = nextCookRefresh();
  const wait = Math.min(cook.nextRefresh - Date.now(), 10 * 60 * 1000);
  cookTimer = setTimeout(() => (Date.now() >= cook.nextRefresh - 1000 ? refreshCook("schedule") : scheduleCook()), Math.max(1000, wait));
}
function cookStale() {
  if (!cook.prices) return true;
  if (cook.prices.date === kstToday()) return false;
  const k = new Date(Date.now() + KST_MS);
  return k.getUTCHours() * 60 + k.getUTCMinutes() >= 30;
}
function startCookSchedule() {
  refreshCook("startup");
  powerMonitor.on("resume", () => (cookStale() ? refreshCook("schedule") : scheduleCook()));
  setInterval(() => { if (cookStale()) refreshCook("schedule"); }, 3600 * 1000);
}
ipcMain.handle("calc:get", () => cook);
ipcMain.handle("calc:refresh", () => refreshCook("manual"));
ipcMain.handle("calc:copy", (_e, text) => { clipboard.writeText(String(text)); return true; });
ipcMain.handle("calc:save-file", async (_e, name, text) => {
  const r = await dialog.showSaveDialog(mainWindow, {
    defaultPath: path.join(app.getPath("downloads"), String(name).replace(/[\\/:*?"<>|]/g, "_")),
    filters: [{ name: "Nova Calculator", extensions: ["json"] }],
  });
  if (r.canceled || !r.filePath) return null;
  fs.writeFileSync(r.filePath, String(text), "utf8");
  return r.filePath;
});
ipcMain.handle("calc:open-file", async () => {
  const r = await dialog.showOpenDialog(mainWindow, { properties: ["openFile"], filters: [{ name: "Nova Calculator", extensions: ["json"] }] });
  if (r.canceled || !r.filePaths[0]) return null;
  if (fs.statSync(r.filePaths[0]).size > 2 * 1024 * 1024) return null;
  return fs.readFileSync(r.filePaths[0], "utf8");
});

// 위키 · 규칙 원문 (질문 도우미용)
ipcMain.handle("kb:get", async (_e, force) => {
  const meta = readJson(kbMeta, {});
  const fresh = meta.fetchedAt && Date.now() - meta.fetchedAt < 12 * 3600 * 1000;
  const out = { pages: {}, fetchedAt: meta.fetchedAt || 0, error: null };
  if (force || !fresh) {
    try {
      for (const [k, url] of Object.entries(KB_PAGES)) {
        const r = await fetch(url, { headers: { "User-Agent": "Nugulient" }, timeout: 20000 });
        if (!r.ok) throw new Error(`${k} HTTP ${r.status}`);
        writeFile(kbFile(k), await r.text());
      }
      out.fetchedAt = Date.now();
      writeFile(kbMeta, JSON.stringify({ fetchedAt: out.fetchedAt }));
    } catch (e) {
      out.error = String(e.message || e);
    }
  }
  for (const k of Object.keys(KB_PAGES)) {
    try { out.pages[k] = fs.readFileSync(kbFile(k), "utf8"); } catch (_) { /* 아직 없음 */ }
  }
  return out;
});


// ─── 너굴마을 정보 자동으로 받아오기 (랭킹 · 전용 모드 최신 파일 · 사이트 이미지) ────
// 2시간마다(+켤 때, PC 가 잠에서 깰 때) 받아와서 PC 에 저장해 두고, 못 받으면 저장된 걸 보여줌.
const RANK_URL = "https://mcng.kr/data/rankings.json";
const INFO_EVERY = 2 * 3600 * 1000;
const rankFile = path.join(ROOT, "tools", "rankings.json");
let rank = Object.assign({ data: null, fetchedAt: 0, error: null }, readJson(rankFile, {}));

async function refreshRankings() {
  try {
    const r = await fetch(`${RANK_URL}?t=${Date.now()}`, { headers: { Accept: "application/json", "User-Agent": USER_AGENT }, timeout: 15000 });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const data = await r.json();
    if (!data || typeof data !== "object" || !data.updated) throw new Error("랭킹 형식이 다릅니다");
    rank = { data, fetchedAt: Date.now(), error: null };
    writeFile(rankFile, JSON.stringify(rank));
  } catch (err) {
    rank.error = String(err?.message || err);
    log("[랭킹] 받기 실패: " + rank.error);
  }
  send("rank:data", rank);
  return rank;
}

// 위키에 올라온 전용 모드 · 리소스팩 링크를 읽어서, 파일 이름(버전)이 바뀌었으면 새 주소로 바꿔 둠
// 예) ng-koreanchat-2.1.4.jar → ng-koreanchat-2.1.5.jar
const stemOf = (u) => decodeURIComponent(String(u).split(/[?#]/)[0].split("/").pop()).toLowerCase().replace(/\d+(\.\d+)*/g, "#");
const versionOf = (u) => (decodeURIComponent(String(u).split(/[?#]/)[0].split("/").pop()).match(/\d+\.\d+(\.\d+)?/) || [null])[0];

function applyModOverrides() {
  const o = store.get("modUrlOverrides") || {};
  for (const m of NEOGUL_MODS) {
    for (const dl of m.downloads) {
      const base = dl.originalUrl || (dl.originalUrl = dl.url);
      dl.url = o[base] || base;
    }
    if (!m.originalSub) m.originalSub = m.sub;
    const main = m.downloads[0];
    const oldV = versionOf(main.originalUrl), newV = versionOf(main.url);
    m.sub = oldV && newV && oldV !== newV ? m.originalSub.replace(oldV, newV) : m.originalSub;
  }
  if (!NEOGUL_RESOURCEPACK.originalUrl) NEOGUL_RESOURCEPACK.originalUrl = NEOGUL_RESOURCEPACK.url;
  NEOGUL_RESOURCEPACK.url = o[NEOGUL_RESOURCEPACK.originalUrl] || NEOGUL_RESOURCEPACK.originalUrl;
}
applyModOverrides();

async function refreshWikiInfo() {
  try {
    const r = await fetch("https://mcng.kr/wiki", { headers: { "User-Agent": USER_AGENT }, timeout: 20000 });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const html = await r.text();
    const links = [...new Set([...html.matchAll(/href=["']([^"']*\/mods\/[^"'#]+)["']/gi)].map((m) => new URL(m[1].replace(/&amp;/g, "&"), "https://mcng.kr/").toString()))];
    if (!links.length) return;
    const o = store.get("modUrlOverrides") || {};
    const targets = [...NEOGUL_MODS.flatMap((m) => m.downloads.map((d) => d.originalUrl || d.url)), NEOGUL_RESOURCEPACK.originalUrl || NEOGUL_RESOURCEPACK.url];
    let changed = 0;
    for (const base of targets) {
      const found = links.find((l) => stemOf(l) === stemOf(base));
      if (!found) continue;
      const next = found === base ? undefined : found;
      if (o[base] !== next) {
        if (next) o[base] = next; else delete o[base];
        changed++;
        log(`[위키] 전용 파일 주소 갱신: ${stemOf(base)} → ${next || base}`);
      }
    }
    if (changed) {
      store.set("modUrlOverrides", o);
      applyModOverrides();
      send("neogul:updated", {});
    }
  } catch (err) {
    log("[위키] 정보 받기 실패: " + (err?.message || err));
  }
}

// 로고 · 섬 전경 사진을 PC 에 받아 둠 (너굴마을 운영진 허락 받음 - 비상업적 사용)
const IMG_DIR = path.join(ROOT, "tools", "images");
const imgFile = (k) => path.join(IMG_DIR, `${k}.png`);
async function refreshImages(force) {
  let changed = false;
  for (const [k, url] of Object.entries(IMAGES)) {
    try {
      const f = imgFile(k);
      const st = fs.existsSync(f) ? fs.statSync(f) : null;
      if (st && !force && Date.now() - st.mtimeMs < 24 * 3600 * 1000) continue;
      const buf = await downloadBuffer(url);
      if (buf.length < 100 || buf.slice(1, 4).toString() !== "PNG") throw new Error("PNG 가 아닙니다");
      writeFile(f, buf);
      changed = true;
    } catch (err) {
      log(`[이미지] ${k} 받기 실패: ` + (err?.message || err));
    }
  }
  if (changed) send("images:updated", {});
}
ipcMain.handle("images:get", () => {
  const out = {};
  for (const k of Object.keys(IMAGES)) {
    try { out[k] = "data:image/png;base64," + fs.readFileSync(imgFile(k)).toString("base64"); } catch (_) { out[k] = IMAGES[k]; }
  }
  return out;
});

async function refreshSiteInfo() {
  await Promise.allSettled([refreshRankings(), refreshWikiInfo(), refreshImages()]);
  await checkNeogulUpdates().catch(() => {});
}
function startSiteInfoSchedule() {
  refreshSiteInfo();
  setInterval(refreshSiteInfo, INFO_EVERY);
  powerMonitor.on("resume", () => { if (Date.now() - (rank.fetchedAt || 0) > INFO_EVERY) refreshSiteInfo(); });
}
ipcMain.handle("rank:get", () => rank);
ipcMain.handle("rank:refresh", () => refreshRankings());


// ─── 망고's pick · 너굴마을 기본 모드 한 번에 설치 ─────────────────────────────
function installedProjectKeys() {
  const keys = new Set();
  for (const m of Object.values(installedMeta())) {
    if (m.projectId) keys.add(m.projectId);
    if (m.slug) keys.add(m.slug);
  }
  return keys;
}

ipcMain.handle("picks:get", () => {
  const have = installedProjectKeys();
  const out = {};
  for (const [kind, list] of Object.entries(MANGO_PICKS)) {
    out[kind] = list.map((p) => ({ ...p, installed: have.has(p.id) }));
  }
  return out;
});

let picksBusy = false;
ipcMain.handle("picks:install-all", async (_e, kind) => {
  if (picksBusy) return { ok: false, error: "이미 설치하는 중입니다." };
  const list = MANGO_PICKS[kind];
  if (!list) return { ok: false };
  picksBusy = true;
  const failed = [];
  let done = 0;
  try {
    const todo = list.filter((p) => !installedProjectKeys().has(p.id));
    for (const p of todo) {
      send("picks:progress", { kind, done, total: todo.length, title: p.title });
      try {
        // 앞에서 의존 모드로 이미 깔렸으면 건너뜀
        if (!installedProjectKeys().has(p.id)) await installProject(p.id, kind);
      } catch (err) {
        failed.push(p.title);
        log(`[망고's pick] ${p.title} 설치 실패: ` + (err?.message || err));
      }
      done++;
    }
    if (kind === "shader") {
      try { await ensureShaderLoader(); } catch (_) {}
    }
    send("picks:progress", { kind, done, total: todo.length, finished: true });
    return { ok: true, installed: done - failed.length, failed };
  } finally {
    picksBusy = false;
  }
});

ipcMain.handle("neogul:install-all", async () => {
  const files = await modFiles();
  const failed = [];
  let count = 0;
  for (const m of NEOGUL_MODS) {
    const pats = re(m.patterns);
    const has = pats.every((rx) => files.some((f) => rx.test(plain(f))));
    if (has) continue;
    send("picks:progress", { kind: "neogul", title: m.name });
    try {
      // neogul:install 과 같은 길 - 핸들러를 직접 부를 수 없어서 내부 함수로
      const r = await installNeogulMod(m.id);
      if (r.ok) count++; else failed.push(m.name);
    } catch (_) {
      failed.push(m.name);
    }
  }
  return { ok: true, installed: count, failed };
});


// ─── 다른 런처에서 프로필 가져오기 (26.1.2 Fabric) ────────────────────────────
// CurseForge · Modrinth App · Prism/MultiMC 계열 · ATLauncher · 공식 런처(.minecraft) · 노바 클라이언트의
// 게임 폴더를 찾아서 모드 · 리소스팩 · 쉐이더 · 설정을 너굴라이언트 게임 폴더로 "복사"함(원본은 건드리지 않음).
const IMPORT_SKIP_MOD = /^(builtin-|novaclient-mod-|lunaslight-|ng-modchecker)/i; // 우리 런처가 넣는 것 · 없어진 모드체커
function readJsonSafe(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf-8")); } catch (_) { return null; }
}
function listDirs(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => path.join(dir, d.name)); } catch (_) { return []; }
}
// 그 폴더에서 마지막으로 켠 게임의 버전 · 로더를 로그 첫머리에서 읽음
function versionFromLog(gameDir) {
  try {
    const fd = fs.openSync(path.join(gameDir, "logs", "latest.log"), "r");
    const buf = Buffer.alloc(16384);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const head = buf.slice(0, n).toString("utf-8");
    let m = head.match(/Loading Minecraft (\S+) with (Fabric|Quilt) Loader/i);
    if (m) return { version: m[1], loader: m[2].toLowerCase() };
    m = head.match(/--version,? ?(\S*?forge\S*)/i) || head.match(/(NeoForge|Forge Mod Loader|ModLauncher)/i);
    if (m) return { version: null, loader: "forge" };
  } catch (_) {}
  return { version: null, loader: null };
}
function countIn(dir, rx) {
  try { return fs.readdirSync(dir).filter((n) => rx.test(n)).length; } catch (_) { return 0; }
}
function describeInstance(source, name, gameDir, meta = {}) {
  if (!fs.existsSync(gameDir)) return null;
  if (path.resolve(gameDir).toLowerCase() === path.resolve(GAME_DIR).toLowerCase()) return null;
  const log = meta.version && meta.loader ? {} : versionFromLog(gameDir);
  const version = meta.version || log.version || null;
  const loader = (meta.loader || log.loader || "").toLowerCase() || null;
  const counts = {
    mods: countIn(path.join(gameDir, "mods"), /\.jar(\.disabled)?$/i),
    resourcepacks: countIn(path.join(gameDir, "resourcepacks"), /./),
    shaders: countIn(path.join(gameDir, "shaderpacks"), /^(?!.*\.txt$).+/i),
    settings: fs.existsSync(path.join(gameDir, "options.txt")),
    logs: countIn(path.join(gameDir, "logs"), /\.log(\.gz)?$/i),
  };
  if (!counts.mods && !counts.resourcepacks && !counts.shaders && !counts.settings && !counts.logs) return null;
  let ok = true, reason = "";
  if (version && version !== SERVER.mcVersion) { ok = false; reason = `${version} 버전이라 가져올 수 없습니다`; }
  else if (loader && loader !== "fabric") { ok = false; reason = `${loader === "forge" ? "Forge" : loader} 프로필이라 가져올 수 없습니다`; }
  else if (!version) reason = "버전을 확인하지 못했습니다 (26.1.2 Fabric 이 맞는지 확인해 주십시오)";
  return { source, name, dir: gameDir, version, loader, counts, ok, reason };
}
function scanImportSources() {
  const appData = app.getPath("appData");
  const home = app.getPath("home");
  const out = [];
  const push = (x) => { if (x) out.push(x); };
  // CurseForge
  for (const root of [path.join(home, "curseforge", "minecraft", "Instances"), path.join(home, "Documents", "curseforge", "minecraft", "Instances")]) {
    for (const d of listDirs(root)) {
      const j = readJsonSafe(path.join(d, "minecraftinstance.json")) || {};
      const lname = String(j.baseModLoader?.name || "").toLowerCase();
      push(describeInstance("CurseForge", j.name || path.basename(d), d, {
        version: j.gameVersion || j.baseModLoader?.minecraftVersion || null,
        loader: lname.includes("fabric") ? "fabric" : lname.includes("quilt") ? "quilt" : lname ? "forge" : null,
      }));
    }
  }
  // Modrinth App (버전 정보는 앱 DB 안에 있어서 로그로 확인)
  for (const root of [path.join(appData, "ModrinthApp", "profiles"), path.join(appData, "com.modrinth.theseus", "profiles")]) {
    for (const d of listDirs(root)) push(describeInstance("Modrinth", path.basename(d), d));
  }
  // Prism · MultiMC · PolyMC 계열
  for (const [label, root] of [["Prism Launcher", path.join(appData, "PrismLauncher", "instances")], ["PolyMC", path.join(appData, "PolyMC", "instances")], ["MultiMC", path.join(appData, "MultiMC", "instances")]]) {
    for (const d of listDirs(root)) {
      const game = [path.join(d, "minecraft"), path.join(d, ".minecraft")].find((g) => fs.existsSync(g));
      if (!game) continue;
      const comps = readJsonSafe(path.join(d, "mmc-pack.json"))?.components || [];
      const uid = (u) => comps.find((c) => c.uid === u);
      let name = path.basename(d);
      try { name = (fs.readFileSync(path.join(d, "instance.cfg"), "utf-8").match(/^name=(.+)$/m) || [])[1]?.trim() || name; } catch (_) {}
      push(describeInstance(label, name, game, {
        version: uid("net.minecraft")?.version || null,
        loader: uid("net.fabricmc.fabric-loader") ? "fabric" : uid("org.quiltmc.quilt-loader") ? "quilt" : uid("net.minecraftforge") || uid("net.neoforged") ? "forge" : null,
      }));
    }
  }
  // ATLauncher
  for (const d of listDirs(path.join(appData, "ATLauncher", "instances"))) {
    const j = readJsonSafe(path.join(d, "instance.json")) || {};
    const t = String(j.launcher?.loaderVersion?.type || "").toLowerCase();
    push(describeInstance("ATLauncher", j.launcher?.name || path.basename(d), d, { version: j.id || null, loader: t.includes("fabric") ? "fabric" : t ? "forge" : null }));
  }
  // 노바 클라이언트 프로필
  for (const d of listDirs(path.join(appData, "NovaClient", "profiles"))) push(describeInstance("노바 클라이언트", path.basename(d), d));
  // 공식 런처
  push(describeInstance("공식 런처", ".minecraft", path.join(appData, ".minecraft")));
  // 가져올 수 있는 것 먼저, 그 안에서는 모드 많은 순
  return out.sort((a, b) => (b.ok - a.ok) || ((b.version === SERVER.mcVersion) - (a.version === SERVER.mcVersion)) || (b.counts.mods - a.counts.mods));
}
function fabricModInfo(file) {
  try {
    const entry = new AdmZip(file).getEntry("fabric.mod.json");
    if (!entry) return null;
    const j = JSON.parse(entry.getData().toString("utf-8").replace(/[\u0000-\u001f]+/g, " "));
    return { id: String(j.id || ""), name: String(j.name || j.id || "") };
  } catch (_) {
    return null;
  }
}
async function copyNew(src, dest) {
  if (fs.existsSync(dest)) return false;
  await fsp.cp(src, dest, { recursive: true, force: false, errorOnExist: false });
  return true;
}
// 게임 로그(채팅 · 거래 기록이 들어 있음 - 기록 앱이 읽음)를 우리 logs 폴더로 복사.
//   날짜가 붙은 압축 로그(2026-11-20-1.log.gz): 같은 이름이 있으면 그 날짜의 다음 번호로
//   latest.log: 게임이 다음에 켜질 때 덮어쓰므로, 마지막으로 고쳐진 날짜의 압축 로그로 바꿔서 넣음
async function importLogs(srcDir) {
  const zlib = require("zlib");
  const destDir = path.join(GAME_DIR, "logs");
  await fsp.mkdir(destDir, { recursive: true });
  const names = (await fsp.readdir(srcDir).catch(() => [])).filter((n) => /\.log(\.gz)?$/i.test(n));
  const sizes = new Map(); // 이미 있는 파일 (이름 → 크기) - 같은 걸 두 번 넣지 않게
  for (const n of await fsp.readdir(destDir).catch(() => [])) { try { sizes.set(n, fs.statSync(path.join(destDir, n)).size); } catch (_) {} }
  const freeName = (date) => { for (let i = 1; i < 10000; i++) { const n = `${date}-${i}.log.gz`; if (!sizes.has(n)) return n; } return `${date}-${Date.now()}.log.gz`; };
  const done = new Set(store.get("importedLogs") || []); // 원본 경로|크기|수정시각
  let count = 0;
  for (const n of names) {
    try {
      const src = path.join(srcDir, n);
      const st = fs.statSync(src);
      if (!st.isFile() || !st.size) continue;
      const key = `${src}|${st.size}|${Math.round(st.mtimeMs)}`;
      if (done.has(key)) continue;
      const dated = n.match(/^(\d{4}-\d{2}-\d{2})-\d+\.log\.gz$/i);
      if (dated) {
        if (sizes.get(n) === st.size) { done.add(key); continue; } // 같은 파일이 이미 있음
        const dest = sizes.has(n) ? freeName(dated[1]) : n;
        await fsp.copyFile(src, path.join(destDir, dest));
        await fsp.utimes(path.join(destDir, dest), st.atime, st.mtime).catch(() => {});
        sizes.set(dest, st.size);
      } else if (/^(latest|debug)\.log$/i.test(n)) {
        if (!/^latest\.log$/i.test(n)) continue; // debug.log 는 필요 없음
        const d = new Date(st.mtimeMs - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
        const dest = freeName(d);
        await fsp.writeFile(path.join(destDir, dest), zlib.gzipSync(await fsp.readFile(src)));
        await fsp.utimes(path.join(destDir, dest), st.atime, st.mtime).catch(() => {});
        sizes.set(dest, -1);
      } else {
        continue; // 그 밖의 로그(모드가 따로 쓰는 것 등)는 넣지 않음
      }
      done.add(key);
      count++;
    } catch (err) {
      log(`[가져오기] 로그 ${n} 실패: ` + (err?.message || err));
    }
  }
  store.set("importedLogs", [...done].slice(-5000));
  return count;
}
// 그 밖의 데이터 전부: 지도 · 웨이포인트(xaero, journeymap 등) · 스크린샷 · 서버 목록 · 모드가 게임 폴더에 따로 두는 파일들.
// 게임 자체 파일 · 캐시 · 싱글 월드처럼 크거나 필요 없는 것만 빼고, 이미 있는 파일은 덮지 않음.
const IMPORT_DATA_SKIP = new Set(["mods", "resourcepacks", "shaderpacks", "config", "logs", "options.txt", "iris.properties",
  "versions", "libraries", "assets", "natives", "bin", "runtime", "jre", "java", "meta", "cache", "caches", "webcache", "webcache2", "downloads",
  "crash-reports", "debug", "saves", "backups", "server-resource-packs", "clips", "replay_recordings", "replay_videos", ".fabric", ".mixin.out", ".cache", ".git",
  "launcher_profiles.json", "launcher_accounts.json", "launcher_accounts_microsoft_store.json", "launcher_msa_credentials.bin", "launcher_msa_credentials_microsoft_store.bin",
  "launcher_settings.json", "launcher_log.txt", "launcher_cef_log.txt", "launcher_entitlements.json", "launcher_entitlements_microsoft_store.json", "launcher_gamer_pics.json",
  "launcher_gamer_pics_microsoft_store.json", "launcher_product_state.json", "launcher_ui_state.json", "launcher_ui_state_microsoft_store.json", "treatment_tags.json",
  "usercache.json", "usernamecache.json", "realms_persistence.json", "command_history.txt", "hs_err_pid.log",
  "minecraftinstance.json", "profile.json", "modrinth.index.json", "instance.cfg", "mmc-pack.json", "instance.json", "icon.png", "icon.jpeg"]);
async function importOtherData(dir) {
  let count = 0;
  for (const ent of await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const n = ent.name;
    if (IMPORT_DATA_SKIP.has(n.toLowerCase()) || /^\.(luna|nova)-/i.test(n) || /^hs_err_pid|\.(exe|dll|lnk|tmp|lock)$/i.test(n)) continue;
    if (!ent.isDirectory() && !ent.isFile()) continue;
    try {
      const dest = path.join(GAME_DIR, safeName(n));
      const existed = fs.existsSync(dest);
      if (ent.isFile() && existed) continue;
      await fsp.cp(path.join(dir, n), dest, { recursive: true, force: false, errorOnExist: false });
      if (!existed) count++;
    } catch (err) {
      log(`[가져오기] ${n} 실패: ` + (err?.message || err));
    }
  }
  return count;
}

async function importProfile(dir, opts = {}) {
  if (gameProcess || launching) return { ok: false, error: "게임을 끈 다음에 해 주십시오." };
  if (!dir || !fs.existsSync(dir)) return { ok: false, error: "폴더를 찾지 못했습니다." };
  const res = { ok: true, mods: 0, resourcepacks: 0, shaders: 0, settings: false, logs: 0, data: 0, skipped: [] };
  try {
    if (opts.mods) {
      const have = new Set();
      const existing = [];
      for (const f of await modFiles()) {
        const info = MODCOMPAT.readMod(path.join(DIRS.mod, f));
        if (info?.id) have.add(info.id);
        if (info && !/\.disabled$/i.test(f)) existing.push({ file: "have:" + f, info });
      }
      const srcDir = path.join(dir, "mods");
      const cands = [];
      for (const f of (await fsp.readdir(srcDir).catch(() => [])).filter((n) => /\.jar(\.disabled)?$/i.test(n))) {
        const base = plain(f);
        if (IMPORT_SKIP_MOD.test(base)) continue;
        const info = MODCOMPAT.readMod(path.join(srcDir, f));
        if (!info) { res.skipped.push(`${base} (Fabric 모드가 아님)`); continue; }
        if (/^(feather|lunarclient|badlion|labymod)/i.test(info.id)) { res.skipped.push(`${info.name || base} (다른 클라이언트 전용 모드)`); continue; }
        if (info.id && have.has(info.id)) continue; // 이미 있는 모드
        if (fs.existsSync(path.join(DIRS.mod, base)) || fs.existsSync(path.join(DIRS.mod, base + ".disabled"))) continue;
        cands.push({ file: f, info });
      }
      // 26.1.2 에서 켜질 수 없는 모드(다른 버전용 · 필요한 모드가 없는 것)는 가져오지 않음 - 넣으면 게임이 안 켜짐
      const bad = new Map(MODCOMPAT.findIncompatible([...existing, ...cands], SERVER.mcVersion, { lenientFabric: true }).map((b) => [b.file, b]));
      for (const c of cands) {
        const base = plain(c.file);
        if (bad.has(c.file)) { res.skipped.push(`${c.info.name || base} (${bad.get(c.file).reason})`); continue; }
        await fsp.copyFile(path.join(srcDir, c.file), path.join(DIRS.mod, safeName(c.file)));
        setInstalledMeta(base, { title: c.info.name || base.replace(/\.jar$/i, ""), kind: "mod", imported: true });
        res.mods++;
      }
    }
    if (opts.resourcepacks) {
      const srcDir = path.join(dir, "resourcepacks");
      for (const f of await fsp.readdir(srcDir).catch(() => [])) {
        if (await copyNew(path.join(srcDir, f), path.join(DIRS.resourcepack, safeName(f)))) res.resourcepacks++;
      }
    }
    if (opts.shaders) {
      const srcDir = path.join(dir, "shaderpacks");
      for (const f of await fsp.readdir(srcDir).catch(() => [])) {
        if ((await copyNew(path.join(srcDir, f), path.join(DIRS.shader, safeName(f)))) && !/\.txt$/i.test(f)) res.shaders++;
      }
    }
    if (opts.settings) {
      // 조작키 · 화면 설정(options.txt)
      //   여기서 게임을 한 번도 안 켠 사람: 그쪽 값을 쓰고, 그쪽에 없는 줄만 우리 것을 남김
      //   이미 너굴라이언트로 하던 사람(version 줄이 있음): 지금 설정을 그대로 두고, 없는 줄만 더함 (덮어쓰지 않음)
      const src = path.join(dir, "options.txt");
      if (fs.existsSync(src)) {
        const key = (l) => l.slice(0, l.indexOf(":"));
        const ours = readOptions().filter((l) => l.trim() !== "" && l.includes(":"));
        const played = ours.some((l) => key(l) === "version");
        const SKIP = new Set(opts.resourcepacks && !played ? [] : ["resourcePacks", "incompatibleResourcePacks"]);
        const theirs = fs.readFileSync(src, "utf-8").split(/\r?\n/).filter((l) => l.includes(":") && !SKIP.has(key(l)));
        let out;
        if (played) {
          const ourKeys = new Set(ours.map(key));
          out = [...ours, ...theirs.filter((l) => !ourKeys.has(key(l)))];
        } else {
          const theirKeys = new Set(theirs.map(key));
          out = [...theirs, ...ours.filter((l) => !theirKeys.has(key(l)))];
        }
        await fsp.writeFile(OPTIONS, out.join("\n") + "\n", "utf-8");
        store.set("mcOptionsImported", "profile-import");
        res.settings = true;
        res.settingsKept = played;
      }
      // 모드 설정(config) · 쉐이더 설정: 이미 있는 파일은 덮지 않음
      for (const name of ["config", "iris.properties"]) {
        const s = path.join(dir, name);
        if (fs.existsSync(s)) await fsp.cp(s, path.join(GAME_DIR, name), { recursive: true, force: false, errorOnExist: false }).catch(() => {});
      }
    }
    if (opts.logs) res.logs = await importLogs(path.join(dir, "logs"));
    if (opts.data) res.data = await importOtherData(dir);
    log(`[가져오기] 로그 ${res.logs || 0} · 그 밖의 데이터 ${res.data || 0}`);
    log(`[가져오기] ${dir} → 모드 ${res.mods} · 리소스팩 ${res.resourcepacks} · 쉐이더 ${res.shaders} · 설정 ${res.settings ? "O" : "X"} · 건너뜀 ${res.skipped.length}`);
    send("neogul:updated", {});
    return res;
  } catch (err) {
    log("[가져오기] 실패: " + (err?.stack || err));
    return { ...res, ok: false, error: String(err?.message || err) };
  }
}
ipcMain.handle("import:scan", () => {
  const list = scanImportSources();
  const first = !store.get("importOffered");
  // 로그 · 데이터 가져오기는 나중에 생긴 기능이라, 이미 옮겨 온 사람에게도 한 번 알려 줌
  return { list, first, firstLogs: !store.get("importLogsOffered") };
});
ipcMain.handle("import:offered", () => { store.set("importOffered", Date.now()); store.set("importLogsOffered", Date.now()); return true; });
ipcMain.handle("import:pick-folder", async () => {
  const r = await dialog.showOpenDialog(mainWindow, { title: "가져올 게임 폴더 (mods 폴더가 들어 있는 폴더)", properties: ["openDirectory"] });
  if (r.canceled || !r.filePaths[0]) return { ok: false, cancelled: true };
  let dir = r.filePaths[0];
  if (/^(mods|resourcepacks|shaderpacks|config)$/i.test(path.basename(dir))) dir = path.dirname(dir); // mods 폴더를 골랐으면 그 위
  const item = describeInstance("직접 고른 폴더", path.basename(dir), dir);
  if (!item) return { ok: false, error: "그 폴더에서 모드 · 리소스팩 · 쉐이더 · 설정을 찾지 못했습니다." };
  return { ok: true, item };
});
ipcMain.handle("import:run", (_e, dir, opts) => importProfile(dir, opts));

const { spawn } = require("child_process");
const lunaTwinPath = (p) => path.join(path.dirname(p), path.basename(p).replace(/^\.nova-/, ".luna-"));
// ↓ Nova Client main.js 의 "듣고 있는 노래" 브리지를 그대로 옮김 (영상 PIP 만 뺌)
// ----------------------------------------------------------------------------
// 49-74차(모드 4-5 "듣고 있는 노래"): 지금 재생 중인 곡을 게임 폴더에 적어줌
// ----------------------------------------------------------------------------
// 모드(자바)에는 "무슨 노래가 나오나"를 물어볼 길이 아예 없음 - 그건 윈도우가 갖고 있는 정보임
// (윈도우 미디어 세션: Spotify / 크롬·엣지의 유튜브 / 윈도우 미디어 플레이어 등이 여기에 곡을
// 올림. 볼륨 조절기 위에 곡 제목이 뜨는 그 정보임). 네이티브 모듈을 모드에 동봉하는 건 40개
// 버전에 얹기엔 너무 무거워서, 이미 윈도우 프로그램인 런처가 대신 물어보고 게임 폴더에
// .nova-now-playing.json 한 줄을 남김. 모드는 그 파일만 읽음(NovaNowPlaying.java 주석 참고).
//
// 왜 powershell을 "계속 띄워두는가": 2초마다 powershell.exe를 새로 띄우면 실행 비용(프로세스
// 생성 + .NET 로딩)이 곡 정보 한 줄 값어치를 훨씬 넘김. 그래서 한 번만 띄워서 그 안에서 돌게
// 하고, 런처는 그 출력을 읽어서 파일로 옮기기만 함. 게임이 꺼지면 같이 죽임.
//
// 실패해도 게임에는 아무 영향이 없음 - 파일이 안 생기고, 모드는 아무것도 표시하지 않음
// (없는 걸 지어내지 않기 위해 모드 쪽에서도 파일이 없으면 그냥 안 그림).
let nowPlayingProc = null;
let nowPlayingTarget = null;
let nowPlayingWroteAt = 0;

// 49-181차(사용자: "노래 어플 우선, 같이 켜져 있으면 소리 큰 거"): 앱(프로세스)별 지금 나는 소리 크기.
// 윈도우 볼륨 믹서가 앱마다 보여 주는 막대와 같은 값(IAudioMeterInformation 최고치 × 앱 볼륨, 음소거면 0)을
// n번(ms 간격) 재서 가장 큰 값을 낸다 - 곡 사이 잠깐 조용한 순간에 0으로 튀지 않게.
const NOVA_AUDIO_CS = String.raw`using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Threading;
public static class NovaAudio {
  [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumeratorCo { }
  [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDeviceEnumerator {
    [PreserveSig] int EnumAudioEndpoints(int flow, int mask, out IntPtr devices);
    [PreserveSig] int GetDefaultAudioEndpoint(int flow, int role, out IMMDevice dev);
  }
  [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDevice {
    [PreserveSig] int Activate(ref Guid iid, int ctx, IntPtr prm, [MarshalAs(UnmanagedType.IUnknown)] out object obj);
  }
  [ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioSessionManager2 {
    [PreserveSig] int GetAudioSessionControl(IntPtr g, int flags, out IntPtr ctl);
    [PreserveSig] int GetSimpleAudioVolume(IntPtr g, int flags, out IntPtr vol);
    [PreserveSig] int GetSessionEnumerator(out IAudioSessionEnumerator e);
  }
  [ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioSessionEnumerator {
    [PreserveSig] int GetCount(out int n);
    [PreserveSig] int GetSession(int i, [MarshalAs(UnmanagedType.IUnknown)] out object s);
  }
  [ComImport, Guid("bfb7ff88-7239-4fc9-8fa2-07c950be9c6d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioSessionControl2 {
    [PreserveSig] int GetState(out int state);
    [PreserveSig] int GetDisplayName(out IntPtr v);
    [PreserveSig] int SetDisplayName(IntPtr v, IntPtr c);
    [PreserveSig] int GetIconPath(out IntPtr v);
    [PreserveSig] int SetIconPath(IntPtr v, IntPtr c);
    [PreserveSig] int GetGroupingParam(out Guid g);
    [PreserveSig] int SetGroupingParam(IntPtr g, IntPtr c);
    [PreserveSig] int RegisterAudioSessionNotification(IntPtr n);
    [PreserveSig] int UnregisterAudioSessionNotification(IntPtr n);
    [PreserveSig] int GetSessionIdentifier(out IntPtr v);
    [PreserveSig] int GetSessionInstanceIdentifier(out IntPtr v);
    [PreserveSig] int GetProcessId(out uint pid);
  }
  [ComImport, Guid("C02216F6-8C67-4B5B-9D00-D008E73E0064"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioMeterInformation {
    [PreserveSig] int GetPeakValue(out float peak);
  }
  [ComImport, Guid("87CE5498-68D6-44E5-9215-6DA47EF883D8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface ISimpleAudioVolume {
    [PreserveSig] int SetMasterVolume(float v, IntPtr c);
    [PreserveSig] int GetMasterVolume(out float v);
    [PreserveSig] int SetMute(int m, IntPtr c);
    [PreserveSig] int GetMute(out int m);
  }
  class Entry { public string Name; public IAudioMeterInformation Meter; public ISimpleAudioVolume Vol; }
  static List<Entry> Open() {
    var list = new List<Entry>();
    var en = (IMMDeviceEnumerator)(new MMDeviceEnumeratorCo());
    IMMDevice dev;
    if (en.GetDefaultAudioEndpoint(0, 1, out dev) != 0 || dev == null) return list;
    Guid iid = typeof(IAudioSessionManager2).GUID;
    object o;
    if (dev.Activate(ref iid, 23, IntPtr.Zero, out o) != 0 || o == null) return list;
    var mgr = (IAudioSessionManager2)o;
    IAudioSessionEnumerator se;
    if (mgr.GetSessionEnumerator(out se) != 0 || se == null) return list;
    int count;
    se.GetCount(out count);
    for (int i = 0; i < count; i++) {
      try {
        object so;
        if (se.GetSession(i, out so) != 0 || so == null) continue;
        var c2 = so as IAudioSessionControl2;
        var meter = so as IAudioMeterInformation;
        if (c2 == null || meter == null) continue;
        uint pid;
        if (c2.GetProcessId(out pid) != 0 || pid == 0) continue;
        string name;
        try { name = Process.GetProcessById((int)pid).ProcessName.ToLowerInvariant(); } catch { continue; }
        var e = new Entry();
        e.Name = name; e.Meter = meter; e.Vol = so as ISimpleAudioVolume;
        list.Add(e);
      } catch { }
    }
    return list;
  }
  public static string[] Sample(int n, int ms) {
    var best = new Dictionary<string, float>();
    List<Entry> entries;
    try { entries = Open(); } catch { entries = new List<Entry>(); }
    for (int i = 0; i < n; i++) {
      foreach (var e in entries) {
        float p = 0f, v = 1f; int m = 0;
        try { e.Meter.GetPeakValue(out p); } catch { }
        if (e.Vol != null) { try { e.Vol.GetMasterVolume(out v); e.Vol.GetMute(out m); } catch { } }
        float eff = m != 0 ? 0f : p * v;
        float cur;
        if (!best.TryGetValue(e.Name, out cur) || eff > cur) best[e.Name] = eff;
      }
      if (i < n - 1) Thread.Sleep(ms);
    }
    var outList = new List<string>();
    foreach (var kv in best) outList.Add(kv.Key + "\t" + kv.Value.ToString("0.0000", CultureInfo.InvariantCulture));
    return outList.ToArray();
  }
}`;

// Windows PowerShell 5.1(=powershell.exe) 전용. WinRT 호출에 .NET Framework의
// System.WindowsRuntimeSystemExtensions가 필요해서 pwsh(PowerShell 7)로는 안 됨.
const NOW_PLAYING_PS1 = [
  "$ErrorActionPreference = 'Stop'",
  // 한글 곡 제목이 깨지지 않게 - 안 맞추면 콘솔 코드페이지(949)로 나가고 Node는 UTF-8로 읽음
  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
  "try {",
  "  [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager,Windows.Media.Control,ContentType=WindowsRuntime] | Out-Null",
  "  [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties,Windows.Media.Control,ContentType=WindowsRuntime] | Out-Null",
  "  [Windows.Foundation.IAsyncOperation`1,Windows.Foundation,ContentType=WindowsRuntime] | Out-Null",
  "} catch {",
  "  [Console]::Error.WriteLine('nova: no media api')",
  "  exit 1",
  "}",
  // 49-77차: 이 어셈블리를 안 올리면 [System.WindowsRuntimeSystemExtensions] 형식을 못 찾는다(launcher.log에서 확인)
  // 49-118차(사용자 로그 실측: "System.WindowsRuntimeSystemExtensions 형식을 찾을 수 없습니다"): 이름만으로
  //  Add-Type이 이 어셈블리를 못 잡는 PC가 있다 → 이름으로 먼저 시도하고, 안 되면 GAC에서 dll을 직접 찾아 올린다.
  "Add-Type -AssemblyName System.Runtime.WindowsRuntime -ErrorAction SilentlyContinue",
  "if (-not ([System.Management.Automation.PSTypeName]'System.WindowsRuntimeSystemExtensions').Type) {",
  "  try {",
  "    $wrDll = Get-ChildItem -Path (Join-Path $env:windir 'Microsoft.NET\\assembly\\GAC_MSIL\\System.Runtime.WindowsRuntime') -Recurse -Filter 'System.Runtime.WindowsRuntime.dll' -ErrorAction SilentlyContinue | Select-Object -First 1",
  "    if ($wrDll) { Add-Type -Path $wrDll.FullName }",
  "  } catch { }",
  "}",
  "if (-not ([System.Management.Automation.PSTypeName]'System.WindowsRuntimeSystemExtensions').Type) {",
  "  [Console]::Error.WriteLine('nova: winrt extensions missing')",
  "  exit 1",
  "}",
  // 49-177차(모드 "플랫폼 색"): 크롬 안의 유튜브/SOOP 같은 건 미디어 세션만으론 어느 사이트인지 모른다 -
  // 보이는 창 제목(탭 제목 + " - YouTube" 등)을 같이 넘겨서 런처가 플랫폼을 고른다. 한 번만 컴파일해 두고 계속 씀.
  "$novaWinSrc = @'",
  "using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices;",
  "public static class NovaWin {",
  "  public delegate bool EnumProc(IntPtr h, IntPtr l);",
  "  [DllImport(\"user32.dll\")] static extern bool EnumWindows(EnumProc cb, IntPtr l);",
  "  [DllImport(\"user32.dll\")] static extern bool IsWindowVisible(IntPtr h);",
  "  [DllImport(\"user32.dll\", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);",
  "  public static string[] Titles() {",
  "    var list = new List<string>();",
  "    EnumWindows(new EnumProc(delegate (IntPtr h, IntPtr l) {",
  "      if (IsWindowVisible(h)) { var sb = new StringBuilder(512); if (GetWindowText(h, sb, 512) > 0) list.Add(sb.ToString()); }",
  "      return true;",
  "    }), IntPtr.Zero);",
  "    return list.ToArray();",
  "  }",
  "}",
  "'@",
  "try { Add-Type -TypeDefinition $novaWinSrc -ErrorAction Stop } catch { }",
  // 49-181차: 앱별 소리 크기 측정기(실패하면 소리 크기 없이 재생 중인지만 보고 고른다)
  "$novaAudioSrc = @'",
  ...NOVA_AUDIO_CS.split("\n"),
  "'@",
  "$novaAudioOk = $false",
  "try { Add-Type -TypeDefinition $novaAudioSrc -ErrorAction Stop; $novaAudioOk = $true } catch { [Console]::Error.WriteLine('nova: audio meter unavailable ' + $_.Exception.Message) }",
  "$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {",
  "  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'",
  "})[0]",
  "function Await($op, $type) {",
  "  $t = $asTaskGeneric.MakeGenericMethod($type).Invoke($null, @($op))",
  "  $t.Wait(-1) | Out-Null",
  "  $t.Result",
  "}",
  "try {",
  "  $mgr = Await ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])",
  "} catch {",
  "  [Console]::Error.WriteLine('nova: session manager failed')",
  "  exit 1",
  "}",
  // 49-181차: 지금 세션 하나만이 아니라 미디어 세션 전부(앱, 제목, 재생 중인지)와 앱별 소리 크기를 같이 보낸다.
  // 무엇을 띄울지는 런처(pickNowPlaying)가 고른다: 노래 앱 우선, 같은 급끼리는 소리 큰 쪽.
  "while ($true) {",
  "  $list = @()",
  "  $keys = @()",
  "  try {",
  "    $curId = ''",
  "    $cur = $mgr.GetCurrentSession()",
  "    if ($cur -ne $null) { $curId = [string]$cur.SourceAppUserModelId }",
  "    foreach ($s in $mgr.GetSessions()) {",
  "      try {",
  "        $t = ''; $a = ''; $p = $false",
  "        $props = Await ($s.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])",
  "        if ($props -ne $null) { $t = [string]$props.Title; $a = [string]$props.Artist }",
  "        $info = $s.GetPlaybackInfo()",
  "        if ($info -ne $null) { $p = ($info.PlaybackStatus.ToString() -eq 'Playing') }",
  "        $id = [string]$s.SourceAppUserModelId",
  // 11-08(모드 49-589 "노래 시간 게이지"): 재생 위치 · 곡 길이 · 위치를 잰 시각(앱이 가끔만 갱신하므로 LastUpdatedTime 그대로)
  "        $pos = 0; $dur = 0; $pts = 0",
  "        try { $tl = $s.GetTimelineProperties(); if ($tl -ne $null) { $pos = [int64]$tl.Position.TotalMilliseconds; $dur = [int64]($tl.EndTime.TotalMilliseconds - $tl.StartTime.TotalMilliseconds); $pts = [int64]$tl.LastUpdatedTime.ToUnixTimeMilliseconds() } } catch { }",
  "        $list += New-Object psobject -Property @{ title = $t; artist = $a; playing = $p; app = $id; cur = ($id -eq $curId); pos = $pos; dur = $dur; posTs = $pts }",
  "        if ($t.Length -gt 0) { $keys += $t.Substring(0, [Math]::Min(12, $t.Length)) }",
  "      } catch { }",
  "    }",
  "  } catch { }",
  "  $wins = @()",
  "  try {",
  "    foreach ($w in [NovaWin]::Titles()) {",
  "      $hit = $w -match 'YouTube|SOOP|sooplive|Spotify|Melon|Genie|Bugs|FLO|VIBE|SoundCloud|Apple Music'",
  "      if (-not $hit) { foreach ($k in $keys) { if ($w.IndexOf($k, [StringComparison]::OrdinalIgnoreCase) -ge 0) { $hit = $true; break } } }",
  "      if ($hit) { $wins += $w }",
  "      if ($wins.Count -ge 16) { break }",
  "    }",
  "  } catch { }",
  "  $levels = @()",
  "  if ($novaAudioOk) { try { $levels = @([NovaAudio]::Sample(8, 200)) } catch { Start-Sleep -Milliseconds 1600 } } else { Start-Sleep -Milliseconds 1600 }",
  "  $obj = New-Object psobject -Property @{ sessions = @($list); wins = @($wins); levels = @($levels); meter = $novaAudioOk }",
  "  [Console]::Out.WriteLine((ConvertTo-Json $obj -Compress -Depth 4))",
  "  [Console]::Out.Flush()",
  "  Start-Sleep -Milliseconds 400",
  "}",
].join("\r\n");

// 49-177차(모드 "플랫폼 색"): 어느 플랫폼에서 나오는 곡인지 추정. 앱(Spotify/멜론 PC 앱)이면 앱 이름으로,
// 브라우저면 곡 제목이 들어간 창 제목의 끝("- YouTube Music", "- YouTube", "SOOP")으로. 모르면 빈 문자열(색 없음).
let lastNowPlayingTitle = "";
function nowPlayingPlatform(p) {
  const app = String((p && p.app) || "").toLowerCase();
  if (app.includes("spotify")) return "spotify";
  if (app.includes("melon") || app.includes("iloen")) return "melon";
  if (app.includes("music.youtube") || app.includes("youtube music")) return "ytmusic";
  const wins = Array.isArray(p && p.wins) ? p.wins.map(String) : (p && p.wins ? [String(p.wins)] : []);
  const key = String((p && p.title) || "").slice(0, 12).toLowerCase();
  // 곡 제목이 들어간 창을 먼저 본다(다른 탭의 유튜브 창과 헷갈리지 않게)
  const ordered = wins.slice().sort((a, b) => (key && b.toLowerCase().includes(key) ? 1 : 0) - (key && a.toLowerCase().includes(key) ? 1 : 0));
  for (const w of ordered) {
    const s = w.toLowerCase();
    if (s.includes("youtube music")) return "ytmusic";
    if (/\bsoop\b|sooplive/.test(s)) return "soop";
    if (s.includes("youtube")) return "youtube";
    if (s.includes("melon") || w.includes("멜론")) return "melon";
    if (s.includes("spotify")) return "spotify";
  }
  return "";
}

// 49-181차(사용자: "무조건 노래 어플 우선 + 소리 큰 거. 유튜브/숲/멜론이 켜져 있으면 멜론, 멜론이 멈췄거나 소리가
// 꺼져 있으면 유튜브, 유튜브 뮤직과 멜론이 같이 켜져 있으면 소리 큰 거"):
//  1) 재생 중이고 실제로 소리가 나는(앱 볼륨 믹서 막대가 움직이는) 노래 앱 중 가장 큰 것
//  2) 없으면 재생 중이고 소리가 나는 나머지(유튜브, SOOP 등) 중 가장 큰 것
//  3) 소리 크기를 못 재는 PC면 재생 중인 것(노래 앱 먼저), 그것도 없으면 윈도우가 "지금 세션"이라고 하는 것
// 두 개가 비슷한 크기로 번갈아 커지며 깜빡이지 않게, 지금 띄운 것보다 25% 넘게 클 때만 바꾼다.
const NP_MUSIC = new Set(["melon", "spotify", "ytmusic"]);
const NP_MUSIC_RE = /melon|멜론|iloen|spotify|youtube music|genie|지니|bugs|벅스|\bflo\b|dreamus|vibe|soundcloud|apple ?music|applemusic|itunes|deezer|tidal/i;
const NP_ALIASES = { "308046b0af4a39cb": "firefox", msedge: "msedge", chrome: "chrome", whale: "whale" };
let npChosenKey = "";

function npAppName(app) {
  let a = String(app || "").toLowerCase();
  a = a.split(/[\\/!]/).pop() || a;
  a = a.replace(/\.exe$/, "");
  return NP_ALIASES[a] || a;
}

function npLevelFor(app, levels) {
  if (!levels) return -1;
  const a = npAppName(app);
  if (!a) return -1;
  if (levels.has(a)) return levels.get(a);
  for (const [name, v] of levels) {
    if (name.length >= 4 && a.length >= 4 && (a.includes(name) || name.includes(a))) return v;
  }
  return -1;   // 이 앱의 소리 세션을 못 찾음(모름)
}

function npIsMusic(s) {
  if (NP_MUSIC.has(s.platform)) return true;
  if (NP_MUSIC_RE.test(String(s.app || ""))) return true;
  return false;
}

function pickNowPlaying(parsed) {
  const raw = Array.isArray(parsed.sessions) ? parsed.sessions : (parsed.sessions ? [parsed.sessions] : []);
  const wins = Array.isArray(parsed.wins) ? parsed.wins.map(String) : (parsed.wins ? [String(parsed.wins)] : []);
  let levels = null;
  if (parsed.meter) {
    levels = new Map();
    const arr = Array.isArray(parsed.levels) ? parsed.levels : (parsed.levels ? [parsed.levels] : []);
    for (const line of arr) {
      const [name, v] = String(line).split("\t");
      const n = Number(v);
      if (name && Number.isFinite(n)) levels.set(name.toLowerCase(), Math.max(levels.get(name.toLowerCase()) || 0, n));
    }
  }
  const list = raw.filter((x) => x && (x.title || x.artist)).map((x) => {
    const key = String(x.title || "").slice(0, 12).toLowerCase();
    // 이 세션의 곡 제목이 들어간 창만 먼저 본다(없으면 사이트 창 전부) - 다른 탭과 헷갈리지 않게
    const mine = key ? wins.filter((w) => w.toLowerCase().includes(key)) : [];
    const s = { title: String(x.title || ""), artist: String(x.artist || ""), playing: !!x.playing, app: String(x.app || ""), cur: !!x.cur };
    // 11-08: 재생 위치(ms) · 곡 길이(ms) · 위치를 잰 시각(epoch ms) - 모르면 0
    const num = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v)) : 0);
    s.pos = num(x.pos);
    s.dur = num(x.dur);
    s.posTs = num(x.posTs);
    s.platform = nowPlayingPlatform({ app: s.app, title: s.title, wins: mine.length ? mine : wins });
    s.soopWin = mine.some((w) => /\bsoop\b|sooplive|아프리카tv|afreecatv/i.test(w));
    s.music = npIsMusic(s);
    const lv = npLevelFor(s.app, levels);
    const id = s.app + "|" + s.title;
    // 1.6초 동안 잰 최고치 그대로 쓴다(멈추거나 음소거하면 바로 0 - 다음 차례에 바로 넘어가게)
    s.level = lv >= 0 ? lv : -1;
    s.id = id;
    return s;
  });
  // 49-184차(사용자: "숲은 노래에서 빼줘 아예 - 숲이 계속 인식돼"): SOOP 방송은 노래가 아니라 후보에서 뺀다.
  // 앱 이름이나 이 세션의 창 제목에 SOOP이 보이면 뺀다(플랫폼 판정이 다른 걸로 나와도).
  for (let i = list.length - 1; i >= 0; i--) {
    const s = list[i];
    if (s.platform === "soop" || s.soopWin || /\bsoop\b|sooplive|afreeca|아프리카/i.test(s.app)) list.splice(i, 1);
  }
  if (!list.length) return null;
  const QUIET = 0.004;
  // 소리 세션을 못 찾은 앱(-1)은 재생 중이면 소리 나는 걸로 치되, 실제로 잰 것보다는 뒤로 민다
  const audible = (s) => s.playing && (s.level < 0 || s.level > QUIET);
  const loudest = (arr) => arr.slice().sort((a, b) => b.level - a.level)[0];
  let pick = null;
  const tiers = [list.filter((s) => s.music && audible(s)), list.filter((s) => !s.music && audible(s))];
  for (const tier of tiers) {
    if (!tier.length) continue;
    pick = loudest(tier);
    // 지금 띄운 것이 같은 급에 아직 있으면, 새 후보가 25% 넘게 커야 바꾼다
    const keep = tier.find((s) => s.id === npChosenKey);
    if (keep && keep !== pick && !(pick.level > keep.level * 1.25 + 0.002)) pick = keep;
    break;
  }
  if (!pick) {
    const playing = list.filter((s) => s.playing);
    pick = playing.find((s) => s.music) || playing[0] || list.find((s) => s.cur) || list[0];
  }
  npChosenKey = pick.id;
  return pick;
}

function startNowPlayingBridge(runRoot) {
  stopNowPlayingBridge();
  if (process.platform !== "win32" || !runRoot) return;
  let scriptPath;
  try {
    scriptPath = path.join(os.tmpdir(), "nugulient-now-playing.ps1");
    // BOM을 붙여야 powershell이 한글이 섞인 곡 제목을 제대로 내보냄
    fs.writeFileSync(scriptPath, "﻿" + NOW_PLAYING_PS1, "utf-8");
  } catch (err) {
    log("[노바 모드][노래] 스크립트 기록 실패: " + (err?.message || err));
    return;
  }
  nowPlayingTarget = path.join(runRoot, ".nova-now-playing.json");
  nowPlayingWroteAt = 0;
  try {
    nowPlayingProc = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath],
      { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }
    );
  } catch (err) {
    log("[노바 모드][노래] powershell 실행 실패(노래 표시만 비활성): " + (err?.message || err));
    nowPlayingProc = null;
    return;
  }
  let buf = "";
  let last = "";
  nowPlayingProc.stdout.on("data", (chunk) => {
    buf += String(chunk);
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch (_) {
        continue;
      }
      // 49-181차: 새 스크립트는 세션 전부를 보낸다 - 여기서 하나를 고른다(옛 한 줄 형식도 그대로 받음)
      if (Array.isArray(parsed.sessions) || parsed.sessions) {
        let chosen = null;
        try {
          chosen = pickNowPlaying(parsed);
        } catch (err) {
          log("[노바 모드][노래] 고르기 실패: " + (err?.message || err));
        }
        parsed = chosen
          ? { title: chosen.title, artist: chosen.artist, playing: chosen.playing, app: chosen.app, platform: chosen.platform, pos: chosen.pos || 0, dur: chosen.dur || 0, posTs: chosen.posTs || 0 }
          : { title: "", artist: "", playing: false, app: "", platform: "", pos: 0, dur: 0, posTs: 0 };
      }
      // 내용이 그대로면 파일을 다시 쓰지 않음 - 다만 모드가 "오래된 값"으로 버리지 않게
      // 5초에 한 번은 무조건 다시 씀(모드 쪽 STALE_MS = 15초)
      // 11-08: pos 는 매번 바뀌어 빼고 비교한다(앱이 위치를 새로 알리면 posTs 가 바뀌어 바로 다시 씀)
      const key = JSON.stringify({ ...parsed, pos: undefined });
      const now = Date.now();
      if (key === last && now - nowPlayingWroteAt < 5000) continue;
      last = key;
      nowPlayingWroteAt = now;
      try {
        lastNowPlayingTitle = parsed.title || "";
        const npBody = JSON.stringify({
          ts: now, title: parsed.title || "", artist: parsed.artist || "", playing: !!parsed.playing,
          source: parsed.platform != null ? parsed.platform : nowPlayingPlatform(parsed),
          // 11-08(모드 노래 시간 게이지): 모르면 0 - 모드는 playing 이면 pos + (지금 - posTs) 로 앞으로 민다
          pos: Number(parsed.pos) || 0, dur: Number(parsed.dur) || 0, posTs: Number(parsed.posTs) || 0,
        });
        fs.writeFileSync(nowPlayingTarget, npBody, "utf-8");
        try { fs.writeFileSync(lunaTwinPath(nowPlayingTarget), npBody, "utf-8"); } catch (_) {}
      } catch (_) {
        // 게임 폴더가 사라졌거나(프로필 삭제) 잠긴 것 - 다음 줄에서 다시 시도
      }
    }
  });
  nowPlayingProc.stderr.on("data", (chunk) => {
    const msg = String(chunk).trim();
    if (msg) log("[노바 모드][노래] " + msg);
  });
  nowPlayingProc.on("close", () => {
    nowPlayingProc = null;
  });
}

// 게임이 켜져 있는 동안만 파일이 살아 있게 - 끝나면 지워서 모드가 옛 곡을 계속 띄우지 않게 함
// (모드도 ts로 한 번 더 거르지만, 여기서 지우는 쪽이 더 정확함)
function stopNowPlayingBridge() {
  if (nowPlayingProc) {
    try {
      nowPlayingProc.kill();
    } catch (_) {}
    nowPlayingProc = null;
  }
  if (nowPlayingTarget) {
    try {
      fs.unlinkSync(nowPlayingTarget);
    } catch (_) {}
    try {
      fs.unlinkSync(lunaTwinPath(nowPlayingTarget));
    } catch (_) {}
    nowPlayingTarget = null;
  }
}

// ─── 세션 새로고침 후 재접속 (게임 안 "세션이 잘못됨" 화면의 버튼) ─────────────
// Nova Client 와 같은 약속: 모드가 .luna-relogin.json{action:"refresh"} 를 쓰면, 저장된 계정의 토큰을 강제로 새로 받아
// .luna-relogin-result.json{ts, sig, sig2, uuid, name, accessToken} 에 써 준다. 모드는 서명을 확인하고 게임 세션을
// 그 토큰으로 바꾼 뒤 바로 재접속한다 - 게임이나 런처를 다시 켤 필요가 없다.
let reloginWatch = null;
const modIoPaths = (root, name) => [path.join(root, `.luna-${name}`), path.join(root, `.nova-${name}`)];
const modIoUnlinkAll = (root, name) => { for (const p of modIoPaths(root, name)) { try { fs.unlinkSync(p); } catch (_) {} } };
function startReloginWatcher(runRoot) {
  stopReloginWatcher();
  if (!runRoot) return;
  modIoUnlinkAll(runRoot, "relogin.json");
  modIoUnlinkAll(runRoot, "relogin-result.json");
  const w = (reloginWatch = { runRoot, lastMtime: 0, timer: null, busy: false });
  w.timer = setInterval(async () => {
    const reqPath = modIoPaths(runRoot, "relogin.json").find((p) => fs.existsSync(p));
    if (!reqPath) return;
    let st;
    try { st = fs.statSync(reqPath); } catch (_) { return; }
    if (st.mtimeMs === w.lastMtime) return;
    w.lastMtime = st.mtimeMs;
    let req;
    try { req = JSON.parse(fs.readFileSync(reqPath, "utf-8")); } catch (_) { return; }
    if (req.action !== "refresh" || w.busy) return;
    w.busy = true;
    try { await reloginRefresh(runRoot); } finally { w.busy = false; }
  }, 400);
}
function stopReloginWatcher() {
  const w = reloginWatch;
  if (!w) return;
  if (w.timer) clearInterval(w.timer);
  modIoUnlinkAll(w.runRoot, "relogin.json");
  modIoUnlinkAll(w.runRoot, "relogin-result.json");
  reloginWatch = null;
}
// 저장된 계정 토큰을 강제로 새로 받아(mc.refresh(true)) 서명된 결과 파일로 내려 줌
async function reloginRefresh(runRoot) {
  try {
    const acc = secure.get("account");
    if (!acc?.savedToken) { log("[세션 새로고침] 저장된 계정이 없어 새로 받지 못함"); return; }
    const auth = new Auth("select_account");
    let mc = await tokenUtils.fromMclcToken(auth, acc.savedToken);
    if (!mc) { log("[세션 새로고침] 저장된 로그인 정보를 읽지 못함"); return; }
    mc = await Promise.race([
      mc.refresh(true), // 만료 여부와 상관없이 새로 받음 (세션이 이미 죽어 있으므로)
      new Promise((_, reject) => setTimeout(() => reject(new Error("토큰 갱신 시간 초과")), 10000)),
    ]);
    const mclcAuth = mc.mclc();
    const accessToken = mclcAuth?.access_token || mclcAuth?.accessToken || null;
    if (!accessToken) { log("[세션 새로고침] 새 액세스 토큰을 받지 못함"); return; }
    const prof = profileFrom(mclcAuth, acc.uuid);
    const name = prof.name || acc.name;
    const uuid = String(prof.uuid || acc.uuid || "").replace(/-/g, "").toLowerCase();
    try { saveAccount({ name, uuid }, mc.mclc(true), acc.source || "microsoft"); } catch (_) {}
    cachedAuth = mclcAuth;
    const ts = Date.now();
    const hmac = (prefix) => crypto.createHmac("sha256", LAUNCH_SECRET).update(prefix + ts).digest("hex");
    const tokenHash = crypto.createHash("sha256").update(String(accessToken), "utf-8").digest("hex");
    fs.writeFileSync(path.join(runRoot, ".nova-relogin-result.json"), JSON.stringify({ ts, sig: hmac("NovaClient::"), uuid, name, accessToken }), "utf-8");
    fs.writeFileSync(path.join(runRoot, ".luna-relogin-result.json"),
      JSON.stringify({ ts, sig: hmac("LunaClient::"), sig2: novaSig2("relogin", ts, uuid + "|" + name + "|" + tokenHash), uuid, name, accessToken }), "utf-8");
    log("[세션 새로고침] 새 세션 발급 완료: " + name);
  } catch (err) {
    log("[세션 새로고침] 실패: " + loginErrorCode(err));
  }
}

// ─── 녹화 (게임 안 [녹화] 버튼) ─ Nova Client 와 같은 방식 ──────────────────
const modIoReadPath = (root, name) => { const [luna, nova] = modIoPaths(root, name); return fs.existsSync(luna) ? luna : nova; };
// 49-76차(모드 6-5 "녹화"): ffmpeg를 런처가 받아 두고, 모드가 부탁하면 게임 창을 녹화함
// ----------------------------------------------------------------------------
// 49-72차의 GIF 녹화는 60fps·720p·무제한을 물리적으로 못 함(1분에 수 GB). 사용자 결정으로 ffmpeg.
//
// 왜 "런처가 창을 찍는가"(모드가 프레임을 넘기지 않고): 모드 안에서 화면을 GPU에서 읽어 오면
// (glReadPixels) 그 순간 렌더가 멈춰서 1080p60은 프레임이 눈에 띄게 떨어짐. ffmpeg의 gdigrab은
// 윈도우가 이미 합성해 둔 창 그림을 **런처가 띄운 별도 프로세스**에서 가져가므로 게임 프로세스에는
// 아무 비용이 없음. "프레임 드랍 없음"이 최우선이라 이쪽이 맞음. 대가는 ffmpeg 프로세스의 CPU
// (libx264 veryfast 1080p60 ≈ 코어 하나) - 게임 스레드가 아니라 다른 프로세스라 게임은 안 끊김.
//
// 흐름: 모드가 게임 폴더에 .nova-record.json {action:"start"|"stop", height, fps} 를 씀 → 런처가
// 0.5초마다 그 파일을 봄 → start면 게임 창 제목(프로세스 id로 찾음)으로 ffmpeg gdigrab을 띄움 →
// .nova-record-state.json {recording, since, dir, error} 를 써서 모드 HUD가 빨간 점을 그림.
// 12시간마다 파일을 끊는 건 ffmpeg segment 먹서가 함(-segment_time 43200). 게임이 끝나면 같이 끝냄.
//
// ffmpeg는 gyan.dev "essentials" 빌드(~30MB, gdigrab + libx264 포함)를 tools/ffmpeg/ 에 한 번 받아 둠.
// 실패하면 녹화만 안 될 뿐 게임엔 영향 없음(모드가 "런처가 ffmpeg를 아직 못 받았습니다"로 알림).
const FFMPEG_URL = "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip";
let ffmpegEnsuring = null;

function ffmpegExePath() {
  const p = path.join(ROOT, "tools", "ffmpeg", "ffmpeg.exe");
  return fs.existsSync(p) ? p : null;
}

async function ensureFfmpeg() {
  if (process.platform !== "win32") return null;
  if (process.platform !== "win32") return null;
  const have = ffmpegExePath();
  if (have) return have;
  if (ffmpegEnsuring) return ffmpegEnsuring;
  ffmpegEnsuring = (async () => {
    const dir = path.join(ROOT, "tools", "ffmpeg");
    const zip = path.join(dir, "ffmpeg.zip");
    try {
      log("[녹화] ffmpeg 내려받는 중: " + FFMPEG_URL);
      await download(FFMPEG_URL, zip);
      // zip 안의 ffmpeg-*-essentials_build/bin/ffmpeg.exe 하나만 꺼냄
      const z = new AdmZip(zip);
      const entry = z.getEntries().find((e) => /\/bin\/ffmpeg\.exe$/i.test(e.entryName));
      if (!entry) throw new Error("zip 안에 ffmpeg.exe가 없음");
      await fsp.mkdir(dir, { recursive: true });
      await fsp.writeFile(path.join(dir, "ffmpeg.exe"), entry.getData());
      await fsp.unlink(zip).catch(() => {});
      log("[녹화] ffmpeg 준비됨");
      // 게임이 이미 떠 있으면 모드에게 "이제 된다"고 알림
      if (recordWatch && !recordWatch.proc) recordStateWrite(recordWatch.runRoot, { recording: false, error: null, ready: true });
      return path.join(dir, "ffmpeg.exe");
    } catch (err) {
      log("[녹화] ffmpeg 준비 실패(녹화만 비활성): " + (err?.message || err));
      await fsp.unlink(zip).catch(() => {});
      return null;
    } finally {
      ffmpegEnsuring = null;
    }
  })();
  return ffmpegEnsuring;
}

let recordWatch = null;      // { runRoot, pid, timer, proc, lastMtime }
// 앱이 뜨고 20초 뒤에 조용히 받아 둠(첫 녹화 때 기다리지 않게). 이미 있으면 아무 일도 안 함.
setTimeout(() => { ensureFfmpeg().catch(() => {}); }, 20000);

function recordStateWrite(runRoot, state) {
  try {
    // ready는 항상 같이 적는다 - 모드가 "지금 눌러도 되나"를 이 값으로만 본다
    const recBody = JSON.stringify({ ts: Date.now(), ready: !!ffmpegExePath(), ...state });
    for (const p of modIoPaths(runRoot, "record-state.json")) {
      try { fs.writeFileSync(p, recBody, "utf-8"); } catch (_) {}
    }
  } catch (_) {}
}

// 게임 창 - 프로세스 id로 찾음(모드가 알려 줄 필요가 없음).
// 49-314차(사용자: "녹화도 안돼"): 예전엔 창 제목(title=...)으로 찍었는데, 제목에 한글이 있으면(26.x "멀티플레이 (제3자 서버)")
// PowerShell 출력이 CP949로 와서 글자가 깨지고 ffmpeg가 창을 못 찾았다(Error opening input: I/O error).
// 이제 창 핸들(숫자라 깨질 일이 없음)로 찍는다(gdigrab hwnd=). 핸들을 못 얻으면 제목을 UTF-8로 받아 예전 방식.
function windowInfoOfPid(pid) {
  return new Promise((resolve) => {
    try {
      const ps = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        "[Console]::OutputEncoding=[Text.Encoding]::UTF8; $p = Get-Process -Id " + Number(pid) +
        " -ErrorAction SilentlyContinue; if ($p) { [string]$p.MainWindowHandle; $p.MainWindowTitle }"], { windowsHide: true });
      let out = "";
      ps.stdout.on("data", (d) => { out += d.toString("utf-8"); });
      ps.on("close", () => {
        const lines = out.split(/\r?\n/);
        const hwnd = Number((lines[0] || "").trim()) || 0;
        resolve({ hwnd, title: (lines[1] || "").trim() });
      });
      ps.on("error", () => resolve({ hwnd: 0, title: "" }));
    } catch (_) {
      resolve({ hwnd: 0, title: "" });
    }
  });
}

async function recordStart(req) {
  const w = recordWatch;
  // 49-314차: 시작 준비(ffmpeg 확인, 창 찾기) 중에 요청이 또 오면 ffmpeg가 여러 개 떴다 - 준비 중엔 무시
  if (!w || w.proc || w.starting) return;
  w.starting = true;
  try {
    await recordStartInner(w, req);
  } finally {
    w.starting = false;
  }
}

async function recordStartInner(w, req) {
  const ffmpeg = ffmpegExePath() || (await ensureFfmpeg());
  if (!ffmpeg) {
    recordStateWrite(w.runRoot, { recording: false, error: "런처가 ffmpeg를 아직 못 받았습니다" });
    return;
  }
  const win = w.pid ? await windowInfoOfPid(w.pid) : { hwnd: 0, title: "" };
  const title = win.title;
  const height = Math.max(360, Math.min(2160, Number(req.height) || 1080));
  const fps = Math.max(24, Math.min(120, Number(req.fps) || 60));
  // 49-207차: 새 모드(.luna-record.json로 요청)와 옛 모드(nova-clips)는 보는 폴더가 다르다.
  // 49-212차(사용자: "밖으로 내보내는 파일 이름에 루나/노바 다 빼"): 새 모드는 clips 폴더에 clip_<시각>.mp4
  const outDir = path.join(w.runRoot, w.luna ? "clips" : "nova-clips");
  try { fs.mkdirSync(outDir, { recursive: true }); } catch (_) {}
  // 49-314차: hwnd= 를 모르는 옛 ffmpeg면 곧바로 꺼진다 - 그땐 제목, 그다음 화면 전체로 다시(req.fallback 0 → 1 → 2)
  const step = Number(req.fallback) || 0;
  const input = step === 0 && win.hwnd ? `hwnd=0x${win.hwnd.toString(16)}` : step <= 1 && title ? `title=${title}` : "desktop";
  const args = [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "gdigrab", "-framerate", String(fps), "-draw_mouse", "0", "-i", input,
    // 창이 목표보다 작으면 키우지 않음(min). 짝수 크기여야 yuv420p가 됨(-2)
    "-vf", `scale=-2:min(ih\\,${height})`,
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", "-g", String(fps * 2),
    // 12시간마다 새 파일(사용자 요청). 이름은 시작 시각
    "-f", "segment", "-segment_time", "43200", "-reset_timestamps", "1", "-strftime", "1",
    path.join(outDir, (w.luna ? "clip" : "nova") + "_%Y-%m-%d_%H-%M-%S.mp4"),
  ];
  let proc;
  try {
    proc = spawn(ffmpeg, args, { windowsHide: true, stdio: ["pipe", "ignore", "pipe"] });
  } catch (err) {
    recordStateWrite(w.runRoot, { recording: false, error: "ffmpeg 실행 실패" });
    log("[녹화] 실행 실패: " + (err?.message || err));
    return;
  }
  w.proc = proc;
  let errText = "";
  proc.stderr.on("data", (d) => { errText += String(d); if (errText.length > 4000) errText = errText.slice(-4000); });
  const startedAt = Date.now();
  proc.on("close", (code) => {
    if (recordWatch && recordWatch.proc === proc) recordWatch.proc = null;
    const bad = code !== 0 && code !== null && errText.trim();
    if (bad) log("[녹화] ffmpeg 종료 코드 " + code + ": " + errText.trim().split("\n").slice(-3).join(" | "));
    // 49-314차: 켜자마자(3초 안) 실패했고 다른 방법이 남았으면 그걸로 다시
    if (bad && input !== "desktop" && Date.now() - startedAt < 3000 && recordWatch === w && !w.proc) {
      const next = input.startsWith("hwnd=") ? 1 : 2;
      log("[녹화] 다른 방법으로 다시: " + (next === 1 ? "창 제목" : "화면 전체"));
      recordStart({ ...req, fallback: next }).catch(() => {});
      return;
    }
    // 49-322차(사용자: "끝냈을 때 저장했다는 메시지좀"): 방금 만든 영상 파일 이름을 모드에게 알려 준다(가장 최근 mp4, 시작 이후 것)
    let saved = null;
    if (!bad) {
      try {
        let best = null;
        for (const f of fs.readdirSync(outDir)) {
          if (!/\.mp4$/i.test(f)) continue;
          const st = fs.statSync(path.join(outDir, f));
          if (st.mtimeMs >= startedAt - 2000 && (!best || st.mtimeMs > best.t)) best = { f, t: st.mtimeMs, size: st.size };
        }
        if (best && best.size > 0) saved = best.f;
      } catch (_) {}
      if (saved) log("[녹화] 저장: " + path.join(outDir, saved));
    }
    if (w.runRoot) recordStateWrite(w.runRoot, { recording: false, error: bad ? "녹화가 끊겼습니다(런처 로그 참고)" : null, dir: outDir, saved, savedAt: saved ? Date.now() : 0 });
  });
  recordStateWrite(w.runRoot, { recording: true, since: Date.now(), dir: outDir, error: null, input: win.hwnd || title ? "window" : "desktop" });
  log("[녹화] 시작: " + input + " → " + outDir + " (" + height + "p " + fps + "fps)");
}

function recordStop() {
  const w = recordWatch;
  if (!w || !w.proc) return;
  try {
    w.proc.stdin.write("q\n");   // 정상 종료 - 파일 끝(moov)을 제대로 닫음
  } catch (_) {
    try { w.proc.kill(); } catch (_) {}
  }
  setTimeout(() => { try { if (w.proc) w.proc.kill(); } catch (_) {} }, 5000);
}

function startRecordWatcher(runRoot, pid) {
  stopRecordWatcher();
  if (process.platform !== "win32" || !runRoot) return;
  let reqPath = modIoReadPath(runRoot, "record.json");
  modIoUnlinkAll(runRoot, "record.json");
  recordStateWrite(runRoot, { recording: false, error: null, ready: !!ffmpegExePath() });
  recordWatch = { runRoot, pid: pid || null, proc: null, lastMtime: 0, timer: null };
  const w = recordWatch;
  w.timer = setInterval(async () => {
    let st;
    try { st = fs.statSync((reqPath = modIoReadPath(runRoot, "record.json"))); } catch (_) { return; }
    if (st.mtimeMs === w.lastMtime) return;
    w.lastMtime = st.mtimeMs;
    let req;
    try { req = JSON.parse(fs.readFileSync(reqPath, "utf-8")); } catch (_) { return; }
    w.luna = path.basename(reqPath).startsWith(".luna-");   // 49-207차: 어느 모드가 요청했는지(녹화 폴더 결정)
    if (req.action === "start") await recordStart(req);
    else if (req.action === "stop") recordStop();
  }, 500);
  // 미리 받아 둠 - 처음 누르는 순간 30MB를 기다리지 않게
  ensureFfmpeg().catch(() => {});
}

function stopRecordWatcher() {
  const w = recordWatch;
  if (!w) return;
  if (w.timer) clearInterval(w.timer);
  recordStop();
  modIoUnlinkAll(w.runRoot, "record.json");
  modIoUnlinkAll(w.runRoot, "record-state.json");
  recordWatch = null;
}

// ─── 내 클라이언트 모드(Luna's Light) · Fabric API 자동 주입 ───────
// 노바 클라이언트와 같은 방식: 실행할 때마다 mods 폴더에 넣고, 서명한 실행 토큰을 같이 써서
// 모드가 "정식 런처로 켰다"는 걸 알게 함(토큰이 없으면 모드가 기능을 스스로 끔).
// ⚠️ 비밀값은 Luna's Light(Nova-Mod) 쪽 값과 같아야 함.
const LAUNCH_SECRET = "677ba6308331ba9b0fb83bfdb6e3a52f81e890f38343001aa9ced084e04c751e";
const BUILTIN_PREFIX = "builtin-mod-";
const MODCHECKER_NAME = "builtin-ngmodchecker.jar";
const FABRIC_API_ID = "P7dR8mSH";
const SETUP_PREFS = path.join(ROOT, "first-setup.json");

// 개발자용: %APPDATA%\Nugulient\novamod 에 jar 가 있으면 그걸 먼저 씀(모드 새로 빌드 → 바로 확인)
function builtinModSource() {
  const dirs = [path.join(ROOT, "novamod"), app.isPackaged ? path.join(process.resourcesPath, "novamod") : path.join(__dirname, "novamod")];
  for (const d of dirs) {
    try {
      const f = fs.readdirSync(d).find((n) => n.startsWith(BUILTIN_PREFIX) && n.includes(`+mc${SERVER.mcVersion}.jar`));
      if (f) return path.join(d, f);
    } catch (_) {}
  }
  return null;
}

// Luna's Light 실시간 업데이트: Nova-Mod publish.cmd 가 올리는 GitHub 릴리스 "latest" 를 실행할 때마다 확인
// (Nova Client 와 같은 곳). 바뀌었으면 %APPDATA%\Nugulient\novamod 에 받아 두고, builtinModSource() 가 그걸 먼저 씀.
const NOVA_MOD_RELEASE_URL = "https://api.github.com/repos/Sil2ntium7012/nova-mod/releases/tags/latest";

// 미리 받아 두기: 런처가 켜져 있는 동안(게임 중에도) 10분마다 확인해서 %APPDATA%\Nugulient\novamod 에 받아 둠.
// 게임이 쓰는 mods 폴더는 건드리지 않으므로 게임 중에도 안전하고, 다음 PLAY(재접) 때는 복사만 하면 됨.
let builtinModBusy = null;
function updateBuiltinModFromRelease(background) {
  if (!builtinModBusy) builtinModBusy = updateBuiltinModOnce(background).finally(() => { builtinModBusy = null; });
  return builtinModBusy; // 이미 받는 중이면 그걸 기다림 (PLAY 가 눌려도 두 번 받지 않음)
}
function startBuiltinModSchedule() {
  updateBuiltinModFromRelease(true);
  setInterval(() => updateBuiltinModFromRelease(true), 10 * 60 * 1000);
}
async function updateBuiltinModOnce(background) {
  const meta = store.get("novaModRelease") || {};
  try {
    const headers = { "User-Agent": USER_AGENT, Accept: "application/vnd.github+json" };
    if (meta.etag) headers["If-None-Match"] = meta.etag;
    const res = await fetch(NOVA_MOD_RELEASE_URL, { headers, timeout: 8000 });
    if (res.status === 304) return;
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const rel = await res.json();
    const v = SERVER.mcVersion;
    const asset = (rel.assets || []).find((a) => a.name.startsWith(`${BUILTIN_PREFIX}${v}-`) && (a.name.endsWith(`.mc${v}.jar`) || a.name.endsWith(`+mc${v}.jar`)));
    if (!asset) { log(`[내장 모드] 릴리스에 ${v} 용 jar 가 없음`); return; }
    const key = `rel:${asset.id}:${asset.updated_at}:${asset.size}`;
    const name = asset.name.replace(new RegExp(`\\.mc${v.replace(/\./g, "\\.")}\\.jar$`), `+mc${v}.jar`); // GitHub 이 "+" 를 "." 로 바꿈
    const dir = path.join(ROOT, "novamod");
    const dest = path.join(dir, name);
    if (meta.key === key && fs.existsSync(dest)) { store.set("novaModRelease", { ...meta, etag: res.headers.get("etag") || meta.etag }); return; }
    if (!background) progress("fabric", 78, "너굴라이언트 모드 업데이트 받는 중");
    const dl = await fetch(asset.browser_download_url, { headers: { "User-Agent": USER_AGENT }, timeout: 60000 });
    if (!dl.ok) throw new Error(`받기 HTTP ${dl.status}`);
    const buf = await dl.buffer();
    if (buf.length !== asset.size) throw new Error(`크기가 다릅니다 (${buf.length} / ${asset.size})`);
    const digest = String(asset.digest || "");
    if (digest.startsWith("sha256:") && require("crypto").createHash("sha256").update(buf).digest("hex") !== digest.slice(7)) throw new Error("해시가 다릅니다");
    if (!new AdmZip(buf).getEntry("fabric.mod.json")) throw new Error("모드 jar 가 아닙니다");
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(dest + ".part", buf);
    for (const f of fs.readdirSync(dir)) if (f.startsWith(BUILTIN_PREFIX) && f.endsWith(`+mc${v}.jar`) && f !== name) await fsp.rm(path.join(dir, f), { force: true });
    await fsp.rename(dest + ".part", dest);
    store.set("novaModRelease", { key, etag: res.headers.get("etag") || null, at: Date.now() });
    log(`[내장 모드] 새 버전 받음: ${name} (${asset.updated_at})`);
    if (background) {
      send("toast", { msg: gameProcess ? "새 모드를 미리 받아 두었습니다. 게임을 껐다가 다시 PLAY 하면 적용됩니다." : "새 모드를 받아 두었습니다. 다음 PLAY 부터 적용됩니다.", kind: "ok" });
    }
  } catch (err) {
    log("[내장 모드] 업데이트 확인 실패(있던 jar 사용): " + (err?.message || err));
  }
}

// 너굴마을 모드체커는 서버에서 없어진 모드. 남아 있으면 NG-SkillKeydown 이 "대기"해서 직접 지정 스킬 키가 막히므로
// 예전 버전이 넣어 둔 파일을 지움 (사람이 직접 넣은 ng-modchecker-*.jar 도 같이)
async function removeModChecker() {
  for (const f of await modFiles()) {
    if (plain(f) === MODCHECKER_NAME || /^ng-modchecker.*\.jar$/i.test(plain(f))) {
      await fsp.rm(path.join(DIRS.mod, f), { force: true });
      log("[모드체커] 없어진 모드라 지움: " + f);
    }
  }
  store.delete("modcheckerMeta");
}

// ─── 모드 버전 맞추기 (올리기 · 낮추기) ───────────────────────────────────────
// 모드끼리 버전이 안 맞을 때(A 가 B 의 새 버전을 요구 / A 가 지금 B 버전과 충돌) Modrinth 에서
//   ① B 를 맞는 버전으로 바꾸기(올리기 · 낮추기) → 안 되면 ② A 를 맞는 버전으로 바꾸기(대개 낮추기)
// 후보 jar 를 실제로 받아서 fabric.mod.json 으로 확인한 뒤에만 바꿈. 사람이 직접 고른 버전(pin)은 건드리지 않음.
const MOD_TMP = path.join(ROOT, "mod-candidates");
async function sha1File(file) {
  return crypto.createHash("sha1").update(await fsp.readFile(file)).digest("hex");
}
// 깔린 jar → Modrinth 프로젝트 id (설치 기록에 없으면 파일 해시로 찾음)
async function projectOfFile(fileName) {
  const base = plain(fileName);
  const meta = installedMeta()[base];
  if (meta?.projectId) return { projectId: meta.projectId, versionId: meta.versionId || null };
  try {
    const v = await mr(`/version_file/${await sha1File(path.join(DIRS.mod, fileName))}?algorithm=sha1`);
    if (v?.project_id) {
      const p = await mr(`/project/${v.project_id}`).catch(() => ({}));
      setInstalledMeta(base, { ...(meta || {}), projectId: v.project_id, versionId: v.id, slug: p.slug || null, title: meta?.title || p.title || base, icon: meta?.icon || p.icon_url || null, kind: "mod" });
      return { projectId: v.project_id, versionId: v.id };
    }
  } catch (_) {}
  return null;
}
async function modVersionsOf(projectId) {
  const q = new URLSearchParams({ game_versions: JSON.stringify([SERVER.mcVersion]), loaders: JSON.stringify(["fabric"]) });
  const list = await mr(`/project/${encodeURIComponent(projectId)}/version?${q}`);
  return list.sort((a, b) => new Date(b.date_published) - new Date(a.date_published));
}
// 후보 버전 jar 를 받아서 정보 읽기 (받은 건 잠깐 모아 둠)
async function fetchCandidate(version) {
  const file = version.files.find((f) => f.primary) || version.files[0];
  if (!file) return null;
  const dest = path.join(MOD_TMP, version.id + "-" + safeName(file.filename));
  if (!fs.existsSync(dest)) await download(file.url, dest);
  const info = MODCOMPAT.readMod(dest);
  return info ? { path: dest, fileName: safeName(file.filename), info, version } : null;
}
// 깔린 oldFile 을 후보로 바꿔 넣음 (예전 파일은 지움)
async function swapModFile(oldFile, cand, projectId, why) {
  const oldBase = plain(oldFile);
  const meta = installedMeta()[oldBase] || {};
  await fsp.copyFile(cand.path, path.join(DIRS.mod, cand.fileName));
  if (cand.fileName !== oldFile) await fsp.rm(path.join(DIRS.mod, oldFile), { force: true });
  if (cand.fileName !== oldBase) setInstalledMeta(oldBase, null);
  setInstalledMeta(cand.fileName, { ...meta, projectId, versionId: cand.version.id, title: meta.title || cand.info.name, kind: "mod" });
  log(`[버전 맞추기] ${cand.info.name}: ${oldFile} → ${cand.fileName} (${why})`);
}
async function currentModSet() {
  const files = (await modFiles()).filter((f) => !/\.disabled$/i.test(f));
  return files.map((f) => ({ file: f, info: MODCOMPAT.readMod(path.join(DIRS.mod, f)) }));
}
// set 에서 file 을 cand 로 바꿨을 때, 그 모드 · 상대 모드에 걸린 문제가 다 풀리고 새 문제도 없는지
function candidateOk(mods, file, cand, watch) {
  const next = mods.map((m) => (m.file === file ? { file: "cand:" + cand.fileName, info: cand.info } : m));
  const touched = new Set([...watch.map((w) => (w === file ? "cand:" + cand.fileName : w))]);
  touched.add("cand:" + cand.fileName);
  const vp = MODCOMPAT.findVersionProblems(next).filter((p) => touched.has(p.file) || touched.has(p.otherFile));
  const inc = MODCOMPAT.findIncompatible(next, SERVER.mcVersion).filter((b) => b.file === "cand:" + cand.fileName);
  return !vp.length && !inc.length;
}
// file 의 프로젝트에서, 바꿨을 때 문제가 풀리는 버전 찾기 (최신부터, 받는 건 최대 6개)
async function findFixingVersion(mods, file, watch) {
  const pr = await projectOfFile(file);
  if (!pr) return null;
  if ((store.get("pinnedVersions") || {})[pr.projectId]) return null; // 사람이 고른 버전은 그대로
  const versions = (await modVersionsOf(pr.projectId)).filter((v) => v.id !== pr.versionId);
  let tried = 0;
  for (const v of versions) {
    if (tried >= 6) break;
    tried++;
    try {
      const cand = await fetchCandidate(v);
      if (cand && candidateOk(mods, file, cand, watch)) return { cand, projectId: pr.projectId };
    } catch (err) {
      log(`[버전 맞추기] 후보 확인 실패 ${v.version_number}: ` + (err?.message || err));
    }
  }
  return null;
}
async function resolveVersionProblems() {
  const changed = [];
  const unresolved = [];
  const done = new Set();
  for (let round = 0; round < 4; round++) {
    const mods = await currentModSet();
    const probs = MODCOMPAT.findVersionProblems(mods).filter((p) => !done.has(p.file + "|" + p.otherFile));
    if (!probs.length) break;
    const p = probs[0];
    done.add(p.file + "|" + p.otherFile);
    const watch = [p.file, p.otherFile];
    progress("fabric", 82, `모드 버전 맞추는 중: ${p.otherName} · ${p.name}`);
    // ① 상대(B) 바꾸기 → ② 요구하는 쪽(A) 바꾸기
    let fix = await findFixingVersion(mods, p.otherFile, watch).catch(() => null);
    let target = p.otherFile;
    if (!fix) { fix = await findFixingVersion(mods, p.file, watch).catch(() => null); target = p.file; }
    if (!fix) { unresolved.push(p); continue; }
    const before = mods.find((m) => m.file === target)?.info?.version || "";
    await swapModFile(target, fix.cand, fix.projectId, p.kind === "old" ? `${p.name} 가 ${p.dep} ${[].concat(p.pred).join(" ")} 필요` : `${p.name} 와 충돌`);
    changed.push(`${fix.cand.info.name} ${before} → ${fix.cand.info.version}`);
  }
  await fsp.rm(MOD_TMP, { recursive: true, force: true }).catch(() => {});
  return { changed, unresolved };
}

// 설치됨 탭: 모드 버전 목록 · 바꾸기
ipcMain.handle("modver:list", async (_e, fileName) => {
  try {
    const pr = await projectOfFile(safeName(fileName));
    if (!pr) return { ok: false, error: "Modrinth 에서 이 모드를 찾지 못했습니다. (직접 넣은 파일은 버전을 바꿀 수 없습니다)" };
    const versions = await modVersionsOf(pr.projectId);
    const pinned = (store.get("pinnedVersions") || {})[pr.projectId] || null;
    return {
      ok: true,
      projectId: pr.projectId,
      current: pr.versionId,
      pinned,
      versions: versions.slice(0, 40).map((v) => ({ id: v.id, number: v.version_number, type: v.version_type, date: v.date_published })),
    };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
});
ipcMain.handle("modver:set", async (_e, fileName, versionId, pin = true) => {
  if (gameProcess) return { ok: false, error: "게임을 끈 뒤에 바꿔 주십시오." };
  try {
    const name = safeName(fileName);
    const pr = await projectOfFile(name);
    if (!pr) return { ok: false, error: "Modrinth 에서 이 모드를 찾지 못했습니다." };
    const v = await mr(`/version/${encodeURIComponent(versionId)}`);
    if (v.project_id !== pr.projectId) return { ok: false, error: "다른 모드의 버전입니다." };
    const cand = await fetchCandidate(v);
    if (!cand) return { ok: false, error: "파일을 받지 못했습니다." };
    const wasOff = /\.disabled$/i.test(name);
    await swapModFile(name, cand, pr.projectId, "직접 고름");
    if (wasOff) await fsp.rename(path.join(DIRS.mod, cand.fileName), path.join(DIRS.mod, cand.fileName + ".disabled")).catch(() => {});
    const pins = store.get("pinnedVersions") || {};
    if (pin) pins[pr.projectId] = versionId; else delete pins[pr.projectId];
    store.set("pinnedVersions", pins);
    await fsp.rm(MOD_TMP, { recursive: true, force: true }).catch(() => {});
    // 바꾼 뒤 다른 모드와 안 맞으면 알려 줌
    const probs = MODCOMPAT.findVersionProblems(await currentModSet()).filter((p) => p.file === cand.fileName || p.otherFile === cand.fileName);
    const warn = probs.length ? `이 버전은 ${probs.map((p) => (p.file === cand.fileName ? p.otherName : p.name)).slice(0, 3).join(", ")} 와(과) 맞지 않을 수 있습니다.` : null;
    return { ok: true, version: cand.info.version, warn };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
});
ipcMain.handle("modver:unpin", async (_e, fileName) => {
  const pr = await projectOfFile(safeName(fileName)).catch(() => null);
  if (pr) { const pins = store.get("pinnedVersions") || {}; delete pins[pr.projectId]; store.set("pinnedVersions", pins); }
  return { ok: true };
});
// 오류 해결: 버전 맞추기 + 켜질 수 없는 모드 끄기 (게임이 "호환되지 않는 모드"로 꺼졌을 때 알림 버튼)
ipcMain.handle("compat:fix", async () => {
  if (gameProcess) return { ok: false, error: "게임을 끈 뒤에 해 주십시오." };
  try {
    const r = await resolveVersionProblems();
    const off = [];
    for (const p of r.unresolved) {
      if (!fs.existsSync(path.join(DIRS.mod, p.file))) continue;
      await fsp.rename(path.join(DIRS.mod, p.file), path.join(DIRS.mod, p.file + ".disabled")).catch(() => {});
      off.push(p.name);
    }
    send("neogul:updated", {});
    return { ok: true, changed: r.changed, disabled: off };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
});

// PLAY 직전: 켜질 수 없는 모드(다른 마크 버전용 · 필요한 모드가 없는 것)를 꺼 둠(.disabled).
// 그대로 두면 Fabric 이 "호환되지 않는 모드가 있습니다" 창만 띄우고 게임이 안 켜짐. 지우지는 않음.
// 우리가 끈 걸 사람이 설치됨 탭에서 다시 켰으면 그 뜻을 따름(다시 끄지 않음).
async function disableIncompatibleMods() {
  try {
    // 모드끼리 버전이 안 맞으면 먼저 맞는 버전으로 바꿔 봄(올리기 · 낮추기). 안 되면 아래에서 끔.
    try {
      const r = await resolveVersionProblems();
      if (r.changed.length) send("toast", { msg: `모드 버전을 맞췄습니다: ${r.changed.slice(0, 3).join(", ")}${r.changed.length > 3 ? " 외" : ""}`, kind: "ok" });
      const memo0 = store.get("compatDisabled") || {};
      const off = [];
      for (const p of r.unresolved) {
        if (p.file.startsWith(BUILTIN_PREFIX) || memo0[p.file] || !fs.existsSync(path.join(DIRS.mod, p.file))) continue;
        await fsp.rename(path.join(DIRS.mod, p.file), path.join(DIRS.mod, p.file + ".disabled")).catch(() => {});
        memo0[p.file] = `${p.otherName} ${p.otherVersion} 와 버전이 맞지 않음`;
        off.push(p.name);
        log(`[호환 검사] 끔: ${p.file} - ${memo0[p.file]}`);
      }
      if (off.length) { store.set("compatDisabled", memo0); send("toast", { msg: `버전이 맞는 파일이 없어 ${off.join(", ")} 를 꺼 두었습니다. 설치됨 탭에서 버전을 바꿀 수 있습니다.`, kind: "err" }); }
    } catch (err) {
      log("[버전 맞추기] 실패(그대로 진행): " + (err?.message || err));
    }
    const files = (await modFiles()).filter((f) => !/\.disabled$/i.test(f));
    const mods = files.map((f) => ({ file: f, info: MODCOMPAT.readMod(path.join(DIRS.mod, f)) }));
    const memo = store.get("compatDisabled") || {};
    const bad = MODCOMPAT.findIncompatible(mods, SERVER.mcVersion).filter((b) => !b.file.startsWith(BUILTIN_PREFIX) && !memo[b.file]);
    if (!bad.length) return;
    for (const b of bad) {
      await fsp.rename(path.join(DIRS.mod, b.file), path.join(DIRS.mod, b.file + ".disabled")).catch(() => {});
      memo[b.file] = b.reason;
      log(`[호환 검사] 끔: ${b.file} - ${b.reason}`);
    }
    store.set("compatDisabled", memo);
    const names = bad.slice(0, 3).map((b) => b.name).join(", ") + (bad.length > 3 ? ` 외 ${bad.length - 3}개` : "");
    send("toast", { msg: `26.1.2 에서 켜질 수 없는 모드 ${bad.length}개를 꺼 두었습니다: ${names}`, kind: "err" });
    send("neogul:updated", {});
  } catch (err) {
    log("[호환 검사] 실패(그대로 진행): " + (err?.message || err));
  }
}

// 돌려주는 값: 모드 처음 설정을 이미 했는지 (안 했으면 바로 접속하지 않음)
async function prepareBuiltinMods() {
  progress("fabric", 80, "너굴라이언트 모드 준비 중");
  // 꺼둔(.disabled) 것도 포함해서 우리 모드 옛 파일 정리
  await updateBuiltinModFromRelease();
  const files = await modFiles();
  const src = builtinModSource();
  if (src) {
    const name = path.basename(src);
    for (const f of files) if (plain(f).startsWith(BUILTIN_PREFIX) && f !== name) await fsp.rm(path.join(DIRS.mod, f), { force: true });
    await fsp.copyFile(src, path.join(DIRS.mod, name));
    setInstalledMeta(name, { title: "너굴라이언트 모드 (자동)", neogul: "client" });
  } else {
    log("[내장 모드] " + SERVER.mcVersion + " 용 jar 가 없어서 건너뜀");
  }
  await removeModChecker();
  // Luna's Light 는 Fabric API 가 있어야 켜짐
  if (!files.some((f) => /^fabric-api-.*\.jar$/i.test(f)) && !installedProjectKeys().has(FABRIC_API_ID)) {
    try { await installProject(FABRIC_API_ID, "mod"); } catch (err) { log("[Fabric API] 설치 실패: " + (err?.message || err)); }
  }
  await disableIncompatibleMods();
  // 모드 "처음 설정" 화면 때문에 첫 접속이 미뤄지지 않게, 기본값으로 이미 한 것처럼 채워 둠
  // (값은 망고가 노바클에서 처음 설정한 그대로. 게임 안에서 바꾸면 모드가 이 파일을 고침)
  if (!fs.existsSync(SETUP_PREFS)) {
    try {
      fs.writeFileSync(SETUP_PREFS, JSON.stringify({ font: 0, guiScale: 2, tileView: 0, hudShape: 0, mouse: 0.25, window: 2, ts: Date.now() }));
    } catch (err) {
      log("[처음 설정] 기본값 기록 실패: " + (err?.message || err));
    }
  }
}

// ─── 본인 원래 마크 설정 가져오기 (처음 한 번만) ─────────────────────────────────
// 공식 런처의 %APPDATA%\.minecraft\options.txt (조작 키 · 마우스 · 그래픽 · 언어 · 소리 …)를
// 너굴라이언트 게임 폴더로 한 번만 복사함. 여기서 게임을 한 번이라도 켰으면(= version 줄이 있으면) 안 함.
// 리소스팩 목록은 그쪽 폴더의 팩이라 빼고, 너굴라이언트에서 켠 팩 설정은 그대로 둠.
async function importOwnMinecraftOptions() {
  if (store.get("mcOptionsImported")) return;
  try {
    const mine = readOptions().filter((l) => l.trim() !== "");
    if (getOption(mine, "version") !== null) {
      store.set("mcOptionsImported", "skipped-already-played");
      return;
    }
    const src = path.join(app.getPath("appData"), ".minecraft", "options.txt");
    if (!fs.existsSync(src)) {
      store.set("mcOptionsImported", "none");
      return;
    }
    const SKIP = new Set(["resourcePacks", "incompatibleResourcePacks"]);
    const theirs = fs.readFileSync(src, "utf-8").split(/\r?\n/).filter((l) => l.includes(":") && !SKIP.has(l.slice(0, l.indexOf(":"))));
    const theirKeys = new Set(theirs.map((l) => l.slice(0, l.indexOf(":"))));
    const keepOurs = mine.filter((l) => !theirKeys.has(l.slice(0, l.indexOf(":"))));
    await fsp.writeFile(OPTIONS, [...theirs, ...keepOurs].join("\n") + "\n", "utf-8");
    store.set("mcOptionsImported", "copied");
    log(`[기본 설정] 원래 마크 설정 ${theirs.length}줄을 가져옴`);
  } catch (err) {
    log("[기본 설정] 원래 마크 설정 가져오기 실패(기본값으로 진행): " + (err?.message || err));
  }
}

// ─── 마크 기본 설정 (처음 한 번만) ─────────────────────────────────────────────
// options.txt 에 그 항목이 "없을 때만" 넣음 → 게임 안에서 한 번 바꾸면 다시는 안 건드림
// (원래 마크 설정을 가져왔으면 언어 · 소리는 이미 들어 있어서 그대로 따라감)
//   lang                 : 한국어
//   soundCategory_master : 전체 소리 50%
//   onboardAccessibility : 첫 실행 "접근성 안내" 화면 끔 (이게 뜨면 바로 접속이 막힘)
//   skipMultiplayerWarning / joinedFirstServer / tutorialStep : 첫 멀티 접속 경고 · 튜토리얼 끔
const FIRST_RUN_OPTIONS = {
  lang: "ko_kr",
  soundCategory_master: "0.5",
  joinedFirstServer: "true",
  tutorialStep: "none",
};
// 바로 접속을 막는 한 번짜리 안내 화면 - 설정이 아니라서 항상 끔
const ALWAYS_OPTIONS = {
  onboardAccessibility: "false",
  skipMultiplayerWarning: "true",
};
async function applyFirstRunOptions() {
  try {
    const lines = readOptions().filter((l) => l.trim() !== "");
    let added = 0;
    for (const [k, v] of Object.entries(FIRST_RUN_OPTIONS)) {
      if (getOption(lines, k) === null) {
        lines.push(`${k}:${v}`);
        added++;
      }
    }
    for (const [k, v] of Object.entries(ALWAYS_OPTIONS)) {
      if (getOption(lines, k) !== v) {
        setOption(lines, k, v);
        added++;
      }
    }
    if (added) {
      await fsp.writeFile(OPTIONS, lines.join("\n") + "\n", "utf-8");
      log(`[기본 설정] options.txt 에 없던 ${added}개 항목을 넣음`);
    }
  } catch (err) {
    log("[기본 설정] 실패(실행은 계속함): " + (err?.message || err));
  }
}

// 너굴마을 전용 인게임 테마 (나무 프레임 + 크림 패널 + 초록 포인트, 픽셀 느낌)
// 모드가 cosmetics.theme.mode = "neogul" 과 palette 를 읽어서 게임 안 화면을 이 색으로 그림.
// 런처 테마(보관함에서 장착한 것)는 따라가지 않음.
const NEOGUL_INGAME_THEME = {
  mode: "neogul",
  name: "너굴마을",
  pixel: true,
  palette: {
    frame: "#8a5a3b",       // 나무 프레임
    frameDark: "#5e3a24",   // 프레임 테두리 · 그림자
    frameLight: "#b07a52",  // 프레임 밝은 결
    panel: "#efe5cf",       // 크림 패널
    panelDark: "#e0d3b6",
    slot: "#a7a08f",        // 칸
    slotDark: "#8b8474",
    accent: "#6fae4f",      // 초록 포인트
    accentDark: "#4e8a35",
    text: "#4a2e1f",        // 진한 갈색 글자
    textLight: "#fff6e4",
  },
};

// 새 모드(49-259차~)는 Ed25519 서명(sig2)만 믿음. 예전 HMAC sig 는 옛 모드용으로 같이 씀.
// 개인 키는 저장소(공개)에 두지 않고, 빌드할 때 GitHub 비밀값 NOVA_SIG 로 nova-sig.json 을 만들어 넣음.
// (형 PC 의 개발 폴더에는 nova-sig.json 을 따로 둠 - .gitignore 됨)
let novaSignKeyCache;
function novaSignKey() {
  if (novaSignKeyCache !== undefined) return novaSignKeyCache;
  novaSignKeyCache = null;
  try {
    const f = path.join(__dirname, "nova-sig.json");
    if (!fs.existsSync(f)) {
      log("[노바 모드] nova-sig.json 이 없어서 새 서명(sig2)을 못 붙임 - 모드 기능이 꺼질 수 있습니다");
      return null;
    }
    const { parts } = JSON.parse(fs.readFileSync(f, "utf-8"));
    const mask = crypto.createHash("sha256").update("NovaClient|launch|mask|49-259").digest();
    const raw = Buffer.from(parts.join(""), "hex");
    for (let i = 0; i < raw.length; i++) raw[i] ^= mask[i % mask.length];
    novaSignKeyCache = crypto.createPrivateKey({ key: raw, format: "der", type: "pkcs8" });
  } catch (err) {
    log("[노바 모드] 서명 키 읽기 실패: " + (err?.message || err));
  }
  return novaSignKeyCache;
}
function novaSig2(kind, ts, body) {
  const key = novaSignKey();
  if (!key) return "";
  try {
    return crypto.sign(null, Buffer.from("NovaSig|v1|" + kind + "|" + ts + "|" + (body || ""), "utf-8"), key).toString("base64");
  } catch (err) {
    log("[노바 모드] 실행 서명(sig2) 실패: " + (err?.message || err));
    return "";
  }
}

async function writeModLaunchFile(pendingServer) {
  try {
    const ts = Date.now();
    const sigFor = (prefix) => crypto.createHmac("sha256", LAUNCH_SECRET).update(prefix + ts).digest("hex");
    const prof = profileFrom(cachedAuth);
    const payload = {
      launcherVersion: APP_VERSION,
      launcher: "Nugulient",
      logoUrl: IMAGES.logo,
      activeUuid: prof.uuid || null,
      accounts: prof.uuid ? [{ uuid: prof.uuid, name: prof.name, accessToken: cachedAuth?.access_token || cachedAuth?.accessToken || null }] : [],
      // 너굴마을 전용 테마 고정 (accent 만 보는 옛 모드도 초록으로 보이게)
      cosmetics: { accent: NEOGUL_INGAME_THEME.palette.accent, theme: NEOGUL_INGAME_THEME },
      // 세션 새로고침 후 재접속: 켬 (startReloginWatcher 가 요청을 처리). 자동 재접속은 끔
      features: { relogin: true, reconnect: false },
      setupPrefsPath: SETUP_PREFS,
      ...(pendingServer ? { pendingServer: `${SERVER.host}:${SERVER.port}`, pendingServerName: SERVER.name } : {}),
    };
    await fsp.writeFile(path.join(GAME_DIR, ".luna-launch.json"), JSON.stringify({ ts, sig: sigFor("LunaClient::"), sig2: novaSig2("launch", ts, ""), ...payload }), "utf-8");
    await fsp.writeFile(path.join(GAME_DIR, ".nova-launch.json"), JSON.stringify({ ts, sig: sigFor("NovaClient::"), ...payload }), "utf-8");
  } catch (err) {
    log("[내장 모드] 실행 토큰 기록 실패: " + (err?.message || err));
  }
}


// ─── 일 평균 사용자 집계(익명) ───────────────────────────────────────
// 사용자: "너굴클 + 노바클 합쳐서 총 몇 명 쓰는지, 일평균만 알면 돼". 하루에 한 번 무작위 설치 번호와 런처 종류만 보낸다
// (계정, 마인크래프트 이름, 컴퓨터 정보는 안 보냄). 실패해도 아무 일 없음. 사이트 쪽: /api/app/ping (Nova-Site 폴더 STATS 안내 참고).
function __dailyPing(launcher) {
  try {
    const _fs = require("fs"), _path = require("path"), _crypto = require("crypto");
    const dir = app.getPath("userData");
    const idFile = _path.join(dir, "install-id.txt");
    const stampFile = _path.join(dir, "daily-ping.txt");
    let id = "";
    try { id = _fs.readFileSync(idFile, "utf-8").trim(); } catch (_) {}
    if (!/^[0-9a-f-]{36}$/.test(id)) {
      id = _crypto.randomUUID();
      try { _fs.writeFileSync(idFile, id); } catch (_) {}
    }
    const day = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);   // 한국 날짜
    let last = "";
    try { last = _fs.readFileSync(stampFile, "utf-8").trim(); } catch (_) {}
    if (last === day) return;
    if (!consentOk()) return; // 정보 수집에 동의한 사람만
    fetch("https://api.novaclient.kr/api/app/ping", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ l: launcher, id, v: app.getVersion(), d: day }),
      signal: AbortSignal.timeout(10000),
    }).then((r) => { if (r.ok) { try { _fs.writeFileSync(stampFile, day); } catch (_) {} } }).catch(() => {});
  } catch (_) {}
}
app.whenReady().then(() => {
  setTimeout(() => __dailyPing("nugulient"), 30000);
  setInterval(() => __dailyPing("nugulient"), 3 * 3600e3);   // 밤새 켜 둔 경우 날짜가 바뀌면 한 번 더
});

let recordWatch = null;      // { runRoot, pid, timer, proc, lastMtime }
// 앱이 뜨고 20초 뒤에 조용히 받아 둠(첫 녹화 때 기다리지 않게). 이미 있으면 아무 일도 안 함.
setTimeout(() => { ensureFfmpeg().catch(() => {}); }, 20000);

function recordStateWrite(runRoot, state) {
  try {
    // ready는 항상 같이 적는다 - 모드가 "지금 눌러도 되나"를 이 값으로만 본다
    const recBody = JSON.stringify({ ts: Date.now(), ready: !!ffmpegExePath(), ...state });
    for (const p of modIoPaths(runRoot, "record-state.json")) {
      try { fs.writeFileSync(p, recBody, "utf-8"); } catch (_) {}
    }
  } catch (_) {}
}

// 게임 창 - 프로세스 id로 찾음(모드가 알려 줄 필요가 없음).
// 49-314차(사용자: "녹화도 안돼"): 예전엔 창 제목(title=...)으로 찍었는데, 제목에 한글이 있으면(26.x "멀티플레이 (제3자 서버)")
// PowerShell 출력이 CP949로 와서 글자가 깨지고 ffmpeg가 창을 못 찾았다(Error opening input: I/O error).
// 이제 창 핸들(숫자라 깨질 일이 없음)로 찍는다(gdigrab hwnd=). 핸들을 못 얻으면 제목을 UTF-8로 받아 예전 방식.
function windowInfoOfPid(pid) {
  return new Promise((resolve) => {
    try {
      const ps = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        "[Console]::OutputEncoding=[Text.Encoding]::UTF8; $p = Get-Process -Id " + Number(pid) +
        " -ErrorAction SilentlyContinue; if ($p) { [string]$p.MainWindowHandle; $p.MainWindowTitle }"], { windowsHide: true });
      let out = "";
      ps.stdout.on("data", (d) => { out += d.toString("utf-8"); });
      ps.on("close", () => {
        const lines = out.split(/\r?\n/);
        const hwnd = Number((lines[0] || "").trim()) || 0;
        resolve({ hwnd, title: (lines[1] || "").trim() });
      });
      ps.on("error", () => resolve({ hwnd: 0, title: "" }));
    } catch (_) {
      resolve({ hwnd: 0, title: "" });
    }
  });
}

async function recordStart(req) {
  const w = recordWatch;
  // 49-314차: 시작 준비(ffmpeg 확인, 창 찾기) 중에 요청이 또 오면 ffmpeg가 여러 개 떴다 - 준비 중엔 무시
  if (!w || w.proc || w.starting) return;
  w.starting = true;
  try {
    await recordStartInner(w, req);
  } finally {
    w.starting = false;
  }
}

async function recordStartInner(w, req) {
  const ffmpeg = ffmpegExePath() || (await ensureFfmpeg());
  if (!ffmpeg) {
    recordStateWrite(w.runRoot, { recording: false, error: "런처가 ffmpeg를 아직 못 받았습니다" });
    return;
  }
  const win = w.pid ? await windowInfoOfPid(w.pid) : { hwnd: 0, title: "" };
  const title = win.title;
  const height = Math.max(360, Math.min(2160, Number(req.height) || 1080));
  const fps = Math.max(24, Math.min(120, Number(req.fps) || 60));
  // 49-207차: 새 모드(.luna-record.json로 요청)와 옛 모드(nova-clips)는 보는 폴더가 다르다.
  // 49-212차(사용자: "밖으로 내보내는 파일 이름에 루나/노바 다 빼"): 새 모드는 clips 폴더에 clip_<시각>.mp4
  const outDir = path.join(w.runRoot, w.luna ? "clips" : "nova-clips");
  try { fs.mkdirSync(outDir, { recursive: true }); } catch (_) {}
  // 49-314차: hwnd= 를 모르는 옛 ffmpeg면 곧바로 꺼진다 - 그땐 제목, 그다음 화면 전체로 다시(req.fallback 0 → 1 → 2)
  const step = Number(req.fallback) || 0;
  const input = step === 0 && win.hwnd ? `hwnd=0x${win.hwnd.toString(16)}` : step <= 1 && title ? `title=${title}` : "desktop";
  const args = [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "gdigrab", "-framerate", String(fps), "-draw_mouse", "0", "-i", input,
    // 창이 목표보다 작으면 키우지 않음(min). 짝수 크기여야 yuv420p가 됨(-2)
    "-vf", `scale=-2:min(ih\\,${height})`,
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", "-g", String(fps * 2),
    // 12시간마다 새 파일(사용자 요청). 이름은 시작 시각
    "-f", "segment", "-segment_time", "43200", "-reset_timestamps", "1", "-strftime", "1",
    path.join(outDir, (w.luna ? "clip" : "nova") + "_%Y-%m-%d_%H-%M-%S.mp4"),
  ];
  let proc;
  try {
    proc = spawn(ffmpeg, args, { windowsHide: true, stdio: ["pipe", "ignore", "pipe"] });
  } catch (err) {
    recordStateWrite(w.runRoot, { recording: false, error: "ffmpeg 실행 실패" });
    log("[녹화] 실행 실패: " + (err?.message || err));
    return;
  }
  w.proc = proc;
  let errText = "";
  proc.stderr.on("data", (d) => { errText += String(d); if (errText.length > 4000) errText = errText.slice(-4000); });
  const startedAt = Date.now();
  proc.on("close", (code) => {
    if (recordWatch && recordWatch.proc === proc) recordWatch.proc = null;
    const bad = code !== 0 && code !== null && errText.trim();
    if (bad) log("[녹화] ffmpeg 종료 코드 " + code + ": " + errText.trim().split("\n").slice(-3).join(" | "));
    // 49-314차: 켜자마자(3초 안) 실패했고 다른 방법이 남았으면 그걸로 다시
    if (bad && input !== "desktop" && Date.now() - startedAt < 3000 && recordWatch === w && !w.proc) {
      const next = input.startsWith("hwnd=") ? 1 : 2;
      log("[녹화] 다른 방법으로 다시: " + (next === 1 ? "창 제목" : "화면 전체"));
      recordStart({ ...req, fallback: next }).catch(() => {});
      return;
    }
    // 49-322차(사용자: "끝냈을 때 저장했다는 메시지좀"): 방금 만든 영상 파일 이름을 모드에게 알려 준다(가장 최근 mp4, 시작 이후 것)
    let saved = null;
    if (!bad) {
      try {
        let best = null;
        for (const f of fs.readdirSync(outDir)) {
          if (!/\.mp4$/i.test(f)) continue;
          const st = fs.statSync(path.join(outDir, f));
          if (st.mtimeMs >= startedAt - 2000 && (!best || st.mtimeMs > best.t)) best = { f, t: st.mtimeMs, size: st.size };
        }
        if (best && best.size > 0) saved = best.f;
      } catch (_) {}
      if (saved) log("[녹화] 저장: " + path.join(outDir, saved));
    }
    if (w.runRoot) recordStateWrite(w.runRoot, { recording: false, error: bad ? "녹화가 끊겼습니다(런처 로그 참고)" : null, dir: outDir, saved, savedAt: saved ? Date.now() : 0 });
  });
  recordStateWrite(w.runRoot, { recording: true, since: Date.now(), dir: outDir, error: null, input: win.hwnd || title ? "window" : "desktop" });
  log("[녹화] 시작: " + input + " → " + outDir + " (" + height + "p " + fps + "fps)");
}

function recordStop() {
  const w = recordWatch;
  if (!w || !w.proc) return;
  try {
    w.proc.stdin.write("q\n");   // 정상 종료 - 파일 끝(moov)을 제대로 닫음
  } catch (_) {
    try { w.proc.kill(); } catch (_) {}
  }
  setTimeout(() => { try { if (w.proc) w.proc.kill(); } catch (_) {} }, 5000);
}

function startRecordWatcher(runRoot, pid) {
  stopRecordWatcher();
  if (process.platform !== "win32" || !runRoot) return;
  let reqPath = modIoReadPath(runRoot, "record.json");
  modIoUnlinkAll(runRoot, "record.json");
  recordStateWrite(runRoot, { recording: false, error: null, ready: !!ffmpegExePath() });
  recordWatch = { runRoot, pid: pid || null, proc: null, lastMtime: 0, timer: null };
  const w = recordWatch;
  w.timer = setInterval(async () => {
    let st;
    try { st = fs.statSync((reqPath = modIoReadPath(runRoot, "record.json"))); } catch (_) { return; }
    if (st.mtimeMs === w.lastMtime) return;
    w.lastMtime = st.mtimeMs;
    let req;
    try { req = JSON.parse(fs.readFileSync(reqPath, "utf-8")); } catch (_) { return; }
    w.luna = path.basename(reqPath).startsWith(".luna-");   // 49-207차: 어느 모드가 요청했는지(녹화 폴더 결정)
    if (req.action === "start") await recordStart(req);
    else if (req.action === "stop") recordStop();
  }, 500);
  // 미리 받아 둠 - 처음 누르는 순간 30MB를 기다리지 않게
  ensureFfmpeg().catch(() => {});
}

function stopRecordWatcher() {
  const w = recordWatch;
  if (!w) return;
  if (w.timer) clearInterval(w.timer);
  recordStop();
  modIoUnlinkAll(w.runRoot, "record.json");
  modIoUnlinkAll(w.runRoot, "record-state.json");
  recordWatch = null;
}

// ─── 내 클라이언트 모드(Luna's Light) · Fabric API 자동 주입 ───────
// 노바 클라이언트와 같은 방식: 실행할 때마다 mods 폴더에 넣고, 서명한 실행 토큰을 같이 써서
// 모드가 "정식 런처로 켰다"는 걸 알게 함(토큰이 없으면 모드가 기능을 스스로 끔).
// ⚠️ 비밀값은 Luna's Light(Nova-Mod) 쪽 값과 같아야 함.
const LAUNCH_SECRET = "677ba6308331ba9b0fb83bfdb6e3a52f81e890f38343001aa9ced084e04c751e";
const BUILTIN_PREFIX = "builtin-mod-";
const MODCHECKER_NAME = "builtin-ngmodchecker.jar";
const FABRIC_API_ID = "P7dR8mSH";
const SETUP_PREFS = path.join(ROOT, "first-setup.json");

// 개발자용: %APPDATA%\Nugulient\novamod 에 jar 가 있으면 그걸 먼저 씀(모드 새로 빌드 → 바로 확인)
function builtinModSource() {
  const dirs = [path.join(ROOT, "novamod"), app.isPackaged ? path.join(process.resourcesPath, "novamod") : path.join(__dirname, "novamod")];
  for (const d of dirs) {
    try {
      const f = fs.readdirSync(d).find((n) => n.startsWith(BUILTIN_PREFIX) && n.includes(`+mc${SERVER.mcVersion}.jar`));
      if (f) return path.join(d, f);
    } catch (_) {}
  }
  return null;
}

// Luna's Light 실시간 업데이트: Nova-Mod publish.cmd 가 올리는 GitHub 릴리스 "latest" 를 실행할 때마다 확인
// (Nova Client 와 같은 곳). 바뀌었으면 %APPDATA%\Nugulient\novamod 에 받아 두고, builtinModSource() 가 그걸 먼저 씀.
const NOVA_MOD_RELEASE_URL = "https://api.github.com/repos/Sil2ntium7012/nova-mod/releases/tags/latest";

// 미리 받아 두기: 런처가 켜져 있는 동안(게임 중에도) 10분마다 확인해서 %APPDATA%\Nugulient\novamod 에 받아 둠.
// 게임이 쓰는 mods 폴더는 건드리지 않으므로 게임 중에도 안전하고, 다음 PLAY(재접) 때는 복사만 하면 됨.
let builtinModBusy = null;
function updateBuiltinModFromRelease(background) {
  if (!builtinModBusy) builtinModBusy = updateBuiltinModOnce(background).finally(() => { builtinModBusy = null; });
  return builtinModBusy; // 이미 받는 중이면 그걸 기다림 (PLAY 가 눌려도 두 번 받지 않음)
}
function startBuiltinModSchedule() {
  updateBuiltinModFromRelease(true);
  setInterval(() => updateBuiltinModFromRelease(true), 10 * 60 * 1000);
}
async function updateBuiltinModOnce(background) {
  const meta = store.get("novaModRelease") || {};
  try {
    const headers = { "User-Agent": USER_AGENT, Accept: "application/vnd.github+json" };
    if (meta.etag) headers["If-None-Match"] = meta.etag;
    const res = await fetch(NOVA_MOD_RELEASE_URL, { headers, timeout: 8000 });
    if (res.status === 304) return;
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const rel = await res.json();
    const v = SERVER.mcVersion;
    const asset = (rel.assets || []).find((a) => a.name.startsWith(`${BUILTIN_PREFIX}${v}-`) && (a.name.endsWith(`.mc${v}.jar`) || a.name.endsWith(`+mc${v}.jar`)));
    if (!asset) { log(`[내장 모드] 릴리스에 ${v} 용 jar 가 없음`); return; }
    const key = `rel:${asset.id}:${asset.updated_at}:${asset.size}`;
    const name = asset.name.replace(new RegExp(`\\.mc${v.replace(/\./g, "\\.")}\\.jar$`), `+mc${v}.jar`); // GitHub 이 "+" 를 "." 로 바꿈
    const dir = path.join(ROOT, "novamod");
    const dest = path.join(dir, name);
    if (meta.key === key && fs.existsSync(dest)) { store.set("novaModRelease", { ...meta, etag: res.headers.get("etag") || meta.etag }); return; }
    if (!background) progress("fabric", 78, "너굴라이언트 모드 업데이트 받는 중");
    const dl = await fetch(asset.browser_download_url, { headers: { "User-Agent": USER_AGENT }, timeout: 60000 });
    if (!dl.ok) throw new Error(`받기 HTTP ${dl.status}`);
    const buf = await dl.buffer();
    if (buf.length !== asset.size) throw new Error(`크기가 다릅니다 (${buf.length} / ${asset.size})`);
    const digest = String(asset.digest || "");
    if (digest.startsWith("sha256:") && require("crypto").createHash("sha256").update(buf).digest("hex") !== digest.slice(7)) throw new Error("해시가 다릅니다");
    if (!new AdmZip(buf).getEntry("fabric.mod.json")) throw new Error("모드 jar 가 아닙니다");
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(dest + ".part", buf);
    for (const f of fs.readdirSync(dir)) if (f.startsWith(BUILTIN_PREFIX) && f.endsWith(`+mc${v}.jar`) && f !== name) await fsp.rm(path.join(dir, f), { force: true });
    await fsp.rename(dest + ".part", dest);
    store.set("novaModRelease", { key, etag: res.headers.get("etag") || null, at: Date.now() });
    log(`[내장 모드] 새 버전 받음: ${name} (${asset.updated_at})`);
    if (background) {
      send("toast", { msg: gameProcess ? "새 모드를 미리 받아 두었습니다. 게임을 껐다가 다시 PLAY 하면 적용됩니다." : "새 모드를 받아 두었습니다. 다음 PLAY 부터 적용됩니다.", kind: "ok" });
    }
  } catch (err) {
    log("[내장 모드] 업데이트 확인 실패(있던 jar 사용): " + (err?.message || err));
  }
}

// 너굴마을 모드체커는 서버에서 없어진 모드. 남아 있으면 NG-SkillKeydown 이 "대기"해서 직접 지정 스킬 키가 막히므로
// 예전 버전이 넣어 둔 파일을 지움 (사람이 직접 넣은 ng-modchecker-*.jar 도 같이)
async function removeModChecker() {
  for (const f of await modFiles()) {
    if (plain(f) === MODCHECKER_NAME || /^ng-modchecker.*\.jar$/i.test(plain(f))) {
      await fsp.rm(path.join(DIRS.mod, f), { force: true });
      log("[모드체커] 없어진 모드라 지움: " + f);
    }
  }
  store.delete("modcheckerMeta");
}

// ─── 모드 버전 맞추기 (올리기 · 낮추기) ───────────────────────────────────────
// 모드끼리 버전이 안 맞을 때(A 가 B 의 새 버전을 요구 / A 가 지금 B 버전과 충돌) Modrinth 에서
//   ① B 를 맞는 버전으로 바꾸기(올리기 · 낮추기) → 안 되면 ② A 를 맞는 버전으로 바꾸기(대개 낮추기)
// 후보 jar 를 실제로 받아서 fabric.mod.json 으로 확인한 뒤에만 바꿈. 사람이 직접 고른 버전(pin)은 건드리지 않음.
const MOD_TMP = path.join(ROOT, "mod-candidates");
async function sha1File(file) {
  return crypto.createHash("sha1").update(await fsp.readFile(file)).digest("hex");
}
// 깔린 jar → Modrinth 프로젝트 id (설치 기록에 없으면 파일 해시로 찾음)
async function projectOfFile(fileName) {
  const base = plain(fileName);
  const meta = installedMeta()[base];
  if (meta?.projectId) return { projectId: meta.projectId, versionId: meta.versionId || null };
  try {
    const v = await mr(`/version_file/${await sha1File(path.join(DIRS.mod, fileName))}?algorithm=sha1`);
    if (v?.project_id) {
      const p = await mr(`/project/${v.project_id}`).catch(() => ({}));
      setInstalledMeta(base, { ...(meta || {}), projectId: v.project_id, versionId: v.id, slug: p.slug || null, title: meta?.title || p.title || base, icon: meta?.icon || p.icon_url || null, kind: "mod" });
      return { projectId: v.project_id, versionId: v.id };
    }
  } catch (_) {}
  return null;
}
async function modVersionsOf(projectId) {
  const q = new URLSearchParams({ game_versions: JSON.stringify([SERVER.mcVersion]), loaders: JSON.stringify(["fabric"]) });
  const list = await mr(`/project/${encodeURIComponent(projectId)}/version?${q}`);
  return list.sort((a, b) => new Date(b.date_published) - new Date(a.date_published));
}
// 후보 버전 jar 를 받아서 정보 읽기 (받은 건 잠깐 모아 둠)
async function fetchCandidate(version) {
  const file = version.files.find((f) => f.primary) || version.files[0];
  if (!file) return null;
  const dest = path.join(MOD_TMP, version.id + "-" + safeName(file.filename));
  if (!fs.existsSync(dest)) await download(file.url, dest);
  const info = MODCOMPAT.readMod(dest);
  return info ? { path: dest, fileName: safeName(file.filename), info, version } : null;
}
// 깔린 oldFile 을 후보로 바꿔 넣음 (예전 파일은 지움)
async function swapModFile(oldFile, cand, projectId, why) {
  const oldBase = plain(oldFile);
  const meta = installedMeta()[oldBase] || {};
  await fsp.copyFile(cand.path, path.join(DIRS.mod, cand.fileName));
  if (cand.fileName !== oldFile) await fsp.rm(path.join(DIRS.mod, oldFile), { force: true });
  if (cand.fileName !== oldBase) setInstalledMeta(oldBase, null);
  setInstalledMeta(cand.fileName, { ...meta, projectId, versionId: cand.version.id, title: meta.title || cand.info.name, kind: "mod" });
  log(`[버전 맞추기] ${cand.info.name}: ${oldFile} → ${cand.fileName} (${why})`);
}
async function currentModSet() {
  const files = (await modFiles()).filter((f) => !/\.disabled$/i.test(f));
  return files.map((f) => ({ file: f, info: MODCOMPAT.readMod(path.join(DIRS.mod, f)) }));
}
// set 에서 file 을 cand 로 바꿨을 때, 그 모드 · 상대 모드에 걸린 문제가 다 풀리고 새 문제도 없는지
function candidateOk(mods, file, cand, watch) {
  const next = mods.map((m) => (m.file === file ? { file: "cand:" + cand.fileName, info: cand.info } : m));
  const touched = new Set([...watch.map((w) => (w === file ? "cand:" + cand.fileName : w))]);
  touched.add("cand:" + cand.fileName);
  const vp = MODCOMPAT.findVersionProblems(next).filter((p) => touched.has(p.file) || touched.has(p.otherFile));
  const inc = MODCOMPAT.findIncompatible(next, SERVER.mcVersion).filter((b) => b.file === "cand:" + cand.fileName);
  return !vp.length && !inc.length;
}
// file 의 프로젝트에서, 바꿨을 때 문제가 풀리는 버전 찾기 (최신부터, 받는 건 최대 6개)
async function findFixingVersion(mods, file, watch) {
  const pr = await projectOfFile(file);
  if (!pr) return null;
  if ((store.get("pinnedVersions") || {})[pr.projectId]) return null; // 사람이 고른 버전은 그대로
  const versions = (await modVersionsOf(pr.projectId)).filter((v) => v.id !== pr.versionId);
  let tried = 0;
  for (const v of versions) {
    if (tried >= 6) break;
    tried++;
    try {
      const cand = await fetchCandidate(v);
      if (cand && candidateOk(mods, file, cand, watch)) return { cand, projectId: pr.projectId };
    } catch (err) {
      log(`[버전 맞추기] 후보 확인 실패 ${v.version_number}: ` + (err?.message || err));
    }
  }
  return null;
}
async function resolveVersionProblems() {
  const changed = [];
  const unresolved = [];
  const done = new Set();
  for (let round = 0; round < 4; round++) {
    const mods = await currentModSet();
    const probs = MODCOMPAT.findVersionProblems(mods).filter((p) => !done.has(p.file + "|" + p.otherFile));
    if (!probs.length) break;
    const p = probs[0];
    done.add(p.file + "|" + p.otherFile);
    const watch = [p.file, p.otherFile];
    progress("fabric", 82, `모드 버전 맞추는 중: ${p.otherName} · ${p.name}`);
    // ① 상대(B) 바꾸기 → ② 요구하는 쪽(A) 바꾸기
    let fix = await findFixingVersion(mods, p.otherFile, watch).catch(() => null);
    let target = p.otherFile;
    if (!fix) { fix = await findFixingVersion(mods, p.file, watch).catch(() => null); target = p.file; }
    if (!fix) { unresolved.push(p); continue; }
    const before = mods.find((m) => m.file === target)?.info?.version || "";
    await swapModFile(target, fix.cand, fix.projectId, p.kind === "old" ? `${p.name} 가 ${p.dep} ${[].concat(p.pred).join(" ")} 필요` : `${p.name} 와 충돌`);
    changed.push(`${fix.cand.info.name} ${before} → ${fix.cand.info.version}`);
  }
  await fsp.rm(MOD_TMP, { recursive: true, force: true }).catch(() => {});
  return { changed, unresolved };
}

// 설치됨 탭: 모드 버전 목록 · 바꾸기
ipcMain.handle("modver:list", async (_e, fileName) => {
  try {
    const pr = await projectOfFile(safeName(fileName));
    if (!pr) return { ok: false, error: "Modrinth 에서 이 모드를 찾지 못했습니다. (직접 넣은 파일은 버전을 바꿀 수 없습니다)" };
    const versions = await modVersionsOf(pr.projectId);
    const pinned = (store.get("pinnedVersions") || {})[pr.projectId] || null;
    return {
      ok: true,
      projectId: pr.projectId,
      current: pr.versionId,
      pinned,
      versions: versions.slice(0, 40).map((v) => ({ id: v.id, number: v.version_number, type: v.version_type, date: v.date_published })),
    };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
});
ipcMain.handle("modver:set", async (_e, fileName, versionId, pin = true) => {
  if (gameProcess) return { ok: false, error: "게임을 끈 뒤에 바꿔 주십시오." };
  try {
    const name = safeName(fileName);
    const pr = await projectOfFile(name);
    if (!pr) return { ok: false, error: "Modrinth 에서 이 모드를 찾지 못했습니다." };
    const v = await mr(`/version/${encodeURIComponent(versionId)}`);
    if (v.project_id !== pr.projectId) return { ok: false, error: "다른 모드의 버전입니다." };
    const cand = await fetchCandidate(v);
    if (!cand) return { ok: false, error: "파일을 받지 못했습니다." };
    const wasOff = /\.disabled$/i.test(name);
    await swapModFile(name, cand, pr.projectId, "직접 고름");
    if (wasOff) await fsp.rename(path.join(DIRS.mod, cand.fileName), path.join(DIRS.mod, cand.fileName + ".disabled")).catch(() => {});
    const pins = store.get("pinnedVersions") || {};
    if (pin) pins[pr.projectId] = versionId; else delete pins[pr.projectId];
    store.set("pinnedVersions", pins);
    await fsp.rm(MOD_TMP, { recursive: true, force: true }).catch(() => {});
    // 바꾼 뒤 다른 모드와 안 맞으면 알려 줌
    const probs = MODCOMPAT.findVersionProblems(await currentModSet()).filter((p) => p.file === cand.fileName || p.otherFile === cand.fileName);
    const warn = probs.length ? `이 버전은 ${probs.map((p) => (p.file === cand.fileName ? p.otherName : p.name)).slice(0, 3).join(", ")} 와(과) 맞지 않을 수 있습니다.` : null;
    return { ok: true, version: cand.info.version, warn };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
});
ipcMain.handle("modver:unpin", async (_e, fileName) => {
  const pr = await projectOfFile(safeName(fileName)).catch(() => null);
  if (pr) { const pins = store.get("pinnedVersions") || {}; delete pins[pr.projectId]; store.set("pinnedVersions", pins); }
  return { ok: true };
});
// 오류 해결: 버전 맞추기 + 켜질 수 없는 모드 끄기 (게임이 "호환되지 않는 모드"로 꺼졌을 때 알림 버튼)
ipcMain.handle("compat:fix", async () => {
  if (gameProcess) return { ok: false, error: "게임을 끈 뒤에 해 주십시오." };
  try {
    const r = await resolveVersionProblems();
    const off = [];
    for (const p of r.unresolved) {
      if (!fs.existsSync(path.join(DIRS.mod, p.file))) continue;
      await fsp.rename(path.join(DIRS.mod, p.file), path.join(DIRS.mod, p.file + ".disabled")).catch(() => {});
      off.push(p.name);
    }
    send("neogul:updated", {});
    return { ok: true, changed: r.changed, disabled: off };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
});

// PLAY 직전: 켜질 수 없는 모드(다른 마크 버전용 · 필요한 모드가 없는 것)를 꺼 둠(.disabled).
// 그대로 두면 Fabric 이 "호환되지 않는 모드가 있습니다" 창만 띄우고 게임이 안 켜짐. 지우지는 않음.
// 우리가 끈 걸 사람이 설치됨 탭에서 다시 켰으면 그 뜻을 따름(다시 끄지 않음).
async function disableIncompatibleMods() {
  try {
    // 모드끼리 버전이 안 맞으면 먼저 맞는 버전으로 바꿔 봄(올리기 · 낮추기). 안 되면 아래에서 끔.
    try {
      const r = await resolveVersionProblems();
      if (r.changed.length) send("toast", { msg: `모드 버전을 맞췄습니다: ${r.changed.slice(0, 3).join(", ")}${r.changed.length > 3 ? " 외" : ""}`, kind: "ok" });
      const memo0 = store.get("compatDisabled") || {};
      const off = [];
      for (const p of r.unresolved) {
        if (p.file.startsWith(BUILTIN_PREFIX) || memo0[p.file] || !fs.existsSync(path.join(DIRS.mod, p.file))) continue;
        await fsp.rename(path.join(DIRS.mod, p.file), path.join(DIRS.mod, p.file + ".disabled")).catch(() => {});
        memo0[p.file] = `${p.otherName} ${p.otherVersion} 와 버전이 맞지 않음`;
        off.push(p.name);
        log(`[호환 검사] 끔: ${p.file} - ${memo0[p.file]}`);
      }
      if (off.length) { store.set("compatDisabled", memo0); send("toast", { msg: `버전이 맞는 파일이 없어 ${off.join(", ")} 를 꺼 두었습니다. 설치됨 탭에서 버전을 바꿀 수 있습니다.`, kind: "err" }); }
    } catch (err) {
      log("[버전 맞추기] 실패(그대로 진행): " + (err?.message || err));
    }
    const files = (await modFiles()).filter((f) => !/\.disabled$/i.test(f));
    const mods = files.map((f) => ({ file: f, info: MODCOMPAT.readMod(path.join(DIRS.mod, f)) }));
    const memo = store.get("compatDisabled") || {};
    const bad = MODCOMPAT.findIncompatible(mods, SERVER.mcVersion).filter((b) => !b.file.startsWith(BUILTIN_PREFIX) && !memo[b.file]);
    if (!bad.length) return;
    for (const b of bad) {
      await fsp.rename(path.join(DIRS.mod, b.file), path.join(DIRS.mod, b.file + ".disabled")).catch(() => {});
      memo[b.file] = b.reason;
      log(`[호환 검사] 끔: ${b.file} - ${b.reason}`);
    }
    store.set("compatDisabled", memo);
    const names = bad.slice(0, 3).map((b) => b.name).join(", ") + (bad.length > 3 ? ` 외 ${bad.length - 3}개` : "");
    send("toast", { msg: `26.1.2 에서 켜질 수 없는 모드 ${bad.length}개를 꺼 두었습니다: ${names}`, kind: "err" });
    send("neogul:updated", {});
  } catch (err) {
    log("[호환 검사] 실패(그대로 진행): " + (err?.message || err));
  }
}

// 돌려주는 값: 모드 처음 설정을 이미 했는지 (안 했으면 바로 접속하지 않음)
async function prepareBuiltinMods() {
  progress("fabric", 80, "너굴라이언트 모드 준비 중");
  // 꺼둔(.disabled) 것도 포함해서 우리 모드 옛 파일 정리
  await updateBuiltinModFromRelease();
  const files = await modFiles();
  const src = builtinModSource();
  if (src) {
    const name = path.basename(src);
    for (const f of files) if (plain(f).startsWith(BUILTIN_PREFIX) && f !== name) await fsp.rm(path.join(DIRS.mod, f), { force: true });
    await fsp.copyFile(src, path.join(DIRS.mod, name));
    setInstalledMeta(name, { title: "너굴라이언트 모드 (자동)", neogul: "client" });
  } else {
    log("[내장 모드] " + SERVER.mcVersion + " 용 jar 가 없어서 건너뜀");
  }
  await removeModChecker();
  // Luna's Light 는 Fabric API 가 있어야 켜짐
  if (!files.some((f) => /^fabric-api-.*\.jar$/i.test(f)) && !installedProjectKeys().has(FABRIC_API_ID)) {
    try { await installProject(FABRIC_API_ID, "mod"); } catch (err) { log("[Fabric API] 설치 실패: " + (err?.message || err)); }
  }
  await disableIncompatibleMods();
  // 모드 "처음 설정" 화면 때문에 첫 접속이 미뤄지지 않게, 기본값으로 이미 한 것처럼 채워 둠
  // (값은 망고가 노바클에서 처음 설정한 그대로. 게임 안에서 바꾸면 모드가 이 파일을 고침)
  if (!fs.existsSync(SETUP_PREFS)) {
    try {
      fs.writeFileSync(SETUP_PREFS, JSON.stringify({ font: 0, guiScale: 2, tileView: 0, hudShape: 0, mouse: 0.25, window: 2, ts: Date.now() }));
    } catch (err) {
      log("[처음 설정] 기본값 기록 실패: " + (err?.message || err));
    }
  }
}

// ─── 본인 원래 마크 설정 가져오기 (처음 한 번만) ─────────────────────────────────
// 공식 런처의 %APPDATA%\.minecraft\options.txt (조작 키 · 마우스 · 그래픽 · 언어 · 소리 …)를
// 너굴라이언트 게임 폴더로 한 번만 복사함. 여기서 게임을 한 번이라도 켰으면(= version 줄이 있으면) 안 함.
// 리소스팩 목록은 그쪽 폴더의 팩이라 빼고, 너굴라이언트에서 켠 팩 설정은 그대로 둠.
async function importOwnMinecraftOptions() {
  if (store.get("mcOptionsImported")) return;
  try {
    const mine = readOptions().filter((l) => l.trim() !== "");
    if (getOption(mine, "version") !== null) {
      store.set("mcOptionsImported", "skipped-already-played");
      return;
    }
    const src = path.join(app.getPath("appData"), ".minecraft", "options.txt");
    if (!fs.existsSync(src)) {
      store.set("mcOptionsImported", "none");
      return;
    }
    const SKIP = new Set(["resourcePacks", "incompatibleResourcePacks"]);
    const theirs = fs.readFileSync(src, "utf-8").split(/\r?\n/).filter((l) => l.includes(":") && !SKIP.has(l.slice(0, l.indexOf(":"))));
    const theirKeys = new Set(theirs.map((l) => l.slice(0, l.indexOf(":"))));
    const keepOurs = mine.filter((l) => !theirKeys.has(l.slice(0, l.indexOf(":"))));
    await fsp.writeFile(OPTIONS, [...theirs, ...keepOurs].join("\n") + "\n", "utf-8");
    store.set("mcOptionsImported", "copied");
    log(`[기본 설정] 원래 마크 설정 ${theirs.length}줄을 가져옴`);
  } catch (err) {
    log("[기본 설정] 원래 마크 설정 가져오기 실패(기본값으로 진행): " + (err?.message || err));
  }
}

// ─── 마크 기본 설정 (처음 한 번만) ─────────────────────────────────────────────
// options.txt 에 그 항목이 "없을 때만" 넣음 → 게임 안에서 한 번 바꾸면 다시는 안 건드림
// (원래 마크 설정을 가져왔으면 언어 · 소리는 이미 들어 있어서 그대로 따라감)
//   lang                 : 한국어
//   soundCategory_master : 전체 소리 50%
//   onboardAccessibility : 첫 실행 "접근성 안내" 화면 끔 (이게 뜨면 바로 접속이 막힘)
//   skipMultiplayerWarning / joinedFirstServer / tutorialStep : 첫 멀티 접속 경고 · 튜토리얼 끔
const FIRST_RUN_OPTIONS = {
  lang: "ko_kr",
  soundCategory_master: "0.5",
  joinedFirstServer: "true",
  tutorialStep: "none",
};
// 바로 접속을 막는 한 번짜리 안내 화면 - 설정이 아니라서 항상 끔
const ALWAYS_OPTIONS = {
  onboardAccessibility: "false",
  skipMultiplayerWarning: "true",
};
async function applyFirstRunOptions() {
  try {
    const lines = readOptions().filter((l) => l.trim() !== "");
    let added = 0;
    for (const [k, v] of Object.entries(FIRST_RUN_OPTIONS)) {
      if (getOption(lines, k) === null) {
        lines.push(`${k}:${v}`);
        added++;
      }
    }
    for (const [k, v] of Object.entries(ALWAYS_OPTIONS)) {
      if (getOption(lines, k) !== v) {
        setOption(lines, k, v);
        added++;
      }
    }
    if (added) {
      await fsp.writeFile(OPTIONS, lines.join("\n") + "\n", "utf-8");
      log(`[기본 설정] options.txt 에 없던 ${added}개 항목을 넣음`);
    }
  } catch (err) {
    log("[기본 설정] 실패(실행은 계속함): " + (err?.message || err));
  }
}

// 너굴마을 전용 인게임 테마 (나무 프레임 + 크림 패널 + 초록 포인트, 픽셀 느낌)
// 모드가 cosmetics.theme.mode = "neogul" 과 palette 를 읽어서 게임 안 화면을 이 색으로 그림.
// 런처 테마(보관함에서 장착한 것)는 따라가지 않음.
const NEOGUL_INGAME_THEME = {
  mode: "neogul",
  name: "너굴마을",
  pixel: true,
  palette: {
    frame: "#8a5a3b",       // 나무 프레임
    frameDark: "#5e3a24",   // 프레임 테두리 · 그림자
    frameLight: "#b07a52",  // 프레임 밝은 결
    panel: "#efe5cf",       // 크림 패널
    panelDark: "#e0d3b6",
    slot: "#a7a08f",        // 칸
    slotDark: "#8b8474",
    accent: "#6fae4f",      // 초록 포인트
    accentDark: "#4e8a35",
    text: "#4a2e1f",        // 진한 갈색 글자
    textLight: "#fff6e4",
  },
};

// 새 모드(49-259차~)는 Ed25519 서명(sig2)만 믿음. 예전 HMAC sig 는 옛 모드용으로 같이 씀.
// 개인 키는 저장소(공개)에 두지 않고, 빌드할 때 GitHub 비밀값 NOVA_SIG 로 nova-sig.json 을 만들어 넣음.
// (형 PC 의 개발 폴더에는 nova-sig.json 을 따로 둠 - .gitignore 됨)
let novaSignKeyCache;
function novaSignKey() {
  if (novaSignKeyCache !== undefined) return novaSignKeyCache;
  novaSignKeyCache = null;
  try {
    const f = path.join(__dirname, "nova-sig.json");
    if (!fs.existsSync(f)) {
      log("[노바 모드] nova-sig.json 이 없어서 새 서명(sig2)을 못 붙임 - 모드 기능이 꺼질 수 있습니다");
      return null;
    }
    const { parts } = JSON.parse(fs.readFileSync(f, "utf-8"));
    const mask = crypto.createHash("sha256").update("NovaClient|launch|mask|49-259").digest();
    const raw = Buffer.from(parts.join(""), "hex");
    for (let i = 0; i < raw.length; i++) raw[i] ^= mask[i % mask.length];
    novaSignKeyCache = crypto.createPrivateKey({ key: raw, format: "der", type: "pkcs8" });
  } catch (err) {
    log("[노바 모드] 서명 키 읽기 실패: " + (err?.message || err));
  }
  return novaSignKeyCache;
}
function novaSig2(kind, ts, body) {
  const key = novaSignKey();
  if (!key) return "";
  try {
    return crypto.sign(null, Buffer.from("NovaSig|v1|" + kind + "|" + ts + "|" + (body || ""), "utf-8"), key).toString("base64");
  } catch (err) {
    log("[노바 모드] 실행 서명(sig2) 실패: " + (err?.message || err));
    return "";
  }
}

async function writeModLaunchFile(pendingServer) {
  try {
    const ts = Date.now();
    const sigFor = (prefix) => crypto.createHmac("sha256", LAUNCH_SECRET).update(prefix + ts).digest("hex");
    const prof = profileFrom(cachedAuth);
    const payload = {
      launcherVersion: APP_VERSION,
      launcher: "Nugulient",
      logoUrl: IMAGES.logo,
      activeUuid: prof.uuid || null,
      accounts: prof.uuid ? [{ uuid: prof.uuid, name: prof.name, accessToken: cachedAuth?.access_token || cachedAuth?.accessToken || null }] : [],
      // 너굴마을 전용 테마 고정 (accent 만 보는 옛 모드도 초록으로 보이게)
      cosmetics: { accent: NEOGUL_INGAME_THEME.palette.accent, theme: NEOGUL_INGAME_THEME },
      // 세션 새로고침 후 재접속: 켬 (startReloginWatcher 가 요청을 처리). 자동 재접속은 끔
      features: { relogin: true, reconnect: false },
      setupPrefsPath: SETUP_PREFS,
      ...(pendingServer ? { pendingServer: `${SERVER.host}:${SERVER.port}`, pendingServerName: SERVER.name } : {}),
    };
    await fsp.writeFile(path.join(GAME_DIR, ".luna-launch.json"), JSON.stringify({ ts, sig: sigFor("LunaClient::"), sig2: novaSig2("launch", ts, ""), ...payload }), "utf-8");
    await fsp.writeFile(path.join(GAME_DIR, ".nova-launch.json"), JSON.stringify({ ts, sig: sigFor("NovaClient::"), ...payload }), "utf-8");
  } catch (err) {
    log("[내장 모드] 실행 토큰 기록 실패: " + (err?.message || err));
  }
}
