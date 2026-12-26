// Builds the bundle analysis report with Vite DevTools (see `devtools` in vite.config.ts).
// `vite build` also calls `builder.runDevTools()` after building, which starts a DevTools server
// that never exits; building the app alone writes the report and lets the process finish.
process.env.ANALYZE = '1';

const { createBuilder } = await import('vite');

const builder = await createBuilder();
await builder.buildApp();
