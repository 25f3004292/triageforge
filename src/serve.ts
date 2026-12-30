// Process entry point (`npm start` = node src/serve.ts; Docker runs the
// compiled dist/serve.js): loads the config, picks the provider (Gemini when a
// key is set, otherwise setup mode: the page explains how to set a key and
// POST /api/triage answers 503), starts the HTTP server and shuts down cleanly
// on SIGTERM/SIGINT.
// Reads no env vars directly; config.ts does that. The key is never printed.
import { loadConfig } from './config.ts';
import { createServer } from './server.ts';
import { selectProvider } from './models/select.ts';
import {
  GeminiTriageModel,
  SETUP_MESSAGE,
  createGeminiTriageModelForKey,
  liveResilienceTimeoutMs,
} from './models/geminiTriageModel.ts';

const config = loadConfig();
const selection = selectProvider(config, { baseUrl: config.geminiBaseUrl });
// Daily limits are passed in both modes so /health reports them in setup mode too.
const limits = { perVisitor: config.runsPerVisitorPerDay, total: config.runsPerDay };
// In both modes a visitor may send their own Gemini key for one run; its model lives only for that request.
const sharedOptions = {
  limits,
  trustProxy: config.trustProxy,
  maxBodyBytes: config.maxBodyBytes,
  timeoutMs: liveResilienceTimeoutMs(config),
  maxRunTokens: config.maxRunTokens,
  modelForKey: (apiKey: string) => createGeminiTriageModelForKey(config, apiKey, { baseUrl: config.geminiBaseUrl }),
};
const server = selection.mode === 'live'
  ? createServer({
      model: new GeminiTriageModel(selection.provider),
      modelId: config.model,
      ...sharedOptions,
    })
  : createServer(sharedOptions);
const limitText = (n: number): string => (n === 0 ? 'no limit' : String(n));
const limitsLog =
  `daily limits: ${limitText(limits.perVisitor)} per visitor, ${limitText(limits.total)} in total` +
  `${config.trustProxy > 0 ? `, visitor id from X-Forwarded-For (${config.trustProxy} proxy hop${config.trustProxy === 1 ? '' : 's'})` : ''}`;

server.listen(config.port, config.host, () => {
  // The bound address, so PORT=0 reports the real port.
  const addr = server.address();
  const port = addr !== null && typeof addr === 'object' ? addr.port : config.port;
  const where = `http://${config.host}:${port}`;
  if (selection.mode === 'live') {
    console.log(
      `TriageForge listening on ${where} (live mode, Gemini model ${config.model}, second choice: ${config.fallbackModel}${config.geminiBaseUrl ? `, Gemini base URL ${config.geminiBaseUrl}` : ''}; ${limitsLog})`,
    );
  } else {
    console.log(`TriageForge listening on ${where} (setup mode: ${selection.reason}; ${limitsLog}; visitors can enter their own Gemini key on the page)`);
    console.log(SETUP_MESSAGE);
  }
});

function shutdown(signal: string): void {
  console.log(`${signal} received, closing server`);
  server.close(() => process.exit(0));
  server.closeAllConnections();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
