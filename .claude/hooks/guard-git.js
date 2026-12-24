#!/usr/bin/env node
// Garde-fou PreToolUse (Bash et PowerShell) : bloque les commandes destructrices,
// demande confirmation avant toute fusion/push vers main (mode "branch").
// Mode lu dans .claude/git-mode : "branch" (defaut) ou "main" (exception).
// En cas d'erreur interne du hook : demande confirmation (jamais de passage silencieux).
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
  const internes = []; // $(...) d'une here-string "@..."@ : execute par PowerShell
  const t = texte.replace(/\r\n/g, '\n')
    .replace(/@'\n[\s\S]*?\n'@/g, "''")
    .replace(/@"\n([\s\S]*?)\n"@/g, (m, corps) => { internes.push(...[...corps.matchAll(/\$\(([^)]*)\)/g)].map((x) => x[1])); return '""'; })
    // Accent grave = echappement (et non substitution) ; en fin de ligne = continuation.
    .replace(/`\n/g, ' ').replace(/`(["'])/g, '').replace(/`(.)/g, '$1')
    // \ n'echappe rien : c'est un separateur de chemin.
    .replace(/\\/g, '/')
    // & "C:/Program Files/Git/cmd/git.exe" push -> git.exe push
    .replace(/&\s*(["'])([^"'\n]*)\1/g, (m, q, chemin) => '; ' + chemin.split('/').pop())
    // $x = commande -> commande
    .replace(/(^|[\s;{(])\$[\w:.]+\s*\+?=(?!=)/g, '$1;')
    // HEAD@{1} et ${VAR} sont des mots ; les autres accolades delimitent un bloc.
    .replace(/[@$]\{[^{}]*\}/g, '_').replace(/[{}]/g, ' $& ');
  return [t, ...internes].join('\n');
}

try {
  main();
} catch (e) {
  decide('ask', 'Hook guard-git en erreur (' + e.message + ') : confirmation requise par precaution.');
}

function main() {
  let input = {};
  try { input = JSON.parse(fs.readFileSync(0, 'utf8')); } catch (e) { decide('ask', 'Hook guard-git : entree illisible, confirmation requise par precaution.'); }
  if (input.tool_name && !/^(Bash|PowerShell)$/.test(input.tool_name)) process.exit(0);
  const ps = input.tool_name === 'PowerShell';
  const raw = (input.tool_input && input.tool_input.command) || '';
  if (!raw) process.exit(0);

  const projectDir = process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd();
  const cwd = input.cwd || projectDir;

  let mode = 'branch';
  try {
    const m = fs.readFileSync(path.join(projectDir, '.claude', 'git-mode'), 'utf8').trim();
    if (m === 'main' || m === 'branch') mode = m;
  } catch (e) { /* defaut : branch */ }

  // Aucune attribution Claude dans les commits ni les descriptions de PR (regle de Mickael).
  // Test sur la commande brute : le message de commit y figure en entier (-m, heredoc).
  const attribution = /Co-Authored-By:[^\n]*(claude|anthropic)|Generated with \[?Claude|Claude-Session:|noreply@anthropic\.com/i.test(raw);
  const refuserAttribution = () => decide('deny', "BLOQUE : aucune ligne d'attribution Claude (Co-Authored-By, Generated with Claude...) dans les commits ni les PR. Retire-la et recommence.");
  if (attribution && /\bgit\s+commit\b|\bgh\s+pr\s+(create|edit)\b/.test(raw)) refuserAttribution();

  // Retire heredocs et chaines entre guillemets (ex. messages de commit)
  // pour ne pas declencher sur du texte.
  // Un mot seul entre guillemets est garde ("--force", "+main") : c'est un argument, pas un message.
  const sansHeredoc = (ps ? psVersShell(raw) : raw).replace(/<<-?\s*['"]?(\w+)['"]?[\s\S]*?\n\s*\1\b/g, ' ');
  // Commandes imbriquees dans une chaine : powershell -Command "...", cmd /c "...", bash -c "...", eval "...", "$(...)".
  const imbriquees = [
    ...[...sansHeredoc.matchAll(/\b(?:powershell|pwsh|cmd|iex|invoke-expression)(?:\.exe)?\b[^\n"';|]{0,300}\s(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/gi)].map((m) => psVersShell(m[1] || m[2] || '')),
    ...[...sansHeredoc.matchAll(/\b(?:(?:ba|z|da)?sh\s+(?:-\w+\s+)*-\w*c|eval)\s+(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/g)].map((m) => m[1] || m[2] || ''),
    ...[...sansHeredoc.matchAll(/"((?:[^"\\]|\\.)*)"/g)].flatMap((m) => [...m[1].matchAll(/\$\(([^)]*)\)/g)].map((x) => x[1])),
  ];
  const motSeul = (vide) => (m, contenu) => (/^[^\s"'`$;&|()]+$/.test(contenu) ? contenu : vide);
  // Substitutions hors guillemets : analysees a part et remplacees par un mot, pour ne pas couper la commande
  // qui les contient (rm $(pwd)/x -rf).
  const substitutions = [];
  const aPart = (m, contenu) => { substitutions.push(contenu); return '$_'; };
  const principal = [sansHeredoc, ...imbriquees].join('\n')
    .replace(/\\\n/g, ' ')
    .replace(/"((?:[^"\\]|\\.)*)"/g, motSeul('""'))
    .replace(/'([^']*)'/g, motSeul("''"))
    .replace(/\$\(([^()]*)\)/g, aPart)
    .replace(/`([^`]*)`/g, aPart);
  const cmd = [principal, ...substitutions].join('\n');

  // Accolade : separateur seulement si elle est isolee ({ cmd; }), pas dans HEAD@{1} ni ${VAR}.
  const segments = cmd.split(/&&|\|\||[;|&\n()`]|(?<!\S)[{}](?!\S)/).map((s) => s.trim()).filter(Boolean);

  // Retire ce qui precede la commande reelle : VAR=x, sudo, env... et le chemin (/bin/rm -> rm).
  const nettoyer = (tokens) => {
    const t = [...tokens];
    while (t.length) {
      if (/^\w+=/.test(t[0]) || /^(if|then|else|elif|do|while|until|!)$/.test(t[0])) t.shift();
      else if (/^(sudo|env|command|exec|nohup|time|xargs)$/.test(t[0].split('/').pop())) {
        t.shift();
        while (t.length && t[0].startsWith('-')) t.shift();
      } else break;
    }
    if (t.length) t[0] = t[0].split('/').pop().toLowerCase().replace(/\.exe$/, '');
    // $git push, quand le chemin de git est range dans une variable PowerShell.
    if (/^\$(git|gh)(exe|bin|path|cmd)?$/.test(t[0])) t[0] = t[0].startsWith('$gh') ? 'gh' : 'git';
    // powershell -Command git push..., cmd /c rd... : on juge la commande lancee.
    if (/^(powershell|pwsh|cmd)$/.test(t[0])) {
      const k = t.findIndex((w, i) => i > 0 && /^(git|gh|rm|remove-item|ri|del|erase|rd|rmdir|iex|invoke-expression)(\.exe)?$/i.test(w.split('/').pop()));
      if (k > 0) return nettoyer(t.slice(k));
    }
    // Options globales de git placees avant la sous-commande (git -C dossier push).
    if (t[0] === 'git') {
      while (t.length > 1 && t[1].startsWith('-')) {
        const avecValeur = /^(-C|-c|--git-dir|--work-tree|--namespace|--config-env)$/.test(t[1]);
        t.splice(1, avecValeur ? 2 : 1);
      }
    }
    return t;
  };

  const currentBranch = () => {
    try {
      // Ici le dossier courant est le bon : c'est la que la commande controlee va s'executer.
      if (!gitBin) return null;
      return execFileSync(gitBin, ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch (e) { return null; }
  };
  // Branche inconnue => prudence : on la traite comme main.
  const onMain = () => { const b = currentBranch(); return b === null || /^(main|master)$/.test(b); };
  const isMain = (t) => /^\+?([^:]*:)?(refs\/heads\/)?(main|master)$/.test(t);

  const touchesMainViaCheckout = segments.some((s) => /^git\s+(checkout|switch)\b.*\b(main|master)\b/.test(nettoyer(s.split(/\s+/)).join(' ')));

  // Une confirmation n'est emise qu'a la fin : un blocage plus loin dans la commande l'emporte.
  let demande = '';
  const demander = (raison) => { demande = demande || raison; };

  for (const seg of segments) {
    const tokens = nettoyer(seg.split(/\s+/));
    if (!tokens.length) continue;

    // rm -rf (toutes variantes de flags)
    if (tokens[0] === 'rm' && !ps) {
      const flags = tokens.slice(1).filter((t) => t.startsWith('-')).join(' ');
      const rec = /--recursive/.test(flags) || /(^|\s)-[a-zA-Z]*[rR]/.test(flags);
      const frc = /--force/.test(flags) || /(^|\s)-[a-zA-Z]*f/.test(flags);
      if (rec && frc) decide('deny', 'BLOQUE : rm -rf interdit par le hook. Supprime a la main ou demande une alternative ciblee.');
    }

    // Remove-Item et ses alias : parametres abregeables (-r, -fo), casse ignoree, -Force:$false = absent.
    if (/^(remove-item|ri|rm|del|erase|rd|rmdir)$/.test(tokens[0])) {
      const a = tokens.slice(1);
      const param = (nom) => a.some((x) => {
        const p = x.toLowerCase().replace(/:.*$/, '');
        return p.length > 1 && nom.startsWith(p) && !/:\$?false$/i.test(x);
      });
      if ((param('-recurse') && param('-force')) || (ps && a.some((x) => /^-(rf|fr)$/i.test(x)))) {
        decide('deny', 'BLOQUE : Remove-Item -Recurse -Force interdit par le hook. Supprime a la main ou demande une alternative ciblee.');
      }
      // cmd /c "rd /s /q dossier"
      if (tokens[0] !== 'rm' && /(^|\s|\/q)\/s\b/i.test(a.join(' ')) && /(^|\s|\/s)\/q\b/i.test(a.join(' '))) {
        decide('deny', 'BLOQUE : rd /s /q et del /s /q interdits par le hook. Supprime a la main ou demande une alternative ciblee.');
      }
    }

    // Formes PowerShell dont le contenu n'est pas lisible ici.
    if (/^(iex|invoke-expression)$/.test(tokens[0]) && (tokens.length === 1 || tokens.slice(1).some((x) => x.startsWith('$')))) {
      demander('Invoke-Expression sur un contenu que le hook ne peut pas lire : confirmation requise.');
    }
    if (/^(powershell|pwsh)$/.test(tokens[0]) && tokens.some((x) => /^-e(c|n[a-z]*)?$/i.test(x))) {
      demander('PowerShell avec une commande encodee : confirmation requise.');
    }
    if (/^(start-process|saps)$/.test(tokens[0]) && tokens.slice(1).some((x) => /^(git|gh|powershell|pwsh|cmd|bash|sh)(\.exe)?$/i.test(x.split('/').pop()))) {
      demander('Start-Process lance git ou un shell, arguments non analyses par le hook : confirmation requise.');
    }

    if (tokens[0] !== 'git' && tokens[0] !== 'gh') continue;
    const args = tokens.slice(1);
    const sub = args.find((a) => !a.startsWith('-'));

    // git -C dossier commit, & "...git.exe" commit : formes que le test sur la commande brute ne voit pas.
    if (attribution && (tokens[0] === 'git' ? sub === 'commit' : sub === 'pr' && /^(create|edit)$/.test(args[1] || ''))) refuserAttribution();

    if (tokens[0] === 'git' && sub === 'reset' && args.includes('--hard')) {
      decide('deny', 'BLOQUE : git reset --hard interdit par le hook.');
    }

    if (tokens[0] === 'git' && sub === 'clean' && args.some((a) => a === '--force' || /^-[a-zA-Z]*f/.test(a))) {
      demander('git clean supprime definitivement les fichiers non suivis : confirmation requise.');
    }

    if (tokens[0] === 'git' && sub === 'push') {
      const rest = args.slice(args.indexOf('push') + 1);
      const flags = rest.filter((a) => a.startsWith('-'));
      const refs = rest.filter((a) => !a.startsWith('-'));
      if (flags.some((f) => /^--force/.test(f) || /^-[a-zA-Z]*f/.test(f)) || refs.some((r) => r.startsWith('+'))) {
        decide('deny', 'BLOQUE : push --force interdit par le hook.');
      }
      if (flags.some((f) => /^--(mirror|prune)$/.test(f))) {
        decide('deny', 'BLOQUE : push --mirror et --prune interdits par le hook (ils suppriment des branches distantes).');
      }
      if (flags.some((f) => f === '-d' || f === '--delete') || refs.some((r) => /^:\S+/.test(r))) {
        decide('deny', 'BLOQUE : suppression de branche distante interdite par le hook.');
      }
      if (mode === 'branch') {
        const explicit = refs.slice(1); // refs[0] = remote
        const toMain = explicit.length
          ? explicit.some(isMain)
          : onMain() || flags.some((f) => /^--(all|branches)$/.test(f));
        if (toMain) demander('Push vers main (= mise en production) : confirmation requise.');
      }
    }

    if (tokens[0] === 'git' && sub === 'merge' && mode === 'branch') {
      if (onMain() || touchesMainViaCheckout) {
        demander('Fusion vers main (= mise en production) : confirmation requise.');
      }
    }

    if (tokens[0] === 'gh' && sub === 'pr' && args.includes('merge') && mode === 'branch') {
      demander('Fusion de PR (vers main) : confirmation requise.');
    }
  }

  if (demande) decide('ask', demande);
  process.exit(0);
}
