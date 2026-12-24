#!/usr/bin/env node
// Hook Stop : affiche a l'utilisateur (message non bloquant) :
//  1. le travail non sauvegarde : fichiers modifies non commites, fichiers non suivis, commits non pousses
//     (un seul rappel par etat et par session ; .claude/status-ignore = prefixes de chemins a ne pas signaler) ;
//  2. un rappel de point d'etape quand la session dure depuis 3 h (puis 6 h, 9 h...).
//     Un hook ne voit pas la duree de la session : on la reconstitue depuis le premier evenement Stop. Si plus de
//     90 minutes s'ecoulent entre la fin d'un tour et le message suivant de l'utilisateur (lu dans le transcript),
//     le compteur repart de zero (session laissee ouverte la nuit). Un tour long ne compte pas comme inactivite.
//     Pas de rappel de duree sans session_id (et rappel Git non memorise : il s'affiche a chaque tour).
//     Fichiers d'etat dans le dossier temporaire, purges 7 jours apres leur dernier Stop.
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

  // Git tourne dans le dossier du projet, pas dans le dossier courant de Claude (qui peut etre une archive extraite).
  const projectDir = process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd();
  const sid = String(input.session_id || 'sans-session').replace(/[^\w-]/g, '');
  const key = `${sid}-${Buffer.from(projectDir).toString('hex').slice(-16)}`;

  // Heure du dernier vrai message de l'utilisateur (debut du tour qui se termine), lue dans la fin du transcript.
  // L'inactivite se mesure entre le Stop precedent et ce message, pas jusqu'a la fin du tour : un tour de plus de
  // 90 min (tache autonome) ne remet donc pas le compteur a zero.
  // Renvoie un horodatage, -Infinity si le tour a commence avant la fin lue (tour tres long), null si illisible.
  const turnStart = () => {
    const tp = input.transcript_path;
    if (!tp) return null;
    let text;
    try {
      const fd = fs.openSync(tp, 'r');
      try {
        const size = fs.fstatSync(fd).size;
        const len = Math.min(size, 4 * 1024 * 1024);
        const buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, size - len);
        text = buf.toString('utf8');
      } finally { fs.closeSync(fd); }
    } catch (e) { return null; }
    const lines = text.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"user"')) continue;
      let e;
      try { e = JSON.parse(lines[i]); } catch (err) { continue; } // premiere ligne tronquee
      if (e.type !== 'user' || e.isMeta || e.isSidechain || !e.timestamp) continue;
      const c = e.message && e.message.content;
      if (Array.isArray(c) && c.some((x) => x && x.type === 'tool_result')) continue;
      const t = Date.parse(e.timestamp);
      if (!Number.isNaN(t)) return t;
    }
    return -Infinity;
  };

  // Fichiers d'etat des sessions passees (claude-time-*, claude-stop-*) : supprimes au bout de 7 jours.
  // Lance seulement au premier Stop d'une session, pour ne pas parcourir le dossier temporaire a chaque tour.
  // Le motif ne retient que les noms ecrits par ce hook (cle = session + fin du chemin du projet en hexadecimal).
  const purgeOldState = (now) => {
    const dir = os.tmpdir();
    const limit = now - PURGE_AFTER_MS;
    let names = [];
    try { names = fs.readdirSync(dir); } catch (e) { return; }
    for (const name of names) {
      if (!/^claude-(time-[\w-]+-[0-9a-f]+\.json|stop-[\w-]+-[0-9a-f]+\.txt)$/.test(name)) continue;
      const f = path.join(dir, name);
      try { if (fs.statSync(f).mtimeMs < limit) fs.unlinkSync(f); } catch (e) { /* deja supprime ou verrouille */ }
    }
  };

  // --- 1. Duree de la session
  const timeReminder = () => {
    // Sans identifiant de session, toutes les sessions du projet partageraient le meme compteur : pas de rappel.
    if (!input.session_id) return '';
    // Horloge simulee pour les tests seulement, et seulement si CLAUDE_STOP_TEST=1 (une variable oubliee seule
    // ne fige pas le compteur).
    const fake = process.env.CLAUDE_STOP_TEST === '1' ? Number(process.env.CLAUDE_STOP_NOW) : 0;
    const now = fake || Date.now();
    const file = path.join(os.tmpdir(), `claude-time-${key}.json`);
    let st = { start: now, last: now, n: 0 };
    let first = false;
    try {
      const s = JSON.parse(fs.readFileSync(file, 'utf8'));
      const ts = turnStart();
      const resumedAt = ts === null ? now : Math.min(now, ts);
      if (resumedAt - s.last <= IDLE_RESET_MS) st = s;
    } catch (e) { first = e.code === 'ENOENT'; /* premier evenement de la session (ou fichier illisible) */ }
    st.last = now;
    const n = Math.floor((now - st.start) / THRESHOLD_MS);
    let msg = '';
    if (n > st.n) {
      const hours = Math.round(((now - st.start) / 3600000) * 10) / 10;
      msg = `Session active depuis environ ${hours} h : bon moment pour un point d'etape (committer, mettre la doc a jour, faire un compte-rendu) ou reprendre dans une nouvelle session.`;
      st.n = n;
    }
    // Purge apres une ecriture reussie : si l'etat ne s'ecrit pas, on ne reparcourt pas le dossier a chaque tour.
    try { fs.writeFileSync(file, JSON.stringify(st)); if (first) purgeOldState(now); } catch (e) { /* ignore */ }
    return msg;
  };

  // --- 2. Travail non sauvegarde
  const gitReminder = () => {
    let cwd = projectDir;
    // stdout vaut null si git ne demarre pas (absent du PATH) : on le ramene a '' pour ne pas planter.
    const git = (args) => {
      if (!gitBin) return { status: null, stdout: '' };
      // core.fsmonitor=false : une config de depot piegee ne lance pas de commande a chaque status.
      const r = spawnSync(gitBin, ['-c', 'core.fsmonitor=false', ...args], { cwd, encoding: 'utf8', timeout: 8000 });
      return { status: r.status, stdout: r.stdout || '' };
    };
    if (git(['rev-parse', '--is-inside-work-tree']).stdout.trim() !== 'true') return '';
    // git status donne des chemins depuis la racine : s'y placer, sinon git diff les cherche au mauvais endroit.
    cwd = git(['rev-parse', '--show-toplevel']).stdout.trim() || cwd;

    let ignore = [];
    try {
      ignore = fs.readFileSync(path.join(projectDir, '.claude', 'status-ignore'), 'utf8')
        .split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    } catch (e) { /* aucun fichier a ignorer */ }

    const branch = git(['branch', '--show-current']).stdout.trim() || '(HEAD detache)';
    // -z : noms bruts separes par NUL (sans -z, git echappe les accents et le nom ne designe plus le fichier).
    const raw = git(['status', '--porcelain', '-z']).stdout.split('\0');
    let lines = [];
    for (let i = 0; i < raw.length; i++) {
      if (!raw[i]) continue;
      lines.push({ untracked: raw[i].startsWith('??'), file: raw[i].slice(3) });
      if (/[RC]/.test(raw[i].slice(0, 2))) i++; // renommage ou copie : l'ancien nom suit dans une entree a part
    }
    lines = lines.filter((x) => !ignore.some((p) => x.file.startsWith(p)));
    // Git sous Windows (autocrlf) marque parfois "modifie" un fichier au contenu identique : on confirme par un vrai diff.
    // --no-ext-diff --no-textconv : aucun programme de diff externe defini par la config du depot.
    const diffQuiet = (cached, f) => git(['diff', ...(cached ? ['--cached'] : []), '--quiet', '--no-ext-diff', '--no-textconv', '--', f]).status !== 0;
    const reallyChanged = (f) => diffQuiet(false, f) || diffQuiet(true, f);
    const modified = lines.filter((x) => !x.untracked).map((x) => x.file).filter(reallyChanged);
    const untracked = lines.filter((x) => x.untracked).map((x) => x.file);

    let ahead = 0;
    const up = git(['rev-list', '--count', '@{u}..HEAD']);
    if (up.status === 0) ahead = Number(up.stdout.trim()) || 0;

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

  // Chaque rappel est isole : une erreur dans l'un ne supprime pas l'autre.
  const safe = (fn) => { try { return fn(); } catch (e) { return ''; } };
  const messages = [safe(gitReminder), safe(timeReminder)].filter(Boolean);
  if (messages.length) process.stdout.write(JSON.stringify({ systemMessage: messages.join(' ') }));
} catch (e) {
  process.exit(0); // jamais bloquant
}
