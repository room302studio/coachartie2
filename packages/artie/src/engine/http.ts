import express, { type Express } from 'express';
import helmet from 'helmet';
import { createRequestLogger } from '../shared/logger.js';
import { healthRouter } from './routes/health.js';
import { chatRouter } from './1-intake/turns.js';
import { schedulerRouter } from './routes/scheduler.js';
import { githubRouter } from './routes/github.js';
import { servicesRouter } from './routes/services.js';
import { memoriesRouter } from './routes/memories.js';
import modelsRouter from './routes/models.js';
import { logsRouter } from './routes/logs.js';
import { observabilityRouter } from './routes/observability.js';
import { securityRouter } from './routes/security.js';
import { sbatRouter } from './routes/sbat-email-tickets.js';
import { smsRouter } from './routes/sms-inbound.js';
import { voiceRouter } from './routes/voice-call.js';
import { capabilitiesRouter } from './routes/capability-registry.js';
import { observeRouter } from './routes/observe.js';
import { channelDigestRouter } from './routes/channel-digest.js';
import { ejAsksRouter } from './routes/ej-asks.js';
import { routeRepoRouter } from './routes/route-repo.js';
import { reflectionRouter } from './routes/reflection.js';
import { getMetrics, getMetricsContentType } from './health/metrics.js';
import { requireApiToken } from '../shared/require-api-token.js';
import { defaultEngineDeps, type EngineDeps } from './deps.js';

/**
 * The engine's express app: middleware, /test, /metrics and every router mount, in the
 * order engine/main.ts registered them before wave 6. main.ts owns boot and listen().
 *
 * A factory (wave 9) so tests/http-contracts.test.ts can build the real app with stub deps
 * (no Redis) and listen on port 0. `deps` overrides the Redis-touching defaults in deps.ts.
 */
export function createEngineApp(deps: Partial<EngineDeps> = {}): Express {
  const app: Express = express();
  app.locals.engineDeps = { ...defaultEngineDeps, ...deps };

  // CORS middleware - allow Brain UI to connect
  app.use((req, res, next) => {
    res.header('Access-Control-Allow-Origin', '*');
    res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.header(
      'Access-Control-Allow-Headers',
      'Origin, X-Requested-With, Content-Type, Accept, Authorization'
    );

    if (req.method === 'OPTIONS') {
      return res.sendStatus(200);
    }

    next();
  });

  // Middleware
  app.use(
    helmet({
      crossOriginResourcePolicy: false,
    })
  );
  app.use(express.json({
    // Capture the raw body for webhook signature checks (MailerSend -> SBAT, GitHub).
    verify: (req, _res, buf, encoding) => {
      if (req.headers['x-mailersend-signature'] || req.headers['x-hub-signature-256']) {
        // The HMAC is over UTF-8, but the parser decodes any utf-* charset: a signed body
        // replayed as charset=utf-7 would keep its signature and parse to different JSON (Codex).
        if (encoding !== 'utf-8') {
          throw new Error('signed webhook bodies must be utf-8');
        }
        (req as any).rawBody = buf.toString('utf8');
      }
    },
  }));
  app.use(createRequestLogger('capabilities'));

  // Remote callers (Cloudflare tunnel api.artie.tools, Caddy, docker bridges) need the
  // token; direct 127.0.0.1 callers don't. Health checks and the two webhooks that verify
  // their own signatures (MailerSend -> /api/sbat, GitHub -> /github/webhook) stay open.
  app.use(
    requireApiToken([
      // Only the bare liveness/readiness probes are public. /health/detailed (DB path, env,
      // versions) and /health/admin/* need the token (security audit 2026-10-26).
      (req) =>
        req.method === 'GET' &&
        (req.path === '/test' ||
          req.path === '/health' ||
          req.path === '/health/ready' ||
          req.path === '/health/live'),
      (req) => req.method === 'GET' && req.path === '/github/health',
      (req) => req.method === 'GET' && req.path === '/sms/artie.vcf',
      (req) => req.method === 'GET' && /^\/sms\/media\/[0-9a-f]{32}$/.test(req.path),
      (req) =>
        req.method === 'POST' &&
        (req.path === '/github/webhook' ||
          req.path.startsWith('/api/sbat') ||
          req.path === '/sms/inbound' ||
          req.path === '/voice/answer' ||
          req.path === '/voice/relay-done' ||
          req.path === '/voice/turn'),
    ])
  );

  // Test route
  app.get('/test', (req, res) => {
    res.send('Server is running!');
  });

  // Prometheus metrics endpoint
  app.get('/metrics', async (req, res) => {
    try {
      res.set('Content-Type', getMetricsContentType());
      res.end(await getMetrics());
    } catch (err) {
      res.status(500).end((err as Error).message);
    }
  });

  // Routes
  app.use('/health', healthRouter);
  app.use('/chat', chatRouter);
  app.use('/capabilities', capabilitiesRouter);
  app.use('/scheduler', schedulerRouter);
  app.use('/github', githubRouter);
  app.use('/security', securityRouter);
  app.use('/services', servicesRouter);
  app.use('/api/memories', memoriesRouter);
  app.use('/api/models', modelsRouter);
  app.use('/api', observabilityRouter); // traces, experiments, analytics
  app.use('/api/sbat', sbatRouter); // SBAT inbound email tickets
  app.use('/sms', smsRouter); // Twilio inbound texts
  app.use('/voice', voiceRouter); // phone calls Artie places
  app.use('/logs', logsRouter);

  // The routes that used to be inline in main.ts, mounted where they were registered (after
  // /logs, so observabilityRouter still sees every /api/* request first): /api/observe,
  // /api/observe/stats, /api/channel-digest, /api/route-repo and /api/reflection/*.
  app.use('/api', observeRouter);
  app.use('/api', channelDigestRouter);
  app.use('/api', ejAsksRouter); // the 08:00 brief's waiting-on-EJ line
  app.use('/api', routeRepoRouter);
  app.use('/api', reflectionRouter);

  return app;
}
