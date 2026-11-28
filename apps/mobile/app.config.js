// app.json, plus what a static config can't say: Android's Firebase file
// when there is one, and that the iOS addons are
// linked from the Podfile itself, as CocoaPods reads it. react-native-bare-
// kit's podspecs pick up ios/addons/*.xcframework when `pod install` runs,
// and on EAS the post-install hook (eas-build-post-install) runs too late
// for that (lahar shipped an iOS build with no addons that way).
const fs = require('fs')
const path = require('path')
const { withPodfile } = require('expo/config-plugins')

// Firebase's config for Android push (FCM), which the computers'
// notifications need (src/notifications.ts). Only wired in when the file
// is there: a checkout without it still builds, and Android just never
// gets a push token.
const googleServicesFile = path.join(__dirname, 'google-services.json')

const MARKER = "# pai: link the worklet's iOS addons"

function withLinkedAddons (config) {
  return withPodfile(config, (podfile) => {
    if (podfile.modResults.contents.includes(MARKER)) return podfile
    podfile.modResults.contents = `${MARKER} (app.config.js)\nsystem("node", File.join(__dir__, "..", "scripts", "link-addons.mjs"), "--platform", "ios") or raise "link-addons.mjs failed"\n\n` + podfile.modResults.contents
    return podfile
  })
}

module.exports = ({ config }) => {
  if (fs.existsSync(googleServicesFile)) config = { ...config, android: { ...config.android, googleServicesFile: './google-services.json' } }
  return withLinkedAddons(config)
}
