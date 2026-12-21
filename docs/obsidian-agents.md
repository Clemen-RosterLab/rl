# RL Agents for Obsidian Desktop

The panel shows observations from the machines where RL runs. The service is optional and read-only. Starting or closing Obsidian, disconnecting SSH, or stopping the service does not launch, stop, or resume an agent.

## Install this build

Use Node.js 22 or later. From this RL checkout on each agent host:

```sh
npm ci
npm run build
./bin/rl dashboard serve --name Local
```

Use the checkout's absolute `bin/rl` for both the service and new agent launches. This avoids selecting an older global install. Existing hook and workflow records can be read immediately. New launch and assignment observations require agents started with this build. There is no npm release step.

On the Mac, install the three plugin files into your vault. The compiled desktop plugin is included. To rebuild it first:

```sh
npm ci --prefix obsidian/rl-agents
npm --prefix obsidian/rl-agents run build
```

The installable archive is [rl-agents.zip](../obsidian/rl-agents.zip). Extract it under your vault’s `.obsidian/plugins/` folder, or copy the three files directly. Set the vault path and run from the RL checkout:

```sh
vault="/absolute/path/to/your/vault"
mkdir -p "$vault/.obsidian/plugins/rl-agents"
cp obsidian/rl-agents/{main.js,manifest.json,styles.css} "$vault/.obsidian/plugins/rl-agents/"
```

In Obsidian, enable community plugins and **RL Agents** in Settings. Run **RL Agents: Open RL Agents** from the command palette. The default endpoint is 127.0.0.1:47831, polled every five seconds. Click a role to inspect its attempt, related agents, workflow, activity and results. **Recently completed** covers the last 24 hours.

## Local and remote services

One foreground service reads the configured RL state directory for the whole host. Ctrl-C or SIGTERM shuts it down. To keep the service on a Linux VM after SSH logout, use your existing tmux server:

```sh
tmux new-session -d -s rl-dashboard '/absolute/path/to/rl/bin/rl dashboard serve --name GCP --port 47831'
```

The VM needs RL and Node. For the tunnel, replace `YOUR_SSH_HOST` with the existing SSH alias or user@host. The two ports in this example are the **Mac forwarded port 47832** and **VM service port 47831**. Both ends bind to IPv4 loopback. Run on the Mac:

```sh
ssh -NT -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 \
  -L 127.0.0.1:47832:127.0.0.1:47831 YOUR_SSH_HOST
```

First startup generates an owner-only token and stable host UUID under `~/.rl/dashboard/`. Copy the VM credential privately to the Mac in a separate terminal:

```sh
mkdir -p "$HOME/.rl/dashboard"
(umask 077 && scp YOUR_SSH_HOST:.rl/dashboard/token "$HOME/.rl/dashboard/gcp-token")
chmod 600 "$HOME/.rl/dashboard/gcp-token"
```

Open **Settings → RL Agents** on the Mac and save the following configuration. You can also edit `~/.rl/dashboard/hosts.json` directly and reopen the view. The settings and token files stay outside the vault. Each endpoint accepts a loopback port and a credential filename. An optional `hostId` pins the endpoint to the UUID from that machine's `host-id` file. Use separate identities for cloned VMs. Keep each host's dashboard directory private.

```json
{
  "intervalSeconds": 5,
  "hosts": [
    {"name":"Mac","port":47831,"tokenFile":"token"},
    {"name":"GCP","port":47832,"tokenFile":"gcp-token"}
  ]
}
```

Optional API checks on the service host (requires curl). This feeds the credential as curl configuration on stdin:

```sh
printf 'header = "Authorization: Bearer %s"\n' "$(cat ~/.rl/dashboard/token)" |
  curl -fsS --config - http://127.0.0.1:47831/v1/status
```

`GET /v1/agents` returns a complete versioned snapshot including bounded run details. Both routes require the token. The service exposes no mutation routes. To rotate a token, stop the service, move its token file to a private backup, restart, and replace corresponding client credentials. Keep the host-id file to retain identity.

## Link notes and reports

The panel looks for `Tasks/<workspace title>.md` and `Runs/<run UUID>/summary.md` inside the **open Mac vault**. Missing files show their expected paths. The detail view gives the workspace UUID and run ID. Override individual links by adding these properties to the corresponding host in settings:

```json
{
  "name":"GCP","port":47832,"tokenFile":"gcp-token",
  "notes":{"WORKSPACE_UUID":"Tasks/integration-sync.md"},
  "reports":{"RUN_UUID":"Delivery/verification.md"}
}
```

Create or move notes normally in Obsidian. To export a one-time summary from recorded metadata, set the real run UUID. Use a new destination file to preserve edits:

```sh
run_id="YOUR_RUN_UUID"
mkdir -p "$vault/Runs/$run_id"
(set -C; /absolute/path/to/rl/bin/rl dashboard report "$run_id" > "$vault/Runs/$run_id/summary.md")
```

For a VM report, run the same report command through SSH and redirect its stdout to the Mac vault. Nothing synchronises transcripts, modifies notes during refresh, or interprets note edits as agent commands. Remote worktree paths are display-only. Navigation uses Obsidian's vault and workspace APIs. The desktop UI uses a native ItemView and scoped event registration. [Vault API](https://docs.obsidian.md/Plugins/Vault) · [Plugin events](https://docs.obsidian.md/Plugins/Events)

## What the state means

- A workspace UUID identifies the task context. A run ID identifies a workflow. A harness session can span multiple launches. The attempt UUID changes on each instrumented CLI launch/resume and each Sniperflow assignment, including retries. Native workflow stage attempts use their recorded attempt count. Treat identifiers as host-scoped.
- RL continues to own instance metadata, session association, workflow stages, evaluations and checkpoints. The launcher or Sniperflow supervisor alone writes its own atomic observation file. It records dispatch, observed starts, terminal outcomes and a short history. Monitoring writes are best effort. There are no agent-to-dashboard network calls.
- **Last observed** can advance on a 10-second supervisor heartbeat during a quiet assignment. **Last activity** advances on a recorded event. A live supervisor or an open claim does not prove progress. After service startup, an open attempt needs a new heartbeat before it can appear active. After 30 seconds without one, its state becomes unknown. Hook-only observations and native claims rely on new events after startup and expire after 30 minutes. Saved sessions alone never establish liveness.
- **Needs input** shows explicit Codex permission requests, Claude permission notifications outstanding native peer consultations, and Sniperflow specialist or extension requests. The optional Codex PermissionRequest and Claude Notification events require a compatible harness and `rl setup adopt --extended-hooks`. Other notifications and quiet terminals do not establish that someone needs to respond. A consultation may coexist with other work.
- Sniperflow acceptance, individual reviewer verdicts, stage execution, and native policy evaluation are separate. Desktop launcher exit does not establish that a desktop session ended. Older runs can lack attempt IDs or activity history. Unsupported information is displayed as unavailable.
- The snapshot selects up to 64 groups and 64 agents per group, prioritising active and recent observations, with up to eight recent events per attempt and an overall agent payload budget of 2 MiB. No transcripts, command arguments, tool results, environment dumps or credential files are exported. Objectives and short human/agent summaries are visible to authenticated readers. Keep secrets out of task descriptions.
- Each endpoint polls independently with one in-flight request, a five-second timeout and retry backoff capped at one minute. On disconnect the open view retains the last snapshot with its timestamp. Reconnecting reads a full snapshot. Closing the view drops its in-memory cache and stops all polling. VM suspension or shutdown still stops or suspends processes according to the VM's own lifecycle.

## Desktop and VM smoke check

1. Start the service on each host and the SSH tunnel. Open the view and confirm the two named hosts report distinct UUIDs (or check /v1/status).
2. In an adopted checkout, start a harmless task with this build, for example `/absolute/path/to/rl/bin/rl agent run codex --prompt 'Reply OK without using tools.'`. Inspect its start and exit. Open a known Sniperflow run and select a writer and reviewer to compare their results.
3. Close the panel while a task runs. Reopen it and confirm the same run and attempt IDs. Stop the tunnel and wait one poll interval plus the request timeout. GCP should show disconnected and its last observation. Restore the tunnel and wait up to a minute.
4. Add an existing vault-relative task note to a host mapping, open it from the details, then test a missing report path. The panel should show the path without creating a file.


## Repeat verification

```sh
npm run check
npm --prefix obsidian/rl-agents test
node scripts/smoke-dashboard.mjs
```

The last command uses your signed-in Codex CLI for one read-only turn in a disposable repository. It polls the authenticated service, closes the service during execution, then starts it again and checks the terminal state and attempt ID. The plugin tests use a simulated desktop DOM and controllable transport. The separate desktop and VM smoke steps above exercise the real Obsidian and SSH installations.

## Session journal

RL writes a Markdown note for each interactive session as its prompt and completion hooks arrive. `rl notes sessions` flushes pending entries and prints the current workspace’s journal folder. By default the notes live under `$RL_STATE_DIR/RL Sessions/<workspace UUID>/`. You can open the **RL Sessions** folder itself as an Obsidian vault.

To use an existing vault, set `RL_OBSIDIAN_VAULT` to its absolute path in the environment that starts the agent. RL writes under `RL Sessions/` in that vault. The desktop plugin and dashboard server are optional. A VM writes on its own filesystem. Vault synchronization, if desired, is separate.

Each prompt is preserved as submitted, including pasted code. Replies up to 900 characters are preserved in full. For longer replies RL selects sentences locally, favoring the opening, outcomes, tests and remaining work. These are extracts and can omit details. Session IDs identify the native conversation for the full reply. No summarization service receives the text. A missing final answer or interrupted turn is identified where the harness reports it. Hooks record new turns in adopted workspaces, including resumed sessions. They do not import earlier history. Existing OpenCode workspaces need their generated plugin refreshed with `rl setup adopt`. Child-agent and tool traffic are excluded.

When the journal cannot be written because of filesystem permissions, RL queues entries in the worktree and retries on a writable session hook or `rl notes sessions`. The journal contains the exact text you submit, so prompts containing credentials are also saved.
