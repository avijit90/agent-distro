# Support matrix: day-1 harnesses (checked 2026-12-14)

Local native evidence uses Claude Code 2.1.328, Codex CLI 0.174.0, OpenCode 1.19.5 and Pi 1.8.0. Earlier OpenCode preflight evidence used 2.4.1; its hook results are specific to that version. Gemini CLI and agy are not tested locally. This matrix describes host capabilities; it does not mean every capability has a distro adapter.

Distro currently installs Claude Code, Codex, OpenCode and Pi packages at user/project scope. Native upstream lifecycle checks and copied-folder lock replay cover these four clients. Portable hooks, command mappings, Gemini/agy adapters and release publishing are not implemented. Model-driven component execution remains distinct from installation and native listing checks.

Evidence tags:
- **T** = tested on this machine.
- **D** = official docs (links below).
- **?** = unknown, needs a test.

Scope tags:
- **U** = user.
- **P** = project.

## Locations and scopes

| Type | Claude Code | Codex | OpenCode | Gemini CLI | agy | Pi |
|---|---|---|---|---|---|---|
| **Skills** | U `~/.claude/skills` · P `.claude/skills` (D) | U `~/.agents/skills` · P `.agents/skills`, walked up to repo root (D) | U `~/.config/opencode/skills` · P `.opencode/skills`; also reads `.claude/skills` and `.agents/skills` (D) | U `~/.gemini/skills` or `~/.agents/skills` · P `.gemini/skills` or `.agents/skills`; `gemini skills install --scope user\|workspace` (D) | U `~/.gemini/config/skills` · P `.agents/skills` (D) | U `~/.pi/agent/skills`, `~/.agents/skills` · P `.pi/skills`, `.agents/skills` (D) |
| **Plugins** | Marketplace; `install --scope user\|project\|local`; pinned with `repo#ref` (T) | Installs to user; project enable via trusted `.codex/config.toml` (T); pinned with `marketplace add --ref` (T); **loads Claude-format marketplaces** (T) | JS/npm plugins; U or P via `opencode.json` `"plugins"` (T); pinned `name@1.2.0` or git `#sha` (D) | Extensions (`gemini-extension.json`); install is user-level with `--ref`; enable/disable `--scope user\|workspace` (D) | `plugin.json`; installs to user only; P only by placing it in `.agents/plugins/` by hand; **no ref pinning, no update command**; `agy plugin import claude\|<dir>` converts Claude plugins (D) | Packages (npm or git); `pi install <src>@<ref> [-l]` for U or P (D, help T) |
| **MCP** | U `~/.claude.json` · P `.mcp.json` (D) | U `config.toml` · P trusted `.codex/config.toml` (T) | `mcp.servers` in global or project `opencode.json` (D) | `mcpServers` in `~/.gemini/settings.json` or `.gemini/settings.json`; `gemini mcp add -s` (D) | U `~/.gemini/config/mcp_config.json` · P `.agents/mcp_config.json` (D) | U `~/.pi/agent/mcp.json` · P `.pi/mcp.json`; `pi mcp … -l` (D) |
| **Rules** | U `~/.claude/CLAUDE.md` · P `CLAUDE.md`, `.claude/rules/` (D) | U `~/.codex/AGENTS.md` · P `AGENTS.md`, root to cwd (D) | U `~/.config/opencode/AGENTS.md` · P `AGENTS.md`; falls back to `CLAUDE.md` (D) | U `~/.gemini/GEMINI.md` · P `GEMINI.md`; `context.fileName` can add `AGENTS.md` (D) | U `~/.gemini/config/rules/*.md` · P `.agents/rules/*.md`, `AGENTS.md`; `trigger:` frontmatter required (D) | U `~/.pi/agent/AGENTS.md` · P `AGENTS.md` or `CLAUDE.md`, walked up (D) |
| **Agents** | U `~/.claude/agents` · P `.claude/agents` (D) | U `~/.codex/agents/*.toml` · P `.codex/agents/*.toml` (D) | U `~/.config/opencode/agents` · P `.opencode/agents` (T) | U `~/.gemini/agents` · P `.gemini/agents` (D) | U `~/.gemini/config/agents` · P `.agents/agents` (D) | **None native.** Only through an extension (D) |
| **Hooks (blocking)** | `settings.json` U/P; can block (D) | `hooks.json` U / trusted P; `PreToolUse` can deny (D) | **Code only:** V2 JS permission hook `permission.hook("evaluate")` sets `effect="deny"` (T, native preflight); distro adapter pending | `settings.json` U/P; `BeforeTool` exit 2 or `deny` blocks (D) | `hooks.json` U/P; `PreToolUse` `deny`; a hook error fails open (D) | **Code only:** TS extension `tool_call` returns `{block:true}` (D) |
| **Output styles** | Native U/P (D) | Unsupported | Unsupported | Unsupported | Unsupported | Unsupported |

## Consequences for the design

1. **Every harness supports project scope** for skills, MCP and rules, and for agents and hooks wherever it has them. Plugin project scope differs:
   - native in Claude Code, OpenCode and Pi;
   - enable-only in Codex and Gemini;
   - manual placement only in agy.
2. **Version pinning** exists natively in Claude Code, Codex, OpenCode, Gemini and Pi. agy has none, so `distro` installs a versioned copy it built from a local path. Downgrading there means installing an older copy.
3. **Hooks need generated code for OpenCode and Pi.** One portable hook script plus a small JS/TS wrapper for each of those two harnesses. The other four harnesses use config files.
4. **Output styles are supported on Claude Code only.** Every other harness is `unsupported`: there is no equivalent to map to, and `distro` does not approximate one with an instruction file. Installing an output style into another target is refused.
5. **Native passthrough of Claude plugins** works on Claude Code and Codex (T). agy can import them (D). Gemini, OpenCode and Pi need conversion.

## Sources

- Codex: a Codex GPT-6.1 Terra session's fact sheet (tests on 0.172.0 plus the docs below)
  - [skills](https://learn.chatgpt.com/docs/build-skills)
  - [plugins](https://developers.openai.com/plugins/build/plugins)
  - [config](https://learn.chatgpt.com/docs/config-file/config-basic)
  - [AGENTS.md](https://learn.chatgpt.com/docs/agent-configuration/agents-md)
  - [subagents](https://learn.chatgpt.com/docs/agent-configuration/subagents)
  - [hooks](https://learn.chatgpt.com/docs/hooks)
- OpenCode:
  - [config](https://opencode.ai/docs/config)
  - [skills](https://opencode.ai/docs/skills)
  - [rules](https://opencode.ai/docs/rules)
  - [agents](https://opencode.ai/docs/agents)
  - [mcp](https://opencode.ai/docs/mcp-servers)
  - [plugins](https://opencode.ai/docs/plugins)
  - [server plugins](https://opencode.ai/docs/build/plugins/server)
- Gemini CLI:
  - [extensions](https://geminicli.com/docs/extensions/reference/)
  - [skills](https://geminicli.com/docs/cli/skills/)
  - [GEMINI.md](https://geminicli.com/docs/cli/gemini-md/)
  - [subagents](https://geminicli.com/docs/core/subagents/)
  - [hooks](https://geminicli.com/docs/hooks/reference/)
  - [mcp](https://geminicli.com/docs/tools/mcp-server/)
- agy:
  - [plugins](https://antigravity.google/docs/plugins)
  - [build plugins](https://antigravity.google/docs/build-plugins/)
  - [skills](https://antigravity.google/docs/skills)
  - [rules](https://antigravity.google/docs/rules)
  - [subagents](https://antigravity.google/docs/subagents)
  - [hooks](https://antigravity.google/docs/hooks)
  - [mcp](https://antigravity.google/docs/mcp)
- Pi: the docs bundled with `@earendil-works/pi-coding-agent` 1.8.0 (`packages.md`, `skills.md`, `configuration.md`, `mcp.md`, `extensions.md`)
