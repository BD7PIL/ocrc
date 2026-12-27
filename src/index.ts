/**
 * Library entry for the remote-instance capability.
 *
 * Re-exports the remote-instance core (`./remote-instance/index.js`): the
 * instance record store, ssh bridge, payload push, and bootstrap sequence.
 * Consumers: the panel extension's service bundles this file (esbuild inlines
 * it), and the CLI (src/cli/remote.ts) calls the same functions directly.
 */
export * from './remote-instance/index.js'
