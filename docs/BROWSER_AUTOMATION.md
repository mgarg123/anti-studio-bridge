# Browser Automation Guide

Anti-Studio Bridge drives Google AI Studio (`https://aistudio.google.com/prompts/new_chat`) through visible UI interactions using Playwright's `chromium.launchPersistentContext`.

## Persistent Chrome Profile

- Default profile path: `data/browser-profile/` (override with `ANTI_STUDIO_DATA_DIR`).
- Uses real Google Chrome on macOS (`/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`, override with `ANTI_STUDIO_CHROME_PATH`) with `chromiumSandbox: true`.
- Never reads or exports cookies from the user's personal Chrome profile.

## Authentication & Security Controls

- `AiStudioNavigator.inspectState` classifies page state into `authenticated`, `login_required`, `challenge_required`, or `unknown`.
- When `login_required` or `challenge_required` is detected, Anti-Studio Bridge throws `AUTH_REQUIRED` or `CHALLENGE_REQUIRED` with instructions for the user to sign in or complete verification manually in the visible browser window.
- CAPTCHAs and login gates are never bypassed.

## Selector Strategy & Drift Diagnostics

- Selectors in `packages/browser/src/ai-studio/selectors.ts` prioritize ARIA roles (`role="switch"`, `role="combobox"`, `role="option"`), `aria-label` attributes, semantic Material tags (`mat-select`, `ms-model-carousel-row`, `ms-chat-turn`, `ms-thought-chunk`), and visible text.
- If a required control cannot be located, `buildSelectorDriftError` captures visible landmark summaries (`url`, `title`, buttons, comboboxes, textboxes, headings) and throws `SELECTOR_DRIFT` rather than silently continuing.
- If a model does not expose a requested setting (for example, `temperature` on models that omit it), `AiStudioSettingsManager` throws `SETTING_UNAVAILABLE` rather than silently substituting another value.

## Manual Live Integration Test

Run the manual live verification script (requires prior `node apps/cli/dist/index.js auth` login):

```bash
npx tsx tests/integration/live-aistudio.manual.ts
```

Or via the built CLI:

```bash
node apps/cli/dist/index.js discover-settings
node apps/cli/dist/index.js e2e
```
