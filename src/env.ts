/** Imported first by every entry point, so the settings hold before any other module loads. */
process.env.DO_NOT_TRACK = "1";
process.env.OMEGA_TELEMETRY = "0";
delete process.env.ANTHROPIC_API_KEY;
