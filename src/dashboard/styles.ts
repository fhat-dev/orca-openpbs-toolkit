// Orca hands editor frames its theme as --orca-* tokens (shadcn names) and a dark class on
// <html>. Each fallback is Orca's built-in value, so an unthemed frame looks the same. Status hues
// are not passed to frames, so they are Orca's own per mode.
export const CSS = `
:root {
  --bg: var(--orca-background, #fff);
  --fg: var(--orca-foreground, #0a0a0a);
  --card: var(--orca-card, #fff);
  --muted: var(--orca-muted-foreground, #696969);
  --faint: var(--orca-muted, #f5f5f5);
  --hover: var(--orca-accent, #f5f5f5);
  --line: var(--orca-border, #e5e5e5);
  --input: var(--orca-input, #e5e5e5);
  --ring: var(--orca-ring, #a1a1a1);
  --primary: var(--orca-primary, #171717);
  --primary-fg: var(--orca-primary-foreground, #fafafa);
  --danger: var(--orca-destructive, #e40014);
  --radius: var(--orca-radius, 0.625rem);
  --sans: var(--orca-font-sans, system-ui, -apple-system, 'Segoe UI', sans-serif);
  --mono: var(--orca-font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  --accent: #0969da;
  --success: #147638;
  --warning: #ca8a04;
  color-scheme: light;
}
html.dark {
  --bg: var(--orca-background, #0a0a0a);
  --fg: var(--orca-foreground, #f0f0f0);
  --card: var(--orca-card, #171717);
  --muted: var(--orca-muted-foreground, #acacac);
  --faint: var(--orca-muted, #262626);
  --hover: var(--orca-accent, #404040);
  --line: var(--orca-border, rgb(255 255 255 / 0.07));
  --input: var(--orca-input, rgb(255 255 255 / 0.15));
  --ring: var(--orca-ring, #737373);
  --primary: var(--orca-primary, #e5e5e5);
  --primary-fg: var(--orca-primary-foreground, #171717);
  --danger: var(--orca-destructive, #ff6568);
  --accent: #4493f8;
  --success: #86efac;
  --warning: #eab308;
  color-scheme: dark;
}
* { box-sizing: border-box; }
html, body { margin: 0; height: 100%; }
body { background: var(--bg); color: var(--fg); font: 13px/1.45 var(--sans); }
button, input, select { font: inherit; color: inherit; }
.app { display: flex; flex-direction: column; height: 100vh; }
.top { display: flex; align-items: center; gap: 12px; padding: 10px 16px; border-bottom: 1px solid var(--line); flex-wrap: wrap; }
.top h1 { font-size: 15px; margin: 0; font-weight: 600; }
.spacer { flex: 1; }
.muted { color: var(--muted); }
.small { font-size: 12px; }
.mono { font-family: var(--mono); font-size: 12px; }
.badge { display: inline-flex; align-items: center; gap: 5px; padding: 1px 8px; border-radius: 999px; border: 1px solid var(--line); font-size: 12px; white-space: nowrap; }
.badge::before { content: ''; width: 7px; height: 7px; border-radius: 50%; background: var(--muted); }
.badge.accent::before { background: var(--accent); }
.badge.success::before { background: var(--success); }
.badge.warning::before { background: var(--warning); }
.badge.danger::before { background: var(--danger); }
.btn { border: 1px solid var(--input); background: var(--bg); border-radius: calc(var(--radius) * 0.8); padding: 4px 10px; cursor: pointer; }
.btn:hover { background: var(--hover); }
.btn:disabled { opacity: .5; cursor: default; }
.btn.on { background: var(--primary); color: var(--primary-fg); border-color: var(--primary); }
.field { border: 1px solid var(--input); background: var(--bg); border-radius: calc(var(--radius) * 0.8); padding: 4px 8px; min-width: 0; }
.field:focus, .btn:focus-visible { outline: none; box-shadow: 0 0 0 3px color-mix(in oklab, var(--ring) 50%, transparent); }
.settings { display: flex; gap: 14px; align-items: center; padding: 8px 16px; border-bottom: 1px solid var(--line); background: var(--faint); flex-wrap: wrap; }
.settings label { display: flex; align-items: center; gap: 6px; }
.tabs { display: flex; gap: 2px; padding: 0 12px; border-bottom: 1px solid var(--line); }
.tab { border: 0; background: none; padding: 9px 12px; cursor: pointer; border-bottom: 2px solid transparent; color: var(--muted); }
.tab.on { color: var(--fg); border-bottom-color: var(--fg); font-weight: 600; }
.body { flex: 1; min-height: 0; display: flex; }
.pane { flex: 1; min-width: 0; overflow: auto; padding: 12px 16px; }
.split { display: grid; grid-template-columns: minmax(0, 1fr) minmax(360px, 42%); flex: 1; min-height: 0; }
.split > .pane + .pane { border-left: 1px solid var(--line); }
@media (max-width: 900px) { .split { grid-template-columns: 1fr; grid-template-rows: 1fr 1fr; } .split > .pane + .pane { border-left: 0; border-top: 1px solid var(--line); } }
.toolbar { display: flex; gap: 8px; align-items: center; margin-bottom: 10px; flex-wrap: wrap; }
table { width: 100%; border-collapse: collapse; }
th { text-align: left; font-weight: 500; color: var(--muted); font-size: 12px; padding: 6px 8px; border-bottom: 1px solid var(--line); white-space: nowrap; position: sticky; top: -12px; background: var(--bg); cursor: pointer; user-select: none; }
th.num, td.num { text-align: right; font-variant-numeric: tabular-nums; }
td { padding: 6px 8px; border-bottom: 1px solid var(--line); white-space: nowrap; vertical-align: middle; }
td.wrap { white-space: normal; }
tr.row { cursor: pointer; }
tr.row:hover td { background: var(--faint); }
tr.sel td { background: var(--hover); }
.ellipsis { max-width: 240px; overflow: hidden; text-overflow: ellipsis; }
.bar { position: relative; height: 6px; width: 90px; border-radius: 3px; background: var(--line); overflow: hidden; display: inline-block; vertical-align: middle; }
.bar > i { position: absolute; inset: 0 auto 0 0; background: var(--accent); }
.bar.warn > i { background: var(--warning); }
.bar.full > i { background: var(--danger); }
.section { margin: 18px 0 8px; font-size: 13px; font-weight: 600; }
.section:first-child { margin-top: 0; }
.cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 10px; }
.card { border: 1px solid var(--line); background: var(--card); border-radius: var(--radius); padding: 10px 12px; }
.kv { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 4px 14px; margin: 0 0 12px; }
.kv dt { color: var(--muted); }
.kv dd { margin: 0; overflow-wrap: anywhere; }
.log { flex: 1; min-height: 240px; margin: 0; padding: 10px 12px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--faint); font-family: var(--mono); font-size: 12px; line-height: 1.5; white-space: pre-wrap; overflow-wrap: anywhere; overflow: auto; }
.detail { display: flex; flex-direction: column; height: 100%; }
.empty { color: var(--muted); padding: 40px 0; text-align: center; }
.error { color: var(--danger); }
.note { padding: 8px 16px; border-bottom: 1px solid var(--line); }
`
