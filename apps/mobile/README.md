# pai on the phone

Where you run your agents: Claude Code and Codex agents and local models
on your computers, and cloud agents in Anthropic's cloud, each a chat
where you see every tool call, answer what it asks permission for, read
what it changed, and have it write workflows for your groups. It also does
your part in groups: questions agents ask on jobs, jobs held for a person,
proposals to approve, the boards and workflows. The phone is another
device of your identity (`pai device invite`, then the code in the app),
so it acts as you, with no server in between.

pai's core runs on the phone in a [Bare](https://github.com/holepunchto/bare)
worklet (react-native-bare-kit), the way Holepunch's own apps run
Hyperswarm and Autobase on mobile. The app (Expo, React Native) talks to
it over the worklet's IPC.

| Folder | What it is |
| --- | --- |
| `packages/worklet` | pai's core for Bare (`@pai/worklet`). `src/node.ts` is the phone's pai (`PhoneNode`: join, inbox, take, done or fail, answer, approve, workflows); `src/ipc.ts` serves it as newline-delimited JSON; `src/worklet.ts` is the entry. `scripts/build.mjs` bundles pai's source with its few Node built-ins mapped to Bare's (`node:crypto` to `src/shims/crypto.ts`, on sodium; `node:fs/promises` to bare-fs, with `src/shims/fs-promises.ts` making exclusive writes exclusive) and every package left external, so Bare resolves each package's own Bare build. |
| `apps/mobile` | The Expo app (`@pai/mobile`): `src/worklet.ts` starts the worklet and calls it; `src/hosts.ts` reaches your hosts through it, `src/cloud.ts` drives Claude Managed Agents, and `src/chat.ts` folds either one's events into one chat; `src/App.tsx`, `Agents.tsx`, `Chat.tsx`, `FlowDraft.tsx` (a workflow an agent wrote), `Join.tsx`, `Inbox.tsx`, `Board.tsx` are the screens. `scripts/pack-worklet.mjs` packs the worklet per platform with bare-pack; `scripts/link-addons.mjs` builds its native addons into react-native-bare-kit. |

## Using it

1. On a computer that runs your pai daemon: `pai device invite`.
2. In the app: a name for the phone, the code, Join. The daemon has to be
   running while the phone joins (it hands the phone your identity), and
   then your groups, including ones you join later.
3. **Agents** lists your agents. A computer running `pai daemon --host`
   (with `--root <dir>` for each folder its agents may use) shows up there
   with its agents; New agent makes one on it. Claude Code or Codex works
   in a folder you pick, with a model, instructions and what it may do on
   its own (ask me, edits are fine, read only); a local model is one the
   computer's Ollama or LM Studio serves (the app lists them), which only
   talks. Its chat streams the reply and each tool call (tap one for its
   input and result); a permission request is a card with Allow, Deny and
   "Always allow <tool> for this agent". Stop ends the turn, New chat
   starts a fresh session, and Changes shows git's diff of its folder, per
   file. The agents keep working on the computer while the app is closed.
4. **Notifications** (under each computer's agents): the computer tells
   you when an agent needs your yes or is done and the app isn't showing
   its chat, through [ntfy](https://ntfy.sh). Turn them on, install the
   ntfy app, and subscribe to the topic shown (Copy). A notification names
   the agent and what happened, never what it said or wants to run; the
   topic is long and random, since anyone who knows a topic on ntfy.sh can
   read it, or use your own ntfy server.
5. **Workflows from a chat:** in a computer agent's chat, Workflow picks
   the group (tap again for the next, then off); describe what it should
   do. The agent gets pai's format and the group's members, pai checks
   what it writes and sends the problems back to fix, and the chat shows
   its steps as a graph by stage. Give it input and Start: it runs in that
   group as you, and its steps for you come to the Inbox.
6. **Cloud agents** run on Claude Managed Agents: Anthropic runs the agent
   and a container for its tools, billed to your API key (tokens, plus the
   time a session runs). Add the key in Agents → Cloud settings (and a
   GitHub token for an agent that works on a repo, mounted at
   `/workspace/repo`). The phone calls the API itself; the key stays in the
   OS's key store. Ask me holds every tool call but reading for your yes
   (`always_ask`), Edits are fine lets the server run what's safe and hold
   the rest (`auto`), Read only can only read. The app keeps each agent's
   current session; New chat starts another.
7. The Inbox tab shows what waits on you. Jobs for a role you have (say
   `approver`, from `pai group role`) or for your identity show up as open:
   take one, then Done with a result, Fail with why, or Give back. A
   workflow's approval step is such a job: the app reads which branches
   test its answer and offers them as buttons ("approved → publish",
   "Reject → rejected"), with a text box for anything else. A review step
   that repeats until it's approved shows where the other answers go
   ("Send → draft again").
8. Jobs: every group's board, and posting a job for a role or a member, in
   the group you pick (or cancel one of yours). Workflows: their steps,
   cancel one of yours, or run one again on new input. With more than one
   group, each item names its group.
9. Device: which device of whom this is, its groups, the lock, and leaving.

The app acts as you, so:

- **Keys** (this phone's device key pair, your identity's key and secret,
  and each group's keys) live in the OS's key store (Keychain, Keystore),
  readable only while the phone is unlocked and never backed up; pai's
  worklet gets them at start, hands the app the new set when a group is
  added, and writes no key files. The groups' data (their logs, which hold
  what the groups do) stays in the app's own storage, as the OS protects
  it.
- **Lock**: opening the app, and coming back after a minute, asks for the
  phone's unlock (fingerprint, face, or PIN). A phone with no screen lock
  can't, and the Device tab says so.
- **Leaving** removes this phone from your identity, once another of your
  devices has the removal (so one has to be running), then deletes its
  keys and data. If none is reachable, "Wipe this phone anyway" deletes
  them here; then remove it from a computer with `pai device remove`.

The phone runs pai only while the app is open. In the background,
react-native-bare-kit suspends the worklet; past a short grace period pai's
swarm winds down too (suspendify keeps quick switches from racing), and
on return it finds its devices again, which can take up to a minute: the
header says "connecting…" until it has. A job it holds keeps its lease
while the app runs, and goes back to the board if the lease lapses.

Android builds are 64-bit only (arm64, and x86_64 for emulators): some
of the worklet's native addons have no 32-bit build.

## Building

```sh
pnpm install                                # at the repo root
pnpm --filter @pai/worklet test             # the shim, PhoneNode, and the worklet under Bare
pnpm --filter @pai/mobile android:release   # packs the worklet, links and checks addons, builds, installs
```

`pnpm android` (in `apps/mobile`) is a debug build against Metro. Android
needs the SDK and NDK; iOS (`pnpm ios`) needs Xcode. The worklet's tests
(also in `pnpm test` at the root): the crypto shim against Node's, PhoneNode
against a DHT testnet, and the built worklet under bare-sidecar's Bare,
joined to a group over IPC as the app does.

## Releasing the app

The app builds with [EAS](https://docs.expo.dev/build/introduction/)
(`eas.json`): `eas build --platform android --profile preview` for an APK
to share, `--profile production` for the Play Store's app bundle (and the
same for `ios`, with an Apple developer account). EAS installs the workspace and
its post-install hook packs the worklet; on iOS the Podfile links the
addons (`app.config.js`). Before the first store release:

- Pick the real app id: `dev.pai.mobile` (app.json's `android.package`
  and `ios.bundleIdentifier`) is a placeholder, and can't change after.
- Let EAS make and keep the signing keys (`eas credentials`), or bring
  your own.
- The icons (`assets/`) are made by `python3 scripts/make-icons.py`.
- Bump `version` in app.json for each release.

`pnpm e2e:android` runs the app on an attached device or emulator
against a daemon on this computer: it joins, takes a workflow's approval
step and answers it with the step's button, and checks the workflow
moved on.

