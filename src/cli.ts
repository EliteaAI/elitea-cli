import { Command, CommanderError, Option } from "commander";
import { apiCommand } from "./commands/api.js";
import {
  bucketsCreateCommand,
  bucketsDeleteCommand,
  bucketsListCommand,
  bucketsRetentionCommand,
  downloadCommand,
  lsCommand,
  mvCommand,
  rmCommand,
  uploadCommand,
} from "./commands/artifacts.js";
import { checkCodexSandbox } from "./codexGate.js";
import { COPILOT_HOOK_COMMAND, runCopilotHook } from "./copilotGate.js";
import { SHELLS, completionScript } from "./commands/completion.js";
import { configGetCommand, configListCommand, configSetCommand, configUnsetCommand } from "./commands/settings.js";
import { loadConfig } from "./config.js";
import { ctx, isDebug, operationFor } from "./context.js";
import { agentChatCommand } from "./commands/agentChat.js";
import {
  createCommand,
  deleteCommand,
  editCommand,
  updateCommand,
  validateCommand,
  versionCreateCommand,
  versionDefaultCommand,
} from "./commands/authoring.js";
import { listCommand, STATUSES } from "./commands/agents.js";
import {
  createCommand as credentialCreateCommand,
  deleteCommand as credentialDeleteCommand,
  getCommand as credentialGetCommand,
  listCommand as credentialListCommand,
  testCommand as credentialTestCommand,
  typesCommand as credentialTypesCommand,
  updateCommand as credentialUpdateCommand,
} from "./commands/credentials.js";
import { collect } from "./commands/common.js";
import {
  addCommand as toolkitAddCommand,
  createCommand as toolkitCreateCommand,
  deleteCommand as toolkitDeleteCommand,
  getCommand as toolkitGetCommand,
  listCommand as toolkitListCommand,
  removeCommand as toolkitRemoveCommand,
  testCommand as toolkitTestCommand,
  toolsCommand as toolkitToolsCommand,
  typesCommand as toolkitTypesCommand,
  updateCommand as toolkitUpdateCommand,
} from "./commands/toolkits.js";
import {
  checkCommand as indexCheckCommand,
  createCommand as indexCreateCommand,
  deleteCommand as indexDeleteCommand,
  editCommand as indexEditCommand,
  getCommand as indexGetCommand,
  listCommand as indexListCommand,
  runCommand as indexRunCommand,
  searchCommand as indexSearchCommand,
  statusCommand as indexStatusCommand,
  stopCommand as indexStopCommand,
  updateCommand as indexUpdateCommand,
} from "./commands/indexes.js";
import {
  DEFAULT_LAST,
  DEFAULT_LIST_LIMIT,
  deleteCommand as chatDeleteCommand,
  listCommand as chatListCommand,
  sendCommand as chatSendCommand,
  showCommand as chatShowCommand,
} from "./commands/chats.js";
import { getCommand, versionsCommand } from "./commands/inspect.js";
import {
  IN_FOLDER_HELP,
  createCommand as folderCreateCommand,
  deleteCommand as folderDeleteCommand,
  groupMoveCommand,
  listCommand as folderListCommand,
  moveCommand as folderMoveCommand,
  pinCommand as folderPinCommand,
  removeCommand as folderRemoveCommand,
  renameCommand as folderRenameCommand,
  showCommand as folderShowCommand,
} from "./commands/folders.js";
import { FOLDER_TYPES, type FolderType } from "./foldersCore.js";
import {
  exportApplicationsCommand,
  exportToolkitsCommand,
  forkApplicationCommand,
  forkSkillCommand,
  forkToolkitsCommand,
  importCommand as importTransferCommand,
} from "./commands/exportImport.js";
import { exportCommand as chatExportCommand, importCommand as chatImportCommand } from "./commands/chatTransfer.js";
import {
  RUN_HELP as SKILL_RUN_HELP,
  SKILL_STATUSES,
  createSkillCommand,
  deleteSkillCommand,
  editSkillCommand,
  getSkillCommand,
  listSkillsCommand,
  runSkillCommand,
  skillVersionCreateCommand,
  skillVersionDefaultCommand,
  skillVersionsCommand,
  updateSkillCommand,
} from "./commands/skills.js";
import {
  AGENTS_ONLY,
  agentSkillAddCommand,
  agentSkillRemoveCommand,
  createFromFolderCommand,
  exportCommand,
  importCommand,
  pullCommand,
  pushCommand,
  skillFilesCommand,
} from "./commands/skillFolders.js";
import { runCommand } from "./commands/run.js";
import {
  createCommand as scheduleCreateCommand,
  decideCommand as scheduleDecideCommand,
  deleteCommand as scheduleDeleteCommand,
  editCommand as scheduleEditCommand,
  getCommand as scheduleGetCommand,
  historyCommand as scheduleHistoryCommand,
  listCommand as scheduleListCommand,
  pauseCommand as schedulePauseCommand,
  resumeCommand as scheduleResumeCommand,
  rotateSecretCommand,
  runCommand as scheduleRunCommand,
  testCommand as webhookTestCommand,
  testRunCommand as scheduleTestRunCommand,
  updateCommand as scheduleUpdateCommand,
} from "./commands/schedules.js";
import { subagentAddCommand, subagentListCommand, subagentRemoveCommand } from "./commands/subagents.js";
import { envAddCommand, envListCommand, envRemoveCommand, envUseCommand } from "./commands/env.js";
import { integrationList, launchCommand } from "./commands/launch.js";
import { loginCommand, logoutCommand } from "./commands/login.js";
import { modelsCommand } from "./commands/models.js";
import { projectCommand, projectsCommand } from "./commands/project.js";
import { statusCommand } from "./commands/status.js";
import { EXIT, EXIT_CODES_HELP, errorJson, exitCodeOf, usageError } from "./errors.js";
import { scrub, scrubAll } from "./redact.js";
import type { ItemKind } from "./resolve.js";
import { setEnvFlag } from "./session.js";

const VERSION = "0.1.0";
const PROJECT_HELP = "use this project instead of the active one";
const OUTPUT_HELP = "table, json or yaml";
const ENV_HELP = "saved environment to use for this command (see `elitea-cli env list`)";
const envOption = () => new Option("--env <name>", ENV_HELP);

/** Flags every command accepts, before or after the command name (AC scope: global flags). */
function globalOptions(cmd: Command): Command {
  return cmd
    .option("-q, --quiet", "print only the primary id (create, delete, run --no-wait)")
    .option("--yes", "don't ask before deleting, removing or overwriting")
    .option("--no-color", "no ANSI colours (also NO_COLOR)")
    .option("--debug", "log each request (secrets masked) and the stack on failure to stderr");
}

// #7929: the elitea plugin's hooks in GitHub Copilot CLI; answered before commander, no login needed.
if (process.argv[2] === COPILOT_HOOK_COMMAND) process.exit(await runCopilotHook(process.argv[3]));

const program = globalOptions(
  new Command()
    .name("elitea-cli")
    .description("Launch Claude Code on top of EliteA and work with EliteA projects and agents")
    .version(VERSION)
    // `agents` and `agents chat` share --json/--project; without this the parent swallows them.
    .enablePositionalOptions()
    .addOption(envOption()),
).addHelpText("after", EXIT_CODES_HELP);

/** The first value of `name` from the command up to the root: the flag closest to the command wins. */
function nearest<T>(action: Command, name: string): T | undefined {
  for (let cmd: Command | null = action; cmd; cmd = cmd.parent) {
    const source = cmd.getOptionValueSource(name);
    if (source !== undefined && source !== "default") return cmd.getOptionValue(name) as T;
  }
  return undefined;
}

function commandPath(action: Command): string {
  const names: string[] = [];
  for (let cmd: Command | null = action; cmd?.parent; cmd = cmd.parent) names.unshift(cmd.name());
  return names.join(" ");
}

program.hook("preAction", async (_root, action) => {
  // #7928: inside Codex's sandbox only read commands run; the rest need an approved (escalated) run.
  checkCodexSandbox(commandPath(action));
  setEnvFlag(nearest<string>(action, "env"));
  ctx.quiet = Boolean(nearest(action, "quiet"));
  ctx.yes = Boolean(nearest(action, "yes"));
  ctx.debug = Boolean(nearest(action, "debug"));
  ctx.color = nearest<boolean>(action, "color") !== false;
  const output = action.getOptionValue("output") as string | undefined;
  ctx.json = Boolean(action.getOptionValue("json")) || output?.toLowerCase() === "json";
  ctx.operation = operationFor(commandPath(action));
  try {
    ctx.settings = (await loadConfig()).settings;
  } catch {
    // A broken config is reported by the command itself.
  }
});

program
  .command("login")
  .description("Log in to an EliteA server with a personal access token and pick a project")
  .option("--url <url>", "EliteA server URL, e.g. https://<your-server>")
  .addOption(envOption())
  .option("--token-stdin", "read the token from stdin")
  .option("-p, --project <id|name>", "project to use")
  .option("--no-browser", "don't open the token page in a browser")
  .option("--allow-http", "allow a non-HTTPS server outside a terminal")
  .action(loginCommand);

program
  .command("logout")
  .description("Forget the stored token of the active (or --env) environment")
  .addOption(envOption())
  .option("--all", "forget the tokens of all environments")
  .action(logoutCommand);

program
  .command("status")
  .description("Show environment, login state, project and model choices")
  .addOption(envOption())
  .option("-o, --output <format>", "text or json", "text")
  .action(async (opts) => {
    process.exitCode = await statusCommand(opts);
  });

const env = program
  .command("env")
  .description("Manage saved EliteA environments (servers)")
  .addHelpText(
    "after",
    `
Examples:
  elitea-cli env list
  elitea-cli env add dev --url https://dev.example.com
  elitea-cli env use dev
  elitea-cli env remove dev`,
  );

env
  .command("list")
  .description("List saved environments (works offline)")
  .addOption(envOption())
  .option("-o, --output <format>", OUTPUT_HELP)
  .option("--json", "same as -o json")
  .addHelpText("after", "\nExample:\n  elitea-cli env list -o json")
  .action(envListCommand);

env
  .command("add")
  .argument("<name>", "1–40 letters, digits, '.', '-' or '_'")
  .requiredOption("--url <url>", "EliteA server URL")
  .option("--allow-http", "allow a non-HTTPS server outside a terminal")
  .description("Save an environment without logging in")
  .addHelpText("after", "\nExample:\n  elitea-cli env add dev --url https://dev.example.com")
  .action(envAddCommand);

env
  .command("use")
  .argument("<name>")
  .description("Make an environment the active one")
  .addHelpText("after", "\nExample:\n  elitea-cli env use dev")
  .action(envUseCommand);

env
  .command("remove")
  .argument("<name>")
  .option("-y, --yes", "don't ask for confirmation")
  .description("Delete an environment and its stored token")
  .addHelpText("after", "\nExample:\n  elitea-cli env remove dev --yes")
  .action(envRemoveCommand);

program
  .command("projects")
  .description("List your EliteA projects")
  .addOption(envOption())
  .option("-o, --output <format>", OUTPUT_HELP)
  .option("--json", "same as -o json")
  .action(projectsCommand);

program
  .command("project")
  .argument("[id|name]", "project to switch to (interactive when omitted)")
  .description("Switch the active project of the environment")
  .addOption(envOption())
  .action(projectCommand);

program
  .command("models")
  .description("List models available in the active project")
  .addOption(envOption())
  .option("-o, --output <format>", OUTPUT_HELP)
  .option("--json", "same as -o json")
  .action(modelsCommand);

function listOptions(cmd: Command, kind: ItemKind): Command {
  cmd
    .addOption(envOption())
    .option("-s, --search <text>", "only items whose name matches")
    .option("--tag <name>", "only items with this tag (repeatable: all must match)", collect)
    .option("--status <status>", `only items with a version in this status: ${STATUSES.join(", ")} (repeatable)`, collect)
    .option("--mine", "only items you authored")
    .option("--limit <n>", "show at most n items")
    .option("--in-folder <folder>", IN_FOLDER_HELP)
    .option("-p, --project <id|name>", PROJECT_HELP)
    .option("-o, --output <format>", OUTPUT_HELP)
    .option("--json", "same as -o json");
  if (kind === "agent") cmd.option("--type <type>", "agent or pipeline (default: both)");
  return cmd;
}

function getOptions(cmd: Command, kind: ItemKind): Command {
  cmd
    .addOption(envOption())
    .option("--agent-version <name|id>", "version to show (default: the default version)")
    .option("-p, --project <id|name>", PROJECT_HELP)
    .option("-o, --output <format>", `${OUTPUT_HELP}; json/yaml print the version object as EliteA returns it`)
    .option("--json", "same as -o json");
  if (kind === "pipeline") cmd.option("--yaml-only", "print only the pipeline YAML (to save as a file)");
  return cmd;
}

function versionsOptions(cmd: Command): Command {
  return cmd
    .addOption(envOption())
    .option("-p, --project <id|name>", PROJECT_HELP)
    .option("-o, --output <format>", OUTPUT_HELP)
    .option("--json", "same as -o json");
}

function runOptions(cmd: Command): Command {
  return cmd
    .addOption(envOption())
    .option("-f, --file <path>", "read the input from a file; - reads stdin")
    .option("--agent-version <name|id>", "version to run (default: the default version)")
    .option("--var <key=value>", "set a variable for this run (repeatable)", collect)
    .option("--timeout <minutes>", "stop waiting after this long, 1–240 (default: settings.timeout, else 30)")
    .option("--no-wait", "print the conversation id as soon as the message is accepted")
    .option("-p, --project <id|name>", PROJECT_HELP)
    .option("-o, --output <format>", `${OUTPUT_HELP}; json/yaml: {status, answer, conversation_id, conversation_url, agent, version}`);
}

const WRITE_OUTPUT_HELP = "text, json or yaml (the object EliteA returns)";

/** create, update, edit, version create|default and delete under `agents` and `pipelines` (story 04). */
function authoringCommands(parent: Command, kind: ItemKind): void {
  const noun = kind;
  const plural = `${kind}s`;
  const common = (cmd: Command) => cmd.addOption(envOption()).option("-p, --project <id|name>", PROJECT_HELP);

  const create = common(parent.command("create").description(`Create ${kind === "agent" ? "an agent" : "a pipeline"} from a JSON or YAML file`))
    .option("-f, --file <path>", `the ${noun} as EliteA's create body ({name, description, versions} or {name, instructions, llm_settings, …}); - reads stdin`)
    .option("-o, --output <format>", WRITE_OUTPUT_HELP);
  if (kind === "pipeline") {
    create
      .option("--name <name>", "pipeline name (with --yaml, instead of -f)")
      .option("--yaml <path>", "the pipeline YAML (with --name)")
      .option("--model <name>", "model (default: the project's default model)")
      .option("--description <text>", "pipeline description");
  }
  create
    .addHelpText(
      "after",
      kind === "agent"
        ? "\nA file without `versions` gets one base version from its top-level instructions, llm_settings, agent_type….\n\nExamples:\n  elitea-cli agents create -f examples/agent.yaml\n  id=$(elitea-cli agents create -f reviewer.json -q)"
        : "\nExamples:\n  elitea-cli pipelines create --name \"Release notes\" --yaml release-notes.yaml\n  elitea-cli pipelines create -f examples/pipeline.yaml",
    )
    .action((opts) => createCommand(kind, opts));

  const update = common(
    parent
      .command("update")
      .argument(`<${noun}>`, `${noun} id or name`)
      .description(kind === "agent" ? "Change a version from a file (fields left out keep their value)" : "Change a version from a file, or only its YAML"),
  )
    .option("-f, --file <path>", `version file, as \`${plural} get -o json\` prints it; - reads stdin`)
    .option("--agent-version <name|id>", "version to change (default: the default version)")
    .option("--dry-run", "print a diff of what would change and send nothing")
    .option("-o, --output <format>", WRITE_OUTPUT_HELP);
  if (kind === "pipeline") update.option("--yaml <path>", "the pipeline YAML only");
  update
    .addHelpText(
      "after",
      `\nExamples:\n  elitea-cli ${plural} get 42 -o yaml > v.yaml   # edit v.yaml\n  elitea-cli ${plural} update 42 -f v.yaml --dry-run\n  elitea-cli ${plural} update 42 -f v.yaml` +
        (kind === "pipeline" ? "\n  elitea-cli pipelines update \"Release notes\" --yaml release-notes.yaml" : ""),
    )
    .action((query: string, opts) => updateCommand(kind, query, opts));

  common(
    parent
      .command("edit")
      .argument(`<${noun}>`, `${noun} id or name`)
      .description(kind === "agent" ? "Edit a version as YAML in $VISUAL / $EDITOR" : "Edit a version's pipeline YAML in $VISUAL / $EDITOR"),
  )
    .option("--agent-version <name|id>", "version to edit (default: the default version)")
    .option("-o, --output <format>", WRITE_OUTPUT_HELP)
    .action((query: string, opts) => editCommand(kind, query, opts));

  const version = parent.command("version").description(`Create a version of ${kind === "agent" ? "an agent" : "a pipeline"} or set the default one`);
  common(
    version
      .command("create")
      .argument(`<${noun}>`, `${noun} id or name`)
      .argument("<name>", "name of the new version")
      .description("Create a version as a copy of another one"),
  )
    .option("--from <name|id>", "version to copy (default: the default version)")
    .option("-o, --output <format>", WRITE_OUTPUT_HELP)
    .addHelpText("after", `\nExample:\n  elitea-cli ${plural} version create 42 v2 --from base`)
    .action((query: string, name: string, opts) => versionCreateCommand(kind, query, name, opts));
  common(
    version
      .command("default")
      .argument(`<${noun}>`, `${noun} id or name`)
      .argument("<version>", "version name or id")
      .description("Make a version the default one"),
  )
    .option("-o, --output <format>", WRITE_OUTPUT_HELP)
    .action((query: string, name: string, opts) => versionDefaultCommand(kind, query, name, opts));

  common(
    parent
      .command("delete")
      .argument(`<${noun}>`, `${noun} id or name`)
      .description(`Delete ${kind === "agent" ? "an agent" : "a pipeline"} with all its versions, or one version`),
  )
    .option("--agent-version <name|id>", "delete only this version (its schedules are disabled)")
    .option("--replace-with <name|id>", "move agents and pipelines that use the version to this one first")
    .option("-y, --yes", "don't ask for confirmation")
    .addHelpText("after", `\nExamples:\n  elitea-cli ${plural} delete 42\n  elitea-cli ${plural} delete 42 --agent-version v1 --replace-with v2 --yes`)
    .action((query: string, opts) => deleteCommand(kind, query, opts));
}

const TRANSFER_EXIT_HELP = `
Exit codes: 0 done, 2 bad usage or not an export file, 4 no rights (import and fork need editor),
5 unknown name or version, 6 a file exists (use --force) or something was not imported,
8 EliteA did not answer an import or a fork in time.`;

/** export, import and fork under `agents` and `pipelines` (#7980). */
function transferCommands(parent: Command, kind: ItemKind): void {
  const plural = `${kind}s`;
  const flag = kind === "pipeline" ? "--pipeline-version <name|id>" : "--agent-version <name|id>";
  const common = (cmd: Command) => cmd.addOption(envOption()).option("-p, --project <id|name>", PROJECT_HELP);

  common(
    parent
      .command("export")
      .argument(`[${kind}...]`, `${kind} ids or names (picker in a terminal when omitted)`)
      .description(`Save ${kind === "agent" ? "agents" : "pipelines"} with their toolkits, nested agents and skills to one file`),
  )
    .option("--format <format>", "json (default, for import) or md (Markdown; a .zip when there are dependencies)")
    .option(flag, "export only this version (one item only; default: every version)")
    .option("-O, --out <path>", "file or folder to save to; - writes to stdout (default: ./<EliteA's file name>)")
    .option("--force", "replace an existing local file")
    .option("-o, --output <format>", "text, json or yaml ({path, bytes, applications, toolkits, skills})")
    .addHelpText(
      "after",
      `\nCredentials are never exported: toolkits name theirs, and the target project needs its own.\n\nExamples:\n  elitea-cli ${plural} export "Code reviewer" -O reviewer.json\n  elitea-cli ${plural} export 42 43 --format md -O reviewers.zip\n  elitea-cli ${plural} export 42 ${flag.split(" ")[0]} v2 -O - > v2.json\n${TRANSFER_EXIT_HELP}`,
    )
    .action((queries: string[], opts) => exportApplicationsCommand(kind, queries, opts));

  importCommandFor(parent, plural);

  common(
    parent
      .command("fork")
      .argument(`[${kind}]`, `${kind} id or name (picker in a terminal when omitted)`)
      .description(`Copy ${kind === "agent" ? "an agent" : "a pipeline"} with its toolkits, nested agents and skills into another project`),
  )
    .option("--to-project <id|name>", "the project to fork into (picker in a terminal when omitted)")
    .option(flag, "fork only this version (default: every version)")
    .option("-o, --output <format>", "text, json or yaml (the platform's {result, errors})")
    .addHelpText(
      "after",
      `\nThe source is the active project or -p (the public project too, to fork a published ${kind}).\nThe target is a team or private project where you are an editor; not the public project.\n\nExamples:\n  elitea-cli ${plural} fork "Code reviewer" --to-project "Team QA"\n  elitea-cli ${plural} fork 42 -p 1 --to-project 12\n${TRANSFER_EXIT_HELP}`,
    )
    .action((query: string | undefined, opts) => forkApplicationCommand(kind, query, opts));
}

/** `agents|pipelines|toolkits import`: one command; the file decides what is created (AC-7). */
function importCommandFor(parent: Command, plural: string): void {
  parent
    .command("import")
    .argument("<file>", "a .json, .md or .zip export file; - reads JSON or Markdown from stdin")
    .description("Create agents, pipelines, toolkits and skills from an export file")
    .addOption(envOption())
    .option("-p, --project <id|name>", PROJECT_HELP)
    .option("--dry-run", "list what would be created or reused and send nothing")
    .option("-o, --output <format>", "text, json or yaml (the platform's {result, errors})")
    .addHelpText(
      "after",
      `
Toolkits that exist in the project (same type and name) are reused; a toolkit whose credential is
missing is created and needs configuration. Names that exist already create another item. A model
the project does not have becomes the project's default model. -q prints the new agent ids.

Examples:
  elitea-cli ${plural} import reviewer.json --dry-run
  elitea-cli ${plural} import reviewer.json --env prod -p 12
  elitea-cli ${plural} import reviewers.zip
${TRANSFER_EXIT_HELP}`,
    )
    .action(importTransferCommand);
}

const RUN_EXIT_HELP = `
Exit codes: 0 finished (or accepted with --no-wait), 1 the run failed, 2 bad usage,
3 not logged in, 4 forbidden, 5 unknown name, 7 limit or budget, 8 still running or waiting
for input (the run goes on on EliteA), 130 Ctrl-C (stopped waiting; the run goes on).`;

const agents = listOptions(
  program.command("agents").description("List, inspect, run, create, change and delete EliteA agents and pipelines (no subcommand: list)"),
  "agent",
)
  .enablePositionalOptions()
  // `agents` alone lists; `agents <word>` with an unknown word is a usage error, not extra arguments.
  .argument("[subcommand]")
  .allowExcessArguments()
  .action((sub: string | undefined, opts) => {
    if (sub !== undefined) {
      const known = agents.commands.map((c) => c.name()).join(", ");
      throw usageError(`Unknown command 'agents ${sub}'. Commands: ${known} — see \`elitea-cli agents --help\``);
    }
    return listCommand("agent", opts);
  });

listOptions(agents.command("list").description("List agents and pipelines in the project, newest first"), "agent")
  .addHelpText("after", "\nExamples:\n  elitea-cli agents list --type agent --status published\n  elitea-cli agents list --mine -o json")
  .action((opts) => listCommand("agent", opts));

getOptions(agents.command("get").argument("<agent>", "agent id or name").description("Show an agent (or pipeline) and one of its versions"), "agent")
  .addHelpText("after", "\nExample:\n  elitea-cli agents get \"Code reviewer\" -o json > reviewer.json")
  .action((query: string, opts) => getCommand("agent", query, opts));

versionsOptions(agents.command("versions").argument("<agent>", "agent id or name").description("List the versions of an agent"))
  .action((query: string, opts) => versionsCommand("agent", query, opts));

authoringCommands(agents, "agent");
transferCommands(agents, "agent");

runOptions(
  agents
    .command("run")
    .argument("<agent>", "agent id or name")
    .argument("[message]", "the message (or use -f)")
    .description("Run an agent once in a new private conversation and print its answer"),
)
  .addHelpText("after", `\nExamples:\n  elitea-cli agents run "Code reviewer" -f diff.txt -o json | jq -r .answer\n  git diff | elitea-cli agents run 42 -f - --timeout 10\n${RUN_EXIT_HELP}`)
  .action(async (query: string, message: string | undefined, opts) => {
    process.exitCode = await runCommand("agent", query, message, opts);
  });

const agentToolkits = agents
  .command("toolkits")
  .description("Attach toolkits to an agent version or detach them (pipelines name toolkits in their YAML)")
  .enablePositionalOptions();

const toolkitTarget = (cmd: Command) =>
  cmd
    .addOption(envOption())
    .option("--agent-version <name|id>", "version to change (default: the default version)")
    .option("-p, --project <id|name>", PROJECT_HELP)
    .option("-o, --output <format>", "text, json or yaml");

toolkitTarget(
  agentToolkits
    .command("add")
    .argument("<agent>", "agent id or name")
    .argument("<toolkit>", "toolkit id or name")
    .description("Attach a toolkit to an agent version, with all its tools or the ones named"),
)
  .option("--tools <a,b>", "only these tools of the toolkit (default: all its selected tools)")
  .addHelpText(
    "after",
    `
To change the tools of an attached toolkit: remove it, then add it with --tools.

Examples:
  elitea-cli agents toolkits add "Release bot" "Jira EL" --tools search_using_jql,create_issue
  elitea-cli agents toolkits add 42 115 --agent-version v2`,
  )
  .action(toolkitAddCommand);

toolkitTarget(
  agentToolkits
    .command("remove")
    .argument("<agent>", "agent id or name")
    .argument("<toolkit>", "toolkit id or name")
    .description("Detach a toolkit from an agent version"),
)
  .addHelpText("after", '\nExample:\n  elitea-cli agents toolkits remove "Release bot" "Jira EL"')
  .action(toolkitRemoveCommand);

agents
  .command("chat")
  .argument("[agent]", "agent id or name (interactive picker when omitted)")
  .argument("[message]", "send one message, print the answer and exit")
  .description("Chat with an EliteA agent (interactive when no message is given)")
  .addOption(envOption())
  .option("--agent-version <name>", "agent version (default: the agent's default version)")
  .option("-c, --conversation <id>", "continue an existing conversation")
  .option("-p, --project <id|name>", PROJECT_HELP)
  .option("--json", "print {answer, conversation_id, agent} (one-shot mode)")
  .option("-o, --output <format>", "json: same as --json (one-shot mode)")
  .action(agentChatCommand);

const pipelines = program
  .command("pipelines")
  .description("List, inspect, run, create, change, validate and delete EliteA pipelines")
  .addOption(envOption())
  .enablePositionalOptions();

listOptions(pipelines.command("list").description("List pipelines in the project, newest first"), "pipeline").action((opts) =>
  listCommand("pipeline", opts),
);

getOptions(pipelines.command("get").argument("<pipeline>", "pipeline id or name").description("Show a pipeline, one of its versions and its YAML"), "pipeline")
  .addHelpText("after", "\nExample:\n  elitea-cli pipelines get \"Release notes\" --yaml-only > release-notes.yaml")
  .action((query: string, opts) => getCommand("pipeline", query, opts));

versionsOptions(pipelines.command("versions").argument("<pipeline>", "pipeline id or name").description("List the versions of a pipeline"))
  .action((query: string, opts) => versionsCommand("pipeline", query, opts));

authoringCommands(pipelines, "pipeline");
transferCommands(pipelines, "pipeline");

pipelines
  .command("validate")
  .description("Check pipeline YAML on EliteA without saving it (exit 0 valid, 6 not valid)")
  .addOption(envOption())
  .option("-f, --file <path>", "the pipeline YAML; - reads stdin")
  .option("--yaml <path>", "same as -f")
  .option("-p, --project <id|name>", PROJECT_HELP)
  .option("-o, --output <format>", "text or json (the platform's {valid, errors, warnings})")
  .addHelpText("after", "\nExample:\n  elitea-cli pipelines validate -f release-notes.yaml")
  .action(async (opts) => {
    process.exitCode = await validateCommand(opts);
  });

runOptions(
  pipelines
    .command("run")
    .argument("<pipeline>", "pipeline id or name")
    .argument("[input]", "the pipeline input (or use -f)")
    .description("Run a pipeline once in a new private conversation and print its output"),
)
  .addHelpText("after", `\nExample:\n  elitea-cli pipelines run "Release notes" -f changes.md -o json | jq -r .answer\n${RUN_EXIT_HELP}`)
  .action(async (query: string, input: string | undefined, opts) => {
    process.exitCode = await runCommand("pipeline", query, input, opts);
  });

const skillCommon = (cmd: Command) => cmd.addOption(envOption()).option("-p, --project <id|name>", PROJECT_HELP);
const SKILL_VERSION_HELP = "version name or id (default: the default version)";

function skillListOptions(cmd: Command): Command {
  return skillCommon(cmd)
    .option("-s, --search <text>", "only skills whose name or description matches")
    .option("--tag <name>", "only skills with this tag (repeatable: all must match)", collect)
    .option("--status <status>", `only skills with a version in this status: ${SKILL_STATUSES.join(", ")} (repeatable)`, collect)
    .option("--mine", "only skills where you authored a version")
    .option("--limit <n>", "show at most n skills")
    .option("--in-folder <folder>", IN_FOLDER_HELP)
    .option("-o, --output <format>", OUTPUT_HELP)
    .option("--json", "same as -o json");
}

const skills = skillListOptions(
  program.command("skills").description("List, inspect, run, create, change, version and delete EliteA skills (no subcommand: list)"),
)
  .enablePositionalOptions()
  .argument("[subcommand]")
  .allowExcessArguments()
  .action((sub: string | undefined, opts) => {
    if (sub !== undefined) {
      const known = skills.commands.map((c) => c.name()).join(", ");
      throw usageError(`Unknown command 'skills ${sub}'. Commands: ${known} — see \`elitea-cli skills --help\``);
    }
    return listSkillsCommand(opts);
  });

skillListOptions(skills.command("list").description("List the project's skills, newest first"))
  .addHelpText("after", "\nColumns: ID NAME PUBLISHED TAGS DESCRIPTION FOLDER (the EliteA folder; ? when folder names can't be read).\n\nExamples:\n  elitea-cli skills list --mine\n  elitea-cli skills list --tag release --status published -o json\n  elitea-cli skills list --in-folder \"Release tools\"")
  .action(listSkillsCommand);

skillCommon(skills.command("get").argument("[skill]", "skill id or name (interactive picker when omitted)").description("Show a skill and one of its versions"))
  .option("--skill-version <name|id>", SKILL_VERSION_HELP)
  .option("-o, --output <format>", `${OUTPUT_HELP}; json/yaml: the skill as EliteA returns it, plus cli: {default_version, skill}`)
  .option("--json", "same as -o json")
  .addHelpText("after", "\nExamples:\n  elitea-cli skills get release-notes\n  elitea-cli skills get release-notes -o yaml > release-notes.yaml")
  .action(getSkillCommand);

skillCommon(skills.command("versions").argument("[skill]", "skill id or name").description("List the versions of a skill"))
  .option("-o, --output <format>", OUTPUT_HELP)
  .option("--json", "same as -o json")
  .addHelpText("after", "\nColumns: ID NAME STATUS DEFAULT AUTHOR CREATED; * marks the default version.")
  .action(skillVersionsCommand);

skillCommon(
  skills
    .command("run")
    .argument("<skill>", "skill id or name")
    .argument("[message]", "the input (or use -f)")
    .description(`Run a skill once and print its answer. ${SKILL_RUN_HELP}`),
)
  .option("-f, --file <path>", "read the input from a file; - reads stdin")
  .option("--skill-version <name|id>", SKILL_VERSION_HELP)
  .option("--model <name>", "model for this run (see `elitea-cli models`; default: the version's run model, else the project default)")
  .option("--timeout <minutes>", "stop waiting after this long, 1–240 (default: settings.timeout, else 30)")
  .option("-o, --output <format>", `${OUTPUT_HELP}; json/yaml: {status, answer, skill, version, model, model_fallback}`)
  .addHelpText(
    "after",
    `
${SKILL_RUN_HELP}
The run is saved to the skill's Run History in EliteA as an API run.

Examples:
  elitea-cli skills run release-notes -f diff.txt --model gpt-5-mini
  git diff | elitea-cli skills run release-notes -f - -o json | jq -r .answer

Exit codes: 0 finished, 1 the run failed, 2 bad usage, 3 not logged in, 4 forbidden,
5 unknown skill or model, 7 limit or budget, 8 still running on EliteA (passed --timeout),
130 Ctrl-C (stopped waiting; the run goes on).`,
  )
  .action(async (query: string, message: string | undefined, opts) => {
    process.exitCode = await runSkillCommand(query, message, opts);
  });

skillCommon(
  skills
    .command("create")
    .argument("[folder]", "a folder with SKILL.md (frontmatter name, description) and the skill's files (a folder on your disk, not an EliteA folder)")
    .description("Create a skill from a folder with SKILL.md and its files, or from a JSON or YAML file"),
)
  .option("-f, --file <path>", "the skill: {name, description, instructions, tags?, run_settings?} or EliteA's {name, description, versions}; - reads stdin")
  .option("--dry-run", "folder: list the name, description and files that would be sent, and send nothing")
  .option("-o, --output <format>", WRITE_OUTPUT_HELP)
  .addHelpText(
    "after",
    `
The skill gets one version, base. Skill names are lowercase letters, digits and hyphens.
From a folder: SKILL.md gives the name, description and instructions; every other file becomes a
skill file at the same path. .git/, .DS_Store, __MACOSX/ and paths in .eliteaignore are not sent;
symlinks are skipped. All or nothing: a refused file leaves no skill behind.

Examples:
  elitea-cli skills create ./skills/release-notes --dry-run
  elitea-cli skills create ./skills/release-notes
  elitea-cli skills create -f examples/skill.yaml
  id=$(elitea-cli skills create -f release-notes.yaml -q)`,
  )
  .action((folder: string | undefined, opts) => {
    if (folder !== undefined && opts.file !== undefined) throw usageError("Give a folder or -f <file>, not both");
    if (folder !== undefined) return createFromFolderCommand(folder, opts);
    if (opts.dryRun) throw usageError("--dry-run works with a folder: elitea-cli skills create <folder> --dry-run");
    return createSkillCommand(opts);
  });

skillCommon(
  skills
    .command("update")
    .argument("<skill>", "skill id or name")
    .description("Change a skill and one of its versions from a file (fields left out keep their value)"),
)
  .option("-f, --file <path>", "the skill as `skills get -o yaml` prints it; - reads stdin")
  .option("--skill-version <name|id>", "version to change (default: the default version)")
  .option("--dry-run", "print a diff of what would change and send nothing")
  .option("-o, --output <format>", WRITE_OUTPUT_HELP)
  .addHelpText(
    "after",
    "\ndescription changes the skill; version_details.instructions, tags and run_settings change the version.\n\nExamples:\n  elitea-cli skills get release-notes -o yaml > s.yaml   # edit s.yaml\n  elitea-cli skills update release-notes -f s.yaml --dry-run\n  elitea-cli skills update release-notes -f s.yaml",
  )
  .action(updateSkillCommand);

skillCommon(skills.command("edit").argument("<skill>", "skill id or name").description("Edit a skill version as YAML in $VISUAL / $EDITOR"))
  .option("--skill-version <name|id>", "version to edit (default: the default version)")
  .option("-o, --output <format>", WRITE_OUTPUT_HELP)
  // Not `.action(editSkillCommand)`: commander passes the Command as a third argument (`run`).
  .action((query: string, opts) => editSkillCommand(query, opts));

const skillVersion = skills.command("version").description("Create a version of a skill or set the default one");
skillCommon(
  skillVersion
    .command("create")
    .argument("<skill>", "skill id or name")
    .argument("<name>", "name of the new version")
    .description("Create a version as a copy of another one (instructions, tags, run settings and files)"),
)
  .option("--from <name|id>", "version to copy (default: the default version)")
  .option("-o, --output <format>", WRITE_OUTPUT_HELP)
  .addHelpText("after", "\nExample:\n  elitea-cli skills version create release-notes v2 --from base")
  .action(skillVersionCreateCommand);
skillCommon(
  skillVersion
    .command("default")
    .argument("<skill>", "skill id or name")
    .argument("<version>", "version name or id")
    .description("Make a version the default one"),
)
  .option("-o, --output <format>", WRITE_OUTPUT_HELP)
  .action(skillVersionDefaultCommand);

skillCommon(skills.command("delete").argument("<skill>", "skill id or name").description("Delete a skill with all its versions, or one version"))
  .option("--skill-version <name|id>", "delete only this version")
  .option("-y, --yes", "don't ask for confirmation")
  .addHelpText(
    "after",
    "\nA version attached to agents is refused: detach it first (`elitea-cli agents skills remove`).\n\nExamples:\n  elitea-cli skills delete release-notes\n  elitea-cli skills delete release-notes --skill-version v1 --yes",
  )
  .action(deleteSkillCommand);

skillCommon(skills.command("files").argument("<skill>", "skill id or name").description("List the files of a skill version (SKILL.md is its instructions)"))
  .option("--skill-version <name|id>", SKILL_VERSION_HELP)
  .option("-o, --output <format>", `${OUTPUT_HELP}; json/yaml: [{path, size, sha256, content_type, is_text}]`)
  .option("--json", "same as -o json")
  .addHelpText("after", "\nColumns: PATH SIZE (bytes) TEXT SHA256 (first 12 characters; the full one in JSON).")
  .action(skillFilesCommand);

skillCommon(
  skills
    .command("pull")
    .argument("<skill>", "skill id or name")
    .argument("<folder>", "folder to write SKILL.md and the files to (a folder on your disk, not an EliteA folder)")
    .description("Write a skill version to a folder: SKILL.md and every file, byte for byte"),
)
  .option("--skill-version <name|id>", SKILL_VERSION_HELP)
  .option("--force", "write into a folder that is not empty (SKILL.md and the skill's files are replaced; other files stay)")
  .option("-o, --output <format>", "text, json or yaml")
  .addHelpText("after", "\nExamples:\n  elitea-cli skills pull release-notes ./skills/release-notes\n  elitea-cli skills pull release-notes ./skills/release-notes --skill-version v2 --force")
  .action(pullCommand);

skillCommon(
  skills
    .command("push")
    .argument("<skill>", "skill id or name")
    .argument("<folder>", "folder with SKILL.md and the files (a folder on your disk, not an EliteA folder)")
    .description("Upload a folder's changes to a draft skill version: new and changed files, instructions, description"),
)
  .option("--skill-version <name|id>", "version to change (default: the default version)")
  .option("--delete", "delete files that are on EliteA but not in the folder")
  .option("--dry-run", "list added, changed, unchanged and only-on-EliteA files and send nothing")
  .option("-o, --output <format>", "text, json or yaml")
  .addHelpText(
    "after",
    `
Files are compared by sha256. Files only on EliteA are kept (and listed) unless --delete.
A published version can't change: create a draft with \`elitea-cli skills version create\`.
A push stopped part-way prints what was applied; run it again to finish the rest.

Examples:
  elitea-cli skills push release-notes ./skills/release-notes --dry-run
  elitea-cli skills push release-notes ./skills/release-notes --skill-version v2 --delete`,
  )
  .action(pushCommand);

skillCommon(skills.command("export").argument("<skill>", "skill id or name").description("Save a skill version as EliteA exports it: .md, or .zip with its files"))
  .option("--skill-version <name|id>", SKILL_VERSION_HELP)
  .option("-O, --out <path>", "file or folder to save to (default: ./<EliteA's file name>)")
  .option("--force", "replace an existing local file")
  .option("-o, --output <format>", "text, json or yaml")
  .addHelpText("after", "\nExample:\n  elitea-cli skills export release-notes -O release-notes.zip")
  .action(exportCommand);

skillCommon(skills.command("import").argument("<file>", "a .md, .zip or .skill file").description("Create skills from a .md, .zip or .skill file (a Claude plugin ZIP gives several)"))
  .option("-o, --output <format>", WRITE_OUTPUT_HELP)
  .addHelpText("after", "\nA name that exists already creates another skill (a note says so).\n\nExample:\n  elitea-cli skills import release-notes.zip -p 12")
  .action(importCommand);

skillCommon(skills.command("fork").argument("[skill]", "skill id or name (picker in a terminal when omitted)").description("Copy a skill version into another project"))
  .option("--to-project <id|name>", "the project to fork into (picker in a terminal when omitted)")
  .option("--skill-version <name|id>", "version to copy (default: the default version); it becomes base in the target")
  .option("-o, --output <format>", "text, json or yaml (the platform's {result, errors})")
  .addHelpText("after", `\nThe target is a team or private project where you are an editor; not the public project.\n\nExample:\n  elitea-cli skills fork release-notes --to-project "Team QA"\n${TRANSFER_EXIT_HELP}`)
  .action(forkSkillCommand);

const agentSkills = agents
  .command("skills")
  .description("Attach skills to an agent version or detach them (agents only, not pipelines)")
  .enablePositionalOptions();

toolkitTarget(
  agentSkills
    .command("add")
    .argument("<agent>", "agent id or name")
    .argument("<skill>", "skill id or name")
    .description("Attach a skill version to an agent version"),
)
  .option("--skill-version <name|id>", "skill version to attach (default: the skill's default version)")
  .addHelpText("after", '\nExamples:\n  elitea-cli agents skills add "Release bot" release-notes\n  elitea-cli agents skills add 42 release-notes --skill-version v2 --agent-version v3')
  .action(agentSkillAddCommand);

toolkitTarget(
  agentSkills
    .command("remove")
    .argument("<agent>", "agent id or name")
    .argument("<skill>", "skill id or name")
    .description("Detach a skill from an agent version"),
)
  .addHelpText("after", '\nExample:\n  elitea-cli agents skills remove "Release bot" release-notes')
  .action(agentSkillRemoveCommand);

const agentSubagents = agents
  .command("subagents")
  .description("Link agents or pipelines as sub-agents of an agent version, or unlink them")
  .enablePositionalOptions();

toolkitTarget(
  agentSubagents
    .command("list")
    .argument("<agent>", "agent id or name")
    .description("List the sub-agents of an agent version"),
)
  .option("--json", "same as -o json")
  .addHelpText("after", '\nExample:\n  elitea-cli agents subagents list "Release bot" --json')
  .action(subagentListCommand);

toolkitTarget(
  agentSubagents
    .command("add")
    .argument("<agent>", "agent id or name (the parent)")
    .argument("<subagent>", "agent or pipeline id or name to add")
    .description("Add an agent or pipeline as a sub-agent of an agent version"),
)
  .option("--subagent-version <name|id>", "version of the sub-agent to use (default: its default version)")
  .addHelpText(
    "after",
    `
EliteA refuses an agent as its own sub-agent, a sub-agent that leads back to the agent (a cycle)
and nesting deeper than it allows (exit 6). Already a sub-agent with that version → nothing
changes; with another version → the link moves to the version given.

Examples:
  elitea-cli agents subagents add "Release bot" "Changelog writer"
  elitea-cli agents subagents add 42 57 --subagent-version v2 --agent-version v3`,
  )
  .action(subagentAddCommand);

toolkitTarget(
  agentSubagents
    .command("remove")
    .argument("<agent>", "agent id or name (the parent)")
    .argument("<subagent>", "sub-agent id or name")
    .description("Remove a sub-agent from an agent version"),
)
  .addHelpText("after", '\nExample:\n  elitea-cli agents subagents remove "Release bot" "Changelog writer"')
  .action(subagentRemoveCommand);

pipelines
  .command("subagents")
  .description("Pipelines call agents from their YAML nodes, not as sub-agents")
  .argument("[args...]")
  .allowUnknownOption()
  .action(() => {
    throw usageError("Sub-agents link to agents only: a pipeline calls agents from its YAML nodes (`pipelines update --yaml`)");
  });

pipelines
  .command("skills")
  .description("Skills attach to agents only")
  .argument("[args...]")
  .allowUnknownOption()
  .action(() => {
    throw usageError(AGENTS_ONLY);
  });

const credentials = program
  .command("credentials")
  .description("List, inspect, create, change, test and delete credentials; secrets are never shown")
  .addOption(envOption())
  .enablePositionalOptions();

const credentialCommon = (cmd: Command) => cmd.addOption(envOption()).option("-p, --project <id|name>", PROJECT_HELP);
const SECRET_HELP = "a secret field to set: masked prompt in a terminal, else read from stdin (repeatable in a terminal)";
const SECRET_ENV_HELP = "a secret field from an environment variable: <field>=<ENV_VAR> (repeatable)";

credentialCommon(credentials.command("types").description("List credential types, their fields and which ones are secret"))
  .option("--type <type>", "only this type")
  .option("-o, --output <format>", `${OUTPUT_HELP}; json/yaml give each type's full schema`)
  .option("--json", "same as -o json")
  .addHelpText("after", "\nExamples:\n  elitea-cli credentials types\n  elitea-cli credentials types --type jira -o json")
  .action(credentialTypesCommand);

credentialCommon(credentials.command("list").description("List credentials of the project, your personal ones and those shared with it (no connection check)"))
  .option("--type <type>", "only credentials of this type")
  .option("--in-folder <folder>", IN_FOLDER_HELP)
  .option("-o, --output <format>", OUTPUT_HELP)
  .option("--json", "same as -o json")
  .addHelpText("after", "\nExample:\n  elitea-cli credentials list --type github -o json")
  .action(credentialListCommand);

credentialCommon(credentials.command("get").argument("[credential]", "credential id or title").description("Show a credential; secret fields print as ****"))
  .option("-o, --output <format>", `${OUTPUT_HELP}; json/yaml: the credential as EliteA returns it, secrets as ****`)
  .option("--json", "same as -o json")
  .addHelpText("after", "\nExample:\n  elitea-cli credentials get jira_el -o yaml > jira-cred.yaml")
  .action(credentialGetCommand);

const CREDENTIAL_FILE_HELP = `
The file uses EliteA's shape: {elitea_title, label, type, data: {…}}. Leave secret fields
out of the file; give them with --secret <field> or --secret-env <field>=<VAR>. A secret value is
never accepted on the command line (it would land in the shell history). shared: true works only
in the public project, where admins share credentials with every project.`;

credentialCommon(credentials.command("create").description("Create a credential from a YAML or JSON file"))
  .option("-f, --file <path>", "the credential; - reads stdin")
  .option("--secret <field>", SECRET_HELP, collect)
  .option("--secret-env <field=VAR>", SECRET_ENV_HELP, collect)
  .option("-o, --output <format>", "text, json or yaml (secrets as ****)")
  .addHelpText(
    "after",
    `${CREDENTIAL_FILE_HELP}

Examples:
  printf %s "$JIRA_TOKEN" | elitea-cli credentials create -f jira-cred.yaml --secret api_key
  elitea-cli credentials create -f github-cred.yaml --secret-env access_token=GITHUB_PAT`,
  )
  .action(credentialCreateCommand);

credentialCommon(
  credentials
    .command("update")
    .argument("<credential>", "credential id or title")
    .description("Change a credential from a file; fields and secrets left out keep their stored value"),
)
  .option("-f, --file <path>", "fields to change, in the create shape; - reads stdin")
  .option("--secret <field>", SECRET_HELP, collect)
  .option("--secret-env <field=VAR>", SECRET_ENV_HELP, collect)
  .option("-o, --output <format>", "text, json or yaml (secrets as ****)")
  .addHelpText(
    "after",
    `${CREDENTIAL_FILE_HELP}

Examples:
  elitea-cli credentials update jira_el -f jira-cred.yaml
  printf %s "$NEW_TOKEN" | elitea-cli credentials update jira_el -f jira-cred.yaml --secret api_key`,
  )
  .action(credentialUpdateCommand);

credentialCommon(credentials.command("test").argument("<credential>", "credential id or title").description("Check the connection of a saved credential"))
  .option("-o, --output <format>", "text or json ({ok, message, credential})")
  .addHelpText("after", "\nExit codes: 0 connection OK, 1 connection failed, 4 no permission to test credentials.\n\nExample:\n  elitea-cli credentials test \"Jira EL\"")
  .action(async (query: string, opts) => {
    process.exitCode = await credentialTestCommand(query, opts);
  });

credentialCommon(credentials.command("delete").argument("<credential>", "credential id or title").description("Delete a credential"))
  .option("-y, --yes", "don't ask for confirmation")
  .addHelpText("after", "\nExample:\n  elitea-cli credentials delete jira_el --yes")
  .action(credentialDeleteCommand);

const toolkits = program
  .command("toolkits")
  .description("List, inspect, create, change, test and delete toolkits; secrets are never shown")
  .addOption(envOption())
  .enablePositionalOptions();

const toolkitCommon = (cmd: Command) => cmd.addOption(envOption()).option("-p, --project <id|name>", PROJECT_HELP);

toolkitCommon(toolkits.command("types").argument("[type]", "show this type's settings and tools").description("List the toolkit types the project can use, or one type's settings"))
  .option("--mcp", "MCP server types")
  .option("--all", "also types the web UI hides")
  .option("-o, --output <format>", `${OUTPUT_HELP}; with a type, json/yaml give its settings schema`)
  .option("--json", "same as -o json")
  .addHelpText("after", "\nExamples:\n  elitea-cli toolkits types\n  elitea-cli toolkits types jira\n  elitea-cli toolkits types github -o json")
  .action(toolkitTypesCommand);

toolkitCommon(toolkits.command("list").description("List the project's toolkits, newest first"))
  .option("--type <type>", "only toolkits of this type (repeatable)", collect)
  .option("-s, --search <text>", "only toolkits whose name or description matches")
  .option("--mcp", "MCP toolkits instead")
  .option("--in-folder <folder>", `${IN_FOLDER_HELP} (an MCP folder with --mcp)`)
  .option("-o, --output <format>", `${OUTPUT_HELP}; json/yaml: the toolkits with secrets as ****`)
  .option("--json", "same as -o json")
  .addHelpText("after", "\nExamples:\n  elitea-cli toolkits list --type jira\n  elitea-cli toolkits list -s release -o json")
  .action(toolkitListCommand);

toolkitCommon(toolkits.command("get").argument("<toolkit>", "toolkit id or name").description("Show a toolkit: settings (secrets as ****), credential and tools"))
  .option("-o, --output <format>", `${OUTPUT_HELP}; json/yaml: the toolkit as EliteA returns it, secrets as ****`)
  .option("--json", "same as -o json")
  .addHelpText("after", '\nExample:\n  elitea-cli toolkits get "Jira EL" -o yaml > jira-toolkit.yaml')
  .action(toolkitGetCommand);

toolkitCommon(toolkits.command("tools").argument("<toolkit>", "toolkit id or name").description("List the tools a toolkit exposes and which are selected"))
  .option("-o, --output <format>", OUTPUT_HELP)
  .option("--json", "same as -o json")
  .action(toolkitToolsCommand);

const TOOLKIT_FILE_HELP = `
The file uses EliteA's shape: {type, name, description, settings: {…}}. Name the credential with
credential: "<title>" (this project's credentials first, then your personal ones, then shared
ones). Leave secret settings out of the file; give them with --secret <setting> or
--secret-env <setting>=<VAR>. selected_tools in settings picks the toolkit's tools.`;

toolkitCommon(toolkits.command("create").description("Create a toolkit from a YAML or JSON file"))
  .option("-f, --file <path>", "the toolkit; - reads stdin")
  .option("--secret <setting>", SECRET_HELP, collect)
  .option("--secret-env <setting=VAR>", SECRET_ENV_HELP, collect)
  .option("-o, --output <format>", "text, json or yaml (secrets as ****)")
  .addHelpText(
    "after",
    `${TOOLKIT_FILE_HELP}

Example jira-toolkit.yaml:
  type: jira
  name: Jira EL
  credential: Jira EL
  settings:
    selected_tools: [search_using_jql, create_issue]

Examples:
  elitea-cli toolkits create -f jira-toolkit.yaml
  id=$(elitea-cli toolkits create -f jira-toolkit.yaml -q)`,
  )
  .action(toolkitCreateCommand);

toolkitCommon(
  toolkits
    .command("update")
    .argument("<toolkit>", "toolkit id or name")
    .description("Change a toolkit from a file; settings and secrets left out keep their value"),
)
  .option("-f, --file <path>", "fields to change, in the create shape; - reads stdin")
  .option("--secret <setting>", SECRET_HELP, collect)
  .option("--secret-env <setting=VAR>", SECRET_ENV_HELP, collect)
  .option("-o, --output <format>", "text, json or yaml (secrets as ****)")
  .addHelpText("after", `${TOOLKIT_FILE_HELP} A setting set to null is cleared.\n\nExample:\n  elitea-cli toolkits update "Jira EL" -f jira-toolkit.yaml`)
  .action(toolkitUpdateCommand);

toolkitCommon(
  toolkits
    .command("test")
    .argument("<toolkit>", "toolkit id or name")
    .argument("<tool>", "tool name (see `toolkits tools`)")
    .description("Run one tool of a toolkit once and print its result"),
)
  .option("--args <json>", "the tool's arguments as a JSON object")
  .option("--args-file <path>", "the tool's arguments from a JSON file; - reads stdin")
  .option("--timeout <seconds>", "stop waiting after this long, 1–900 (default 300)")
  .option("-y, --yes", "don't ask before running (the tool acts on the real service)")
  .option("-o, --output <format>", "text or json ({ok, result, error, tool, toolkit})")
  .addHelpText(
    "after",
    `
Exit codes: 0 the tool answered, 1 the tool failed, 2 no --yes outside a terminal, 6 unknown tool,
8 timed out.

Examples:
  elitea-cli toolkits test "Jira EL" search_using_jql --args '{"jql": "project = EL", "limit": 5}'
  elitea-cli toolkits test 115 get_issue --args-file args.json --yes -o json`,
  )
  .action(async (query: string, tool: string, opts) => {
    process.exitCode = await toolkitTestCommand(query, tool, opts);
  });

toolkitCommon(toolkits.command("delete").argument("<toolkit>", "toolkit id or name").description("Delete a toolkit; agents that use it lose it"))
  .option("-y, --yes", "don't ask for confirmation")
  .addHelpText("after", "\nExample:\n  elitea-cli toolkits delete 115 --yes")
  .action(toolkitDeleteCommand);

toolkitCommon(toolkits.command("export").argument("<toolkit...>", "toolkit ids or names").description("Save toolkits to a JSON file (credentials are named, never exported)"))
  .option("--format <format>", "json (the only format for toolkits)")
  .option("-O, --out <path>", "file or folder to save to; - writes to stdout (default: ./elitea_toolkits_<date>.json)")
  .option("--force", "replace an existing local file")
  .option("-o, --output <format>", "text, json or yaml ({path, bytes, toolkits})")
  .addHelpText("after", `\nExample:\n  elitea-cli toolkits export "Jira EL" "GitHub EL" -O toolkits.json\n${TRANSFER_EXIT_HELP}`)
  .action(exportToolkitsCommand);

importCommandFor(toolkits, "toolkits");

toolkitCommon(toolkits.command("fork").argument("<toolkit...>", "toolkit ids or names").description("Copy toolkits into another project"))
  .option("--to-project <id|name>", "the project to fork into (picker in a terminal when omitted)")
  .option("-o, --output <format>", "text, json or yaml (the platform's {result, already_exists, errors})")
  .addHelpText(
    "after",
    `\nA toolkit forked before is reported as already in the target. A toolkit whose credential the target\nlacks is created and needs configuration.\n\nExample:\n  elitea-cli toolkits fork "Jira EL" --to-project "Team QA"\n${TRANSFER_EXIT_HELP}`,
  )
  .action(forkToolkitsCommand);

// #7997: EliteA folders (the menus' folder panel), not folders on disk.
const FOLDERS_INTRO = "EliteA folders that group items in the Agents, Pipelines, Skills, Toolkits, MCPs and Credentials menus. Not folders on your disk.";
const FOLDER_ARG = "folder id, or its name with --type (exact, any case)";
const TYPE_HELP = `${FOLDER_TYPES.join(", ")} (credential folders hold credentials)`;
const folderCommon = (cmd: Command) =>
  cmd.addOption(envOption()).option("-p, --project <id|name>", PROJECT_HELP).option("-o, --output <format>", OUTPUT_HELP).option("--json", "same as -o json");

const folders = program
  .command("folders")
  .description("List, show, create, rename, pin, delete EliteA folders and move items in and out")
  .addHelpText("before", `${FOLDERS_INTRO}\n`)
  .addHelpText(
    "after",
    `
Folders are shared with the whole project, and so is a pin: a pinned folder is on top for everyone.
An item is in at most one folder, of its own type. Deleting a folder or taking an item out of it
never deletes an item. Viewers can list and show; editors and admins change folders. In a team
project an admin can make a folder read-only or hidden for you (ACCESS read-only; hidden ones are
not listed).

Examples:
  elitea-cli folders create "Release tools" --type skill
  elitea-cli folders move release-notes changelog --to "Release tools" --type skill
  elitea-cli folders pin "Release tools" --type skill
  elitea-cli skills list --in-folder "Release tools"
  elitea-cli folders delete "Release tools" --type skill --yes`,
  )
  .addOption(envOption())
  .enablePositionalOptions();

folderCommon(folders.command("list").description("List folders, pinned first, then by name"))
  .option("--type <type>", `only this type: ${TYPE_HELP} (default: all six, TYPE first)`)
  .option("-s, --search <text>", "only folders whose name contains this text")
  .addHelpText("after", "\nColumns: ID NAME ITEMS PINNED ACCESS (full or read-only). JSON: the platform's folders plus type.\n\nExamples:\n  elitea-cli folders list --type agent\n  elitea-cli folders list -o json")
  .action(async (opts) => {
    process.exitCode = await folderListCommand(opts);
  });

folderCommon(folders.command("show").argument("<folder>", FOLDER_ARG).description("Show a folder and every item in it"))
  .option("--type <type>", TYPE_HELP)
  .addHelpText("after", "\nJSON: {folder, items: [{id, name}]}; an item the list doesn't return (hidden, just deleted) shows as (not available).\n\nExample:\n  elitea-cli folders show \"Release tools\" --type skill")
  .action(folderShowCommand);

folderCommon(folders.command("create").argument("<name>", "1–128 characters, unique (any case) among folders of the type").description("Create a folder"))
  .requiredOption("--type <type>", TYPE_HELP)
  .addHelpText("after", '\nExamples:\n  elitea-cli folders create "Release tools" --type skill\n  id=$(elitea-cli folders create "CI" --type pipeline -q)')
  .action(folderCreateCommand);

folderCommon(folders.command("rename").argument("<folder>", FOLDER_ARG).argument("<new-name>", "1–128 characters").description("Rename a folder (its pin and items stay)"))
  .option("--type <type>", TYPE_HELP)
  .addHelpText("after", '\nExample:\n  elitea-cli folders rename "Release tools" "Release" --type skill')
  .action(folderRenameCommand);

for (const pinned of [true, false]) {
  folderCommon(
    folders
      .command(pinned ? "pin" : "unpin")
      .argument("<folder>", FOLDER_ARG)
      .description(pinned ? "Pin a folder on top of its menu, for everyone in the project" : "Unpin a folder, for everyone in the project"),
  )
    .option("--type <type>", TYPE_HELP)
    .action((query: string, opts) => folderPinCommand(query, pinned, opts));
}

folderCommon(folders.command("delete").argument("<folder>", FOLDER_ARG).description("Delete a folder; its items are not deleted, they go back to the list"))
  .option("--type <type>", TYPE_HELP)
  .option("-y, --yes", "don't ask for confirmation")
  .addHelpText("after", '\nExample:\n  elitea-cli folders delete "Release tools" --type skill --yes')
  .action(folderDeleteCommand);

const MOVE_EXIT_HELP = `
Several items: each is moved on its own; a failure doesn't stop the rest. Exit codes: 0 all moved,
4 every failure read-only/forbidden, 5 every failure not found, 6 other failures, 2 bad usage.`;

folderCommon(folders.command("move").argument("<item...>", "item ids or names").description("Move items into a folder (out of their old one)"))
  .option("--to <folder>", FOLDER_ARG)
  .option("--type <type>", `the items' type: ${TYPE_HELP} (default: the folder's, when --to is an id)`)
  .addHelpText("after", `\nExample:\n  elitea-cli folders move release-notes changelog --to "Release tools" --type skill\n${MOVE_EXIT_HELP}`)
  .action(async (items: string[], opts) => {
    process.exitCode = await folderMoveCommand(items, opts);
  });

folderCommon(folders.command("remove").argument("<item...>", "item ids or names").description("Take items out of their folder (the items stay)"))
  .requiredOption("--type <type>", TYPE_HELP)
  .addHelpText("after", `\nExample:\n  elitea-cli folders remove release-notes --type skill\n${MOVE_EXIT_HELP.replaceAll("moved", "removed")}`)
  .action(async (items: string[], opts) => {
    process.exitCode = await folderRemoveCommand(items, opts);
  });

/** `<group> move <item>… --to-folder <f> | --no-folder` (#7997 AC-16…AC-16b). */
function groupMove(parent: Command, type: FolderType, arg: string): Command {
  const cmd = folderCommon(parent.command("move").argument(`<${arg}...>`, `${arg} ids or names`).description(`Move ${type === "toolkit" ? "toolkits (MCPs with --mcp)" : `${type}s`} into an EliteA folder, or out of theirs`))
    .option("--to-folder <folder>", `a ${type} folder: ${FOLDER_ARG.replace(" with --type", "")}`)
    .option("--no-folder", "take them out of their folder (the items stay)");
  if (type === "toolkit") cmd.option("--mcp", "the items are MCPs (MCP folders)");
  return cmd
    .addHelpText("after", `\nExamples:\n  elitea-cli ${parent.name()} move <${arg}> --to-folder "<folder>"\n  elitea-cli ${parent.name()} move <${arg}> --no-folder\n${MOVE_EXIT_HELP}`)
    .action(async (items: string[], opts) => {
      process.exitCode = await groupMoveCommand(type, items, opts);
    });
}

groupMove(agents, "agent", "agent");
groupMove(pipelines, "pipeline", "pipeline");
groupMove(skills, "skill", "skill");
groupMove(toolkits, "toolkit", "toolkit");
groupMove(credentials, "credential", "credential");

// #7979: toolkit indexes. A run is the index_data tool started on EliteA; --wait polls the index.
const indexes = program
  .command("indexes")
  .description("List, create, run, follow, change, stop, search, check and delete a toolkit's indexes")
  .addOption(envOption())
  .enablePositionalOptions();

const indexCommon = (cmd: Command) => cmd.addOption(envOption()).option("-p, --project <id|name>", PROJECT_HELP);
const indexOutput = (cmd: Command, shape: string) => cmd.option("-o, --output <format>", `${OUTPUT_HELP}; json/yaml: ${shape}`).option("--json", "same as -o json");
const TOOLKIT_ARG = "toolkit id, name (any case) or a unique part of it";
const INDEX_ARG = "the exact index name";
const SETTINGS_FILE_HELP = "settings from a YAML/JSON file (examples/index.yaml, or `indexes get -o yaml`); - reads stdin";
const SET_HELP = "one setting, key=value (value read as YAML); repeatable. `toolkits types <type> -o json` lists index_data's keys";
const INDEX_TIMEOUT_HELP = "with --wait: stop waiting after this long, 1–240 minutes (default: settings.timeout, else 30)";
const INDEX_WAIT_HELP = "wait until this run ends: completed or partly indexed exit 0, failed or cancelled exit 1";
const INDEX_RUN_EXIT_HELP = `
Without --wait it returns once the run has started; the run goes on in EliteA either way.
Exit codes: 0 started (or completed / partly indexed with --wait), 1 the run failed, was cancelled or
stopped without finishing, 2 usage, 4 no rights, 5 unknown toolkit or index, 6 refused by EliteA
(the index exists, a run is already going, no indexing), 8 --timeout passed (the run goes on),
130 Ctrl-C (stopped waiting; the run goes on).`;

indexOutput(indexCommon(indexes.command("list").argument("[toolkit]", `${TOOLKIT_ARG}; none = every toolkit that indexes`).description("List the indexes of a toolkit, or of every toolkit")), "[{id, name, state, stale, indexed, total, updated_on, scheduled}]")
  .addHelpText(
    "after",
    "\nColumns: [TOOLKIT] NAME STATE INDEXED UPDATED SCHEDULED; INDEXED is indexed/total items (? while the total is unknown).\nWithout a toolkit, a toolkit whose indexes cannot be read is named on stderr and the exit code is 1.\n\nExamples:\n  elitea-cli indexes list \"Confluence EL\"\n  elitea-cli indexes list -o json",
  )
  .action(async (toolkit: string | undefined, opts) => {
    process.exitCode = await indexListCommand(toolkit, opts);
  });

indexOutput(indexCommon(indexes.command("status").argument("<toolkit>", TOOLKIT_ARG).argument("<index>", INDEX_ARG).description("Show an index's state, counts, last update and error")), "the index row, plus cli: {toolkit, index}")
  .option("--check", "exit by state, for CI: completed/partly indexed 0, in progress 8, failed/cancelled/stale 1")
  .addHelpText("after", '\nExamples:\n  elitea-cli indexes status "Confluence EL" docs\n  elitea-cli indexes status "Confluence EL" docs --check || echo "not ready"')
  .action(async (toolkit: string, index: string, opts) => {
    process.exitCode = await indexStatusCommand(toolkit, index, opts);
  });

indexOutput(indexCommon(indexes.command("get").argument("<toolkit>", TOOLKIT_ARG).argument("<index>", INDEX_ARG).description("Show an index with its saved settings, last successful run, schedule and history")), "the index row (history cut to --history), plus cli and scheduled")
  .option("--history <n|all>", "history entries to show (default 10)")
  .addHelpText("after", '\nThe yaml output is the file `indexes update -f` takes.\n\nExamples:\n  elitea-cli indexes get "Confluence EL" docs\n  elitea-cli indexes get "Confluence EL" docs -o yaml > docs-index.yaml')
  .action(async (toolkit: string, index: string, opts) => {
    process.exitCode = await indexGetCommand(toolkit, index, opts);
  });

indexOutput(indexCommon(indexes.command("create").argument("<toolkit>", TOOLKIT_ARG).argument("<index>", "a new index name, 1–32 characters").description("Create an index: start its first run")), "{task_id, toolkit, index}, or the index row with --wait")
  .option("-f, --file <path>", SETTINGS_FILE_HELP)
  .option("--set <key=value>", SET_HELP, collect)
  .option("--wait", INDEX_WAIT_HELP)
  .option("--timeout <minutes>", INDEX_TIMEOUT_HELP)
  .addHelpText(
    "after",
    `\nSettings are the toolkit type's index_data parameters (chunking_config, progress_step, and the type's own,\ne.g. space_key for Confluence); EliteA saves them for the next runs and the schedule.\n${INDEX_RUN_EXIT_HELP}\n\nExamples:\n  elitea-cli indexes create "Confluence EL" docs -f examples/index.yaml --wait\n  elitea-cli indexes create "Confluence EL" docs --set space_key=EL --set progress_step=20`,
  )
  .action(async (toolkit: string, index: string, opts) => {
    process.exitCode = await indexCreateCommand(toolkit, index, opts);
  });

indexOutput(indexCommon(indexes.command("run").argument("<toolkit>", TOOLKIT_ARG).argument("<index>", INDEX_ARG).description("Re-index with the saved settings: new and changed items, or every item with --clean")), "{task_id, toolkit, index}, or the index row with --wait")
  .option("--clean", "re-index every item from the source (asks first; --yes skips)")
  .option("-f, --file <path>", `${SETTINGS_FILE_HELP}; these become the saved settings`)
  .option("--set <key=value>", `${SET_HELP}; these become the saved settings`, collect)
  .option("--wait", INDEX_WAIT_HELP)
  .option("--timeout <minutes>", INDEX_TIMEOUT_HELP)
  .option("-y, --yes", "don't ask before --clean")
  .addHelpText(
    "after",
    `\nEliteA saves the settings of every run as the index's settings. --clean is saved too: with --wait the CLI\nsets clean_index back to false when the run ends, so scheduled runs stay incremental.\n${INDEX_RUN_EXIT_HELP}\n\nExamples:\n  elitea-cli indexes run "Confluence EL" docs --wait\n  elitea-cli indexes run "Confluence EL" docs --clean --yes --wait --timeout 120`,
  )
  .action(async (toolkit: string, index: string, opts) => {
    process.exitCode = await indexRunCommand(toolkit, index, opts);
  });

indexOutput(indexCommon(indexes.command("update").argument("<toolkit>", TOOLKIT_ARG).argument("<index>", INDEX_ARG).description("Save an index's settings for the next run and its schedule; starts no run")), "{changed, index, settings}")
  .option("-f, --file <path>", "the settings (the `indexes get -o yaml` file, or plain settings); - reads stdin")
  .option("--dry-run", "print the diff and send nothing")
  .addHelpText(
    "after",
    '\nOnly a change is sent: keys left out keep their value, a key set to null is removed. A running index refuses (exit 6).\n\nExamples:\n  elitea-cli indexes get "Confluence EL" docs -o yaml > docs.yaml   # edit docs.yaml\n  elitea-cli indexes update "Confluence EL" docs -f docs.yaml --dry-run',
  )
  .action((toolkit: string, index: string, opts) => indexUpdateCommand(toolkit, index, opts));

indexOutput(indexCommon(indexes.command("edit").argument("<toolkit>", TOOLKIT_ARG).argument("<index>", INDEX_ARG).description("Change an index's saved settings in $VISUAL/$EDITOR")), "{changed, index, settings}")
  .addHelpText("after", '\nA key deleted in the editor is removed. Needs a terminal; elsewhere use `indexes update -f`.\n\nExample:\n  elitea-cli indexes edit "Confluence EL" docs')
  .action((toolkit: string, index: string, opts) => indexEditCommand(toolkit, index, opts));

indexCommon(indexes.command("stop").argument("<toolkit>", TOOLKIT_ARG).argument("<index>", INDEX_ARG).description("Stop a run: its new items are removed, earlier data stays"))
  .option("-y, --yes", "don't ask")
  .addHelpText("after", '\nAn index that is not running is left alone (exit 0). A stale run is stopped the same way.\n\nExample:\n  elitea-cli indexes stop "Confluence EL" docs --yes')
  .action((toolkit: string, index: string, opts) => indexStopCommand(toolkit, index, opts));

indexCommon(indexes.command("delete").argument("<toolkit>", TOOLKIT_ARG).argument("<index>", INDEX_ARG).description("Delete an index with all its data and its schedule"))
  .option("-y, --yes", "don't ask (a running index is stopped first)")
  .addHelpText(
    "after",
    '\nAgents that search this toolkit get no results from the index afterwards. A running index is stopped first;\nif that fails, nothing is deleted (exit 6).\n\nExample:\n  elitea-cli indexes delete "Confluence EL" docs --yes',
  )
  .action((toolkit: string, index: string, opts) => indexDeleteCommand(toolkit, index, opts));

indexOutput(
  indexCommon(
    indexes
      .command("search")
      .argument("<toolkit>", TOOLKIT_ARG)
      .argument("<index-or-query>", "the index name, or the query to search every index of the toolkit")
      .argument("[query]", "the query, when an index is named")
      .description("Search a toolkit's index, or all of its indexes"),
  ),
  "the list of hits the tool returned; {answer} with --summary",
)
  .option("--top <n>", "at most n hits (default 10)")
  .option("--cut-off <0-1>", "lowest score to keep (default 0.1)")
  .option("--filter <json>", 'metadata filter, a JSON object, e.g. \'{"space": "EL"}\'')
  .option("--full-text", "add full-text (keyword) matching to the vector search")
  .option("--fields <f,...>", "only these output fields (page_content, score, metadata, metadata.<key>)")
  .option("--stepback", "let the LLM rewrite the query first (uses tokens)")
  .option("--summary", "let the LLM answer from the hits; prints only its answer (uses tokens)")
  .addHelpText(
    "after",
    '\nColumns: SCORE SOURCE TEXT. Exit codes: 0 hits or none, 2 usage, 4 no rights (viewers cannot search), 5 unknown\ntoolkit or index, 6 the tool refused, 8 no answer in 300 s.\n\nExamples:\n  elitea-cli indexes search "Confluence EL" docs "release process" --top 5\n  elitea-cli indexes search "Confluence EL" "release process" -o json',
  )
  .action(async (toolkit: string, indexOrQuery: string, query: string | undefined, opts) => {
    process.exitCode = await indexSearchCommand(toolkit, indexOrQuery, query, opts);
  });

indexOutput(indexCommon(indexes.command("check").argument("<toolkit>", TOOLKIT_ARG).argument("<index>", INDEX_ARG).description("Check whether the source changed since the index was built (nothing is indexed)")), "the check report")
  .addHelpText(
    "after",
    '\nPrints "Up to date", "New items only" (run `indexes run`), "Items changed or removed" (run `indexes run --clean`)\nor "Could not check every item", with the counts. Only types that can list their source have it (Confluence,\nJira, SharePoint); others exit 6.\n\nExample:\n  elitea-cli indexes check "Confluence EL" docs',
  )
  .action(async (toolkit: string, index: string, opts) => {
    process.exitCode = await indexCheckCommand(toolkit, index, opts);
  });

const chats = program
  .command("chats")
  .description("List, read, continue and delete your EliteA chats (numeric chat ids, see `chats list`)")
  .addOption(envOption())
  .enablePositionalOptions();

const chatCommon = (cmd: Command) => cmd.addOption(envOption()).option("-p, --project <id|name>", PROJECT_HELP);

chatCommon(chats.command("list").description("List your chats in the project, most recently updated first (the web UI's chat list)"))
  .option("-s, --search <text>", "only chats whose name contains this text")
  .option("--limit <n>", `show at most n chats (default ${DEFAULT_LIST_LIMIT})`)
  .option("-o, --output <format>", `${OUTPUT_HELP}; json/yaml: [{id, uuid, name, agents, created_at, updated_at, running, private, author_id, messages}]`)
  .option("--json", "same as -o json")
  .addHelpText("after", "\nColumns: ID NAME PARTICIPANTS (agents) UPDATED (local time) RUNNING.\n\nExamples:\n  elitea-cli chats list\n  elitea-cli chats list -s report --limit 50 -o json")
  .action(chatListCommand);

chatCommon(chats.command("show").argument("<id>", "numeric chat id").description("Print a chat's messages, oldest first, in full"))
  .option("--last <n>", `the last n messages (default ${DEFAULT_LAST})`)
  .option("--all", "every message")
  .option("-o, --output <format>", `${OUTPUT_HELP}; json/yaml: [{id, author, author_type, created_at, text, is_streaming, error?}]`)
  .option("--json", "same as -o json")
  .addHelpText("after", "\nA reply still being written is marked (still running).\n\nExamples:\n  elitea-cli chats show 1234\n  elitea-cli chats show 1234 --last 1 -o json | jq -r '.[0].text'")
  .action(chatShowCommand);

runOptions(
  chats
    .command("send")
    .argument("<id>", "numeric chat id")
    .argument("[message]", "the message (or use -f)")
    .description("Send a message to an existing chat and print the agent's answer, as `agents run` does"),
)
  .option("--to <agent>", "the agent to answer (id or name) when the chat has several")
  .addHelpText(
    "after",
    `\nA chat with a reply still being written is refused (exit 6) and nothing is sent; one that waits\nfor an approval or a sign-in is refused with exit 8 (answer it in EliteA first).\n\nExamples:\n  id=$(elitea-cli agents run Reviewer -f diff.txt --no-wait -q)\n  elitea-cli chats send "$id" "And the tests?" -o json | jq -r .answer\n  elitea-cli chats send 1234 -f question.md --to "Code reviewer"\n${RUN_EXIT_HELP}`,
  )
  .action(async (id: string, message: string | undefined, opts) => {
    process.exitCode = await chatSendCommand(id, message, opts);
  });

chatCommon(chats.command("delete").argument("<id...>", "numeric chat ids").description("Delete chats (and the files skill scripts created in them)"))
  .option("-y, --yes", "don't ask for confirmation")
  .addHelpText(
    "after",
    "\nSeveral ids are confirmed once; a failure on one does not stop the others, and the summary says\nwhich were deleted. Exit 0 when all were, else the exit code of the first failure.\n\nExamples:\n  elitea-cli chats delete 1234\n  elitea-cli chats delete 1234 1235 1236 --yes",
  )
  .action(async (ids: string[], opts) => {
    process.exitCode = await chatDeleteCommand(ids, opts);
  });

chatCommon(chats.command("export").argument("<id>", "numeric chat id").description("Save a chat to an encrypted file that EliteA can import (.json.enc, or .zip.enc with attachments)"))
  .option("--attachments", "include attachments and canvases (a .zip.enc)")
  .option("--summary", "print the message and attachment counts and the size; write nothing")
  .option("-O, --out <path>", "file or folder to save to; - writes to stdout (default: ./<EliteA's file name>)")
  .option("--force", "replace an existing local file")
  .option("-o, --output <format>", "text, json or yaml")
  .addHelpText(
    "after",
    "\nA private chat is exported by its owner or a project manager; --summary works for anyone who can read it.\n\nExamples:\n  elitea-cli chats export 512 --summary\n  elitea-cli chats export 512 --attachments -O review-chat.zip.enc",
  )
  .action(chatExportCommand);

chatCommon(chats.command("import").argument("<file>", "a .json.enc or .zip.enc chat export").description("Create a chat from an exported chat file, after a preview"))
  .option("-y, --yes", "import without asking (needed outside a terminal)")
  .option("--no-attachments", "import the messages without attachments")
  .option("--skip-participant <name|id>", "leave this participant out (repeatable)", collect)
  .option("-o, --output <format>", "text, json or yaml (the platform's {conversation, failed_attachments})")
  .addHelpText(
    "after",
    `
The file is uploaded (in parts when large) and previewed: messages, attachments, and each
participant as same, name only or not found. Saying no, Ctrl-C, or no terminal without --yes
discard the upload; nothing stays on EliteA.

Exit codes: 0 imported (or declined), 1 the upload failed, 2 bad usage or no --yes outside a
terminal, 6 refused (too large, public project, expired) or some attachments were not imported,
130 Ctrl-C.

Examples:
  elitea-cli chats import review-chat.zip.enc
  elitea-cli chats import review-chat.json.enc --yes --skip-participant "Old bot"`,
  )
  .action(async (file: string, opts) => {
    process.exitCode = await chatImportCommand(file, opts);
  });

const artifacts = program
  .command("artifacts")
  .description("Manage artifact buckets and their files: list, create, delete; upload, download, rename, delete files")
  .addOption(envOption())
  .enablePositionalOptions();

const artifactCommon = (cmd: Command) => cmd.addOption(envOption()).option("-p, --project <id|name>", PROJECT_HELP);
const artifactOutput = (cmd: Command, shape: string) =>
  cmd.option("-o, --output <format>", `${OUTPUT_HELP}; json/yaml: ${shape}`).option("--json", "same as -o json");
const RETENTION_FORMAT = "a number and d, w, m or y: 30d, 2w, 6m, 1y";

const buckets = artifactOutput(
  artifactCommon(
    artifacts.command("buckets").description("List, create and delete buckets, or change how long their files are kept (no subcommand: list)"),
  ),
  "the platform's rows",
)
  .enablePositionalOptions()
  .argument("[subcommand]")
  .allowExcessArguments()
  .action((sub: string | undefined, opts) => {
    if (sub !== undefined) {
      const known = buckets.commands.map((c) => c.name()).join(", ");
      throw usageError(`Unknown command 'artifacts buckets ${sub}'. Commands: ${known} — see \`elitea-cli artifacts buckets --help\``);
    }
    return bucketsListCommand(opts);
  });

artifactOutput(artifactCommon(buckets.command("list").description("List the project's buckets")), "the platform's rows [{name, size, tags, size_updated_at, …}]")
  .addHelpText(
    "after",
    "\nColumns: NAME SIZE (as the platform stores it) EXPIRES SIZE UPDATED (— = not measured yet).\nSizes are recalculated by the platform, not live: a new bucket shows 0.\n\nExamples:\n  elitea-cli artifacts buckets list\n  elitea-cli artifacts buckets list -o json",
  )
  .action(bucketsListCommand);

artifactOutput(artifactCommon(buckets.command("create").argument("<name>", "lower case letters, digits and hyphens, starting with a letter").description("Create a bucket")), "{name, id, retention}")
  .option("--retention <period>", `how long files are kept (${RETENTION_FORMAT}; default 1y)`)
  .addHelpText("after", "\nExamples:\n  elitea-cli artifacts buckets create test-data --retention 30d\n  elitea-cli artifacts buckets create reports")
  .action(bucketsCreateCommand);

artifactOutput(
  artifactCommon(
    buckets
      .command("retention")
      .argument("<bucket>", "bucket name")
      .argument("<period>", RETENTION_FORMAT)
      .description("Change how long a bucket's files are kept"),
  ),
  "{name, retention}",
)
  .addHelpText("after", "\nFiles older than the period are deleted by the platform.\n\nExample:\n  elitea-cli artifacts buckets retention test-data 3m")
  .action(bucketsRetentionCommand);

artifactCommon(buckets.command("delete").argument("<bucket>", "bucket name").description("Delete a bucket and all its files"))
  .option("-y, --yes", "don't ask for confirmation")
  .addHelpText("after", "\nAsks first, with the number of files; --yes skips the question.\n\nExample:\n  elitea-cli artifacts buckets delete test-data --yes")
  .action(async (bucket: string, opts) => {
    process.exitCode = await bucketsDeleteCommand(bucket, opts);
  });

artifactOutput(artifactCommon(artifacts.command("ls").argument("<bucket>", "bucket name").description("List the files of a bucket, sorted by name")), "the platform's rows [{name, size, modified}]")
  .addHelpText("after", "\nExamples:\n  elitea-cli artifacts ls test-data\n  elitea-cli artifacts ls test-data -o json | jq -r '.[].name'")
  .action(lsCommand);

artifactOutput(
  artifactCommon(
    artifacts
      .command("upload")
      .argument("<bucket>", "bucket name")
      .argument("<file...>", "local files; each is stored under its base name")
      .description("Upload files to a bucket"),
  ),
  "[{name, status, size?, error?}]",
)
  .option("--overwrite", "replace files that already exist in the bucket, without asking")
  .option("--create", "create the bucket (retention 1y) when it does not exist")
  .addHelpText(
    "after",
    "\nAn existing file is not replaced unless --overwrite: a terminal asks, a script fails (exit 6).\nSeveral files are uploaded one by one; a failure does not stop the others. Exit 0 when all\nwere uploaded, else the exit code of the first failure. Folders are not uploaded.\n\nExamples:\n  elitea-cli artifacts upload test-data cases/*.json\n  elitea-cli artifacts upload test-data report.pdf --overwrite\n  elitea-cli artifacts upload new-bucket data.csv --create",
  )
  .action(async (bucket: string, paths: string[], opts) => {
    process.exitCode = await uploadCommand(bucket, paths, opts);
  });

artifactOutput(
  artifactCommon(
    artifacts
      .command("download")
      .argument("<bucket>", "bucket name")
      .argument("<name>", "file name in the bucket")
      .description("Download a file, byte for byte"),
  ),
  "{bucket, name, path, bytes}",
)
  .option("-O, --out <path>", "write to this file or folder; - writes to stdout (default: ./<name>)")
  .option("--force", "replace an existing local file")
  .addHelpText(
    "after",
    "\nExamples:\n  elitea-cli artifacts download test-data report.md\n  elitea-cli artifacts download test-data report.md -O ./out/report.md\n  elitea-cli artifacts download test-data data.json -O - | jq .",
  )
  .action(downloadCommand);

artifactOutput(
  artifactCommon(
    artifacts
      .command("rm")
      .argument("<bucket>", "bucket name")
      .argument("[name...]", "file names in the bucket (at least one)")
      .description("Delete files from a bucket (never the bucket itself)"),
  ),
  "[{name, status, error?}]",
)
  .option("-y, --yes", "don't ask for confirmation")
  .addHelpText(
    "after",
    "\nNames not in the bucket fail (exit 5); the others are deleted. To delete a bucket, use\n`artifacts buckets delete`.\n\nExamples:\n  elitea-cli artifacts rm test-data report.md\n  elitea-cli artifacts rm test-data a.json b.json --yes",
  )
  .action(async (bucket: string, names: string[], opts) => {
    process.exitCode = await rmCommand(bucket, names, opts);
  });

artifactOutput(
  artifactCommon(
    artifacts
      .command("mv")
      .argument("<bucket>", "bucket name")
      .argument("<old>", "current file name")
      .argument("<new>", "new file name (same folder)")
      .description("Rename a file in a bucket"),
  ),
  "{bucket, old_name, new_name}",
)
  .addHelpText("after", "\nExample:\n  elitea-cli artifacts mv test-data draft.md report.md")
  .action(mvCommand);

program
  .command("launch")
  .argument("[integration]", "claude, codex or copilot")
  .argument("[args...]", "arguments for the agent, after --")
  .description("Start Claude Code, Codex or GitHub Copilot CLI with EliteA as the model provider (your project's models and budget)")
  .addOption(envOption())
  .option("-p, --project <id|name>", "use this project for this launch only (the active one stays)")
  .option("-m, --model <name>", "model to use (saved for next time)")
  .option("--fast-model <name>", "small model for background tasks (Claude Code)")
  .option("--pick", "choose models again interactively")
  .option("--print", "print the environment and command instead of launching (token redacted, nothing saved)")
  .option("--check", "check the token, the models and one small model call, then exit without launching")
  .addHelpText(
    "after",
    `
Integrations:
${integrationList()}

All three also get EliteA agents, pipelines and chats (the elitea skill); Claude Code and Copilot
also have /elitea:* commands. Commands other than reads ask for your approval.

Examples:
  elitea-cli launch claude
  elitea-cli launch codex -m global.openai.gpt-5.6-terra
  elitea-cli launch claude -- -p "explain this repo"
  elitea-cli launch codex -- exec "fix the failing test"
  elitea-cli launch copilot -- -p "explain this repo"
  elitea-cli launch claude --check

Exit codes: the agent's own exit code once it started; before that 1 (not installed, too old,
no models, --check failed), 2 usage, 3 not logged in or the token expired, 4 forbidden,
5 unknown model or project.`,
  )
  .action(async (name: string | undefined, args: string[], opts) => {
    process.exitCode = await launchCommand(name, args, opts);
  });

// #7978: schedules and webhooks. One table on EliteA; each group sees only its own rows.
const scheduleCommon = (cmd: Command) => cmd.addOption(envOption()).option("-p, --project <id|name>", PROJECT_HELP);
const scheduleOutput = (cmd: Command, shape = "the platform's object, plus cli: {kind, url}") =>
  cmd.option("-o, --output <format>", `${OUTPUT_HELP}; json/yaml: ${shape}`).option("--json", "same as -o json");
const SCHEDULE_NAME = "id, exact name, name in any case, or a unique part";
const WAIT_HELP = "wait until the run ends: success exit 0, failed/blocked/skipped exit 1, waiting for approval exit 8";
const TIMEOUT_HELP = "with --wait: stop waiting after this long, 1–240 minutes (default: settings.timeout, else 30)";
const CONFIRM_NAME_HELP = 'the schedule name, to confirm "Run without asking" outside a terminal';
const SECRET_FILE_HELP = "write the new secret to this new file (mode 0600) instead of printing it";
const RUN_STATUSES_HELP = "success, failed, skipped, blocked, waiting_for_approval, running";

function scheduleListOptions(cmd: Command, kind: "schedule" | "webhook"): Command {
  scheduleOutput(scheduleCommon(cmd), "the platform's rows");
  if (kind === "schedule") {
    cmd.option("--agent <name>", "only schedules of this agent").option("--pipeline <name>", "only schedules of this pipeline");
  } else {
    cmd.option("--type <type>", "only webhooks from this sender: github, gitlab or custom");
  }
  return cmd
    .option("-s, --search <text>", `only ${kind}s whose name, target or index matches`)
    .option("--paused", "only the switched-off ones")
    .option("--on", "only the switched-on ones")
    .option("--last-status <status>", `only those whose last run has this status: ${RUN_STATUSES_HELP}`)
    .option("--limit <n>", `show at most n ${kind}s`);
}

const SCHEDULE_FILE_HELP = `
The file is the platform's create body, in JSON or YAML (see examples/schedule.yaml):
  name, description, cron (5 parts), timezone (IANA), expires_at (YYYY-MM-DD, optional),
  agent: <name> | pipeline: <name> (and version: <name>, default: the default version),
  or toolkit: <name> with index_name: <index>; or the ids entity_type, application_id, version_id,
  toolkit_id. run_mode entry_point|prompt, prompt, variables [{name, value}],
  approval_rule pause_and_ask (default) | run_without_asking, enabled (default true).
Sensitive tools: EliteA lists them and the CLI asks before saving; --yes consents (the tools are
still listed). "Run without asking" also needs the schedule name: typed in a terminal, else
--confirm-name <name>.`;

const WEBHOOK_FILE_HELP = `
The file is the platform's create body, in JSON or YAML (see examples/webhook.yaml):
  name, description, type github|gitlab|custom, agent: <name> | pipeline: <name>
  (and version: <name>), prompt, variables, approval_rule; GitLab: gitlab_auth_method
  secret_token|signing_token, and signing_secret_value (whsec_…) for signing_token.
The secret is shown once, on its own line ("Save this secret now"); --secret-file writes it to a new
0600 file instead. Never paste it into a chat. Every toolkit must run without a person signed in.`;

function scheduleGroup(kind: "schedule" | "webhook"): Command {
  const group = kind === "schedule" ? "schedules" : "webhooks";
  const description =
    kind === "schedule"
      ? "Create, change, pause, resume, run and delete schedules of agents, pipelines and toolkit indexes; see their runs (no subcommand: list)"
      : "Create, change, pause, resume, try and delete webhooks that run agents and pipelines; rotate their secrets (no subcommand: list)";
  const cmd = scheduleListOptions(program.command(group).description(description), kind)
    .enablePositionalOptions()
    .argument("[subcommand]")
    .allowExcessArguments()
    .action((sub: string | undefined, opts) => {
      if (sub !== undefined) {
        const known = cmd.commands.map((c) => c.name()).join(", ");
        throw usageError(`Unknown command '${group} ${sub}'. Commands: ${known} — see \`elitea-cli ${group} --help\``);
      }
      return scheduleListCommand(kind, opts);
    });

  const columns =
    kind === "schedule"
      ? "ID NAME TARGET CRON TIMEZONE NEXT RUN LAST RUN STATE (admins: OWNER after NAME); times in the schedule's time zone"
      : "ID NAME TARGET TYPE LAST DELIVERY RUNNING STATE URL (admins: OWNER after NAME)";
  scheduleListOptions(cmd.command("list").description(`List your ${group}${kind === "schedule" ? " (cron and toolkit index)" : ""}; admins see every owner's`), kind)
    .addHelpText("after", `\nColumns: ${columns}.\n\nExamples:\n  elitea-cli ${group} list${kind === "schedule" ? " --agent \"Code reviewer\" --paused" : " --type github"}\n  elitea-cli ${group} list -o json`)
    .action((opts) => scheduleListCommand(kind, opts));

  scheduleOutput(scheduleCommon(cmd.command("get").argument(`[${kind}]`, `${SCHEDULE_NAME} (picker when omitted)`).description(`Show a ${kind}; -o yaml is the file update -f takes`)))
    .addHelpText("after", `\nNo secret is ever shown.\n\nExamples:\n  elitea-cli ${group} get nightly-report\n  elitea-cli ${group} get nightly-report -o yaml > ${kind}.yaml`)
    .action((name: string | undefined, opts) => scheduleGetCommand(kind, name, opts));

  const create = scheduleOutput(
    scheduleCommon(cmd.command("create").description(`Create a ${kind} from a JSON or YAML file`)),
    kind === "webhook" ? "the platform's object, plus secret and cli: {kind, url, webhook_url}" : undefined,
  )
    .option("-f, --file <path>", "the create body; - reads stdin")
    .option("--confirm-name <name>", CONFIRM_NAME_HELP);
  if (kind === "webhook") create.option("--secret-file <path>", SECRET_FILE_HELP);
  create
    .addHelpText("after", `${kind === "schedule" ? SCHEDULE_FILE_HELP : WEBHOOK_FILE_HELP}\n\nExamples:\n  elitea-cli ${group} create -f ${kind === "schedule" ? "nightly.yaml" : "pr-review.yaml --secret-file ~/.pr-review.secret"}`)
    .action(async (opts) => {
      process.exitCode = await scheduleCreateCommand(kind, opts);
    });

  scheduleOutput(scheduleCommon(cmd.command("update").argument(`<${kind}>`, SCHEDULE_NAME).description(`Change a ${kind} from a file (as get -o yaml prints it)`)))
    .option("-f, --file <path>", "the file; - reads stdin")
    .option("--dry-run", "print a unified diff and send nothing")
    .option("--confirm-name <name>", CONFIRM_NAME_HELP)
    .addHelpText(
      "after",
      `
Only changed fields are sent; fields left out keep their value; server fields (id, owner, next_run,
last_run…, webhook_url, cli…) are ignored; variables compare by name. pause/resume switch it on
or off, not the file. Changed on EliteA since the file was read → asks (--yes overwrites).

Examples:
  elitea-cli ${group} get nightly-report -o yaml > s.yaml
  elitea-cli ${group} update nightly-report -f s.yaml --dry-run`,
    )
    .action((name: string, opts) => scheduleUpdateCommand(kind, name, opts));

  scheduleOutput(scheduleCommon(cmd.command("edit").argument(`<${kind}>`, SCHEDULE_NAME).description(`Edit a ${kind} as YAML in $VISUAL / $EDITOR`)))
    .option("--confirm-name <name>", CONFIRM_NAME_HELP)
    .action((name: string, opts) => scheduleEditCommand(kind, name, opts));

  scheduleOutput(scheduleCommon(cmd.command("delete").argument(`<${kind}>`, SCHEDULE_NAME).description(`Delete a ${kind}${kind === "schedule" ? "; its run chats stay" : "; deliveries to its URL fail"}`)))
    .option("--yes", "don't ask")
    .action((name: string, opts) => scheduleDeleteCommand(kind, name, opts));

  scheduleOutput(scheduleCommon(cmd.command("pause").argument(`<${kind}>`, SCHEDULE_NAME).description(`Switch a ${kind} off; a run in progress goes on`))).action((name: string, opts) =>
    schedulePauseCommand(kind, name, opts),
  );
  scheduleOutput(scheduleCommon(cmd.command("resume").argument(`<${kind}>`, SCHEDULE_NAME).description(`Switch a ${kind} on again`))).action((name: string, opts) =>
    scheduleResumeCommand(kind, name, opts),
  );

  scheduleOutput(
    scheduleCommon(cmd.command("history").argument(`<${kind}>`, SCHEDULE_NAME).argument("[run]", "a run id: show that run").description(`List the runs of a ${kind}, newest first, or show one run`)),
    "the platform's rows (or the run)",
  )
    .option("--status <status>", `only runs with this status: ${RUN_STATUSES_HELP}`)
    .option("--trigger <trigger>", "only runs started by cron, manual, test or webhook")
    .option("--limit <n>", "show at most n runs, 1–1000 (default 20)")
    .addHelpText(
      "after",
      `\nColumns: RUN STATUS TRIGGER VERSION STARTED DURATION TOKENS COST REQUESTED BY.\n\nExamples:\n  elitea-cli ${group} history nightly-report --status failed\n  elitea-cli ${group} history nightly-report 913`,
    )
    .action((name: string, run: string | undefined, opts) => scheduleHistoryCommand(kind, name, run, opts));

  scheduleOutput(
    scheduleCommon(
      cmd
        .command("decide")
        .argument(`<${kind}>`, SCHEDULE_NAME)
        .argument("<run>", "the id of a run waiting for approval")
        .argument("<action>", "approve or reject")
        .description("Approve or reject a run that waits for approval (only the owner decides)"),
    ),
    "{run_id, status}",
  )
    .option("--yes", "approve without asking")
    .addHelpText("after", `\nA run that has a chat is decided in that chat.\n\nExamples:\n  elitea-cli ${group} decide nightly-report 913 approve`)
    .action((name: string, run: string, action: string, opts) => scheduleDecideCommand(kind, name, run, action, opts));
  return cmd;
}

const schedulesGroup = scheduleGroup("schedule");
scheduleOutput(scheduleCommon(schedulesGroup.command("run").argument("<schedule>", SCHEDULE_NAME).description("Start a run of a schedule now")), "{run_id}, or the run with --wait")
  .option("--wait", WAIT_HELP)
  .option("--timeout <minutes>", TIMEOUT_HELP)
  .addHelpText(
    "after",
    "\nThe run acts as you and pauses before sensitive actions; the schedule's owner approves them.\n\nExamples:\n  elitea-cli schedules run nightly-report --wait",
  )
  .action(async (name: string, opts) => {
    process.exitCode = await scheduleRunCommand(name, opts);
  });

scheduleOutput(
  scheduleCommon(
    schedulesGroup
      .command("test-run")
      .argument("[action]", "with --decide: approve or reject")
      .description("Run a schedule file once without saving it; list, show or decide your test runs"),
  ),
  "{run_id}, the runs, or the run",
)
  .option("-f, --file <path>", "the create body to try; - reads stdin")
  .option("--wait", WAIT_HELP)
  .option("--timeout <minutes>", TIMEOUT_HELP)
  .option("--confirm-name <name>", CONFIRM_NAME_HELP)
  .option("--list", "list your test runs of --agent, --pipeline or --toolkit/--index (EliteA keeps the newest 50)")
  .option("--show <run>", "show one test run (name its --agent, --pipeline or --toolkit/--index)")
  .option("--decide <run>", "approve or reject a waiting test run")
  .option("--agent <name>", "with --list/--show: the agent")
  .option("--pipeline <name>", "with --list/--show: the pipeline")
  .option("--toolkit <name>", "with --list/--show: the toolkit (with --index)")
  .option("--index <name>", "with --toolkit: the index")
  .option("--status <status>", "with --list: only runs with this status")
  .option("--limit <n>", "with --list: show at most n runs (1–50)")
  .option("--yes", "consent to sensitive tools / approve without asking")
  .addHelpText(
    "after",
    "\nExamples:\n  elitea-cli schedules test-run -f nightly.yaml --wait\n  elitea-cli schedules test-run --list --agent \"Code reviewer\"\n  elitea-cli schedules test-run --decide 914 approve",
  )
  .action(async (action: string | undefined, opts) => {
    process.exitCode = await scheduleTestRunCommand(action, opts);
  });

const webhooksGroup = scheduleGroup("webhook");
scheduleOutput(
  scheduleCommon(webhooksGroup.command("test").argument("<webhook>", SCHEDULE_NAME).description("Try a webhook with a sample body, as a test delivery")),
  "{run_id}, or the run with --wait",
)
  .option("-f, --file <path>", "the sample body (at most 512 KB); - reads stdin")
  .option("--wait", WAIT_HELP)
  .option("--timeout <minutes>", TIMEOUT_HELP)
  .addHelpText(
    "after",
    "\nThe sample body is not stored on EliteA. The run acts as you; the owner approves its pauses.\n\nExamples:\n  elitea-cli webhooks test pr-review -f sample-pr.json --wait",
  )
  .action(async (name: string, opts) => {
    process.exitCode = await webhookTestCommand(name, opts);
  });

scheduleOutput(
  scheduleCommon(webhooksGroup.command("rotate-secret").argument("<webhook>", SCHEDULE_NAME).description("Give a webhook a new secret; the old one keeps working for 24 hours")),
  "the platform's object, plus secret",
)
  .option("--now", "replace it at once: senders with the old secret fail")
  .option("--secret-file <path>", SECRET_FILE_HELP)
  .option("--signing-secret <whsec>", "GitLab signing-token webhooks: the new token GitLab issued")
  .option("--signing-secret-file <path>", "the same, read from a file (- reads stdin)")
  .option("--yes", "don't ask")
  .addHelpText(
    "after",
    "\nThe new secret is printed once on its own line, unless --secret-file takes it.\n\nExamples:\n  elitea-cli webhooks rotate-secret pr-review --secret-file ~/.pr-review.secret.new\n  elitea-cli webhooks rotate-secret pr-review --now --yes",
  )
  .action(async (name: string, opts) => {
    process.exitCode = await rotateSecretCommand(name, opts);
  });

const config = program
  .command("config")
  .description("Show and change elitea-cli settings (all environments)")
  .addHelpText(
    "after",
    `
Settings (an environment variable wins over each):
  output   table|json|yaml   default output of list/get commands added since 0.2 (ELITEA_CLI_OUTPUT)
  color    auto|never        colours in the terminal (NO_COLOR)
  timeout  1–240             minutes \`run\` waits, default 30 (ELITEA_CLI_TIMEOUT)

Examples:
  elitea-cli config list
  elitea-cli config set timeout 60`,
  );

config
  .command("list")
  .description("Show every setting, its value and where it comes from")
  .option("-o, --output <format>", "table, json or yaml")
  .option("--json", "same as -o json")
  .action(configListCommand);

config.command("get").argument("<key>", "output, color or timeout").description("Print one setting's value").action(configGetCommand);

config
  .command("set")
  .argument("<key>", "output, color or timeout")
  .argument("<value>")
  .description("Change a setting")
  .addHelpText("after", "\nExamples:\n  elitea-cli config set output json\n  elitea-cli config set color never")
  .action(configSetCommand);

config.command("unset").argument("<key>").description("Reset a setting to its default").action(configUnsetCommand);

program
  .command("api")
  .argument("<method>", "GET, POST, PUT, PATCH or DELETE")
  .argument("<path>", "path on the active environment, e.g. /api/v2/auth/user/; {project} = the project id")
  .description("Call any EliteA API endpoint with the stored token and print the raw response")
  .addOption(envOption())
  .option("-f, --file <path>", "request body from a file; - reads stdin")
  .option("-F, --field <key=value>", "JSON body field (POST/PUT/PATCH) or query parameter (GET/DELETE); repeatable", collect)
  .option("-H, --header <'Name: value'>", "extra request header (repeatable; not Authorization)", collect)
  .option("-i, --include", "also print the status line and response headers (to stderr)")
  .option("-O, --output-file <path>", "write the response body to a file")
  .option("-p, --project <id|name>", PROJECT_HELP)
  .addHelpText(
    "after",
    `
Examples:
  elitea-cli api GET /api/v2/auth/user/
  elitea-cli api GET '/api/v2/elitea_core/applications/prompt_lib/{project}' -F limit=5 | jq '.rows[].name'
  elitea-cli api POST /api/v2/elitea_core/conversations/prompt_lib/{project} -f body.json

An error status prints the raw error body to stderr and exits with the code for that status.
${EXIT_CODES_HELP}`,
  )
  .action(async (method: string, path: string, opts) => {
    process.exitCode = await apiCommand(method, path, opts);
  });

program
  .command("completion")
  .argument("<shell>", SHELLS.join(", "))
  .description("Print a shell completion script")
  .addHelpText(
    "after",
    `
Examples:
  elitea-cli completion zsh > "\${fpath[1]}/_elitea-cli"
  elitea-cli completion bash > ~/.local/share/bash-completion/completions/elitea-cli`,
  )
  .action((shell: string) => {
    process.stdout.write(completionScript(shell, program));
  });

program
  .command("version")
  .description("Print the elitea-cli and Node.js versions")
  .option("-o, --output <format>", "text or json")
  .action((opts: { output?: string }) => {
    if (opts.output?.toLowerCase() === "json") console.log(JSON.stringify({ version: VERSION, node: process.versions.node }));
    else console.log(`elitea-cli ${VERSION}\nnode ${process.versions.node}`);
  });

/** Every command gets the global flags (accepted after the command name too) and usage errors exit 2. */
function finishTree(cmd: Command): void {
  const longs = new Set(cmd.options.map((o) => o.long));
  if (cmd !== program) {
    if (!longs.has("--quiet")) cmd.option("-q, --quiet", "print only the primary id");
    if (!longs.has("--yes")) cmd.option("--yes", "don't ask before deleting, removing or overwriting");
    if (!longs.has("--no-color")) cmd.option("--no-color", "no ANSI colours");
    if (!longs.has("--debug")) cmd.option("--debug", "log requests (secrets masked) and stacks to stderr");
  }
  cmd.exitOverride();
  cmd.configureOutput({ outputError: (text, write) => (wantsJsonArgv() ? undefined : write(text)) });
  for (const sub of cmd.commands) finishTree(sub);
}

/** JSON mode from argv, for errors raised before an action runs (unknown flags…). */
function wantsJsonArgv(argv = process.argv.slice(2)): boolean {
  if (ctx.json) return true;
  return argv.some((a, i) => a === "--json" || a === "-ojson" || a === "--output=json" || ((a === "-o" || a === "--output") && argv[i + 1]?.toLowerCase() === "json"));
}

function fail(err: unknown, exit: number): never {
  // Secret values given to this command never reach stderr, even inside a platform message (AC-14).
  const clean = (text: string) => scrubAll(scrub(text, process.env.ELITEA_CLI_TOKEN), ctx.secretValues);
  if (wantsJsonArgv()) {
    console.error(clean(errorJson(err).replace(/"exit":\d+/, `"exit":${exit}`)));
  } else {
    console.error(clean(`error: ${(err as Error).message}`));
  }
  if (isDebug() && err instanceof Error && err.stack) console.error(clean(err.stack));
  process.exit(exit);
}

finishTree(program);

try {
  await program.parseAsync();
} catch (err) {
  if (err instanceof CommanderError) {
    // --help and --version end here with code 0; everything else commander refuses is usage.
    if (err.exitCode === 0) process.exit(0);
    if (err.code === "commander.help") process.exit(EXIT.usage);
    if (wantsJsonArgv()) fail(new Error(err.message.replace(/^error: /, "")), EXIT.usage);
    process.exit(EXIT.usage);
  }
  // Ctrl-C inside an interactive prompt.
  if ((err as Error).name === "ExitPromptError") process.exit(EXIT.interrupted);
  fail(err, exitCodeOf(err));
}
