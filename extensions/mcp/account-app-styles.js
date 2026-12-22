export const ACCOUNT_APP_CSS = `  :root {
    color-scheme: light;
    --bg: var(--color-background-primary, #ffffff);
    --bg-card: var(--color-background-secondary, #f6f7f9);
    --bg-subtle: var(--color-background-tertiary, #eef0f4);
    --fg: var(--color-text-primary, #17191c);
    --fg-muted: var(--color-text-secondary, #5a6270);
    --fg-faint: var(--color-text-tertiary, #5b6475);
    --border: var(--color-border-primary, #dfe3ea);
    --border-control: var(--color-border-control, #767f8e);
    --border-subtle: var(--color-border-secondary, #eceff4);
    --accent: var(--color-ring-primary, #2563eb);
    --accent-fill: #2563eb;
    --accent-fg: #ffffff;
    --switch-knob-off: #5a6270;
    --ok-bg: var(--color-background-success, #e8f7ee);
    --ok-fg: var(--color-text-success, #157347);
    --warn-bg: var(--color-background-warning, #fef3c7);
    --warn-fg: var(--color-text-warning, #92400e);
    --err-bg: var(--color-background-danger, #fee2e2);
    --err-fg: var(--color-text-danger, #b91c1c);
    --info-bg: var(--color-background-info, #e0edff);
    --info-fg: var(--color-text-info, #1d4ed8);
    --warn-on-fg: #ffffff;
    --card-shadow: 0 1px 2px rgba(15, 23, 42, 0.05);
    --ok-border: rgba(21, 115, 71, 0.28);
    --warn-border: rgba(180, 83, 9, 0.35);
    --err-border: rgba(185, 28, 28, 0.32);
    --info-border: rgba(29, 78, 216, 0.28);
    --font: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
    --radius: 12px;
  }
  @media (prefers-color-scheme: dark) {
    :root:not([data-theme="light"]) {
      color-scheme: dark;
      --bg: var(--color-background-primary, #14161a);
      --bg-card: var(--color-background-secondary, #1c1f26);
      --bg-subtle: var(--color-background-tertiary, #252932);
      --fg: var(--color-text-primary, #f1f3f7);
      --fg-muted: var(--color-text-secondary, #9aa3b2);
      --fg-faint: var(--color-text-tertiary, #8e98a8);
      --border: var(--color-border-primary, #2e3440);
      --border-control: var(--color-border-control, #6b7485);
      --border-subtle: var(--color-border-secondary, #242933);
      --accent: var(--color-ring-primary, #60a5fa);
      --accent-fill: #2563eb;
      --accent-fg: #ffffff;
      --switch-knob-off: #f1f3f7;
      --ok-bg: var(--color-background-success, rgba(22, 163, 74, 0.18));
      --ok-fg: var(--color-text-success, #4ade80);
      --warn-bg: var(--color-background-warning, rgba(217, 119, 6, 0.2));
      --warn-fg: var(--color-text-warning, #fbbf24);
      --err-bg: var(--color-background-danger, rgba(220, 38, 38, 0.2));
      --err-fg: var(--color-text-danger, #f87171);
      --info-bg: var(--color-background-info, rgba(59, 130, 246, 0.2));
      --info-fg: var(--color-text-info, #93c5fd);
      --warn-on-fg: #14161a;
      --card-shadow: 0 1px 3px rgba(0, 0, 0, 0.28);
      --ok-border: rgba(74, 222, 128, 0.3);
      --warn-border: rgba(251, 191, 36, 0.38);
      --err-border: rgba(248, 113, 113, 0.35);
      --info-border: rgba(147, 197, 253, 0.3);
    }
  }
  :root[data-theme="dark"] {
    color-scheme: dark;
    --bg: var(--color-background-primary, #14161a);
    --bg-card: var(--color-background-secondary, #1c1f26);
    --bg-subtle: var(--color-background-tertiary, #252932);
    --fg: var(--color-text-primary, #f1f3f7);
    --fg-muted: var(--color-text-secondary, #9aa3b2);
    --fg-faint: var(--color-text-tertiary, #8e98a8);
    --border: var(--color-border-primary, #2e3440);
    --border-control: var(--color-border-control, #6b7485);
    --border-subtle: var(--color-border-secondary, #242933);
    --accent: var(--color-ring-primary, #60a5fa);
    --accent-fill: #2563eb;
    --accent-fg: #ffffff;
    --switch-knob-off: #f1f3f7;
    --ok-bg: var(--color-background-success, rgba(22, 163, 74, 0.18));
    --ok-fg: var(--color-text-success, #4ade80);
    --warn-bg: var(--color-background-warning, rgba(217, 119, 6, 0.2));
    --warn-fg: var(--color-text-warning, #fbbf24);
    --err-bg: var(--color-background-danger, rgba(220, 38, 38, 0.2));
    --err-fg: var(--color-text-danger, #f87171);
    --info-bg: var(--color-background-info, rgba(59, 130, 246, 0.2));
    --info-fg: var(--color-text-info, #93c5fd);
    --warn-on-fg: #14161a;
    --card-shadow: 0 1px 3px rgba(0, 0, 0, 0.28);
    --ok-border: rgba(74, 222, 128, 0.3);
    --warn-border: rgba(251, 191, 36, 0.38);
    --err-border: rgba(248, 113, 113, 0.35);
    --info-border: rgba(147, 197, 253, 0.3);
  }
  * { box-sizing: border-box; }
  html { scroll-padding: 12px; }
  html, body {
    margin: 0;
    padding: 0;
    background: var(--bg);
    color: var(--fg);
    font-family: var(--font);
    font-size: 13px;
    line-height: 1.45;
    -webkit-font-smoothing: antialiased;
  }
  body { overflow-wrap: break-word; }
  .wrap {
    padding: 14px;
    max-width: 560px;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .main {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 10px;
  }
  .header-right {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    margin-left: auto;
  }
  .lang-switch {
    display: inline-flex;
    align-items: center;
    border: 1px solid var(--border);
    background: var(--bg-subtle);
    border-radius: 8px;
    padding: 2px;
    gap: 2px;
  }
  .lang-btn {
    border: none;
    background: transparent;
    color: var(--fg-muted);
    border-radius: 6px;
    padding: 3px 7px;
    min-height: 24px;
    min-width: 24px;
    font-size: 11px;
    font-weight: 600;
    line-height: 1.4;
    cursor: pointer;
  }
  .lang-btn:hover:not(:disabled) {
    color: var(--fg);
    border-color: transparent;
  }
  .lang-btn[aria-pressed="true"] {
    background: var(--bg);
    color: var(--fg);
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.12);
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
  }
  .logo {
    width: 40px;
    height: 40px;
    border-radius: 10px;
    object-fit: contain;
    flex-shrink: 0;
  }
  .title { margin: 0; font-weight: 650; font-size: 14px; letter-spacing: -0.01em; line-height: 1.3; }
  .subtitle { font-size: 11.5px; color: var(--fg-muted); }
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 9px;
    border-radius: 999px;
    font-size: 11.5px;
    font-weight: 600;
    white-space: nowrap;
  }
  .pill.ok { background: var(--ok-bg); color: var(--ok-fg); }
  .pill.warn { background: var(--warn-bg); color: var(--warn-fg); }
  .pill.err { background: var(--err-bg); color: var(--err-fg); }
  .pill.info { background: var(--info-bg); color: var(--info-fg); }
  .pill.muted { background: var(--bg-subtle); color: var(--fg-muted); }
  .dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
  .card {
    background: var(--bg-card);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 14px 15px;
    display: flex;
    flex-direction: column;
    gap: 11px;
    box-shadow: var(--card-shadow);
  }
  .section-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 8px;
  }
  .section-title {
    margin: 0;
    font-size: 11.5px;
    font-weight: 650;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--fg-muted);
  }
  .banner {
    padding: 9px 11px;
    border-radius: 8px;
    border: 1px solid transparent;
    border-left-width: 3px;
    font-size: 12px;
    line-height: 1.4;
    word-break: break-word;
  }
  .banner.err { background: var(--err-bg); color: var(--err-fg); border-color: var(--err-border); border-left-color: var(--err-fg); }
  .banner.info { background: var(--info-bg); color: var(--info-fg); border-color: var(--info-border); border-left-color: var(--info-fg); }
  .banner.ok { background: var(--ok-bg); color: var(--ok-fg); border-color: var(--ok-border); border-left-color: var(--ok-fg); }
  .btn-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  button {
    appearance: none;
    border: 1px solid var(--border-control);
    background: var(--bg);
    color: var(--fg);
    border-radius: 8px;
    padding: 7px 12px;
    font: inherit;
    font-size: 12.5px;
    font-weight: 600;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    transition: opacity 0.12s ease, border-color 0.12s ease, transform 0.08s ease, background 0.12s ease;
  }
  button:hover:not(:disabled) { border-color: var(--accent); }
  button:active:not(:disabled) { transform: translateY(0.5px); }
  button:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  button:disabled { opacity: 0.55; cursor: not-allowed; }
  button.primary { background: var(--accent-fill); border-color: var(--accent-fill); color: var(--accent-fg); }
  button.primary:hover:not(:disabled) { opacity: 0.92; }
  button.danger { color: var(--err-fg); border-color: transparent; background: var(--err-bg); }
  button.danger:hover:not(:disabled) { border-color: var(--err-fg); }
  button.sm { padding: 4px 9px; font-size: 11.5px; }
  .check-row {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    font-size: 12px;
    color: var(--fg-muted);
    cursor: pointer;
  }
  .check-row input { margin-top: 2px; }
  .chips { display: flex; flex-wrap: wrap; gap: 6px; }
  .chip {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 11px;
    padding: 3px 8px;
    border-radius: 6px;
    background: var(--bg-subtle);
    border: 1px solid var(--border-subtle);
    color: var(--fg);
  }
  .quota-list { display: flex; flex-direction: column; gap: 9px; }
  .quota-row { display: flex; flex-direction: column; gap: 4px; }
  .quota-meta {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    flex-wrap: wrap;
    gap: 8px;
    font-size: 12px;
  }
  .quota-label { font-weight: 600; }
  .quota-val { color: var(--fg-muted); font-variant-numeric: tabular-nums; font-size: 11.5px; }
  .bar-track { height: 7px; border-radius: 999px; background: var(--bg-subtle); overflow: hidden; }
  .bar-fill { height: 100%; border-radius: 999px; background: var(--ok-fg); transition: width 0.25s ease; }
  .bar-fill.warn { background: var(--warn-fg); }
  .bar-fill.err { background: var(--err-fg); }
  details { border-top: 1px solid var(--border-subtle); padding-top: 8px; }
  summary { font-size: 12px; color: var(--fg-muted); cursor: pointer; user-select: none; min-height: 24px; padding: 3px 0; }
  .input-row { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
  .field-group .input-row { margin-top: 0; }
  input[type="text"],
  input[type="url"],
  input[type="password"] {
    flex: 1;
    min-width: 0;
    border: 1px solid var(--border-control);
    background: var(--bg);
    color: var(--fg);
    border-radius: 8px;
    padding: 6px 9px;
    font: inherit;
    font-size: 12px;
  }
  input[type="text"]:focus-visible,
  input[type="url"]:focus-visible,
  input[type="password"]:focus-visible { outline: 2px solid var(--accent); outline-offset: -1px; }
  .mode-bar {
    display: flex;
    flex-direction: column;
    gap: 7px;
    padding: 9px 12px;
    border-radius: var(--radius);
    background: var(--bg-card);
    border: 1px solid var(--border);
    box-shadow: var(--card-shadow);
  }
  .mode-bar-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
  }
  .mode-current {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .mode-active-pill {
    font-size: 11.5px;
  }
  .mode-lock-note {
    font-size: 11.5px;
    color: var(--fg-muted);
    padding-top: 6px;
    border-top: 1px solid var(--border-subtle);
    line-height: 1.4;
  }
  .field-group {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .field-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
  }
  .field-label {
    font-size: 11.5px;
    font-weight: 600;
    color: var(--fg-muted);
  }
  .gw-metrics {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .gw-metric-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 8px;
    padding: 6px 9px;
    border-radius: 8px;
    background: var(--bg);
    border: 1px solid var(--border-subtle);
    font-size: 12px;
  }
  .gw-metric-label { color: var(--fg-muted); font-weight: 500; }
  .gw-metric-val { font-weight: 600; color: var(--fg); font-variant-numeric: tabular-nums; text-align: right; }
  .tier-quota-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .tier-quota-group {
    display: flex;
    flex-direction: column;
    gap: 7px;
    padding: 8px 10px;
    border-radius: 9px;
    background: var(--bg);
    border: 1px solid var(--border-subtle);
  }
  .tier-quota-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 8px;
    font-size: 12px;
  }
  .tier-quota-name { font-weight: 650; color: var(--fg); }
  .dirty-note { font-size: 11.5px; font-weight: 600; color: var(--warn-fg); }
  .foot { font-size: 11px; color: var(--fg-faint); line-height: 1.45; }
  .account-identity {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 10px;
    padding: 8px 10px;
    border-radius: 9px;
    background: var(--bg);
    border: 1px solid var(--border-subtle);
  }
  .account-email {
    font-size: 12.5px;
    font-weight: 650;
    color: var(--fg);
    overflow-wrap: anywhere;
    min-width: 0;
  }
  .account-email.muted {
    font-weight: 500;
    color: var(--fg-muted);
  }
  .spinner {
    width: 13px;
    height: 13px;
    border: 2px solid var(--border);
    border-top-color: var(--accent);
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
    flex-shrink: 0;
  }
  @keyframes spin { to { transform: rotate(360deg); } }
  .feature-list { display: flex; flex-direction: column; gap: 10px; }
  .feature-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 12px;
    padding: 8px 10px;
    border-radius: 9px;
    background: var(--bg);
    border: 1px solid var(--border-subtle);
  }
  .feature-info { min-width: 0; flex: 1 1 180px; display: flex; flex-direction: column; gap: 2px; }
  .feature-name { font-weight: 600; font-size: 12.5px; color: var(--fg); }
  .feature-desc { font-size: 11.5px; color: var(--fg-muted); line-height: 1.35; }
  .switch {
    position: relative;
    width: 38px;
    height: 24px;
    padding: 0;
    border-radius: 999px;
    border: 1px solid var(--border-control);
    background: var(--bg-subtle);
    cursor: pointer;
    flex-shrink: 0;
    transition: background 0.15s ease, border-color 0.15s ease;
  }
  .switch[aria-checked="true"] {
    background: var(--accent-fill);
    border-color: var(--accent-fill);
  }
  .switch:disabled { opacity: 0.5; cursor: not-allowed; }
  .switch-knob {
    position: absolute;
    top: 3px;
    left: 3px;
    width: 16px;
    height: 16px;
    border-radius: 50%;
    background: var(--switch-knob-off);
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.25);
    transition: transform 0.15s ease, background 0.15s ease;
  }
  .switch[aria-checked="true"] .switch-knob {
    background: var(--accent-fg);
    transform: translateX(14px);
  }
  .models-details summary {
    cursor: pointer;
    font-size: 12px;
    font-weight: 600;
    color: var(--fg-muted);
    user-select: none;
  }
  .models-details .chips { margin-top: 8px; }
  select {
    appearance: none;
    max-width: 100%;
    min-width: 0;
    border: 1px solid var(--border-control);
    background: var(--bg);
    color: var(--fg);
    border-radius: 8px;
    padding: 6px 26px 6px 10px;
    font: inherit;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    background-image: linear-gradient(45deg, transparent 50%, var(--fg-muted) 50%), linear-gradient(135deg, var(--fg-muted) 50%, transparent 50%);
    background-position: calc(100% - 14px) 50%, calc(100% - 9px) 50%;
    background-size: 5px 5px, 5px 5px;
    background-repeat: no-repeat;
  }
  select:hover:not(:disabled) { border-color: var(--accent); }
  select:focus-visible { outline: 2px solid var(--accent); outline-offset: -1px; }
  select:disabled { opacity: 0.55; cursor: not-allowed; }
  .terms-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 8px;
    padding: 7px 10px;
    border-radius: 9px;
    background: var(--bg);
    border: 1px solid var(--border-subtle);
  }
  .terms-meta {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    font-size: 12px;
    color: var(--fg-muted);
  }
  .history-notice {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 9px 11px;
    border-radius: 9px;
    border: 1px solid var(--warn-border);
    border-left: 3px solid var(--warn-fg);
    background: var(--warn-bg);
    color: var(--warn-fg);
    font-size: 12px;
    line-height: 1.4;
  }
  .history-note { opacity: 0.92; }
  .history-confirm {
    padding: 8px 11px;
    border-radius: 9px;
    border: 1px solid var(--err-border);
    border-left: 3px solid var(--err-fg);
    background: var(--err-bg);
    color: var(--err-fg);
    font-size: 12px;
    line-height: 1.4;
  }
  .card.agy-card-pending {
    border-color: var(--warn-fg);
    box-shadow: 0 0 0 1px var(--warn-border), var(--card-shadow);
  }
  .card.agy-card-active {
    border-color: var(--ok-border);
  }
  .agy-restart-callout {
    background: var(--warn-bg);
    border: 1.5px solid var(--warn-border);
    border-left: 4px solid var(--warn-fg);
    border-radius: var(--radius);
    padding: 13px 14px;
    display: flex;
    flex-direction: column;
    gap: 9px;
    box-shadow: 0 4px 14px rgba(217, 119, 6, 0.14);
  }
  .agy-restart-head {
    display: flex;
    align-items: flex-start;
    gap: 10px;
  }
  .agy-restart-icon {
    width: 30px;
    height: 30px;
    border-radius: 50%;
    background: var(--warn-fg);
    color: var(--warn-on-fg);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 15px;
    font-weight: 700;
    flex-shrink: 0;
    position: relative;
  }
  .agy-restart-copy {
    min-width: 0;
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .agy-restart-badge {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 10px;
    font-weight: 750;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--warn-fg);
  }
  .agy-pulse-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: currentColor;
    animation: agy-pulse 1.8s ease-in-out infinite;
  }
  @keyframes agy-pulse {
    0%, 100% { opacity: 1; transform: scale(1); }
    50% { opacity: 0.4; transform: scale(0.8); }
  }
  @media (prefers-reduced-motion: reduce) {
    .agy-pulse-dot, .spinner { animation: none; }
    .bar-fill, .switch, .switch-knob, button { transition: none; }
  }
  @media (pointer: coarse) {
    button,
    input[type="text"],
    input[type="url"],
    input[type="password"],
    select,
    summary { min-height: 36px; }
    .lang-btn { min-width: 32px; min-height: 36px; }
    .agy-dismiss-btn { min-height: 36px; }
    .switch { width: 44px; height: 28px; min-height: 28px; }
    .switch-knob { top: 5px; left: 4px; }
    .switch[aria-checked="true"] .switch-knob { transform: translateX(18px); }
  }
  .agy-restart-title {
    font-size: 13.5px;
    font-weight: 700;
    color: var(--fg);
    line-height: 1.3;
  }
  .agy-restart-desc {
    font-size: 12px;
    color: var(--fg);
    line-height: 1.45;
    opacity: 0.92;
  }
  .agy-kbd-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    padding-top: 8px;
    border-top: 1px solid var(--warn-border);
  }
  .agy-kbd-item {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 11.5px;
    color: var(--warn-fg);
    font-weight: 600;
  }
  .kbd {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 11px;
    font-weight: 700;
    line-height: 1.2;
    padding: 2px 6px;
    border-radius: 5px;
    background: var(--bg);
    color: var(--fg);
    border: 1px solid var(--border);
    box-shadow: 0 1px 0 var(--border);
  }
  .agy-restart-foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
    font-size: 11px;
    color: var(--warn-fg);
    opacity: 0.9;
  }
  .agy-dismiss-btn {
    padding: 3px 8px;
    min-height: 24px;
    font-size: 11px;
    background: var(--bg);
    border-color: var(--warn-border);
    color: var(--fg-muted);
    flex-shrink: 0;
  }
  .agy-stepper {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 11px 12px;
    border-radius: 10px;
    background: var(--warn-bg);
    border: 1.5px solid var(--warn-border);
    border-left: 4px solid var(--warn-fg);
    box-shadow: 0 2px 10px rgba(217, 119, 6, 0.12);
  }
  .agy-stepper.pending {
    border-color: var(--warn-fg);
    box-shadow: 0 4px 14px rgba(217, 119, 6, 0.2);
  }
  .agy-stepper-head {
    display: flex;
    align-items: flex-start;
    gap: 9px;
  }
  .agy-stepper-icon {
    width: 24px;
    height: 24px;
    border-radius: 50%;
    background: var(--warn-fg);
    color: var(--warn-on-fg);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 13px;
    font-weight: 700;
    flex-shrink: 0;
    margin-top: 1px;
  }
  .agy-stepper-copy {
    min-width: 0;
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .agy-stepper-title {
    font-size: 13px;
    font-weight: 700;
    color: var(--fg);
    line-height: 1.3;
  }
  .agy-stepper-note {
    font-size: 11.5px;
    color: var(--fg);
    opacity: 0.88;
    line-height: 1.4;
  }
  .agy-stepper-kbds {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    padding-top: 6px;
    border-top: 1px solid var(--warn-border);
  }
  .agy-confirm-title {
    font-weight: 700;
    font-size: 12.5px;
    margin-bottom: 2px;
  }
  .agy-confirm-list {
    margin: 2px 0 0;
    padding-left: 17px;
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-size: 12px;
    line-height: 1.42;
  }
  .agy-cli-details summary {
    cursor: pointer;
    font-size: 11.5px;
    font-weight: 600;
    color: var(--fg-muted);
    user-select: none;
  }
  .agy-cli-details .agy-cli-cmd-row {
    margin-top: 7px;
  }
  .agy-cli-cmd-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 8px;
  }
  .agy-cli-code {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 11px;
    color: var(--fg);
    background: var(--bg-subtle);
    padding: 4px 7px;
    border-radius: 6px;
    overflow-x: auto;
    white-space: nowrap;
    flex: 1 1 180px;
    min-width: 0;
  }
  .agy-cli-code:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  .agy-bridge-ready {
    display: inline-flex;
    align-items: center;
    align-self: flex-start;
    gap: 6px;
    padding: 4px 10px;
    border-radius: 999px;
    background: var(--ok-bg);
    border: 1px solid var(--ok-border);
    color: var(--ok-fg);
    font-size: 12px;
    font-weight: 600;
  }
  .agy-bridge-box {
    display: flex;
    flex-direction: column;
    gap: 7px;
    padding: 9px 10px;
    border-radius: 9px;
    background: var(--bg);
    border: 1px solid var(--border-subtle);
  }
  .agy-bridge-label {
    font-size: 12px;
    font-weight: 600;
    color: var(--fg-muted);
    line-height: 1.35;
  }`;

export const AVATAR_DATA_URI = 'data:image/png;base64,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';
