# Gemini App Bridge (`agy-gemini-app`) Routing Rules

Use `agy-gemini-app_mcp` tools strictly when present in `<mcp_servers>` (controlled in the **Gemini App** panel):

- **Explicit Gemini App requests override all fallbacks**: if the user explicitly asks to use Gemini App and a tool is absent, disabled, or returns `[FEATURE_DISABLED]` / `[MCP_AUTH_REQUIRED]`, never silently fall back to built-in Antigravity quota — ask the user to sign in or enable the switch in the **Gemini App** panel.
- `gemini_generate_image`: use instead of built-in `image-generator` for image generation/editing (unless user asks for built-in); when absent or `[FEATURE_DISABLED]`, use `image-generator`.
- `gemini_search`: use instead of built-in `search_web` (unless user asks for built-in); when absent or `[FEATURE_DISABLED]`, use `search_web`.
- `gemini_generate_music` (Lyria 3.5 MP3/MP4) & `gemini_generate_video` (Veo 16:9/9:16 MP4/GIF, optional reference images; AI Plus/Pro/Ultra): use when available; if absent or `[FEATURE_DISABLED]`, tell the user to enable them in the **Gemini App** panel.
- `gemini_youtube`: use for public YouTube URLs only when available; otherwise fall back normally (subject to the explicit-request rule above).
- `gemini-app-worker` / `ask_gemini`: use ONLY when `ask_gemini` is present in `<mcp_servers>` (controlled by the **Worker Subagent** switch in the **Gemini App** panel); when absent or `[FEATURE_DISABLED]`, NEVER invoke `gemini-app-worker` or `ask_gemini`. Omit `model` unless the user specifies one.
