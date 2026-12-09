// `rex-pack wt init zsh`: a `wt` shell function that can change the shell's folder, plus `_wt` completion.

// SAFETY: the function never evals rex-pack output. rex-pack writes a bare path into a temp file the
// function made (and removes in `always`), and the shell only ever passes that path to `builtin cd --`.
const WT_FUNCTION = `wt() {
  local tmp target prev rc=0 json=0 is_cleanup=0
  local -a wt_args cmd
  tmp=$(command mktemp "\${TMPDIR:-/tmp}/rex-pack-wt.XXXXXX") || return 1
  {
    case "\${1-}" in
      cleanup)
        is_cleanup=1
        REX_PACK_WT_DIRECTIVE_FILE="$tmp" command rex-pack wt "$@"
        rc=$?
        ;;
      ''|list|ls|init|help|-h|--help)
        REX_PACK_WT_DIRECTIVE_FILE="$tmp" command rex-pack wt "$@"
        rc=$?
        ;;
      *)
        wt_args=("$1")
        shift
        while (( $# )); do
          case "$1" in
            --from)
              if (( $# < 2 )); then wt_args+=("$1"); shift; break; fi
              wt_args+=("$1" "$2")
              shift 2
              ;;
            --from=*|--no-cd|-h|--help) wt_args+=("$1"); shift ;;
            --json) json=1; wt_args+=("$1"); shift ;;
            --) shift; break ;;
            *) break ;;
          esac
        done
        cmd=("$@")
        if (( json && \${#cmd} )); then
          command rex-pack wt "\${wt_args[@]}" -- "\${cmd[@]}"
          return $?
        fi
        if (( \${#cmd} )) && { (( \${wt_args[(Ie)--no-cd]} )) || [[ -n "\${WT_NO_CD-}" && "\${WT_NO_CD-}" != 0 && "\${WT_NO_CD-}" != false ]]; }; then
          command rex-pack wt "\${wt_args[@]}" -- "\${cmd[@]}"
          return $?
        fi
        REX_PACK_WT_DIRECTIVE_FILE="$tmp" command rex-pack wt "\${wt_args[@]}"
        rc=$?
        ;;
    esac
    (( rc == 0 )) || return $rc
    target=$(<"$tmp")
    [[ -n "$target" ]] || return 0
    prev="$PWD"
    builtin cd -- "$target" || return 1
    if (( is_cleanup )); then
      unset WT_PREV_DIR
    elif [[ "$prev" != "$PWD" ]]; then
      export WT_PREV_DIR="$prev"
    fi
    (( \${#cmd} )) || return 0
    "\${cmd[@]}"
    return $?
  } always {
    command rm -f -- "$tmp"
  }
}

rex-pack() {
  if [[ "\${1-}" == "wt" ]]; then
    shift
    wt "$@"
    return $?
  fi
  command rex-pack "$@"
}`;

const WT_COMPLETION = `_wt() {
  local -a subcmds wts branches
  subcmds=(
    'list:list worktrees with pull requests and rex-pack jobs'
    'ls:list worktrees'
    'cleanup:remove a worktree and its branch'
    'init:print shell integration'
    'help:show usage'
  )
  wts=(\${(f)"$(command git worktree list --porcelain 2>/dev/null | command awk '
    /^worktree / { n++; if (n > 1) { p = substr($0, 10); sub(/.*[/]/, "", p); print p } }
    n > 1 && /^branch refs[/]heads[/]/ { print substr($0, 19) }')"})
  branches=(\${(f)"$(command git for-each-ref --format='%(refname:short)' refs/heads 2>/dev/null)"})
  if (( CURRENT == 2 )); then
    _describe -t subcommands 'subcommand' subcmds
    compadd -J worktrees -X 'worktree' -a wts
    compadd -J branches -X 'branch' -a branches
    return
  fi
  case "$words[2]" in
    list|ls) compadd -- --json --no-color --ascii ;;
    cleanup) compadd -- -f --force --merged --dry-run --no-cd --json; compadd -a wts ;;
    init) (( CURRENT == 3 )) && compadd zsh ;;
    help|-h|--help) ;;
    *)
      if [[ "$words[CURRENT-1]" == --from ]]; then
        compadd -a branches
      else
        compadd -- --from --no-cd --json --
        _command_names -e
      fi
      ;;
  esac
}
if (( $+functions[compdef] )); then compdef _wt wt; fi`;

/** The zsh snippet `eval "$(rex-pack wt init zsh)"` loads. */
export function renderZshInit(): string {
  const header = [
    "# rex-pack wt shell integration for zsh. Load it after compinit in ~/.zshrc so _wt completion registers:",
    '#   eval "$(rex-pack wt init zsh)"',
  ].join("\n");
  return `${header}\n${WT_FUNCTION}\n\n${WT_COMPLETION}\n`;
}
