# mistai skill for AI agents

Instructions that let a coding agent pick the right mistai entry point, install a pinned
version, wire a provider or consumer, and report what it actually verified. The directory
below is one skill in the [Agent Skills](https://agentskills.io) format: a `SKILL.md` with
`name` and `description` front matter.

| Skill | Use it when |
| --- | --- |
| [mistai](mistai/SKILL.md) | Calling an OpenAI-compatible model from TypeScript, sharing a model in a P2P room, adding the shared settings UI, or checking a mistai integration without a UI |

To install, copy `skills/mistai` into the directory your agent reads skills from, for example
`.claude/skills/` (Claude Code) or `.agents/skills/` in your project. The npm package ships it
too: `node_modules/@tik-choco/mistai/skills/mistai`.

The skill does not repeat version numbers or API details; it points to the README, `docs/` and
`npm view`. If they disagree, the docs win. [llms.txt](../llms.txt) is the single-file summary
for agents that do not load skills. `npm test` checks that the entry points and links named in
these files exist.
