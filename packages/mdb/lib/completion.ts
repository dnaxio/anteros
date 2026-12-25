/**
 * `mdb completion bash|zsh|fish` — a shell completion script generated from the
 * command tree (the same tree commander builds, so it never drifts).
 */

import { MdbError } from "./errors";

export type CompletionShell = "bash" | "zsh" | "fish";
export const COMPLETION_SHELLS: CompletionShell[] = ["bash", "zsh", "fish"];

export type CompletionCommand = { name: string; subcommands: string[] };

export function parseCompletionShell(raw: string): CompletionShell {
    const shell = String(raw ?? "").trim().toLowerCase();
    if (!COMPLETION_SHELLS.includes(shell as CompletionShell)) {
        throw new MdbError(
            `unsupported shell '${raw}' — expected one of ${COMPLETION_SHELLS.join(", ")}`,
            "COMPLETION_SHELL_INVALID",
        );
    }
    return shell as CompletionShell;
}

const TOP_LEVEL = ["--config", "--help", "--version"];

export function completionScript(shell: CompletionShell, commands: CompletionCommand[]): string {
    const names = commands.map((c) => c.name);
    const withSubs = commands.filter((c) => c.subcommands.length);

    if (shell === "bash") {
        const cases = withSubs
            .map(
                (c) =>
                    `    ${c.name})\n      COMPREPLY=( $(compgen -W "${c.subcommands.join(" ")}" -- "$cur") )\n      return 0\n      ;;`,
            )
            .join("\n");
        return `# bash completion for mdb — add to ~/.bashrc:  eval "$(mdb completion bash)"
_mdb_completions() {
  local cur="\${COMP_WORDS[COMP_CWORD]}"
  if [ "\${COMP_CWORD}" -eq 1 ]; then
    COMPREPLY=( $(compgen -W "${names.join(" ")} ${TOP_LEVEL.join(" ")}" -- "$cur") )
    return 0
  fi
  case "\${COMP_WORDS[1]}" in
${cases}
  esac
}
complete -F _mdb_completions mdb
`;
    }

    if (shell === "zsh") {
        const subcases = withSubs
            .map((c) => `    ${c.name}) _values 'subcommand' ${c.subcommands.join(" ")} ;;`)
            .join("\n");
        return `#compdef mdb
# zsh completion for mdb — add to ~/.zshrc:  eval "$(mdb completion zsh)"
_mdb() {
  local -a commands
  commands=(
${names.map((n) => `    '${n}'`).join("\n")}
  )
  if (( CURRENT == 2 )); then
    _describe 'command' commands
    return
  fi
  case "\${words[2]}" in
${subcases}
  esac
}
compdef _mdb mdb
`;
    }

    // fish
    const lines = [`# fish completion for mdb — save to ~/.config/fish/completions/mdb.fish:  mdb completion fish > ~/.config/fish/completions/mdb.fish`];
    for (const command of commands) {
        lines.push(`complete -c mdb -n "__fish_use_subcommand" -a "${command.name}"`);
        for (const sub of command.subcommands) {
            lines.push(`complete -c mdb -n "__fish_seen_subcommand_from ${command.name}" -a "${sub}"`);
        }
    }
    return lines.join("\n") + "\n";
}
