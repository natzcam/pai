# Releasing the phone app for testing

How a build of the app gets to testers: Google Play's **internal testing**
track and Apple's **TestFlight**. Going on to production (a Play promotion,
an App Store review) is a separate, manual step that nothing here takes.

Every build is a binary built on EAS. The app has no over-the-air updates
(no `expo-updates`), so what a tester or an App Store reviewer runs is
exactly the binary that was built.

## 1. Prepare the commit

1. `pnpm typecheck && pnpm test` at the root. CI runs the same, plus the
   Android build.
2. Bump `version` in `apps/mobile/app.json` (semver). Nothing else: EAS
   numbers the builds itself (Android's versionCode, iOS's buildNumber)
   from its own counter (`appVersionSource: "remote"`, `autoIncrement` in
   `eas.json`). Commit as `Bump to <version>`.
3. Review the changes since the last tag: `/code-review high` on
   `git diff <last tag>..HEAD`.

## 2. Tag it

A `v*` tag means "this commit is what testers get":

```bash
git tag -a v<version> -m "pai <version>"
git push origin <branch> v<version>
```

While no build has reached a store, a tag can be deleted and made again on
a fixed commit. Once one has, a fix is a new version and a new tag.

## 3. Check it

On exactly the tagged commit:

1. **CI green.**
2. **The agents end to end** on an Android emulator or a phone over USB
   (`apps/mobile/README.md`): `pnpm --filter @pai/mobile android:release`,
   then `pnpm --filter @pai/mobile e2e:agents`.

## 4. Build and submit

From `apps/mobile`:

```bash
pnpm release:check          # the one-time setup below, as far as it can see
pnpm deploy:android         # .eas/workflows/production-android.yml: Play's internal testing track
pnpm deploy:ios             # .eas/workflows/production-ios.yml: TestFlight
```

Each builds the `production` profile on EAS and submits it; `eas workflow:runs`
lists them, and the Expo dashboard shows their logs. If one fails, fix it and
run it again: there's no local fallback for a store build.

Then check the iOS build carries the worklet's native addons, since no iOS
Simulator runs off a Mac:

```bash
pnpm check:ipa <iOS build id>
```

If it fails, expire that build in TestFlight before anyone installs it.

## 5. Test

- **Android:** Play Console → Test and release → Testing → Internal
  testing. Add testers (an email list, up to 100) once; each opts in through
  the track's link, then installs from the Play Store. A new build reaches
  them within minutes of its submission.
- **iPhone:** App Store Connect → TestFlight. A build shows up after
  Apple's processing (minutes to an hour). Internal testers (members of the
  App Store Connect team, up to 100) get it at once; external testers need
  the build to pass Beta App Review first.

On each: pair the phone with a computer running `pai daemon` (`pai device
invite`), make an agent, chat, allow and deny a permission request, read
its changes, and check a notification arrives with the app closed. Check
over mobile data as well as Wi-Fi: the emulator suite never leaves the
computer, and a phone on another network is the real test of the
connection.

## Beyond testing

Promoting to production is manual: a staged rollout in Play Console, and a
submission for review in App Store Connect with phased release.

- **What the reviewer launches must be the submitted binary.** Keep it
  that way: no over-the-air updates, and no remote switch that changes
  what the app shows while it's in review.
- **App Review notes** on every submission: how to test it (pai needs a
  computer running `pai daemon`, so give the reviewer a way: a demo video,
  and a computer of yours they can pair with, or exactly what to install),
  and what the app connects to (your own computers, peer to peer; Expo
  Push; Anthropic's API on the user's own key for cloud agents).
- **Privacy forms:** Play's Data safety form and App Store Connect's privacy
  labels, from what leaves the phone (the push token to your own
  computers, the Anthropic API key to Anthropic).

## One-time setup

`pnpm release:check` checks what it can of this.

- **The app id.** `dev.pai.mobile` (`app.json`'s `android.package` and
  `ios.bundleIdentifier`) is what the stores will know the app by forever.
  Change it, if at all, before anything below.
- **EAS:** `eas login`, then `eas init` in `apps/mobile`, which makes the
  EAS project and writes `extra.eas.projectId` and `owner` into `app.json`.
- **Android signing:** the first `eas build -p android --profile
  production`, at a terminal, makes the upload keystore and keeps it in EAS
  (`eas credentials -p android` to see or download it; back it up).
- **Play Console:** make the app (its id is the package name), fill in
  what Play asks before a test release (privacy policy, Data safety,
  content rating, target audience), and **upload the first bundle by hand**
  to Internal testing: Google takes an app's first bundle only through its
  own UI. Download it from that first EAS build.
- **Play submits:** a Google Cloud service account with Play Console's
  "Release apps to testing tracks" permission on this app (not "Release to
  production", so promotion stays by hand). Store its JSON key in EAS:
  `eas credentials -p android` → Google Service Account. The workflow runs
  on EAS's servers, so the key must live there, not in a file here.
- **iOS signing and the App Store Connect app:** an Apple Developer
  account; the first `eas build -p ios --profile production`, at a
  terminal, makes the distribution certificate and provisioning profile.
  Then a first `eas submit -p ios` at a terminal makes the App Store
  Connect app and prints its id: put it in `eas.json` as
  `submit.production.ios.ascAppId`.
- **iOS submits without a login:** an App Store Connect API key in EAS
  (`eas credentials -p ios` → App Store Connect API key).
- **Push** (optional: without it the app works, with no notifications):
  an APNs key (`eas credentials -p ios` → Push Notifications), and for
  Android a Firebase project's `google-services.json` in `apps/mobile`
  plus its FCM V1 service account key (`eas credentials -p android` →
  FCM V1). See `apps/mobile/README.md`.
