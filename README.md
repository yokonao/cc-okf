# cc-okf

A [Claude Code](https://claude.com/claude-code) plugin that gives [Open Knowledge Format (OKF)](https://github.com/open-knowledge-format/open-knowledge-format) bundles the treatment Claude Code gives skills and memory. It follows OKF v0.3 and still reads v0.2 bundles. Put a bundle in `~/.claude/okf/`, and every conversation, subagents included, knows what it holds and how far to trust each concept.

It reads bundles and never writes them.

## What it does

- **Table of contents in context.** Each conversation's first message carries an `okfBundles` block: every bundle's path, concept counts by trust tier, stale and deprecated counts, the `title` and `description` of its root `index.md`, and that file's body (synthesized from frontmatter when missing). The block is rebuilt after compaction and capped by a token budget.
- **Annotated reads.** When Claude reads a concept with `Read`, a note follows the result: its trust tier (OKF §5.3, which counts only reviews made since the content last changed), status, staleness against `stale_after`, the replacement of a deprecated concept, every link resolved to an absolute path, and the concepts that link to it. Links starting with `/` are bundle-relative in OKF, so this is what keeps Claude from looking for them at the filesystem root. An Attested Computation's note says to supply only its declared parameters.
- **Frontmatter search.** `okf_search` filters concepts by words, `type`, `tags`, minimum trust tier, staleness and status. A deprecated match gives the concept that replaces it. `okf_index` lists a directory with flags. Full-text search stays with Grep.
- **Mentions.** A concept attached with `@` gets the same note as a `Read`.
- **Change notes.** When a bundle changes between prompts (a concept added, removed or edited, a `log.md` updated), the next prompt carries a note listing what changed and the newest `log.md` entry, so Claude knows what it read earlier may be outdated.
- **`/okf`** lists the bundles; `/okf rescan` reads them again.

## Does it help?

In a small evaluation on an 8,000-concept bundle built from MDN's Web API docs, with a few facts changed so that answers from memory are wrong ([docs/evaluation.md](docs/evaluation.md)):

- **When the request names the bundle**, Claude finds the answer with Grep and Read alone, with or without cc-okf. The plugin saves some turns but costs more per one-off question.
- **When the request does not mention the bundle** (for example "write a service worker that serves cached responses regardless of `Vary`"), Claude without any hint never looked at the bundle and answered from memory (2/8). Four lines in `CLAUDE.md` pointing at the bundles made it search every time (7/8). cc-okf's table of contents made it search when the request was related (8/8), with about 40% fewer turns and 25% lower cost than the `CLAUDE.md` lines.

Each condition ran twice, on one bundle and one model, so treat these as a direction, not a measurement.

## Install

At the prompt of a terminal session:

```
/plugin install cc-okf --marketplace yokonao/cc-okf
```

Requires Claude Code 2.1.333 or later, which `engines` in plugin.json enforces; the plugin is a hooks module, an early-access API. CI tests it daily against 2.1.333 and the latest release.

## Add a bundle

A bundle is any directory, or link to one, directly under the bundles directory, `~/.claude/okf/` by default. Its directory name is the bundle's name. To keep bundles elsewhere, set the `bundlesDir` option or the `OKF_DIR` environment variable (for example in the `env` block of `~/.claude/settings.json`); without either, `$CLAUDE_CONFIG_DIR/okf/` is used when that is set. A leading `~` means your home directory. Inside a bundle, a link to a directory is followed only when it stays within the bundle; the scan skips any other and lists it in `/okf`.

```sh
git clone https://github.com/open-knowledge-format/open-knowledge-format /tmp/okf
mkdir -p ~/.claude/okf
cp -R /tmp/okf/bundles/acme_retail ~/.claude/okf/
```

A bundle added during a session shows up in tools and `/okf` at once, and in the table of contents from the next conversation.

The table of contents shows each bundle's root `index.md`, so that file decides when Claude thinks to look. Its `description` should say in one sentence when to use the bundle. Write the body to say which questions the bundle answers, close to leaf level, rather than only listing subdirectories.

### Links into sibling bundles

A relative link that leaves its bundle by one level, such as `../kakeibo/accounts/index.md`, resolves into the bundle named `kakeibo` in the same bundles directory: the note on a read gives its path, and the target lists the concept among the concepts referencing it.

This is an extension, and a deliberate deviation from OKF v0.3. The spec calls such a link external and has consumers not read it from the local file system (§6), but defines no other way to link across bundles. cc-okf only resolves it into bundles it already loads. The extension lives in `lib/sibling.ts` and goes away once OKF defines links across bundles.

## Managed machines and Team/Enterprise plans

On a machine with managed settings or a `managed-mcp.json`, or on a Team or Enterprise plan, Claude Code seats its built-in guard `cc-plugin-sec-default` first. The guard sends `prompt.context` on past user-installed plugins, so the table of contents never reaches the session. `--settings`, `enabledPlugins` and `--plugin-dir` cannot change this; only managed settings can.

Everything else keeps working: `okf_search` and `okf_index` are registered, and a `Read` inside a bundle still gets its note. The only sign is this line at session start:

```
cc-okf: its prompt.context hook was skipped. "cc-plugin-sec-default" runs first and sent the event on past it.
```

As a fallback, keep cc-okf installed, render the table of contents to a file from a checkout of this repository, and import it from `~/.claude/CLAUDE.md`, which Claude Code loads itself:

```sh
bun scripts/inspect.ts ~/.claude/okf 4000 > ~/.claude/okf-toc.md
```

```md
@~/.claude/okf-toc.md
```

- The file holds the same preamble and per-bundle sections as the hook. Its lines about `Read` notes and the MCP tools stay true while the plugin is installed.
- It goes stale. Run the command again after adding or editing concepts; trust and staleness counts are as of the last run.
- A bundle with a hand-written root `index.md` can be imported directly instead (`@~/.claude/okf/<name>/index.md`). That drops the preamble and the token budget, so it suits small bundles.
- Set the `tableOfContents` option to `false` to stop registering the hook, which also stops the skip notice.

This is a fallback, not an equivalent. Against a four-line `CLAUDE.md`, the file took 0.7 fewer turns but cost $0.03 more per one-shot session. Over a 16-request session it cost about $0.30 more and followed 39/40 changed facts against 20/40 ([docs/evaluation.md](docs/evaluation.md)). Whether it matches the hook is not measured.

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `tableOfContents` | true | Add the table of contents to each conversation. `false` leaves the hook unregistered. |
| `tocBudgetTokens` | 4000 | Upper bound for the table of contents across all bundles. |
| `bundlesDir` | empty | The bundles directory. Empty falls back to `$OKF_DIR`, `$CLAUDE_CONFIG_DIR/okf`, then `~/.claude/okf`. |

Set it in `/config`, or under `pluginConfigs` in `~/.claude/settings.json`.

## Development

```sh
claude plugin validate --strict .
claude plugin test .
npx -p typescript@5.6.3 tsc -p .   # after copying the engine's types into .claude-plugin/types/
claude --plugin-dir .              # try it in a session
```

`hooks/register.ts` connects to the engine; `lib/` holds the scanning, parsing and rendering as plain functions. `lib/vendor/` holds js-yaml, since a hooks module imports only files inside the plugin. [docs/design.md](docs/design.md) explains the choices.

`bun scripts/inspect.ts [okf dir] [budget tokens]` prints the table of contents the plugin would add. `scripts/eval/` builds the MDN bundle and runs the evaluation; see [docs/evaluation.md](docs/evaluation.md).

## License

MIT. `lib/vendor/js-yaml.mjs` is MIT (see `lib/vendor/`); `tests/fixtures/acme_retail` is Apache-2.0 (see `tests/fixtures/`).
