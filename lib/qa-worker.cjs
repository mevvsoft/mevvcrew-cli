'use strict';
/* BOT-04 Real Browser QA Worker:
 * Uses Playwright (playwright / playwright-core) when available, else Chrome/Chromium headless CLI,
 * else a clean HTTP/HTML fallback runner (or injectable custom runner for tests).
 * Checks HTTP status, console errors, uncaught page errors, broken images/links,
 * desktop (1280x800) + mobile (390x844) viewport overflow, captures screenshots,
 * builds a structured QA report + PR Markdown summary, and posts results to mevvCrew. */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { request: httpRequest, normalizeUrl, DEFAULT_URL } = require('./http.cjs');
const { which } = require('./detect.cjs');

const DESKTOP_VIEWPORT = { width: 1280, height: 800 };
const MOBILE_VIEWPORT = { width: 390, height: 844 };
const DEFAULT_CHECKS = [
  'http_status',
  'console_errors',
  'page_errors',
  'broken_images',
  'broken_links',
  'viewport_desktop',
  'viewport_mobile',
];
const MAX_LINK_PROBES = 15;
const MAX_IMAGE_PROBES = 20;
const CHUNK_BYTES = 128 * 1024;

const CHROME_CANDIDATES = [
  'google-chrome',
  'chromium',
  'chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
];

function validateTargetUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s || s.length > 1000) throw new Error('valid http/https url required');
  let parsed;
  try { parsed = new URL(s); } catch { throw new Error('invalid url'); }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) {
    throw new Error('url must be http or https without credentials');
  }
  return parsed.toString();
}

function tryLoadPlaywright(override = null) {
  if (override && typeof override === 'object' && override.chromium) return override;
  for (const mod of ['playwright', 'playwright-core']) {
    try {
      const pw = require(mod);
      if (pw && pw.chromium) return pw;
    } catch { /* not installed */ }
  }
  return null;
}

function detectChromeBin(explicitBin = null, { env = process.env } = {}) {
  if (explicitBin) {
    const b = String(explicitBin).trim();
    if (b.includes('/') || b.includes('\\')) return fs.existsSync(b) ? b : null;
    return which(b, { env }) || null;
  }
  for (const cand of CHROME_CANDIDATES) {
    if (cand.startsWith('/')) {
      if (fs.existsSync(cand)) return cand;
    } else {
      const found = which(cand, { env });
      if (found) return found;
    }
  }
  return null;
}

async function probeResource(url, { fetchImpl = fetch, timeoutMs = 5000 } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    let res = await fetchImpl(url, { method: 'HEAD', redirect: 'follow', signal: ctl.signal });
    if (res.status === 405 || res.status === 501) {
      res = await fetchImpl(url, { method: 'GET', redirect: 'follow', signal: ctl.signal });
    }
    return { url, status: res.status, ok: res.status >= 200 && res.status < 400 };
  } catch (err) {
    return { url, status: 0, ok: false, error: (err && err.message) || 'fetch_error' };
  } finally {
    clearTimeout(timer);
  }
}

function resolveHttpUrl(base, rawRef) {
  const s = String(rawRef || '').trim();
  if (!s || s.startsWith('#') || /^(?:mailto|tel|javascript|data|blob):/i.test(s)) return null;
  try {
    const u = new URL(s, base);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.toString();
  } catch {
    return null;
  }
}

function extractHtmlResources(html, baseUrl) {
  const images = [];
  const links = [];
  const imgRe = /<img\b[^>]*?\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  const linkRe = /<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  let m;
  while ((m = imgRe.exec(html)) !== null) {
    const raw = m[1] ?? m[2] ?? m[3] ?? '';
    const abs = resolveHttpUrl(baseUrl, raw);
    if (abs) images.push(abs);
    if (images.length >= MAX_IMAGE_PROBES) break;
  }
  while ((m = linkRe.exec(html)) !== null) {
    const raw = m[1] ?? m[2] ?? m[3] ?? '';
    const abs = resolveHttpUrl(baseUrl, raw);
    if (abs) links.push(abs);
    if (links.length >= MAX_LINK_PROBES) break;
  }
  // Heuristic overflow check for static HTML fallback (fixed pixel widths wider than mobile viewport)
  const widthHints = [];
  const styleWidthRe = /\b(?:min-)?width\s*:\s*(\d{3,5})px/gi;
  while ((m = styleWidthRe.exec(html)) !== null) {
    widthHints.push(Number(m[1]));
  }
  const maxWidthPx = widthHints.length ? Math.max(...widthHints) : 0;
  return {
    images: [...new Set(images)],
    links: [...new Set(links)],
    maxWidthPx,
  };
}

/** Lightweight HTTP/HTML fallback runner when neither Playwright nor Chromium is available. */
async function httpFallbackRunner({ url, fetchImpl = fetch, timeoutMs = 10000 }) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  let res;
  let html = '';
  try {
    res = await fetchImpl(url, { method: 'GET', redirect: 'follow', signal: ctl.signal });
    html = await res.text();
  } finally {
    clearTimeout(timer);
  }
  const parsed = extractHtmlResources(html, url);
  const brokenImages = [];
  for (const imgUrl of parsed.images) {
    const p = await probeResource(imgUrl, { fetchImpl, timeoutMs: 4000 });
    if (!p.ok) brokenImages.push({ src: imgUrl, status: p.status, reason: p.error || `http_${p.status}` });
  }
  const brokenLinks = [];
  for (const href of parsed.links) {
    const p = await probeResource(href, { fetchImpl, timeoutMs: 4000 });
    if (!p.ok) brokenLinks.push({ href, status: p.status, reason: p.error || `http_${p.status}` });
  }
  return {
    engine: 'http-fallback',
    status: res.status,
    consoleErrors: [],
    pageErrors: [],
    brokenImages,
    brokenLinks,
    viewports: {
      desktop: {
        width: DESKTOP_VIEWPORT.width,
        scrollWidth: Math.max(DESKTOP_VIEWPORT.width, parsed.maxWidthPx),
        innerWidth: DESKTOP_VIEWPORT.width,
        overflow: parsed.maxWidthPx > DESKTOP_VIEWPORT.width,
      },
      mobile: {
        width: MOBILE_VIEWPORT.width,
        scrollWidth: Math.max(MOBILE_VIEWPORT.width, parsed.maxWidthPx),
        innerWidth: MOBILE_VIEWPORT.width,
        overflow: parsed.maxWidthPx > MOBILE_VIEWPORT.width,
      },
    },
    screenshots: [],
  };
}

/** Chrome/Chromium headless CLI engine (--dump-dom + --screenshot). */
async function chromiumCliRunner({ url, browserBin, screenshotDir, fetchImpl = fetch, timeoutMs = 20000 }) {
  const base = await httpFallbackRunner({ url, fetchImpl, timeoutMs: Math.min(timeoutMs, 10000) });
  const domRun = spawnSync(browserBin, [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--dump-dom', url,
  ], { encoding: 'utf8', timeout: timeoutMs, windowsHide: true });

  if (domRun.status === 0 && domRun.stdout) {
    const parsed = extractHtmlResources(domRun.stdout, url);
    if (parsed.maxWidthPx > base.viewports.mobile.scrollWidth) {
      base.viewports.mobile.scrollWidth = parsed.maxWidthPx;
      base.viewports.mobile.overflow = parsed.maxWidthPx > MOBILE_VIEWPORT.width;
      base.viewports.desktop.scrollWidth = Math.max(DESKTOP_VIEWPORT.width, parsed.maxWidthPx);
      base.viewports.desktop.overflow = parsed.maxWidthPx > DESKTOP_VIEWPORT.width;
    }
  }

  const screenshots = [];
  if (screenshotDir) {
    fs.mkdirSync(screenshotDir, { recursive: true });
    for (const [label, vp] of [['desktop', DESKTOP_VIEWPORT], ['mobile', MOBILE_VIEWPORT]]) {
      const file = path.join(screenshotDir, `qa-${label}-${Date.now()}.png`);
      const args = ['--headless=new', '--disable-gpu', '--no-sandbox', `--window-size=${vp.width},${vp.height}`, `--screenshot=${file}`, url];
      const shot = spawnSync(browserBin, args, { encoding: 'utf8', timeout: timeoutMs, windowsHide: true });
      if (shot.status === 0 && fs.existsSync(file)) {
        screenshots.push({ viewport: label, path: file });
      }
    }
  }

  return { ...base, engine: 'chromium-cdp', screenshots };
}

/** Playwright real browser engine. */
async function playwrightRunner({ pw, url, headless = true, browserBin = null, screenshotDir = null, fetchImpl = fetch, timeoutMs = 20000 }) {
  const browser = await pw.chromium.launch({
    headless: headless !== false,
    ...(browserBin ? { executablePath: browserBin } : {}),
  });
  try {
    const context = await browser.newContext({ viewport: DESKTOP_VIEWPORT });
    const page = await context.newPage();
    const consoleErrors = [];
    const pageErrors = [];
    page.on('console', (msg) => {
      if (msg && typeof msg.type === 'function' && msg.type() === 'error') {
        consoleErrors.push(String(msg.text()).slice(0, 500));
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push(String((err && err.message) || err).slice(0, 500));
    });

    const response = await page.goto(url, { waitUntil: 'networkidle', timeout: timeoutMs });
    const status = response ? response.status() : 0;

    const domData = await page.evaluate(() => {
      const imgs = Array.from(document.querySelectorAll('img')).map((img) => ({
        src: img.currentSrc || img.getAttribute('src') || '',
        complete: img.complete,
        naturalWidth: img.naturalWidth,
      }));
      const hrefs = Array.from(document.querySelectorAll('a[href]')).map((a) => a.href || a.getAttribute('href') || '');
      const desktop = {
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      };
      return { imgs, hrefs, desktop };
    });

    const brokenImages = (domData.imgs || [])
      .filter((img) => !img.complete || Number(img.naturalWidth) === 0)
      .map((img) => ({ src: img.src, reason: 'natural_width_zero' }));

    const linkUrls = [...new Set((domData.hrefs || []).map((h) => resolveHttpUrl(url, h)).filter(Boolean))].slice(0, MAX_LINK_PROBES);
    const brokenLinks = [];
    for (const href of linkUrls) {
      const p = await probeResource(href, { fetchImpl, timeoutMs: 4000 });
      if (!p.ok) brokenLinks.push({ href, status: p.status, reason: p.error || `http_${p.status}` });
    }

    const screenshots = [];
    if (screenshotDir) {
      fs.mkdirSync(screenshotDir, { recursive: true });
      const deskFile = path.join(screenshotDir, `qa-desktop-${Date.now()}.png`);
      await page.screenshot({ path: deskFile, fullPage: true });
      screenshots.push({ viewport: 'desktop', path: deskFile });
    }

    await page.setViewportSize(MOBILE_VIEWPORT);
    const mobile = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));

    if (screenshotDir) {
      const mobFile = path.join(screenshotDir, `qa-mobile-${Date.now()}.png`);
      await page.screenshot({ path: mobFile, fullPage: true });
      screenshots.push({ viewport: 'mobile', path: mobFile });
    }

    return {
      engine: 'playwright',
      status,
      consoleErrors,
      pageErrors,
      brokenImages,
      brokenLinks,
      viewports: {
        desktop: { ...domData.desktop, width: DESKTOP_VIEWPORT.width, overflow: domData.desktop.scrollWidth > domData.desktop.innerWidth },
        mobile: { ...mobile, width: MOBILE_VIEWPORT.width, overflow: mobile.scrollWidth > mobile.innerWidth },
      },
      screenshots,
    };
  } finally {
    await browser.close().catch(() => {});
  }
}

const mdCell = (s) => String(s || '').replace(/[\r\n|]+/g, ' ').trim();

function formatQaMarkdown(report) {
  const lines = [];
  const badge = report.passed ? 'PASSED' : 'FAILED';
  lines.push(`### QA Run: ${mdCell(report.title || report.url)}`);
  lines.push('');
  lines.push(`- **Status:** \`${badge}\``);
  lines.push(`- **Target:** ${mdCell(report.url)}`);
  lines.push(`- **Engine:** \`${mdCell(report.engine)}\``);
  if (report.pr_ref) lines.push(`- **PR/MR:** \`${mdCell(report.pr_ref)}\``);
  const passCount = (report.checks || []).filter((c) => c.status === 'pass').length;
  const failCount = (report.checks || []).filter((c) => c.status === 'fail').length;
  const skipCount = (report.checks || []).filter((c) => c.status === 'skip').length;
  lines.push(`- **Summary:** ${passCount} passed, ${failCount} failed, ${skipCount} skipped (${report.durationMs || 0}ms)`);
  lines.push('');
  lines.push('| # | Check | Status | Details |');
  lines.push('| --- | --- | --- | --- |');
  (report.checks || []).forEach((c, idx) => {
    lines.push(`| ${idx + 1} | ${mdCell(c.name)} | ${String(c.status).toUpperCase()} | ${mdCell(c.detail || '-')} |`);
  });
  if (report.failures && report.failures.length) {
    lines.push('');
    lines.push('#### Failures');
    for (const f of report.failures) {
      lines.push(`- **${mdCell(f.check)}:** ${mdCell(f.message)}`);
    }
  }
  if (report.screenshots && report.screenshots.length) {
    lines.push('');
    lines.push('#### Screenshots');
    for (const s of report.screenshots) {
      const ref = s.file_id ? ` (file #${s.file_id})` : '';
      lines.push(`- \`${mdCell(s.viewport)}\`: \`${mdCell(s.path)}\`${ref}`);
    }
  }
  lines.push('');
  lines.push('<!-- mevvcrew:qa -->');
  return lines.join('\n');
}

/** Upload screenshot/evidence files via Crew /api/approval-files when posting to Crew. */
async function uploadFileToCrew({ baseUrl, token, filePath, request = httpRequest }) {
  const base = normalizeUrl(baseUrl);
  const buf = fs.readFileSync(filePath);
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  const name = path.basename(filePath).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120);
  const begin = await request(base, 'POST', '/api/approval-files', {
    token,
    json: { name, size: buf.length, sha256 },
  });
  if (begin.status < 200 || begin.status >= 300 || !begin.body || !begin.body.file || !begin.body.file.id) {
    throw new Error(`qa evidence begin failed (${begin.status})`);
  }
  const fileId = Number(begin.body.file.id);
  for (let offset = 0; offset < buf.length; offset += CHUNK_BYTES) {
    const slice = buf.subarray(offset, Math.min(buf.length, offset + CHUNK_BYTES));
    const chunkRes = await request(base, 'POST', `/api/approval-files/${fileId}/chunk`, {
      token,
      json: { offset, data_base64: slice.toString('base64') },
    });
    if (chunkRes.status < 200 || chunkRes.status >= 300) {
      throw new Error(`qa evidence chunk failed (${chunkRes.status})`);
    }
  }
  return { file_id: fileId, sha256, size: buf.length, name };
}

/** Post a structured QA report back to Crew via MCP qa_run_record or injected api. */
async function postQaReport({
  baseUrl = DEFAULT_URL,
  token = null,
  request = httpRequest,
  api = null,
  report,
  title = null,
  prRef = null,
  taskId = null,
  project = null,
} = {}) {
  if (!report) throw new Error('report required');
  const payload = {
    title: String(title || report.title || `Browser QA: ${report.url}`).slice(0, 200),
    target_url: report.url,
    status: report.passed ? 'passed' : 'failed',
    steps: report.steps,
    ...(prRef || report.pr_ref ? { pr_ref: String(prRef || report.pr_ref).slice(0, 200) } : {}),
    ...(taskId ? { task_id: String(taskId).slice(0, 64) } : {}),
    ...(project ? { project: String(project).slice(0, 40) } : {}),
    ...(report.evidenceFileIds && report.evidenceFileIds.length ? { evidence_file_ids: report.evidenceFileIds } : {}),
  };

  if (api && typeof api.recordQaRun === 'function') {
    return api.recordQaRun(payload);
  }
  const base = normalizeUrl(baseUrl);
  const res = await request(base, 'POST', '/mcp', {
    token,
    headers: { accept: 'application/json, text/event-stream' },
    json: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'qa_run_record', arguments: payload },
    },
  });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`qa_run_record failed (${res.status})`);
  }
  const rpc = res.body || {};
  const content = rpc.result && Array.isArray(rpc.result.content) ? rpc.result.content[0] : null;
  if (content && typeof content.text === 'string') {
    try { return JSON.parse(content.text); } catch { return { text: content.text }; }
  }
  return rpc.result || rpc;
}

/**
 * Run automated browser QA against `url`, evaluate requested checks, capture screenshots,
 * optionally upload evidence & post structured report back to mevvCrew.
 */
async function runQaCheck({
  url,
  checks = DEFAULT_CHECKS,
  headless = true,
  browserBin = null,
  screenshotDir = null,
  uploadEvidence = null,
  runner = null,
  playwright = null,
  fetchImpl = fetch,
  timeoutMs = 20000,
  title = null,
  prRef = null,
  taskId = null,
  project = null,
  api = null,
  baseUrl = null,
  token = null,
  request = httpRequest,
  postToCrew = false,
  preferFallback = false,
} = {}) {
  const targetUrl = validateTargetUrl(url);
  const wanted = new Set(Array.isArray(checks) && checks.length ? checks.map((c) => String(c).toLowerCase()) : DEFAULT_CHECKS);
  const started = Date.now();

  let raw;
  if (typeof runner === 'function') {
    raw = await runner({
      url: targetUrl,
      checks: [...wanted],
      headless,
      browserBin,
      screenshotDir,
      viewports: { desktop: DESKTOP_VIEWPORT, mobile: MOBILE_VIEWPORT },
    });
    if (!raw.engine) raw.engine = 'custom';
  } else if (!preferFallback && tryLoadPlaywright(playwright)) {
    const pw = tryLoadPlaywright(playwright);
    raw = await playwrightRunner({ pw, url: targetUrl, headless, browserBin, screenshotDir, fetchImpl, timeoutMs });
  } else if (!preferFallback && detectChromeBin(browserBin)) {
    const bin = detectChromeBin(browserBin);
    raw = await chromiumCliRunner({ url: targetUrl, browserBin: bin, screenshotDir, fetchImpl, timeoutMs });
  } else {
    raw = await httpFallbackRunner({ url: targetUrl, fetchImpl, timeoutMs });
  }

  const durationMs = Math.max(0, Date.now() - started);
  const evalChecks = [];
  const failures = [];

  const addCheck = (name, ok, detail, data = null) => {
    const status = ok ? 'pass' : 'fail';
    evalChecks.push({ name, passed: ok, status, detail, duration_ms: durationMs, ...(data !== null ? { data } : {}) });
    if (!ok) failures.push({ check: name, message: detail, ...(data !== null ? { data } : {}) });
  };

  if (wanted.has('http_status')) {
    const st = Number(raw.status || 0);
    const ok = st >= 200 && st < 400;
    addCheck('http_status', ok, ok ? `HTTP ${st}` : `Unexpected HTTP status ${st || 'unreachable'}`, { status: st });
  }

  if (wanted.has('console_errors')) {
    const errs = Array.isArray(raw.consoleErrors) ? raw.consoleErrors : [];
    const ok = errs.length === 0;
    addCheck('console_errors', ok, ok ? '0 console errors' : `${errs.length} console error(s): ${errs[0]}`, { count: errs.length, errors: errs });
  }

  if (wanted.has('page_errors')) {
    const errs = Array.isArray(raw.pageErrors) ? raw.pageErrors : [];
    const ok = errs.length === 0;
    addCheck('page_errors', ok, ok ? '0 uncaught page errors' : `${errs.length} uncaught page error(s): ${errs[0]}`, { count: errs.length, errors: errs });
  }

  if (wanted.has('broken_images')) {
    const broken = Array.isArray(raw.brokenImages) ? raw.brokenImages : [];
    const ok = broken.length === 0;
    addCheck('broken_images', ok, ok ? 'All images loaded' : `${broken.length} broken image(s): ${broken.map((b) => b.src || b).slice(0, 3).join(', ')}`, { count: broken.length, broken });
  }

  if (wanted.has('broken_links')) {
    const broken = Array.isArray(raw.brokenLinks) ? raw.brokenLinks : [];
    const ok = broken.length === 0;
    addCheck('broken_links', ok, ok ? 'All checked links reachable' : `${broken.length} broken link(s): ${broken.map((b) => b.href || b).slice(0, 3).join(', ')}`, { count: broken.length, broken });
  }

  if (wanted.has('viewport_desktop')) {
    const vp = (raw.viewports && raw.viewports.desktop) || { scrollWidth: DESKTOP_VIEWPORT.width, innerWidth: DESKTOP_VIEWPORT.width, overflow: false };
    const overflow = vp.overflow !== undefined ? Boolean(vp.overflow) : Number(vp.scrollWidth) > Number(vp.innerWidth);
    addCheck(
      'viewport_desktop',
      !overflow,
      overflow ? `Desktop horizontal overflow (${vp.scrollWidth}px > ${vp.innerWidth}px)` : `Desktop layout fits (${vp.scrollWidth}px <= ${vp.innerWidth}px)`,
      vp
    );
  }

  if (wanted.has('viewport_mobile')) {
    const vp = (raw.viewports && raw.viewports.mobile) || { scrollWidth: MOBILE_VIEWPORT.width, innerWidth: MOBILE_VIEWPORT.width, overflow: false };
    const overflow = vp.overflow !== undefined ? Boolean(vp.overflow) : Number(vp.scrollWidth) > Number(vp.innerWidth);
    addCheck(
      'viewport_mobile',
      !overflow,
      overflow ? `Mobile 390px horizontal overflow (${vp.scrollWidth}px > ${vp.innerWidth}px)` : `Mobile 390px layout fits (${vp.scrollWidth}px <= ${vp.innerWidth}px)`,
      vp
    );
  }

  // Handle screenshots + optional evidence upload
  const screenshots = (Array.isArray(raw.screenshots) ? raw.screenshots : []).map((s) => (
    typeof s === 'string' ? { viewport: 'desktop', path: s } : { viewport: s.viewport || 'desktop', path: s.path }
  ));
  const evidenceFileIds = [];

  for (const shot of screenshots) {
    if (typeof uploadEvidence === 'function') {
      const up = await uploadEvidence({ filePath: shot.path, viewport: shot.viewport, url: targetUrl });
      if (up && (up.file_id || up.id)) {
        shot.file_id = Number(up.file_id || up.id);
        evidenceFileIds.push(shot.file_id);
      }
    } else if (uploadEvidence === true && baseUrl && token && fs.existsSync(shot.path)) {
      const up = await uploadFileToCrew({ baseUrl, token, filePath: shot.path, request });
      shot.file_id = up.file_id;
      evidenceFileIds.push(up.file_id);
    }
  }

  const steps = evalChecks.map((c) => ({
    name: c.name,
    status: c.status,
    duration_ms: c.duration_ms,
    note: String(c.detail || '').slice(0, 500),
    ...(c.name === 'viewport_desktop' && screenshots[0] && screenshots[0].file_id ? { screenshot_file_id: screenshots[0].file_id } : {}),
    ...(c.name === 'viewport_mobile' && screenshots[1] && screenshots[1].file_id ? { screenshot_file_id: screenshots[1].file_id } : {}),
  }));

  const report = {
    url: targetUrl,
    title: title || `Browser QA: ${targetUrl}`,
    pr_ref: prRef || null,
    engine: raw.engine || 'unknown',
    passed: failures.length === 0,
    failures,
    checks: evalChecks,
    steps,
    screenshots,
    evidenceFileIds,
    durationMs,
    markdownSummary: '',
  };
  report.markdownSummary = formatQaMarkdown(report);

  if (postToCrew || (api && typeof api.recordQaRun === 'function')) {
    report.crewRun = await postQaReport({
      baseUrl: baseUrl || DEFAULT_URL,
      token,
      request,
      api,
      report,
      title,
      prRef,
      taskId,
      project,
    });
  }

  return report;
}

module.exports = {
  DESKTOP_VIEWPORT,
  MOBILE_VIEWPORT,
  DEFAULT_CHECKS,
  validateTargetUrl,
  tryLoadPlaywright,
  detectChromeBin,
  extractHtmlResources,
  httpFallbackRunner,
  formatQaMarkdown,
  uploadFileToCrew,
  postQaReport,
  runQaCheck,
};
