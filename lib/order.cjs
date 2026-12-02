'use strict';
/* crew order (Ajan sırası, docs/design/agent-failover.md): the agent fallback order from the terminal.
 *   crew order list                    the order this computer's agents follow and who is available here
 *   crew order set <client[:account][@pct]>... [--mode ask|auto] | --suggested [--mode ...]   save your own order
 *   crew order off                     remove your own order (the Pano's, if any, applies again)
 *   crew order test [--text "<a CLI's output>"]   what the runner would do now; with --text, whether it is a limit
 * The agent token stays in the keychain; Crew saves the order of the agent's owner. */
const stateLib = require('./state.cjs');
const usage = require('./usage.cjs');
const failover = require('./failover.cjs');
const { which } = require('./detect.cjs');
const { request, normalizeUrl } = require('./http.cjs');

const SUBS = ['list', 'set', 'off', 'test'];

function connection(ctx) {
  const st = stateLib.load(ctx.home);
  if (!st || !st.connected) return null;
  const agent = ((st.agents || []).find((a) => a.tool !== 'pulse') || {}).name;
  return agent ? { st, agent } : null;
}

function rows(ctx, entries, limits) {
  const view = { lines: usage.readUsage({ home: ctx.home, env: ctx.env }), limits, now: Date.now() };
  const here = (e) => (failover.isEditor(e) ? !!failover.editorLaunch(e.client, '.', { which: (b) => which(b, { env: ctx.env }), exists: (f) => require('node:fs').existsSync(f) })
    : !!which(failover.CLIENTS[e.client].bin, { env: ctx.env }));
  return entries.map((e) => ({ e, s: failover.stateOf(e, view), here: here(e) }));
}
function line(ctx, i, { e, s, here }) {
  const { m } = ctx;
  const state = s.state === 'limited'
    ? (s.until ? m('order_limited_until', { at: failover.hhmm(s.until) }) : m('order_limited'))
    : m('order_available');
  const used = s.used_pct !== null ? ` · %${Math.round(s.used_pct)} ${s.window || ''}`.trimEnd() : '';
  const c = failover.ALL[e.client];
  const tested = c.measured ? m('order_tested', { version: c.measured }) : m(c.app ? 'order_by_docs' : 'order_untested');
  if (c.app) return `${String(i + 1).padStart(2)}. ${failover.label(e)} · ${m('order_manual')} · ${tested}${here ? '' : ' · ' + m('order_not_here')}`;
  return `${String(i + 1).padStart(2)}. ${failover.label(e)} · %${e.threshold} · ${state}${used} · ${tested}${here ? '' : ' · ' + m('order_not_here')}`;
}

async function command(ctx, pos, opts = {}) {
  const { m, out } = ctx;
  const sub = pos[1] || 'list';
  if (!SUBS.includes(sub)) { out(m('order_usage')); return 2; }
  if (sub === 'test' && opts.text !== undefined) {
    const lim = failover.limitOf(String(opts.text));
    out(lim ? m('order_text_limit', { reason: m('order_reason_' + lim.reason), at: lim.resets_at ? failover.hhmm(lim.resets_at) : '-' }) : m('order_text_none'));
    return 0;
  }
  const c = connection(ctx);
  if (!c) { out(m('not_connected')); return 1; }
  const token = await ctx.keychain.get(c.agent);
  if (!token) { out(m('no_token', { name: c.agent })); return 1; }
  const api = (method, p, json) => request(normalizeUrl(c.st.url), method, p, { json, token });
  const r = await api('GET', '/api/agent-order');
  if (r.status !== 200 || !r.body || !Array.isArray(r.body.suggested)) { out(m('order_old_crew', { status: r.status })); return 1; }
  const { order, suggested, limits = [] } = r.body;

  if (sub === 'set') {
    const mode = opts.mode === undefined ? (order ? order.mode : 'ask') : String(opts.mode);
    if (!failover.MODES.includes(mode)) { out(m('order_usage')); return 2; }
    const entries = opts.suggested ? suggested : pos.slice(2).map(failover.parseEntry);
    if (!entries.length || entries.some((e) => !e) || !failover.cleanEntries(entries)) { out(m('order_usage')); return 2; }
    const w = await api('PUT', '/api/agent-order', { mode, entries });
    if (w.status !== 200) { out(m('order_failed', { status: w.status, code: (w.body && w.body.error) || '-' })); return 1; }
    out(m('order_saved', { mode: m('order_mode_' + mode) }));
    rows(ctx, w.body.order.entries, limits).forEach((x, i) => out(line(ctx, i, x)));
    return 0;
  }
  if (sub === 'off') {
    const w = await api('DELETE', '/api/agent-order');
    if (w.status !== 200) { out(m('order_failed', { status: w.status, code: (w.body && w.body.error) || '-' })); return 1; }
    out(m('order_off'));
    return 0;
  }
  if (!order) {
    out(m('order_none'));
    rows(ctx, suggested, limits).forEach((x, i) => out(line(ctx, i, x)));
    out(m('order_confirm_hint'));
    return 0;
  }
  const list = rows(ctx, order.entries, limits);
  out(m(order.scope === 'pano' ? 'order_pano' : 'order_yours', { mode: m('order_mode_' + order.mode) }));
  list.forEach((x, i) => out(line(ctx, i, x)));
  if (sub === 'test') {
    const usable = list.filter((x) => x.here && !failover.isEditor(x.e));
    const first = usable[0];
    if (!first) { out(m('order_test_none_here')); return 0; }
    if (first.s.state !== 'limited') { out(m('order_test_start', { name: failover.label(first.e) })); return 0; }
    const next = list.filter((x) => x.here).find((x) => x !== first && x.s.state !== 'limited');
    if (!next) { out(m('order_test_all')); return 0; }
    if (failover.isEditor(next.e)) { out(m('order_test_open', { from: failover.label(first.e), to: failover.label(next.e) })); return 0; }
    out(m(order.mode === 'auto' ? 'order_test_switch' : 'order_test_ask', { from: failover.label(first.e), to: failover.label(next.e) }));
  }
  return 0;
}

module.exports = { command };
