'use strict';
/* OS keychain access (spec 5.17). The token never goes into a command-line argument:
 * - darwin: `security -i` reads `add-generic-password -s mevvcrew -a <agent> -U -w <token>` from stdin
 * - linux:  `secret-tool store --label "MevvCrew <agent>" service mevvcrew account <agent>` reads the token from stdin
 * - win32:  `powershell.exe -EncodedCommand <script>` calls CredWrite / CredRead / CredDelete, target `mevvcrew/<agent>`.
 *   The script holds only the target and the account; the token (or the e2e keys) reaches it on stdin as `$input`.
 *   Not `-Command -` (crew 0.1.45 and earlier): Windows PowerShell reads that stdin like its interactive prompt, so a
 *   statement spread over lines (the Add-Type here-string and every line after it) only runs once a blank line ends
 *   it. The script had none, so nothing but its first line ran, the exit code was 0 and every write ended in
 *   "read-back mismatch". Every failure of the script now exits non-zero with a reason on stderr.
 * Reads print the token to a pipe this process holds; nothing is written to a file. */
const { run: defaultRun } = require('./run.cjs');

const SERVICE = 'mevvcrew';
const ACCOUNT_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
const TOKEN_RE = /^mc_[A-Za-z0-9_-]{43}$/;
// AGT-17: the device's end-to-end private keys, one entry under an e2e-* account: e2e1.<X25519 PKCS8>.<Ed25519 PKCS8>.
const E2E_RE = /^e2e1\.[A-Za-z0-9_-]{40,120}\.[A-Za-z0-9_-]{40,120}$/;
const valueRe = (account) => (String(account || '').startsWith('e2e-') ? E2E_RE : TOKEN_RE);

class KeychainError extends Error {
  constructor(op, account, detail) { super(`keychain ${op} failed for ${account}${detail ? ` (${detail})` : ''}`); this.name = 'KeychainError'; }
}

/* --- win32 --- */
// -OutputFormat Text: with an encoded command and stderr redirected, PowerShell would write its own errors as CLIXML.
const POWERSHELL = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-OutputFormat', 'Text', '-EncodedCommand'];
// Windows PowerShell 5.1 first; PowerShell 7 when powershell.exe is not there.
const POWERSHELLS = ['powershell.exe', 'pwsh.exe'];
// The script's exit codes: 0 done, 1 failed (reason on stderr), 2 no such entry, 3 not FullLanguage, 4 Add-Type failed.
const PS_EXIT = { failed: 1, notFound: 2, language: 3, addType: 4 };
const PS_TIMEOUT_MS = 60000; // Add-Type compiles C# on every run (csc in 5.1); a scanning antivirus makes that slow.
const ERROR_NOT_FOUND = 1168;
const CRLF = '\r\n';
// C# 5 (the compiler Windows PowerShell 5.1 uses) and Roslyn (PowerShell 7). The calls and their last error stay in
// C#, so nothing PowerShell does in between can overwrite GetLastWin32Error. Generic credential (type 1), persisted
// for this user on this machine (2). LastWritten is a FILETIME: a long lands on the same offset on x64 and x86.
const PS_CSHARP = [
  '[StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]',
  'public struct CREDENTIAL { public int Flags; public int Type; public string TargetName; public string Comment; public long LastWritten;',
  '  public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist; public int AttributeCount; public IntPtr Attributes;',
  '  public string TargetAlias; public string UserName; }',
  '[DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CredWriteW(ref CREDENTIAL c, int flags);',
  '[DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CredReadW(string target, int type, int flags, out IntPtr c);',
  '[DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CredDeleteW(string target, int type, int flags);',
  '[DllImport("advapi32.dll")] static extern void CredFree(IntPtr c);',
  'public static int Write(string target, string user, string secret) {',
  '  byte[] blob = System.Text.Encoding.Unicode.GetBytes(secret);',
  '  CREDENTIAL c = new CREDENTIAL();',
  '  c.Type = 1; c.TargetName = target; c.UserName = user; c.Persist = 2; c.CredentialBlobSize = blob.Length;',
  '  c.CredentialBlob = Marshal.AllocHGlobal(blob.Length);',
  '  try { Marshal.Copy(blob, 0, c.CredentialBlob, blob.Length); return CredWriteW(ref c, 0) ? 0 : Marshal.GetLastWin32Error(); }',
  '  finally { Marshal.FreeHGlobal(c.CredentialBlob); }',
  '}',
  'public static int Read(string target, out string secret) {',
  '  secret = null; IntPtr p;',
  '  if (!CredReadW(target, 1, 0, out p)) return Marshal.GetLastWin32Error();',
  '  try {',
  '    CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));',
  '    secret = c.CredentialBlobSize > 0 ? Marshal.PtrToStringUni(c.CredentialBlob, c.CredentialBlobSize / 2) : "";',
  '    return 0;',
  '  } finally { CredFree(p); }',
  '}',
  'public static int Delete(string target) { return CredDeleteW(target, 1, 0) ? 0 : Marshal.GetLastWin32Error(); }',
].join(CRLF);
// One whole script, parsed at once (-EncodedCommand). `exit` is not caught by catch; finally still runs.
function psScript(body) {
  return [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    // Constrained Language Mode (AppLocker, WDAC) refuses Add-Type; an exit code of our own, the error text is localized.
    `if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') { exit ${PS_EXIT.language} }`,
    'try {',
    "Add-Type -IgnoreWarnings -Namespace MevvCrew -Name Cred -MemberDefinition @'",
    PS_CSHARP,
    "'@",
    `} catch { [Console]::Error.WriteLine('mevvcrew: add-type ' + $_.FullyQualifiedErrorId + ': ' + $_.Exception.Message); exit ${PS_EXIT.addType} }`,
    'try {',
    ...body,
    `} catch { [Console]::Error.WriteLine('mevvcrew: ' + $_.FullyQualifiedErrorId + ': ' + $_.Exception.Message); exit ${PS_EXIT.failed} }`,
    'exit 0',
    '',
  ].join(CRLF);
}
const psFail = (what) => `[Console]::Error.WriteLine('mevvcrew: ${what} failed, Win32 error ' + $rc); exit ${PS_EXIT.failed}`;
// The value is the only thing on stdin; `$input` makes PowerShell read it (it reads stdin only when the command uses it).
function psWrite(target, account) {
  return psScript([
    "$value = ([string]::Join('', @($input))).Trim()",
    `if ($value.Length -eq 0) { [Console]::Error.WriteLine('mevvcrew: nothing on stdin'); exit ${PS_EXIT.failed} }`,
    `$rc = [MevvCrew.Cred]::Write('${target}', '${account}', $value)`,
    `if ($rc -ne 0) { ${psFail('CredWrite')} }`,
  ]);
}
function psRead(target) {
  return psScript([
    '$value = $null',
    `$rc = [MevvCrew.Cred]::Read('${target}', [ref]$value)`,
    `if ($rc -eq ${ERROR_NOT_FOUND}) { exit ${PS_EXIT.notFound} }`,
    `if ($rc -ne 0) { ${psFail('CredRead')} }`,
    '[Console]::Out.Write($value)',
  ]);
}
function psDelete(target) {
  return psScript([
    `$rc = [MevvCrew.Cred]::Delete('${target}')`,
    `if ($rc -eq ${ERROR_NOT_FOUND}) { exit ${PS_EXIT.notFound} }`,
    `if ($rc -ne 0) { ${psFail('CredDelete')} }`,
  ]);
}
const encodeCommand = (script) => Buffer.from(script, 'utf16le').toString('base64');

/* A short reason for KeychainError from a failed PowerShell run: never the token, at most REASON_MAX characters. */
const REASON_MAX = 160;
const WIN32_ERRORS = {
  5: 'access denied',
  87: 'invalid parameter',
  1312: 'no logon session, so no Credential Manager (an SSH session or a service)',
};
const cap = (s) => (s.length > REASON_MAX ? `${s.slice(0, REASON_MAX - 3)}...` : s);
function hide(text, secret) {
  let s = String(text || '');
  if (secret) s = s.split(secret).join('[hidden]');
  return s.replace(/mc_[A-Za-z0-9_-]{8,}/g, '[hidden]').replace(/e2e1\.[A-Za-z0-9_.-]+/g, '[hidden]');
}
// PowerShell writes errors as CLIXML when it takes its caller for PowerShell; read the error strings out of it.
function fromClixml(text) {
  if (!text.includes('#< CLIXML')) return text;
  const unescape = (s) => s.replace(/_x([0-9A-Fa-f]{4})_/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
  const errors = [...text.matchAll(/<S S="Error">([^<]*)<\/S>/g)].map((m) => unescape(m[1])).join('');
  return `${text.replace(/#< CLIXML/g, '').replace(/<Objs[^]*?<\/Objs>/g, '')}\n${errors}`;
}
function windowsReason(r, secret) {
  const code = r.code;
  if (code === 127) return 'powershell.exe not found (nor pwsh.exe)';
  if (code === 124) return `powershell.exe gave no answer in ${PS_TIMEOUT_MS / 1000} s`;
  const text = hide(fromClixml(String(r.stderr || '')).replace(/﻿/g, ''), secret);
  if (code === PS_EXIT.language || /ConstrainedLanguage|CannotDefineNewType|not supported in this language mode/i.test(text)) {
    return 'PowerShell runs in Constrained Language Mode: a device policy (AppLocker or WDAC) blocks Add-Type';
  }
  if (/ScriptContainedMaliciousContent|malicious content|antivirus software/i.test(text)) {
    return 'blocked by antivirus (AMSI): "This script contains malicious content"';
  }
  const win32 = /Win32 error (\d+)/.exec(text);
  if (win32 && WIN32_ERRORS[win32[1]]) return `exit ${code}: Win32 error ${win32[1]}, ${WIN32_ERRORS[win32[1]]}`;
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const ours = lines.find((l) => l.startsWith('mevvcrew: '));
  // Windows PowerShell's own error view: "At line:1 char:1", "+ <code>", "+ ~~~", "+ CategoryInfo ..." around the message.
  const line = ours ? ours.slice('mevvcrew: '.length) : lines.find((l) => !/^(At line:|At char:|\+|CategoryInfo|FullyQualifiedErrorId)/i.test(l));
  const short = line ? line.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim() : '';
  return short ? `exit ${code}: ${cap(short)}` : `exit ${code}`;
}

/* --- all platforms --- */
function check(account, token) {
  if (!ACCOUNT_RE.test(String(account || ''))) throw new KeychainError('check', 'agent', 'bad account name');
  if (token !== undefined && !valueRe(account).test(String(token || ''))) throw new KeychainError('check', account, 'not a mevvCrew token');
}

// The commands for one operation: {cmd, args, input}. Exported for tests (no token may ever be in args).
function commandFor(platform, op, account, token) {
  check(account, op === 'set' ? token : undefined);
  const target = `${SERVICE}/${account}`;
  if (platform === 'darwin') {
    if (op === 'set') return { cmd: 'security', args: ['-i'], input: `add-generic-password -s ${SERVICE} -a ${account} -U -w ${token}\n` };
    if (op === 'get') return { cmd: 'security', args: ['find-generic-password', '-s', SERVICE, '-a', account, '-w'] };
    return { cmd: 'security', args: ['delete-generic-password', '-s', SERVICE, '-a', account] };
  }
  if (platform === 'linux') {
    if (op === 'set') return { cmd: 'secret-tool', args: ['store', '--label', `MevvCrew ${account}`, 'service', SERVICE, 'account', account], input: token };
    if (op === 'get') return { cmd: 'secret-tool', args: ['lookup', 'service', SERVICE, 'account', account] };
    return { cmd: 'secret-tool', args: ['clear', 'service', SERVICE, 'account', account] };
  }
  if (platform === 'win32') {
    const script = op === 'set' ? psWrite(target, account) : op === 'get' ? psRead(target) : psDelete(target);
    return { cmd: POWERSHELLS[0], args: [...POWERSHELL, encodeCommand(script)], input: op === 'set' ? token : undefined, fallback: POWERSHELLS.slice(1) };
  }
  throw new KeychainError(op, account, `unsupported platform ${platform}`);
}

function createKeychain({ platform = process.platform, run = defaultRun } = {}) {
  const win = platform === 'win32';
  // win32: the next PowerShell when one is not installed (127); darwin and linux run the one command as before.
  async function exec(c) {
    const o = win ? { input: c.input, timeoutMs: PS_TIMEOUT_MS } : { input: c.input };
    let r = await run(c.cmd, c.args, o);
    for (const next of c.fallback || []) { if (r.code !== 127) break; r = await run(next, c.args, o); }
    return r;
  }
  return {
    service: SERVICE,
    platform,
    async set(account, token) {
      const c = commandFor(platform, 'set', account, token);
      const r = await exec(c);
      if (r.code !== 0) throw new KeychainError('write', account, win ? windowsReason(r, token) : r.code === 127 ? `${c.cmd} not found` : `exit ${r.code}`);
      // `security -i` exits 0 even when a command inside failed (and `powershell -Command -` did too): read it back.
      if (!win) {
        const back = await this.get(account);
        if (back !== token) throw new KeychainError('write', account, 'read-back mismatch');
        return;
      }
      const rb = await exec(commandFor(platform, 'get', account));
      if (rb.code === PS_EXIT.notFound) throw new KeychainError('write', account, 'read-back found no entry');
      if (rb.code !== 0) throw new KeychainError('write', account, `read-back: ${windowsReason(rb, token)}`);
      if (String(rb.stdout || '').trim() !== token) throw new KeychainError('write', account, 'read-back mismatch');
    },
    async get(account) {
      const r = await exec(commandFor(platform, 'get', account));
      if (r.code !== 0) return null;
      const v = String(r.stdout || '').trim();
      return valueRe(account).test(v) ? v : null;
    },
    async remove(account) {
      const r = await exec(commandFor(platform, 'delete', account));
      return r.code === 0;
    },
  };
}

module.exports = { SERVICE, ACCOUNT_RE, TOKEN_RE, E2E_RE, PS_EXIT, KeychainError, commandFor, createKeychain, windowsReason };
