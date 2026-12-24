#!/usr/bin/env node
// Hook SessionStart : injecte l'etat Git du depot comme contexte au demarrage de session.
// Mode lu dans .claude/git-mode ("branch" par defaut ou "main"). Ne bloque jamais la session.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

// Sous Windows, un nom nu ("git") est d'abord cherche dans le dossier courant : un git.exe pose la serait lance.
// On prend git.exe dans un dossier absolu du PATH ; introuvable = git absent.
const gitBin = process.platform !== 'win32' ? 'git' : (process.env.PATH || '').split(path.delimiter)
  .map((d) => d.replace(/"/g, '').trim()).filter((d) => path.isAbsolute(d))
  .map((d) => path.join(d, 'git.exe')).find((f) => fs.existsSync(f)) || null;

const emit = (text) => {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text },
  }));
  process.exit(0);
};

try {
  let input = {};
  try { input = JSON.parse(fs.readFileSync(0, 'utf8')); } catch (e) { /* stdin vide */ }
  const projectDir = process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd();
  // Git tourne dans le dossier du projet, pas dans le dossier courant de Claude (qui peut etre une archive extraite),
  // avec core.fsmonitor=false : une config de depot piegee ne lance pas de commande a chaque status.
  if (!gitBin) process.exit(0);
  let cwd = projectDir;
  const git = (args, timeout) => spawnSync(gitBin, ['-c', 'core.fsmonitor=false', ...args], { cwd, encoding: 'utf8', timeout: timeout || 5000 });
  if (git(['rev-parse', '--is-inside-work-tree']).stdout.trim() !== 'true') process.exit(0);
  // git status donne des chemins depuis la racine : s'y placer, sinon git diff les cherche au mauvais endroit.
  cwd = git(['rev-parse', '--show-toplevel']).stdout.trim() || cwd;

  // Session cloud : l'identite Git par defaut est "Claude", ce qui fait apparaitre Claude comme contributeur.
  // On la remplace (config locale du clone, jamais commitee) par celle de Mickael.
  // Une variable GIT_AUTHOR_* / GIT_COMMITTER_* definie par l'environnement l'emporterait sur la config : on le signale.
  let identityNote = '';
  if (process.env.CLAUDE_CODE_REMOTE === 'true') {
    git(['config', 'user.name', 'MickaelRod']);
    git(['config', 'user.email', '14089844+MickaelRod@users.noreply.github.com']);
    const forced = ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL'].filter((k) => process.env[k]);
    if (forced.length) identityNote = `ATTENTION : ${forced.join(', ')} defini(s) par l'environnement cloud : l'identite Git des commits reste celle de l'environnement (Claude) malgre la config du depot. Signale-le a Mickael avant de commiter.`;
  }

  let mode = 'branch';
  try {
    const m = fs.readFileSync(path.join(projectDir, '.claude', 'git-mode'), 'utf8').trim();
    if (m === 'main' || m === 'branch') mode = m;
  } catch (e) { /* defaut */ }

  const branch = git(['branch', '--show-current']).stdout.trim() || '(HEAD detache)';
  const fetched = git(['fetch', '-q', 'origin'], 8000).status === 0;

  let sync = 'synchronisation avec GitHub non verifiee (fetch impossible)';
  if (fetched) {
    const r = git(['rev-list', '--left-right', '--count', `origin/${branch}...HEAD`]);
    if (r.status === 0) {
      const [behind, ahead] = r.stdout.trim().split(/\s+/).map(Number);
      sync = behind === 0 && ahead === 0
        ? 'a jour avec GitHub'
        : `${behind} commit(s) de retard, ${ahead} commit(s) d'avance sur origin/${branch}`;
    } else {
      sync = `pas de branche origin/${branch} (branche locale uniquement)`;
    }
  }

  // -z : noms bruts separes par NUL (sans -z, git echappe les accents et le nom ne designe plus le fichier).
  const raw = git(['status', '--porcelain', '-z']).stdout.split('\0');
  const lines = [];
  for (let i = 0; i < raw.length; i++) {
    if (!raw[i]) continue;
    lines.push(raw[i]);
    if (/[RC]/.test(raw[i].slice(0, 2))) i++; // renommage ou copie : l'ancien nom suit dans une entree a part
  }
  // Git sous Windows (autocrlf) marque parfois "modifie" un fichier au contenu identique : on confirme par un vrai diff.
  const reallyChanged = (l) => { const f = l.slice(3); return git(['diff', '--quiet', '--no-ext-diff', '--no-textconv', '--', f]).status !== 0 || git(['diff', '--cached', '--quiet', '--no-ext-diff', '--no-textconv', '--', f]).status !== 0; };
  const tracked = lines.filter((l) => !l.startsWith('??')).filter(reallyChanged);
  const untracked = lines.filter((l) => l.startsWith('??'));
  const names = (arr) => arr.slice(0, 5).map((l) => l.slice(3).trim()).join(', ') + (arr.length > 5 ? `, +${arr.length - 5}` : '');
  const last = git(['log', '-1', '--format=%h %cs %s']).stdout.trim();

  const out = [
    `Etat Git au demarrage (${path.basename(projectDir)}) :`,
    `- Branche : ${branch} | mode du projet : ${mode === 'main' ? 'main directement (exception)' : 'branche dev-xxx par defaut, fusion vers main toujours validee par Mickael'}`,
    `- Synchronisation : ${sync}`,
    `- Fichiers suivis modifies : ${tracked.length ? `${tracked.length} (${names(tracked)})` : 'aucun'}`,
    `- Fichiers non suivis : ${untracked.length ? `${untracked.length} (${names(untracked)})` : 'aucun'}`,
    `- Dernier commit : ${last || 'aucun'}`,
  ];

  if (identityNote) out.unshift(identityNote);

  // Projet prevu pour le local : avertir si la session tourne dans le cloud.
  // Le fichier .claude/local-only contient la raison (a commiter pour etre visible dans le cloud).
  if (process.env.CLAUDE_CODE_REMOTE === 'true') {
    try {
      const why = fs.readFileSync(path.join(projectDir, '.claude', 'local-only'), 'utf8').trim();
      out.unshift(`ATTENTION : cette session tourne dans le CLOUD, mais ce projet est prevu pour le LOCAL. ${why || ''} Signale-le a Mickael des ton premier message et propose de continuer en local (ou en local avec controle a distance) si la tache en depend.`);
    } catch (e) { /* projet utilisable dans le cloud */ }
  }

  const alerts = [];
  if (mode === 'branch' && /^(main|master)$/.test(branch)) alerts.push('Mode branche mais la branche courante est main : creer une branche dev-xxx avant toute modification.');
  if (fetched && /de retard/.test(sync) && !/^0 commit/.test(sync)) alerts.push('Le depot est en retard sur GitHub : faire un pull (avance rapide) avant de modifier, et verifier que les fichiers non suivis ne sont pas en conflit avec les commits entrants.');
  if (tracked.length) alerts.push('Des modifications non commitees existent deja : ne pas les melanger a la tache demandee, et les signaler a Mickael.');
  if (alerts.length) out.push('Alertes : ' + alerts.join(' '));

  emit(out.join('\n'));
} catch (e) {
  process.exit(0); // ne jamais bloquer le demarrage de session
}
