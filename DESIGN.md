# pai design

pai lets a person run their coding agents from their phone. The agents
run on the person's own computers (Claude Code, Codex, Antigravity, local
models); the
phone starts them, chats with them, approves what
they do and reads what they changed. Phone and computers are devices of
one identity, and talk directly, peer to peer, over Holepunch.

## Goals and non-goals

- **Many agents, one place.** Vendors' apps drive their own agent; pai
  drives Claude Code, Codex, Antigravity and local models side by side,
  each with its own login, on the person's own machines.
- **No servers of pai's.** Devices find and reach each other over the
  HyperDHT, through home routers. Notifications go through Expo Push,
  which the computer calls itself.
- **The person decides.** Every tool call an agent's mode doesn't allow
  waits for a yes on the phone, however long that takes.
- **One person:** a device belongs to one person's identity, and talks
  only to that identity's other devices.

## Architecture

```
phone (Expo app)
  └─ worklet (Bare): PhoneNode ─┐
                                │  pai/v1 channel over Holepunch:
computer: pai daemon            │  identity proof, then JSON-RPC
  └─ Pai (node.ts) ─────────────┘
       └─ Host (host/): agents, their chats, approvals, diffs, pushes
            └─ a driver per harness: claude.ts, codex.ts, antigravity.ts, local.ts
```

One device is one `Pai` (`packages/core/src/node.ts`): a folder (its key
pair, its Corestore), the identity's keys, a Hyperswarm, and the services
it offers its identity's other devices. The computer's service is the
`Host`; the phone offers none and calls the computers'.

## Identity and devices

An identity (`identity.ts`) is an Autobase listing its devices
(`devices/base.ts`, `devices/state.ts`) and a 32-byte secret only its
devices hold.

- **The list:** ops `init` (the first device), `device.add`,
  `device.remove`, `device.hello`. Any current device can add or remove
  another; the last device stays. A device joins as a writer; once it has
  written (`device.hello`, appended when it first can) it signs too (an
  indexer), since Autobase stalls on indexers that never write. A removed
  device's writer is retired and can't come back with that writer.
  Checks use the latest view, so nothing waits for signing.
- **Joining** (`pairing.ts`): `inviteDevice` makes a pairing code, 95
  random bits and a check character as 20 Crockford base32 characters
  (`7KQ2-…`; case, dashes, O and I/L don't matter; a mistyped character
  is caught at once), used once and lapsing after a day. `pai init`, with
  no other device yet, ends with one and its QR, once the daemon it
  started answers. At a terminal, `pai device invite` also draws it as a QR (on stderr; stdout is the code
  alone, for a pipe), which the app's Join scans. Both sides
  derive a DHT topic and a key from it (HKDF). The inviting device
  listens on the topic; the new device (`joinDevice`) connects on a swarm
  of its own, with the key pair it will use, and each side sends a MAC
  over the connection's handshake hash and its own key, so only devices
  that know the code get past it, and it can't be relayed. The new device
  sends its writer in the identity's base and its name; the inviting
  device spends the code, appends `device.add` (refusing a device listed
  or removed before), and answers with the base's key and the secret; a
  code it no longer has is turned down at once. The new device gives up
  after 5 minutes. The topic is public on the DHT, which is why the code
  has 95 random bits: past guessing from the topic, not only online.
- **Leaving:** a device removes itself and waits until the removal has
  gone out to another device (`leave`), so it holds once the device's
  data is gone; with no other device reachable it changes nothing.

## Connections

Devices join a topic derived from the secret (HKDF, `topic`), and each
connection opens one Protomux channel, `pai/v1`, beside the store's
replication.

- **Handshake:** the protocol version (2) and a proof: the identity, and
  an HMAC (HKDF of the secret, `auth`) over the connection's handshake
  hash, the sender's key and the identity. A wrong version or proof
  closes the connection.
- **Admission:** a connection that proves the identity gets the store
  replicated, then waits until the identity's base lists the remote
  device: then it's let in (`ownDevices`), and messages held meanwhile (up
  to 64) are read. A device the list names as removed is refused, and so
  is one still unlisted after 30 s (it's let in when it connects again).
  When the list changes, every connection is checked again.
- **Finding a device again:** Hyperswarm redials a device it lost for under
  a minute, then not until its next lookup, 10 minutes or more later. So
  the phone, while it's open, looks again itself (`Pai.refresh`): every 15 s
  while no device is connected, every minute while some aren't.
- **Calls:** symmetric JSON-RPC 2.0 over the channel (`protocol/rpc.ts`):
  either side sends requests, matched back by id. A request goes to the
  service that `serves` its method, with the calling device's key; an
  unknown method is `MethodNotFound`.

## Hosting agents (`pai daemon`)

The daemon is a `Pai` with a `Host` (`packages/core/src/host/`) as its
service: the agents it keeps for its identity's phones to start,
configure, talk to and approve. Its methods (`pai/host/*`) are served only
to the identity's other devices, so there's no other auth. The phone finds
hosts among the connected devices (`ownDevices`, then `pai/host/Info`).

- **An agent** is a config the host keeps in `host/agents.json`: a harness,
  a folder on the computer (any the daemon's user can open; the phone
  browses them with `pai/host/Folders`, from the home folder), a model, instructions
  for the start of a conversation, a **mode**, the tools the person said
  may always run, and its conversation. One chat per agent; `NewChat`
  forgets the conversation.
- **Harnesses**, each a driver for one turn (`TurnContext` in `turn.ts`
  in, events and a `TurnResult` out):
  - `claude` (`claude.ts`): `claude -p` with `stream-json` in the agent's
    folder, resuming its Claude Code session; the instructions go before
    a new session's first message.
  - `codex` (`codex.ts`): `codex app-server`, whose JSON-RPC over stdio
    asks before a command or an edit (`codex exec` can't). A turn starts
    the server, resumes the agent's thread (`thread/resume`) or starts one
    in its folder with the instructions as developer instructions, runs
    `turn/start`, and stops the server at `turn/completed`. Its server
    requests for approval (`item/commandExecution/requestApproval`,
    `item/fileChange/requestApproval`) go to the person as tools `shell`
    and `edit`, and its own questions (`item/tool/requestUserInput`) as
    `question`s; any other request gets an error. pai's tools are the
    thread's dynamic tools from `thread/start` (so `initialize` opts into
    the experimental API). A thread Codex no longer
    has fails the turn, and the next message starts a new one; a resume
    that fails otherwise keeps it.
  - `antigravity` (`antigravity.ts`): `agy acp`, the Agent Client Protocol
    over stdio. A turn starts the server, resumes the agent's conversation
    (`session/resume`) or starts one in its folder (`session/new`), sets
    its mode and model, runs `session/prompt`, and stops the server. The
    instructions are appended to the system prompt. Its permission
    requests go to the person as tools `shell` and `edit`, or by the
    tool's name. A conversation that `session/load` says isn't there fails
    the turn, and the next message starts a new one.
  - `local` (`local.ts`): a model behind an OpenAI-compatible API on the
    host (Ollama at `127.0.0.1:11434/v1`, LM Studio at `:1234/v1`, or a
    URL given), streamed from `/chat/completions`. It has no tools and no
    folder, so it never asks, and its conversation is the chat's own
    history since the last new chat (the latest 200 000 characters), with
    the instructions as the system message. `pai/host/Models` lists the
    servers that are up and their models.
- **Modes:** `ask` (anything that needs permission waits for the person),
  `edits` (edits in its folder go ahead, the rest asks), `read` (it can
  only read, and never asks). For Claude Code: `default`, `acceptEdits`,
  and `dontAsk` with only Read, Grep and Glob. For Codex: approval policy
  `untrusted` in a `read-only` sandbox, `untrusted` in `workspace-write`,
  and `never` in `read-only`. For Antigravity: `default`, or
  `accept-edits` for `edits`, held to the mode by pai's **gate**
  (`antigravity-gate.ts`), as `default` alone lets edits through. The gate
  is a `PreToolUse` hook in `host/antigravity`, a folder the turn adds
  with `--add-dir`, so it's in neither the person's settings nor their
  project. It sees every call and makes it ask (`force_ask`, which the
  person's own rules and a project's hooks don't override), refuses it,
  or lets it be. Commands that only read, in the folder, go ahead in every
  mode, as Antigravity lists and searches with commands. Edits outside the folder, to `.git`,
  `.agents` and the like, and to paths it can't be sure of (a `file:`
  address, a `..`) ask every time (`once` on the `approval`), even when
  the person always allows edits. Antigravity runs a call whose hook
  failed, so the gate logs each call with its answer, and the turn stops
  at a call it didn't see or that ran without the yes it wanted. An agy
  before 1.5.30, which didn't heed every hook, is refused. A permission request answered no ends Antigravity's turn there,
  so what a `read` agent may not do the gate refuses itself, with why. A local agent is always `read`.
- **A turn** (`Send`) runs one at a time per agent. Its output becomes
  **events**: `user`, `delta` (the reply as it streams), `reply` (each
  whole message), `tool` and `toolResult`, `approval` and `decided`
  (with `gone` when the request was withdrawn, not answered), `question`
  and `answered` (with `text` null when nobody answered), `suggest`, `done`
  (ok, why, cost), `cleared`. `done` comes once the turn is over,
  so a `Send` right after it is taken; a new chat during a turn is
  `cleared` after that turn's `done`. `Stop` ends the turn: Claude Code
  and a local request are cut off; a Codex turn is interrupted
  (`turn/interrupt`, so the thread stays whole), an Antigravity one
  cancelled (`session/cancel`), and its server killed if it hasn't ended
  within 5 s. The harnesses get only `ENV_KEEP` of the
  daemon's environment, and, with `--claude-config`, Claude Code its own
  config folder, so the agents don't run the person's own hooks and
  CLAUDE.md.
- **Approvals:** a driver asks the host, which emits `approval` and waits;
  the phone answers with `Approve` (allow, deny with a message, or allow
  and always allow that tool for this agent), and the verdict goes back
  to the harness. A no with what to do instead reaches it marked as the
  person's words (`SAID_NO_BUT`, which `SAID_NO_GUIDE` tells Claude Code about),
  so it isn't taken for the tool's own error. Claude Code asks through `--permission-prompt-tool
  mcp__pai_host__approve` and an MCP config for it: `host/approver.cjs`
  (written at start from `approver.ts`), a stdio MCP server that hands
  each request to the host over a local socket (`host/approve.sock`, or in
  the temp folder when that path is too long for one; a second host on
  the same storage finds it answering and won't start) with the turn's
  token. A request waits as long as it takes (`MCP_TOOL_TIMEOUT` is set
  to a week); one still waiting when its turn ends is denied.
- **pai's tools** (`pai-tools.ts`), the same for every agent with tools:
  `ask_user` (a question with options, and whether it may be answered in
  the person's own words), `propose_plan` (a title and steps, for a
  go-ahead or what to change) and `suggest_next` (up to 4 next steps,
  each a label and the message it puts in the box). The first two emit
  `question` and wait for `Answer {questionId, text}` (the turn's end
  answers null); the last emits `suggest` and returns at once. The agent
  is told about them (`PAI_GUIDE`: Claude Code's appended system prompt,
  Codex's developer instructions, Antigravity's appended system prompt).
  Claude Code gets them from the same MCP server as `approve` (with
  `PAI_HOST_TOOLS` set), allowed up front, and its own `AskUserQuestion`
  is off; Antigravity from that server too, its own `ask_question` refused
  by the gate (it gives a tool 3 minutes, so the question is asked while
  it waits for permission to call the tool, which then returns the
  answer); Codex as dynamic tools. None shows them as tool steps. A group's or a workflow's turn doesn't get
  them. The phone shows a question or plan in the panel an approval
  takes, and suggestions as buttons over the composer that only fill it.
- **What the phone lists** (`Agents`): each agent with whether it's
  working, how many things wait for the person (approvals and
  questions), its chat's latest message (`last`, read back from the end
  of its chat file at start), and `resume`, the command that goes on with
  its conversation in a terminal on the computer (`claude --resume`, with
  the agents' config folder, `codex resume`, or `agy --conversation`).
- **Reading events:** every event gets a sequence number; the host keeps the
  last 4000 in memory, and the lasting ones (all but `delta`) per agent in
  `host/chats/<id>.jsonl`. `Events {after, wait, epoch, watching}` is a
  long poll (up to 25 s); `History` gives an agent's last 400. A restart
  starts the numbers over under a new `epoch`, and `Events` says `reset`,
  so the phone reads the history again.
- **Notifications** (`push.ts`): each phone gives each computer its Expo
  push token (`SetPush`, kept per device in `host/phones.json`, up to 16),
  over the identity's own connections, so only its own devices hold it.
  An `approval`, a `question`, or a `done` the person didn't stop, is pushed to every
  phone 15 s later unless a phone has seen it by then: `Events` with
  `watching: <agent>` says that phone's chat with the agent has everything
  up to `after`, and so does `History`. An approval answered meanwhile, or
  a `done` followed by another turn, isn't sent. A push says "<agent> on
  <computer> wants to use <tool>", "… is asking you something", "… has a
  plan for you", "… is done" or "… stopped", never what it said, asked
  or the command, with the agent and the computer's device key as
  its data, so a tap opens the chat. A token Expo says is no longer
  registered is dropped.
- **What it changed** (`Diff`): git's view of the agent's folder, per file:
  the diff against `HEAD` and new files, up to 400 KB, with the lines
  each adds and removes. `DiffSize` is the total alone, for the chat's
  bar, or null when some of it can't be counted. A local agent has no
  folder.

## Group chats and workflows (the work base)

An identity's groups and workflows live in its **work base**
(`packages/core/src/work/`): a second Autobase, beside the devices base,
replicated between all its devices on the same connections, and encrypted
with a key derived from the identity's secret (HKDF, `work`). A busy chat
never touches the devices base, which decides who's in.

- **Its key** is in the devices base: the first `work.base {key}` wins.
  The identity's creator makes it (in its store's `work` namespace), or
  with the creator removed, the device with the lowest key; so a device
  that was away, and hasn't heard of the one made meanwhile, doesn't make
  another. A device that has been connected to another for a minute and
  still sees none makes one too (the maker may never come back). One that
  loses a race opens the winner (in `work:<key>`).
- **Writers** are the identity's devices. The creator writes from the
  start; any other device asks one that writes (`pai/work/Join` with its
  writer key, over the identity's own connection), which appends
  `writer.add`. A writer signs once it has written (`hello`), as in the
  devices base. When the identity removes a device, a writing device
  appends `writer.remove` for its writer.
- **The rules are the coordinator** (`work/state.ts`, a pure `apply`):
  when a message is posted or a job's result lands, they work out what
  runs next and post it as a **job**, one turn of one agent. So every
  replica agrees on what runs, and no device has to stay up to drive it.
  A job's id is a hash of the op that made it (its writer, its place in
  that writer's log, and which of the op's jobs it is), so reordering
  concurrent ops from different devices can't give it another's.
- **Members** are agents: `{host: device, agent}`, one a computer keeps,
  with the name mentions use.
- **A group** has members and messages. `msg.post` puts your message in
  the thread and posts a job for each member it @mentions (`@` and the
  name, any case, not inside a word or an address). An agent's reply
  becomes a message from it, and its own mentions post jobs one **hop**
  further, up to `MAX_HOPS` (3) per message of yours. A group job's text
  says who's in the group and holds the thread since that agent last
  spoke there (up to 20 KB). The agent answers in its own session, so its
  1:1 chat shows the turn too.
- **A workflow** is a list of steps: an `agent` step (a prompt, where
  `{{input}}` is the run's input), a `review` of an earlier step, or an
  `ask` for the person. `run.start` runs the first step; each step's job
  gets the previous step's work: its reply, the files it changed, and the
  diff when it's small. A review's reply ends with `APPROVED`, or else
  sends the reviewed step back with the review as notes, up to its
  `rounds`; past that the run fails. An `ask` step waits for
  `ask.answer`: yes goes on (with a note, if given, as the work to build
  on), no ends the run. A failed job fails its run; `run.cancel` and
  `job.cancel` stop them.
- **Running jobs:** the device that hosts a job's agent claims it
  (`job.claim`), runs the turn, and posts `job.done` (reply, changed
  files, diff) or `job.fail`. On a computer, `Worker`
  (`work/worker.ts`) sends the text to the agent through its host,
  waiting first if a turn of its own is running, and compares the
  folder's git diff before and after for what the turn changed;
  approvals in it reach the phone like any, but its end isn't pushed
  (its group or run shows it). A job claimed here that isn't running
  (the computer stopped mid-turn) fails rather than run twice. A job
  stopped elsewhere stops where it runs.
- **Notifications:** when a run waits on an `ask` step, the computers
  that see it append `run.told`; the first one applied pushes "<workflow>
  needs your OK", so the person hears once.
- **Bounds:** 64 groups, 64 workflows of up to 20 steps, 16 members, the
  last 1000 messages per group and 50 runs per workflow; a reply up to
  20 KB, a diff up to 100 KB (past that, only the file list).

## The command line

One folder per computer (`~/.pai`, `PAI_HOME`, or `--home`): `agent.key`,
`store/`, `identity.json` (the identity's keys and this device's name,
mode 600), `setup.json` (how the daemon hosts: the agents'
Claude Code config folder), `host/`, and while the daemon runs
`daemon.json` and `daemon-token`. `pai init` makes the identity or, with
`--device <code>`, joins one. At a terminal it first shows what it finds
(`cli/detect.ts`: `claude`, `codex` and `agy` on the PATH, Ollama, LM Studio and
other OpenAI-compatible servers at their usual ports, and well-known
coding agents pai has no driver for), asks for the name and
the Claude Code config folder, keeps them in `setup.json`, and then runs
the daemon: in the background, or in the same process. With no other
device yet, it ends with a pairing code from that daemon (waiting up to
30 s for the background one to start, and as long for its answers, or
else saying how to get one). `pai daemon` runs the `Pai` and its
`Host`, and serves the CLI on loopback (`cli/control.ts`: HTTP on 127.0.0.1, a bearer token, the Host
header checked and browsers refused) for `pai device invite | list |
remove`.

## The phone

The app (`apps/mobile`) runs pai in a Bare worklet (react-native-bare-kit):
`PhoneNode` (`packages/worklet/src/node.ts`) is one `Pai` with no service,
served to the app as newline-delimited JSON over the worklet's IPC
(`ipc.ts`): `init`, `status`, `join`, `hosts`, `host`, `work`,
`messages`, `change` (the work ops the app makes), `leave`, `wipe`.
Its keys (the device's key pair, the identity's key and secret) live in the
OS's key store, handed over at start; its store lives in the app's
storage. The worklet is suspended with the app, and the swarm winds down
and comes back with it.

- **Notifications** (`apps/mobile/src/notifications.ts`): permission is
  asked once, the first time it matters (making an agent, or sending one a
  message), with a line on why first; the token goes to each computer as
  it's found; a tap opens the agent's chat; opening a chat clears its
  notifications.

## Source layout

```
packages/core/src/
  node.ts               Pai: a device of an identity (connections, admission, services, pairing codes)
  identity.ts           making and joining an identity
  pairing.ts            pairing codes: making one, and both sides of using it
  devices/              the identity's Autobase: its devices and signers
  protocol/             the pai/v1 channel, JSON-RPC envelopes, the RPC endpoint
  host/host.ts          the agents a computer hosts: chats, events, approvals, diffs, pushes
  host/turn.ts          what a turn's driver gets and gives back
  host/claude.ts        a Claude Code turn (claude -p)
  host/codex.ts         a Codex turn (codex app-server)
  host/antigravity.ts   an Antigravity turn (agy acp)
  host/antigravity-gate.ts  the hook its tool calls go through
  host/local.ts         a local model's turn (an OpenAI-compatible API)
  host/push.ts          notifications through Expo Push
  host/approver.ts      the MCP server Claude Code and Antigravity agents ask: approvals and pai's tools
  host/pai-tools.ts     pai's own tools: ask_user, propose_plan, suggest_next
  host/methods.ts       the host's method names
  work/                 the work base: groups, workflows and jobs (state.ts), and the worker that runs a computer's jobs
  util/                 Autobase replicas, files, the storage lock, process groups
apps/cli/src/
  bin.ts                the pai command
  cli/                  its commands, its folder (config.ts), its control server (control.ts)
packages/worklet/       pai's core for Bare (the phone): PhoneNode, its IPC, Node built-ins mapped to Bare's
apps/mobile/            the phone app (Expo)
packages/config/        the shared tsconfig
```

## Limits

One session per agent, shared by its 1:1 chat and its groups and
workflows; a workflow is a chain (no branches or parallel steps); a Codex or Antigravity
agent's cost isn't known; Antigravity runs with the person's own settings
and hooks; a local agent has no tools; a computer must be on and running
`pai daemon` for its agents to run.
