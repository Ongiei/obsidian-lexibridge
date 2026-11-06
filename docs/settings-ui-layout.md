# Settings layout refinement

Mode: **Operate**. Direction: compact native Obsidian settings, selected by the user. Preserve all existing values, actions, disclosures, and native controls.

## Structure

- Keep the six existing categories, with understated underline navigation and one keyboard tab stop. Arrow keys, Home and End select a category; the panel is labelled by its active tab.
- Align ordinary labels and controls into stable columns. Use full-width rows for multiple actions and multiline editors. Stack text-bearing rows in containers below 480px; keep switches next to their labels.
- Separate reading scope, note templates, synchronization protection/scheduling, and Anki connection/templates/preview by headings and proximity rather than repeated cards.
- Use the host theme's typography, colors, borders and spacing. Template code uses the host monospace font; prose does not.
- Restore Anki templates in the displayed form immediately after reset.

## Validation

Verified in Obsidian 1.15.0 against both Ongiei and Test Vaults. The CLI regression suite uses an isolated fake plugin; it covers six categories at 560px and 340px, label alignment, clipping, keyboard navigation and focus, panel labelling, Token draft/selection, persistence callback, privacy disclosure in light/dark themes, cleanup, and legacy rendering.

`npm test`, `npm run lint`, `npm run check:community`, and `git diff --check` pass. The final Impeccable layout detector reports no findings. The initial broader detector also reported existing accents on unrelated statistics and popover styles; those surfaces are outside this task. Physical mobile devices were not exercised.

The native 1.15 setting row selector initially overrode plugin padding. Explicitly scoping the layout to plugin sections fixes that conflict, and label-alignment checks guard against recurrence.

Local plugin assets were backed up under Git-ignored `artifacts/settings-review/before-layout-20261107-005901/` before replacing `main.js` and `styles.css` in both vaults. The UI changes are included in release 0.3.22; no user-data migration is required. Existing workspace relocation edits remain untouched.
