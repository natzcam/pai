const { getDefaultConfig } = require('expo/metro-config')

const config = getDefaultConfig(__dirname)

// The Anthropic SDK's modules import each other in a cycle. In its ESM build,
// Babel hoists the re-export getters above the imports, so a getter can exist
// before the binding it reads. React Refresh reads every export of a module as
// soon as it loads, which calls such a getter mid-cycle and crashes the dev
// build. The SDK's CommonJS build defines each getter after its require, so
// Metro resolves every SDK import, the root and its subpaths, as a require.
const SDK = '@anthropic-ai/sdk'
config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (moduleName === SDK || moduleName.startsWith(`${SDK}/`)) {
    return context.resolveRequest({ ...context, isESMImport: false }, moduleName, platform)
  }
  return context.resolveRequest(context, moduleName, platform)
}

module.exports = config
