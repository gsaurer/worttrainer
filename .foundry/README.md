# Intent Foundry

- [Project manifest](project.yaml): the production Worttrainer MCP endpoint,
  credential reference, and collection lookup tool allow-list.
- [Agent instructions](intelligence/instructions.md): what the agent may read
  about the product and how to answer collection questions.
- Evals, one folder per scenario. Keep every `tags.id` unchanged when editing.
  - [Collection lookup](evals/collection-lookup/eval.yaml): filters, spelling
    search and an empty result.
  - [Learning progress](evals/learning-progress/eval.yaml): filtered counts and
    category rules.
  - [Read-only boundaries](evals/read-only-boundaries/eval.yaml): change requests
    are declined, and the word is verified unchanged.

Connect `gsaurer/worttrainer` in [Intent Foundry](https://if.gsconsult.saurers.com)
and run a standards check to discover the evals and refresh the manual run
selector. The default recipe, `baseline`, uses the GitHub CLI harness,
`claude-sonnet-5` through GitHub Copilot, and the existing intelligence folder.
Scheduled runs use the default recipe.

## Test account

Evals run against the production Worttrainer parent account
`intent-factory@saurers.com` (practice access without expiry). Its collection is
a fixed snapshot: 25 German and 293 English words, 36 in Plus and none in Minus.
The expected answers depend on it, so do not practice with, import into, or
edit this account. If the snapshot must change, update the affected evals in
the same pull request.

## MCP credential

`worttrainer-demo-read` names an MCP bearer token for the test account. Create
it while signed in as the test account through `POST /api/mcp/token`; tokens
expire after seven days. Store it only in the Foundry tenant's Settings →
Credentials, never in Git. The token grants read and write access; only the manifest's
allow-list restricts the agent to the lookup tool.
