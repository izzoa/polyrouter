import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { HMAC, createBatchHarness } from './batch/harness';
import { bridgeTenant } from './bridge/support';
import { liveJob } from './bridge/delivery-support';

/**
 * Production single-port topology (app-bootstrap): boots the real compiled
 * server (`node dist/main.js`) in production and probes it over HTTP.
 * Requires a prior `npm run build` (frontend dist + control-plane dist).
 *
 * CI-hardened after the first GitHub run hung two ways:
 *  - The app defaults NODE_ENV=development; only `cross-env NODE_ENV=production`
 *    (the `npm start` script) forces production, and SPA serving is gated on it.
 *    We invoke `cross-env` DIRECTLY — not `npm start` — so the process tree is
 *    just cross-env → node, with no npm/sh wrapper that swallows SIGTERM (which
 *    leaked the server, held jest open, and starved the next test).
 *  - The child is spawned `detached` and reaped by process GROUP, so the whole
 *    tree dies on stop/afterEach.
 *  - Every probe carries an abort deadline AND the whole scenario races a
 *    self-imposed deadline shorter than jest's, so a stall fails FAST with the
 *    server's captured stdout/stderr — never a mute 120s jest timeout again.
 *
 * prepare-bridge-seams: the same boot is the only test that builds the REAL module graph
 * (every other e2e harness hand-wires its providers), so it also proves the drain registry
 * and the proxy runtime resolve for the inference AND the batch controllers (an unauthenticated
 * request to each is a protocol-shaped 401), and that SIGTERM ends the process through the
 * drain: `stop()` reports whether it had to fall back to SIGKILL, and the scenarios assert it
 * did not.
 *
 * add-batch-bridge task 10.1: the same real graph boots with `BridgeModule`, and a SIGTERM while a
 * BUFFERED bridged waiter holds ends the process through the drain too. A buffered waiter is not
 * tracked by the stream registry, so without the drain-start release it would hold `server.close()`
 * until the SIGKILL fallback.
 */

/** The environment as the test process started with it, taken before anything in this file boots
 * an in-process application (which sets its own, such as `NODE_ENV=test`): a spawned server must
 * see the shell's environment, never a sibling harness's. */
const ORIGINAL_ENV: NodeJS.ProcessEnv = { ...process.env };

const repoRoot = join(__dirname, '..', '..', '..');
const frontendIndex = join(repoRoot, 'packages', 'frontend', 'dist', 'index.html');
const controlPlaneMain = join(repoRoot, 'packages', 'control-plane', 'dist', 'main.js');
const crossEnvBin = join(repoRoot, 'node_modules', '.bin', 'cross-env');

/** Per-request bound: generous for a loaded 2-vCPU CI runner, tiny next to jest's 120s. */
const PROBE_TIMEOUT_MS = 15_000;
/** Whole-scenario bound: must beat jest's 120s so OUR error (with server output) wins. */
const SCENARIO_TIMEOUT_MS = 90_000;
/** Boot health-poll bound. */
const BOOT_TIMEOUT_MS = 45_000;

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('could not determine a free port'));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
  });
}

interface RunningServer {
  child: ChildProcess;
  baseUrl: string;
  output: () => string;
  /** SIGTERM the process group and wait for it to close. Resolves `true` only when the 8s
   * SIGKILL fallback FIRED, i.e. the process did not end through its own shutdown. */
  stop: () => Promise<boolean>;
}

/** Every child ever spawned — reaped by process group in afterEach so a failed
 * test can never leak a live server (which would hold jest open until the job
 * timeout and starve the next test). */
const spawnedChildren: ChildProcess[] = [];

/** Kill the child's whole process group (cross-env → node), tolerating a
 * group that has already exited. */
function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined || child.exitCode !== null) return;
  try {
    process.kill(-child.pid, signal); // negative pid → the detached group
  } catch {
    // group already gone
  }
}

async function startProdServer(
  inheritedNodeEnv: string | undefined,
  extraEnv: NodeJS.ProcessEnv = {},
): Promise<RunningServer> {
  const port = await getFreePort();
  const env: NodeJS.ProcessEnv = {
    ...ORIGINAL_ENV,
    PORT: String(port),
    // The real app now includes the auth + provider + notification planes; production requires real secrets.
    BETTER_AUTH_SECRET: 'a'.repeat(64),
    API_KEY_HMAC_SECRET: 'b'.repeat(64),
    PROVIDER_CREDENTIAL_KEY: 'c'.repeat(64),
    NOTIFY_CREDENTIALS_SECRET: 'd'.repeat(64),
    METRICS_ENABLED: 'true', // pinned — a developer shell must not flip the /metrics assertion
    ...extraEnv,
  };
  delete env['NODE_ENV'];
  delete env['SEED_DATA'];
  // The scenario under test: cross-env forces NODE_ENV=production over whatever
  // the ambient shell inherited (unset, or an explicit `development`).
  if (inheritedNodeEnv !== undefined) {
    env['NODE_ENV'] = inheritedNodeEnv;
  }

  // `cross-env NODE_ENV=production node dist/main.js`, spawned directly (no npm
  // or sh wrapper) and as its own process-group leader so we can reap the tree.
  const child = spawn(crossEnvBin, ['NODE_ENV=production', process.execPath, controlPlaneMain], {
    cwd: repoRoot,
    env,
    detached: true,
  });
  spawnedChildren.push(child);
  let output = '';
  child.stdout?.on('data', (chunk: Buffer) => (output += chunk.toString()));
  child.stderr?.on('data', (chunk: Buffer) => (output += chunk.toString()));

  const baseUrl = `http://127.0.0.1:${String(port)}`;
  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  for (;;) {
    if (child.exitCode !== null) {
      throw new Error(`server exited early (${String(child.exitCode)}):\n${output}`);
    }
    try {
      const res = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(1_000) });
      if (res.ok) break;
    } catch {
      // not up yet
    }
    if (Date.now() > deadline) {
      throw new Error(
        `server did not become healthy within ${String(BOOT_TIMEOUT_MS)}ms:\n${output}`,
      );
    }
    await new Promise((r) => setTimeout(r, 250));
  }

  const stop = (): Promise<boolean> =>
    new Promise((resolve) => {
      if (child.exitCode !== null) {
        resolve(false);
        return;
      }
      let forced = false;
      const killTimer = setTimeout(() => {
        forced = true;
        killGroup(child, 'SIGKILL');
      }, 8_000);
      child.once('close', () => {
        clearTimeout(killTimer);
        resolve(forced);
      });
      killGroup(child, 'SIGTERM');
    });

  return { child, baseUrl, output: () => output, stop };
}

/** Deadline-bound GET so a stalled response is a fast, line-attributed failure. */
function probe(url: string, headers?: Record<string, string>): Promise<Response> {
  const init: RequestInit = { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) };
  if (headers !== undefined) {
    init.headers = headers;
  }
  return fetch(url, init);
}

/** Deadline-bound POST (prepare-bridge-seams): the unauthenticated `/v1` probes. A tiny JSON
 * body, so the request is well-formed and only the missing credential can refuse it. */
function probePost(url: string, body: string): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
  });
}

/** Bound body reads too — fetch resolves on HEADERS, so a body that never
 * finishes would otherwise hang `text()` forever with the status checks green. */
function bounded<T>(what: string, p: Promise<T>): Promise<T> {
  return Promise.race([
    p,
    new Promise<never>((_, reject) =>
      setTimeout(
        () => reject(new Error(`${what} did not complete within ${String(PROBE_TIMEOUT_MS)}ms`)),
        PROBE_TIMEOUT_MS,
      ).unref(),
    ),
  ]);
}

/** Boot, run the probes under a self-imposed deadline, always stop; on ANY
 * failure (including the deadline) rethrow with the server's captured output —
 * CI failures must fail FAST and carry the server's side of the story, never a
 * mute jest timeout. Resolves with whether the stop had to SIGKILL the server. */
async function withProdServer(
  inheritedNodeEnv: string | undefined,
  run: (server: RunningServer) => Promise<void>,
  extraEnv: NodeJS.ProcessEnv = {},
): Promise<{ forcedKill: boolean }> {
  const server = await startProdServer(inheritedNodeEnv, extraEnv);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let forcedKill = false;
  try {
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`scenario exceeded ${String(SCENARIO_TIMEOUT_MS)}ms`)),
        SCENARIO_TIMEOUT_MS,
      );
    });
    await Promise.race([run(server), deadline]);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`${detail}\n--- server output ---\n${server.output()}`);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    forcedKill = await server.stop();
  }
  return { forcedKill };
}

describe('production topology via `npm start` (app-bootstrap)', () => {
  beforeAll(() => {
    for (const artifact of [frontendIndex, controlPlaneMain]) {
      if (!existsSync(artifact)) {
        throw new Error(`Missing build artifact ${artifact} — run \`npm run build\` first.`);
      }
    }
  });

  afterEach(async () => {
    // Reap by process group anything a failed test left behind; a lingering
    // server would hold jest open ("Jest did not exit…") until the job timeout.
    for (const child of spawnedChildren.splice(0)) {
      if (child.exitCode === null) {
        killGroup(child, 'SIGKILL');
        await new Promise((r) => child.once('close', r));
      }
    }
  });

  it('serves SPA + API on one port; the fallback never swallows /api or /v1', async () => {
    const { forcedKill } = await withProdServer(undefined, async (server) => {
      // NODE_ENV unset → npm start must force production
      const shell = await probe(`${server.baseUrl}/`);
      expect(shell.status).toBe(200);
      expect(shell.headers.get('content-type')).toContain('text/html');
      expect(await bounded('SPA shell body', shell.text())).toContain('polyrouter');

      const health = await probe(`${server.baseUrl}/api/health`, {
        Origin: 'http://evil.example',
      });
      expect(health.status).toBe(200);
      expect(await bounded('health body', health.json())).toEqual({ status: 'ok' });
      expect(health.headers.get('access-control-allow-origin')).toBeNull();

      const deepLink = await probe(`${server.baseUrl}/agents`);
      expect(deepLink.status).toBe(200);
      expect(deepLink.headers.get('content-type')).toContain('text/html');
      await bounded('deep-link body', deepLink.text());

      const unknownApi = await probe(`${server.baseUrl}/api/nonexistent`);
      expect(unknownApi.status).toBe(404);
      expect(unknownApi.headers.get('content-type')).toContain('application/json');

      const unknownV1 = await probe(`${server.baseUrl}/v1/nonexistent`);
      expect(unknownV1.status).toBe(404);
      expect(unknownV1.headers.get('content-type')).toContain('application/json');

      // E9.2: an UPPER-CASE /API or /V1 path must also reach Nest, never the SPA
      // shell (otherwise the case-insensitive session guard would be bypassed).
      const upperApi = await probe(`${server.baseUrl}/API/nonexistent`);
      expect(upperApi.status).toBe(404);
      expect(upperApi.headers.get('content-type')).not.toContain('text/html');
      const upperV1 = await probe(`${server.baseUrl}/V1/nonexistent`);
      expect(upperV1.status).toBe(404);
      expect(upperV1.headers.get('content-type')).not.toContain('text/html');

      // #21/#22: the Prometheus scrape must reach Nest, never the SPA shell
      // (caught in-container by the packaging smoke pass).
      const metrics = await probe(`${server.baseUrl}/metrics`);
      expect(metrics.status).toBe(200);
      expect(metrics.headers.get('content-type')).toContain('text/plain');
      expect(await bounded('metrics body', metrics.text())).toContain('polyrouter_');

      // prepare-bridge-seams: the REAL graph resolved the drain registry and the proxy runtime
      // for the inference controllers AND the batch controllers (no hand-wired harness can show
      // that). An unauthenticated request to each is refused by the agent-key guard in the
      // protocol's own JSON envelope — never the SPA shell, never a 404 for an unmounted route.
      const unauthenticated: { name: string; res: Promise<Response>; anthropic: boolean }[] = [
        {
          name: 'POST /v1/chat/completions',
          res: probePost(`${server.baseUrl}/v1/chat/completions`, '{"model":"auto","messages":[]}'),
          anthropic: false,
        },
        {
          name: 'POST /v1/messages',
          res: probePost(
            `${server.baseUrl}/v1/messages`,
            '{"model":"auto","max_tokens":1,"messages":[]}',
          ),
          anthropic: true,
        },
        {
          name: 'POST /v1/batches',
          res: probePost(`${server.baseUrl}/v1/batches`, '{}'),
          anthropic: false,
        },
        {
          name: 'GET /v1/batches/x/results',
          res: probe(`${server.baseUrl}/v1/batches/x/results`),
          anthropic: false,
        },
      ];
      for (const { name, res, anthropic } of unauthenticated) {
        const response = await res;
        expect({ name, status: response.status }).toEqual({ name, status: 401 });
        const contentType = response.headers.get('content-type') ?? '';
        expect({ name, json: contentType.includes('application/json') }).toEqual({
          name,
          json: true,
        });
        expect(contentType).not.toContain('text/html');
        const body = (await bounded(`${name} body`, response.json())) as {
          type?: unknown;
          error?: { type?: unknown };
        };
        expect({ name, hasError: typeof body.error === 'object' && body.error !== null }).toEqual({
          name,
          hasError: true,
        });
        expect(body.error?.type).toBe('authentication_error');
        if (anthropic) expect(body.type).toBe('error'); // {type:'error', error:{…}}
      }
    });
    // SIGTERM ended the process through its own drain and shutdown, not the SIGKILL fallback.
    expect(forcedKill).toBe(false);
  });

  it('forces production mode over an inherited NODE_ENV=development', async () => {
    const { forcedKill } = await withProdServer('development', async (server) => {
      const shell = await probe(`${server.baseUrl}/`);
      expect(shell.status).toBe(200);
      expect(shell.headers.get('content-type')).toContain('text/html');
      await bounded('SPA shell body', shell.text());

      const health = await probe(`${server.baseUrl}/api/health`, {
        Origin: 'http://evil.example',
      });
      expect(health.status).toBe(200);
      expect(health.headers.get('access-control-allow-origin')).toBeNull();
    });
    expect(forcedKill).toBe(false);
  });

  it('a SIGTERM while a buffered bridged waiter holds ends the process through the drain, never the SIGKILL fallback (add-batch-bridge task 10.1)', async () => {
    // The only test that builds the REAL module graph, so it is the one that proves `BridgeModule`
    // resolves in it (the drain registry, the batch service and the waiter registry together) and
    // that the drain-start release works there, where the module order differs from every
    // hand-wired harness. The bridged job is made by an in-process application on the SAME
    // Postgres and Redis (the real graph has no stub batch seam: a loopback provider carries none),
    // and the spawned server then meets the retry of that request: it re-attaches, and holds.
    const userIds: string[] = [];
    const h = await createBatchHarness({ withBridge: true });
    try {
      await h.app.listen(0, '127.0.0.1');
      const t = await bridgeTenant(h, userIds, 'prod-drain');
      const made = await liveJob(h, h.app.getHttpServer(), t, 'prod-drain');

      let sigtermForced = true;
      await withProdServer(
        undefined,
        async (server) => {
          const holding = fetch(`${server.baseUrl}/v1/chat/completions`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${t.key}`,
              'x-polyrouter-bridge-hold': '40',
            },
            body: JSON.stringify(made.body),
            signal: AbortSignal.timeout(30_000),
          });
          let answered = false;
          void holding.then(
            () => {
              answered = true;
            },
            () => {
              answered = true;
            },
          );
          // The request is held on the running job: nothing answers it while the server idles.
          await new Promise((resolve) => setTimeout(resolve, 2_500));
          expect(answered).toBe(false);

          // SIGTERM: the drain releases the waiter at once, and the process ends by itself.
          const startedAt = Date.now();
          sigtermForced = await server.stop();
          const res = await bounded('the released waiter', holding);
          expect(res.status).toBe(503);
          expect(res.headers.get('retry-after')).toBe('60');
          expect(res.headers.get('x-should-retry')).toBe('true');
          expect(res.headers.get('x-polyrouter-batch-id')).toBe(made.job.id);
          // Far below the 15 s drain deadline and the 8 s kill fallback of `stop()`.
          expect(Date.now() - startedAt).toBeLessThan(8_000);
        },
        // The agent key the in-process application minted is verified against its secret.
        { API_KEY_HMAC_SECRET: HMAC },
      );
      expect(sigtermForced).toBe(false);
      // Nothing cancelled the job: it is still the claim a restart re-attaches to.
      const row = (
        await h.pool.query(
          `SELECT cancel_requested, bridge_closed_at FROM batch_job WHERE id = $1`,
          [made.job.id],
        )
      ).rows[0] as { cancel_requested: boolean; bridge_closed_at: Date | null };
      expect(row.cancel_requested).toBe(false);
      expect(row.bridge_closed_at).toBeNull();
    } finally {
      await h.close(userIds);
    }
  });
});
