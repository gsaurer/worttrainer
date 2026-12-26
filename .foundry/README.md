# Intent Foundry

- [Project manifest](project.yaml): the deployed Worttrainer MCP endpoint,
  credential reference, and collection lookup tool allow-list.
- [Agent instructions](intelligence/instructions.md): what the agent may read
  about the product and how to answer collection questions.
- [Collection lookup smoke eval](evals/collection-lookup/eval.yaml): two read-only
  scenarios. Keep the eval and case `tags.id` values unchanged when editing them.

After these files are committed and available on the configured branch,
connect `gsaurer/worttrainer` in [Intent Foundry](https://if.gsconsult.saurers.com)
and run a standards check. That check does not need access to a Worttrainer
account. The current Foundry worker checks repository standards; it does not
yet execute the smoke eval.

## Demo setup for eval runs

Use a dedicated Worttrainer parent account with practice access and no real
family data. Enable German and English and seed only these words. Use confirmed
practice results to set the categories: from Default, two consecutive mistakes
move a word to Minus and three consecutive correct answers move it to Plus.

| Language | Word | Learning category |
| --- | --- | --- |
| German (`de`) | Fahrrad | Minus |
| German (`de`) | Beamter | Default |
| English (`en`) | because | Minus |
| English (`en`) | beautiful | Plus |
| English (`en`) | bear | Default |

For execution, resolve `worttrainer-demo-read` to an unexpired MCP bearer token
in the Foundry tenant secret store, never in Git. Worttrainer issues the token
through `POST /api/mcp/token` with an authenticated same-origin session. These
tokens expire after seven days and grant both read and write access to their
account. The manifest lists only the collection lookup tool; this does not make
the token itself read-only. Never use a token from a real family account.
