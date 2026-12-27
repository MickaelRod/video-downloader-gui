#!/usr/bin/env node
// Garde-fou PreToolUse (Bash et PowerShell) : bloque les commandes destructrices,
// demande confirmation avant toute fusion/push vers main (mode "branch").
// Mode lu dans .claude/git-mode : "branch" (defaut) ou "main" (exception).
// En cas d'erreur interne du hook ou d'entree illisible : demande confirmation (jamais de
// passage silencieux).
// Filet de securite best-effort : un alias git ou un script intermediaire le contourne. Les
// formes shell qu il ne sait pas suivre (accolades, $'\\x..', shell lisant stdin...) demandent confirmation.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

// Sous Windows, un nom nu ("git") est d'abord cherche dans le dossier courant : un git.exe pose la serait lance.
// On prend git.exe dans un dossier absolu du PATH ; introuvable = branche inconnue (traitee comme main).
const gitBin = process.platform !== 'win32' ? 'git' : (process.env.PATH || '').split(path.delimiter)
  .map((d) => d.replace(/"/g, '').trim()).filter((d) => path.isAbsolute(d))
  .map((d) => path.join(d, 'git.exe')).find((f) => fs.existsSync(f)) || null;

const decide = (decision, reason) => {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: decision,
      permissionDecisionReason: reason,
    },
  }));
  process.exit(0);
};

// PowerShell : traduit la commande vers une forme que l'analyse shell ci-dessous comprend.
function psVersShell(texte) {
  return texte.replace(/\r\n/g, '\n')
    // Here-strings : corps garde (message de commit a verifier), guillemets internes retires.
    .replace(/@'\n([\s\S]*?)\n'@/g, (m, corps) => "'" + corps.replace(/'/g, ' ') + "'")
    .replace(/@"\n([\s\S]*?)\n"@/g, (m, corps) => '"' + corps.replace(/"/g, ' ') + '"')
    // Accent grave = echappement (et non substitution) ; en fin de ligne = continuation.
    .replace(/`\n/g, ' ').replace(/`(["'])/g, '').replace(/`(.)/g, '$1')
    // \ n'echappe rien : c'est un separateur de chemin.
    .replace(/\\/g, '/')
    // $x = commande -> commande
    .replace(/(^|[\s;{(])\$[\w:.]+\s*\+?=(?!=)/g, '$1;')
    // HEAD@{1} et ${VAR} sont des mots ; les autres accolades delimitent un bloc.
    .replace(/[@$]\{[^{}]*\}/g, '_').replace(/[{}]/g, ' ; ');
}

// Decoupe une commande shell en commandes simples (tableaux de mots, guillemets retires),
// en un seul passage lineaire : pas d'expression reguliere a retour arriere (une commande
// longue ne doit pas faire expirer le hook, ce qui laisserait passer la commande).
// Gere : guillemets simples et doubles, echappements, continuation de ligne (\ + retour),
// separateurs ; & | && || ( ) et retour a la ligne, $( ), `...`, commentaires, heredocs.
// Les substitutions $( ) et `...` sont analysees comme des commandes a part entiere.
// Chaque heredoc est rattache a sa commande (corps analyse si la commande est un shell).
// Formes que le parseur ne suit pas (profondeur depassee, $'\x..', case dans $( ), heredoc
// sans fin...) : signalees ici, le hook demande alors confirmation au lieu de laisser passer.
const doubts = [];
// $'...' : vrai si un echappement (\x72, \u0072, \162, \cA) produit une lettre, un chiffre ou
// un "-", c'est-a-dire sert a deguiser un mot ; \0, \033[1m, \n, \t sont des idiomes courants.
function disguises(body) {
  const re = /\\(?:x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|U([0-9a-fA-F]{1,8})|([0-7]{1,3})|c(.))/g;
  let m;
  while ((m = re.exec(body))) {
    if (m[5] !== undefined) return true;
    const code = m[1] ? parseInt(m[1], 16) : m[2] ? parseInt(m[2], 16) : m[3] ? parseInt(m[3], 16) : parseInt(m[4], 8);
    if (/[A-Za-z0-9-]/.test(String.fromCodePoint(Math.min(code, 0x10ffff)))) return true;
  }
  return false;
}

function parseShell(src, depth, out) {
  const segs = out || [];
  scan(src, 0, depth, segs, false);
  return segs;
}

// Analyse src a partir de start et ajoute les commandes trouvees a segs. Avec untilParen,
// s'arrete a la ")" qui ferme une substitution $( ) et renvoie l'indice qui la suit : le
// contenu d'une substitution passe ainsi par les memes regles (heredocs, guillemets,
// commentaires) que le reste, une apostrophe dans un heredoc ne fausse plus sa fin.
function scan(src, start, depth, segs, untilParen) {
  if (depth > 6) { doubts.push('imbrication trop profonde'); return src.length; }
  let parens = 0; // ( ) de sous-shell ouvertes dans cette substitution
  let seg = { words: [], heredocs: [] };
  let word = '';
  let inWord = false;
  const pending = []; // heredocs en attente de leur corps : { delim, strip, seg }
  // Cible de redirection en attente : 'drop' (> fichier, 2>&1 : pas un argument de la
  // commande) ou 'here' (<<< chaine : traitee comme un heredoc de la commande).
  let redir = null;
  let unq = ''; // partie du mot hors guillemets : seule elle subit le developpement d'accolades
  const endWord = () => {
    if (inWord) {
      if (redir === 'here') seg.heredocs.push(word);
      else if (redir !== 'drop') {
        seg.words.push(word);
        if (/(^|[^$])\{[^{}]*(,|\.\.)[^{}]*\}/.test(unq)) seg.brace = true; // ${VAR:-a..b} n'en est pas
      }
      redir = null;
    }
    word = ''; unq = ''; inWord = false;
  };
  const endSeg = () => { endWord(); redir = null; if (seg.words.length) segs.push(seg); seg = { words: [], heredocs: [] }; };
  // Heredoc ouvert sans retour a la ligne avant la fin : corps absent, rien a juger.
  const flushPending = () => { if (pending.length) doubts.push('heredoc sans corps'); pending.length = 0; };
  // Debut de redirection : un descripteur colle (2>, {fd}>) n'est pas un mot de la commande.
  const startRedir = (kind) => {
    if (inWord && /^(\d+|\{\w+\})$/.test(word)) { word = ''; inWord = false; }
    endWord();
    redir = kind;
  };
  // Substitution $( ... ) a partir de l'indice qui suit "$(" : renvoie l'indice apres ")".
  const readParen = (i) => {
    const before = segs.length;
    const end = scan(src, i, depth + 1, segs, true);
    if (segs.slice(before).some((x) => x.words[0] === 'case')) doubts.push('case dans une substitution');
    return end;
  };
  // $(( )) a partir de son "$" : arithmetique, << y est un decalage et non un heredoc ;
  // seules les $( ) internes s'executent. Renvoie l'indice qui suit la ")" fermante.
  const readArith = (i) => {
    let d = 0; let k = i + 1;
    for (; k < src.length; k++) { if (src[k] === '(') d++; else if (src[k] === ')' && --d === 0) break; }
    const body = src.slice(i + 3, Math.max(i + 3, k - 1));
    if (body.includes('$(') || body.includes('`')) parseShell(body.replace(/<</g, ' '), depth + 1, segs);
    return k + 1;
  };
  const scanSubstitutions = (body) => {
    for (let k = 0; k < body.length; k++) {
      if (body[k] === '\\') { k++; continue; }
      if (body[k] === '$' && body[k + 1] === '(') k = scan(body, k + 2, depth + 1, segs, true) - 1;
      else if (body[k] === '`') {
        let e = k + 1;
        while (e < body.length && body[e] !== '`') { if (body[e] === '\\') e++; e++; }
        parseShell(body.slice(k + 1, e), depth + 1, segs);
        k = e;
      }
    }
  };
  const readBacktick = (i) => {
    const start = i;
    while (i < src.length && src[i] !== '`') { if (src[i] === '\\') i++; i++; }
    parseShell(src.slice(start, i), depth + 1, segs);
    return i + 1;
  };

  let i = start;
  while (i < src.length) {
    const c = src[i];
    if (c === '\\') {
      if (src[i + 1] === '\n') { i += 2; continue; } // continuation de ligne
      if (src[i + 1] === '\r' && src[i + 2] === '\n') { i += 3; continue; }
      word += src[i + 1] || ''; inWord = true; i += 2; continue;
    }
    if (c === '$' && (src[i + 1] === "'" || src[i + 1] === '"')) {
      // $'...' (sequences \x.. a decoder) et $"..." : le $ ne fait pas partie du mot.
      if (src[i + 1] === "'") {
        const j = src.indexOf("'", i + 2);
        // \n, \t, \\ sont courants (IFS=$'\n') ; \x41, \u0041, \101, \cA servent a deguiser un mot.
        if (disguises(src.slice(i + 2, j < 0 ? src.length : j))) doubts.push("chaine $'...' avec echappements");
      }
      i++; continue;
    }
    if (c === "'") {
      const j = src.indexOf("'", i + 1);
      if (j < 0) doubts.push('guillemet non ferme');
      const end = j < 0 ? src.length : j;
      word += src.slice(i + 1, end); inWord = true; i = end + 1; continue;
    }
    if (c === '"') {
      i++; inWord = true;
      while (i < src.length && src[i] !== '"') {
        // Entre guillemets doubles, \ n'echappe que $ ` " \ et le retour a la ligne
        // (C:\Git\cmd\git.exe garde ses barres obliques).
        if (src[i] === '\\' && i + 1 < src.length) {
          if (src[i + 1] !== '\n') word += /[$`"\\]/.test(src[i + 1]) ? src[i + 1] : '\\' + src[i + 1];
          i += 2; continue;
        }
        if (src[i] === '$' && src[i + 1] === '(' && src[i + 2] === '(') { i = readArith(i); word += '$(())'; continue; }
        if (src[i] === '$' && src[i + 1] === '(') { i = readParen(i + 2); word += '$()'; continue; }
        if (src[i] === '`') { i = readBacktick(i + 1); word += '``'; continue; }
        word += src[i]; i++;
      }
      if (i >= src.length) doubts.push('guillemet non ferme');
      i++; continue;
    }
    if (c === '$' && src[i + 1] === '(' && src[i + 2] === '(') { i = readArith(i); word += '$(())'; inWord = true; continue; }
    if (c === '$' && src[i + 1] === '(') { i = readParen(i + 2); word += '$()'; inWord = true; continue; }
    if (c === '`') { i = readBacktick(i + 1); word += '``'; inWord = true; continue; }
    if (c === '#' && !inWord) { while (i < src.length && src[i] !== '\n') i++; continue; }
    if (c === '<' && src[i + 1] === '<' && src[i + 2] === '<') { startRedir('here'); i += 3; continue; }
    if (c === '<' && src[i + 1] === '<') {
      endWord();
      let j = i + 2;
      const strip = src[j] === '-';
      if (strip) j++;
      while (src[j] === ' ' || src[j] === '\t') j++;
      let delim = '';
      let quoted = false;
      while (j < src.length && !/[\s;&|<>()]/.test(src[j])) {
        if (src[j] !== '"' && src[j] !== "'" && src[j] !== '\\') delim += src[j];
        else quoted = true;
        j++;
      }
      if (delim) pending.push({ delim, strip, seg, quoted });
      if (pending.length > 50) doubts.push('trop de heredocs');
      i = j; continue;
    }
    if (c === '\n') {
      endSeg();
      i++;
      // Corps des heredocs ouverts sur la ligne qui vient de se terminer.
      for (let p = 0; p < pending.length; p++) {
        const h = pending[p];
        const lines = [];
        while (i < src.length) {
          let e = src.indexOf('\n', i);
          if (e < 0) e = src.length;
          const line = src.slice(i, e).replace(/\r$/, '');
          i = e + 1;
          if ((h.strip ? line.replace(/^\t+/, '') : line) === h.delim) { h.closed = true; break; }
          lines.push(line);
        }
        // Sans ligne de fin, ce n'etait sans doute pas un heredoc (1 << EOF en arithmetique) :
        // les lignes avalees seraient executees par bash sans avoir ete jugees.
        if (!h.closed) doubts.push('heredoc sans ligne de fin');
        h.seg.heredocs.push(lines.join('\n'));
        // Delimiteur sans guillemets (<<EOF) : bash execute les $( ) et `...` du corps,
        // quelle que soit la commande (git commit -F - <<EOF compris).
        if (!h.quoted) scanSubstitutions(lines.join('\n'));
      }
      pending.length = 0;
      continue;
    }
    if (c === '&' && src[i + 1] === '>') { startRedir('drop'); i += src[i + 2] === '>' ? 3 : 2; continue; } // &> &>>
    if (c === '>' || c === '<') {
      // > >> >| >& <& <> : la cible (fichier ou descripteur) n'est pas un argument de la commande.
      if (c === '<' && src[i + 1] === '(') { endWord(); i++; continue; } // <( ) : substitution de processus
      if (c === '>' && src[i + 1] === '(') { endWord(); i++; continue; }
      startRedir('drop');
      i++;
      if (/[>|&]/.test(src[i]) && !(c === '<' && src[i] === '|')) i++;
      continue;
    }
    if (c === ')' && untilParen && parens === 0) { endSeg(); flushPending(); return i + 1; }
    if (c === '(') parens++;
    if (c === ')' && parens > 0) parens--;
    if (c === ';' || c === '&' || c === '|' || c === '(' || c === ')') { endSeg(); i++; continue; }
    // \r ne separe les mots que juste avant \n (fin de ligne Windows) ; ailleurs bash le garde.
    if (c === ' ' || c === '\t' || (c === '\r' && src[i + 1] === '\n')) { endWord(); i++; continue; }
    word += c; unq += c; inWord = true; i++;
  }
  endSeg();
  flushPending();
  if (untilParen) doubts.push('substitution $( ) non fermee');
  return i;
}

function main() {
  let input = {};
  try { input = JSON.parse(fs.readFileSync(0, 'utf8')); } catch (e) { decide('ask', 'Hook guard-git : entree illisible, confirmation requise par precaution.'); }
  if (input.tool_name && input.tool_name !== 'Bash' && input.tool_name !== 'PowerShell') process.exit(0);
  // PowerShell (Windows) : meme analyse, apres traduction (psVersShell).
  const isPS = input.tool_name === 'PowerShell';
  const command = (input.tool_input && input.tool_input.command) || '';
  const raw = isPS ? psVersShell(command) : command;
  if (!raw) process.exit(0);

  const projectDir = process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd();
  const cwd = input.cwd || projectDir;

  let mode = 'branch';
  try {
    const m = fs.readFileSync(path.join(projectDir, '.claude', 'git-mode'), 'utf8').trim();
    if (m === 'main' || m === 'branch') mode = m;
  } catch (e) { /* defaut : branch */ }

  // Ligne Co-Authored-By qui cite Claude ou Anthropic. Recherche lineaire, ligne par ligne :
  // la regex equivalente /Co-Authored-By:[^\n]*claude/ est quadratique sur une ligne piegee.
  const coAuthorClaude = (text) => text.toLowerCase().split('\n').some((line) => {
    // "co-authored-by:" (message) ou "co-authored-by=" (git commit --trailer).
    const i = line.indexOf('co-authored-by');
    return i >= 0 && /^\s*[:=]/.test(line.slice(i + 14)) && /claude|anthropic/.test(line.slice(i));
  });


  const currentBranch = () => {
    try {
      // Ici le dossier courant est le bon : c'est la que la commande controlee va s'executer.
      if (!gitBin) return null;
      return execFileSync(gitBin, ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch (e) { return null; }
  };
  // Branche inconnue => prudence : on la traite comme main.
  const onMain = () => { const b = currentBranch(); return b === null || /^(main|master)$/.test(b); };

  // Nom de commande sans chemin ni extension (/bin/rm, C:\Git\bin\git.exe -> rm, git).
  const base = (t) => t.replace(/^.*[\\/]/, '').replace(/\.exe$/i, '');
  const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
  const PS_SHELLS = new Set(['powershell', 'pwsh', 'cmd', 'iex', 'invoke-expression']);
  const PS_REMOVE = /^(remove-item|ri|del|erase|rd|rmdir)$/i;
  const WATCHED = new Set(['git', 'gh', 'rm', 'eval', 'find', 'remove-item', ...SHELLS, ...PS_SHELLS]);
  // Mots-cles shell en tete de commande (if true; then rm -rf x; fi) et prefixes qui lancent
  // la commande suivante (sudo, env X=1, xargs...).
  const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '{', '}', 'time', 'coproc']);
  const WRAPPERS = new Set(['sudo', 'doas', 'env', 'command', 'exec', 'nohup', 'nice', 'timeout', 'stdbuf', 'xargs', 'builtin', 'parallel', 'watch', 'uv']);

  // Commandes simples a juger, y compris celles passees a un shell (bash -c "...", eval,
  // heredoc donne a bash) et celles lancees par find -exec.
  const commands = [];
  // Garde-fou contre les entrees piegees : au-dela, le reste n'est plus examine.
  const MAX_COMMANDS = 2000;
  let truncated = false;
  const allHeredocs = [];
  const visit = (words, heredocs, depth, braced) => {
    allHeredocs.push(...heredocs);
    let t = words.slice();
    for (;;) {
      if (KEYWORDS.has(t[0])) { const k = t.shift(); if (k === 'time') while (/^-/.test(t[0] || '')) t.shift(); }
      else if (t[0] === 'function') t.splice(0, 2); // function nom { ... }
      else break;
    }
    // Developpement d'accolades ({rm,-rf,x}, rm -{r,f} x) : non simule, confirmation demandee.
    // braced : accolade hors guillemets dans le segment (un message "renommer {a,b}" n'en est pas).
    if (braced && t.length && (/[{}]/.test(t[0]) || /^(rm|git|gh)$/.test(base(t[0])))) {
      doubts.push("developpement d'accolades");
    }
    // env -S 'cmd args' / --split-string : la chaine est une commande a part entiere.
    if (t.length && base(t[0]) === 'env') {
      t.forEach((w, k) => {
        let v = null;
        if (w === '-S' || w === '--split-string') v = t[k + 1];
        else if (/^-S./.test(w)) v = w.slice(2);
        else if (w.startsWith('--split-string=')) v = w.slice(15);
        if (v) parseShell(v, depth + 1, []).forEach((x) => visit(x.words, x.heredocs, depth + 1, x.brace));
      });
    }
    if (t.length && (WRAPPERS.has(base(t[0])) || /^\w+=/.test(t[0]))) {
      const k = t.findIndex((w) => WATCHED.has(base(w)));
      t = k < 0 ? [] : t.slice(k);
    }
    if (!t.length) return;
    if (commands.length >= MAX_COMMANDS) { truncated = true; return; }
    // $git push, quand le chemin de git est range dans une variable PowerShell.
    if (/^\$(git|gh)(exe|bin|path|cmd)?$/i.test(t[0])) t[0] = /^\$gh/i.test(t[0]) ? 'gh' : 'git';
    t[0] = base(t[0]).toLowerCase(); // Git, Remove-Item : PowerShell et Windows ignorent la casse
    commands.push(t);
    if (depth > 6) { doubts.push('imbrication trop profonde'); return; }
    // powershell -Command "...", cmd /c "...", iex "..." : on juge la commande lancee, entre
    // guillemets (mot qui contient une espace) ou non (a partir du premier nom surveille).
    if (PS_SHELLS.has(t[0])) {
      const inner = t.slice(1).filter((w) => /\s/.test(w));
      const k = t.findIndex((w, i) => i > 0 && !/\s/.test(w) && (WATCHED.has(base(w).toLowerCase()) || PS_REMOVE.test(base(w))));
      if (k > 0) visit(t.slice(k), [], depth + 1);
      inner.forEach((w) => parseShell(psVersShell(w), 0, []).forEach((s) => visit(s.words, s.heredocs, depth + 1)));
      if (/^(iex|invoke-expression)$/.test(t[0]) && (t.length === 1 || t.slice(1).some((w) => w.startsWith('$')))) {
        doubts.push('Invoke-Expression sur un contenu non lisible');
      }
      if (/^(powershell|pwsh)$/.test(t[0]) && t.some((w) => /^-e(c|n[a-z]*)?$/i.test(w))) doubts.push('commande PowerShell encodee');
    }
    if (/^(start-process|saps)$/.test(t[0]) && t.slice(1).some((w) => /^(git|gh|powershell|pwsh|cmd|bash|sh)$/i.test(base(w)))) {
      doubts.push('Start-Process lance git ou un shell');
    }
    if (SHELLS.has(t[0])) {
      const c = t.findIndex((w, k) => k > 0 && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(w));
      // Script = premier mot apres -c qui n'est pas une option (bash -c -- 'cmd').
      let sc = c + 1;
      while (c > 0 && sc < t.length && t[sc].startsWith('-')) sc++;
      if (c > 0 && t[sc] !== undefined) parseShell(t[sc], 0, []).forEach((s) => visit(s.words, s.heredocs, depth + 1, s.brace));
      heredocs.forEach((h) => parseShell(h, 0, []).forEach((s) => visit(s.words, s.heredocs, depth + 1, s.brace)));
      // Shell qui lit son entree standard (echo cmd | bash, bash -s) : contenu non visible ici.
      if (c < 0 && !heredocs.length && !t.slice(1).some((w) => !w.startsWith('-'))) {
        doubts.push("shell qui lit des commandes sur l'entree standard");
      }
    }
    if (t[0] === 'eval') parseShell(t.slice(1).join(' '), 0, []).forEach((s) => visit(s.words, s.heredocs, depth + 1, s.brace));
    if (t[0] === 'find') {
      // Parcours sequentiel : chaque -exec va jusqu'a son terminateur, puis on reprend apres.
      // (Revisiter les -exec suivants depuis chaque find imbrique serait exponentiel.)
      for (let k = 1; k < t.length; k++) {
        if (!/^-(exec|execdir|ok|okdir)$/.test(t[k])) continue;
        let e = k + 1;
        while (e < t.length && t[e] !== ';' && t[e] !== '+') e++;
        visit(t.slice(k + 1, e), [], depth + 1);
        k = e;
      }
    }
  };
  parseShell(raw, 0, []).forEach((s) => visit(s.words, s.heredocs, 0, s.brace));

  // Option longue abregee : git et GNU rm acceptent un prefixe non ambigu (--del pour --delete).
  const longPrefix = (f, full, min) => f.length >= min && full.startsWith(f.replace(/=.*$/, ''));
  const shortHas = (f, letters) => /^-[a-zA-Z]+$/.test(f) && [...letters].some((l) => f.includes(l));
  const isMainRef = (r) => /^(refs\/heads\/)?(main|master)$/.test(r.replace(/^\+/, '').split(':').pop());

  // Options globales de git placees avant la sous-commande et suivies d'une valeur
  // (git -C <dir> push...) : sans ce saut, la valeur serait prise pour la sous-commande.
  const GIT_OPTS_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env', '--attr-source']);
  const subIndex = (args) => {
    for (let i = 0; i < args.length; i++) {
      if (GIT_OPTS_WITH_VALUE.has(args[i])) { i++; continue; }
      if (!args[i].startsWith('-')) return i;
    }
    return -1;
  };

  // git checkout <fichier> : abandonne les modifications locales de ce fichier.
  // Arguments non-options de checkout, hors nom de branche cree (-b nom, -B nom, --orphan nom).
  const coArgs = (r) => r.filter((a, k) => !a.startsWith('-') && !/^(-b|-B|--orphan)$/.test(r[k - 1] || ''));
  const isPath = (a) => fs.existsSync(path.resolve(cwd, a));
  // Un cd ou un git -C change le dossier : les chemins ne sont plus verifiables depuis cwd.
  const movedDir = commands.some((t) => t[0] === 'cd' || t[0] === 'pushd' || (t[0] === 'git' && t.includes('-C')));
  const denies = [];
  const asks = [];

  // Aucune attribution Claude dans les commits ni les descriptions de PR (regle de Mickael).
  // Commit reconnu sur les commandes analysees (git -C x commit compris) ; texte cherche dans
  // la commande brute, ou le message figure en entier (-m, heredoc).
  // Texte examine : arguments des commandes de commit / PR et corps des heredocs (le message
  // y est souvent : -m "$(cat <<EOF ...)"), pas le reste (grep "co-authored-by" apres commit).
  const commitCmds = commands.filter((t) => {
    if (t[0] === 'git') { const a = t.slice(1); return a[subIndex(a)] === 'commit'; }
    return t[0] === 'gh' && t.includes('pr') && t.some((w) => w === 'create' || w === 'edit');
  });
  const msg = commitCmds.map((t) => t.join(' ')).concat(allHeredocs).join('\n');
  // Variables d'identite en prefixe (GIT_AUTHOR_NAME=Claude git commit) : retirees par l'analyse, donc
  // cherchees dans le texte brut.
  if (/\bGIT_(AUTHOR|COMMITTER)_(NAME|EMAIL)=["']?[^\s"']*(claude|anthropic)/i.test(raw)) {
    denies.push("BLOQUE : aucune identite Claude dans les commits (GIT_AUTHOR_*/GIT_COMMITTER_*). Garde l'identite du depot.");
  }
  if (commitCmds.length && (coAuthorClaude(msg) || /Generated with \[?Claude|Claude-Session:|noreply@anthropic\.com/i.test(msg))) {
    denies.push("BLOQUE : aucune ligne d'attribution Claude (Co-Authored-By, Generated with Claude...) dans les commits ni les PR. Retire-la et recommence.");
  }
  if (truncated) asks.push('Commande trop longue pour etre verifiee en entier par le hook : confirmation demandee.');
  if (doubts.length) asks.push('Forme shell non analysee par le hook (' + doubts[0] + ') : confirmation demandee.');
  const checkoutsMain = commands.some((t) => {
    if (t[0] !== 'git') return false;
    const a = t.slice(1); const s = subIndex(a);
    return s >= 0 && /^(checkout|switch)$/.test(a[s]) && a.slice(s + 1).some((w) => /^(origin\/)?(main|master)$/.test(w));
  });

  for (const tokens of commands) {
    const args = tokens.slice(1);

    // find -delete efface en profondeur, comme rm -rf, sauf limite aux fichiers (-type f).
    if (tokens[0] === 'find' && args.includes('-delete') && !args.some((a, k) => a === '-type' && args[k + 1] === 'f')) {
      asks.push('find -delete supprime des dossiers entiers : confirmation requise.');
    }

    // Remove-Item et ses alias PowerShell : -Recurse / -Force s'abregent (-r, -fo), casse ignoree,
    // -Force:$false = absent. rm est aussi un alias PowerShell.
    if (PS_REMOVE.test(tokens[0]) || tokens[0] === 'rm') {
      const param = (nom) => args.some((a) => {
        const p = a.toLowerCase().replace(/:.*$/, '');
        return p.length > 1 && nom.startsWith(p) && !/:\$?false$/i.test(a);
      });
      const rec = param('-recurse');
      if (rec && param('-force')) denies.push('BLOQUE : Remove-Item -Recurse -Force interdit par le hook. Supprime a la main ou demande une alternative ciblee.');
      else if (rec) asks.push('Remove-Item -Recurse supprime un dossier entier : confirmation requise.');
      // cmd /c "rd /s /q dossier"
      const opts = args.join(' ');
      if (tokens[0] !== 'rm' && /(^|\s|\/q)\/s\b/i.test(opts) && /(^|\s|\/s)\/q\b/i.test(opts)) {
        denies.push('BLOQUE : rd /s /q et del /s /q interdits par le hook. Supprime a la main ou demande une alternative ciblee.');
      }
    }

    if (tokens[0] === 'rm') {
      const end = args.indexOf('--');
      // En PowerShell, seuls -rf, -r -f... comptent ici (-Force contient un r).
      const flags = (end < 0 ? args : args.slice(0, end)).filter((a) => a.startsWith('-') && (!isPS || /^(-[rRfvid]{1,5}|--.*)$/.test(a)));
      const rec = flags.some((f) => shortHas(f, 'rR') || longPrefix(f, '--recursive', 3));
      const frc = flags.some((f) => shortHas(f, 'f') || longPrefix(f, '--force', 3));
      if (rec && frc) denies.push('BLOQUE : rm -rf interdit par le hook. Supprime a la main ou demande une alternative ciblee.');
      // rm -r sans -f efface tout autant en shell non interactif.
      else if (rec) asks.push('rm -r supprime un dossier entier : confirmation requise.');
    }

    if (tokens[0] !== 'git' && tokens[0] !== 'gh') continue;
    const subIdx = subIndex(args);
    const sub = subIdx >= 0 ? args[subIdx] : undefined;
    const rest = args.slice(subIdx + 1);

    // git accepte toute abreviation non ambigue d'une option longue des 3 caracteres (--h, --m).
    if (tokens[0] === 'git' && sub === 'reset' && rest.some((a) => longPrefix(a, '--hard', 3))) {
      denies.push('BLOQUE : git reset --hard interdit par le hook.');
    }

    // Configuration passee en ligne (git -c ...) qui transforme un push ordinaire en mirror,
    // en push force, ou qui definit un alias.
    if (tokens[0] === 'git') {
      const cfg = [];
      args.slice(0, subIdx < 0 ? args.length : subIdx).forEach((a, k, all) => {
        if (a === '-c' || a === '--config-env') cfg.push(all[k + 1] || '');
        else if (a.startsWith('--config-env=')) cfg.push(a.slice(13));
      });
      if (cfg.some((v) => /^remote\..*\.mirror/i.test(v) || /^remote\..*\.push=\+/i.test(v) || /^alias\./i.test(v))) {
        denies.push('BLOQUE : git -c remote.*.mirror / remote.*.push=+ / alias.* interdit par le hook.');
      }
    }

    // git clean -f avec -x efface aussi les fichiers ignores (.env, .venv) sans retour possible.
    // Identite Claude posee pour un commit (git -c user.name=Claude, git config user.email ...anthropic) :
    // meme regle que pour les lignes d'attribution.
    if (tokens[0] === 'git' && (args.some((a) => /^user\.(name|email)=.*(claude|anthropic)/i.test(a))
        || (sub === 'config' && rest.some((a) => /^user\.(name|email)$/i.test(a)) && rest.some((a) => /claude|anthropic/i.test(a))))) {
      denies.push("BLOQUE : aucune identite Claude dans les commits (user.name / user.email). Garde l'identite du depot.");
    }

    // Pertes difficiles a rattraper : reecriture d'historique, purge du reflog, worktree force.
    if (tokens[0] === 'git' && (sub === 'filter-branch' || sub === 'filter-repo'
        || (sub === 'reflog' && /^(expire|delete)$/.test(rest[0] || ''))
        || (sub === 'gc' && rest.some((a) => a.startsWith('--prune')))
        || (sub === 'worktree' && rest[0] === 'remove' && rest.some((a) => a === '--force' || shortHas(a, 'f'))))) {
      asks.push('Commande git qui peut perdre de l historique ou du travail (' + sub + ') : confirmation requise.');
    }

    if (tokens[0] === 'git' && sub === 'clean') {
      const fl = rest.filter((a) => a.startsWith('-'));
      const force = fl.some((f) => shortHas(f, 'f') || longPrefix(f, '--force', 3));
      if (force && fl.some((f) => shortHas(f, 'xX'))) denies.push('BLOQUE : git clean -x interdit par le hook (efface .env et .venv).');
      else if (force) asks.push('git clean -f supprime les fichiers non suivis : confirmation requise.');
    }

    // Abandon de modifications ou de commits locaux non pousses : confirmation.
    if (tokens[0] === 'git' && (
      (sub === 'checkout' && (rest.includes('--') || rest.includes('.')
        // git checkout <ref> <chemin> ; <chemin> seul s'il existe (fichier ou dossier) ou,
        // apres un cd / git -C, s'il a l'allure d'un chemin (extension, /final).
        || coArgs(rest).length > 1
        || coArgs(rest).some((a) => isPath(a) || (movedDir && /\.\w+$|\/$/.test(a)))
        || rest.some((a) => a === '--force' || shortHas(a, 'fB') || a === '--discard-changes')))
      || (sub === 'switch' && rest.some((a) => a === '--force' || a === '--force-create' || shortHas(a, 'fC') || a === '--discard-changes'))
      || (sub === 'restore' && (!rest.some((a) => a === '--staged' || shortHas(a, 'S'))
        || rest.some((a) => a === '--worktree' || shortHas(a, 'W'))))
      || (sub === 'branch' && (rest.some((a) => shortHas(a, 'DMCf') || a === '--force')
        || (rest.some((a) => a === '--delete' || shortHas(a, 'd')) && rest.some((b) => b === '--force' || shortHas(b, 'f')))))
      || (sub === 'stash' && /^(clear|drop)$/.test(rest[0] || ''))
      || (sub === 'update-ref' && rest.some((a) => a === '-d' || a === '--stdin')))) {
      asks.push('Commande git qui peut perdre du travail local (' + sub + ') : confirmation requise.');
    }

    if (tokens[0] === 'git' && sub === 'push') {
      const flags = rest.filter((a) => a.startsWith('-'));
      // Valeurs d'options (-o ci.skip, --repo x) : ni depot distant ni branche.
      const refs = rest.filter((a, k) => !a.startsWith('-') && !/^(-o|--push-option|--repo|--receive-pack|--exec)$/.test(rest[k - 1] || ''));
      if (flags.some((f) => /^--force/.test(f) || longPrefix(f, '--force', 3) || shortHas(f, 'f')) || refs.some((r) => r.startsWith('+'))) {
        denies.push('BLOQUE : push --force interdit par le hook.');
      }
      // --mirror et --prune suppriment aussi des branches distantes.
      // Exception (demande de Mickael, 2026-12-27) : branches dev* nommees une a une, avec confirmation.
      const purge = flags.some((f) => ['--mirror', '--prune'].some((o) => longPrefix(f, o, 3)));
      const delFlag = flags.some((f) => shortHas(f, 'd') || longPrefix(f, '--delete', 3));
      const colon = refs.filter((r) => /^:\S+/.test(r)).map((r) => r.slice(1));
      if (purge || delFlag || colon.length) {
        const targets = delFlag ? refs.slice(1) : colon;
        const devOnly = !purge && targets.length > 0 && targets.every((r) => /^(refs\/heads\/)?dev[\w.\/-]*$/.test(r));
        if (devOnly) asks.push('Suppression de branche distante (' + targets.join(', ') + ') : confirmation requise.');
        else denies.push('BLOQUE : suppression de branche distante interdite par le hook (sauf branches dev*, nommees explicitement).');
      }
      if (mode === 'branch') {
        const explicit = refs.slice(1); // refs[0] = remote
        const all = flags.some((f) => longPrefix(f, '--all', 4) || longPrefix(f, '--branches', 4));
        const toMain = all || (explicit.length
          ? explicit.some((r) => isMainRef(r) || r.includes('*') || (/^(HEAD|@)$/.test(r) && onMain()))
          : onMain());
        if (toMain) asks.push('Push vers main (= mise en production) : confirmation requise.');
      }
    }

    if (tokens[0] === 'git' && sub === 'merge' && mode === 'branch' && (onMain() || checkoutsMain)) {
      asks.push('Fusion vers main (= mise en production) : confirmation requise.');
    }

    // gh pr [-R depot] merge : options courtes groupees acceptees par gh (-sd).
    const prArgs = rest.filter((a, k) => !/^(-R|--repo)$/.test(a) && !/^(-R|--repo)$/.test(rest[k - 1] || ''));
    if (tokens[0] === 'gh' && sub === 'pr' && prArgs[0] === 'merge') {
      if (prArgs.some((a) => /^-[a-zA-Z]*d[a-zA-Z]*$/.test(a) || a === '--delete-branch'
          || (a.startsWith('--delete-branch=') && !/=false$/i.test(a)))) {
        denies.push('BLOQUE : suppression de branche distante interdite par le hook (gh pr merge --delete-branch).');
      }
      if (mode === 'branch') asks.push('Fusion de PR (vers main) : confirmation requise.');
    }

    // gh api -X DELETE .../git/refs/... : suppression de branche par l'API.
    if (tokens[0] === 'gh' && sub === 'api') {
      const del = rest.some((a, k) => /^-XDELETE$/i.test(a) || /^--method=DELETE$/i.test(a)
        || ((a === '-X' || a === '--method') && /^DELETE$/i.test(rest[k + 1] || '')));
      if (del && rest.some((a) => a.includes('git/refs'))) {
        denies.push('BLOQUE : suppression de branche distante interdite par le hook (gh api DELETE git/refs).');
      }
      // GraphQL deleteRef / updateRef force, PATCH git/refs avec force=true : meme effet.
      if (rest.some((a) => /deleteRef|updateRefs?\b[\s\S]*force\s*:\s*true|^force=true$/i.test(a))) {
        denies.push('BLOQUE : suppression ou reecriture forcee de branche par l API GitHub interdite par le hook.');
      }
    }

    if (tokens[0] === 'gh' && sub === 'repo' && rest[0] === 'delete') {
      denies.push('BLOQUE : gh repo delete interdit par le hook.');
    }
  }

  if (denies.length) decide('deny', denies[0]);
  if (asks.length) decide('ask', asks[0]);
  process.exit(0);
}

try {
  main();
} catch (e) {
  decide('ask', 'Hook guard-git en erreur (' + e.message + ') : confirmation requise par precaution.');
}
