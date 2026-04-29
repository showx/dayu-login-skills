/**
 * 大禹智投：打开登录页 → 自动填账号密码 → 用户在浏览器内完成滑动验证 → 终端回车后导出 Cookie。
 *
 * 默认（Windows）：用系统 Edge 带远程调试端口启动，再通过 CDP 连接——不经 Playwright launch，风控更接近「普通浏览器」。
 * 可选：DAYU_BROWSER_MODE=launch 恢复旧版 launch；或自行开 Edge 调试后设 DAYU_CDP_URL。
 *
 * 多账号：在 .env 中设置 DAYU_ACCOUNTS=标签1,标签2,...，并为每个标签提供
 *   DAYU_<LABEL>_USERNAME / DAYU_<LABEL>_PASSWORD
 * 脚本会依次为每个账号打开独立的 Edge 用户数据目录 + 独立 CDP 端口，
 * 每个账号的 token 分别写入 dayu-token-<label>.txt。
 * 未设置 DAYU_ACCOUNTS 时回退到旧版单账号模式（DAYU_USERNAME / DAYU_PASSWORD）。
 */
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { config as loadEnv } from "dotenv";
import { chromium } from "playwright";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, "..");

loadEnv({ path: path.join(root, ".env") });

/**
 * 默认使用系统里的 Edge/Chrome（与「普通浏览器」同源），避免自带 Chromium 易被风控识别。
 * 设为 0 或未装对应浏览器时回退到 Playwright 自带的 Chromium。
 */
function resolveBrowserChannel() {
  const explicit = process.env.DAYU_CHROME_CHANNEL?.trim();
  if (explicit) return explicit || undefined;
  if (process.env.DAYU_USE_SYSTEM_BROWSER === "0") return undefined;
  if (process.platform === "win32") return "msedge";
  if (process.platform === "darwin") return "chrome";
  return undefined;
}

const SELECTORS = {
  /** 首页或顶栏上的「登录」入口 */
  loginEntry: 'a:has-text("登录"), button:has-text("登录"), [role="link"]:has-text("登录")',
  /** 账号（按实际页面可改为 placeholder / name） */
  username:
    'input[type="text"]:visible, input[type="tel"]:visible, input[placeholder*="手机"], input[placeholder*="账号"]',
  password: 'input[type="password"]:visible',
  /**
   * 登录弹窗内协议/条款复选框。若页面上有多个 checkbox，请改成更精确的选择器。
   * 优先匹配带「同意」「协议」文案的 label 内 checkbox。
   */
  agreementCheckbox:
    'label:has-text("同意") input[type="checkbox"], label:has-text("协议") input[type="checkbox"], input[type="checkbox"]:visible',
};

async function navigatorPatchInitScript(context) {
  await context.addInitScript(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => undefined });
  });
}

/** CDP 模式下默认不注入，减轻与验证码 Canvas 同时存在时的卡顿；需要时设 DAYU_CDP_INIT_PATCH=1 */
function shouldPatchNavigatorForCdp() {
  return process.env.DAYU_CDP_INIT_PATCH === "1";
}

/**
 * 弹出登录框后勾选协议复选框（若存在且未勾选）。
 */
async function checkAgreementIfNeeded(page) {
  const box = page.locator(SELECTORS.agreementCheckbox).first();
  const visible = await box.isVisible({ timeout: 4000 }).catch(() => false);
  if (!visible) return;
  if (await box.isChecked().catch(() => true)) return;
  await box.check({ timeout: 10_000 });
}

function waitEnter(message) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(message, () => {
      rl.close();
      resolve();
    });
  });
}

/**
 * 从 storageState.cookies 中取指定名称；多条时优先 mpvideo.dayu / qq.com 域。
 */
function pickCookieByName(cookies, name) {
  const matches = (cookies || []).filter((c) => c.name === name);
  if (matches.length === 0) return null;
  if (matches.length === 1) return matches[0];
  const preferred = matches.find(
    (c) =>
      (c.domain && (c.domain.includes("dayu") || c.domain.includes("qq.com"))) ||
      false,
  );
  return preferred ?? matches[0];
}

async function isCdpListening(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`);
    return res.ok;
  } catch {
    return false;
  }
}

async function waitForCdpPort(port, timeoutMs = 90_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await isCdpListening(port)) return;
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`CDP 在 ${timeoutMs}ms 内未就绪（端口 ${port}）`);
}

function resolveEdgeExecutable() {
  const fromEnv = process.env.DAYU_EDGE_EXE?.trim();
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  const candidates = [
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

function cdpHttpBase(port) {
  return `http://127.0.0.1:${port}`;
}

/**
 * 选一个没有 devtools 的 tab，必要时新建；再导航到登录页。
 */
async function getPageAndGoto(context, loginUrl) {
  const pages = context.pages();
  const page =
    pages.find((p) => p.url() && !p.url().includes("devtools")) || pages[0] || (await context.newPage());
  await page.goto(loginUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
  return page;
}

async function connectOverCdpAndOpenPage(cdpBaseUrl, loginUrl) {
  const browser = await chromium.connectOverCDP(cdpBaseUrl);
  const context = browser.contexts()[0];
  if (!context) {
    await browser.close();
    throw new Error("CDP 已连接但未找到浏览器上下文");
  }
  if (shouldPatchNavigatorForCdp()) await navigatorPatchInitScript(context);
  const page = await getPageAndGoto(context, loginUrl);
  return { browser, context, page };
}

/**
 * 仅建立 CDP 连接（用于填表后断开、登录完成再连上导出 Cookie）。
 * connectOverCDP 下 browser.close() 只会断 WebSocket，不会结束 Edge 进程。
 */
async function connectCdpForStorageOnly(cdpBaseUrl) {
  const browser = await chromium.connectOverCDP(cdpBaseUrl);
  const context = browser.contexts()[0];
  if (!context) {
    await browser.close();
    throw new Error("CDP 已连接但未找到浏览器上下文");
  }
  return { browser, context };
}

async function openViaCdpSpawn({ loginUrl, cdpPort, userDataDir }) {
  const cdpBase = cdpHttpBase(cdpPort);

  if (await isCdpListening(cdpPort)) {
    console.log(`端口 ${cdpPort} 已有 CDP 服务，直接连接（未再启动 Edge）。`);
  } else {
    const edgeExe = resolveEdgeExecutable();
    if (!edgeExe) {
      throw new Error(
        "未找到 Edge（msedge.exe）。请安装 Microsoft Edge，或设置 DAYU_EDGE_EXE，或改用 DAYU_BROWSER_MODE=launch",
      );
    }
    const args = [
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${userDataDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      loginUrl,
    ];
    spawn(edgeExe, args, { detached: true, stdio: "ignore" }).unref();
    console.log(`已用系统 Edge 启动（端口 ${cdpPort}，profile: ${userDataDir}）`);
    await waitForCdpPort(cdpPort);
  }

  const { browser, context, page } = await connectOverCdpAndOpenPage(cdpBase, loginUrl);
  return { browser, context, page, closeBrowser: false };
}

async function openViaCdpUrlOnly(loginUrl) {
  const raw = process.env.DAYU_CDP_URL?.trim();
  const cdpBase = raw.replace(/\/$/, "");
  console.log("使用 DAYU_CDP_URL 连接已有浏览器:", cdpBase);
  const { browser, context, page } = await connectOverCdpAndOpenPage(cdpBase, loginUrl);
  return { browser, context, page, closeBrowser: false };
}

async function openViaPlaywrightLaunch(headless, loginUrl) {
  const channel = resolveBrowserChannel();
  const browser = await chromium.launch({
    headless,
    channel,
    args: ["--disable-blink-features=AutomationControlled"],
    ignoreDefaultArgs: ["--enable-automation"],
  });

  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    locale: "zh-CN",
  });

  await navigatorPatchInitScript(context);
  const page = await context.newPage();
  await page.goto(loginUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });

  if (channel) {
    console.log("已使用 Playwright launch + channel:", channel);
  } else {
    console.log("已使用 Playwright launch + 自带 Chromium");
  }

  return { browser, context, page, closeBrowser: true };
}

async function openSession({ headless, loginUrl, cdpPort, userDataDir }) {
  const mode = process.env.DAYU_BROWSER_MODE?.trim() || "cdp";

  if (process.env.DAYU_CDP_URL?.trim()) {
    return openViaCdpUrlOnly(loginUrl);
  }

  if (mode === "launch") {
    return openViaPlaywrightLaunch(headless, loginUrl);
  }

  if (mode === "cdp" && process.platform === "win32") {
    try {
      return await openViaCdpSpawn({ loginUrl, cdpPort, userDataDir });
    } catch (e) {
      console.warn("CDP 方式失败，回退到 Playwright launch:", e.message);
      return openViaPlaywrightLaunch(headless, loginUrl);
    }
  }

  if (mode === "cdp" && process.platform !== "win32") {
    console.warn(
      "当前非 Windows：请手动启动 Chrome/Edge 并加 --remote-debugging-port，然后设置 DAYU_CDP_URL=http://127.0.0.1:端口；或设置 DAYU_BROWSER_MODE=launch",
    );
    return openViaPlaywrightLaunch(headless, loginUrl);
  }

  return openViaPlaywrightLaunch(headless, loginUrl);
}

/**
 * 把 .env 中的账号标签规范化为大写+下划线，用来拼接 DAYU_<KEY>_USERNAME 等变量名。
 */
function labelToEnvKey(label) {
  return label.replace(/[^a-zA-Z0-9]/g, "_").toUpperCase();
}

/**
 * 解析账号列表：
 *   - 有 DAYU_ACCOUNTS：按逗号/空白切分标签，逐个读取 DAYU_<KEY>_USERNAME / _PASSWORD
 *   - 否则回退到 DAYU_USERNAME / DAYU_PASSWORD，作为单账号，标签固定为 "default"
 */
function parseAccounts() {
  const listRaw = process.env.DAYU_ACCOUNTS?.trim();
  if (listRaw) {
    const labels = listRaw.split(/[,\s]+/).filter(Boolean);
    if (labels.length === 0) {
      console.error("DAYU_ACCOUNTS 为空。请填写至少一个账号标签，如：DAYU_ACCOUNTS=main,backup");
      process.exit(1);
    }
    const seen = new Set();
    return labels.map((label, i) => {
      if (seen.has(label)) {
        console.error(`DAYU_ACCOUNTS 中存在重复标签：${label}`);
        process.exit(1);
      }
      seen.add(label);
      const key = labelToEnvKey(label);
      const username = process.env[`DAYU_${key}_USERNAME`]?.trim();
      const password = process.env[`DAYU_${key}_PASSWORD`]?.trim();
      if (!username || !password) {
        console.error(
          `账号「${label}」缺少凭据：请在 .env 中设置 DAYU_${key}_USERNAME 和 DAYU_${key}_PASSWORD`,
        );
        process.exit(1);
      }
      return { label, key, username, password, index: i };
    });
  }

  const u = process.env.DAYU_USERNAME?.trim();
  const p = process.env.DAYU_PASSWORD?.trim();
  if (!u || !p) {
    console.error(
      "缺少账号配置。请在 .env 中设置 DAYU_ACCOUNTS=标签1,标签2 + DAYU_<标签>_USERNAME/PASSWORD，\n" +
        "或单账号兼容写法 DAYU_USERNAME / DAYU_PASSWORD。详见 .env.example。",
    );
    process.exit(1);
  }
  return [{ label: "default", key: "DEFAULT", username: u, password: p, index: 0 }];
}

/**
 * 解析每个账号对应的输出文件路径：
 *   - 若 DAYU_COOKIE_OUT 存在，可用 {label} 占位符；
 *   - 单账号 default 场景默认写入 dayu-token.txt（兼容旧配置）；
 *   - 多账号场景默认写入 dayu-token-<label>.txt。
 */
function resolveOutPath(account, totalAccounts) {
  const tpl = process.env.DAYU_COOKIE_OUT?.trim();
  if (tpl) {
    const resolved = tpl.replace(/\{label\}/g, account.label);
    return path.resolve(root, resolved);
  }
  if (totalAccounts === 1 && account.label === "default") {
    return path.resolve(root, "dayu-token.txt");
  }
  return path.resolve(root, `dayu-token-${account.label}.txt`);
}

/**
 * 解析每个账号独立的 Edge 用户数据目录。
 *   - 若 DAYU_USER_DATA_DIR 存在，可用 {label} 占位符；若模板不含 {label}，多账号时自动追加 -<label>；
 *   - 默认：.dayu-edge-profile（单账号 default）或 .dayu-edge-profile-<label>（多账号）。
 */
function resolveUserDataDir(account, totalAccounts) {
  const tpl = process.env.DAYU_USER_DATA_DIR?.trim();
  if (tpl) {
    let resolved = tpl;
    if (resolved.includes("{label}")) {
      resolved = resolved.replace(/\{label\}/g, account.label);
    } else if (totalAccounts > 1) {
      resolved = `${resolved}-${account.label}`;
    }
    return path.resolve(root, resolved);
  }
  if (totalAccounts === 1 && account.label === "default") {
    return path.resolve(root, ".dayu-edge-profile");
  }
  return path.resolve(root, `.dayu-edge-profile-${account.label}`);
}

/**
 * 给每个账号分配独立的 CDP 端口：基础端口 + 账号索引。
 */
function resolveCdpPort(account) {
  const base = Number(process.env.DAYU_CDP_PORT?.trim() || "19333");
  return base + account.index;
}

function getCdpReconnectUrl(cdpPort) {
  const fromEnv = process.env.DAYU_CDP_URL?.trim();
  if (fromEnv) return fromEnv.replace(/\/$/, "");
  return cdpHttpBase(cdpPort);
}

async function runAccount(account, ctx) {
  const {
    loginUrl,
    tokenCookieName,
    outPath,
    userDataDir,
    cdpPort,
    headless,
    loginEntryManual,
    detachAfterFillEnv,
  } = ctx;

  let { browser, context, page, closeBrowser } = await openSession({
    headless,
    loginUrl,
    cdpPort,
    userDataDir,
  });

  const detachAfterFill = detachAfterFillEnv && !closeBrowser;

  try {
    const entry = page.getByText("登录").first();
    await entry.waitFor({ state: "visible", timeout: 20_000 });

    if (loginEntryManual) {
      console.log(
        `\n[${account.label}] 请在浏览器中手动点击「登录」打开弹窗（避免脚本点击时仍附着 CDP 导致卡顿），然后回到终端按 Enter…`,
      );
      await waitEnter(`[${account.label}] 已打开登录弹窗后按 Enter 继续（将自动填账号密码）… `);
    } else {
      await entry.click();
    }

    await new Promise((r) => setTimeout(r, 800));

    const userInput = page.locator(SELECTORS.username).first();
    await userInput.waitFor({ state: "visible", timeout: 20_000 });

    await checkAgreementIfNeeded(page);

    await userInput.fill(account.username);

    const passInput = page.locator(SELECTORS.password).first();
    await passInput.fill(account.password);

    console.log(`\n[${account.label}] 已在页面填写账号密码。`);

    if (detachAfterFill && !closeBrowser) {
      await browser.close();
      browser = null;
      console.log(
        `\n[${account.label}] 已断开 Playwright 调试连接（Edge 不会关闭）。请在浏览器中点击登录/提交，完成滑动验证码；`,
      );
      console.log("此时无 CDP 附着，一般可减轻验证码弹窗卡顿。\n");
      await waitEnter(`[${account.label}] 登录成功后按 Enter，将重新连接并导出 Cookie… `);

      const re = await connectCdpForStorageOnly(getCdpReconnectUrl(cdpPort));
      browser = re.browser;
      context = re.context;
    } else {
      console.log(
        `[${account.label}] 请在浏览器窗口内完成滑动验证码（如有），并确认已成功进入后台。\n`,
      );
      console.log(
        `[${account.label}] 完成后回到此终端按 Enter，将保存 ${tokenCookieName} 到: ${outPath}\n`,
      );
      await waitEnter(`[${account.label}] 登录完成后按 Enter 导出 Cookie… `);
    }

    const storage = await context.storageState();
    const tokenEntry = pickCookieByName(storage.cookies, tokenCookieName);
    if (!tokenEntry) {
      throw new Error(
        `[${account.label}] 未找到名为「${tokenCookieName}」的 Cookie（请确认已登录成功）。当前共有 ${storage.cookies?.length ?? 0} 条 Cookie。`,
      );
    }
    const line = `${tokenCookieName}=${tokenEntry.value}\n`;
    await fs.writeFile(outPath, line, "utf8");
    console.log(`[${account.label}] 已写入 ${outPath}（格式: ${tokenCookieName}=...）`);
    return outPath;
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
    if (!closeBrowser) {
      console.log(
        `\n[${account.label}] 已断开调试连接。该账号的 Edge 窗口仍保留，请自行关闭或继续使用。`,
      );
    }
  }
}

async function main() {
  const accounts = parseAccounts();
  const loginUrl = process.env.DAYU_LOGIN_URL?.trim() || "https://mpvideo.dayu.qq.com/";
  const tokenCookieName = process.env.DAYU_TOKEN_COOKIE_NAME?.trim() || "token";
  const headless = process.env.DAYU_HEADLESS === "1";
  const loginEntryManual = process.env.DAYU_LOGIN_ENTRY_MANUAL === "1";
  const detachAfterFillEnv = process.env.DAYU_DETACH_AFTER_FILL !== "0";

  if (accounts.length > 1 && process.env.DAYU_CDP_URL?.trim()) {
    console.warn(
      "检测到 DAYU_CDP_URL 已设置但配置了多账号；多个账号将共用同一个浏览器上下文，\n" +
        "这会导致 Cookie 互相覆盖。请取消 DAYU_CDP_URL，让脚本为每个账号各自启动独立 Edge。\n",
    );
  }

  console.log(
    `共 ${accounts.length} 个账号，将依次处理：${accounts.map((a) => `${a.label}(${a.username})`).join(", ")}\n`,
  );

  const results = [];
  for (const acc of accounts) {
    const outPath = resolveOutPath(acc, accounts.length);
    const userDataDir = resolveUserDataDir(acc, accounts.length);
    const cdpPort = resolveCdpPort(acc);

    console.log(`\n========== 账号 [${acc.label}] (${acc.username}) ==========`);
    console.log(`  用户数据目录：${userDataDir}`);
    console.log(`  CDP 端口：${cdpPort}`);
    console.log(`  输出文件：${outPath}`);

    try {
      const written = await runAccount(acc, {
        loginUrl,
        tokenCookieName,
        outPath,
        userDataDir,
        cdpPort,
        headless,
        loginEntryManual,
        detachAfterFillEnv,
      });
      results.push({ label: acc.label, username: acc.username, ok: true, outPath: written });
    } catch (e) {
      const msg = e?.message || String(e);
      console.error(`[${acc.label}] 处理失败：${msg}`);
      results.push({ label: acc.label, username: acc.username, ok: false, error: msg });
    }
  }

  console.log("\n========== 总结 ==========");
  for (const r of results) {
    if (r.ok) {
      console.log(`  [OK]   ${r.label} (${r.username}) → ${r.outPath}`);
    } else {
      console.log(`  [FAIL] ${r.label} (${r.username}) → ${r.error}`);
    }
  }

  if (results.some((r) => !r.ok)) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
