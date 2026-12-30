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

// Position de la parenthese qui ferme celle ouverte en "from", en sautant les chaines.
function closing(src, from) {
  let depth = 0; let quote = '';
  for (let i = from; i < src.length; i++) {
    const c = src[i];
    if (c === '\\' && quote !== "'") i++;
    else if (quote) { if (c === quote) quote = ''; }
    else if (c === '"' || c === "'") quote = c;
    else if (c === '(') depth++;
    else if (c === ')' && !--depth) return i;
  }
  return src.length - 1;
}

// Chemin reseau (//serveur/partage) : le consulter contacterait le serveur avant la demande de permission.
const isRemote = (p) => /^[\\/]{2}/.test(p);

// Decoupe la commande en commandes simples (mots sans guillemets). Les textes cites et les commentaires ne sont
// ainsi jamais pris pour un push. "(" et ")" sont gardes pour annuler les cd d'un sous-shell.
function split(command, bash) {
  const src = command.replace(/\r\n/g, '\n')
    // Corps des heredocs et here-strings retires : un message de commit peut citer "git push".
    .replace(/<<-?\s*(["']?)([\w-]+)\1([^\n]*)\n[\s\S]*?\n\s*\2(?=\n|$|\))/g, ' $3')
    .replace(/@(["'])\n[\s\S]*?\n\1@/g, "''")
    .replace(bash ? /\\\n/g : /`\n/g, ' ');
  const out = []; let words = []; let word = null; let quote = '';
  const endWord = () => { if (word !== null) words.push(word); word = null; };
  const end = () => { endWord(); if (words.length) out.push(words); words = []; };
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quote) {
      if (c === quote) quote = '';
      else if (!bash && quote === '"' && c === '`') word += src[++i] || '';
      else if (bash && quote === '"' && c === '\\' && '"\\$`'.includes(src[i + 1])) word += src[++i];
      else if (bash && quote === '"' && c === '$' && src[i + 1] === '(') {
        // "$(echo "l'ajout")" : les guillemets de la substitution ne ferment pas la chaine exterieure.
        const end = closing(src, i + 1);
        word += src.slice(i, end + 1); i = end;
      }
      else word += c;
    } else if (c === '"' || c === "'") { quote = c; word = word || ''; }
    else if (!bash && c === '`') word = (word || '') + (src[++i] || '');
    // Sous Windows, "\" separe aussi les dossiers : il n'echappe que les caracteres speciaux.
    else if (bash && c === '\\' && ' "\';&|()#'.includes(src[i + 1])) word = (word || '') + src[++i];
    else if (c === '#' && word === null) { while (i + 1 < src.length && src[i + 1] !== '\n') i++; }
    else if (c === ' ' || c === '\t') endWord();
    else if (';&|\n{}'.includes(c) && !(c === '{' && word !== null) && !(c === '}' && word && word.includes('{'))) end();
    else if (c === '(' || c === ')') { end(); out.push([c]); }
    else word = (word || '') + c;
  }
  end();
  return out;
}

// Liste les push de la commande, avec le dossier vise et ce que la commande fait avant (add, commit, merge...).
function findPushes(command, bash, cwd) {
  const toPath = (p) => {
    const root = process.env.CLAUDE_PROJECT_DIR || cwd;
    const q = p.replace(/\$(\{CLAUDE_PROJECT_DIR\}|env:CLAUDE_PROJECT_DIR|CLAUDE_PROJECT_DIR)/gi, () => root);
    const h = q.replace(/^~(?=$|[\\/])/, () => os.homedir());
    return process.platform !== 'win32' ? h : h.replace(/^\/([a-zA-Z])(?=\/|$)/, '$1:');
  };
  // dir vaut null apres un cd qu'on ne sait pas suivre (variable, dossier pas encore cree) : mieux vaut ne
  // rien controler que de controler un autre depot que celui vise.
  const pushes = []; const stack = []; const pushed = []; let dir = cwd;
  // Ce que la commande fait avant le push, separement pour chaque depot.
  const states = new Map();
  const stateOf = (from) => {
    let d = from;
    while (!fs.existsSync(path.join(d, '.git')) && path.dirname(d) !== d) d = path.dirname(d);
    if (!states.has(d)) states.set(d, { commit: false, all: false, untracked: false, add: [], rm: [], merged: [], picked: [], branch: null, created: null });
    return states.get(d);
  };
  for (const words of split(command, bash)) {
    if (words[0] === '(') { stack.push(dir); continue; }
    if (words[0] === ')') { if (stack.length) dir = stack.pop(); continue; }
    const w = words.slice();
    // Mots qui precedent une commande : affectations (Bash et PowerShell), conditions, lanceurs.
    for (;;) {
      if (/^\$[\w:]+$/.test(w[0]) && w[1] === '=') w.splice(0, 2);
      else if (/^\$[\w:]+=./.test(w[0])) w[0] = w[0].slice(w[0].indexOf('=') + 1);
      else if (w[0] === 'timeout') w.splice(0, 2);
      else if (/^([A-Za-z_]\w*=.*|command|env|then|do|if|else|elif|while|until|!|time|nohup|sudo)$/.test(w[0])) w.shift();
      else break;
    }
    const name = (w.shift() || '').split(/[\\/]/).pop().toLowerCase();
    if (/^(popd|pop-location)$/.test(name)) { if (pushed.length) dir = pushed.pop(); continue; }
    if (/^(cd|pushd|set-location|push-location|sl)$/.test(name)) {
      if (/^(pushd|push-location)$/.test(name)) pushed.push(dir);
      const to = w.find((a) => !/^(-path|-literalpath|--|\/d)$/i.test(a));
      const target = to && toPath(to);
      const next = target && !isRemote(target) && (path.isAbsolute(target) ? path.resolve(target) : dir && path.resolve(dir, target));
      dir = next && fs.existsSync(next) ? next : null;
      continue;
    }
    if (name !== 'git' && name !== 'git.exe') continue;
    let at = dir;
    while (w.length && w[0].startsWith('-')) {
      const o = w.shift();
      if (o === '-C') {
        const to = toPath(w.shift() || '.');
        at = isRemote(to) ? null : path.isAbsolute(to) ? path.resolve(to) : at && path.resolve(at, to);
      }
      else if (o === '-c') w.shift();
    }
    const sub = w.shift();
    if (!at) continue;
    const done = stateOf(at);
    // "> fichier" : la cible d'une redirection n'est pas un argument de git.
    const args = w.filter((a, k) => !/^\d*[<>]/.test(a) && !/^\d*(>>?|<)$/.test(w[k - 1] || ''));
    const plain = args.filter((a) => !a.startsWith('-'));
    const short = (l) => args.some((a) => new RegExp(`^-[a-zA-Z]*${l}`).test(a));
    if (sub === 'add') {
      // "git add ." ne prend que le dossier courant : c'est un chemin comme un autre.
      if ((short('A') || args.includes('--all')) && !plain.length) { done.all = true; done.untracked = true; }
      else if (short('u') || args.includes('--update')) done.all = true;
      else done.add.push(...plain.map((f) => [at, f]));
    } else if (sub === 'rm' || sub === 'mv') done.rm.push(...plain.map((f) => [at, f]));
    else if (sub === 'commit') {
      done.commit = true;
      // "-mmaj" : ce qui suit m, F, C, c ou S est une valeur, pas des options.
      if (args.includes('--all') || args.some((a) => /^-[a-zA-Z]/.test(a) && a.slice(1).split(/[mFCcS]/)[0].includes('a'))) done.all = true;
      // "git commit -m x fichier" : la valeur d'une option n'est pas un chemin.
      const paths = args.filter((a, k) => !a.startsWith('-') && !/^(-[a-zA-Z]*[mFCc]|--(message|file|author|date))$/.test(args[k - 1])
        && fs.existsSync(path.resolve(at, a)));
      done.add.push(...paths.map((f) => [at, f]));
    } else if (sub === 'merge' || sub === 'cherry-pick') {
      const refs = args.filter((a, k) => !a.startsWith('-') && !/^(-m|-F|-s|-X)$/.test(args[k - 1]));
      done[sub === 'merge' ? 'merged' : 'picked'].push(...refs);
    } else if (sub === 'checkout' || sub === 'switch') {
      // Branche visee par le push qui suit. Une nouvelle (-b, -c) n'existe pas encore : elle part de HEAD
      // ou du point de depart donne.
      if (short('[bBcC]') || args.includes('--create')) { done.created = plain[0] || null; done.branch = plain[1] || null; }
      else if (plain.length === 1 && !args.includes('--')) { done.branch = plain[0]; done.created = null; }
    } else if (sub === 'push') {
      pushes.push({ dir: at, args, done: { ...done, add: [...done.add], rm: [...done.rm], merged: [...done.merged], picked: [...done.picked] } });
    }
  }
  return pushes;
}

const isDoc = (f) => /\.(md|mdx|rst)$/i.test(f) || /(^|\/)(LICENSE|CHANGELOG)(\.txt)?$/i.test(f);
// Fichiers sans effet sur la doc : outillage, medias, verrous, tests, sitemap.
// .github/workflows/ n'y est pas : un workflow decrit le deploiement, que le README doit suivre.
const isNeutral = (f) => /^(\.claude|\.vscode|\.idea)\//.test(f) || /^\.github\/(?!workflows\/)/.test(f)
  || /(^|\/)(\.git(ignore|attributes)|\.editorconfig|robots\.txt|llms\.txt|sitemap[^/]*\.xml)$/i.test(f)
  || /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|composer\.lock|uv\.lock|poetry\.lock)$/.test(f)
  || /(^|\/)(tests?|__tests__|vendor|node_modules|dist|build)\//i.test(f)
  || /\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]*\.py$|_test\.(py|go)$/i.test(f)
  || /\.(png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|mp[34]|webm|pdf|map)$/i.test(f)
  || /\.min\.(js|css)$/i.test(f);
// Page publique probable. Les fragments, la partie privee et les pages d'erreur n'ont pas leur place dans un sitemap.
const isPage = (f) => /\.(html?|php|astro)$/i.test(f) && !isNeutral(f)
  && !/(^|\/)(_[^/]*|\.[^/]*|includes?|inc|partials?|layouts?|components?|templates?|api|ajax|actions|classes|data|js|img|assets|admin|auth|lib|src\/(?!pages\/)[^/]+|config|cron|scripts?)\//i.test(f)
  && !/(^|\/)(_|\.|[45]\d\d\.|google[0-9a-f]+\.html)[^/]*$/i.test(f)
  // Scripts PHP de traitement ou d'espace membre : pas des pages a indexer.
  && !/(^|\/)(login|logout|register|account|profile|send|webhook|config|functions|db|bootstrap|cron|helpers|[^/]*-(callback|process|handler))\.php$/i.test(f)
  && !/(^|\/)src\/[^/]+\.php$/i.test(f);

// Motifs de rappel pour un push : { root, base, reasons }, ou null s'il n'y a rien a controler.
function examine({ dir, args, done }) {
  // Suppression, essai a blanc : rien n'est envoye. Push force : guard-git.js decide, le rappel reste disponible.
  if (args.some((a) => /^(--delete|--dry-run|--force|--mirror|-[a-zA-Z]*[dnf][a-zA-Z]*)$/.test(a))) return null;
  // Ce hook passe avant la demande de permission : la configuration d'un depot hostile ne doit rien executer
  // (depot nu cache dans un clone, gpg.program via les signatures, hook post-index-change).
  const safe = ['core.fsmonitor=false', 'core.quotePath=false', 'safe.bareRepository=explicit',
    'log.showSignature=false', 'core.hooksPath=/dev/null'].flatMap((c) => ['-c', c]);
  const run = (a, at) => spawnSync(gitBin, [...safe, ...a],
    // GIT_NO_LAZY_FETCH : un clone partiel irait chercher les objets manquants, avec le core.sshCommand du depot.
    { cwd: at, encoding: 'utf8', timeout: 8000, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, GIT_NO_LAZY_FETCH: '1' } });
  const top = run(['rev-parse', '--show-toplevel'], dir);
  if (top.status !== 0) return null;
  const root = top.stdout.trim();
  const git = (a, at = root) => { const r = run(a, at); return r.status === 0 ? r.stdout : null; };
  // Depuis git 2.54, un hook peut etre declare dans la config, hors de portee de core.hooksPath.
  if (/^(local|worktree)\t/m.test(git(['config', '--includes', '--show-scope', '--name-only', '--get-regexp', '^hook\\.']) || '')) return null;
  const exists = (ref) => git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]) !== null;

  const moved = done.branch && exists(done.branch) ? done.branch : null;
  const current = done.created || moved || (git(['rev-parse', '--abbrev-ref', 'HEAD']) || 'HEAD').trim();
  const head = moved || 'HEAD';
  const plain = args.filter((a, k) => !a.startsWith('-') && !/^(-o|--repo|--push-option)$/.test(args[k - 1]));
  const remote = plain.shift() || 'origin';
  let specs = plain.map((p) => p.replace(/^\+/, ''));
  if (!specs.length) { if (args.includes('--tags')) return null; specs = ['HEAD']; }

  const files = new Map(); // chemin -> { moved, lines }
  const see = (f, moved, lines) => {
    const prev = files.get(f) || { lines: 0 };
    files.set(f, { moved: prev.moved || moved, lines: prev.lines + lines });
  };
  // Lit une sortie "--raw --numstat -z" (diff ou log).
  // "net" : fichiers qui different vraiment de la base ; les autres (commit puis revert) sont ignores.
  const read = (out, net) => {
    const keep = (f) => !net || net.has(f);
    const t = (out || '').split('\0');
    for (let k = 0; k < t.length; k++) {
      const raw = /^\n*:\d+ \d+ \S+ \S+ (\w)/.exec(t[k]);
      const num = /^\n*(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(t[k]);
      if (raw) { const f = t[++k]; if (keep(f)) see(f, raw[1] !== 'M', 0); }
      else if (num && keep(num[3])) see(num[3], false, (Number(num[1]) || 0) + (Number(num[2]) || 0));
    }
  };
  const opt = ['--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty', '--no-renames', '--raw', '--numstat', '-z'];

  const bases = [];
  for (const spec of specs) {
    let [src, dst] = spec.split(':');
    // Variable ou substitution ($b, $(git branch --show-current)) : on suppose la branche courante.
    if (src.includes('$')) src = 'HEAD';
    if (dst && dst.includes('$')) dst = current;
    if (!src || /^refs\/tags\//.test(src) || git(['rev-parse', '--verify', '--quiet', `refs/tags/${src}`]) !== null) continue;
    if (src === 'HEAD' || src === current) { dst = dst || current; src = head; } else dst = dst || src;
    dst = dst.replace(/^refs\/heads\//, '');
    if (!exists(src)) continue;
    // Point de depart : ce que le depot distant a deja pour la branche visee.
    const refs = [...(plain.length || done.created ? [] : [`${moved || ''}@{u}`]), `${remote}/${dst}`, 'origin/main', 'origin/master'];
    const base = refs.map((r) => git(['merge-base', r, src])).find(Boolean);
    if (!base) continue;
    bases.push(`${dst}:${base.trim()}`);
    // "git merge x && git push" : la fusion n'est pas encore faite, on compte aussi la branche fusionnee.
    const heads = [src, ...(src === head ? done.merged.filter(exists) : [])];
    // Hors de main, ce qui vient de main n'est pas le travail de la branche (son README ne compte pas).
    const notMain = /^(main|master)$/.test(dst) ? [] : ['origin/main', 'origin/master'].filter(exists);
    const diff = heads.length === 1 ? git(['diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', base.trim(), src, '--']) : null;
    read(git(['log', '--no-merges', '--format=', ...opt, ...heads, '--not', base.trim(), ...notMain, '--']),
      diff === null ? null : new Set(diff.split('\0')));
    // Un cherry-pick ne reprend que les commits nommes, pas leurs ancetres.
    const picked = src === head ? done.picked.filter((r) => r.includes('..') || exists(r)) : [];
    if (picked.length) read(git(['log', '--no-walk', '--format=', ...opt, ...picked, '--']));
  }
  if (!bases.length) return null;

  // "git commit ... && git push" : le commit n'existe pas encore, on ajoute ce qu'il contiendra.
  if (done.commit) {
    read(git(['diff', '--cached', ...opt]));
    // Comparer l'arbre de travail lance les filtres clean/process : on s'en passe si le depot en declare un.
    // La detection se fait dans le dossier meme du diff : une jonction peut mener a un autre depot.
    const filtered = (at) => /^(local|worktree)\t/m.test(git(['config', '--includes', '--show-scope', '--name-only', '--get-regexp',
      '^(filter\\..*\\.(clean|process)|lfs\\.extension\\..*\\.clean)$'], at) || '');
    const diffTree = (a, at = root) => (filtered(at) ? '' : git(['diff', ...opt, ...a], at));
    if (done.all) read(diffTree([]));
    const others = (at, spec) => (git(['ls-files', '-o', '--exclude-standard', '--full-name', '-z', ...spec], at) || '')
      .split('\0').filter(Boolean).forEach((f) => see(f, true, 0));
    if (done.untracked) others(root, []);
    const byDir = new Map();
    for (const [at, f] of done.add) byDir.set(at, [...(byDir.get(at) || []), f]);
    for (const [at, list] of byDir) {
      // Un seul chemin hors depot fait echouer l'appel groupe : on reprend alors fichier par fichier.
      const all = diffTree(['--', ...list], at);
      for (const group of all === null ? list.map((f) => [f]) : [list]) {
        read(all === null ? diffTree(['--', ...group], at) : all);
        others(at, ['--', ...group]);
      }
    }
    for (const [at, f] of done.rm) {
      (git(['ls-files', '--full-name', '-z', '--', f], at) || '').split('\0').filter(Boolean).forEach((x) => see(x, true, 0));
    }
  }
  if (!files.size) return null;

  // Les noms viennent du depot et finissent dans un message lu par Claude : ni espaces ni sauts de ligne.
  const clean = (f) => f.replace(/[^\p{L}\p{N}._/\-[\]()@+$]+/gu, '_').slice(0, 80);
  const names = (arr) => arr.slice(0, 5).map(clean).join(', ') + (arr.length > 5 ? `, +${arr.length - 5}` : '');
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

  return { root, base: bases.join(' '), reasons };
}

function main() {
  const input = JSON.parse(fs.readFileSync(0, 'utf8'));
  if (!/^(Bash|PowerShell)$/.test(input.tool_name || '') || !gitBin) return;
  const command = (input.tool_input && input.tool_input.command) || '';
  const cwd = input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const fresh = [];
  for (const push of findPushes(command, input.tool_name === 'Bash', cwd)) {
    const found = examine(push);
    if (!found || !Object.keys(found.reasons).length) continue;
    // Memoire : motifs deja signales pour ce lot (meme session, meme depot, meme point de depart).
    const key = crypto.createHash('sha1').update([input.session_id || '', found.root, found.base].join('|')).digest('hex').slice(0, 16);
    const memo = path.join(os.tmpdir(), `claude-doccheck-${key}.txt`);
    let seen = [];
    try { seen = fs.readFileSync(memo, 'utf8').split(','); } catch (e) { /* premier passage */ }
    const news = Object.keys(found.reasons).filter((r) => !seen.includes(r));
    if (!news.length) continue;
    // Sans memoire possible, le refus se repeterait sans fin : l'ecriture passe avant le refus.
    fs.writeFileSync(memo, [...seen, ...news].filter(Boolean).join(','));
    fresh.push(...news.map((r) => found.reasons[r]));
  }
  if (!fresh.length) return;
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
      permissionDecisionReason: "DOC A VERIFIER AVANT LE PUSH (rappel unique). Rien n'a ete execute, commit compris. " + fresh.join(' ')
        + " Si une mise a jour est utile, fais-la et commite-la, puis relance la commande. Sinon relance simplement la meme commande : elle passera. N'ecris rien d'inutile pour satisfaire ce rappel.",
    },
  }));
}

try { main(); } catch (e) { if (process.env.DOCCHECK_DEBUG) process.stderr.write(String(e.stack)); /* jamais bloquant */ }
process.exitCode = 0;
