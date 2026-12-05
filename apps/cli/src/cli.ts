import { fileURLToPath } from 'node:url';
import { SuperWikiError } from '@superwiki/core';
import { usesJsonOutput } from './command.js';
const args = process.argv.slice(2);
const jsonOutput = usesJsonOutput(args);
// A CLI consumer can parse the entire error stream as one JSON document.
if (jsonOutput) process.removeAllListeners('warning');
process.env.SUPERWIKI_ASSETS_DIR ??= fileURLToPath(new URL('./assets/', import.meta.url));
process.env.SUPERWIKI_CURATOR_ENTRY ??= fileURLToPath(new URL('./curator.js', import.meta.url));
try {
  const { main } = await import('./main.js');
  await main(args, jsonOutput);
} catch (cause) {
  const error = cause instanceof Error ? cause.message : String(cause);
  const code = cause instanceof SuperWikiError ? cause.code : 'COMMAND_FAILED';
  console.error(jsonOutput ? JSON.stringify({ error, code }) : `SuperWiki · ${error}`);
  process.exitCode = 1;
}
