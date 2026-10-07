# Settings compatibility review — 2026-10-07

Verified host: Obsidian **1.13.7**, installer **1.12.7**; LexiBridge **0.3.20**.

## Findings and fixes

| Finding | Evidence | Fix |
| --- | --- | --- |
| P1: entire settings page rendered inside a native horizontal setting row | Live host computed `display: flex`; navigation width **0px**; content width **680px** exceeded the **596px** host. Screenshot showed missing navigation and clipped controls. | Separate custom content from the native row, scope a block layout to the host, and constrain/wrap controls and template textareas. |
| P2: background dictionary query rebuilt whichever panel was open | `loadEcdictStatus()` called unconditional `refresh()` after completion. | Refresh only the relevant visible panel; retain the focused input, selection and scroll position during necessary refreshes. |
| P2: category refresh discarded an unverified Token | Token existed only in a DOM input that `refresh()` destroyed. | Keep a private unsaved draft; persist only after successful verification; discard on settings close. |
| P2: obsolete category requests overwrote current state | Results had no token or request identity check. | Ignore obsolete success/error responses after token replacement, clearing, or hiding the tab. |
| P2: late callbacks rendered into a hidden or detached container | `refresh()` fell back to the tab container after declarative cleanup. | Track the mounted content explicitly, clear it on hide/cleanup, and refresh only connected content. |

## Verification

- `npm test`: passes, including new offline category-request race tests.
- `npm run lint`: passes using installed `eslint-plugin-obsidianmd` **0.4.1**.
- `npm run check:community`: production release build and repository readiness checks pass.
- `npm run test:settings-ui -- Ongiei`: passes against the real running Obsidian API and plugin CSS, with an isolated fake plugin and stubbed persistence/network services. Covers all six panels at **560px / 340px**, control clipping, background loading, Token draft/focus, save callback, hide/cleanup, and the legacy `display()` fallback.
- Actual plugin reloaded in Ongiei; `obsidian dev:errors` reports no captured errors. No user settings or notes changed during verification.
- `git diff --check`: passes.

The CLI UI test requires the newly built plugin to be installed and its settings open. The offline test is part of `npm test`; the CLI test is intentionally separate. Older Obsidian releases and physical mobile devices were not exercised; the legacy render path was exercised on 1.13.7.

## Local application and rollback

Only `main.js` and `styles.css` were replaced in `<Vault>/.obsidian/plugins/lexibridge/` after backup. The previous files are in `artifacts/settings-review/rollback-20261007-211742/`: restore `main.js.backup` as `main.js` and restore `styles.css`, then reload LexiBridge. Local screenshots and backups are Git-ignored. The compatibility fix is included in release 0.3.21.

## Authority and remaining limits

The fix follows the current [official settings documentation](https://github.com/obsidianmd/obsidian-developer-docs/blob/main/en/Plugins/User%20interface/Settings.md) and [sample-plugin baseline](https://github.com/obsidianmd/obsidian-sample-plugin/blob/master/AGENTS.md). The installed linter is 0.4.1; npm reports 0.4.2 as current. Dependencies and lint rules were not changed.

The custom panel remains one searchable definition with broad aliases; individual controls are not individually indexed by global settings search. A complete declarative migration is separate from this compatibility fix. The online Community scanner report could not be retrieved; the repository readiness check is not that remote scanner, and no remote scan success is claimed.
