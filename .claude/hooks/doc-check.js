#!/usr/bin/env node
// Hook PreToolUse (Bash et PowerShell) : avant un git push, verifie que la doc et le sitemap ont suivi.
//  1. README : du code a change (fichier ajoute ou supprime, ou au moins MIN_LINES lignes) sans que README.md bouge.
//     Une autre doc modifiee (CLAUDE.md, docs/SUIVI.md) ne suffit pas : c'est ainsi que le README etait oublie.
//  2. Sitemap : une page publique a ete ajoutee, supprimee, ou nettement modifiee, sans que sitemap*.xml bouge.
//     Ne concerne que les depots qui suivent un sitemap statique.
// Refuse le push UNE fois par lot de commits non pousses et par motif, en disant a Claude quoi verifier ; le meme
// push relance passe. Le hook garantit la verification, pas la qualite du texte.
// Ce n'est pas une securite (guard-git.js s'en charge) : au moindre doute ou en cas d'erreur, il laisse passer.
// Tests : node _outils/doc-check.test.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const MIN_LINES = 10; // lignes ajoutees + supprimees en dessous desquelles une modification est une retouche
const PURGE_AFTER_MS = 7 * 24 * 3600 * 1000;

// Sous Windows, un nom nu ("git") est d'abord cherche dans le dossier courant : on prend un chemin absolu du PATH.
const gitBin = process.platform !== 'win32' ? 'git' : (process.env.PATH || '').split(path.delimiter)
  .map((d) => d.replace(/"/g, '').trim()).filter((d) => path.isAbsolute(d))
  .map((d) => path.join(d, 'git.exe')).find((f) => fs.existsSync(f)) || null;

const ARG = '(?:"[^"]*"|\'[^\']*\'|[^\\s;&|]+)';
const GIT = `(?:^|[\\s;&|({])git(?:\\.exe)?((?:\\s+(?:-[Cc]\\s+${ARG}|--?[\\w-]+(?:=${ARG})?))*)\\s+`;
const unquote = (s) => s.replace(/^(["'])(.*)\1$/, '$2');

// Dossier vise par le push : git -C <dir>, sinon le dernier cd de la commande, sinon le dossier courant.
function targetDir(before, opts, cwd) {
  const toPath = (p) => (process.platform === 'win32' ? unquote(p).replace(/^\/([a-zA-Z])(?=\/|$)/, '$1:') : unquote(p));
  let dir = cwd;
  const re = new RegExp(`(?:^|[\\s;&|(])(?:cd|pushd|Set-Location)\\s+(${ARG})`, 'gi');
  for (let m; (m = re.exec(before));) dir = path.resolve(dir, toPath(m[1]));
  const c = new RegExp(`\\s-C\\s+(${ARG})`).exec(opts);
  return c ? path.resolve(dir, toPath(c[1])) : dir;
}

const isDoc = (f) => /\.(md|mdx|rst)$/i.test(f) || /(^|\/)(LICENSE|CHANGELOG)[^/]*$/i.test(f);
// Fichiers sans effet sur la doc : outillage, medias, verrous, tests, sitemap.
const isNeutral = (f) => /^(\.claude|\.github|\.vscode|\.idea)\//.test(f)
  || /(^|\/)(\.git(ignore|attributes)|\.editorconfig|robots\.txt|llms\.txt|sitemap[^/]*\.xml)$/i.test(f)
  || /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|composer\.lock|uv\.lock|poetry\.lock)$/.test(f)
  || /(^|\/)(tests?|__tests__|vendor|node_modules|dist|build)\//i.test(f)
  || /\.(png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|mp[34]|webm|pdf|map)$/i.test(f)
  || /\.min\.(js|css)$/i.test(f);
// Page publique probable. Les fragments, la partie privee et les pages d'erreur n'ont pas leur place dans un sitemap.
const isPage = (f) => /\.(html?|php|astro)$/i.test(f) && !isNeutral(f)
  && !/(^|\/)(_[^/]*|\.[^/]*|includes?|inc|partials?|layouts?|components?|templates?|api|admin|auth|lib|src\/(?!pages\/)[^/]+|config|cron|scripts?)\//i.test(f)
  && !/(^|\/)(_|\.|[45]\d\d\.|google[0-9a-f]+\.html)[^/]*$/i.test(f);

function main() {
  const input = JSON.parse(fs.readFileSync(0, 'utf8'));
  if (!/^(Bash|PowerShell)$/.test(input.tool_name || '') || !gitBin) return;
  const command = (input.tool_input && input.tool_input.command) || '';
  // Corps des heredocs et here-strings retires : un message de commit peut citer "git push".
  const cmd = command.replace(/\r\n/g, '\n')
    .replace(/<<-?\s*(["']?)(\w+)\1([^\n]*)\n[\s\S]*?\n\s*\2(?=\n|$|\))/g, ' $3')
    .replace(/@(["'])\n[\s\S]*?\n\1@/g, "''");
  const push = new RegExp(`${GIT}push\\b([^;&|\\n]*)`).exec(cmd);
  if (!push || /\s(--delete|-d|--tags|--dry-run|-n)\b|\s:\S/.test(push[2])) return;
  const before = cmd.slice(0, push.index);
  const cwd = input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const dir = targetDir(before, push[1] || '', cwd);
  const run = (args, at) => spawnSync(gitBin, ['-c', 'core.fsmonitor=false', '-c', 'core.quotePath=false', ...args],
    { cwd: at, encoding: 'utf8', timeout: 8000, maxBuffer: 32 * 1024 * 1024 });
  const top = run(['rev-parse', '--show-toplevel'], dir);
  if (top.status !== 0) return;
  const root = top.stdout.trim();
  const git = (args) => { const r = run(args, root); return r.status === 0 ? r.stdout : null; };

  // Point de depart : ce que GitHub a deja.
  const base = ['@{u}', 'origin/main', 'origin/master'].map((r) => git(['merge-base', r, 'HEAD'])).find(Boolean);
  if (!base) return;

  const files = new Map(); // chemin -> { added, lines }
  const collect = (range) => {
    const opt = ['--no-ext-diff', '--no-textconv', '--no-renames', '-z', ...range];
    const st = (git(['diff', '--name-status', ...opt]) || '').split('\0');
    for (let k = 0; k + 1 < st.length; k += 2) {
      const prev = files.get(st[k + 1]) || { lines: 0 };
      files.set(st[k + 1], { ...prev, moved: prev.moved || st[k] !== 'M' });
    }
    for (const l of (git(['diff', '--numstat', ...opt]) || '').split('\0')) {
      const m = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(l);
      if (m && files.has(m[3])) files.get(m[3]).lines += (Number(m[1]) || 0) + (Number(m[2]) || 0);
    }
  };
  collect([base.trim(), 'HEAD']);
  // "git commit ... && git push" : le commit n'existe pas encore, on regarde aussi le travail en cours.
  if (new RegExp(`${GIT}commit\\b`).test(before)) {
    collect(['HEAD']);
    if (new RegExp(`${GIT}add\\b`).test(before)) {
      for (const f of (git(['ls-files', '-o', '--exclude-standard', '-z']) || '').split('\0').filter(Boolean)) {
        files.set(f, { moved: true, lines: 0 });
      }
    }
  }
  if (!files.size) return;

  const names = (arr) => arr.slice(0, 5).join(', ') + (arr.length > 5 ? `, +${arr.length - 5}` : '');
  const tracked = (git(['ls-files', '-z']) || '').split('\0').filter(Boolean);
  const touched = [...files.keys()];
  const reasons = {};

  const code = touched.filter((f) => !isDoc(f) && !isNeutral(f));
  const codeLines = code.reduce((n, f) => n + files.get(f).lines, 0);
  const readme = [...tracked, ...touched].find((f) => /^readme\.md$/i.test(f));
  const docDone = touched.some((f) => (readme ? f === readme : isDoc(f)));
  if (!docDone && (codeLines >= MIN_LINES || code.some((f) => files.get(f).moved))) {
    reasons.doc = `README : du code change (${names(code)}) mais ${readme || 'aucune doc'} ${readme ? 'ne bouge pas' : 'ne bouge'}. `
      + "Relis-le et corrige ce qui n'est plus vrai (fonctions, structure, reglages, deploiement). "
      + "Si l'objet meme du projet a change, mets aussi a jour l'About GitHub (gh repo edit --description ; sans gh, donne le texte a Mickael).";
  }

  const sitemaps = tracked.filter((f) => /(^|\/)sitemap[^/]*\.xml$/i.test(f));
  if (sitemaps.length && !touched.some((f) => /(^|\/)sitemap[^/]*\.xml$/i.test(f))) {
    const pages = touched.filter((f) => isPage(f) && (files.get(f).moved || files.get(f).lines >= MIN_LINES));
    if (pages.length) {
      reasons.sitemap = `Sitemap : page(s) ajoutee(s), supprimee(s) ou modifiee(s) (${names(pages)}) mais ${names(sitemaps)} ne bouge pas. `
        + 'Ajoute ou retire les URL publiques et indexables, et change <lastmod> seulement pour les pages dont le contenu visible a vraiment change.';
    }
  }

  // Memoire : motifs deja signales pour ce lot (meme session, meme depot, meme point de depart).
  const key = crypto.createHash('sha1').update([input.session_id || '', root, base.trim()].join('|')).digest('hex').slice(0, 16);
  const memo = path.join(os.tmpdir(), `claude-doccheck-${key}.txt`);
  let seen = [];
  try { seen = fs.readFileSync(memo, 'utf8').split(','); } catch (e) { /* premier passage */ }
  const fresh = Object.keys(reasons).filter((r) => !seen.includes(r));
  if (!fresh.length) return;
  // Sans memoire possible, le refus se repeterait sans fin : l'ecriture passe avant le refus.
  fs.writeFileSync(memo, [...seen, ...fresh].filter(Boolean).join(','));
  try {
    for (const f of fs.readdirSync(os.tmpdir()).filter((x) => x.startsWith('claude-doccheck-'))) {
      const p = path.join(os.tmpdir(), f);
      if (Date.now() - fs.statSync(p).mtimeMs > PURGE_AFTER_MS) fs.unlinkSync(p);
    }
  } catch (e) { /* menage facultatif */ }

  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: 'DOC A VERIFIER AVANT LE PUSH (rappel unique). ' + fresh.map((r) => reasons[r]).join(' ')
        + " Si une mise a jour est utile, fais-la et commite-la, puis relance le push. Sinon relance simplement le meme push : il passera. N'ecris rien d'inutile pour satisfaire ce rappel.",
    },
  }));
}

try { main(); } catch (e) { /* jamais bloquant */ }
process.exitCode = 0;
