'use strict';
/* Shell wrapper (spec 5.17): for CLIs that read the bearer from an environment variable (Gemini CLI, Kimi Code).
 * One marked block per CLI defines a function of the same name that sets MEVVCREW_TOKEN from the keychain for that
 * one command. Nothing is exported to the shell; the token is never in the file. Skipped (and printed) when the rc
 * file already defines that name outside our block. */
const path = require('node:path');
const fs = require('node:fs');
const files = require('./files.cjs');

const ENV_VAR = 'MEVVCREW_TOKEN';
const blockName = (bin) => `mevvcrew ${bin}`;

function rcFiles(ctx) {
  if (ctx.platform === 'win32') {
    const docs = path.join(ctx.env.USERPROFILE || ctx.home, 'Documents');
    return [path.join(docs, 'PowerShell', 'Microsoft.PowerShell_profile.ps1')];
  }
  const shell = path.basename(String(ctx.env.SHELL || ''));
  const out = [];
  const zsh = path.join(ctx.home, '.zshrc');
  const bash = path.join(ctx.home, '.bashrc');
  if (shell === 'zsh' || fs.existsSync(zsh)) out.push(zsh);
  if (shell === 'bash' || fs.existsSync(bash)) out.push(bash);
  if (!out.length) out.push(ctx.platform === 'darwin' ? zsh : bash);
  return out;
}

function definition(ctx, bin, agent) {
  if (ctx.platform === 'win32') {
    return `# Written by crew connect (mevvCrew): ${ENV_VAR} from the Credential Manager for this command only. crew disconnect removes it.
function ${bin} { $env:${ENV_VAR} = (& ${ctx.psQuote(ctx.node)} ${ctx.psQuote(ctx.cli)} mcp-token ${agent}); try { & (Get-Command ${bin} -CommandType Application | Select-Object -First 1) @args } finally { Remove-Item Env:${ENV_VAR} -ErrorAction SilentlyContinue } }`;
  }
  const read = ctx.platform === 'darwin'
    ? `security find-generic-password -s mevvcrew -a ${agent} -w 2>/dev/null`
    : `secret-tool lookup service mevvcrew account ${agent} 2>/dev/null`;
  return `# Written by crew connect (mevvCrew): ${ENV_VAR} from the keychain for this command only. crew disconnect removes it.
${bin}() { ${ENV_VAR}="$(${read})" command ${bin} "$@"; }`;
}

const definesRe = (bin) => new RegExp(`^\\s*(?:function\\s+${bin}\\b|${bin}\\s*\\(\\s*\\)|alias\\s+${bin}=)`, 'm');

// Returns {records, skipped:[{file, text}]}.
function install(ctx, bin, agent) {
  const records = [];
  const skipped = [];
  const body = definition(ctx, bin, agent);
  for (const rc of rcFiles(ctx)) {
    const text = files.readText(rc);
    if (text !== null && definesRe(bin).test(files.withoutBlock(text, blockName(bin)))) { skipped.push({ file: rc, text: body }); continue; }
    records.push(files.upsertBlock(rc, blockName(bin), body));
  }
  return { records, skipped };
}

module.exports = { ENV_VAR, blockName, rcFiles, definition, install };
