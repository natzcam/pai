import { defineConfig } from 'tsup'

// One file to run: the core (@pai/core) is bundled in, so the published
// package needs only its third-party dependencies, which stay external.
export default defineConfig({
  entry: ['src/bin.ts'],
  format: ['esm'],
  target: 'node22',
  sourcemap: true,
  clean: true,
  noExternal: ['@pai/core']
})
