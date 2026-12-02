'use strict';
/* Local repository scanner for BOT-08 (Codemap & Wiki).
 * Generates module tree, internal/external dependency summary, HTTP route summary,
 * and Mermaid architecture graph strictly bounded inside rootDir / workspaceRoot.
 * Never reads .env, key material, or traverses symlinks escaping the workspace. */
const fs = require('node:fs');
const path = require('node:path');

const SKIP_DIRS = new Set([
  'node_modules', '.git', '.hg', '.svn', 'dist', 'build', 'coverage',
  '.next', '.nuxt', '.turbo', '.cache', 'tmp', 'temp', '__pycache__', '.venv', 'venv',
]);

const SKIP_FILE_RE = /^(?:\.env(?:\..*)?|.*\.(?:pem|key|p12|pfx|crt|cer|der)|id_(?:rsa|ed25519|ecdsa).*|.*secrets?.*\.json|credentials.*\.json|package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/i;
const CODE_EXT_RE = /\.(?:js|cjs|mjs|ts|tsx|jsx|ejs|py|go|rb|rs|java|sql)$/i;
const JS_EXT_RE = /\.(?:js|cjs|mjs|ts|tsx|jsx)$/i;
const MAX_READ_BYTES = 128 * 1024;
const SECRET_LINE_RE = /(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{36}|glpat-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/;

const ROUTE_RE = /\b(?:router|app)\.(get|post|put|patch|delete|all)\(\s*(['"`])(\/[^'"`\s]{0,160})\2/g;
const REQUIRE_RE = /(?:require\(\s*|from\s+)['"](\.[^'"]{1,200})['"]/g;

function assertWithin(childReal, parentReal) {
  if (childReal !== parentReal && !childReal.startsWith(parentReal + path.sep)) {
    const err = new Error('Path escapes workspace boundary');
    err.code = 'outside_workspace';
    throw err;
  }
}

function resolveLocalImport(fromFileAbs, relSpec, realRoot, knownFiles) {
  const base = path.resolve(path.dirname(fromFileAbs), relSpec);
  if (!base.startsWith(realRoot + path.sep) && base !== realRoot) return null;
  const candidates = [
    base,
    `${base}.js`, `${base}.cjs`, `${base}.mjs`, `${base}.ts`, `${base}.tsx`,
    path.join(base, 'index.js'), path.join(base, 'index.cjs'), path.join(base, 'index.ts'),
  ];
  for (const c of candidates) {
    const rel = path.relative(realRoot, c).split(path.sep).join('/');
    if (knownFiles.has(rel)) return rel;
  }
  return null;
}

function safeNodeId(name) {
  return 'm_' + String(name || 'root').replace(/[^a-zA-Z0-9_]/g, '_');
}

function buildMermaid(modules, internalEdges) {
  const edgeCounts = new Map();
  for (const e of internalEdges) {
    const fromMod = e.from.includes('/') ? e.from.split('/')[0] : '(root)';
    const toMod = e.to.includes('/') ? e.to.split('/')[0] : '(root)';
    if (fromMod === toMod) continue;
    const key = `${fromMod}->${toMod}`;
    edgeCounts.set(key, (edgeCounts.get(key) || 0) + 1);
  }
  const lines = ['graph TD'];
  for (const m of modules.slice(0, 20)) {
    const label = m.name.replace(/"/g, '');
    lines.push(`  ${safeNodeId(m.name)}["${label} (${m.files})"]`);
  }
  const sortedEdges = [...edgeCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 30);
  for (const [key] of sortedEdges) {
    const [fromMod, toMod] = key.split('->');
    lines.push(`  ${safeNodeId(fromMod)} --> ${safeNodeId(toMod)}`);
  }
  return lines.join('\n');
}

function formatScanMarkdown(scan) {
  const lines = [];
  lines.push(`# Codemap: ${scan.root_name}`);
  lines.push('');
  lines.push(`Scanned **${scan.file_count}** files across **${scan.modules.length}** modules.`);
  lines.push('');
  lines.push('## Modules');
  for (const m of scan.modules) {
    lines.push(`- \`${m.name}\`: ${m.files} files${m.routes_count ? `, ${m.routes_count} routes` : ''}`);
  }
  if (scan.dependencies.external.length) {
    lines.push('');
    lines.push('## External Dependencies');
    lines.push(scan.dependencies.external.map((d) => `\`${d}\``).join(', '));
  }
  if (scan.routes.length) {
    lines.push('');
    lines.push('## Detected Routes');
    for (const r of scan.routes.slice(0, 60)) {
      lines.push(`- \`${r.method.toUpperCase()} ${r.path}\` (${r.file})`);
    }
  }
  if (scan.mermaid) {
    lines.push('');
    lines.push('## Architecture');
    lines.push('```mermaid');
    lines.push(scan.mermaid);
    lines.push('```');
  }
  return lines.join('\n');
}

function scanRepo(rootDir, opts = {}) {
  if (!rootDir || typeof rootDir !== 'string') {
    const err = new Error('rootDir is required');
    err.code = 'bad_input';
    throw err;
  }
  const absRoot = path.resolve(rootDir);
  const stRoot = fs.statSync(absRoot);
  if (!stRoot.isDirectory()) {
    const err = new Error('rootDir must be a directory');
    err.code = 'bad_input';
    throw err;
  }
  const realRoot = fs.realpathSync(absRoot);
  if (opts.workspaceRoot) {
    const realWs = fs.realpathSync(path.resolve(opts.workspaceRoot));
    assertWithin(realRoot, realWs);
  }

  const maxDepth = Math.max(1, Math.min(Number(opts.maxDepth) || 6, 12));
  const maxFiles = Math.max(1, Math.min(Number(opts.maxFiles) || 500, 2000));

  const files = [];
  const rawImports = [];
  const routes = [];

  function walk(dirAbs, depth) {
    if (depth > maxDepth || files.length >= maxFiles) return;
    let entries;
    try { entries = fs.readdirSync(dirAbs, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (files.length >= maxFiles) break;
      if (entry.name.startsWith('.') && entry.name !== '.well-known') {
        if (SKIP_FILE_RE.test(entry.name) || entry.isDirectory()) continue;
      }
      if (SKIP_FILE_RE.test(entry.name)) continue;

      const full = path.join(dirAbs, entry.name);
      let lst;
      try { lst = fs.lstatSync(full); } catch { continue; }
      if (lst.isSymbolicLink()) {
        let targetReal;
        try { targetReal = fs.realpathSync(full); } catch { continue; }
        if (targetReal !== realRoot && !targetReal.startsWith(realRoot + path.sep)) continue;
        try { lst = fs.statSync(targetReal); } catch { continue; }
      }

      if (lst.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(full, depth + 1);
      } else if (lst.isFile()) {
        if (!CODE_EXT_RE.test(entry.name)) continue;
        const rel = path.relative(realRoot, full).split(path.sep).join('/');
        files.push(rel);

        if (JS_EXT_RE.test(entry.name) && lst.size <= MAX_READ_BYTES) {
          let src = '';
          try { src = fs.readFileSync(full, 'utf8'); } catch { continue; }
          if (SECRET_LINE_RE.test(src)) {
            src = src.split('\n').filter((l) => !SECRET_LINE_RE.test(l)).join('\n');
          }
          ROUTE_RE.lastIndex = 0;
          let rm;
          while ((rm = ROUTE_RE.exec(src)) !== null) {
            routes.push({ method: rm[1].toUpperCase(), path: rm[3], file: rel });
          }
          REQUIRE_RE.lastIndex = 0;
          let im;
          while ((im = REQUIRE_RE.exec(src)) !== null) {
            rawImports.push({ from: rel, fromAbs: full, spec: im[1] });
          }
        }
      }
    }
  }

  walk(realRoot, 0);

  const knownFiles = new Set(files);
  const internalEdges = [];
  const edgeSeen = new Set();
  for (const imp of rawImports) {
    const resolved = resolveLocalImport(imp.fromAbs, imp.spec, realRoot, knownFiles);
    if (resolved && resolved !== imp.from) {
      const k = `${imp.from}=>${resolved}`;
      if (!edgeSeen.has(k)) {
        edgeSeen.add(k);
        internalEdges.push({ from: imp.from, to: resolved });
      }
    }
  }

  let external = [];
  const pkgPath = path.join(realRoot, 'package.json');
  try {
    const pkgStat = fs.lstatSync(pkgPath);
    if (pkgStat.isFile() && !pkgStat.isSymbolicLink() && pkgStat.size <= MAX_READ_BYTES) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      const names = new Set([
        ...Object.keys((pkg && pkg.dependencies) || {}),
        ...Object.keys((pkg && pkg.devDependencies) || {}),
      ]);
      external = [...names].sort();
    }
  } catch { /* no package.json */ }

  const modMap = new Map();
  for (const f of files) {
    const modName = f.includes('/') ? f.split('/')[0] : '(root)';
    if (!modMap.has(modName)) modMap.set(modName, { name: modName, files: 0, routes_count: 0, sample_files: [] });
    const m = modMap.get(modName);
    m.files += 1;
    if (m.sample_files.length < 5) m.sample_files.push(f);
  }
  for (const r of routes) {
    const modName = r.file.includes('/') ? r.file.split('/')[0] : '(root)';
    if (modMap.has(modName)) modMap.get(modName).routes_count += 1;
  }

  const modules = [...modMap.values()].sort((a, b) => b.files - a.files || a.name.localeCompare(b.name));
  const mermaid = buildMermaid(modules, internalEdges);

  const result = {
    root_name: path.basename(realRoot),
    file_count: files.length,
    tree: files,
    modules,
    dependencies: {
      external,
      internal_edges: internalEdges.slice(0, 200),
    },
    routes: routes.slice(0, 200),
    mermaid,
  };
  result.markdown = formatScanMarkdown(result);
  return result;
}

module.exports = { scanRepo, formatScanMarkdown };
