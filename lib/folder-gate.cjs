'use strict';
/* The project-folder gate for permission questions (unlinked private/work repositories must never reach Crew):
 * a tool permission question goes to Crew only from a folder that matches a Crew
 * project (lib/project-match.cjs: CREW_PROJECT, the repository's remote, .crew/project, the folder name). Every other
 * folder keeps asking on the local screen, whatever the device's "Projeyle eşleşmeyen oturumlar" setting says (that
 * setting is for the session mirror, never for permission questions). No request is made here: the project index is
 * the device cache the pulse keeps fresh; without a cached index every folder is closed. */
const fs = require('node:fs');
const path = require('node:path');
const pm = require('./project-match.cjs');

// Every cached index of this server (any agent of the computer: the index is the Pano's project list).
function cachedProjects(home, url) {
  const dir = path.join(home, '.mevvcrew', 'projects');
  const files = [];
  try { for (const f of fs.readdirSync(dir)) if (f.endsWith('.json')) files.push(path.join(dir, f)); } catch { /* none */ }
  files.push(path.join(home, '.mevvcrew', 'projects.json'));
  const now = Date.now();
  const out = [];
  for (const f of files) {
    try {
      const doc = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (url && doc.url && doc.url !== url) continue;
      if (!Array.isArray(doc.projects) || !(now - Number(doc.at || 0) < pm.INDEX_MAX_AGE_MS)) continue;
      out.push(...doc.projects);
    } catch { /* unreadable: skipped */ }
  }
  return out;
}

/** gate({home, url, cwd, env, git}) -> {open, project}. open only when the folder matches a Crew project. */
function gate({ home, url, cwd, env = {}, git } = {}) {
  if (!cwd) return { open: false, project: null };
  const projects = cachedProjects(home, url);
  if (!projects.length) return { open: false, project: null };
  const m = pm.match({ cwd: String(cwd), env, index: projects, git, home });
  return m.closed || !m.project ? { open: false, project: null } : { open: true, project: m.project };
}

module.exports = { gate, cachedProjects };
