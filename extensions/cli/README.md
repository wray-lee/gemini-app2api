<p align="center">
  <img src="https://raw.githubusercontent.com/ShawTim/gemini-app2api/main/extensions/antigravity/assets/logo.png" alt="gemini-app-cli" width="112" />
</p>

# gemini-app-cli

[![npm](https://img.shields.io/npm/v/gemini-app-cli?logo=npm&label=gemini-app-cli)](https://www.npmjs.com/package/gemini-app-cli)
[![GitHub Stars](https://img.shields.io/github/stars/ShawTim/gemini-app2api?style=social)](https://github.com/ShawTim/gemini-app2api)

> Part of **[gemini-app2api](https://github.com/ShawTim/gemini-app2api)** — need multi-account pooling, automatic failover, an OpenAI-compatible Gateway, or MCP/coding-agent plugins? Star & see the [main repository](https://github.com/ShawTim/gemini-app2api).

Zero-dependency **non-interactive Unix CLI & read-only analysis harness** for Google Gemini over native HTTP/2 — no MCP server process, no interactive REPL, no shell execution, no file mutation, and zero external npm dependencies.

Use your Google Gemini subscription (**AI Pro**, **AI Ultra**, or **Free**) directly from your terminal, shell pipelines, CI scripts, or bash-enabled coding agents (**Claude Code**, **Pi**, **OpenClaw**, **OpenCode**, **Codex**) for:
- **reasoning & streaming** (`gemini-neon`, `gemini-carbon` (eligible Google AI Pro / Ultra accounts), `gemini-helium` — 256k; `gemini-auto` (legacy `gemini-helium-low` and `gemini-flash-lite` alias here) — 128k)
- **Validated JSON Schema Structured Outputs** (`--schema <file|json>`)
- **Opt-in sandboxed read-only workspace harness** (`--tools readonly` / `--tools read,grep,find,ls`) for autonomous multi-turn codebase inspection and reviews
- **File & multimodal image attachments** (`-f`/`--file`, `-i`/`--image`)
- **Google Search grounding with verified citations** (`search`), **Nano Banana image generation & editing** (`image`), **Lyria 3.5 music generation** (`music`), **Veo MP4/GIF video & image-to-video generation** (`video`), and **live quota checks** (`quota`)

## Install

```bash
npm install -g gemini-app-cli
# or run on demand without global install:
npx -y gemini-app-cli --help
```

Installs both `gemini-app` (short command) and `gemini-app-cli`.

## Quick Start

### 1. Sign in once with Google OAuth

```bash
gemini-app login
```

On a headless VPS / remote SSH box:

```bash
gemini-app login --remote
```

Credentials are saved locally with `0600` permissions at `~/.gemini-app2api-cli/auth.json`.

> Already signed in with `mcp-gemini-app` or Pi? See [Reuse Existing Auth](#reuse-existing-auth).

### 2. Run one-shot, structured, or read-only workspace commands

```bash
# Simple question (streams directly to stdout)
gemini-app ask "Explain HTTP/2 stream multiplexing in 3 bullets"

# Pipe stdin + attach local text files
git diff | gemini-app ask -f package.json -m gemini-neon "Review this diff for regressions"

# Validated JSON Schema Structured Outputs (pipe straight into jq)
gemini-app ask --schema review.schema.json "Review this diff" < patch.diff | jq .
gemini-app ask --schema '{"type":"object","properties":{"risk":{"type":"string","enum":["low","medium","high"]},"summary":{"type":"string"}},"required":["risk","summary"],"additionalProperties":false}' "Assess this change" < patch.diff

# Opt-in read-only workspace harness (autonomous read/grep/find/ls loop, 0 writes, 0 shell)
gemini-app ask --tools readonly --cwd . --verbose "Trace how OAuth token refresh works and list edge cases"

# Combine read-only workspace tools + validated JSON Schema output
gemini-app ask --tools read,grep,find --cwd . --schema audit.schema.json --json "Audit error handling in src/"

# Multimodal image inspection (up to 16 PNG/JPEG/WebP/GIF images; GIFs pass through unchanged with upstream first-frame handling)
gemini-app ask -i screenshot.png "What is broken in this layout?"

# Save output directly to a file (atomic, symlink/hard-link safe)
gemini-app ask -o review.md --tools readonly "Write a concise architecture review"

# Google Search-grounded query with verified citations
gemini-app search "Node.js 24 LTS release schedule"
gemini-app search --json "latest Playwright release notes"

# Native image generation & reference-image editing (Nano Banana)
gemini-app image "Minimalist ink drawing of a red panda coding" -a 16:9 -o panda.jpg
gemini-app image -r photo.png "Turn into watercolor style" -o watercolor.jpg
gemini-app image "App icon of a geometric compass" -o - > icon.jpg

# Native music generation (Lyria 3.5) and video generation (Veo)
gemini-app music "Upbeat 80s synthwave driving bassline" -o synthwave.mp3
gemini-app video "Slow cinematic drone shot over misty mountains at sunrise" -a 16:9 -o mountains.mp4

# Check available models and live quota
gemini-app models
gemini-app quota
```

## Read-Only Harness Security Model (`--tools`)

When `--tools` is enabled (`readonly`, `all`, or a subset of `read,grep,find,ls`), `gemini-app-cli` runs a bounded multi-turn tool loop designed for **trusted local workspaces that are not concurrently mutated by an adversarial process**:
- **Read-only only**: Never spawns shell processes (`child_process` is excluded from the package) and never creates, modifies, or deletes files.
- **Static path containment**: Paths are resolved against the canonical `--cwd` root; `..` traversal, symlinks along the path, NTFS stream names (`:`), and Win32 trailing-dot/space aliases are refused (note: this is application-level containment, not an OS container/sandbox against concurrent directory replacement).
- **Best-effort secret-file denylist**: Refuses common local secret paths case-insensitively (`.git/`, `.env*` except `.env.example`/`.sample`/`.template`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.p8`, `*.private.*`, SSH keys, `.npmrc`/`.netrc`, and `.gemini-app2api*/auth.json`). Do not rely on `--tools` as a universal credential boundary against untrusted workspaces.
- **Deterministic bounds**: `grep` uses linear-time literal substring search (no untrusted regex backtracking), `find`/`grep` globs run in polynomial time without RegExp backtracking, `--max-turns` caps turns (`1..32`, default `10`), `--timeout` enforces an overall command deadline, per-tool output is capped at `32 KiB`, and cumulative tool output is capped at `256 KiB`.

## Check for updates

Use `gemini-app check-update` or `gemini-app check-update --json` to compare the installed CLI with npm. No login is required. This does not install anything. For a global npm installation, review the release notes, then run `npm install -g gemini-app-cli@latest`.

## Commands & Flags

| Command | Description |
|---|---|
| `gemini-app ask [options] [prompt...]` | Ask Gemini with optional stdin, `-f`/`--file`, `-i`/`--image`, `--schema`, `--tools`, `--cwd`, `--max-turns`, `--verbose`, `-m`/`--model`, `-s`/`--system`, `--system-file`, `-t`/`--thinking`, `-o`/`--output`, `--stream`/`--no-stream`, `--json`, `--timeout`. |
| `gemini-app search [options] [query...]` | Run a Google Search-grounded query via Gemini Auto (`native_search`, temporary chat) with optional `-s`/`--system`, `--system-file`, `--no-sources`, `-o`/`--output`, `--json`, `--timeout`. |
| `gemini-app image [options] [prompt...]` | Generate or edit an image via Gemini Nano Banana with optional `-r`/`--reference` (up to 10), `-a`/`--aspect-ratio`, `-m`/`--model`, `-o`/`--output` (create-only path or `-` for raw stdout bytes), `--json`, `--timeout`. |
| `gemini-app music [options] [prompt...]` | Generate a full original music track via Gemini Lyria 3.5 with optional `--format <mp3\|mp4>` (default `mp3`), `--cover <path>` (1024×1024 album art), `-m`/`--model`, `-o`/`--output` (create-only path or `-` for raw stdout bytes), `--json`, `--timeout`. |
| `gemini-app video [options] [prompt...]` | Generate an original MP4 video or animated GIF via Gemini Veo / Omni 1.2 (AI Plus / Pro / Ultra; `veo` / `veo-3` / `omni` / `omni-1.2` alias the same Auto routing policy) with optional `--format <mp4\|gif>`, `-r`/`--reference <path\|url>` (up to 5 images), `--reference-video <path\|url>` (up to 1 MP4/WebM/MOV/MPEG video), `-a`/`--aspect-ratio <16:9\|9:16>`, `--thumbnail <path>`, `-m`/`--model`, `-o`/`--output` (create-only path or `-` for raw stdout bytes), `--json`, `--timeout` (default `300s`; non-temporary chat with best-effort `DeleteConversation` cleanup). |
| `gemini-app quota [--json] [--timeout <sec>]` | Print subscription tier (`Free`, `AI Plus`, `AI Pro`, `AI Ultra`) and remaining quota windows. |
| `gemini-app history [status] [--json] [--timeout <sec>]` | Read-only check of this account's Gemini Apps Activity (History) setting (`ON`, `OFF`, or `Unknown`). |
| `gemini-app models [--json]` | List available models, context windows, and capabilities. |
| `gemini-app login [--remote] [--no-accept-terms]` | Sign in via localhost OAuth (accepts native Gemini Terms on completion; pass `--no-accept-terms` for sign-in only, or `--remote` to paste redirect URL). |
| `gemini-app status` | Print auth status and token validity as JSON (exits `0` when ready, `1` when not signed in). |
| `gemini-app logout [--json]` | Remove locally stored CLI credentials. |

### Gemini History (`gemini-app history`)

```bash
gemini-app history                 # ON | OFF | Unknown (read-only)
gemini-app history status --json
```

- **Read-only diagnostic**: `gemini-app history [status]` only reads the single `bard_activity_enabled` account preference (`Unknown` means Google did not report an explicit value — absence is never treated as `OFF`). The CLI never modifies your Google account settings; manage Gemini History at [Google Gemini Activity](https://myactivity.google.com/product/gemini).
- **Why History ON matters**: when Gemini History is `OFF`, Google forces Auto model selection, so explicit models (`gemini-neon`, `gemini-helium`, `gemini-carbon`), Veo video generation, and YouTube summary will fail (`gemini-auto`, `search`, `image`, and `music` use temporary chat and still work). On `gemini-app login`, the CLI runs a bounded best-effort read-only check and prints a warning to `stderr` **only** if History is explicitly `OFF` (never to `stdout`, `--json`, or model output). Prefer a dedicated Google account for coding agents.

### Exit Codes

- `0`: Success
- `1`: Auth, upstream, network, max-turns, schema-mismatch, or incomplete response error (details on `stderr`)
- `2`: Invalid CLI usage / arguments / invalid `--schema`
- `130`: Interrupted by `SIGINT` (Ctrl-C)

## Reuse Existing Auth

### Reuse existing `mcp-gemini-app` or Pi `auth.json` (read-only)

```bash
export GEMINI_CLI_AUTH_PATH="$HOME/.gemini-app2api-mcp/auth.json"
gemini-app status
```

External credential files owned by another tool are opened read-only and never overwritten or deleted by `gemini-app-cli`.

## Using with Coding Agents (CLI Instead of MCP)

If your coding agent already has bash access and you prefer zero resident MCP processes and zero idle tool-schema tokens, copy the bundled [SKILL.md](SKILL.md) into your agent's skills directory.

## Environment Variables

- `GEMINI_CLI_HOME`: Override credential directory (default: `~/.gemini-app2api-cli`).
- `GEMINI_CLI_AUTH_PATH`: Explicit path to `auth.json` (supports read-only reuse of MCP or Pi credentials).
- `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY`: Standard outbound HTTP(S) proxy tunneling.

## Requirements

- Node.js `>= 22.0.0`

## Disclaimer & License

Independent open-source community project, not affiliated with Google. See [DISCLAIMER.md](DISCLAIMER.md) and [LICENSE](LICENSE).
