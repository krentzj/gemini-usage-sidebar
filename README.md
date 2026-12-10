# Gemini Sidebar Usage Limits (Tampermonkey)

A minimal Tampermonkey userscript for `gemini.google.com` that shows your **5-hour window** and **weekly** usage percentage and time until reset in tiny point-form text right next to the settings cog on the left sidebar:

```text
• 5h 77% · 3:32pm
           2h22m
• Wk 10% · 4d6h
```

## Features

- **Tiny & unobtrusive** — `9.5px` tabular-numeral text tucked just to the left of the sidebar settings cog (automatically hides when the sidebar is collapsed).
- **Live data** — reads Gemini's own GraphQL `getUsageInfo` (`GXU_FIVE_HOURLY` + `GXU_WEEKLY`) query directly in the page (with `qpEbW` fallback), refreshes right after replies finish, polls quietly every 2 minutes while visible, and ticks reset countdowns locally every 30 seconds.
- **Helpful cues** — subtle amber highlight at `>= 75%`, red at `>= 90%`, full reset times on hover, click to open Gemini's Usage limits page (`/usage`), `Shift+Click` to force refresh.
- **Light & dark mode** — adapts automatically to Gemini's theme and uses zero `innerHTML` (safe under Google's Trusted Types CSP).

## Install with Tampermonkey

1. Install the [Tampermonkey](https://www.tampermonkey.net/) Chrome extension.
2. Click the direct install link: **[Install gemini-usage-sidebar.user.js](https://raw.githubusercontent.com/krentzj/gemini-usage-sidebar/main/gemini-usage-sidebar.user.js)** (Tampermonkey will open the install prompt automatically).
3. Click **Install** and reload [gemini.google.com](https://gemini.google.com).

## Testing

```bash
node --check gemini-usage-sidebar.user.js
node test/userscript.test.js
```
