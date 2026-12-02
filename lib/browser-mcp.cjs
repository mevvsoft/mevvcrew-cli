'use strict';
/* Crew-Gated Browser MCP Server (`crew browser-mcp`).
 * Zero-dependency JSON-RPC 2.0 MCP server over stdin/stdout (MCP 2024-11-05 / 2025-03-26).
 * Wraps a local Playwright/Chrome session (CDP or persistent profile at ~/.mevvcrew/browser-profile)
 * behind mevvCrew human-in-the-loop approvals for sensitive browser actions:
 *   - upload_files (crew_browser_upload_files): ALWAYS gated before setInputFiles
 *   - navigate_origin (crew_browser_navigate): gated on new origins unless allow_always cached or allowlisted
 *   - submit_action (crew_browser_click): gated when requires_approval=true or matching submit/publish/delete/pay/send heuristics
 *
 * Reuses structured.cjs (AllowAlwaysCache, waitForApproval, parseApprovalDecision) and
 * conversation-mirror.cjs (scrubSecrets). Driver and Crew API are injectable for unit testing. */
const crypto = require('node:crypto');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const structured = require('./structured.cjs');
const { scrubSecrets } = require('./conversation-mirror.cjs');
const { request: httpRequest, normalizeUrl, DEFAULT_URL } = require('./http.cjs');
const { which } = require('./detect.cjs');
const stateLib = require('./state.cjs');
const pm = require('./project-match.cjs');

const PKG_VERSION = (() => {
  try { return require('../package.json').version; } catch { return '0.0.0'; }
})();

const SUPPORTED_PROTOCOLS = ['2025-03-26', '2024-11-05'];
const DEFAULT_TIMEOUT_S = 300;
const MAX_COMMAND_LEN = structured.MAX_COMMAND_LEN || 400;
const DEFAULT_SNAPSHOT_MAX_CHARS = 12000;

const BROWSER_GATE_OPTIONS = [
  { id: 'allow', label: 'İzin ver (1 kez)', recommended: true },
  { id: 'allow_always', label: 'Bu sitede bu oturumda hep izin ver' },
  { id: 'deny', label: 'Reddet' },
];

const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  'google-chrome',
  'chromium',
  'chromium-browser',
];

const SENSITIVE_CLICK_RE = /(?:^|[\s[\]().:_"'/-])(submit|publish|delete|remove|destroy|pay|payment|purchase|buy|checkout|send|post|tweet|deploy|transfer|revoke|confirm|approve|upload|charge|yayınla|yayinla|gönder|gonder|sil|kaldır|kaldir|öde|ode|satın\s*al|satin\s*al|onayla)(?:$|[\s[\]().:_"'/-])/iu;

const TOOL_DEFINITIONS = [
  {
    name: 'crew_browser_navigate',
    description: 'Navigate the Crew-gated browser to an http/https URL. First visits to a new origin require mevvCrew approval unless allowlisted or approved for this session.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Target http:// or https:// URL to open.' },
        wait_until: {
          type: 'string',
          enum: ['load', 'domcontentloaded', 'networkidle', 'commit'],
          description: 'Playwright navigation wait condition (default: domcontentloaded).',
        },
      },
      required: ['url'],
      additionalProperties: false,
    },
  },
  {
    name: 'crew_browser_snapshot',
    description: 'Read-only snapshot of the current page: URL, title, trimmed visible text, and interactive elements with [ref] handles (buttons, links, inputs, file inputs).',
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'Optional CSS selector to scope text and elements.' },
        max_chars: { type: 'integer', minimum: 200, maximum: 50000, description: 'Maximum text characters to return (default: 12000).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'crew_browser_click',
    description: 'Click an element by CSS selector or snapshot ref (e.g. @e1). Submit/publish/delete/pay/send buttons or calls with requires_approval=true are gated via mevvCrew approval.',
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS/Playwright selector or snapshot ref (e.g. @e3).' },
        requires_approval: { type: 'boolean', description: 'Force a mevvCrew approval gate before clicking.' },
        description: { type: 'string', description: 'Optional human-readable description of the click action shown in the approval card.' },
      },
      required: ['selector'],
      additionalProperties: false,
    },
  },
  {
    name: 'crew_browser_fill',
    description: 'Fill a text input or textarea. Set secret=true for passwords/tokens so the value is masked from all outputs and error logs.',
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS/Playwright selector or snapshot ref (e.g. @e2).' },
        value: { type: 'string', description: 'Text value to fill into the input.' },
        secret: { type: 'boolean', description: 'When true, never echo the value in tool responses or error logs.' },
      },
      required: ['selector', 'value'],
      additionalProperties: false,
    },
  },
  {
    name: 'crew_browser_upload_files',
    description: 'Attach local files to a file input (<input type="file">). ALWAYS gated by mevvCrew approval showing target URL/origin, exact filenames, and sizes (unless allow_always cached for this origin).',
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS/Playwright selector or snapshot ref for the <input type="file"> element.' },
        files: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          description: 'Local filesystem paths of files to upload.',
        },
        description: { type: 'string', description: 'Optional human-readable context shown in the mevvCrew approval card.' },
      },
      required: ['selector', 'files'],
      additionalProperties: false,
    },
  },
  {
    name: 'crew_browser_screenshot',
    description: 'Capture a PNG screenshot of the current page, save it to disk, and return both file path metadata and an inline base64 image block.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Optional destination PNG file path. Defaults to ~/.mevvcrew/browser-screenshots/.' },
        full_page: { type: 'boolean', description: 'Capture the full scrollable page (default: false).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'crew_browser_status',
    description: 'Return current page URL/title, session allow_always approvals cache, Crew connection summary, and Playwright/Chrome availability.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
];

/* --- Formatting & validation helpers --- */

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '0 B';
  if (n < 1024) return `${Math.floor(n)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let val = n / 1024;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val >= 100 ? val.toFixed(0) : val >= 10 ? val.toFixed(1) : val.toFixed(2)} ${units[idx]}`;
}

function scrubAndTruncate(raw, maxLen = MAX_COMMAND_LEN) {
  if (raw === undefined || raw === null) return '';
  const cleaned = scrubSecrets(String(raw)).replace(/\u0000/g, '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  if (cleaned.length <= maxLen) return cleaned;
  return cleaned.slice(0, Math.max(1, maxLen - 1)).trimEnd() + '…';
}

function scrubMultiline(raw, maxLen = 8000) {
  if (raw === undefined || raw === null) return '';
  const cleaned = scrubSecrets(String(raw)).replace(/\u0000/g, '').trim();
  if (!cleaned) return '';
  if (cleaned.length <= maxLen) return cleaned;
  return cleaned.slice(0, Math.max(1, maxLen - 1)).trimEnd() + '…';
}

function redactLiteral(text, secretVal) {
  let s = scrubSecrets(String(text || ''));
  if (typeof secretVal === 'string' && secretVal.length >= 3) {
    s = s.split(secretVal).join('[REDACTED]');
  }
  return s;
}

function validateNavigationUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s || s.length > 2048) throw new Error('A valid http:// or https:// URL is required');
  let parsed;
  try { parsed = new URL(s); } catch { throw new Error(`Invalid URL: ${scrubAndTruncate(s, 120)}`); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol} (only http/https allowed)`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('URLs with embedded credentials are not allowed');
  }
  return { url: parsed.toString(), origin: parsed.origin, host: parsed.host };
}

function originOfUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return null;
  try {
    const parsed = new URL(s);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function parseAllowOrigins(raw) {
  const out = new Set();
  const s = String(raw || '').trim();
  if (!s) return out;
  for (const part of s.split(/[\s,]+/)) {
    const o = originOfUrl(part);
    if (o) out.add(o);
  }
  return out;
}

function validSlug(raw) {
  const slug = pm.slugOf(raw);
  return pm.SLUG_RE.test(slug) ? slug : null;
}

function findProjectFileUp(startDir, stopDir = null) {
  if (!startDir) return null;
  let dir = path.resolve(String(startDir));
  const stop = stopDir ? path.resolve(String(stopDir)) : null;
  const insideStop = stop ? !path.relative(stop, dir).startsWith('..') && !path.isAbsolute(path.relative(stop, dir)) : false;
  for (let i = 0; i < 40; i++) {
    try {
      const firstLine = fs.readFileSync(path.join(dir, '.crew', 'project'), 'utf8').split(/\r?\n/)[0];
      const slug = validSlug(firstLine);
      if (slug) return slug;
    } catch { /* continue walking */ }
    if (insideStop && dir === stop) break;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}

function detectProjectSlug({ explicitProject = null, cwd = process.cwd(), home = os.homedir(), env = process.env } = {}) {
  const cand = explicitProject || (env && env.CREW_PROJECT) || null;
  if (cand) {
    const slug = validSlug(cand);
    if (slug) return slug;
  }
  return findProjectFileUp(cwd, home);
}

function isSubmitOrSensitiveClick({ selector = '', description = '', elementInfo = null } = {}) {
  const info = elementInfo && typeof elementInfo === 'object' ? elementInfo : {};
  const elType = String(info.type || '').trim().toLowerCase();
  if (elType === 'submit') return true;
  const haystack = [
    info.text,
    info.ariaLabel,
    info.title,
    info.value,
    info.name,
    info.id,
    description,
    selector,
  ].filter((v) => typeof v === 'string' && v.trim()).join(' ');
  if (!haystack) return false;
  return SENSITIVE_CLICK_RE.test(haystack);
}

/* --- Playwright & Chrome detection --- */

function detectChromeExecutable({ explicit = null, env = process.env, exists = fs.existsSync } = {}) {
  const pref = explicit || (env && env.CREW_BROWSER_EXECUTABLE) || null;
  if (pref) {
    const s = String(pref).trim();
    if (s.includes('/') || s.includes('\\')) return exists(s) ? s : null;
    return which(s, { env }) || null;
  }
  for (const cand of CHROME_CANDIDATES) {
    if (cand.startsWith('/')) {
      if (exists(cand)) return cand;
    } else {
      const found = which(cand, { env });
      if (found) return found;
    }
  }
  return null;
}

function playwrightSearchPaths({ cwd = process.cwd(), home = os.homedir(), env = process.env } = {}) {
  const paths = [];
  const add = (p) => { if (p && !paths.includes(p)) paths.push(p); };
  if (env && env.NODE_PATH) {
    for (const seg of String(env.NODE_PATH).split(path.delimiter)) add(seg.trim());
  }
  add(path.join(cwd, 'node_modules'));
  add(path.join(home, '.mevvcrew', 'node_modules'));
  add(path.join(home, '.npm-global', 'lib', 'node_modules'));
  add('/opt/homebrew/lib/node_modules');
  add('/usr/local/lib/node_modules');
  return paths;
}

function detectPlaywright({ cwd = process.cwd(), home = os.homedir(), env = process.env, override = null } = {}) {
  if (override && typeof override === 'object' && override.chromium) {
    return { available: true, packageName: 'injected', resolvedPath: null, load: () => override };
  }
  const extraPaths = playwrightSearchPaths({ cwd, home, env });
  for (const pkg of ['playwright', 'playwright-core']) {
    try {
      const resolved = require.resolve(pkg);
      return { available: true, packageName: pkg, resolvedPath: resolved, load: () => require(resolved) };
    } catch { /* try extra paths */ }
    for (const base of extraPaths) {
      try {
        if (!fs.existsSync(base)) continue;
        const req = Module.createRequire(path.join(base, '_crew_resolver_.js'));
        const resolved = req.resolve(pkg);
        return { available: true, packageName: pkg, resolvedPath: resolved, load: () => req(resolved) };
      } catch { /* next */ }
    }
  }
  return { available: false, packageName: null, resolvedPath: null, load: () => null };
}

/* --- Default Playwright BrowserDriver --- */

function createPlaywrightDriver({
  home = os.homedir(),
  cwd = process.cwd(),
  env = process.env,
  cdpUrl = null,
  profileDir = null,
  executablePath = null,
  headless = false,
  playwrightOverride = null,
} = {}) {
  const effectiveCdp = cdpUrl || (env && env.CREW_BROWSER_CDP_URL) || null;
  const effectiveProfile = profileDir || (env && env.CREW_BROWSER_PROFILE_DIR) || path.join(home, '.mevvcrew', 'browser-profile');
  const effectiveHeadless = Boolean(headless || (env && env.CREW_BROWSER_HEADLESS === '1'));
  const chromePath = detectChromeExecutable({ explicit: executablePath, env });
  const pwInfo = detectPlaywright({ cwd, home, env, override: playwrightOverride });

  let browser = null;
  let context = null;
  let page = null;
  let mode = effectiveCdp ? 'cdp' : 'persistent-profile';
  let refSelectors = new Map();

  function resolveSelector(sel) {
    const s = String(sel || '').trim();
    if (!s) throw new Error('selector is required');
    if (s.startsWith('@') && refSelectors.has(s)) return refSelectors.get(s);
    return s;
  }

  async function ensureReady() {
    if (page && !page.isClosed()) return page;
    if (!pwInfo.available) {
      throw new Error(
        'Playwright is not installed. Install with `npm i -g playwright-core` (or `npm i playwright-core` in ~/.mevvcrew) and restart crew browser-mcp.'
      );
    }
    const pw = pwInfo.load();
    if (!pw || !pw.chromium) throw new Error('Loaded Playwright module does not expose chromium');

    if (effectiveCdp) {
      mode = 'cdp';
      browser = await pw.chromium.connectOverCDP(effectiveCdp);
      const contexts = browser.contexts();
      context = contexts[0] || await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const pages = context.pages();
      page = pages.find((p) => !p.isClosed()) || await context.newPage();
      return page;
    }

    mode = 'persistent-profile';
    fs.mkdirSync(effectiveProfile, { recursive: true, mode: 0o700 });
    const launchOpts = {
      headless: effectiveHeadless,
      viewport: { width: 1280, height: 800 },
    };
    if (chromePath) launchOpts.executablePath = chromePath;
    context = await pw.chromium.launchPersistentContext(effectiveProfile, launchOpts);
    const pages = context.pages();
    page = pages.find((p) => !p.isClosed()) || await context.newPage();
    return page;
  }

  async function currentMeta() {
    if (!page || page.isClosed()) return { url: '', title: '' };
    const url = page.url() || '';
    let title = '';
    try { title = await page.title(); } catch { title = ''; }
    return { url, title };
  }

  return {
    async getState() {
      const meta = await currentMeta();
      return {
        ready: Boolean(page && !page.isClosed()),
        url: meta.url,
        title: meta.title,
        mode,
        cdpUrl: effectiveCdp || null,
        profileDir: effectiveCdp ? null : effectiveProfile,
        playwrightAvailable: pwInfo.available,
        playwrightPackage: pwInfo.packageName,
        chromeAvailable: Boolean(chromePath),
        chromePath: chromePath || null,
      };
    },

    async navigate(url, { waitUntil = 'domcontentloaded' } = {}) {
      const p = await ensureReady();
      const resp = await p.goto(url, { waitUntil, timeout: 45000 });
      refSelectors = new Map();
      const meta = await currentMeta();
      return { url: meta.url || url, title: meta.title, status: resp ? resp.status() : null };
    },

    async snapshot({ selector = null, maxChars = DEFAULT_SNAPSHOT_MAX_CHARS } = {}) {
      const p = await ensureReady();
      const limit = Math.max(200, Math.min(50000, Number(maxChars) || DEFAULT_SNAPSHOT_MAX_CHARS));
      const data = await p.evaluate(({ scopeSelector, charLimit }) => {
        const root = scopeSelector ? document.querySelector(scopeSelector) : document.body;
        if (!root) return { error: `Selector not found: ${scopeSelector}`, text: '', elements: [] };
        const rawText = String(root.innerText || root.textContent || '').replace(/\n{3,}/g, '\n\n').trim();
        const text = rawText.length > charLimit ? rawText.slice(0, charLimit) + '…' : rawText;

        const cssPath = (el) => {
          if (el.id && /^[A-Za-z_][A-Za-z0-9_-]*$/.test(el.id)) return `#${el.id}`;
          const testId = el.getAttribute('data-testid');
          if (testId) return `[data-testid="${testId.replace(/"/g, '\\"')}"]`;
          const name = el.getAttribute('name');
          const tag = el.tagName.toLowerCase();
          if (name) return `${tag}[name="${name.replace(/"/g, '\\"')}"]`;
          const parts = [];
          let cur = el;
          while (cur && cur.nodeType === 1 && parts.length < 4) {
            const t = cur.tagName.toLowerCase();
            if (cur.id && /^[A-Za-z_][A-Za-z0-9_-]*$/.test(cur.id)) {
              parts.unshift(`#${cur.id}`);
              break;
            }
            const parent = cur.parentElement;
            if (!parent) { parts.unshift(t); break; }
            const sibs = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
            const idx = sibs.indexOf(cur) + 1;
            parts.unshift(sibs.length > 1 ? `${t}:nth-of-type(${idx})` : t);
            cur = parent;
          }
          return parts.join(' > ');
        };

        const nodes = root.querySelectorAll('a, button, input, textarea, select, [role="button"], [role="link"], [role="textbox"], [contenteditable="true"]');
        const elements = [];
        let idx = 0;
        for (const el of nodes) {
          if (elements.length >= 120) break;
          const tag = el.tagName.toLowerCase();
          const type = el.getAttribute('type') || (tag === 'button' ? 'button' : null);
          const style = window.getComputedStyle(el);
          // Keep hidden file inputs because modern apps hide <input type="file"> behind custom buttons.
          const isFileInput = tag === 'input' && String(type || '').toLowerCase() === 'file';
          if (!isFileInput && (style.display === 'none' || style.visibility === 'hidden')) continue;
          idx += 1;
          const ref = `@e${idx}`;
          const textVal = String(el.innerText || el.value || '').replace(/\s+/g, ' ').trim().slice(0, 120);
          elements.push({
            ref,
            tag,
            type: type || null,
            role: el.getAttribute('role') || null,
            text: textVal || null,
            name: el.getAttribute('name') || null,
            ariaLabel: el.getAttribute('aria-label') || null,
            placeholder: el.getAttribute('placeholder') || null,
            accept: isFileInput ? (el.getAttribute('accept') || null) : null,
            multiple: isFileInput ? Boolean(el.multiple) : undefined,
            disabled: Boolean(el.disabled),
            selector: cssPath(el),
          });
        }
        return { text, elements };
      }, { scopeSelector: selector || null, charLimit: limit });

      if (data && data.error) throw new Error(data.error);
      refSelectors = new Map();
      for (const el of (data && data.elements) || []) {
        if (el && el.ref && el.selector) refSelectors.set(el.ref, el.selector);
      }
      const meta = await currentMeta();
      return { url: meta.url, title: meta.title, text: data.text || '', elements: data.elements || [] };
    },

    async inspectElement(selector) {
      const p = await ensureReady();
      const resolved = resolveSelector(selector);
      try {
        const loc = p.locator(resolved).first();
        return await loc.evaluate((el) => ({
          tag: el.tagName ? el.tagName.toLowerCase() : '',
          type: el.getAttribute('type') || '',
          role: el.getAttribute('role') || '',
          text: String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 200),
          value: typeof el.value === 'string' ? el.value.slice(0, 120) : '',
          name: el.getAttribute('name') || '',
          id: el.id || '',
          ariaLabel: el.getAttribute('aria-label') || '',
          title: el.getAttribute('title') || '',
        }), { timeout: 5000 });
      } catch {
        return null;
      }
    },

    async click(selector) {
      const p = await ensureReady();
      const resolved = resolveSelector(selector);
      await p.locator(resolved).first().click({ timeout: 15000 });
      const meta = await currentMeta();
      return { url: meta.url, title: meta.title, selector: resolved };
    },

    async fill(selector, value) {
      const p = await ensureReady();
      const resolved = resolveSelector(selector);
      await p.locator(resolved).first().fill(String(value), { timeout: 15000 });
      const meta = await currentMeta();
      return { url: meta.url, title: meta.title, selector: resolved };
    },

    async uploadFiles(selector, filePaths) {
      const p = await ensureReady();
      const resolved = resolveSelector(selector);
      await p.locator(resolved).first().setInputFiles(filePaths, { timeout: 15000 });
      const meta = await currentMeta();
      return { url: meta.url, title: meta.title, selector: resolved, count: filePaths.length };
    },

    async screenshot({ destPath, fullPage = false } = {}) {
      const p = await ensureReady();
      const outPath = destPath
        ? path.resolve(String(destPath))
        : path.join(home, '.mevvcrew', 'browser-screenshots', `shot-${Date.now()}.png`);
      fs.mkdirSync(path.dirname(outPath), { recursive: true, mode: 0o700 });
      const buf = await p.screenshot({ path: outPath, fullPage: Boolean(fullPage), type: 'png' });
      const meta = await currentMeta();
      return {
        path: outPath,
        base64: buf.toString('base64'),
        bytes: buf.length,
        mimeType: 'image/png',
        url: meta.url,
        title: meta.title,
      };
    },

    async close() {
      try {
        if (browser) await browser.close();
        else if (context) await context.close();
      } catch { /* ignore shutdown errors */ }
      browser = null;
      context = null;
      page = null;
    },
  };
}

/* --- Crew Approval Gate --- */

async function createDefaultCrewApi({ home = os.homedir(), env = process.env, opts = {}, keychain = null } = {}) {
  const st = stateLib.selectPano(home, opts.pano || env.CREW_PANO || null);
  const rawBase = opts.server || opts.url || env.CREW_URL || (st && st.url) || DEFAULT_URL;
  let baseUrl = DEFAULT_URL;
  try { baseUrl = normalizeUrl(rawBase); } catch { baseUrl = DEFAULT_URL; }

  const agentName = opts.agent || env.CREW_AGENT || ((st && st.agents || []).find((a) => a && a.tool !== 'pulse') || {}).name || null;
  let token = env.CREW_TOKEN || env.MEVVCREW_TOKEN || null;
  if (!token && agentName && keychain) {
    token = await keychain.get(agentName).catch(() => null);
  }
  if (!token) {
    return { api: null, baseUrl, agentName, connected: false };
  }
  const api = async (method, reqPath, json, extraOpts = {}) => {
    try {
      const r = await httpRequest(baseUrl, method, reqPath, {
        json,
        token,
        timeoutMs: extraOpts.timeoutMs || 35000,
      });
      return { status: r.status, body: r.body };
    } catch {
      return null;
    }
  };
  return { api, baseUrl, agentName, connected: true };
}

async function gateBrowserAction({
  gateKind,
  tool,
  origin,
  url = '',
  subject,
  action,
  previewTitle,
  previewBody,
  commandSummary,
  files = null,
  project = null,
  timeoutS = DEFAULT_TIMEOUT_S,
  allowAlwaysCache = null,
  approvedEntries = null,
  allowOrigins = null,
  api = null,
  waitOpts = {},
}) {
  const safeOrigin = String(origin || 'unknown-origin').trim().slice(0, 200);

  if (gateKind === 'navigate_origin' && allowOrigins && allowOrigins.has(safeOrigin)) {
    return {
      allowed: true,
      cached: false,
      allowlisted: true,
      decision: 'allow',
      allowAlways: false,
      optionId: 'allowlist',
    };
  }

  if (allowAlwaysCache && allowAlwaysCache.has(safeOrigin, gateKind)) {
    return {
      allowed: true,
      cached: true,
      allowlisted: false,
      decision: 'allow',
      allowAlways: true,
      optionId: allowAlwaysCache.get(safeOrigin, gateKind) || 'allow_always',
    };
  }

  if (typeof api !== 'function') {
    return {
      allowed: false,
      cached: false,
      decision: 'deny',
      allowAlways: false,
      error: 'mevvCrew bağlantısı bulunamadı; onay kapısı kapalı (fail-closed). Önce `crew connect` çalıştırın.',
    };
  }

  const scrubbedSummary = scrubAndTruncate(commandSummary || previewTitle || action || tool, MAX_COMMAND_LEN);
  const meta = {
    kind: 'tool_permission',
    source: 'crew-browser-mcp',
    client: 'crew-browser-mcp',
    tool,
    gate: gateKind,
    origin: safeOrigin,
    command: scrubbedSummary,
    options: BROWSER_GATE_OPTIONS.map((o) => ({ ...o })),
  };
  if (project) meta.project = project;
  if (Array.isArray(files) && files.length) {
    meta.files = files.slice(0, 25).map((f) => ({
      name: String(f.name || '').slice(0, 180),
      sizeBytes: Number(f.sizeBytes || 0),
      sizeHuman: String(f.sizeHuman || '0 B'),
    }));
  }

  const payload = {
    subject: scrubAndTruncate(subject || `Tarayıcı onayı: ${tool}`, 200),
    action: scrubAndTruncate(action || scrubbedSummary, 300),
    scope: safeOrigin,
    external_ref: `brmcp:${crypto.randomBytes(12).toString('hex')}`,
    preview_title: scrubAndTruncate(previewTitle || scrubbedSummary, 300),
    preview_body: scrubMultiline(previewBody || scrubbedSummary, 8000),
    meta,
  };

  const created = await api('POST', '/api/approvals', payload);
  if (!created || created.status < 200 || created.status >= 300 || !created.body || !created.body.approval || !created.body.approval.id) {
    const statusInfo = created ? `HTTP ${created.status}` : 'network error';
    return {
      allowed: false,
      cached: false,
      decision: 'deny',
      allowAlways: false,
      error: `mevvCrew onay isteği oluşturulamadı (${statusInfo}).`,
    };
  }

  const approvalId = created.body.approval.id;
  const res = await structured.waitForApproval(api, approvalId, {
    timeoutS,
    waitS: waitOpts.waitS || 25,
    pollMs: waitOpts.pollMs || 1500,
    ...(waitOpts.sleep ? { sleep: waitOpts.sleep } : {}),
    ...(waitOpts.now ? { now: waitOpts.now } : {}),
  });

  if (res.timedOut) {
    await api('POST', `/api/approvals/${encodeURIComponent(String(approvalId))}/withdraw`, {}).catch(() => null);
    return {
      allowed: false,
      cached: false,
      timedOut: true,
      decision: 'deny',
      allowAlways: false,
      approvalId,
      error: `mevvCrew onayı ${timeoutS}s içinde yanıtlanmadı (zaman aşımı).`,
    };
  }

  if (res.decision === 'allow') {
    if (res.allowAlways && allowAlwaysCache) {
      allowAlwaysCache.add(safeOrigin, gateKind, res.optionId || 'allow_always');
      if (approvedEntries) {
        approvedEntries.set(`${safeOrigin}::${gateKind}`, {
          origin: safeOrigin,
          gate: gateKind,
          optionId: res.optionId || 'allow_always',
          approvedAt: new Date().toISOString(),
        });
      }
    }
    return {
      allowed: true,
      cached: false,
      decision: 'allow',
      allowAlways: Boolean(res.allowAlways),
      optionId: res.optionId || 'allow',
      approvalId,
    };
  }

  return {
    allowed: false,
    cached: false,
    decision: 'deny',
    allowAlways: false,
    optionId: res.optionId || 'deny',
    approvalId,
    error: res.message || 'mevvCrew üzerinden reddedildi.',
  };
}

/* --- MCP Server --- */

function jsonTextResult(obj, { isError = false, extraContent = [] } = {}) {
  return {
    content: [
      { type: 'text', text: JSON.stringify(obj, null, 2) },
      ...extraContent,
    ],
    ...(isError ? { isError: true } : {}),
  };
}

function createBrowserMcpServer({
  home = os.homedir(),
  cwd = process.cwd(),
  env = process.env,
  project = null,
  timeoutS = DEFAULT_TIMEOUT_S,
  cdpUrl = null,
  profileDir = null,
  executablePath = null,
  headless = false,
  allowOrigins = null,
  api = null,
  crewInfo = null,
  driverFactory = null,
  playwrightOverride = null,
  waitOpts = {},
} = {}) {
  const allowAlwaysCache = new structured.AllowAlwaysCache();
  const approvedEntries = new Map();
  const effectiveAllowOrigins = allowOrigins instanceof Set
    ? allowOrigins
    : parseAllowOrigins(allowOrigins !== null ? allowOrigins : (env && env.CREW_BROWSER_ALLOW_ORIGINS));
  const effectiveProject = detectProjectSlug({ explicitProject: project, cwd, home, env });
  const effectiveTimeoutS = Math.max(5, Math.min(600, Number(timeoutS) || DEFAULT_TIMEOUT_S));

  const driver = typeof driverFactory === 'function'
    ? driverFactory({ home, cwd, env, cdpUrl, profileDir, executablePath, headless })
    : createPlaywrightDriver({ home, cwd, env, cdpUrl, profileDir, executablePath, headless, playwrightOverride });

  async function currentOriginAndUrl() {
    const st = await driver.getState();
    const url = (st && st.url) || '';
    const origin = originOfUrl(url) || 'about:blank';
    return { url, origin, title: (st && st.title) || '' };
  }

  async function handleToolCall(name, args = {}) {
    const a = args && typeof args === 'object' ? args : {};

    if (name === 'crew_browser_status') {
      const st = await driver.getState();
      return jsonTextResult({
        server: 'crew-browser-mcp',
        version: PKG_VERSION,
        project: effectiveProject,
        timeoutS: effectiveTimeoutS,
        crewConnected: Boolean(api),
        crewServer: (crewInfo && crewInfo.baseUrl) || null,
        crewAgent: (crewInfo && crewInfo.agentName) || null,
        url: st.url || '',
        title: st.title || '',
        ready: Boolean(st.ready),
        mode: st.mode || 'unknown',
        cdpUrl: st.cdpUrl || null,
        profileDir: st.profileDir || null,
        playwrightAvailable: Boolean(st.playwrightAvailable),
        playwrightPackage: st.playwrightPackage || null,
        chromeAvailable: Boolean(st.chromeAvailable),
        chromePath: st.chromePath || null,
        allowOrigins: Array.from(effectiveAllowOrigins),
        approvedSessionRules: Array.from(approvedEntries.values()),
      });
    }

    if (name === 'crew_browser_navigate') {
      const { url, origin, host } = validateNavigationUrl(a.url);
      const waitUntil = ['load', 'domcontentloaded', 'networkidle', 'commit'].includes(a.wait_until)
        ? a.wait_until
        : 'domcontentloaded';

      const gate = await gateBrowserAction({
        gateKind: 'navigate_origin',
        tool: 'crew_browser_navigate',
        origin,
        url,
        subject: `Tarayıcı site açma: ${host}`,
        action: `Crew Browser · ${origin} adresine git`,
        previewTitle: `Site açma: ${origin}`,
        previewBody: `Origin: ${origin}\nURL: ${url}`,
        commandSummary: `navigate ${url}`,
        project: effectiveProject,
        timeoutS: effectiveTimeoutS,
        allowAlwaysCache,
        approvedEntries,
        allowOrigins: effectiveAllowOrigins,
        api,
        waitOpts,
      });

      if (!gate.allowed) {
        return jsonTextResult({
          ok: false,
          blocked: true,
          gate: 'navigate_origin',
          origin,
          url: scrubAndTruncate(url, 300),
          reason: gate.error || 'Denied from mevvCrew.',
          approvalId: gate.approvalId || null,
        }, { isError: true });
      }

      const nav = await driver.navigate(url, { waitUntil });
      return jsonTextResult({
        ok: true,
        url: nav.url,
        title: nav.title,
        status: nav.status ?? null,
        origin: originOfUrl(nav.url) || origin,
        gate: {
          kind: 'navigate_origin',
          cached: Boolean(gate.cached),
          allowlisted: Boolean(gate.allowlisted),
          allowAlways: Boolean(gate.allowAlways),
          approvalId: gate.approvalId || null,
        },
      });
    }

    if (name === 'crew_browser_snapshot') {
      const snap = await driver.snapshot({
        selector: typeof a.selector === 'string' && a.selector.trim() ? a.selector.trim() : null,
        maxChars: a.max_chars !== undefined ? Number(a.max_chars) : DEFAULT_SNAPSHOT_MAX_CHARS,
      });
      return jsonTextResult({
        ok: true,
        url: snap.url || '',
        title: snap.title || '',
        origin: originOfUrl(snap.url) || null,
        text: snap.text || '',
        elements: Array.isArray(snap.elements) ? snap.elements : [],
      });
    }

    if (name === 'crew_browser_click') {
      const selector = String(a.selector || '').trim();
      if (!selector) return jsonTextResult({ ok: false, error: 'selector is required' }, { isError: true });
      const description = typeof a.description === 'string' ? a.description.trim() : '';
      const elementInfo = typeof driver.inspectElement === 'function'
        ? await driver.inspectElement(selector).catch(() => null)
        : null;

      const needsGate = a.requires_approval === true || isSubmitOrSensitiveClick({ selector, description, elementInfo });
      let gateResult = null;
      if (needsGate) {
        const cur = await currentOriginAndUrl();
        const buttonLabel = (elementInfo && (elementInfo.text || elementInfo.ariaLabel || elementInfo.value))
          || description
          || selector;
        const host = cur.origin.replace(/^https?:\/\//, '');
        gateResult = await gateBrowserAction({
          gateKind: 'submit_action',
          tool: 'crew_browser_click',
          origin: cur.origin,
          url: cur.url,
          subject: `Tarayıcı işlem onayı: ${scrubAndTruncate(buttonLabel, 80)}`,
          action: `Crew Browser · ${host} üzerinde "${scrubAndTruncate(buttonLabel, 100)}" tıklaması`,
          previewTitle: `Tıklama: ${scrubAndTruncate(buttonLabel, 160)} (${cur.origin})`,
          previewBody: [
            `Buton / Öğe: ${buttonLabel}`,
            `Seçici: ${selector}`,
            `URL: ${cur.url || cur.origin}`,
            ...(description ? [`Açıklama: ${description}`] : []),
          ].join('\n'),
          commandSummary: `click "${buttonLabel}" on ${cur.url || cur.origin}`,
          project: effectiveProject,
          timeoutS: effectiveTimeoutS,
          allowAlwaysCache,
          approvedEntries,
          api,
          waitOpts,
        });

        if (!gateResult.allowed) {
          return jsonTextResult({
            ok: false,
            blocked: true,
            gate: 'submit_action',
            origin: cur.origin,
            selector,
            buttonText: buttonLabel,
            reason: gateResult.error || 'Denied from mevvCrew.',
            approvalId: gateResult.approvalId || null,
          }, { isError: true });
        }
      }

      const res = await driver.click(selector);
      return jsonTextResult({
        ok: true,
        selector: res.selector || selector,
        url: res.url || '',
        title: res.title || '',
        gated: needsGate,
        ...(gateResult ? {
          gate: {
            kind: 'submit_action',
            cached: Boolean(gateResult.cached),
            allowAlways: Boolean(gateResult.allowAlways),
            approvalId: gateResult.approvalId || null,
          },
        } : {}),
      });
    }

    if (name === 'crew_browser_fill') {
      const selector = String(a.selector || '').trim();
      if (!selector) return jsonTextResult({ ok: false, error: 'selector is required' }, { isError: true });
      if (a.value === undefined || a.value === null) {
        return jsonTextResult({ ok: false, error: 'value is required' }, { isError: true });
      }
      const value = String(a.value);
      const isSecret = a.secret === true;
      try {
        const res = await driver.fill(selector, value);
        return jsonTextResult({
          ok: true,
          selector: res.selector || selector,
          url: res.url || '',
          title: res.title || '',
          secret: isSecret,
          filledLength: isSecret ? undefined : value.length,
          masked: isSecret ? '[REDACTED]' : undefined,
        });
      } catch (err) {
        const safeMsg = isSecret
          ? redactLiteral(err && err.message ? err.message : 'fill failed', value)
          : scrubSecrets(err && err.message ? err.message : 'fill failed');
        return jsonTextResult({ ok: false, selector, secret: isSecret, error: safeMsg }, { isError: true });
      }
    }

    if (name === 'crew_browser_upload_files') {
      const selector = String(a.selector || '').trim();
      if (!selector) return jsonTextResult({ ok: false, error: 'selector is required' }, { isError: true });
      const rawFiles = Array.isArray(a.files) ? a.files : [];
      if (!rawFiles.length) return jsonTextResult({ ok: false, error: 'files must be a non-empty array of paths' }, { isError: true });

      const resolvedPaths = [];
      const fileSummaries = [];
      let totalBytes = 0;
      for (const rawPath of rawFiles) {
        const p = String(rawPath || '').trim();
        if (!p) return jsonTextResult({ ok: false, error: 'empty file path in files array' }, { isError: true });
        const abs = path.resolve(p.startsWith('~/') ? path.join(home, p.slice(2)) : p);
        let stat;
        try {
          stat = fs.statSync(abs);
        } catch {
          return jsonTextResult({ ok: false, error: `File not found: ${path.basename(abs)}` }, { isError: true });
        }
        if (!stat.isFile()) {
          return jsonTextResult({ ok: false, error: `Not a regular file: ${path.basename(abs)}` }, { isError: true });
        }
        resolvedPaths.push(abs);
        totalBytes += stat.size;
        fileSummaries.push({
          name: path.basename(abs),
          sizeBytes: stat.size,
          sizeHuman: formatBytes(stat.size),
        });
      }

      const cur = await currentOriginAndUrl();
      const description = typeof a.description === 'string' ? a.description.trim() : '';
      const host = cur.origin.replace(/^https?:\/\//, '');
      const filesListText = fileSummaries.map((f) => `- ${f.name} (${f.sizeHuman})`).join('\n');
      const shortNames = fileSummaries.slice(0, 3).map((f) => `${f.name} (${f.sizeHuman})`).join(', ')
        + (fileSummaries.length > 3 ? ` +${fileSummaries.length - 3} more` : '');

      const gate = await gateBrowserAction({
        gateKind: 'upload_files',
        tool: 'crew_browser_upload_files',
        origin: cur.origin,
        url: cur.url,
        subject: `Tarayıcı dosya yükleme: ${host} (${fileSummaries.length} dosya)`,
        action: `Crew Browser · ${host} sitesine ${fileSummaries.length} dosya yükle (${formatBytes(totalBytes)})`,
        previewTitle: `Dosya yükleme: ${cur.origin} · ${shortNames}`,
        previewBody: [
          `Origin: ${cur.origin}`,
          `URL: ${cur.url || cur.origin}`,
          `Seçici: ${selector}`,
          ...(description ? [`Açıklama: ${description}`] : []),
          `Dosyalar (${fileSummaries.length}, toplam ${formatBytes(totalBytes)}):`,
          filesListText,
        ].join('\n'),
        commandSummary: `upload ${shortNames} -> ${cur.url || cur.origin} (${selector})`,
        files: fileSummaries,
        project: effectiveProject,
        timeoutS: effectiveTimeoutS,
        allowAlwaysCache,
        approvedEntries,
        api,
        waitOpts,
      });

      if (!gate.allowed) {
        return jsonTextResult({
          ok: false,
          blocked: true,
          gate: 'upload_files',
          origin: cur.origin,
          url: cur.url,
          files: fileSummaries,
          reason: gate.error || 'Denied from mevvCrew.',
          approvalId: gate.approvalId || null,
        }, { isError: true });
      }

      const uploaded = await driver.uploadFiles(selector, resolvedPaths);
      return jsonTextResult({
        ok: true,
        selector: uploaded.selector || selector,
        origin: cur.origin,
        url: uploaded.url || cur.url,
        files: fileSummaries,
        totalBytes,
        totalHuman: formatBytes(totalBytes),
        gate: {
          kind: 'upload_files',
          cached: Boolean(gate.cached),
          allowAlways: Boolean(gate.allowAlways),
          approvalId: gate.approvalId || null,
        },
      });
    }

    if (name === 'crew_browser_screenshot') {
      const destPath = typeof a.path === 'string' && a.path.trim()
        ? (a.path.trim().startsWith('~/') ? path.join(home, a.path.trim().slice(2)) : a.path.trim())
        : null;
      const shot = await driver.screenshot({ destPath, fullPage: a.full_page === true });
      return jsonTextResult(
        {
          ok: true,
          path: shot.path,
          bytes: shot.bytes,
          mimeType: shot.mimeType || 'image/png',
          url: shot.url || '',
          title: shot.title || '',
        },
        {
          extraContent: shot.base64
            ? [{ type: 'image', data: shot.base64, mimeType: shot.mimeType || 'image/png' }]
            : [],
        }
      );
    }

    return null;
  }

  async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') {
      return { jsonrpc: '2.0', id: (msg && msg.id !== undefined) ? msg.id : null, error: { code: -32600, message: 'Invalid Request' } };
    }
    const method = String(msg.method || '');
    const isNotification = msg.id === undefined || msg.id === null;

    if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
      return null;
    }

    if (method === 'initialize') {
      const reqProto = msg.params && typeof msg.params.protocolVersion === 'string' ? msg.params.protocolVersion : null;
      const protocolVersion = reqProto && SUPPORTED_PROTOCOLS.includes(reqProto) ? reqProto : SUPPORTED_PROTOCOLS[0];
      return {
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: 'crew-browser-mcp',
            version: PKG_VERSION,
          },
        },
      };
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id: msg.id, result: {} };
    }

    if (method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          tools: TOOL_DEFINITIONS,
        },
      };
    }

    if (method === 'tools/call') {
      const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
      const toolName = String(params.name || '');
      const toolArgs = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      if (!TOOL_DEFINITIONS.some((t) => t.name === toolName)) {
        return {
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32602, message: `Unknown tool: ${toolName}` },
        };
      }
      try {
        const result = await handleToolCall(toolName, toolArgs);
        return { jsonrpc: '2.0', id: msg.id, result };
      } catch (err) {
        const safeErr = scrubSecrets(err && err.message ? err.message : String(err));
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: jsonTextResult({ ok: false, error: safeErr }, { isError: true }),
        };
      }
    }

    if (isNotification) return null;
    return {
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  }

  function serveStdio({ input = process.stdin, output = process.stdout } = {}) {
    let chain = Promise.resolve();
    const write = (obj) => {
      if (obj) output.write(JSON.stringify(obj) + '\n');
    };

    const rl = readline.createInterface({ input, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      chain = chain.then(async () => {
        let msg;
        try {
          msg = JSON.parse(trimmed);
        } catch {
          write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
          return;
        }
        const reply = await handleMessage(msg);
        if (reply) write(reply);
      });
    });

    return new Promise((resolve) => {
      rl.on('close', () => {
        chain.then(() => driver.close()).then(resolve, resolve);
      });
    });
  }

  return {
    TOOL_DEFINITIONS,
    allowAlwaysCache,
    approvedEntries,
    driver,
    handleMessage,
    handleToolCall,
    serveStdio,
    close: () => driver.close(),
  };
}

async function runStdioServer(ctx, { input = process.stdin, output = process.stdout } = {}) {
  const opts = (ctx && ctx.opts) || {};
  const home = (ctx && ctx.home) || os.homedir();
  const env = (ctx && ctx.env) || process.env;
  const crew = await createDefaultCrewApi({ home, env, opts, keychain: ctx && ctx.keychain });
  const server = createBrowserMcpServer({
    home,
    cwd: process.cwd(),
    env,
    project: opts.project || null,
    timeoutS: opts.timeout ? Number(opts.timeout) : DEFAULT_TIMEOUT_S,
    cdpUrl: opts['cdp-url'] || null,
    profileDir: opts['profile-dir'] || null,
    executablePath: opts.browser || null,
    headless: Boolean(opts.headless),
    api: crew.api,
    crewInfo: crew,
  });

  const onSig = () => {
    server.close().finally(() => process.exit(0));
  };
  process.once('SIGINT', onSig);
  process.once('SIGTERM', onSig);
  await server.serveStdio({ input, output });
  return 0;
}

module.exports = {
  SUPPORTED_PROTOCOLS,
  DEFAULT_TIMEOUT_S,
  BROWSER_GATE_OPTIONS,
  TOOL_DEFINITIONS,
  formatBytes,
  validateNavigationUrl,
  originOfUrl,
  parseAllowOrigins,
  findProjectFileUp,
  detectProjectSlug,
  isSubmitOrSensitiveClick,
  detectChromeExecutable,
  detectPlaywright,
  createPlaywrightDriver,
  createDefaultCrewApi,
  gateBrowserAction,
  createBrowserMcpServer,
  runStdioServer,
};
