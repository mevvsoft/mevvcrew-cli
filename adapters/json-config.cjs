'use strict';
/* Shared shape of the JSON-file adapters (Gemini CLI, Antigravity CLI, Kimi Code and declarative adapters.json
 * entries): one key `mcpServers.mevvcrew` in a JSON file, optionally a shell wrapper that puts the token into
 * MEVVCREW_TOKEN for that one command. A key written by hand is never overwritten: the value is printed instead. */
const files = require('../lib/files.cjs');
const wrapper = require('../lib/wrapper.cjs');
const { which } = require('../lib/detect.cjs');

// spec: {id, bins, headless, file(ctx), pointer, value(ctx, agent), isOurs(v, ctx), wrap: bin|null, method}
function jsonAdapter(spec) {
  return {
    id: spec.id,
    bins: spec.bins,
    headless: !!spec.headless,
    declarative: !!spec.declarative,
    detect: (ctx) => spec.bins.some((b) => which(b, { env: ctx.env, platform: ctx.platform })),
    async install(ctx, agent) {
      const file = spec.file(ctx);
      const ptr = ctx.serverName && spec.pointer.at(-1) === 'mevvcrew' ? [...spec.pointer.slice(0, -1), ctx.serverName] : spec.pointer;
      const value = spec.value(ctx, agent);
      let existing;
      try { existing = files.getAt(files.readJson(file), ptr); } catch { return { skipped: ctx.m('json_unreadable', { file }) }; }
      if (existing !== undefined && !spec.isOurs(existing, ctx)) {
        return { skipped: ctx.m('json_exists', { file, key: ptr.join('.') }), print: JSON.stringify(value, null, 2) };
      }
      const records = [{ ...files.jsonSet(file, ptr, value), adapter: spec.id }];
      const out = { method: spec.method, records };
      if (spec.wrap) {
        const w = wrapper.install(ctx, spec.wrap, agent.name);
        records.push(...w.records);
        if (w.skipped.length) out.print = w.skipped.map((s) => `${s.file}:\n${s.text}`).join('\n\n');
      }
      return out;
    },
    async remove(ctx, record) {
      if (record.kind === 'block') return files.removeBlock(record);
      return files.jsonDelete(record, (v) => spec.isOurs(v, ctx));
    },
  };
}

module.exports = { jsonAdapter };
