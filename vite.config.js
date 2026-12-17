import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeStore, resolveDataDir } from './server/stateStore.js';
import { makeAiMiddleware } from './server/aiApi.js';
import { makeStateMiddleware } from './server/stateApi.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Dev-server plugin: on-disk JSON state persistence.
// Backs the app state with a file at <repoRoot>/data/state.json.
//
// API contract:
//   GET  /api/state -> 200 { ...savedState } if file exists, else 200 { "tasks": null };
//                      500 { error: "STATE_CORRUPT" } if it exists but is not valid JSON
//   PUT  /api/state -> body is JSON; written pretty-printed to data/state.json -> 200 { "ok": true }
//   POST /api/state -> same as PUT
//   On error -> 400 (bad JSON) / 500 (write failure) with { "ok": false, "error": "..." }
// Only intercepts /api/state; everything else falls through to next().
function stateApiPlugin() {
  // The /api/state + /api/assets handler lives in server/stateApi.js and the AI API
  // in server/aiApi.js; both are mounted on the dev AND preview servers (preview
  // serves the production build the phone installs and must still sync).
  // The data dir defaults to <root>/data; TIMELINE_DATA_DIR overrides it (testing).
  // Mount the AI API (/api/ai/*) and the state/assets API on a server. Both
  // share one store so every write goes through the same safety net.
  // TIMELINE_TZ (IANA name) pins the board's timezone when the server's zone
  // differs from the user's; TIMELINE_AI_TOKEN, if set, requires a bearer token.
  const mount = (server) => {
    const store = makeStore(resolveDataDir(server.config.root));
    server.middlewares.use(
      makeAiMiddleware({ store, tz: process.env.TIMELINE_TZ, token: process.env.TIMELINE_AI_TOKEN || '' }),
    );
    server.middlewares.use(makeStateMiddleware(store));
  };

  return {
    name: 'on-disk-state-api',
    configureServer(server) {
      mount(server);
    },
    // Mount the identical API on the preview server so the installed production
    // PWA syncs against the same data/state.json as the dev server does.
    configurePreviewServer(server) {
      mount(server);
    },
  };
}

// HTTPS for the dev server. A service worker (the PWA) only registers in a
// secure context, and http://<LAN-IP> is NOT secure — so to install the app on
// the phone we serve over TLS. The cert is an mkcert leaf for this Mac's LAN IP;
// since the phone already trusts the mkcert root CA, it's green with no warning.
// Falls back to plain HTTP when the certs aren't present (e.g. a fresh clone),
// so nothing breaks if you haven't run mkcert here.
function devHttps() {
  const dir = path.resolve(__dirname, 'certs');
  const key = path.join(dir, 'dev-key.pem');
  const cert = path.join(dir, 'dev-cert.pem');
  try {
    if (fs.existsSync(key) && fs.existsSync(cert)) {
      return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
    }
  } catch (e) {
    /* fall through to HTTP */
  }
  return undefined;
}

export default defineConfig({
  plugins: [react(), stateApiPlugin()],
  server: {
    port: 5173,
    open: false,
    // Listen on all network interfaces (not just localhost) so other devices on
    // the same Wi-Fi can open https://<this-machine's-LAN-IP>:5173.
    host: true,
    https: devHttps(),
  },
  preview: {
    port: 4173,
    host: true,
    https: devHttps(),
  },
});
