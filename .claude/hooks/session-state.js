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
  const git = (args, timeout) => spawnSync(gitBin, ['-c', 'core.fsmonitor=false', ...args], { cwd: projectDir, encoding: 'utf8', timeout: timeout || 5000 });
  if (git(['rev-parse', '--is-inside-work-tree']).stdout.trim() !== 'true') process.exit(0);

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

  const fetched = git(['fetch', '-q', 'origin'], 8000).status === 0;

  // Mode main en session cloud : la session demarre sur une branche claude/... qu'on ne pousse jamais
  // (seul main est pousse). Le hook Stop de l'environnement cloud compare la branche courante a
  // origin/<branche> et reclamerait sans fin un push de claude/... : on bascule donc sur main
  // (suivie sur origin/main), ou il ne signale que le travail reellement absent de GitHub.
  // Seulement si c'est sans risque : arbre propre et aucun commit de claude/... absent d'origin/main.
  let switchNote = '';
  const startBranch = git(['branch', '--show-current']).stdout.trim();
  const hasOriginMain = git(['rev-parse', '-q', '--verify', 'refs/remotes/origin/main']).status === 0;
  if (mode === 'main' && process.env.CLAUDE_CODE_REMOTE === 'true' && fetched && startBranch.startsWith('claude/') && !hasOriginMain) {
    // Depot dont la branche principale n'est pas main (master...) ou distant vide : rien vers quoi basculer.
    switchNote = `Reste sur ${startBranch} : pas de branche origin/main sur GitHub (branche principale autrement nommee ?). Verifier avec Mickael ou pousser le travail.`;
  } else if (mode === 'main' && process.env.CLAUDE_CODE_REMOTE === 'true' && fetched && startBranch.startsWith('claude/')) {
    const hasCommit = git(['rev-parse', '-q', '--verify', 'HEAD']).status === 0;
    const clean = git(['status', '--porcelain', '--untracked-files=no']).stdout.trim() === '';
    const merged = git(['merge-base', '--is-ancestor', 'HEAD', 'origin/main']).status === 0;
    const hasMain = git(['rev-parse', '-q', '--verify', 'refs/heads/main']).status === 0;
    const mainBehind = !hasMain || git(['merge-base', '--is-ancestor', 'main', 'origin/main']).status === 0;
    if (hasCommit && clean && merged && mainBehind) {
      const ok = hasMain
        ? git(['checkout', '-q', 'main']).status === 0 && git(['merge', '-q', '--ff-only', 'origin/main']).status === 0
        : git(['checkout', '-q', '-b', 'main', 'origin/main']).status === 0;
      if (ok) {
        git(['branch', '-q', '--set-upstream-to=origin/main', 'main']);
        switchNote = `Session basculee de ${startBranch} vers main (mode main) : commiter sur main et pousser main.`;
      } else {
        // Ex. fichier non suivi en conflit avec un fichier de origin/main : on revient a la branche de depart.
        if (git(['branch', '--show-current']).stdout.trim() !== startBranch) git(['checkout', '-q', startBranch]);
        switchNote = `Reste sur ${startBranch} : bascule vers main refusee par git (fichier non suivi en conflit ?). Le hook Stop de l'environnement reclamera un push de cette branche : ne pas la pousser, integrer le travail dans main.`;
      }
    } else {
      switchNote = `Reste sur ${startBranch} : ${!hasCommit ? 'branche sans commit' : !clean ? 'modifications non commitees' : !merged ? 'commits absents de origin/main' : 'main local a diverge de origin/main'}. Le hook Stop de l'environnement reclamera un push de cette branche : ne pas la pousser, integrer le travail dans main.`;
    }
  }
  const branch = git(['branch', '--show-current']).stdout.trim() || '(HEAD detache)';

  let sync = 'synchronisation avec GitHub non verifiee (fetch impossible)';
  if (branch === '(HEAD detache)') {
    sync = 'HEAD detache, synchronisation non applicable';
  } else if (fetched) {
    // Branche amont reelle si elle existe (main suivie sur origin/main...), sinon origin/<branche>.
    const upstream = git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']).stdout.trim() || `origin/${branch}`;
    const r = git(['rev-list', '--left-right', '--count', `${upstream}...HEAD`]);
    if (r.status === 0) {
      const [behind, ahead] = r.stdout.trim().split(/\s+/).map(Number);
      sync = behind === 0 && ahead === 0
        ? 'a jour avec GitHub'
        : `${behind} commit(s) de retard, ${ahead} commit(s) d'avance sur ${upstream}`;
    } else {
      sync = `pas de branche ${upstream} (branche locale uniquement)`;
    }
  }

  // Sortie -z : noms bruts, sans guillemets ni echappement ; renommage "XY nouveau\0ancien\0".
  // Chemins relatifs a la racine, comme ceux de git diff --name-only (cwd en sous-dossier compris).
  const raw = (git(['status', '--porcelain', '-z']).stdout || '').split('\0');
  const entries = [];
  for (let k = 0; k < raw.length; k++) {
    if (!raw[k]) continue;
    entries.push({ untracked: raw[k].startsWith('??'), file: raw[k].slice(3) });
    if (/^[RC]/.test(raw[k])) k++;
  }
  // Git sous Windows (autocrlf) marque parfois "modifie" un fichier au contenu identique : on
  // confirme par un vrai diff, en deux appels pour tout le depot (un par fichier serait lent).
  const diffNames = (extra) => (git(['diff', ...extra, '--no-ext-diff', '--no-textconv', '--name-only', '-z']).stdout || '').split('\0').filter(Boolean);
  const changed = new Set([...diffNames([]), ...diffNames(['--cached'])]);
  const tracked = entries.filter((x) => !x.untracked && changed.has(x.file)).map((x) => x.file);
  const untracked = entries.filter((x) => x.untracked).map((x) => x.file);
  const names = (arr) => arr.slice(0, 5).join(', ') + (arr.length > 5 ? `, +${arr.length - 5}` : '');
  const last = git(['log', '-1', '--format=%h %cs %s']).stdout.trim();

  const out = [
    `Etat Git au demarrage (${path.basename(projectDir)}) :`,
    `- Branche : ${branch} | mode du projet : ${mode === 'main' ? 'main directement (exception)' : 'branche dev-xxx par defaut, fusion vers main toujours validee par Mickael'}`,
    `- Synchronisation : ${sync}`,
    `- Fichiers suivis modifies : ${tracked.length ? `${tracked.length} (${names(tracked)})` : 'aucun'}`,
    `- Fichiers non suivis : ${untracked.length ? `${untracked.length} (${names(untracked)})` : 'aucun'}`,
    `- Dernier commit : ${last || 'aucun'}`,
  ];

  if (switchNote) out.push(`- ${switchNote}`);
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
