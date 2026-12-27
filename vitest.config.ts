import { defineConfig } from 'vitest/config'

// Global NODE_ENV must be pinned to test: react's entry (index.js) branches on
// it, and the production build does not export act — RTL then crashes right in
// render() ("React.act is not a function"). Vitest only fills in test when
// NODE_ENV is **unset**, so on machines / CI images that walk in with a global
// production this assignment is the only thing that stops it (and it must take
// effect before any test module loads).
process.env.NODE_ENV = 'test'

// Test environment split by the surface under test — one global jsdom for the
// whole suite was once the root cause of an all-red run:
// - node environment: logic tests for service/ and shared/, plus the contract
//   tests that spawn a real HTTP service in a child process. They (with the
//   transitively imported host src/core chain) import many node builtins
//   (node:os / node:fs / node:crypto / node:child_process); under jsdom, vite
//   browserifies those modules into empty shells and the named exports
//   (tmpdir / randomUUID / …) come out undefined.
// - jsdom environment: panel/status DOM tests (*.test.tsx), which need the
//   act-environment flag, RTL cleanup, and jsdom's missing layout /
//   ResizeObserver shims from setup.ts — none of which exist in plain node
//   (no Element/document), so the environments cannot be shared.
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'dom',
          environment: 'jsdom',
          include: ['src/**/*.test.tsx'],
          setupFiles: ['src/test/setup.ts'],
          globals: false,
          css: false,
        },
      },
      {
        test: {
          name: 'node',
          environment: 'node',
          include: ['src/**/*.test.ts'],
          globals: false,
          css: false,
        },
      },
    ],
  },
})
