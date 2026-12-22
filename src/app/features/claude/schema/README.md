# Claude Code settings schema

`claude-code-settings.json` is Claude Code's published settings schema from
https://json.schemastore.org/claude-code-settings.json (Apache-2.0, SchemaStore), pinned on 2026-12-21.

`catalogue.generated.ts` is made from it by `node scripts/claude-schema.mjs` (never edit it by hand). To refresh the
pin on a release: `node scripts/claude-schema.mjs --download`, review the diff, update the date above, commit both.
