process.env.FIXTURE_HEIGHT ??= '720';
process.env.SOAK_SECONDS ??= '180';
process.env.TEN_PLAYERS = '1';
await import('./viewer-e2e.mjs');
