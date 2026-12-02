'use strict';
/* Model providers for the agent CLIs (Gemini, Kimi, Z.ai, DeepSeek, Mistral, Qwen, MiniMax, OpenRouter, xAI).
 * Z.ai GLM, DeepSeek, Moonshot Kimi, Alibaba Qwen, MiniMax, OpenRouter, Mistral, Gemini and xAI are models, not CLIs:
 * `crew launch <cli> --provider <id> [--model <name>]` starts a CLI on one of them.
 * Every endpoint, variable and model name below is from the provider's own documentation or the CLI's (read
 * 20-21.11.2026, xAI 23.11.2026; URLs in DOCS). Only the documented hosts are used; nothing else is reached.
 * The key: the provider's own variable when it is already in this shell's environment, else the OS keychain item
 * service "mevvcrew-provider", account "<id>" (`crew provider key <id>` stores it from a hidden prompt), else the CLI's
 * own login (OpenCode's /connect, Crush's, Kimi's ...): then crew only picks the model. The key goes into the started
 * CLI's environment and nowhere else: never an argument, a file, a log line or Crew. */
const { spawn } = require('node:child_process');

// anthropic: Claude Code's ANTHROPIC_BASE_URL. openai: the OpenAI-compatible base. claude: the variables the provider
// documents for Claude Code (token: which variable carries the key). oc / crush: the CLI's built-in provider id and the
// variable it reads. aider: a litellm model name or 'openai' (OpenAI-compatible through OPENAI_API_BASE).
const PROVIDERS = {
  zai: {
    name: 'Z.ai (GLM)', key: null,
    anthropic: 'https://api.z.ai/api/anthropic', openai: 'https://api.z.ai/api/paas/v4/', responses: 'https://api.z.ai/api/v1', model: 'glm-5.3',
    claude: { token: 'ANTHROPIC_AUTH_TOKEN', opus: 'glm-5.3[1m]', sonnet: 'glm-5.3[1m]', haiku: 'glm-5.3-flash[1m]', extra: { API_TIMEOUT_MS: '3000000', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' } },
    oc: ['zai', 'ZHIPU_API_KEY'], crush: ['zai', 'ZAI_API_KEY'],
    docs: ['https://docs.z.ai/devpack/tool/claude', 'https://docs.z.ai/guides/overview/quick-start'],
  },
  'zai-coding': {
    name: 'Z.ai GLM Coding Plan', key: null,
    anthropic: 'https://api.z.ai/api/anthropic', openai: 'https://api.z.ai/api/coding/paas/v4', model: 'glm-5.3',
    claude: { token: 'ANTHROPIC_AUTH_TOKEN', opus: 'glm-5.3[1m]', sonnet: 'glm-5.3[1m]', haiku: 'glm-5.3-flash[1m]', extra: { API_TIMEOUT_MS: '3000000', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' } },
    oc: ['zai-coding-plan', 'ZHIPU_API_KEY'], crush: ['zai', 'ZAI_API_KEY'],
    docs: ['https://docs.z.ai/devpack/quick-start', 'https://docs.z.ai/devpack/tool/opencode', 'https://docs.z.ai/devpack/tool/crush'],
  },
  deepseek: {
    name: 'DeepSeek', key: 'DEEPSEEK_API_KEY',
    anthropic: 'https://api.deepseek.com/anthropic', openai: 'https://api.deepseek.com', responses: 'https://api.deepseek.com/', model: 'deepseek-flash',
    claude: { token: 'ANTHROPIC_AUTH_TOKEN', model: 'deepseek-flash[1m]', opus: 'deepseek-flash[1m]', sonnet: 'deepseek-flash[1m]', haiku: 'deepseek-flash', subagent: 'deepseek-flash' },
    oc: ['deepseek', 'DEEPSEEK_API_KEY'], crush: ['deepseek', 'DEEPSEEK_API_KEY'],
    docs: ['https://api-docs.deepseek.com/quick_start/agent_integrations/claude_code', 'https://api-docs.deepseek.com/'],
  },
  moonshot: {
    name: 'Moonshot Kimi', key: 'MOONSHOT_API_KEY',
    anthropic: 'https://api.moonshot.ai/anthropic', openai: 'https://api.moonshot.ai/v1', responses: 'https://api.moonshot.ai/v1', model: 'kimi-k3.1-pro',
    claude: { token: 'ANTHROPIC_AUTH_TOKEN', model: 'kimi-k3[1m]', opus: 'kimi-k3[1m]', sonnet: 'kimi-k3[1m]', haiku: 'kimi-k3[1m]', subagent: 'kimi-k3[1m]', unset: ['ANTHROPIC_API_KEY'] },
    oc: ['moonshotai', 'MOONSHOT_API_KEY'], crush: ['moonshot', 'MOONSHOT_API_KEY'],
    docs: ['https://platform.kimi.ai/docs/guide/claude-code-kimi', 'https://platform.kimi.ai/docs/guide/agent-support'],
  },
  'kimi-code': {
    name: 'Kimi Code plan', key: null,
    anthropic: 'https://api.kimi.ai/coding/', openai: 'https://api.kimi.ai/coding/v1', model: 'k3.1-pro',
    claude: { token: 'ANTHROPIC_API_KEY', model: 'k3.1-pro', opus: 'k3.1-pro', sonnet: 'k3.1-pro', haiku: 'k3.1-pro', subagent: 'k3.1-pro' },
    oc: ['kimi-code-plan-global', 'KIMI_API_KEY'],
    docs: ['https://www.kimi.com/code/docs/en/third-party-tools/claude-code.html', 'https://www.kimi.com/code/docs/en/third-party-tools/opencode.html'],
  },
  qwen: {
    name: 'Alibaba Qwen (Model Studio)', key: 'DASHSCOPE_API_KEY',
    anthropic: 'https://dashscope-intl.aliyuncs.com/apps/anthropic', openai: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', model: 'qwen3.7-max',
    claude: { token: 'ANTHROPIC_AUTH_TOKEN', model: 'qwen3.7-max', opus: 'qwen3.7-max', sonnet: 'qwen3.7-max', haiku: 'qwen3.6-flash' },
    oc: ['alibaba', 'DASHSCOPE_API_KEY'],
    docs: ['https://www.alibabacloud.com/help/en/model-studio/claude-code', 'https://www.alibabacloud.com/help/en/model-studio/compatibility-of-openai-with-dashscope'],
  },
  'qwen-coding': {
    name: 'Alibaba Coding Plan', key: null,
    anthropic: 'https://coding-intl.dashscope.aliyuncs.com/apps/anthropic', openai: 'https://coding-intl.dashscope.aliyuncs.com/v1', model: 'qwen3.7-plus',
    claude: { token: 'ANTHROPIC_AUTH_TOKEN', model: 'qwen3.7-plus', opus: 'qwen3.7-plus', sonnet: 'qwen3.7-plus', haiku: 'qwen3.7-plus', subagent: 'qwen3.7-plus' },
    oc: ['alibaba-coding-plan', 'ALIBABA_CODING_PLAN_API_KEY'],
    docs: ['https://www.alibabacloud.com/help/en/model-studio/coding-plan', 'https://www.alibabacloud.com/help/en/model-studio/qwen-code'],
  },
  minimax: {
    name: 'MiniMax', key: null,
    anthropic: 'https://api.minimax.io/anthropic', openai: 'https://api.minimax.io/v1', responses: 'https://api.minimax.io/v1', model: 'MiniMax-M3.1-Flash',
    claude: { token: 'ANTHROPIC_AUTH_TOKEN', model: 'MiniMax-M3.1-Flash[1m]', opus: 'MiniMax-M3.1-Flash[1m]', sonnet: 'MiniMax-M3.1-Flash[1m]', haiku: 'MiniMax-M3.1-Flash[1m]' },
    oc: ['minimax', 'MINIMAX_API_KEY'], crush: ['minimax', 'MINIMAX_API_KEY'],
    docs: ['https://platform.minimax.io/docs/m-plan/claude-code', 'https://platform.minimax.io/docs/api-reference/text-openai-api'],
  },
  openrouter: {
    name: 'OpenRouter', key: 'OPENROUTER_API_KEY',
    anthropic: 'https://openrouter.ai/api', openai: 'https://openrouter.ai/api/v1', responses: 'https://openrouter.ai/api/v1', model: null,
    claude: { token: 'ANTHROPIC_AUTH_TOKEN', empty: ['ANTHROPIC_API_KEY'] },
    oc: ['openrouter', 'OPENROUTER_API_KEY'], crush: ['openrouter', 'OPENROUTER_API_KEY'], aider: 'openrouter/',
    docs: ['https://openrouter.ai/docs/guides/guides/claude-code-integration', 'https://openrouter.ai/docs/quickstart'],
  },
  mistral: {
    name: 'Mistral', key: 'MISTRAL_API_KEY',
    anthropic: null, openai: 'https://api.mistral.ai/v1', model: 'mistral-medium-latest',
    oc: ['mistral', 'MISTRAL_API_KEY'], vibe: true,
    docs: ['https://docs.mistral.ai/api', 'https://docs.mistral.ai/vibe/code/cli/api-keys-profiles'],
  },
  // xAI API (docs.x.ai/developers/quickstart, read 23.11.2026): OpenAI-compatible base https://api.x.ai/v1, key
  // XAI_API_KEY from console.x.ai (prepaid credits). No Anthropic-compatible endpoint is documented. Grok 4.7 is the
  // model the docs name for code (docs.x.ai/developers/models). OpenCode's catalogue (models.dev) and Crush's provider
  // list name it 'xai' with XAI_API_KEY (read from both installs 23.11.2026); Aider: litellm 'xai/'.
  xai: {
    name: 'xAI (Grok API)', key: 'XAI_API_KEY',
    anthropic: null, openai: 'https://api.x.ai/v1', responses: 'https://api.x.ai/v1', model: 'grok-4.7',
    oc: ['xai', 'XAI_API_KEY'], crush: ['xai', 'XAI_API_KEY'], aider: 'xai/', grok: true,
    docs: ['https://docs.x.ai/developers/quickstart', 'https://docs.x.ai/developers/models', 'https://docs.x.ai/build/enterprise#authentication'],
  },
  gemini: {
    name: 'Google Gemini', key: 'GEMINI_API_KEY',
    anthropic: null, openai: 'https://generativelanguage.googleapis.com/v1beta/openai/', model: null,
    oc: ['google', 'GEMINI_API_KEY'], crush: ['gemini', 'GEMINI_API_KEY'], aider: 'gemini/', gemini: true,
    docs: ['https://aistudio.google.com/docs/openai', 'https://geminicli.com/docs/get-started/authentication/'],
  },
};
const DOCS_CLI = {
  claude: 'https://code.claude.com/docs/en/llm-gateway',
  opencode: 'https://opencode.ai/docs/providers/',
  crush: 'https://github.com/charmbracelet/crush',
  aider: 'https://aider.chat/docs/llms/openai-compat.html',
  qwen: 'https://qwenlm.github.io/qwen-code-docs/en/users/configuration/auth/',
  kimi: 'https://www.kimi.com/code/docs/en/kimi-code-cli/configuration/env-vars.html',
  vibe: 'https://docs.mistral.ai/vibe/code/cli/configuration',
  gemini: 'https://geminicli.com/docs/get-started/authentication/',
  grok: 'https://docs.x.ai/build/enterprise#authentication',
};
const SERVICE = 'mevvcrew-provider';
const KEY_RE = /^[A-Za-z0-9._~+/=:-]{16,512}$/;
const ids = () => Object.keys(PROVIDERS);

/** plan(cli, id, {model, key}) -> {env, args, unset, note} for starting `cli` on provider `id`, or {error: code}.
 *  key: the provider key or null (the CLI's own login is used then; only where the CLI has one). */
function plan(cli, id, { model, key = null } = {}) {
  const p = PROVIDERS[id];
  if (!p) return { error: 'unknown_provider' };
  const pick = model || p.model;
  const env = {};
  const args = [];
  const unset = [];
  if (cli === 'claude') {
    if (!p.anthropic || !p.claude) return { error: 'no_anthropic' };
    if (!key) return { error: 'no_key' };
    env.ANTHROPIC_BASE_URL = p.anthropic;
    env[p.claude.token] = key;
    for (const v of p.claude.empty || []) env[v] = '';
    unset.push(...(p.claude.unset || []), ...(p.claude.token === 'ANTHROPIC_AUTH_TOKEN' && !(p.claude.empty || []).includes('ANTHROPIC_API_KEY') ? ['ANTHROPIC_API_KEY'] : []));
    const c = p.claude;
    if (model) { env.ANTHROPIC_MODEL = model; for (const k of ['OPUS', 'SONNET', 'HAIKU']) env[`ANTHROPIC_DEFAULT_${k}_MODEL`] = model; }
    else {
      if (c.model) env.ANTHROPIC_MODEL = c.model;
      if (c.opus) env.ANTHROPIC_DEFAULT_OPUS_MODEL = c.opus;
      if (c.sonnet) env.ANTHROPIC_DEFAULT_SONNET_MODEL = c.sonnet;
      if (c.haiku) env.ANTHROPIC_DEFAULT_HAIKU_MODEL = c.haiku;
      if (c.subagent) env.CLAUDE_CODE_SUBAGENT_MODEL = c.subagent;
    }
    Object.assign(env, c.extra || {});
    return { env, args, unset };
  }
  if (cli === 'opencode') {
    if (!p.oc) return { error: 'no_builtin' };
    if (key) env[p.oc[1]] = key;
    if (pick) args.push('--model', `${p.oc[0]}/${pick}`);
    return { env, args, unset, note: key ? null : 'cli_login' };
  }
  if (cli === 'crush') {
    if (!p.crush) return { error: 'no_builtin' };
    if (!key) return { error: 'no_key' };
    env[p.crush[1]] = key;
    return { env, args, unset, note: 'crush_model' };
  }
  if (cli === 'aider') {
    if (!key) return { error: 'no_key' };
    if (p.aider) {
      if (!model) return { error: 'model_needed' };
      env[p.key] = key;
      args.push('--model', p.aider + model);
      return { env, args, unset };
    }
    if (!p.openai || !pick) return { error: 'model_needed' };
    Object.assign(env, { OPENAI_API_BASE: p.openai, OPENAI_API_KEY: key });
    args.push('--model', `openai/${pick}`);
    return { env, args, unset };
  }
  if (cli === 'qwen') {
    if (!p.openai) return { error: 'no_openai' };
    if (!key) return { error: 'no_key' };
    if (!pick) return { error: 'model_needed' };
    Object.assign(env, { OPENAI_API_KEY: key, OPENAI_BASE_URL: p.openai, OPENAI_MODEL: pick });
    args.push('--auth-type', 'openai');
    return { env, args, unset };
  }
  if (cli === 'kimi') {
    if (!key) return { error: 'no_key' };
    if (!pick) return { error: 'model_needed' };
    const anth = !!p.anthropic;
    Object.assign(env, { KIMI_MODEL_NAME: pick, KIMI_MODEL_API_KEY: key, KIMI_MODEL_PROVIDER_TYPE: anth ? 'anthropic' : 'openai', KIMI_MODEL_BASE_URL: anth ? p.anthropic : p.openai });
    return { env, args, unset };
  }
  if (cli === 'vibe') {
    if (!p.vibe) return { error: 'cli_native_only' };
    if (key) env.MISTRAL_API_KEY = key;
    if (model) env.VIBE_ACTIVE_MODEL = model;
    return { env, args, unset, note: key ? null : 'cli_login' };
  }
  if (cli === 'gemini') {
    if (!p.gemini) return { error: 'cli_native_only' };
    if (key) env.GEMINI_API_KEY = key;
    if (model) args.push('--model', model);
    return { env, args, unset, note: key ? null : 'cli_login' };
  }
  // Grok Build reads XAI_API_KEY; a signed-in session comes before it (model.api_key > env_key > session > XAI_API_KEY,
  // docs.x.ai/build/enterprise#authentication), so the note says to sign out for the key to be used.
  if (cli === 'grok') {
    if (!p.grok) return { error: 'cli_native_only' };
    if (key) env.XAI_API_KEY = key;
    if (model) args.push('--model', model);
    return { env, args, unset, note: key ? 'grok_session' : 'cli_login' };
  }
  return { error: 'cli_unsupported' };
}
const CLIS = ['claude', 'opencode', 'crush', 'aider', 'qwen', 'kimi', 'vibe', 'gemini', 'grok'];
/** which(id) -> the CLIs crew can start on provider id. */
function clisFor(id) { return CLIS.filter((c) => !plan(c, id, { model: 'x', key: 'k'.repeat(20) }).error); }

/* --- the key --- */
function keychainCommand(platform, op, id, key) {
  if (!PROVIDERS[id]) throw new Error('unknown provider');
  if (platform === 'darwin') {
    if (op === 'get') return { cmd: 'security', args: ['find-generic-password', '-s', SERVICE, '-a', id, '-w'] };
    if (op === 'set') return { cmd: 'security', args: ['-i'], input: `add-generic-password -s ${SERVICE} -a ${id} -U -w ${key}\n` };
    return { cmd: 'security', args: ['delete-generic-password', '-s', SERVICE, '-a', id] };
  }
  if (platform === 'linux') {
    if (op === 'get') return { cmd: 'secret-tool', args: ['lookup', 'service', SERVICE, 'account', id] };
    if (op === 'set') return { cmd: 'secret-tool', args: ['store', '--label', `mevvCrew provider ${id}`, 'service', SERVICE, 'account', id], input: key };
    return { cmd: 'secret-tool', args: ['clear', 'service', SERVICE, 'account', id] };
  }
  return null;
}
/** keyOf(ctx, id) -> {key, from: 'env'|'keychain'} | {key: null, from: null}. The key stays in memory. */
async function keyOf(ctx, id) {
  const p = PROVIDERS[id];
  if (p && p.key && ctx.env[p.key] && KEY_RE.test(ctx.env[p.key])) return { key: ctx.env[p.key], from: 'env' };
  const c = keychainCommand(ctx.platform, 'get', id);
  if (!c) return { key: null, from: null };
  const r = await ctx.run(c.cmd, c.args, { timeoutMs: 10000 });
  const v = r && r.code === 0 ? String(r.stdout || '').trim() : '';
  return KEY_RE.test(v) ? { key: v, from: 'keychain' } : { key: null, from: null };
}
async function storeKey(ctx, id, key) {
  if (!KEY_RE.test(String(key || ''))) return { error: 'bad_key' };
  const c = keychainCommand(ctx.platform, 'set', id, key);
  if (!c) return { error: 'no_keychain' };
  const r = await ctx.run(c.cmd, c.args, { input: c.input, timeoutMs: 10000 });
  if (!r || r.code !== 0) return { error: 'keychain_failed' };
  const back = await keyOf({ ...ctx, env: {} }, id);
  return back.key === key ? { ok: true } : { error: 'keychain_failed' };
}
async function removeKey(ctx, id) {
  const c = keychainCommand(ctx.platform, 'delete', id);
  if (!c) return false;
  const r = await ctx.run(c.cmd, c.args, { timeoutMs: 10000 });
  return !!r && r.code === 0;
}

// A hidden prompt on the terminal: nothing is echoed, nothing is kept after the line.
function hiddenLine(question, { input = process.stdin, output = process.stderr } = {}) {
  return new Promise((resolve) => {
    if (!input.isTTY) { resolve(null); return; }
    output.write(question);
    let v = '';
    input.setRawMode(true);
    input.resume();
    input.setEncoding('utf8');
    const done = (val) => { input.setRawMode(false); input.pause(); input.removeListener('data', on); output.write('\n'); resolve(val); };
    const on = (s) => {
      for (const ch of s) {
        if (ch === '\r' || ch === '\n') return done(v);
        if (ch === '\u0003' || ch === '\u0004') return done(null);
        if (ch === '\u007f' || ch === '\b') v = v.slice(0, -1); else v += ch;
      }
      return undefined;
    };
    input.on('data', on);
  });
}

/* --- crew provider list | key <id> | forget <id> --- */
async function command(ctx, pos) {
  const { m, out } = ctx;
  const sub = pos[1] || 'list';
  if (sub === 'list') {
    for (const id of ids()) {
      const p = PROVIDERS[id];
      const k = await keyOf(ctx, id);
      const where = k.from === 'env' ? m('provider_key_env', { v: p.key }) : k.from === 'keychain' ? m('provider_key_keychain') : m('provider_key_none');
      const cl = clisFor(id);
      out(`${id.padEnd(12)} ${p.name} · ${where} · ${cl.length ? cl.join(', ') : '-'}`);
    }
    out(m('provider_list_hint'));
    return 0;
  }
  const id = pos[2];
  if ((sub !== 'key' && sub !== 'forget') || !PROVIDERS[id]) { out(m('provider_usage', { list: ids().join('|') })); return 2; }
  if (sub === 'forget') { out(m((await removeKey(ctx, id)) ? 'provider_forgot' : 'provider_forget_none', { name: PROVIDERS[id].name })); return 0; }
  if (!keychainCommand(ctx.platform, 'get', id)) { out(m('provider_no_keychain')); return 1; }
  const key = await (ctx.hiddenLine || hiddenLine)(m('provider_key_prompt', { name: PROVIDERS[id].name }));
  if (key === null) { out(m('provider_key_tty')); return 1; }
  const r = await storeKey(ctx, id, String(key).trim());
  if (r.error) { out(m('provider_key_' + r.error)); return 1; }
  out(m('provider_key_saved', { name: PROVIDERS[id].name, id }));
  return 0;
}

/** launchEnv(ctx, cli, id, model) -> {env, args, note} with the key read, or {error: message}. */
async function launchEnv(ctx, cli, id, model) {
  const { m } = ctx;
  const p = PROVIDERS[id];
  if (!p) return { error: m('provider_unknown', { id, list: ids().join(', ') }) };
  const k = await keyOf(ctx, id);
  const r = plan(cli, id, { model, key: k.key });
  if (r.error) {
    const cl = clisFor(id);
    return { error: m('provider_' + r.error, { name: p.name, id, cli, list: cl.join(', ') || '-' }) };
  }
  return r;
}

module.exports = { PROVIDERS, DOCS_CLI, SERVICE, KEY_RE, ids, plan, clisFor, keyOf, storeKey, removeKey, command, launchEnv, keychainCommand, spawn };
