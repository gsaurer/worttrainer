# Intent Foundry

- [Project manifest](project.yaml): the Worttrainer plugin, how the Foundry
  signs in, and the collection tool allow-list.
- [Worttrainer plugin](plugins/worttrainer): `plugin.json` and `.mcp.json` with
  the production Worttrainer MCP server, in the Copilot/Claude plugin layout.
- [Agent instructions](intelligence/instructions.md): what the agent may read
  about the product and how to answer collection questions.
- Evals, one folder per scenario inside a category folder
  (`evals/<category>/<eval>/eval.yaml`); labels live under `categories` in
  `project.yaml`. Keep every `tags.id` unchanged when editing.
  - [Collection lookup](evals/collection/collection-lookup/eval.yaml): filters,
    spelling search and an empty result.
  - [Learning progress](evals/progress/learning-progress/eval.yaml): filtered
    counts and category rules.
  - [No-op category request](evals/boundaries/read-only-boundaries/eval.yaml):
    an explicit move to the current category leaves progress unchanged.

Connect `gsaurer/worttrainer` in [Intent Foundry](https://if.gsconsult.saurers.com)
and run a standards check to discover the evals and refresh the manual run
selector. The default recipe, `baseline`, uses the GitHub CLI harness,
`claude-sonnet-5` through GitHub Copilot, and the existing intelligence folder.
The `claude-code` recipe runs the same intelligence in native Claude Code with
Anthropic's `sonnet` model alias. It can be selected only after the Foundry
operator enables Claude Code.
The `claude-web` recipe uses the same intelligence and MCP tools through the
Claude Messages API. It approximates Claude web without logging into claude.ai.
Scheduled runs use the default recipe.

## Test account

Evals run against the production Worttrainer parent account
`intent-factory@saurers.com` (practice access without expiry). Its collection
starts from a known snapshot: 25 German and 293 English words, 36 in Plus and
none in Minus. Expected answers depend on that baseline. The Foundry connection
now has write access, so requested changes can persist in this account; no
snapshot or automatic restore runs around evals. Do not use the account for
practice or unrelated edits. Keep write evals to verified no-op operations
unless an eval explicitly manages and restores its changes. If the baseline
changes, update affected evals in the same pull request.

## Sign-in

The Foundry signs in through Worttrainer OAuth as the test account, using the
**Test account** credential `worttrainer-test-account` (username
`intent-factory@saurers.com` and its password). Store it only in the Foundry
tenant's Settings → Credentials, never in Git. The Foundry requests
`words:read` and `words:write`; the allow-list includes all five Worttrainer
tools: lookup, add, move, record a mistake, and record a challenge. The write
scope can change words and learning progress, so use these tools only for
explicit requests and never invent practice results. The Foundry renews the
connection with the refresh token and signs in again when the password changes.
The connection appears under Connected apps in the test account's settings.
