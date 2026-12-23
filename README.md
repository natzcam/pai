# pai

Your coding agents, from your phone: peer to peer, no servers in between

pai puts agent work on your phone. Install pai on a computer, and from the
app you start agents there: Claude Code, Codex or Antigravity in a folder
you pick, or a local model (Ollama, LM Studio). Chat with them, watch each tool call, say
yes or no to what they ask permission for, and read what they changed.
When one needs you while the app is closed, your phone gets a
notification.

The vendors' own apps drive their own agent. pai drives all of yours in one
place, on your own machines: Claude Code, Codex, Antigravity and local
models, each with its own login, side by side. Phone and computer reach each other directly
over [Holepunch](https://holepunch.to/), even behind home routers, as
devices of one identity: yours. Nothing of pai's sits in between.

pai is open source under the [Apache-2.0](LICENSE) license: the app, the
daemon and everything between them are in this repository, so you can read
exactly what runs on your phone and your computers, and build it yourself.

```sh
pai init                        # on your computer, once: sets it up, runs it, and shows a code for the app's Join
pai device invite               # another code, for another phone or computer
pai status                      # how it's doing
```

```mermaid
flowchart LR
  phone["Phone<br/>the pai app"]
  laptop["Laptop<br/>pai daemon: Claude Code, Codex, Antigravity"]
  desk["Desktop<br/>pai daemon: Ollama"]
  expo["Expo Push"]

  phone <-->|"Holepunch, your identity"| laptop
  phone <-->|"Holepunch, your identity"| desk
  laptop -.->|"needs your yes"| expo -.-> phone
```

## Install

Needs Node.js 22.13 or later and [pnpm](https://pnpm.io) 11. pai isn't on
npm yet, so build it from source:

```sh
git clone https://github.com/natzcam/pai && cd pai
pnpm install && pnpm build
(cd apps/cli && pnpm add --global "link:$PWD")   # puts `pai` on your PATH
```

`pnpm add --global` needs pnpm's global bin folder on your PATH (`pnpm setup`
does that once). Install the agents you want on the computer too: [Claude
Code](https://docs.claude.com/en/docs/claude-code), [Codex](https://github.com/openai/codex),
[Antigravity](https://antigravity.google/docs/cli) (`agy`, 1.5.30 or later),
[Ollama](https://ollama.com) or [LM Studio](https://lmstudio.ai). Each uses
its own login.

The phone app is in [`apps/mobile/`](apps/mobile/README.md).

## Using it

1. **On your computer:** `pai init` makes your identity, with this computer
   as its first device (in `~/.pai`, or `PAI_HOME`; keep it private). It
   shows the agents it finds here (Claude Code, Codex, Antigravity, Ollama,
   LM Studio, other OpenAI-compatible servers, and agents pai can't drive yet, like
   Gemini CLI), asks, with Claude Code, for a config folder of the agents'
   own, and starts the daemon: in the
   background if you say so (a systemd user service on Linux, a launchd
   agent on macOS), so it runs without a terminal and starts again after a
   crash and when you log in, or else in the terminal. With no other
   device yet, it ends with a pairing code and its QR for the app (step 3).
2. **Keep it running:** the agents run here, each in a folder you pick
   from the phone. `pai status` says whether it's running, with its
   agents, devices and network (and if this computer's network makes it
   hard to reach). Run `pai init` again to change how it runs. In a
   terminal, `pai daemon` runs it with the same setup.
3. **Add your phone:** in the app, Join with the code `pai init` showed:
   Scan the QR, or paste or type the code (like `7KQ2-9XHM-…`, one use,
   good for a day). For another phone, or if it showed none or that code is used or lapsed,
   `pai device invite` prints a new one and, at a terminal, its QR. Another
   computer joins the same way, with `pai init --device <code>`.
4. **In the app:** Agents lists each of your computers that's running, with
   its agents. New agent makes one: where it runs, what runs it, its folder
   (or, for a local model, the model), and what it may do on its own:

   | Mode | Claude Code | Codex | Antigravity |
   | --- | --- | --- | --- |
   | Ask me | anything that needs permission waits for you | untrusted, read-only sandbox | edits, and commands that do more than read, wait for you |
   | Edits are fine | edits in its folder go ahead; the rest asks | untrusted, workspace-write sandbox | edits in its folder go ahead; the rest asks |
   | Read only | only Read, Grep, Glob; never asks | never asks, read-only sandbox | only reads files and runs commands that just read (`ls`, `grep`, `git diff`), in its folder; never asks |

   A local model only talks (no tools), so it never asks.

5. **The chat** streams the reply and each tool call (tap one for its input
   and result). A permission request is a card with Allow, Deny and "Always
   allow <tool> for this agent". Stop ends the turn, New chat starts fresh,
   and Changes shows git's diff of its folder.
7. **Groups:** a group chat with several of your agents, on any of your
   computers. @mention an agent to ask it; it answers in
   the thread, and can @mention another to hand the work on.
8. **Workflows:** your agents in a chain. Each step is an agent with a
   prompt, a review that sends an earlier step back until it approves, or
   a question for you. Each step gets the step before's reply and what it
   changed, and runs on the computer that hosts its agent, so a run goes
   on with the app closed.
6. **Notifications:** the app asks once, the first time it matters. Then
   when an agent needs your yes or is done and you haven't seen it in its
   chat, its computer sends a notification through Expo Push. It names the
   agent, the computer and the tool, never what it said or the command;
   tapping it opens the chat.

### Commands

```
pai init [--name <n>]               a new identity, this computer its first device;
                                    at a terminal, set up hosting and start the daemon,
                                    in the background or here (again: set up again)
pai init --device <code>            this computer joins your identity instead
pai status [--json]                 is it running here, and how
pai daemon                          host agents for your phone, in this terminal
           [--claude-config <dir>]  the agents' own Claude Code config folder
                                    (default: init's setup)
pai service status|restart|uninstall
                                    pai in the background, as init set it up
pai device invite [--hours <h>]     a one-use code (and its QR) for the app's Join
pai device list [--json]            your devices, and which are connected
pai device remove <device>          take a lost phone or an old computer out
pai id                              your identity and this device
```

`--claude-config` gives the agents a Claude Code config folder of their own,
so they don't run your hooks, settings and CLAUDE.md (log in to it once:
`CLAUDE_CONFIG_DIR=<dir> claude`). The agents get only what their login,
network and locale need of the daemon's environment.

## Security

- **Your identity** is a secret only your devices hold. Devices find each
  other on a topic derived from it, prove it on every connection, and are
  let in only once your identity's list of devices names them. A phone
  joins only with a one-use code from a running device. Removing a device
  cuts it off as your other devices hear.
- **On the phone**, the keys live in the OS's key store (readable only
  while it's unlocked, never backed up), and opening the app asks for the
  phone's unlock.
- **On the computer**, an agent works in the folder you picked for it
  (any folder you can open there: your devices are you), and asks before
  anything its mode doesn't allow.
- **Notifications** go through Expo and Apple or Google in plaintext, so
  they carry only the agent's name, the computer's name and a tool's name.
  Only your own devices ever get the phone's push token.

## Development

A pnpm workspace, run with [Turborepo](https://turborepo.com):

| Package | What it is |
| --- | --- |
| `apps/cli` | `pai`: the `pai` command, with the daemon |
| `packages/core` | `@pai/core`: the device core and the host |
| `packages/worklet` | `@pai/worklet`: pai's core for Bare, for the phone |
| `apps/mobile` | `@pai/mobile`: the phone app (Expo) |
| `packages/config` | `@pai/config`: the shared tsconfig |

```sh
pnpm install
pnpm typecheck
pnpm test        # every package's tests; the core's and the CLI's run on a local HyperDHT testnet
pnpm build       # the core into packages/core/dist/, the CLI (core bundled in) into apps/cli/dist/
```

How it works is in [DESIGN.md](DESIGN.md); what may come next, in
[IDEAS.md](IDEAS.md). The phone app's own build is in
[apps/mobile/README.md](apps/mobile/README.md). CI
(`.github/workflows/ci.yml`) runs all the tests, and builds the Android app.

## Contributing

Issues and pull requests are welcome at
[github.com/natzcam/pai](https://github.com/natzcam/pai). For anything
bigger than a fix, open an issue first so we can agree on the shape.
Before a pull request, run `pnpm typecheck` and `pnpm test`; CI runs the
same. Keep docs and comments about how things work now.

Found a security problem? Please don't open a public issue: report it
privately through the repository's
[security advisories](https://github.com/natzcam/pai/security/advisories/new).

## License

Apache-2.0. See [LICENSE](./LICENSE). Contributions are under the same
license.
