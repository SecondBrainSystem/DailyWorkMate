import { shellPath, shellQuote } from '../ssh/connection.ts'

// Prompt marks (OSC 133;A) and folder reports (OSC 7) for shells that do not emit them, as the WSL tabs do.
// The way they are installed on a server without typing into the user's shell follows t8y2/motty (Apache-2.0):
// internal/sshconn/integration.go. The scripts themselves are this project's own.

export type PosixFamily = 'bash' | 'zsh' | 'fish' | 'other'
export function shellFamily(file: string): PosixFamily {
  const name = file.replace(/\\/g, '/').split('/').pop()!.replace(/\.exe$/i, '').replace(/^-/, '')
  return name === 'bash' || name === 'zsh' || name === 'fish' ? name : 'other'
}
/** `d` holds the folder; percent signs and URL separators must not be read as part of the address. */
const encode = 'd=${d//\\%/%25}; d=${d//\\#/%23}; d=${d//\\?/%3F}'
const mark = 'printf \'\\033]133;A\\007\''
const report = 'printf \'\\033]133;A\\007\\033]7;file://%s%s\\007\''

/** Read by `bash --rcfile`: the user's own startup files first, then the prompt hook. `pathExpression` may rewrite or clear `d`. */
export function bashStartup(options: { login: boolean; hostExpression?: string; pathExpression?: string }): string {
  const profile = options.login
    ? 'if [ -r /etc/profile ]; then . /etc/profile; fi\nif [ -r ~/.bash_profile ]; then . ~/.bash_profile; elif [ -r ~/.bash_login ]; then . ~/.bash_login; elif [ -r ~/.profile ]; then . ~/.profile; fi\n'
    : 'if [ -f ~/.bashrc ]; then . ~/.bashrc; fi\n'
  return profile + '_dailyworkmate_cwd() { local status=$? d="$PWD"; ' + (options.pathExpression ? options.pathExpression + '; if [[ -z $d ]]; then ' + mark + '; return $status; fi; ' : '') + encode + '; ' + report + ' "' + (options.hostExpression ?? '$HOSTNAME') + '" "$d"; return $status; }\n'
    // PROMPT_COMMAND may be an array (bash 5.1+); a plain assignment only replaces its first item.
    + 'PROMPT_COMMAND="_dailyworkmate_cwd${PROMPT_COMMAND:+; $PROMPT_COMMAND}"\n'
}
/** Placed as `.zshenv` in a private ZDOTDIR; it restores the user's own ZDOTDIR before zsh reads the other files. */
export function zshStartup(): string {
  return 'if [[ -n ${DWM_USER_ZDOTDIR+x} ]]; then export ZDOTDIR="$DWM_USER_ZDOTDIR"; unset DWM_USER_ZDOTDIR; else unset ZDOTDIR; fi\n'
    + '[[ -r "${ZDOTDIR:-$HOME}/.zshenv" ]] && source "${ZDOTDIR:-$HOME}/.zshenv"\n'
    + '_dailyworkmate_cwd() { local d="$PWD"; ' + encode + '; ' + report + ' "$HOST" "$d" }\n'
    + 'typeset -ga precmd_functions; precmd_functions+=(_dailyworkmate_cwd)\n'
    + 'if [[ -n ${DWM_RC_DIR-} ]]; then command rm -rf -- "$DWM_RC_DIR"; unset DWM_RC_DIR; fi\n'
}
/** For `fish --init-command`; fish 4 reports both itself, and a second report is harmless. */
export const FISH_STARTUP = "function _dailyworkmate_cwd --on-event fish_prompt; printf '\\033]133;A\\007\\033]7;file://%s%s\\007' (hostname) (string escape --style=url -- $PWD); end"

/**
 * One command for an SSH `exec` request with a terminal: it starts the account's login shell with prompt reporting.
 * Nothing is typed into the shell, so its history stays clean, and the private folder removes itself.
 * `undefined`: the shell has no integration; start it plainly.
 */
export function remoteShellCommand(shell: string, directory: string): string | undefined {
  const family = shellFamily(shell)
  if (!/^\/[\w./+-]+$/.test(shell)) return undefined
  const enter = directory && directory !== '~' ? 'cd -- ' + shellPath(directory) + ' 2>/dev/null\n' : ''
  // sshd prints the login message only for plain shell sessions.
  const motd = '[ -e "$HOME/.hushlogin" ] || cat /run/motd.dynamic /etc/motd 2>/dev/null\n'
  const temporary = 'd=$(mktemp -d "${TMPDIR:-/tmp}/dwm-shell.XXXXXXXX") || exec ' + shellQuote(shell) + ' -l\n'
  let script: string
  if (family === 'bash') {
    script = temporary + 'printf %s ' + shellQuote(bashStartup({ login: true }) + 'if [ -n "${DWM_RC_DIR-}" ]; then command rm -rf -- "$DWM_RC_DIR"; unset DWM_RC_DIR; fi\n') + ' > "$d/rc"\n'
      + enter + motd + 'DWM_RC_DIR="$d" exec ' + shellQuote(shell) + ' --rcfile "$d/rc" -i'
  } else if (family === 'zsh') {
    script = temporary + 'printf %s ' + shellQuote(zshStartup()) + ' > "$d/.zshenv"\n' + enter + motd
      + '[ -n "${ZDOTDIR+x}" ] && export DWM_USER_ZDOTDIR="$ZDOTDIR"\nDWM_RC_DIR="$d" ZDOTDIR="$d" exec ' + shellQuote(shell) + ' -l -i'
  } else if (family === 'fish') {
    script = enter + motd + 'exec ' + shellQuote(shell) + ' -l -i -C ' + shellQuote(FISH_STARTUP)
  } else return undefined
  return 'sh -c ' + shellQuote(script)
}
