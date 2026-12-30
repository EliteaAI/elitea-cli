# elitea-cli

Run Claude Code, Codex or GitHub Copilot CLI in any folder on top of [EliteA](https://next.elitea.ai): the models and
the budget come from your EliteA project, so you need no API key of your own. Like
`ollama launch`, but for EliteA.

## Quick start

```sh
npm install -g @eliteaai/elitea-cli
elitea-cli launch claude     # or: elitea-cli launch codex, elitea-cli launch copilot
```

The first `launch` logs you in when needed: it asks for your EliteA server URL, opens the token
page so you can paste a personal access token, lets you pick a project and a model, then starts
the agent. Later launches start at once with the same choices. `elitea-cli login` does the same
step on its own.

```
$ elitea-cli launch codex
Not logged in.
EliteA server URL: https://next.elitea.ai
Personal access token: ********
Project: Elitea Dev
Model for Codex CLI: every request of the session › GPT-6-Luna
Codex gets EliteA models and the EliteA context: agents, pipelines, chats, toolkits and credentials.
Launching Codex CLI with GPT-6-Luna (environment next.elitea.ai, project 12)
```

You need Node.js 22.21+ or 24+ (not 23: older versions can't reach EliteA from Codex's sandbox), and [Claude Code](https://docs.claude.com/en/docs/claude-code) 2.1.284+,
[Codex CLI](https://github.com/openai/codex) 0.150.0+ (`npm install -g @openai/codex`) or
[GitHub Copilot CLI](https://github.com/github/copilot-cli) 1.0.122+ (`npm install -g @github/copilot`;
tested with 1.0.125).

## Commands at a glance

| Command                                                                       | What it does                                                                                                                 |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `elitea-cli login`                                                            | Log in to an EliteA server with a personal access token and pick a project                                                   |
| `elitea-cli logout`                                                           | Forget the stored token (the environment stays)                                                                              |
| `elitea-cli status`                                                           | Show environment, server, user, project and saved model choices                                                              |
| `elitea-cli env list\|add\|use\|remove`                                       | Manage saved environments (servers)                                                                                          |
| `elitea-cli projects`                                                         | List your projects                                                                                                           |
| `elitea-cli project [id\|name]`                                               | Switch the active project                                                                                                    |
| `elitea-cli models`                                                           | List models available in the active project                                                                                  |
| `elitea-cli agents` / `agents list`                                           | List agents **and** pipelines in the project                                                                                 |
| `elitea-cli agents get <agent>`                                               | Show an agent's configuration                                                                                                |
| `elitea-cli agents versions <agent>`                                          | List an agent's versions                                                                                                     |
| `elitea-cli agents run <agent> [message]`                                     | Run an agent once and print its answer (scripts, CI)                                                                         |
| `elitea-cli agents chat [agent] [message]`                                    | Chat with an agent (interactive, or one question and one answer)                                                             |
| `elitea-cli agents create -f <file>`                                          | Create an agent from a JSON or YAML file                                                                                     |
| `elitea-cli agents update <agent> -f <file>`                                  | Change a version from a file (`--dry-run`: show the diff)                                                                    |
| `elitea-cli agents edit <agent>`                                              | Edit a version as YAML in your editor                                                                                        |
| `elitea-cli agents version create\|default <agent> <name>`                    | Create a version as a copy, or set the default one                                                                           |
| `elitea-cli agents delete <agent>`                                            | Delete an agent, or one version with `--agent-version`                                                                       |
| `elitea-cli pipelines list`                                                   | List pipelines only                                                                                                          |
| `elitea-cli pipelines get <pipeline>`                                         | Show a pipeline's configuration and YAML                                                                                     |
| `elitea-cli pipelines versions <pipeline>`                                    | List a pipeline's versions                                                                                                   |
| `elitea-cli pipelines run <pipeline> [input]`                                 | Run a pipeline once and print its output                                                                                     |
| `elitea-cli pipelines create\|update\|edit\|version\|delete`                  | The same as for agents, on pipelines (and `--yaml` for the pipeline YAML only)                                               |
| `elitea-cli pipelines validate -f <file>`                                     | Check pipeline YAML on EliteA without saving it                                                                              |
| `elitea-cli skills` / `skills list`                                           | List skills in the project                                                                                                   |
| `elitea-cli skills get\|versions <skill>`                                     | Show a skill and one version, or list its versions                                                                           |
| `elitea-cli skills run <skill> [message]`                                     | Run a skill alone once (no tools) and print its answer                                                                       |
| `elitea-cli skills create\|update\|edit\|version\|delete`                     | The same as for agents, on skills                                                                                            |
| `elitea-cli skills create <folder>` / `pull` / `push`                         | A skill as a local folder: SKILL.md and its files ([Skills as folders](#skills-as-folders))                                  |
| `elitea-cli skills files <skill>`                                             | The files of a skill version, with sizes and sha256                                                                          |
| `elitea-cli skills export\|import`                                            | Save a skill as EliteA's .md/.zip, or create skills from one                                                                 |
| `elitea-cli agents skills add\|remove <agent> <skill>`                        | Attach a skill to an agent version, or detach it                                                                             |
| `elitea-cli credentials types\|list\|get`                                     | Credential types and their fields; saved credentials, secrets as `****`                                                      |
| `elitea-cli credentials create\|update -f <file>`                             | Create or change a credential; secrets only via `--secret` / `--secret-env`                                                  |
| `elitea-cli credentials test\|delete <credential>`                            | Check a credential's connection, or delete it                                                                                |
| `elitea-cli toolkits types [type]`                                            | Toolkit types the project can use, or one type's settings and tools                                                          |
| `elitea-cli toolkits list\|get\|tools`                                        | Saved toolkits (secrets as `****`), one toolkit, the tools it exposes                                                        |
| `elitea-cli toolkits create\|update -f <file>`                                | Create or change a toolkit; `credential: "<title>"`, secrets via `--secret` / `--secret-env`                                 |
| `elitea-cli toolkits test <toolkit> <tool>`                                   | Run one tool once and print its result                                                                                       |
| `elitea-cli toolkits delete <toolkit>`                                        | Delete a toolkit (agents that use it lose it)                                                                                |
| `elitea-cli agents toolkits add\|remove <agent> <toolkit>`                    | Attach a toolkit to an agent version, or detach it                                                                           |
| `elitea-cli indexes list\|status\|get <toolkit> [<index>]`                    | A toolkit's search indexes: state, counts, saved settings, history ([Indexes](#indexes))                                     |
| `elitea-cli indexes create\|run <toolkit> <index> [--wait]`                   | Build a new index, or re-index one (`--clean`: every item)                                                                   |
| `elitea-cli indexes update\|edit\|stop\|delete <toolkit> <index>`             | Change an index's saved settings, stop its run, delete it                                                                    |
| `elitea-cli indexes search\|check <toolkit> …`                                | Search an index, or check its source for changes                                                                             |
| `elitea-cli agents subagents list\|add\|remove <agent> [<subagent>]`          | An agent's sub-agents (agents or pipelines it calls as tools); add or remove one ([Sub-agents](#sub-agents))                 |
| `elitea-cli chats list`                                                       | Your chats in the project (the web UI's chat list), newest first                                                             |
| `elitea-cli chats show <id>`                                                  | A chat's messages, oldest first, in full                                                                                     |
| `elitea-cli chats send <id> [message]`                                        | Send a message to an existing chat, as `agents run` does                                                                     |
| `elitea-cli chats delete <id>…`                                               | Delete chats                                                                                                                 |
| `elitea-cli artifacts buckets list\|create\|retention\|delete`                | Artifact buckets: list, create, change retention, delete with their files                                                    |
| `elitea-cli artifacts ls\|upload\|download\|rm\|mv <bucket> …`                | Files in a bucket: list, upload, download byte for byte, delete, rename                                                      |
| `elitea-cli agents\|pipelines\|toolkits export <name>…`                       | Save items with their toolkits, nested agents and skills to one file ([Export, import and fork](#export-import-and-fork))    |
| `elitea-cli agents\|pipelines\|toolkits import <file>`                        | Create items from an export file (.json, .md or .zip); `--dry-run` previews                                                  |
| `elitea-cli agents\|pipelines\|toolkits\|skills fork <name> --to-project <p>` | Copy an item into another project                                                                                            |
| `elitea-cli chats export\|import`                                             | Save a chat to an encrypted file, or create a chat from one                                                                  |
| `elitea-cli folders list\|show [--type t]`                                    | EliteA folders of the Agents, Pipelines, Skills, Toolkits, MCPs and Credentials menus, and their items ([Folders](#folders)) |
| `elitea-cli folders create\|rename\|pin\|unpin\|delete`                       | Create, rename, pin (for the whole project) or delete a folder; items are never deleted                                      |
| `elitea-cli folders move\|remove <item>… --type t`                            | Move items into a folder, or out of theirs (also `agents\|pipelines\|skills\|toolkits\|credentials move`)                    |
| `elitea-cli launch claude\|codex`                                             | Start Claude Code or Codex with EliteA as the model provider (`--check`: test the setup)                                     |
| `elitea-cli api <METHOD> <path>`                                              | Call any EliteA API endpoint with the stored token                                                                           |
| `elitea-cli config list\|get\|set\|unset`                                     | Show and change CLI settings (output, color, timeout)                                                                        |
| `elitea-cli completion bash\|zsh\|fish\|powershell`                           | Print a shell completion script                                                                                              |
| `elitea-cli version`                                                          | Print the elitea-cli and Node.js versions (`--version`: the version only)                                                    |

Every command prints its options and examples with `--help`, e.g. `elitea-cli pipelines run --help`.

### Options shared by most commands

| Option                     | Meaning                                                                                                                                         |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `--env <name>`             | Run this one command against another saved environment (see [Environments](#environments))                                                      |
| `-p, --project <id\|name>` | Use this project instead of the active one, without switching                                                                                   |
| `-o, --output <format>`    | `table` (default), `json` or `yaml`. `--json` is the same as `-o json`                                                                          |
| `-q, --quiet`              | Print only the primary id, for `$(…)`: the conversation id of `run --no-wait`, the new or deleted id                                            |
| `--yes`                    | Don't ask before deleting, removing or overwriting (required outside a terminal)                                                                |
| `--no-color`               | No ANSI colours (also `NO_COLOR=1` or `config set color never`)                                                                                 |
| `--debug`                  | Log every request as `METHOD path → status (ms)` and the stack of a failure to stderr. Tokens, passwords, secrets and keys are masked as `****` |

Global options (`-q`, `--yes`, `--no-color`, `--debug`, `--env`) may come before or after the command.

**stdout holds only the result** (the table, the JSON document, the answer). Progress, spinners,
hints and warnings go to stderr, and no spinner is drawn when stdout is not a terminal. With
`-o json` (or `--json`) an error is printed to stderr as one JSON line and stdout stays empty:

```json
{
  "error": {
    "status": 403,
    "code": "TOKEN_SCOPE_OPERATION",
    "message": "This token is not allowed to do this (TOKEN_SCOPE_OPERATION). …",
    "exit": 4
  }
}
```

The default of `-o` for `agents get|versions`, `pipelines list|get|versions|run`, `agents run`
and `config list` is `ELITEA_CLI_OUTPUT`, then `config set output …`, then `table`. `projects`,
`models`, `agents [list]`, `agents chat` and `status` keep their text output unless `-o` is given.

### Naming an agent or pipeline

Wherever a command takes `<agent>` or `<pipeline>` you can give:

- the **id** (`42`),
- the **exact name** (`"Code reviewer"`, quotes needed for spaces),
- the name in **any case** (`"code reviewer"`),
- a **part of the name**, if only one item matches (`review`).

If nothing matches, or several items match, the command exits with code 5 and lists the candidates.
In a terminal, leaving the name out opens an interactive picker.

`agents …` commands accept both agents and pipelines. `pipelines …` commands accept only pipelines:
giving them a classic agent exits with code 5.

## Account and projects

### `login`

```sh
elitea-cli login                                     # asks for the URL, token and project
elitea-cli login --url https://dev.example.com       # skip the URL question
echo "$TOKEN" | elitea-cli login --url https://dev.example.com --token-stdin -p "My project"
```

| Option                     | Meaning                                                             |
| -------------------------- | ------------------------------------------------------------------- |
| `--url <url>`              | EliteA server URL                                                   |
| `--env <name>`             | Log in to this saved environment                                    |
| `-p, --project <id\|name>` | Project to use (otherwise you pick it from a list)                  |
| `--token-stdin`            | Read the token from stdin instead of asking                         |
| `--no-browser`             | Don't open the token page in a browser                              |
| `--allow-http`             | Allow a plain `http://` server when there is no terminal to confirm |

### `logout`

```sh
elitea-cli logout              # forget the token of the active environment
elitea-cli logout --env prod   # ... of another environment
elitea-cli logout --all        # ... of all environments
```

The environment itself (URL, project, model choices) stays saved.

### `status`

```sh
elitea-cli status          # environment, server, user, project, model choices
elitea-cli status -o json
```

### `projects` / `project`

```sh
elitea-cli projects                 # list your projects, the active one marked
elitea-cli projects --json
elitea-cli project                  # pick the active project from a list
elitea-cli project 12               # switch by id
elitea-cli project "Team project"   # switch by name
```

### `models`

```sh
elitea-cli models          # models available in the active project
elitea-cli models --json
```

## Agents

### `agents` / `agents list`: list

Lists agents and pipelines in the project, newest first. All pages are fetched.
Columns: `ID NAME TYPE STATUS DESCRIPTION FOLDER` (`FOLDER`: the item's [EliteA folder](#folders)).

```sh
elitea-cli agents                                      # everything
elitea-cli agents list --type agent                    # classic agents only
elitea-cli agents list --type pipeline                 # pipelines only
elitea-cli agents list -s review                       # name contains "review"
elitea-cli agents list --tag jira --tag qa             # has both tags
elitea-cli agents list --status published --status draft
elitea-cli agents list --mine --limit 5 -o json
```

| Option                     | Meaning                                                                                                                                 |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `--type <agent\|pipeline>` | Only agents or only pipelines (default: both)                                                                                           |
| `-s, --search <text>`      | Only items whose name matches the text                                                                                                  |
| `--tag <name>`             | Only items with this tag. Repeatable: all given tags must match                                                                         |
| `--status <status>`        | Only items with a version in this status: `draft`, `published`, `on_moderation`, `rejected`, `user_approval`, `unpublished`. Repeatable |
| `--mine`                   | Only items you authored                                                                                                                 |
| `--limit <n>`              | Show at most n items                                                                                                                    |
| `--in-folder <folder>`     | Only items in this [EliteA folder](#folders) (name or id); `none` = items in no folder                                                  |
| `-p`, `-o`, `--json`       | See [shared options](#options-shared-by-most-commands)                                                                                  |

### `agents get <agent>`: show configuration

Shows the agent and one of its versions: model, instructions, toolkits, skills and variables.
In text mode only the first 20 lines of the instructions are shown. JSON and YAML carry everything.

```sh
elitea-cli agents get "Code reviewer"                        # default version
elitea-cli agents get "Code reviewer" --agent-version v2     # another version, by name or id
elitea-cli agents get "Code reviewer" -o json > reviewer.json
```

| Option                       | Meaning                                                                               |
| ---------------------------- | ------------------------------------------------------------------------------------- |
| `--agent-version <name\|id>` | Version to show (default: the default version)                                        |
| `-o json\|yaml`              | The version object exactly as EliteA returns it, plus `cli: {default_version, agent}` |

### `agents versions <agent>`: list versions

```sh
elitea-cli agents versions "Code reviewer"
elitea-cli agents versions 42 -o json
```

Columns: `ID NAME STATUS DEFAULT AUTHOR CREATED`. `*` in `DEFAULT` marks the default version.

### `agents run <agent> [message]`: run once

Sends one message to the agent in a **new private conversation**, waits for the answer and prints
it. Made for scripts and CI. See [Running from scripts](#running-agents-and-pipelines-from-scripts)
for the JSON output and exit codes.

```sh
elitea-cli agents run "Code reviewer" "Review this function: ..."
elitea-cli agents run "Code reviewer" -f diff.txt            # input from a file
git diff | elitea-cli agents run "Code reviewer" -f -        # input from stdin
elitea-cli agents run 42 "Hi" --var language=uk --var tone=short
elitea-cli agents run 42 "Hi" --agent-version v2 --timeout 10
elitea-cli agents run 42 "Nightly report" --no-wait          # print the conversation id, don't wait
elitea-cli agents run 42 "Hi" -o json | jq -r .answer
```

| Option                            | Meaning                                                                                                                         |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `[message]` / `-f, --file <path>` | The input: as an argument, from a file, or from stdin with `-f -`. Required, must not be empty                                  |
| `--agent-version <name\|id>`      | Version to run (default: the default version)                                                                                   |
| `--var <key=value>`               | Set a variable of the version for this run only. Repeatable. Unknown names exit 2 and list the version's variables              |
| `--timeout <minutes>`             | Stop waiting after this long, 1–240 (default: `ELITEA_CLI_TIMEOUT`, then `config set timeout`, else 30). The run itself goes on |
| `--no-wait`                       | Return as soon as EliteA accepts the message: prints the conversation id (exit 0)                                               |
| `-o json\|yaml`                   | `{status, answer, conversation_id, conversation_url, agent, version}`                                                           |

### `agents chat [agent] [message]`: chat

```sh
elitea-cli agents chat                              # pick an agent, then chat interactively
elitea-cli agents chat "Code reviewer"              # interactive chat with this agent
elitea-cli agents chat "Code reviewer" "Hi" --json  # one question, one answer: {answer, conversation_id, agent}
elitea-cli agents chat "Code reviewer" "And the tests?" -c 1234   # continue conversation 1234
```

| Option                    | Meaning                                                 |
| ------------------------- | ------------------------------------------------------- |
| `--agent-version <name>`  | Agent version (default: the default version)            |
| `-c, --conversation <id>` | Continue an existing conversation                       |
| `--json`                  | One-shot mode: print `{answer, conversation_id, agent}` |

Commands inside the interactive chat:

| Command          |                                              |
| ---------------- | -------------------------------------------- |
| `/new`           | Start a new conversation with the same agent |
| `/agent`         | Switch to another agent                      |
| `/help`          | Show these commands                          |
| `/exit`, `/quit` | Leave                                        |

Use `chat` to talk to an agent and `run` to call it from scripts: `run` always starts a new
conversation, has a timeout, `--var`, `--no-wait` and exit codes for every outcome.

## Pipelines

`pipelines …` work like the matching `agents …` commands, with the same options, but only on
pipelines.

### `pipelines list`

```sh
elitea-cli pipelines list
elitea-cli pipelines list -s release --status published -o json
```

Options: `-s`, `--tag`, `--status`, `--mine`, `--limit`, `--in-folder`, `-p`, `-o`, the same as in
[`agents list`](#agents--agents-list-list) (`--in-folder` takes a pipeline folder).

### `pipelines get <pipeline>`

Shows the pipeline, one of its versions and its **whole** YAML.

```sh
elitea-cli pipelines get "Release notes"
elitea-cli pipelines get "Release notes" --agent-version v3
elitea-cli pipelines get "Release notes" --yaml-only > release-notes.yaml   # just the YAML
elitea-cli pipelines get "Release notes" -o json
```

| Option                       | Meaning                                                 |
| ---------------------------- | ------------------------------------------------------- |
| `--agent-version <name\|id>` | Version to show (default: the default version)          |
| `--yaml-only`                | Print only the pipeline YAML, e.g. to save it as a file |
| `-o json\|yaml`              | The version object exactly as EliteA returns it         |

### `pipelines versions <pipeline>`

```sh
elitea-cli pipelines versions "Release notes"
```

Columns: `ID NAME STATUS DEFAULT AUTHOR CREATED`.

### `pipelines run <pipeline> [input]`

Runs the pipeline once in a new private conversation and prints its output. A pipeline needs input:
running it without any exits with code 2.

```sh
elitea-cli pipelines run "Release notes" "Changes since 1.4"
elitea-cli pipelines run "Release notes" -f changes.md
cat changes.md | elitea-cli pipelines run "Release notes" -f -
elitea-cli pipelines run "Release notes" -f changes.md --var version=1.5 -o json | jq -r .answer
```

Options: `-f`, `--agent-version`, `--var`, `--timeout`, `--no-wait`, `-p`, `-o`, the same as in
[`agents run`](#agents-run-agent-message-run-once).

## Agents and pipelines as files

Keep agents and pipelines in Git, review changes as code, and apply them to an environment
without the UI. Files use **EliteA's own JSON shape**; a YAML file is the same structure.
Examples: [examples/agent.yaml](examples/agent.yaml), [examples/pipeline.yaml](examples/pipeline.yaml).

Every command here except `pipelines validate` changes something: a viewer gets exit 4, and a
scoped token needs the `build` operation. Editors and admins can run them, and so can the owner of a
personal project.

### `create`

```sh
elitea-cli agents create -f examples/agent.yaml
elitea-cli agents create -f reviewer.json -q            # prints only the new id
cat agent.yaml | elitea-cli agents create -f -
elitea-cli pipelines create -f examples/pipeline.yaml
elitea-cli pipelines create --name "Release notes" --yaml release-notes.yaml [--model gpt-5-mini] [--description "…"]
```

Prints `Created agent "<name>" (<id>), version base (<version id>)`; `-o json` prints the object EliteA
returns. The file is sent as EliteA's create body. A file without `versions` gets one `base`
version from its top-level `instructions`, `llm_settings`, `agent_type`, `tools`, `variables`, … so
`{name, instructions, llm_settings}` is enough. Fields the file leaves out are not sent: EliteA's
defaults apply (a classic agent; `pipelines create` sets `agent_type: pipeline`). `llm_settings` is
required by EliteA; `{}` (or no `--model`) uses the project's default model.

A file that is not valid JSON or YAML fails before anything is sent (`<file>: not valid JSON or YAML
(line N: …)`, exit 2). EliteA's own refusals (two versions, a version not named `base`, broken
pipeline YAML, too many conversation starters) are printed one per line, exit 6. A name already used
by another agent or pipeline is allowed by EliteA: the item is created and a note goes to stderr.

### `update`

```sh
elitea-cli agents get "Code reviewer" -o yaml > reviewer.yaml       # edit reviewer.yaml
elitea-cli agents update "Code reviewer" -f reviewer.yaml --dry-run  # unified diff, nothing sent
elitea-cli agents update "Code reviewer" -f reviewer.yaml
elitea-cli agents update 42 -f v2.yaml --agent-version v2
elitea-cli pipelines update "Release notes" --yaml release-notes.yaml   # only the pipeline YAML
```

Changes one version (`--agent-version`, default: the default version) and prints
`Updated <name>/<version>`. The file is what `get -o json|yaml` prints; the server's fields in it
(`id`, `author`, `created_at`, `status`, `instructions_sha256`, `cli`, …) are ignored. Only the
fields that differ from the version are sent, and **fields the file leaves out keep their value**.
A file never renames a version.

- **A `tools` list replaces the attached toolkits** of the version: toolkits not in the list are
  detached, new ones attached, and `settings.selected_tools` of an entry sets which of its tools the
  version uses (left out: all for a new toolkit, unchanged for an attached one). Only each entry's
  `id` and `selected_tools` count; the toolkit's other settings are changed with `toolkits update`.
  stderr shows `This update changes the attached toolkits (<before> → <after>)`, and `--dry-run`
  shows it in the diff. `tools: []` detaches all; a file without `tools` leaves them as they are.
  A toolkit id that doesn't exist → exit 5, nothing sent. EliteA changes toolkits one by one: if
  it refuses one part-way, the CLI says what was already applied and exits 6.
- A published version can't be changed: EliteA's text and `Create a new version with
elitea-cli agents version create`, exit 6.
- Before saving, the version is read again. If someone saved it since (its instructions changed),
  you are asked `… was changed on the server since you opened it. Overwrite?`. Outside a terminal,
  or on no, nothing is sent (exit 6); `--yes` overwrites.

### `edit`

```sh
elitea-cli agents edit "Code reviewer"            # the version as YAML
elitea-cli pipelines edit "Release notes"         # only the pipeline YAML
```

Opens the version in `$VISUAL`, else `$EDITOR`, else `vi` (`notepad` on Windows). Saving and closing
sends the change; closing without a change prints `No changes`. The file is created with mode 0600 in
the OS temp folder and deleted afterwards. For pipelines the YAML is checked with
`pipelines validate` first: errors block the save, warnings don't. When EliteA refuses the change you
are asked `Edit again?`; on no, your edits stay in the temp file, whose path is printed (exit 6).

`edit` needs a terminal; in scripts use `update -f`. An editor that exits non-zero saves nothing
(exit 1); a file saved empty saves nothing (exit 2).

### `version create` / `version default`

```sh
elitea-cli agents version create "Code reviewer" v2              # copy of the default version
elitea-cli agents version create "Code reviewer" v3 --from v2 -q # prints only the new version id
elitea-cli agents version default "Code reviewer" v2             # `agents versions` marks it *
```

The new version is a copy of `--from` (default: the default version): instructions, model,
variables, toolkits and skills. A name the item already has exits 6.

### `delete`

```sh
elitea-cli agents delete "Code reviewer"                         # the agent and all its versions
elitea-cli agents delete "Code reviewer" --agent-version v1      # one version
elitea-cli agents delete 42 --agent-version v1 --replace-with v2 --yes
```

Asks for confirmation (see [Deleting and overwriting](#deleting-and-overwriting)). Deleting a version
also disables its schedules. EliteA refuses to delete the default version, the `base` version and
published versions. It also refuses a version other agents or pipelines use, and the CLI then adds
`Pass --replace-with <version> to move them to another version first`. A whole agent with a published
version is refused too ("Unpublish first"); otherwise it is deleted with its webhooks, even when other
agents use it. `pipelines delete` refuses a classic agent.

### `pipelines validate`

```sh
elitea-cli pipelines validate -f release-notes.yaml
elitea-cli pipelines validate -f release-notes.yaml -o json      # EliteA's {valid, errors, warnings}
```

Nothing is saved, and viewers may run it. Prints one line per problem, then `Valid` or
`N error(s), M warning(s)`:

```
ERROR draft.transitions [unknown_transition_target]: Node 'draft' has a transition to 'reviw' which does not exist. Check the node id spelling.
WARN draft.llm_settings.model_name [llm_no_model]: LLM node 'draft' has no model_name in llm_settings. The pipeline's LLM settings will be used as a fallback.
1 error(s), 1 warning(s)
```

Exit code: 0 when valid (warnings allowed), 6 when not.

## Skills

A skill is a named, versioned set of instructions that agents use. It has no model, toolkits or
variables of its own; a version's `run_settings` only matter when the skill runs alone.
`skills …` work like the matching `agents …` commands. Skills are named the same way as agents
([Naming an agent or pipeline](#naming-an-agent-or-pipeline)): an id, the exact name, any case, or a
unique part. `--skill-version <name|id>` picks a version (default: the default version).
Example file: [examples/skill.yaml](examples/skill.yaml).

```sh
elitea-cli skills list --mine
elitea-cli skills get release-notes -o yaml > release-notes.yaml   # edit instructions
elitea-cli skills update release-notes -f release-notes.yaml --dry-run
elitea-cli skills run release-notes -f diff.txt --model gpt-5-mini
```

### `skills` / `skills list`

Lists the project's skills, newest first, all pages. Columns: `ID NAME PUBLISHED TAGS DESCRIPTION
FOLDER` (`PUBLISHED` = yes when a version is published; `FOLDER`: the [EliteA folder](#folders)). None → `No skills found` on stderr, `[]` in JSON.

| Option                 | Meaning                                                                                                                                              |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `-s, --search <text>`  | Only skills whose name or description matches                                                                                                        |
| `--tag <name>`         | Only skills with this tag. Repeatable: all must match. An unknown tag exits 5                                                                        |
| `--status <status>`    | Only skills with a version in this status: `draft`, `published`, `on_moderation`, `rejected`, `user_approval`, `unpublished`, `embedded`. Repeatable |
| `--mine`               | Only skills where you authored a version                                                                                                             |
| `--limit <n>`          | Show at most n skills                                                                                                                                |
| `--in-folder <folder>` | Only skills in this [EliteA folder](#folders); `none` = in no folder                                                                                 |

### `skills get <skill>` / `skills versions <skill>`

`get` shows the skill (name, id, description), one version (name, id, status, author, created), the
default version, the run model (`project default` when none is set; `Project context: ignored` when
the version leaves it out), its tags and the first 20 lines of the instructions. `-o json|yaml`
prints the object EliteA returns (`versions`, `version_details`, `default_version_id`) plus
`cli: {default_version, skill}`. `versions` lists `ID NAME STATUS DEFAULT AUTHOR CREATED`; `*` marks
the default version.

### `skills run <skill> [message]`

**Runs the skill alone: its instructions are the system prompt; no tools are available.** The run
is saved to the skill's Run History in EliteA as an API run by you.

| Option                            | Meaning                                                                                                                                                                                                                                                  |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `[message]` / `-f, --file <path>` | The input: as an argument, from a file, or from stdin with `-f -`. Required, must not be empty                                                                                                                                                           |
| `--skill-version <name\|id>`      | Version to run (default: the default version)                                                                                                                                                                                                            |
| `--model <name>`                  | A model from `elitea-cli models`; else the version's run model, else the project default. A model not in the project exits 5 and nothing is sent. When EliteA ran another model, stderr says `Model '<name>' was not available; the project default ran` |
| `--timeout <minutes>`             | Stop waiting after this long, 1–240 (default: `ELITEA_CLI_TIMEOUT`, then `config set timeout`, else 30). Then `The skill is still running on EliteA; see its Run History`, exit 8; the run goes on                                                       |
| `-o json\|yaml`                   | `{status, answer, skill, version, model, model_fallback}`                                                                                                                                                                                                |

### Skills as files: `create`, `update`, `edit`

```sh
elitea-cli skills create -f examples/skill.yaml          # Created skill 'release-notes' (41), version base (52)
elitea-cli skills get release-notes -o yaml > s.yaml      # edit s.yaml
elitea-cli skills update release-notes -f s.yaml --dry-run
elitea-cli skills update release-notes -f s.yaml          # Updated release-notes/base
elitea-cli skills edit release-notes                      # the version as YAML in $VISUAL / $EDITOR
```

- **create** takes the short form `{name, description, instructions, tags?, run_settings?}`, EliteA's
  own create body `{name, description, versions: [{name: base, instructions, tags, run_settings}]}`,
  or the file `skills get -o yaml` prints (`version_details` becomes the base version). A file with
  both `versions` and top-level `instructions` exits 2. A name that breaks EliteA's rule (lowercase
  letters, digits and hyphens) gets EliteA's text, exit 6. A name another skill has is allowed: the
  skill is created with `Note: another skill is named '<name>' (<id>)` on stderr.
- **update** takes the file `skills get -o json|yaml` prints. `description` changes the skill;
  `version_details.instructions`, `tags` and `run_settings` change the version (`run_settings: null`
  clears them). Server fields (`id`, `status`, `author`, `created_at`, `cli`, …) are ignored, only
  changed fields are sent, and fields the file leaves out keep their value. `--dry-run` prints a
  unified diff and sends nothing. A file of another version exits 6 (`update does not rename
versions`). A published version gets EliteA's text and `Create a new version with elitea-cli skills
version create`, exit 6. When the description and the version both change, the description is saved
  first; if EliteA then refuses the version, you get `Saved the description; the version was not
saved: <reason>`, exit 6, and running it again saves the rest.
- Before saving, the version is read again. If its instructions, tags or run settings changed since
  the file was read, you are asked `<skill>/<version> was changed on the server since you opened it.
Overwrite?`. Outside a terminal, or on no, nothing is sent (exit 6); `--yes` overwrites.
- **edit** opens description, instructions, tags and run settings in a 0600 temp file and saves by
  the same rules; a refusal asks `Edit again?`. It needs a terminal: in scripts use `update -f`.

### `skills version create|default` / `skills delete`

```sh
elitea-cli skills version create release-notes v2 --from base   # a copy, with its files
elitea-cli skills version default release-notes v2              # `skills versions` marks it *
elitea-cli skills delete release-notes                          # the skill and all its versions
elitea-cli skills delete release-notes --skill-version v1 --yes # one version
```

`version create` copies the instructions, tags, run settings and files of `--from` (default: the
default version); `base` or an existing name gets EliteA's text, exit 6. `delete` asks first
(`--yes` skips it). EliteA refuses to delete a skill with a published version, the only version of a
skill (the CLI adds `To delete the whole skill: elitea-cli skills delete <skill>`), a published
version (`Unpublish it first`) and a version attached to agents: detach it first with
`agents skills remove`. After deleting the default version the CLI prints the new default.

A viewer can list, get and show versions; the other commands are refused with exit 4. A scoped
token needs `run` for `skills run` and `build` for the commands that change something.

### Skills as folders

Keep a skill in your repo as a folder and sync it with EliteA. These are folders on your disk, not
[EliteA folders](#folders):

```
skills/release-notes/
├── SKILL.md              # frontmatter name + description; the body is the instructions
├── templates/notes.md    # every other file is a skill file at the same path
├── scripts/run.py
└── .eliteaignore         # optional, gitignore syntax: paths not sent
```

```markdown
---
name: release-notes
description: Writes release notes from merged PRs
---

Write release notes. Use templates/notes.md as the layout.
```

```sh
elitea-cli skills create ./skills/release-notes --dry-run   # what would be sent
elitea-cli skills create ./skills/release-notes             # Created skill 'release-notes' (41) with 3 files
elitea-cli skills pull release-notes ./skills/release-notes --skill-version v2
elitea-cli skills push release-notes ./skills/release-notes --dry-run
elitea-cli skills push release-notes ./skills/release-notes # Pushed: 0 added, 1 changed, 2 unchanged
elitea-cli skills files release-notes                       # PATH SIZE TEXT SHA256
elitea-cli agents skills add "Release bot" release-notes
```

| Command                                                                         | What it does                                                                               |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `skills files <skill>`                                                          | `PATH SIZE TEXT SHA256` (sizes in bytes, sha256 cut to 12 characters; full in `-o json`)   |
| `skills create <folder> [--dry-run]`                                            | A new skill with version `base` and every file. All or nothing                             |
| `skills pull <skill> <folder> [--force]`                                        | Write SKILL.md (as EliteA exports it) and every file, byte for byte                        |
| `skills push <skill> <folder> [--delete] [--dry-run]`                           | Upload new and changed files, the instructions and description, to a draft version         |
| `skills export <skill> [-O <file>] [--force]`                                   | Save EliteA's `.md` (no files) or `.zip` (`<name>/SKILL.md` + files)                       |
| `skills import <file>`                                                          | Create skills from a `.md`, `.zip` or `.skill`; a Claude plugin ZIP creates all its skills |
| `agents skills add <agent> <skill> [--skill-version <v>] [--agent-version <v>]` | Attach a skill version to an agent version                                                 |
| `agents skills remove <agent> <skill> [--agent-version <v>]`                    | Detach it                                                                                  |

- **SKILL.md** needs `name` and `description` in its frontmatter (else `SKILL.md needs 'name' and
'description' in its frontmatter`, exit 6). The name is lowercase letters, digits and hyphens, at
  most 64 characters, without `claude` or `anthropic`. On EliteA SKILL.md is the version's
  instructions, not a file. As in any YAML, quote a description that has ` #` or `: ` in it.
- **Not sent**: `.git/`, `.DS_Store`, `__MACOSX/`, `.eliteaignore` itself and the paths it names.
  Symbolic links are skipped (`Skipped symlink <path>`). A file path EliteA refuses (over 1024
  characters, over 16 folders deep, `\`, `..`) → `<path>: not allowed as a skill file path`, exit 6,
  nothing sent. A folder with `.claude-plugin/plugin.json` is a plugin: use `skills import` on its ZIP.
- **create** sends the folder as one package; EliteA creates the skill and all its files in one
  step, so a refused file (size, count, instructions length) leaves no skill and names the file,
  exit 6. A name another skill has is allowed: `Note: another skill is named '<name>' (<id>). To
update it instead: elitea-cli skills push <id> <folder>`.
- **pull** writes into an empty folder (or one with only `.git/`); otherwise `<folder> is not empty;
use --force`, exit 6. With `--force` SKILL.md and the skill's files are replaced; other local files
  stay. A pull checks each file's sha256 against EliteA before it writes anything.
- **push** compares sha256 and sends only what differs; then the description and instructions. A
  second push with no change → `No changes`, exit 0. Files only on EliteA are kept and listed as
  `Only on ELITEA: <path> (use --delete to remove)`; `--delete` deletes them. Refused before
  anything is sent: a published version (`Version '<v>' is published and can't change. Create a
draft: elitea-cli skills version create <skill> <new name>`), a SKILL.md that names another skill,
  or one pulled from another version (its `metadata.elitea-version`). A push that stops part-way
  prints what was applied and what was not (exit 6); running it again finishes the rest.
- **Limits** (EliteA's, admin-configurable; defaults): a file at most 10 MB, a version at most
  30 MB and 500 files, instructions at most 50,000 characters, at most 50 skills per agent. The CLI
  does not check sizes itself: EliteA's text names the limit, exit 6. An agent at the skill cap →
  `<agent> already has <n> skills (the project limit)`, exit 7.
- **agents skills**: already attached → `Already attached`, exit 0; a published agent version →
  EliteA's refusal, exit 6; `remove` of a skill that is not attached → exit 5. Pipelines take no
  skills: `pipelines skills …` → `Skills attach to agents only`, exit 2.
- **Roles**: a viewer can `files`, `pull` and `export`; `create`, `push`, `import` and `agents
skills` need an editor or admin (else exit 4). With a scoped token these writes need `build`.

## Credentials

Credentials (Jira, GitHub, AI provider keys, …) can be prepared by script without a secret ever
reaching the screen, the shell history or Git. A stored secret cannot be read back: `get`, `list`
and every `-o json|yaml` print secret fields as `****`, and `--debug` masks them too.

```sh
elitea-cli credentials types                       # TYPE, TITLE, SECTION, FIELDS (* required, (secret))
elitea-cli credentials types --type jira -o json   # the type's full schema
elitea-cli credentials list [--type github]        # ID, TITLE, TYPE, SCOPE, STATUS, NAME, FOLDER (--in-folder <f>)
elitea-cli credentials get "Jira EL"               # every field; secrets as ****
```

`list` shows what the project can use, in the order EliteA looks a title up: the project's own
credentials, then, in a team project, your personal ones (as the UI's credential picker offers
them), then those shared from the public project. `SCOPE` is `project`, `personal` (your personal
project) or `shared` (shared from the public project). `STATUS` is the result of the last check
EliteA stored (`ok`, `failed`, `unknown`); `list` runs no check.

Name a credential by id, uuid, title (`elitea_title`) or label. Ids are unique per project only: an
id used by two of those projects is never guessed (`matches several`, exit 5, with each one's
title and uuid), and `list` says which ids are used twice. A title in two of them resolves as
EliteA resolves it: the project's own first, then personal, then shared.

A **shared** credential lives in the public project, where admins share it with every project.
`shared: true` in a file is refused anywhere else (exit 2, nothing sent): there EliteA would store
the flag and share nothing.

### `create` / `update`

The file uses EliteA's shape. Leave secret fields **out of the file**:

```yaml
# jira-cred.yaml
elitea_title: jira_el # unique id: letters, digits, _
label: Jira EL
type: jira
data:
  base_url: https://jira.example.com
  username: ada
```

```sh
printf %s "$JIRA_TOKEN" | elitea-cli credentials create -f jira-cred.yaml --secret api_key
elitea-cli credentials create -f jira-cred.yaml --secret-env api_key=JIRA_TOKEN
elitea-cli credentials create -f jira-cred.yaml --secret api_key      # in a terminal: masked prompt
```

- `--secret <field>` asks with a masked prompt in a terminal; otherwise it reads stdin (one
  trailing newline is dropped), so only one `--secret` works without a terminal: give the others
  with `--secret-env`.
- `--secret-env <field>=<VAR>` takes the value from an environment variable; unset or empty → exit 2.
- No option takes a secret value itself (it would land in the shell history).
- A secret field with a value in the file → `Secret field must come from --secret or --secret-env,
not from the file`, exit 2, nothing sent. `****` in the file → exit 2 as well.

`update` changes only what the file gives; everything else, secrets included, keeps its stored
value. A file from `credentials get -o yaml` works once its `****` lines are removed. A field set to
`null` is cleared. Before saving, the CLI reads the credential again: if someone changed it in
between, it prints `<title> was changed by someone else; run the command again` (exit 6) and sends
nothing.

```sh
elitea-cli credentials update jira_el -f jira-cred.yaml
printf %s "$NEW_TOKEN" | elitea-cli credentials update jira_el -f jira-cred.yaml --secret api_key
```

EliteA's refusals (a duplicate title, a missing required field, an admin-managed type, a team
sign-in only project admins may change) are printed as EliteA words them, exit 6. A personal
credential listed in a team project is changed, tested and deleted in your personal project. A
credential shared from another project is changed in that project (`-p <id>`).

### `test` / `delete`

```sh
elitea-cli credentials test "Jira EL"      # Connection OK (exit 0) / Connection failed: <reason> (exit 1)
elitea-cli credentials delete jira_el      # asks first; --yes in scripts
```

`test` needs the permission to use secrets: without it EliteA answers 403 (exit 4). Deleting a
credential that toolkits use is not refused; those toolkits fail until they get another one.

OAuth types that need a browser sign-in (Teams, Outlook, SharePoint, Dataverse, …) can be created
from the CLI, but the CLI does not sign in: `get` and `test` print `Sign-in required: open ELITEA →
Credentials → <title> to sign in (<link>)`.

## Toolkits

A toolkit is a configured integration (Jira, GitHub, an MCP server, …) that agents use as tools.
Secret settings are handled as for credentials: never shown (`****` in every output and in
`--debug`), never taken from a file or the command line.

```sh
elitea-cli toolkits types                 # TYPE, TITLE, CREDENTIAL, TOOLS (--mcp: MCP types)
elitea-cli toolkits types jira            # settings (* required, secret), the credential field, the tools
elitea-cli toolkits types jira -o json    # {credential_field, settings, tools, schema}
elitea-cli toolkits list [--type jira] [--search text] [--mcp]   # ID, NAME, TYPE, CREDENTIAL, FOLDER (--in-folder <f>)
elitea-cli toolkits get "Jira EL"         # settings, credential, tools with SELECTED yes/no
elitea-cli toolkits tools "Jira EL"       # NAME, DESCRIPTION, SELECTED
```

A type the project cannot use (blocked on this server, or missing because a platform dependency
is not installed) → `Toolkit type <t> is not available in this project`, exit 5. Name a toolkit by
id or name.

### `create` / `update`

```yaml
# jira-toolkit.yaml
type: jira
name: Jira EL
credential: Jira EL # a credential title or label
settings:
  limit: 10
  selected_tools: [search_using_jql, create_issue] # omitted or []: every tool
```

```sh
elitea-cli toolkits create -f jira-toolkit.yaml          # Created toolkit Jira EL (115)
elitea-cli toolkits update "Jira EL" -f changes.yaml     # only the settings given change
elitea-cli toolkits create -f squad.yaml --secret-env access_key=SQUAD_KEY
```

- `credential:` is looked up among this project's credentials first, then your personal ones,
  then those shared from the public project; only credentials of the type the toolkit needs count.
  No match → `Credential <title> not found in project <id>`, two at the same level → `matches
several`, both exit 5, nothing created. Setting the field yourself (`settings.jira_configuration:
{elitea_title, private}`) works too.
- Secret settings (`toolkits types <type>` marks them) come from `--secret <setting>` or
  `--secret-env <setting>=<VAR>`, as for credentials. A value in the file or `****` → exit 2.
- An unknown tool in `selected_tools` → exit 6, nothing sent. EliteA's refusals (a missing required
  setting, a blocked type, sharing rules) are printed as EliteA words them, exit 6.
- `update` keeps every setting the file leaves out, secrets included; `null` clears a setting. If
  someone changed the toolkit since it was read, exit 6 and nothing is sent.

### `test` / `delete`

```sh
elitea-cli toolkits test "Jira EL" search_using_jql --args '{"jql": "project = EL", "limit": 5}'
elitea-cli toolkits test 115 create_issue --args-file issue.json --yes -o json
elitea-cli toolkits delete "Jira EL"
```

`test` runs the tool once on EliteA against the real service, so in a terminal it asks first
(`Run <tool> on <toolkit>? It may change data in <service>.`); `--yes` skips the question and is
required without a terminal (exit 2 otherwise). It prints the tool's result (exit 0) or its error
(exit 1); `--timeout <seconds>` (default 300) → exit 8. `-o json`: `{ok, result, error, tool, toolkit}`.

`delete` asks first. EliteA does not refuse to delete a toolkit agents use: it removes it from
every agent version, published ones too, and does not say which ones.

### Attaching toolkits to agents

```sh
elitea-cli agents toolkits add "Release bot" "Jira EL" --tools search_using_jql,create_issue
elitea-cli agents toolkits remove "Release bot" "Jira EL" --agent-version v2
```

`add` attaches the toolkit to the default version (or `--agent-version`) with all the tools the
toolkit has selected, or only those in `--tools`: `Attached <toolkit> to <agent>/<version> (<n>
tools)`. Already attached → said, exit 0, nothing changed; to change the tools, `remove` and `add`
again. A tool the toolkit doesn't have → exit 6. `remove` of a toolkit that is not attached → exit 5.
A published version cannot change (exit 6, create a version first); if someone attached or detached
it in between → exit 6. Pipelines name their toolkits in the pipeline YAML (`pipelines update --yaml`).

## Indexes

A toolkit with PGVector settings (`pgvector_configuration` and `embedding_model`) keeps search
indexes of its source: Confluence pages, Jira issues, repository files, bucket files. Agents search
them with the toolkit's `search_index` tool; these commands build and look after them, as the
toolkit's **Indexes** tab does.

```sh
elitea-cli indexes list "Confluence EL"
# NAME  STATE      INDEXED  UPDATED           SCHEDULED
# docs  completed  412/412  2026-12-10 22:14  yes
elitea-cli indexes create "Confluence EL" docs -f examples/index.yaml --wait
elitea-cli indexes check "Confluence EL" docs
# New items only: run elitea-cli indexes run "Confluence EL" docs
elitea-cli indexes run "Confluence EL" docs --wait
elitea-cli indexes search "Confluence EL" docs "release process" --top 5
```

| Command                                      | What it does                                                                                                                                                                                                                                            |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `indexes list [<toolkit>]`                   | `NAME STATE INDEXED UPDATED SCHEDULED` (`INDEXED` = indexed/total items, `?` while the total is unknown; `(stale)` after 5 minutes without progress). No toolkit: every toolkit that indexes, with a `TOOLKIT` column                                   |
| `indexes status <toolkit> <index>`           | State, items indexed / skipped / total, chunks, last update, the error; `--check` exits by state for CI                                                                                                                                                 |
| `indexes get <toolkit> <index>`              | Adds the saved settings, the last successful run, whether it is scheduled and the last 10 runs (`--history n\|all`); `-o yaml` is the file `update -f` takes                                                                                            |
| `indexes create <toolkit> <index>`           | Start the first run of a new index; settings with `-f <file>` ([examples/index.yaml](examples/index.yaml)) and `--set key=value`                                                                                                                        |
| `indexes run <toolkit> <index>`              | Re-index with the saved settings: new and changed items, or every item with `--clean` (asks first)                                                                                                                                                      |
| `indexes update <toolkit> <index> -f <file>` | Save the settings the next run and the schedule use; `--dry-run` prints the diff. Starts no run                                                                                                                                                         |
| `indexes edit <toolkit> <index>`             | The saved settings as YAML in `$VISUAL`/`$EDITOR`                                                                                                                                                                                                       |
| `indexes stop <toolkit> <index>`             | Stop its run: items of this run are removed, earlier data stays                                                                                                                                                                                         |
| `indexes delete <toolkit> <index>`           | Delete it with all its data and its schedule (a running one is stopped first)                                                                                                                                                                           |
| `indexes search <toolkit> [<index>] <query>` | `SCORE SOURCE TEXT`; no index = every index of the toolkit. `--top`, `--cut-off 0–1`, `--filter <json>`, `--full-text`, `--fields`; `--stepback` (the LLM rewrites the query) or `--summary` (the LLM answers; prints only the answer); both use tokens |
| `indexes check <toolkit> <index>`            | Has the source changed since the last run? `Up to date`, `New items only`, `Items changed or removed` or `Could not check every item`, with the counts. Confluence, Jira and SharePoint only                                                            |

- **Names**: the toolkit as everywhere (id, exact name, any case, a unique part); the index by its
  exact name, 1–32 characters. Unknown index → `No index 'x' in <toolkit>. Indexes: …`, exit 5. A
  toolkit whose type cannot index, or without PGVector settings → exit 6 with what to set. A tool
  the toolkit has not selected (`index_data`, `search_index`, `check_for_changes`…) → exit 6 before
  anything runs; add it with `toolkits update`.
- **Settings** are the type's `index_data` parameters (`toolkits types <type> -o json`):
  `chunking_config`, `progress_step` and the type's own (`space_key`, `cql`, `branch`,
  `whitelist`…). An unknown key → `Unknown setting 'x' for <toolkit>. Use one of: …`, exit 2.
  EliteA saves the settings of every run as the index's settings, so `run -f`/`--set` change them
  too. `update -f` takes the `get -o yaml` file or plain settings: only a change is sent, keys left
  out keep their value, a key set to `null` is removed; the index can't be renamed (exit 2). While
  the index runs EliteA refuses (exit 6). `run` refuses an index without saved settings (give them
  with `-f`) or with a saved key the type no longer has (fix it with `edit`), exit 6.
- **Runs** return once started (`Started indexing 'docs' in Confluence EL`; `-q` prints the task
  id). `--wait` follows this run (an earlier run's result never ends it) and prints progress to
  stderr every 10 s, then the status block: exit 0 completed (also partly indexed, with a note),
  1 failed or cancelled, 1 when the run stopped without finishing (its worker is gone, or no
  progress for 5 minutes), 8 when `--timeout` (1–240 minutes, default 30) passed: the run goes on.
  Ctrl-C stops waiting only (exit 130). A run already going → EliteA's text and `Stop it with
elitea-cli indexes stop …`, exit 6. `--clean` is saved as `clean_index: true` with the run; with
  `--wait` the CLI sets it back to `false` when the run ends, so scheduled runs stay incremental.
- **Stop, delete, `--clean`** ask first; `--yes` skips; without a terminal and without `--yes` →
  exit 2, nothing sent. An index that is not running → `'docs' is not running`, exit 0. Agents that
  search a deleted index get no results from it.
- **Schedules**: `indexes list` and `get` show whether an index is scheduled. Schedule one with
  `schedules create` (`toolkit:` and `index_name:`, at most once a day; [Schedules and
  webhooks](#schedules-and-webhooks)); it needs saved settings, so run the index once first.
- **Roles**: viewers can list and read (`list`, `status`, `get`); everything else, `search` and
  `check` too, needs an editor or admin (exit 4). Running or changing an index also needs write
  access to the toolkit's folder (`You have read-only access to this index`, exit 4).
- `toolkits test <toolkit> index_data --args …` still works, but stops the run after `--timeout`
  seconds; use `indexes create|run`.

## Sub-agents

An agent can call other agents and pipelines as tools: a multi-agent setup, as "Agents" in an
agent's Tools in the EliteA UI.

```sh
elitea-cli agents subagents list "Release bot"                      # ID TYPE VERSION NAME
elitea-cli agents subagents add "Release bot" "Changelog writer"    # its default version
elitea-cli agents subagents add "Release bot" "Changelog writer" --subagent-version v2
elitea-cli agents subagents add 42 "Docs pipeline" --agent-version v3
elitea-cli agents subagents remove "Release bot" "Changelog writer"
```

| Command                                                                                  | What it does                                                                              |
| ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `agents subagents list <agent> [--agent-version <v>]`                                    | The agents and pipelines this version calls; `-o json` → `[{id, name, version_id, type}]` |
| `agents subagents add <agent> <subagent> [--subagent-version <v>] [--agent-version <v>]` | Add an agent or pipeline (its default version unless `--subagent-version`)                |
| `agents subagents remove <agent> <subagent> [--agent-version <v>]`                       | Remove it                                                                                 |

- `agents get` shows them under `Sub-agents:`, apart from the toolkits.
- EliteA refuses, exit 6, with its own message: an agent as its own sub-agent; a sub-agent that
  leads back to the agent (a cycle, also through other agents or pipelines); nesting deeper than 3
  agent tiers (orchestrator → sub-orchestrator → leaf; pipelines don't count); a published version
  (create a version first).
- Already a sub-agent with that version → said, exit 0, nothing changed. With another version →
  the link moves to the version given (`<agent>/<version> now uses <sub-agent> (<v>)`): an agent
  version links each sub-agent once.
- `remove` of one that is not a sub-agent → exit 5.
- Only agents take sub-agents: a pipeline calls agents from its YAML nodes (`pipelines subagents` →
  exit 2).
- **In a version file**: a sub-agent is a `tools` entry with `type: application` and
  `settings: {application_id, application_version_id}`, as `agents get -o json` prints it (its `id`
  is a platform tool row, not the agent). `agents update -f` compares these by agent and version and
  adds, moves or removes them through the same checks as `subagents add` (new links first, so a
  refused one changes nothing); `application_version_id` left out = the agent's default version.

## Chats

Every `agents run`, `pipelines run` and `agents chat` creates a private chat, which also shows in
the EliteA web UI. The `chats` commands take the **numeric** chat id that `chats list` shows (and
that `run --no-wait -q` prints); a uuid exits 2 without sending a request.

```sh
id=$(elitea-cli agents run Reviewer -f diff.txt --no-wait -q)
elitea-cli chats show "$id" --last 1                     # later: the answer
elitea-cli chats send "$id" "And the tests?" -o json | jq -r .answer
elitea-cli chats list -s review
elitea-cli chats delete 1234 1235 --yes
```

### `chats list`

The chat list of the web UI: public chats of the project and the private ones you are in (all
of them for a project admin), most recently updated first. Columns: `ID NAME PARTICIPANTS
UPDATED RUNNING`: `PARTICIPANTS` are the agents in it, `UPDATED` is local time, `RUNNING` is
`yes` while a reply is being written. `--search <text>` matches the name, `--limit N` (default 20) caps the rows. `-o json|yaml`: `[{id, uuid, name, agents[{id, name, project_id}], created_at,
updated_at, running, private, author_id, messages}]`. No chats → `No chats found` on stderr, `[]`.

### `chats show <id>`

Prints each message as `<author> (<YYYY-MM-DD HH:MM>):` and its full text, oldest first: the last
20 by default, `--last N`, or `--all` (not both). A reply still being written is marked
`(still running)`; one whose run died is `(never finished)`. A failed reply shows its error's last
line. `-o json|yaml`: `[{id, author, author_type, created_at, text, is_streaming, error?}]`. A chat
that does not exist, is in another project or is not visible to you → `Chat not found`, exit 5.

### `chats send <id> [message]`

`agents run` on an existing chat: the same input (`[message]`, `-f <file>`, `-f -`), `--timeout`,
`--no-wait`, output, JSON shape and exit codes (see
[Running from scripts](#running-agents-and-pipelines-from-scripts)). A chat with several agents
needs `--to <agent>` (name or id); a chat without an agent exits 2. A chat whose reply is still
being written is refused (`Chat is still running…`, exit 6) and nothing is sent. Two `send`s
started at the same moment can both pass that check: EliteA itself does not refuse the second.
A chat that waits on a person (an approval card nobody decided, a toolkit sign-in) is refused as
well: `The chat is waiting for input on EliteA…`, exit 8, nothing sent; answer it in EliteA first,
as the UI requires. `agents chat <agent> -c <id> "<message>"` sends the same request, with the same
checks.

### `chats delete <id>…`

Asks `Delete chat '<name>' (<id>)? Files created by skill scripts in it are deleted too.` (or,
while it runs, `Chat '<name>' (<id>) is still running. Delete it anyway?…`); `--yes` skips it and
is required without a terminal. Several ids are asked about once; a failure on one does not stop
the others, and the summary prints `Deleted: …` and `Failed: <id> (<reason>)`. Exit 0 when all
were deleted, else the code of the first failure. Only the chat's author (or a project admin) may
delete it: others get 403, exit 4.

## Artifacts

Buckets hold the project's files: test data for agents, the reports and outputs they write. Agents
read and write them through the artifact toolkit; the web UI shows them under Artifacts. Bucket
and file names are exact (no partial matches). `-p <project>` works as everywhere.

```sh
elitea-cli artifacts buckets create test-data --retention 30d
elitea-cli artifacts upload test-data cases/*.json
elitea-cli artifacts ls test-data
elitea-cli artifacts download test-data report.md -O ./out/report.md
elitea-cli artifacts rm test-data old.json --yes
```

| Command                                                  | What it does                               |
| -------------------------------------------------------- | ------------------------------------------ |
| `artifacts buckets` / `buckets list`                     | `NAME SIZE EXPIRES SIZE UPDATED`           |
| `artifacts buckets create <name> [--retention <period>]` | Create a bucket (default retention 1 year) |
| `artifacts buckets retention <bucket> <period>`          | Change how long its files are kept         |
| `artifacts buckets delete <bucket>`                      | Delete a bucket **and all its files**      |
| `artifacts ls <bucket>`                                  | `NAME SIZE MODIFIED`, sorted by name       |
| `artifacts upload <bucket> <file>…`                      | Upload files under their base names        |
| `artifacts download <bucket> <name> [-O <path>\|-]`      | Download a file byte for byte              |
| `artifacts rm <bucket> <name>…`                          | Delete files (never the bucket)            |
| `artifacts mv <bucket> <old> <new>`                      | Rename a file (same folder)                |

- **Retention**: a whole number and a unit, `d`, `w`, `m` or `y`: `30d`, `2w`, `6m`, `1y`. Anything
  else (`10x`, `0d`) → `Retention must be a number followed by d, w, m or y`, exit 2, nothing sent.
  Files older than the period are deleted by EliteA; it warns one day before. A period above the
  project's data retention limit → EliteA's `The data retention limit allowed in the project has
been exceeded`, exit 4.
- **Bucket names**: EliteA lower-cases the name and removes `_` and spaces, then it must be lower
  case letters, digits and hyphens starting with a letter; `create` prints the name it stored.
  Sizes are EliteA's own strings, stored and recalculated by EliteA, not live: a new bucket shows
  `0B` and `SIZE UPDATED` is `—` until it is measured.
- **Overwriting**: `upload` never replaces an existing file by default. In a terminal it asks
  `<name> already exists in <bucket>. Replace it?`; in a script it fails with `<name> already exists
in <bucket>; use --overwrite` (exit 6). `--overwrite` replaces without asking. Several files are
  uploaded one by one: a failure does not stop the others, the summary prints `Uploaded: …` and
  `Failed: <name> (<reason>)`, and the exit code is that of the first failure (0 when all
  succeeded). Folders are not uploaded (`<path> is not a file`, exit 2).
- **Missing buckets**: `upload` to a bucket that does not exist fails (`Bucket '<name>' not
found`, exit 5) unless `--create`, which creates it with the 1-year retention first.
- **Download**: saves to `./<name>`, or to `-O <file>`, or into `-O <folder>/`; `-O -` writes to
  stdout. The file is streamed to a temporary file next to the target and renamed when complete, so
  a failed or cancelled download leaves nothing behind. An existing local file → exit 6 unless
  `--force`. A file that is not in the bucket → `<name> not found in <bucket>`, exit 5.
- **Deleting**: `rm` and `buckets delete` ask first (`Delete 2 files from <bucket>?`, `Delete
bucket '<name>' and its N files?`); `--yes` skips the question and is required without a
  terminal. `rm` needs at least one file name: `rm <bucket>` alone exits 2 and sends nothing,
  because EliteA's delete without names removes the whole bucket. Names that are not in the bucket
  fail with exit 5; the others are deleted.
- **Limits**: one file is at most 150 MB by default (a project may have another limit): above it,
  EliteA's `File exceeds the N MB limit`, exit 6. A proxy in front of EliteA may refuse earlier:
  `The file exceeds the server's upload limit (HTTP 413)`. Each upload holds the file in memory
  once; downloads are streamed.
- **Roles**: what a role may do is EliteA's project setting (`configuration.artifacts.artifacts.view|create|edit|delete`);
  a command your role lacks → EliteA's 403, exit 4. A viewer can always `buckets list`, `ls` and
  `download`. A bucket where your S3 credential is read-only → `You have read-only permission for
this bucket`, exit 4. With a scoped token, writes need the `build` operation.
- **Special buckets**: `skill-files` belongs to the platform: it is not listed, and writing to it
  → `This bucket is managed by the platform`, exit 4. The `attachments` bucket holds chat
  attachments: it is listed and readable, and a change to it first prints `Warning: This is the
chat attachments bucket; files here belong to conversations`. A project that renamed its
  attachments bucket (secret `default_attachment_bucket`) gets no warning: the CLI cannot read it.
- File names with `%` are sent as typed (EliteA decodes the names in its query parameters twice;
  the CLI encodes them twice).

## Export, import and fork

Move agents, pipelines, toolkits and skills between projects and environments, back them up, or
promote them in CI. Exports are files on your machine; imports and forks create **new** items
(nothing is overwritten or merged).

```
$ elitea-cli agents export "Code reviewer" --env dev -O reviewer.json
Exported 1 agent(s), 2 toolkit(s), 1 skill(s) to reviewer.json
Credentials are not exported: the file names them, and the target project needs its own
$ elitea-cli agents import reviewer.json --env prod -p 12 --dry-run
$ elitea-cli agents import reviewer.json --env prod -p 12
Imported: agent 'Code reviewer' (88)
Reused: toolkit 'GitHub EL' (41) already in the project
Needs configuration: toolkit 'Jira EL' (90) — missing credentials
$ elitea-cli agents fork "Code reviewer" --to-project "Team QA"
Forked agent 'Code reviewer' to Team QA as 51
```

### `export`

`agents export <agent>… [--format json|md] [--agent-version v] [-O path|-] [--force]` (and
`pipelines export` with `--pipeline-version`) saves every named item in one file, as the web UI's
export does:

- **JSON** (default, the one to import): `elitea_agents_<date>.json` with the agents and pipelines,
  every toolkit they use, the agents and pipelines they call (nested), and their attached skills.
- **Markdown** (`--format md`): `<name>.agent.md` / `<name>.pipeline.md` for one item without
  dependencies, else a `.zip` of them. A ZIP sent to a path that doesn't end in `.zip` is saved as
  `<path>.zip` (and the CLI says so).
- `--agent-version` exports one version (by name or id; one item only). Default: every version.
- `toolkits export <toolkit>…` saves toolkits as JSON (`elitea_toolkits_<date>.json`); there is no
  Markdown for toolkits.
- `-O -` writes the file to stdout; every message then goes to stderr. An existing local file
  needs `--force`.

**Not exported**: credential values, `connection_string`s, MCP headers, trigger secrets and index
schedules. A toolkit names its credential (`elitea_title`); the target project needs a credential
with that title. Exports that name credentials say so on stderr (`-q` hides it). Platform warnings
(`_metadata.warnings`) are printed on stderr, one per line.

### `import`

`agents import <file|-> [--dry-run]` creates everything in the file in the active project (`-p`,
`--env`); `pipelines import` and `toolkits import` are the same command. It takes:

- a JSON export (the bundle above, or a list of items), and
- `.agent.md`, `.pipeline.md` and `.zip` Markdown exports. They are read with the web UI's own
  parser (ported), so a file imports the same from the CLI as from the UI. A ZIP's `.md` file that
  can't be read is skipped with a message.

What happens, as in the UI's import wizard:

- **Toolkits** of the same type and name as one in the project are **reused** ("Reused: …").
  A toolkit whose credential the project lacks is created and marked "Needs configuration": set its
  credential before running the agent.
- **Nested agents** are linked to the imported copy, each version of the agent to the same version
  of the nested one. When a link can't be made, the line says so: "Imported without sub-agent
  '<name>': agent '<name>' (id)", with the reason and exit 6.
- **Names** that exist already create a second item, with a note naming the existing one.
- **Versions**: `latest` or empty names become `base`; a duplicate name keeps the first.
- **Models**: a model the project doesn't have is replaced with the project's default model (else
  its first model): "Changed model: agent '<name>' version '<v>' '<old>' → '<new>'". A project
  without models keeps them, with a warning.
- **Partial imports** list each item not imported and why, then "Imported k of n items", exit 6.
  An agent with invalid conversation starters stops the whole file (nothing is created).

`--dry-run` reads the file and the project's toolkits and credentials and prints one line per item
(`Agent: …`, `Toolkit: … — reuse <id>|new|needs credential '<title>'|new (linked at import)`,
`Skill: …`, version renames, model changes), then "Preview only: the import can differ if the
project changes". Nothing is sent. `-q` prints the new agent and pipeline ids; `-o json` the
platform's `{result, errors}`. A file of a newer export format (`_metadata.version` above 2) is
imported with a warning.

### `fork`

`agents fork <agent> --to-project <p> [--agent-version v]` (also `pipelines fork`, `skills fork
[--skill-version v]`, `toolkits fork <toolkit>…`) copies an item with its toolkits, nested agents
and skills into another project, and records where it came from: `agents get` on the copy shows
`Forked from: project <id>, agent <id>`.

- The target is a team or private project where you are an editor. The same project is refused
  (use `version create` for a copy), and so is the public project (publish to share there).
  Without `--to-project`, a terminal asks; a script fails with exit 2.
- The source is the active project or `-p`; `-p <public project>` forks a published agent into your
  own project.
- `toolkits fork` reports toolkits forked before as "Already in <project>: toolkit …".
- No rights in the target → the platform's text and "You need editor rights in <p> to fork into
  it", exit 4.

### Chats

- `chats export <id> [--attachments] [-O path] [--force]` saves the chat as EliteA exports it:
  `.json.enc`, or `.zip.enc` with attachments and canvases. A private chat is exported by its owner
  or a manager. `--summary` prints the message and attachment counts and the size without a file,
  for anyone who can read the chat. A server without an encryption key sends a plain `.json`/`.zip`:
  it is saved, with a warning that EliteA can't import it.
- `chats import <file> [--yes] [--no-attachments] [--skip-participant <name|id>]…` uploads the file
  (in 5 MB parts; a failed part is retried once), shows the preview (title, messages, attachments,
  each participant as same, name only or not found) and asks `Import chat '<title>'?`. No, Ctrl-C,
  or no terminal without `--yes` discards the upload on EliteA. Attachments that fail print
  "Not imported: attachment '<name>'" and exit 6, with the chat imported.
- There is no chat fork.

### Exit codes

| Exit | When                                                                                                                                                                           |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0    | Done (a declined chat import too)                                                                                                                                              |
| 1    | A chat upload failed twice on the same part                                                                                                                                    |
| 2    | Bad usage: another file type, not an export, `--agent-version` with several items, the same or the public project as fork target, no `--to-project`/`--yes` outside a terminal |
| 4    | No rights: import and fork need editor; private chats need their owner                                                                                                         |
| 5    | Unknown name or version; a pipeline given to `agents …` (or the reverse)                                                                                                       |
| 6    | The local file exists (use `--force`); something was not imported or forked; the platform refused the file                                                                     |
| 130  | Ctrl-C (a chat upload is discarded)                                                                                                                                            |

Claude Code, Codex and Copilot ask before every export, import or fork command (`--dry-run` and
`--summary` too).

## Folders

EliteA folders group items in the **Agents, Pipelines, Skills, Toolkits, MCPs and Credentials**
menus; the CLI shows and changes the same folders the menus' folder panel does. They are **not**
folders on your disk: `skills create|pull|push <folder>` take a local directory
([Skills as folders](#skills-as-folders)), and that is a different thing.

```sh
elitea-cli folders create "Release tools" --type skill
# Created skill folder 'Release tools' (14)
elitea-cli folders move release-notes changelog --to "Release tools" --type skill
# Moved skill 'release-notes' to 'Release tools'
# Moved skill 'changelog' to 'Release tools'
# Moved 2 of 2
elitea-cli folders pin "Release tools" --type skill
elitea-cli skills list --in-folder "Release tools"
# ID  NAME           PUBLISHED  TAGS     DESCRIPTION                       FOLDER
# 41  release-notes  no         release  Writes release notes from a diff  Release tools
elitea-cli folders delete "Release tools" --type skill --yes
# Deleted folder 'Release tools'; its items stay in the Skills list
```

**Types**: `--type agent|pipeline|skill|toolkit|mcp|credential` (MCPs are toolkits listed with
`toolkits list --mcp`; `credential` is EliteA's `configuration`). An item is in at most one folder,
and only in a folder of its own type. There are no subfolders.

**Naming a folder**: by its id, or by its name with `--type` (exact, any case; quote names with
spaces). A number is tried as an id first, then as a name. Unknown → `No folder named '<n>'.
Folders: …` or `No folder with id <n>`, exit 5; with `--type`, an id of another type → exit 6.
Items are named as in their own commands (id, name, any case, a unique part).

| Command                                                                                        | What it does                                                                                                                                                                                                   |
| ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `folders list [--type t] [-s text]`                                                            | `ID NAME ITEMS PINNED ACCESS`, pinned first, then by name. Without `--type`: all six types, `TYPE` first (a type that can't be read is named on stderr, exit 1). `-o json`: the platform's folders plus `type` |
| `folders show <folder> [--type t]`                                                             | The folder (type, pinned, access, item count) and every item: `ID NAME`. An item the list doesn't return (hidden, just deleted) shows `(not available)`. `-o json`: `{folder, items: [{id, name}]}`            |
| `folders create <name> --type t`                                                               | 1–128 characters after trimming, unique (any case) among folders of the type. `-q` prints the id                                                                                                               |
| `folders rename <folder> <new name>`                                                           | Keeps the pin and the items. A name another folder of the type has → exit 6 (checked first); the same name → `No changes`                                                                                      |
| `folders pin\|unpin <folder>`                                                                  | **The pin is shared**: the folder moves to the top for everyone in the project                                                                                                                                 |
| `folders delete <folder> [--yes]`                                                              | Asks `Delete folder '<n>'? Its <k> item(s) are not deleted; they go back to the <List> list.`; no terminal without `--yes` → exit 2. The items stay, in no folder                                              |
| `folders move <item>… --to <folder> --type t`                                                  | Into the folder; an item in another folder leaves it. Already there → said, not sent. `--type` may be left out when `--to` is an id                                                                            |
| `folders remove <item>… --type t`                                                              | Out of their folder; an item in no folder is said, not sent. Items are never deleted                                                                                                                           |
| `agents\|pipelines\|skills\|toolkits\|credentials move <item>… --to-folder <f> \| --no-folder` | The same, for the command's type (`toolkits move --mcp` for MCPs)                                                                                                                                              |

The list commands (`agents`, `pipelines list`, `skills list`, `toolkits list [--mcp]`,
`credentials list`) end with a `FOLDER` column and take `--in-folder <folder>` (that type's folder;
`none` = items in no folder). The other filters still apply. `-o json` keeps the platform's
`folder_id` and `folder_name`. When the folder names can't be read (the folder service is down),
`FOLDER` shows `?` with "Folder names are not available right now" on stderr (exit 0), and
`--in-folder` and `folders remove` stop with that text (exit 1).

**Several items**: each item is moved on its own; a failure doesn't stop the rest. The command ends
with `Moved <n> of <m>` (items already there are not counted) and one `Not moved: '<item>':
<reason>` line per failure. Exit 0 when none failed, 4 when every failure is a read-only or
forbidden refusal, 5 when every failure is "not found", else 6. An item of the list's other type
stops the command first (exit 2): `'<item>' is a pipeline; use --type pipeline`, `… is an MCP; add
--mcp`. `-o json`: one `{item, id, name, status, error?}` per item.

**Roles and team-project rules**: viewers can list and show; editors and admins create, rename,
pin, move and delete (a viewer gets the platform's 403 text, exit 4). In a team project an admin can
set a folder rule for you in the UI ("Manage permissions"; not in the CLI): a **read-only** folder
shows `ACCESS read-only`, and rename, pin, delete, or moving items into or out of it →
`You have read-only access to this folder`, exit 4; a **no-access** folder and its items are not
listed, and naming it is "not found" (exit 5).

Export, import and fork don't carry folders: a copy starts in no folder. Deleting an item in the UI
removes it from its folder. Claude Code, Codex and Copilot run `folders list|show` without asking and
ask before every other folders command and every `… move`.

## Schedules and webhooks

A **schedule** runs an agent or pipeline version, or re-indexes a toolkit index, on a cron. A
**webhook** runs an agent or pipeline when GitHub, GitLab or another sender posts to its URL. Both
are kept as files next to your agents and changed the same way as agents: `get -o yaml` → edit →
`update -f`. You see your own schedules and webhooks; a project admin sees everyone's (with an
`OWNER` column). Viewers have no access (exit 4).

```sh
elitea-cli schedules create -f examples/schedule.yaml
# Created schedule 'nightly-report' (42), next run 2026-12-12 02:00 Europe/Berlin
elitea-cli schedules run nightly-report --wait
# Started run 913 of nightly-report
# Run 913: waiting_for_approval
elitea-cli schedules decide nightly-report 913 approve --yes
elitea-cli webhooks create -f examples/webhook.yaml --secret-file ~/.pr-review.secret
elitea-cli webhooks rotate-secret pr-review --secret-file ~/.pr-review.secret.new
```

| Command                                   | What it does                                                                                                                          |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `schedules` / `schedules list`            | `ID NAME TARGET CRON TIMEZONE NEXT RUN LAST RUN STATE`; `--agent`, `--pipeline`, `-s`, `--paused`, `--on`, `--last-status`, `--limit` |
| `webhooks` / `webhooks list`              | `ID NAME TARGET TYPE LAST DELIVERY RUNNING STATE URL`; `--type github\|gitlab\|custom` and the same filters                           |
| `get <name>`                              | The row; `-o yaml` is the file `update -f` takes. No secret is ever shown                                                             |
| `create -f <file\|->`                     | Create from the platform's create body (JSON or YAML)                                                                                 |
| `update <name> -f <file\|->`              | Send only the changed fields; `--dry-run` prints a diff                                                                               |
| `edit <name>`                             | The row as YAML in `$VISUAL`/`$EDITOR` (0600 temp file)                                                                               |
| `pause <name>` / `resume <name>`          | Switch it off or on                                                                                                                   |
| `delete <name>`                           | Asks first; `--yes` skips. A schedule's run chats stay                                                                                |
| `history <name> [run]`                    | Runs newest first (`RUN STATUS TRIGGER VERSION STARTED DURATION TOKENS COST REQUESTED BY`), or one run with its events                |
| `decide <name> <run> approve\|reject`     | Answer a run that waits for approval (only the owner decides)                                                                         |
| `schedules run <name> [--wait]`           | Start a run now                                                                                                                       |
| `schedules test-run -f <file> [--wait]`   | Run a schedule file once without saving it; `--list`, `--show <run>`, `--decide <run> approve\|reject`                                |
| `webhooks test <name> -f <body> [--wait]` | Try a webhook with a sample body (at most 512 KB, not stored on EliteA)                                                               |
| `webhooks rotate-secret <name> [--now]`   | A new secret; the old one keeps working for 24 hours (`--now`: at once)                                                               |

- **Names** follow the agent rules (id, exact name, any case, or a unique part; a picker in a
  terminal). `schedules …` finds only schedules and `webhooks …` only webhooks:
  `'pr-review' is a webhook; use elitea-cli webhooks …`, exit 5.
- **The file** is the platform's create body ([examples/schedule.yaml](examples/schedule.yaml),
  [examples/webhook.yaml](examples/webhook.yaml)), with `agent: <name>`, `pipeline: <name>`,
  `version: <name>` (default: the default version) and `toolkit: <name>` accepted in place of the
  ids, and `type:` for `webhook_type`. `expires_at: YYYY-MM-DD` is an optional stop date. A cron
  needs 5 parts and at least 5 minutes between runs (a toolkit index: a day); a project has at most
  50 switched-on schedules (webhooks are not counted). EliteA's refusals are printed as
  `<field>: <message>`, exit 6.
- **Updating**: `get -o yaml` → `update -f` with no edits → `No changes`. Server fields (`id`,
  `owner`, `next_run`, `last_run…`, `webhook_url`, `cli`…) are ignored, variables compare by name,
  fields left out keep their value. `enabled` in the file → use `pause`/`resume` (exit 2); the
  target, the trigger, the webhook type and the owner can't change (create a new one, exit 2).
  Changed on EliteA since the file was read → `… was changed on the server since you opened it.
Overwrite?`; no or no terminal → exit 6, `--yes` overwrites. Only the owner edits a webhook.
- **Sensitive tools**: when a save could use sensitive tools without you watching, EliteA lists
  them and the CLI asks `This schedule can use sensitive tools without you watching. Save it?`;
  `--yes` consents (the tools are still listed on stderr); without a terminal and without `--yes`
  → exit 2, nothing saved. `approval_rule: run_without_asking` also needs the schedule name: typed
  in a terminal, or `--confirm-name <name>` in a script (missing → exit 2). A project can forbid
  "Run without asking" (exit 6).
- **Connections**: every toolkit of a webhook must run without a person signed in. Otherwise the
  save (or `resume`) fails with one `<toolkit>: <status>` line each and `Sign in on these toolkits
in EliteA, then run the command again`, exit 6.
- **Secrets**: a webhook's secret is shown **once**: `create` and `rotate-secret` print it on its
  own line and `Save this secret now; EliteA does not show it again` on stderr. `--secret-file
<path>` writes it to a new file (mode 0600) instead; the file must not exist and its folder must
  be writable, checked before anything is sent. If the write still fails after the change, the
  secret is printed and the command exits 1. `-o json` includes `secret`. A GitLab signing token is
  yours: no secret is printed, and `rotate-secret` needs `--signing-secret <whsec_…>` or
  `--signing-secret-file <path>`. A second rotate within 24 hours → `Use --now to replace it now`,
  exit 6. The secret never reaches `--debug`.
- **Runs**: a run now acts as you and pauses before sensitive actions; the schedule's owner approves
  them (an admin running someone else's schedule sees `Runs as you; <owner> approves its pauses`).
  `--wait` ends with exit 0 (success), 1 (failed, blocked, skipped), or 8 (waiting for approval, or
  `--timeout` passed; the run goes on). A run already active → `Active run: <id>`, exit 6.
  `history --limit` is at most 1000; `Showing n of N runs` when there are more. A waiting run that
  has a chat is decided in the chat (`Chat: <url>`). Webhook deliveries show in
  `webhooks history` with trigger `webhook`; there is no list of refused deliveries.
- **Scoped tokens**: `schedules run` and `webhooks test` need the `run` operation; every other
  change (test runs and decisions too) needs `build`.
- An EliteA server without the Schedules API → `This EliteA server has no Schedules API`, exit 5.

## Running agents and pipelines from scripts

```sh
elitea-cli pipelines run "Release notes" -f changes.md -o json | jq -r .answer
git diff | elitea-cli agents run "Code reviewer" -f - --timeout 10
id=$(elitea-cli agents run 42 "Nightly report" --no-wait)   # returns at once
```

`run` starts a new private conversation each time. The answer goes to stdout; notes for people
(the conversation link, errors) go to stderr, so `$(…)` and pipes only get the answer.

`-o json` prints:

```json
{
  "status": "finished",
  "answer": "…",
  "conversation_id": 1234,
  "conversation_url": "https://<server>/…",
  "agent": { "id": 42, "name": "Code reviewer", "type": "openai" },
  "version": { "id": 7, "name": "base" }
}
```

| `status`            | Meaning                                                          | Exit code |
| ------------------- | ---------------------------------------------------------------- | --------- |
| `finished`          | The agent answered                                               | 0         |
| `running`           | Accepted, not waited for (`--no-wait`)                           | 0         |
| `failed`            | The run failed on EliteA                                         | 1         |
| `timeout`           | `--timeout` passed; the run goes on on EliteA                    | 8         |
| `waiting_for_input` | The agent waits for a human approval (or an MCP login) in EliteA | 8         |

The timeout defaults to `ELITEA_CLI_TIMEOUT`, then `config set timeout …`, else 30 minutes.
Stopping to wait (timeout, approval, Ctrl-C) never cancels the run on EliteA: open
`conversation_url` to see how it ends.

### Exit codes

Every command (except `status` and `launch`, below) ends with one of these:

| Exit code |                                                                                                                         |
| --------- | ----------------------------------------------------------------------------------------------------------------------- |
| 0         | Success (or accepted, with `--no-wait`)                                                                                 |
| 1         | Any other error: the run failed, EliteA unreachable or busy (503), an unexpected server error                           |
| 2         | Usage: unknown flag, missing argument, bad value, confirmation or terminal needed outside a terminal                    |
| 3         | Not logged in, or the token was rejected or expired                                                                     |
| 4         | Forbidden (403): your role or the token's scope doesn't allow this                                                      |
| 5         | Not found (404), or a name (agent, pipeline, version, project, environment) that matches nothing or several             |
| 6         | Validation or conflict (400, 409, 422): each field error is printed as `<field>: <message>`                             |
| 7         | A limit or budget was reached (429); `Retry after N s` when EliteA says when                                            |
| 8         | Still running, or waiting for input, on EliteA                                                                          |
| 10        | Inside Codex's sandbox: the command needs your approval (see [EliteA agents inside Codex](#elitea-agents-inside-codex)) |
| 130       | Ctrl-C                                                                                                                  |

`status` exits 1 in every not-logged-in state; `launch` exits with the coding agent's exit code.

### Errors

| EliteA answers                     | elitea-cli prints                                                                                                                                                                         |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 403                                | `Forbidden: <EliteA's message>` and `The token may lack permissions, or your role in project <id> does not allow this`                                                                    |
| 403 `TOKEN_SCOPE_*` (scoped token) | `This token is not allowed to do this (<code>). Create a token with the '<build\|run>' operation for project <id>`                                                                        |
| 403 from Cloudflare's firewall     | `Cloudflare's firewall blocked this request (HTTP 403, Ray ID <id>); EliteA did not receive it. …` (exit 4). The token and your role are not the cause: give the Ray ID to EliteA support |
| 429                                | EliteA's own text (budget, run cap…) and `Retry after N s`; "budget … exhausted" only for a budget limit                                                                                  |
| 400 / 409 / 422                    | One `<field>: <message>` line per field                                                                                                                                                   |
| 503                                | GET: retried once after `retry_after` (at most 30 s). POST/PUT/PATCH/DELETE: `EliteA is busy (503); nothing was retried — try again`                                                      |
| no answer                          | `Cannot reach <url>: <reason>`                                                                                                                                                            |

### Deleting and overwriting

Commands that delete, remove, revoke or overwrite ask `<Action> <type> '<name>' (<id>)?` in a
terminal; only `y`/`yes` continues. `--yes` skips the question. Outside a terminal without `--yes`
they fail with exit 2 and change nothing. `-q` never skips the question.

## Calling the API directly: `api`

For anything that has no command yet. `api` calls the active environment with the stored token
and prints the response as is (JSON pretty-printed).

```sh
elitea-cli api GET /api/v2/auth/user/
elitea-cli api GET '/api/v2/elitea_core/applications/prompt_lib/{project}' -F limit=5 | jq '.rows[].name'
elitea-cli api POST '/api/v2/elitea_core/conversations/prompt_lib/{project}' -f body.json
echo '{"name":"x"}' | elitea-cli api PUT /api/v2/... -f -
```

| Option                       | Meaning                                                                                                            |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `-f, --file <path>`          | Request body from a file; `-` reads stdin                                                                          |
| `-F, --field key=value`      | Repeatable. GET/DELETE: query parameters; POST/PUT/PATCH: a JSON body. Numbers and `true`/`false`/`null` are typed |
| `-H, --header 'Name: value'` | Extra header (repeatable). `Authorization` is refused                                                              |
| `-i, --include`              | Also print the status line and response headers (stderr)                                                           |
| `-O, --output-file <path>`   | Write the response body to a file                                                                                  |
| `-p, --project <id\|name>`   | The project `{project}` stands for (default: the active one)                                                       |

`<path>` starts with `/`; a full URL is accepted only on the environment's own origin, so the token
is never sent anywhere else. Redirects are not followed. An error status prints EliteA's raw
error body to stderr and exits with the code for that status (table above).

## Settings: `config`

```sh
elitea-cli config list             # value and source of every setting
elitea-cli config set output json  # default -o of list/get commands
elitea-cli config set timeout 60   # minutes `run` waits
elitea-cli config unset timeout
```

| Setting   | Values                  | Default | Environment variable (wins) |
| --------- | ----------------------- | ------- | --------------------------- |
| `output`  | `table`, `json`, `yaml` | `table` | `ELITEA_CLI_OUTPUT`         |
| `color`   | `auto`, `never`         | `auto`  | `NO_COLOR`                  |
| `timeout` | 1–240 (minutes)         | 30      | `ELITEA_CLI_TIMEOUT`        |

Settings apply to all environments. An unknown key or value exits 2 and lists the allowed values.

## Shell completion

```sh
elitea-cli completion zsh > "${fpath[1]}/_elitea-cli"                               # zsh, then restart the shell
elitea-cli completion bash > ~/.local/share/bash-completion/completions/elitea-cli  # bash
elitea-cli completion fish > ~/.config/fish/completions/elitea-cli.fish            # fish
elitea-cli completion powershell >> $PROFILE                                         # PowerShell
```

## Launching Claude Code, Codex and GitHub Copilot CLI

```sh
elitea-cli launch claude                         # pick models on first run, then start
elitea-cli launch codex                          # the same for Codex
elitea-cli launch copilot                        # the same for GitHub Copilot CLI (alias github-copilot)
elitea-cli launch claude -m <model>              # use this model (saved for next time)
elitea-cli launch claude --pick                  # choose models again
elitea-cli launch codex -p "Team project"        # another project for this launch only
elitea-cli launch claude --check                 # test token, models and one model call; don't start
elitea-cli launch claude --print                 # show the env and command, don't start
elitea-cli launch claude -- -p "explain this repo"       # everything after -- goes to the agent
elitea-cli launch codex -- exec "fix the failing test"
elitea-cli launch copilot -- -p "explain this repo"
```

| Option                     | Meaning                                                                                                                                                                                                       |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `-m, --model <name>`       | Model to use (saved for next time)                                                                                                                                                                            |
| `--fast-model <name>`      | Small model for Claude Code's background tasks (the haiku slot)                                                                                                                                               |
| `--pick`                   | Choose models again interactively                                                                                                                                                                             |
| `-p, --project <id\|name>` | Use this project for this launch only; the active project and its model choices stay                                                                                                                          |
| `--env <name>`             | Use this saved environment (server) for this launch only                                                                                                                                                      |
| `--check`                  | Check the token and the project's models, then make one tiny model call through `/llm` in the agent's own format: `OK <model> <ms>` or the error, exit 0 or 1. Starts nothing; for support and CI smoke tests |
| `--print`                  | Print the environment and command instead of launching (token redacted); saves nothing                                                                                                                        |
| `-- <args>`                | Passed to the agent unchanged                                                                                                                                                                                 |

The model you choose is remembered per agent and project. elitea-cli never writes to `~/.claude`,
`~/.codex`, `~/.copilot` or your shell profile: everything is passed to the agent for this run only, so your own
Claude Code or Codex setup works unchanged after the session.

### Claude Code

What you get: Claude Code on your project's models (`/model` lists only them), the opus and sonnet
slots and subagents on the main model, the haiku slot on the fast model, and the EliteA context:
the `elitea` skill, `/elitea:*` commands, your user and project in the system prompt, so Claude can
list, run, create and change your EliteA agents, pipelines, chats, toolkits and credentials (see
[EliteA agents inside Claude Code](#elitea-agents-inside-claude-code)).

What you don't get: claude.ai connectors (Claude Code says they are disabled while an EliteA
token is in use) and auto mode, which EliteA does not implement.

### Codex

What you get: Codex CLI on your project's models through EliteA's `/llm/v1` (responses API), with
its tools, sandbox and file edits working as usual. Every model of the project is offered, the
OpenAI ones first: EliteA translates the format, so Claude models work in Codex too.

You also get the EliteA context: your user and project, and the `elitea` skill, so Codex can list,
run, create and change your EliteA agents, pipelines, chats, toolkits and credentials, asking you
before anything other than a read (see [EliteA agents inside Codex](#elitea-agents-inside-codex)).

What you don't get: slash commands (`/elitea:*` are Claude Code only; ask in plain words instead).
Codex's image generation tool is turned off (EliteA's deployments refuse it).

### GitHub Copilot CLI

What you get: Copilot CLI on your project's models through EliteA's `/llm/v1` (responses API), with
its tools, file edits and approvals working as usual. `/model` lists only the project's models
(every one, the OpenAI ones first: EliteA translates the format, so Claude models work too). No
GitHub sign-in or Copilot licence is needed, and Copilot runs in offline mode, so no request goes to
GitHub. You also get the EliteA context: your user and project, the `elitea` skill and the
`/elitea:*` commands, so Copilot can list, run, create and change your EliteA agents, pipelines,
chats, toolkits and credentials, asking you before anything other than a read (see
[EliteA agents inside Copilot](#elitea-agents-inside-copilot)).

What you don't get: GitHub-hosted models (`/model` shows them as unavailable), Copilot Fusion
(auto model), and everything offline mode turns off: GitHub sign-in, the GitHub MCP server, web
tools, delegating to Copilot cloud agent, sharing to GitHub and auto-update. Copilot's folder-trust
prompt is yours to answer.

### Before the agent starts

`launch` checks, in this order, and starts nothing when one fails:

| Check                                                                                       | Message                                                                                                                                              | Exit |
| ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| The agent is installed                                                                      | `<agent> is not installed. Install it with: …`                                                                                                       | 1    |
| It is the tested version or newer (Claude Code 2.1.284, Codex 0.150.0, Copilot CLI 1.0.122) | `<agent> <v> is older than the oldest tested version …`                                                                                              | 1    |
| You are logged in                                                                           | In a terminal: the login flow, then the launch goes on. Otherwise: `Not logged in — run elitea-cli login or set ELITEA_CLI_URL and ELITEA_CLI_TOKEN` | 3    |
| The token still works                                                                       | `Your ELITEA token for <environment> has expired — run elitea-cli login`                                                                             | 3    |
| The project has models                                                                      | `No models in project <id> work with <agent>. Ask your project admin to add a model.`                                                                | 1    |
| `-m` / `-p` name something that exists                                                      | `Model "<m>" is not available…` / `Project "<p>" not found…`                                                                                         | 5    |

Once the agent runs, `launch` exits with the agent's own exit code.

### Errors during a session

The agent shows these itself, as EliteA's `/llm` gateway answers them:

| What happened                                            | `/llm` answers                 | What to do                                           |
| -------------------------------------------------------- | ------------------------------ | ---------------------------------------------------- |
| Token expired or revoked                                 | 401 `auth_error`               | `elitea-cli login`, then launch again                |
| Model removed from the project, or not available to it   | 403 `team_model_access_denied` | `elitea-cli launch <agent> --pick`                   |
| Your role or the token's scope doesn't allow the project | 403                            | Ask your project admin, or log in with another token |
| Project or member budget used up                         | 429 `budget_exceeded`          | Ask your project admin to raise the budget           |
| Rate limit                                               | 429                            | Wait and retry; the agent usually retries by itself  |

`elitea-cli launch <agent> --check` runs the same call the agent makes and prints which of these
you are hitting.

### In CI and scripts

No saved login is needed: set the server and token, name the model, and pass the agent's
non-interactive arguments after `--`. Nothing is prompted and nothing is written to disk; the
personal project is used unless `ELITEA_CLI_PROJECT` names another.

```sh
export ELITEA_CLI_URL=https://next.elitea.ai ELITEA_CLI_TOKEN="$ELITEA_PAT" ELITEA_CLI_PROJECT=12
elitea-cli launch claude --check -m global.anthropic.claude-sonnet-5-5       # smoke test
elitea-cli launch claude -m global.anthropic.claude-sonnet-5-5 -- -p "Summarize the changes in this PR"
elitea-cli launch codex -m global.openai.gpt-5.6-terra -- exec "fix the failing test"   # file edits allowed
elitea-cli launch copilot -m global.openai.gpt-5.6-terra -- -p "explain this repo"
```

## Environments

Each EliteA server you log in to is saved as a named **environment** with its own user, active
project, model choices and token. There is no default server: the first `login` asks for the URL
and a name (default: the host, e.g. `dev.example.com`, `localhost-8080`).

```sh
elitea-cli login                       # pick a saved environment or add a new one
elitea-cli env list                    # * marks the active one
elitea-cli env use dev                 # switch
elitea-cli --env prod agents           # one command against another environment
```

The environment is chosen by `--env` > `ELITEA_CLI_ENV` > `ELITEA_CLI_URL` > the active one. There is
one environment per server (`host[:port]`), and a token stored for one server is never sent to another.
Plain `http://` servers other than localhost need a confirmation (or `--allow-http` in scripts).
The 0.1.0 config is converted on first run; the old file is kept as `~/.elitea-cli/config.v1.json`.

In CI, no saved config is needed: `ELITEA_CLI_URL=https://<your-server> ELITEA_CLI_TOKEN=… elitea-cli agents`.

## How it works

- **Claude Code** gets environment variables: `ANTHROPIC_BASE_URL=<eliteA>/llm`, bearer token,
  `X-Project-Id` header, and your models for the opus/sonnet/haiku slots. It also gets the EliteA
  context (below) through command-line flags.
- **Codex** gets `-c` overrides only: a model provider pointing at `<eliteA>/llm/v1` (responses
  API) with the bearer token from an environment variable and the `X-Project-Id` header, and a model
  catalog of your project's models built from the installed Codex's own (written to
  `~/.elitea-cli/codex-models.json`). It also gets the EliteA context (above) through more `-c`
  overrides. `~/.codex/config.toml` is never changed; it is read only to keep your own
  `developer_instructions`.
- **GitHub Copilot CLI** gets environment variables and flags: `COPILOT_PROVIDERS_CONFIG` names
  `~/.elitea-cli/copilot-providers.json` (an `openai` provider at `<eliteA>/llm/v1`, responses API,
  the `X-Project-Id` header and your project's models; no token in it), the token in
  `COPILOT_PROVIDER_API_KEY`, `COPILOT_OFFLINE=true` and `--model elitea/<model>`. It also gets the
  EliteA context (below) through `--plugin-dir`. Nothing is written to `~/.copilot`.

The token is stored in the OS keychain (falls back to `~/.elitea-cli/credentials.json`, mode 0600).

## EliteA agents inside Claude Code

In any folder, `elitea-cli launch claude` starts Claude Code that knows your EliteA user and
project and can run your EliteA agents:

```
> what agents do we have?
> ask the Attach 2 agent to review src/payments/refund.ts
> /elitea:chat "Attach 2" and now check the tests too
```

Claude runs `elitea-cli agents list --json`, `elitea-cli agents chat <agent> "<message>" --json` and
`elitea-cli pipelines run <pipeline> "<input>" -o json` through its Bash tool and reuses the conversation for follow-ups. The agent runs on EliteA and
sees only the message Claude sends it (Claude includes the code it needs), not your files.

| Slash command                                  |                                                 |
| ---------------------------------------------- | ----------------------------------------------- |
| `/elitea:agents [search] [--project …]`        | Agents and pipelines in the project             |
| `/elitea:projects`                             | Your projects, the active one marked            |
| `/elitea:chat <agent> <message>`               | Send a message to an agent and show its answer  |
| `/elitea:toolkits [toolkit \| type \| search]` | Toolkits in the project, or one toolkit's tools |

Toolkits work from the chat too ("give the Release bot agent the Jira EL toolkit with only
search"): Claude reads the type with `toolkits types`, writes the file, and runs `toolkits create`
and `agents toolkits add`, each after your OK. It never writes a secret into a file: for a secret
setting it gives you the `--secret-env` command to run yourself. Before `toolkits test` it names the
tool and its arguments and waits for your OK, because the tool acts on the real service.

What `launch` adds to the `claude` command line (nothing is written into `~/.claude`):

- `--append-system-prompt`: server, user and active project;
- `--plugin-dir ~/.elitea-cli/claude-plugin`: the `elitea` skill and the slash commands;
- `--settings` permissions: only read commands run without a prompt (`status`, `projects`,
  `models`, `agents` / `agents list|get|versions`, `pipelines list|get|versions|validate`,
  `toolkits list|get|types|tools`, `credentials list|get|types`, `chats list|show`,
  `schedules` / `webhooks` `list|get|history`, `indexes list|status|get|search|check`,
  `folders list|show`, `env list`).
  Every other `elitea-cli` command asks: running or chatting with an agent (budget, write tools),
  creating, changing or deleting anything, `api`, `login`, `env`/`config` changes. There is no
  `agents:*`-style prefix, so a new verb such as `agents delete` can never run unasked;
- `PATH`: `~/.elitea-cli/bin/elitea-cli`, a shim that runs the same elitea-cli build. The token is
  not passed; the shim reads it from the store. `ELITEA_CLI_ENV` names the launch's environment,
  so Claude's calls go to the same server.

## EliteA agents inside Codex

`elitea-cli launch codex` gives Codex the same EliteA context: your user, project and server, and
the `elitea` skill. Ask in plain words:

```
> which EliteA project are we in?
> what agents do we have?
> ask the Attach 2 agent to review src/payments/refund.ts
> delete the EliteA chat "Release notes"
```

Codex has no slash commands and no `$elitea` skill (Codex loads skills only from folders, and
elitea-cli writes nothing into `~/.codex`); the skill is part of Codex's developer instructions for
the session, so you never need to name it.

Read commands run at once, inside Codex's sandbox: `status`, `projects`, `models`, `env list`, and
`list`, `get`, `versions`, `types`, `tools`, `files`, `show`, `ls` and `validate` of agents,
pipelines, skills, toolkits, credentials, chats and artifacts, `list`, `get` and `history` of
schedules and webhooks, `list`, `status`, `get`, `search` and `check` of indexes, and `list` and
`show` of folders. Every other command asks first:
running or chatting with an agent, pipeline or skill, creating, changing or deleting anything,
`api`, `login`, and `env`/`config` changes. Codex shows the command and why it wants to run it, and
nothing happens until you approve. Inside the sandbox such a command stops with exit code 10 before
it does anything, so a new command is never run unasked.

In `codex exec` (non-interactive) Codex can't ask, so only read commands run; for anything else
Codex says it didn't run. Use an interactive session for runs and changes, or call `elitea-cli`
yourself.

What `launch` adds to the `codex` command line (nothing is written into `~/.codex`; your own
`developer_instructions` from `~/.codex/config.toml` are kept and come first):

- `-c developer_instructions=…`: server, user and active project, and the `elitea` skill
  (about 19 KB; `--print` shows only its size);
- a sandbox permission profile `elitea-cli` (`-c default_permissions=…`, `-c permissions.elitea-cli.…`
  and `--enable network_proxy`): the usual workspace-write sandbox, plus network access to your
  EliteA server only, and there only reads: every GET, plus the two POST calls behind
  `pipelines validate` and `indexes search|check` (on an `http://` server Codex can't check the
  path, so every call to it is open). Other hosts stay blocked as before. Codex keeps its proxy's files in
  `~/.codex/proxy/`;
- `-c shell_environment_policy.exclude=["ELITEA_CLI_CODEX_TOKEN"]`: the model token is not visible
  to Codex's shell;
- `PATH` and `ELITEA_CLI_ENV`: the same `elitea-cli` shim as for Claude Code.

Your own sandbox flags after `--` win. `-s`/`--sandbox` replaces the profile and closes the network,
so read commands fail with `Cannot reach <server>`; leave them out. With
`--dangerously-bypass-approvals-and-sandbox` every command runs without asking, as you chose.
Codex 0.150.0 or newer is needed (older versions hang in the sandbox with a network profile).

The sandbox check helps Codex ask at the right time; it is not a security boundary. It is the
same level of protection as the permission rules in Claude Code.

## EliteA agents inside Copilot

`elitea-cli launch copilot` gives GitHub Copilot CLI the same EliteA context: your user, project
and server, the `elitea` skill and the `/elitea:*` commands. Ask in plain words:

```
> which EliteA project are we in?
> what agents do we have?
> ask the Attach 2 agent to review src/payments/refund.ts
> /elitea:chat "Attach 2" and now check the tests too
> delete the EliteA chat "Release notes"
```

Read commands run at once: `status`, `projects`, `models`, `env list`, and `list`, `get`,
`versions`, `types`, `tools`, `files`, `show`, `ls` and `validate` of agents, pipelines, skills,
toolkits, credentials, chats and artifacts, `list`, `get` and `history` of schedules and webhooks,
`list`, `status`, `get`, `search` and `check` of indexes, and `list` and `show` of folders (also when piped into `head`, `grep`, `jq` and similar
filters). Every other `elitea-cli` command shows Copilot's approval prompt with the exact command,
**every time**: running or chatting with an agent, pipeline or skill, creating, changing or deleting
anything, `api`, `login`, and `env`/`config` changes. The prompt has no "for the session" choice, so
approving one command never lets the next one run unasked. "No" means it does not run and nothing
changes on EliteA.

In `copilot -p` (non-interactive, after `--`) Copilot can't ask: read commands run, every other
elitea-cli command is denied and Copilot says it didn't run. With `--allow-all-tools` (or
`--allow-all`, `--yolo`) after `--`, those commands follow Copilot's own rule and **run without
asking**, so use it only for prompts you trust:

```sh
elitea-cli launch copilot -- -p "what agents do we have?"                      # reads only
elitea-cli launch copilot -- -p "create the agent in agent.json" --allow-all-tools   # runs and changes too
```

If the folder has its own `elitea` skill (`.github/skills/elitea/`, `.claude/skills/elitea/` or
`.agents/skills/elitea/`), Copilot uses it instead of elitea-cli's; `launch` says so before starting.

What `launch` adds (nothing is written into `~/.copilot`, `.github/` or the repo):

- `--plugin-dir ~/.elitea-cli/copilot-plugin`: the `elitea` skill, the `/elitea:*` commands and two
  hooks that run the `elitea-cli` shim: `sessionStart` gives Copilot your server, user and project
  (`ELITEA_CLI_COPILOT_CONTEXT`), and `PreToolUse` lets read commands run and asks for the rest
  (`ELITEA_CLI_COPILOT_WRITES` says whether `-p --allow-all-tools` was given);
- the provider (see [How it works](#how-it-works)); your own `COPILOT_PROVIDER_*`, `COPILOT_MODEL`
  and `COPILOT_PROVIDERS_CONFIG` are unset for the session, so a saved `providers.json` or your own
  BYOK provider is not used (`--print` shows each one);
- the token stays out of Copilot's shell: Copilot never passes `COPILOT_PROVIDER_*` variables to
  the commands it runs, and the shim reads its own token from the store;
- `PATH` and `ELITEA_CLI_ENV`: the same `elitea-cli` shim as for Claude Code.

The permission hook helps Copilot ask at the right time; it is not a security boundary. It is the
same level of protection as the permission rules in Claude Code.

## Environment

| Variable                 |                                                                            |
| ------------------------ | -------------------------------------------------------------------------- |
| `ELITEA_CLI_ENV`         | Use this saved environment (like `--env`)                                  |
| `ELITEA_CLI_URL`         | Use the environment of this server, or a temporary unsaved one (CI)        |
| `ELITEA_CLI_TOKEN`       | Use this token for the selected environment instead of the stored one (CI) |
| `ELITEA_CLI_PROJECT`     | Override the project id of the selected environment                        |
| `ELITEA_CLI_HOME`        | Config directory (default `~/.elitea-cli`)                                 |
| `ELITEA_CLI_NO_KEYCHAIN` | Store the token in a file instead of the keychain                          |
| `ELITEA_CLI_OUTPUT`      | Default `-o` of list/get commands (`table`, `json`, `yaml`)                |
| `ELITEA_CLI_TIMEOUT`     | Minutes `run` waits (1–240)                                                |
| `NO_COLOR`               | No ANSI colours                                                            |
| `ELITEA_CLI_DEBUG`       | Same as `--debug`                                                          |

## Development

```sh
npm install
npm test          # vitest
npm run typecheck
npm run build     # dist/cli.js
```
