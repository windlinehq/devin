# @windline/devin

`windline-devin` provides Windline's `inference@1` scope through Devin CLI's ACP v1 interface. It discovers models with `devin models list`, opens a private Devin profile for each provider installation, and keeps a small session cache so later Agent turns can load the same native Devin session.

## Local setup

This checkout expects the sibling `../core` and `../agent` repositories. Build the SDK and install dependencies:

```sh
(cd ../core && bun install && bun run build:sdk)
(cd ../agent && bun install)
bun install
```

Copy the Agent and Devin plugins to a local Windline home and link their installed dependencies:

```sh
export WINDLINE_HOME="$(mktemp -d)"
mkdir -p "$WINDLINE_HOME/plugins/windline-agent" "$WINDLINE_HOME/plugins/windline-devin"
cp -R ../agent/windline.json ../agent/src "$WINDLINE_HOME/plugins/windline-agent/"
cp -R windline.json src "$WINDLINE_HOME/plugins/windline-devin/"
ln -s "$(cd ../agent && pwd)/node_modules" "$WINDLINE_HOME/plugins/windline-agent/node_modules"
ln -s "$(pwd)/node_modules" "$WINDLINE_HOME/plugins/windline-devin/node_modules"
```

Set `[windline-devin]` in `$WINDLINE_HOME/config.toml`:

```toml
[windline-devin]
# Optional executable path. By default, the provider runs `devin` from PATH.
# devinPath = "/path/to/devin"
# Set this to true only after granting native tool access.
allowNativeTools = false
# disabledTools = ["webfetch", "web_search"]
# handoffTokenCap = 16000
# sessionCacheTtlDays = 30
# minimizeNativeTools = true # operator policy
# additionalMinimizeNativeTools = true
# additionalDisabledTools = ["exec", "write"]
# windlineToolAllowlist = "get_weather\nlist_files"
```

The provider gives Devin a private `HOME`, `XDG_DATA_HOME`, `XDG_CONFIG_HOME`, cache, state, runtime, and temporary directory under `data/windline-devin`. In particular, `XDG_DATA_HOME` is `data/windline-devin/data`; Devin's credentials are kept at `data/windline-devin/data/devin/credentials.toml`. The provider does not inherit host Devin credentials, config, or XDG paths. `devin login` writes to this isolated profile. It does not use a host login as a fallback.

## Editable configuration

Core stores plugin configuration in `$WINDLINE_HOME/config.toml`. Clients with `config.plugins.windline-devin.read` and `config.plugins.windline-devin.write` can edit the fields marked editable in the plugin schema. Core commits edits to `config.toml`; the Devin plugin does not keep a separate settings file.

All editable fields below apply to new inference runs after a config commit. Active runs keep the values they started with. Defaults are display fallbacks and are not written into the config automatically.

- `enabled` accepts or rejects new inference runs. Model discovery and active runs continue when it is false. Its default is `true`.
- `handoffTokenCap` sets the maximum handoff history included in a new run. It accepts 1,024 to 64,000 tokens and defaults to 16,000.
- `sessionCacheTtlDays` sets session cache lifetime from 1 to 365 days and defaults to 30. Cache pruning runs during handoff preparation.
- `additionalMinimizeNativeTools` disables supported Devin built-ins and subagents for new runs. MCP, page reading and skills remain available. It can add to the operator's `minimizeNativeTools` policy but cannot turn that policy off. Its default is `false`.
- `additionalDisabledTools` adds supported Devin built-ins to the operator's `disabledTools` exclusions. It can only disable more tools.
- `windlineToolAllowlist` optionally narrows the Windline tools exposed to Devin. Enter one exact name per line. An empty string hides all Windline tools; clear the field to restore the operator policy. Operator `readOnlyTools` remains the upper bound. The read-only hint describes a tool to Devin and cannot prevent writes.

`devinPath`, `allowNativeTools`, `minimizeNativeTools`, `disabledTools`, and `readOnlyTools` remain operator-owned config. Client edits cannot change those values.

Check plugin loading and the model catalog:

```sh
bun ../core/bin/windline.ts config validate
bun ../core/bin/windline.ts plugin list
bun ../core/bin/windline.ts plugin devin models --json
```

The catalog includes model variants such as `swe-2-1-low`. The adapter maps SWE-2.1 Low to the Devin ACP model option `swe-2-1-medium` and sets the separate `thought_level` option to `low`, which is how Devin's CLI represents that variant.

## Authentication commands

```sh
bun ../core/bin/windline.ts plugin devin login
bun ../core/bin/windline.ts plugin devin logout
bun ../core/bin/windline.ts plugin devin status --json
bun ../core/bin/windline.ts plugin devin models --json
```

`login`, `logout`, and `status` run through the isolated Devin profile. `status --json` reports whether that profile is logged in. `models --json` uses the same private config and data directories as Agent runs.

Run `windline plugin devin setup` from a local terminal to sign in, check an existing isolated login, or select the Devin executable. Setup asks before opening the profile or saving an executable. After sign-in it checks the profile and shows the catalog command. If Windline is already running, reload Devin to refresh its catalog.

Saving the executable from setup requires a Core version with local setup config support. You can also set `devinPath` in `config.toml` or install the executable on `PATH`.

## Windline secret storage

New file-based logins use Windline secrets when available. The native CLI still needs `data/devin/credentials.toml` under the plugin data directory during use. Windline restores it with mode 0600 for the operation, saves any refreshed credentials and removes the working copy after the last concurrent call. A crash or failed save can leave the private file behind. Check the file before retrying migration, which imports the local copy if it differs. Native OS keychain entries remain with the CLI.

The plugin prefers `windline-localsecret`. Otherwise it uses the sole active `secret@1` provider. With no provider, new credentials use the existing local storage. A saved reference stays pinned to its provider. If access fails, restore the provider or its permissions and retry.

Grant the Core user attached to `plugin:windline-devin` the three permissions below. Set `user` to that user ID. If this principal has no user yet, create a dedicated one and attach it first.

```sh
windline permission grant "$user" secret.plugin.windline-devin.read secret.plugin.windline-devin.write secret.plugin.windline-devin.delete
windline plugin devin migrate-secrets
```

Run the migration with the runtime stopped, then start it again. The command verifies each plugin-managed credential before removing its local value. It is safe to repeat. It leaves environment variables, explicit config and host logins alone.

## Native tool permissions

Set `additionalMinimizeNativeTools = true` to remove known built-ins and subagents from new requests. Operators can enforce this with the non-editable `minimizeNativeTools` policy. The adapter merges `additionalDisabledTools` and operator `disabledTools` exclusions into a separate ACP profile and declines native approval requests. Registered Windline MCP calls still follow Agent's normal permission checks. Changing the native tool policy starts a fresh Devin session with handoff history.

**Native permissions are still required.** On Devin CLI 3000.17.20 with SWE-2.1 Medium the model still received `mcp_call_tool`, `mcp_list_servers`, `mcp_list_tools`, `mcp_read_resource`, `read_page_content`, and `skill`. Devin uses its MCP tools to reach Windline. Some operations can run without an ACP approval prompt, and the remaining tools may differ by CLI version or model.

Set `disabledTools` in `[windline-devin]` to exclude Devin built-ins by exact name. The adapter writes these names to `disabled_tools` in its isolated Devin profile. It starts ACP with `--permission-mode normal` and sets Devin's documented `read`, `edit`, `exec`, `grep`, and `glob` rules to ask. Devin does not let this adapter disable its native tool registry per session, so a native-enabled run without `requestApproval` is rejected before ACP starts. For operations that do emit `session/request_permission`, Agent receives a one-shot request with `metadata.nativeTool` set to the exact raw Devin tool name. Devin may perform other operations under its normal policy without emitting an ACP permission request; those calls cannot be reviewed by Agent. Some names are ignored by Devin even when explicitly excluded. Ordinary Devin questions are not answered through the approval callback; this adapter does not expose a separate ACP user-input request handler.

Core Agent still requires all of these settings and grants before it will start a turn:

- `[windline-agent] allowUnmediatedNativeTools = true`
- `[windline-devin] allowNativeTools = true`
- `inference.native_tools.use` for the Core `root` user and the `plugin:windline-agent` service user
- A run request with `allowNativeTools = true`; Core Agent supplies this after its own checks

The active native tool names observed in a Devin Code session are `add_workspace_directory`, `edit`, `exec`, `find_file_by_name`, `get_output`, `grep`, `kill_shell`, `mcp_call_tool`, `mcp_list_servers`, `mcp_list_tools`, `mcp_read_resource`, `notebook_edit`, `notebook_read`, `read`, `read_page_content`, `read_subagent`, `request_scope`, `run_subagent`, `skill`, `todo_write`, `web_search`, `webfetch`, `write`, and `write_to_process`. Tool availability can vary with Devin CLI releases. `disabledTools` accepts exact names. Unknown names may have no effect in a future or older CLI version.

Devin runs in a private scratch workspace under the plugin data directory. The adapter does not copy project files into that directory. Devin's permission mode does not provide filesystem or network isolation.

Windline `tools@1` tools use a separate local HTTP MCP server. By default, Devin receives the tool set exposed to the inference run, with no `annotations.readOnlyHint` added. The editable `windlineToolAllowlist` narrows that set to exact listed names and marks them with `readOnlyHint = true`; an empty string exposes no tools. Operator `readOnlyTools` remains the upper bound. The hint does not enforce read-only access. Wildcards are unsupported. Validate config with `bun ../core/bin/windline.ts config validate` before starting an Agent session.

The adapter gives Devin a temporary bearer token for the local MCP server and automatically handles ACP permission requests that match configured Windline tools. The actual `tools@1` dispatch then goes through Agent's approval interaction. Native Devin operations are routed to Agent approval from their ACP permission prompts. Each native tool call can receive one decision. Missing callbacks, disabled tool names, mismatched or malformed metadata, callback errors, stale requests, and cancellation deny the operation. The callback's `prompt` includes the native tool name and input. Devin's normal mode only guarantees an ACP prompt for the `read`, `edit`, `exec`, `grep`, and `glob` rules configured above; operation types that Devin does not surface as `session/request_permission` cannot participate in Agent's manual, auto, bypass, or restricted decisions and may remain available despite `disabledTools` exclusions.

## Agent CLI example

The Agent CLI runs as Core’s `root` user, which already has all permissions. Delegated calls also check the account attached to `plugin:windline-agent`. Manifest declarations do not grant access.

In a new home, create a dedicated Agent account once. Skip this step if the principal is already attached.

```sh
export WINDLINE_HOME="${WINDLINE_HOME:?Set WINDLINE_HOME to the intended home}" &&
  bun ../core/bin/windline.ts user create windline-agent-service &&
  bun ../core/bin/windline.ts principal attach plugin:windline-agent windline-agent-service
```

Confirm the binding with `bun ../core/bin/windline.ts principal resolve plugin:windline-agent`. If it points to the intended service account, grant the permissions for this example.

```sh
export WINDLINE_HOME="${WINDLINE_HOME:?Set WINDLINE_HOME to the intended home}" &&
  service="$(bun ../core/bin/windline.ts principal resolve plugin:windline-agent)" &&
  bun ../core/bin/windline.ts permission grant "$service" \
    agent.projects.read agent.projects.write agent.sessions.create 'agent.sessions.*' \
    inference.models.read inference.run inference.providers.windline-devin.run inference.native_tools.use &&
  bun ../core/bin/windline.ts permission check "$service" inference.providers.windline-devin.run
```

Enable both native-tool settings in `$WINDLINE_HOME/config.toml` when using Agent sessions:

```toml
[windline-agent]
allowUnmediatedNativeTools = true

[windline-devin]
allowNativeTools = true
```

Then create a project and session:

```sh
bun ../core/bin/windline.ts plugin agent project create \
  --name demo --workspace "$PWD" \
  --provider windline-devin --model swe-2-1-low --json
bun ../core/bin/windline.ts plugin agent session create \
  --project PROJECT_ID --title "Devin conversation" --json
bun ../core/bin/windline.ts plugin agent session send SESSION_ID "Reply with ACK"
bun ../core/bin/windline.ts plugin agent session resume SESSION_ID
```

`session resume` reads a follow-up message from standard input and exits at EOF. The provider uses ACP `session/load` for compatible turns and records the native session id in a private, rebuildable cache under the plugin data directory.

Devin can compact its own conversation, but ACP does not expose a reliable compaction boundary. Windline cannot record that boundary, so Core Agent warns that transcript continuity may be degraded after Devin compacts a long session.

## Tests

Build the sibling SDK, then run the offline tests and typecheck:

```sh
(cd ../core && bun run build:sdk)
bun test
bun run typecheck
```

The offline integration test uses a fake `devin` executable but starts Core and runs its Agent CLI project, session, send, and resume commands in separate processes. The fake speaks ACP v1, exercises session creation and load, checks normal permission mode and the Low model and effort, and makes an actual HTTP MCP `tools/call` request to the provider's local server using an ordinary unannotated tool. It checks that unrelated requests are denied, the CLI can approve one native read and decline the next, only the new prompt is sent on resume, and the native session id stays the same. No Devin account or network access is needed.

## Optional live smoke tests

The two-turn live test is skipped unless `WINDLINE_DEVIN_LIVE=1`. It requires the installed `devin` CLI and an explicit credentials file path in `DEVIN_CREDENTIALS_FILE`. It copies that file into a private temporary `data/devin/credentials.toml` with mode `0600`, runs two SWE-2.1 Low turns through Core Agent CLI, checks exact nonce recall and the same native session id, then reads the isolated Devin database in read-only mode to confirm `swe-2-1-low` and no native tool calls. It reports the mode persisted by Devin without assuming a particular value.

```sh
WINDLINE_DEVIN_LIVE=1 \
DEVIN_CREDENTIALS_FILE=/path/to/devin/credentials.toml \
bun test test/live.test.ts
```

A second, separate live test invokes the ordinary unannotated fixture `get_weather` tool through the actual Windline MCP bridge, with no operator `readOnlyTools` allowlist. It runs only when both live flags are set and checks that Devin calls `get_weather` exactly once with Paris and FR and reports exactly 18 C:

```sh
WINDLINE_DEVIN_LIVE=1 \
WINDLINE_DEVIN_LIVE_TOOLS=1 \
DEVIN_CREDENTIALS_FILE=/path/to/devin/credentials.toml \
bun test test/live.test.ts
```

Both tests copy only the explicitly supplied credentials file, use private temporary directories, omit the host XDG and Devin environment from Core CLI child processes, redact captured output on failure, and remove their temporary Windline home afterward. Live tests make requests to Devin using the selected account.
