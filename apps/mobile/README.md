# pai on the phone

Where you run your agents: Claude Code and Codex agents and local models
on your computers, and cloud agents in Anthropic's cloud, each a chat
where you see every tool call, answer what it asks permission for, and
read what it changed. The phone is another device of your identity
(`pai device invite`, then the code in the app), so it acts as you, with
no server in between.

pai's core runs on the phone in a [Bare](https://github.com/holepunchto/bare)
worklet (react-native-bare-kit), the way Holepunch's own apps run
Hyperswarm and Autobase on mobile. The app (Expo, React Native) talks to
it over the worklet's IPC.

| Folder | What it is |
| --- | --- |
| `packages/worklet` | pai's core for Bare (`@pai/worklet`). `src/node.ts` is the phone's pai (`PhoneNode`: join, find your computers, call their hosts, leave); `src/ipc.ts` serves it as newline-delimited JSON; `src/worklet.ts` is the entry. `scripts/build.mjs` bundles pai's source with its few Node built-ins mapped to Bare's (`node:crypto` to `src/shims/crypto.ts`, on sodium; `node:fs/promises` to bare-fs, with `src/shims/fs-promises.ts` making exclusive writes exclusive) and every package left external, so Bare resolves each package's own Bare build. |
| `apps/mobile` | The Expo app (`@pai/mobile`): `src/worklet.ts` starts the worklet and calls it; `src/hosts.ts` reaches your hosts through it, `src/cloud.ts` drives Claude Managed Agents, and `src/chat.ts` folds either one's events into one chat; `src/notifications.ts` gets this phone's push token to your computers and opens a tapped notification's chat; `src/App.tsx`, `Agents.tsx`, `Chat.tsx`, `Join.tsx`, `Device.tsx` are the screens. `scripts/pack-worklet.mjs` packs the worklet per platform with bare-pack; `scripts/link-addons.mjs` builds its native addons into react-native-bare-kit. |

## Using it

1. On a computer that runs your pai daemon: `pai device invite`.
2. In the app: a name for the phone, then Scan the QR it shows (that joins
   at once), or paste or type the code and Join. The daemon has to be
   running while the phone joins (it hands the phone your identity).
3. **Agents** lists your agents. A computer running `pai daemon`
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
4. **Notifications:** the app asks once, the first time it matters
   (making an agent, or sending one a message). Then a computer tells you
   when an agent needs your yes or is done and you haven't seen it in its
   chat, through Expo Push; tapping it opens the chat. It names the agent,
   the computer and the tool, never what it said or wants to run, and only
   your own devices get this phone's push token.
5. **Cloud agents** run on Claude Managed Agents: Anthropic runs the agent
   and a container for its tools, billed to your API key (tokens, plus the
   time a session runs). Add the key in Agents → Cloud settings (and a
   GitHub token for an agent that works on a repo, mounted at
   `/workspace/repo`). The phone calls the API itself; the key stays in the
   OS's key store. Ask me holds every tool call but reading for your yes
   (`always_ask`), Edits are fine lets the server run what's safe and hold
   the rest (`auto`), Read only can only read. The app keeps each agent's
   current session; New chat starts another.
6. **This phone:** which device it is, your other devices, the lock, and
   leaving.

The app acts as you, so:

- **Keys** (this phone's device key pair, your identity's key and secret)
  live in the OS's key store (Keychain, Keystore), readable only while the
  phone is unlocked and never backed up; pai's worklet gets them at start,
  and writes no key files. The identity's list of devices stays in the
  app's own storage, as the OS protects it.
- **Lock**: opening the app, and coming back after a minute, asks for the
  phone's unlock (fingerprint, face, or PIN). A phone with no screen lock
  can't, and This phone says so.
- **Leaving** removes this phone from your identity, once another of your
  devices has the removal (so one has to be running), then deletes its
  keys and data. If none is reachable, "Wipe this phone anyway" deletes
  them here; then remove it from a computer with `pai device remove`.

The phone runs pai only while the app is open. In the background,
react-native-bare-kit suspends the worklet; past a short grace period pai's
swarm winds down too (suspendify keeps quick switches from racing), and
on return it finds its devices again, which can take up to a minute: the
header says "connecting…" until it has. The agents keep working on your
computers meanwhile, and notifications reach you while the app is closed.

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
joined to an identity over IPC as the app does, driving a computer's
agents.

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

## Push notifications

The computers push through Expo Push (packages/core/src/host/push.ts), to
the token `src/notifications.ts` gets. A token needs credentials outside
this repo:

- **The EAS project:** `eas init` puts its id in app.json (`extra.eas.projectId`).
- **iOS:** an APNs key, via `eas credentials -p ios` → Push Notifications.
- **Android:** `google-services.json` from a Firebase project, placed here
  (`app.config.js` wires it in only when it exists), plus the FCM V1
  service account key, via `eas credentials -p android` → FCM V1.

Without them the app builds and works; `getExpoPushTokenAsync` fails
quietly, and that phone gets no notifications.

`pnpm e2e:agents` runs the app on an attached device or emulator against a
daemon on this computer: it joins, makes a Claude Code agent (a stand-in
that asks for permission the way the real one does), says no to a
permission request, and reads the agent's changes.
