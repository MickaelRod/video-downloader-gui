#!/usr/bin/env node
// Hook Stop : affiche a l'utilisateur (message non bloquant) :
//  1. le travail non sauvegarde : fichiers modifies non commites, fichiers non suivis, commits non pousses
//     (un seul rappel par etat et par session ; .claude/status-ignore = prefixes de chemins a ne pas signaler) ;
//  2. un rappel de point d'etape quand la session dure depuis 3 h (puis 6 h, 9 h...).
//     Un hook ne voit pas la duree de la session : on la reconstitue depuis le premier evenement Stop. Si plus de
//     90 minutes s'ecoulent sans activite, le compteur repart de zero (session laissee ouverte la nuit).
//     L'inactivite se mesure entre la fin d'une reponse (Stop) et le message suivant (UserPromptSubmit, meme
//     script) : un long tour de travail n'est pas pris pour une pause. Sans ce second evenement configure,
//     repli sur l'ecart entre deux Stop.
//     Pas de rappel de duree sans session_id (et rappel Git non memorise : il s'affiche a chaque tour).
//     Fichiers d'etat dans le dossier temporaire, purges au bout de 7 jours.
//     Tests : CLAUDE_STOP_TEST=1 et CLAUDE_STOP_NOW=<horodatage ms> simulent l'horloge.
// Ne bloque jamais, ne relance jamais Claude.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const THRESHOLD_MS = 3 * 3600 * 1000; // point d'etape toutes les 3 h
const IDLE_RESET_MS = 90 * 60 * 1000; // inactivite qui remet le compteur a zero
const PURGE_AFTER_MS = 7 * 24 * 3600 * 1000; // age des fichiers d'etat temporaires supprimes

// Sous Windows, un nom nu ("git") est d'abord cherche dans le dossier courant : un git.exe pose la serait lance.
// On prend git.exe dans un dossier absolu du PATH ; introuvable = git absent.
const gitBin = process.platform !== 'win32' ? 'git' : (process.env.PATH || '').split(path.delimiter)
  .map((d) => d.replace(/"/g, '').trim()).filter((d) => path.isAbsolute(d))
  .map((d) => path.join(d, 'git.exe')).find((f) => fs.existsSync(f)) || null;

try {
  let input = {};
  try { input = JSON.parse(fs.readFileSync(0, 'utf8')); } catch (e) { process.exit(0); }
  if (input.stop_hook_active) process.exit(0);

  const projectDir = process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd();
  const sid = String(input.session_id || 'sans-session').replace(/[^\w-]/g, '');
  const key = `${sid}-${Buffer.from(projectDir).toString('hex').slice(-16)}`;

  // --- 1. Duree de la session
  // Horloge simulee pour les tests seulement (CLAUDE_STOP_TEST=1) : une variable oubliee seule ne fige pas le compteur.
  const now = (process.env.CLAUDE_STOP_TEST === '1' && Number(process.env.CLAUDE_STOP_NOW)) || Date.now();
  const timeFile = path.join(os.tmpdir(), `claude-time-${key}.json`);
  const readTime = () => { try { return JSON.parse(fs.readFileSync(timeFile, 'utf8')); } catch (e) { return null; } };
  // Fichiers d'etat des sessions passees (claude-time-*, claude-stop-*) : supprimes au bout de 7 jours.
  // Lance seulement au premier evenement d'une session, pour ne pas parcourir le dossier temporaire a chaque tour.
  const purgeOldState = () => {
    const dir = os.tmpdir();
    let names = [];
    try { names = fs.readdirSync(dir); } catch (e) { return; }
    for (const name of names) {
      if (!/^claude-(time-[\w-]+-[0-9a-f]+\.json|stop-[\w-]+-[0-9a-f]+\.txt)$/.test(name)) continue;
      const f = path.join(dir, name);
      try { if (fs.statSync(f).mtimeMs < now - PURGE_AFTER_MS) fs.unlinkSync(f); } catch (e) { /* deja supprime ou verrouille */ }
    }
  };
  // Purge apres une ecriture reussie : si l'etat ne s'ecrit pas, on ne reparcourt pas le dossier a chaque tour.
  const writeTime = (st) => {
    const first = !fs.existsSync(timeFile);
    try { fs.writeFileSync(timeFile, JSON.stringify(st)); if (first) purgeOldState(); } catch (e) { /* ignore */ }
  };

  if (input.hook_event_name === 'UserPromptSubmit') {
    if (!input.session_id) process.exit(0);
    // Nouveau message : la pause depuis la derniere reponse remet-elle le compteur a zero ?
    // Aucune sortie : sur cet evenement, le texte ecrit serait ajoute au contexte de Claude.
    const prev = readTime();
    const st = prev && now - prev.last <= IDLE_RESET_MS ? prev : { start: now, last: now, n: 0 };
    st.last = now;
    st.prompts = true;
    writeTime(st);
    process.exit(0);
  }

  const timeReminder = () => {
    // Sans identifiant de session, toutes les sessions du projet partageraient le meme compteur : pas de rappel.
    if (!input.session_id) return '';
    const prev = readTime();
    let st = { start: now, last: now, n: 0 };
    // Avec UserPromptSubmit, l'inactivite est deja jugee a chaque message ; sinon, entre deux Stop.
    if (prev && (prev.prompts || now - prev.last <= IDLE_RESET_MS)) st = prev;
    st.last = now;
    const n = Math.floor((now - st.start) / THRESHOLD_MS);
    let msg = '';
    if (n > st.n) {
      const hours = Math.round(((now - st.start) / 3600000) * 10) / 10;
      msg = `Session active depuis environ ${hours} h : bon moment pour un point d'etape (committer, mettre la doc a jour, faire un compte-rendu) ou reprendre dans une nouvelle session.`;
      st.n = n;
    }
    writeTime(st);
    return msg;
  };

  // --- 2. Travail non sauvegarde
  const gitReminder = () => {
    // Git tourne dans le dossier du projet, pas dans le dossier courant de Claude (qui peut etre une archive extraite),
    // avec core.fsmonitor=false : une config de depot piegee ne lance pas de commande a chaque status.
    if (!gitBin) return '';
    const git = (args) => spawnSync(gitBin, ['-c', 'core.fsmonitor=false', ...args], { cwd: projectDir, encoding: 'utf8', timeout: 8000 });
    if (git(['rev-parse', '--is-inside-work-tree']).stdout.trim() !== 'true') return '';

    let ignore = [];
    try {
      ignore = fs.readFileSync(path.join(projectDir, '.claude', 'status-ignore'), 'utf8')
        .split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    } catch (e) { /* aucun fichier a ignorer */ }

    const branch = git(['branch', '--show-current']).stdout.trim() || '(HEAD detache)';
    // Sortie -z : noms bruts, sans guillemets ni echappement (accents, tabulations).
    // Renommage : "XY nouveau\0ancien\0", l'ancien nom est saute.
    const raw = (git(['status', '--porcelain', '-z']).stdout || '').split('\0');
    const lines = [];
    for (let k = 0; k < raw.length; k++) {
      const l = raw[k];
      if (!l) continue;
      lines.push({ untracked: l.startsWith('??'), file: l.slice(3) });
      if (/^[RC]/.test(l)) k++;
    }
    const kept = lines.filter((x) => !ignore.some((p) => x.file.startsWith(p)));
    // Git sous Windows (autocrlf) marque parfois "modifie" un fichier au contenu identique : on
    // confirme par un vrai diff, en deux appels pour tous les fichiers (un par fichier serait lent).
    const diffNames = (extra) => (git(['diff', ...extra, '--no-ext-diff', '--no-textconv', '--name-only', '-z']).stdout || '').split('\0').filter(Boolean);
    const changed = new Set([...diffNames([]), ...diffNames(['--cached'])]);
    const modified = kept.filter((x) => !x.untracked && changed.has(x.file)).map((x) => x.file);
    const untracked = kept.filter((x) => x.untracked).map((x) => x.file);

    let ahead = 0;
    const up = git(['rev-list', '--count', '@{u}..HEAD']);
    if (up.status === 0) ahead = Number(up.stdout.trim()) || 0;
    else if ((git(['remote']).stdout || '').trim()) {
      // Pas de branche amont (branche jamais poussee, HEAD detache) : commits absents de toute branche distante.
      const loc = git(['rev-list', '--count', 'HEAD', '--not', '--remotes']);
      if (loc.status === 0) ahead = Number(loc.stdout.trim()) || 0;
    }

    const dirty = modified.length || untracked.length || ahead;
    // Sans identifiant de session, le memo serait partage entre sessions (l'une masquerait le rappel de l'autre) :
    // on ne memorise rien, le rappel s'affiche a chaque tour.
    if (input.session_id) {
      const memo = path.join(os.tmpdir(), `claude-stop-${key}.txt`);
      const fingerprint = JSON.stringify([branch, modified, untracked, ahead]);
      const last = fs.existsSync(memo) ? fs.readFileSync(memo, 'utf8') : '';
      // Reecrit meme a l'identique : la date du fichier suit le dernier Stop, la purge epargne une session active.
      try { fs.writeFileSync(memo, dirty ? fingerprint : ''); } catch (e) { /* ignore */ }
      if (dirty && fingerprint === last) return '';
    }
    if (!dirty) return '';

    const names = (arr) => arr.slice(0, 4).join(', ') + (arr.length > 4 ? `, +${arr.length - 4}` : '');
    const parts = [];
    if (modified.length) parts.push(`${modified.length} fichier(s) modifie(s) non commite(s) (${names(modified)})`);
    if (untracked.length) parts.push(`${untracked.length} fichier(s) non suivi(s) (${names(untracked)})`);
    if (ahead) parts.push(`${ahead} commit(s) non pousse(s) sur ${branch}`);
    return 'Rappel : ' + parts.join(', ') + '.';
  };

  // Chaque rappel isole : une erreur dans l'un (git absent...) n'empeche pas l'autre.
  const safe = (f) => { try { return f(); } catch (e) { return ''; } };
  const messages = [safe(gitReminder), safe(timeReminder)].filter(Boolean);
  if (messages.length) process.stdout.write(JSON.stringify({ systemMessage: messages.join(' ') }));
} catch (e) {
  process.exit(0); // jamais bloquant
}
