import { processRecommendationRuns } from './routes/v1/recommendations.js';
import { processResumeFileDeletions } from './modules/storage/resumeFileDeletions.js';
// src/server.ts
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import rateLimit from 'express-rate-limit';
import dotenv from 'dotenv';
import authRoutes from './routes/auth.js';
import uploadRoutes from './routes/upload.js';
import analysisRoutes from './routes/analysis.js';
import keepaliveRoutes from './routes/keepalive.js';
import v1Router from './routes/v1/index.js';
import fs from 'fs';
import path from 'path';
import { getDatabaseUrl, isAllowedOrigin } from './config/env.js';
import { csrfProtection } from './middleware/csrf.js';
import multer from 'multer';
import db from './config/database.js';
import { checkSchemaReadiness } from './db/schemaReadiness.js';

dotenv.config();

const app = express();
const PORT = Number(process.env.PORT) || 3001;

// Render puts one reverse proxy in front of the service. Trust exactly that
// hop so req.ip uses the address Render forwards, without trusting an
// arbitrary-length X-Forwarded-For chain supplied by a direct client. Local
// development defaults to no trusted proxies; TRUST_PROXY_HOPS is an explicit
// 0/1 override for environments with the same topology.
const configuredProxyHops = process.env.TRUST_PROXY_HOPS;
const defaultProxyHops = process.env.NODE_ENV === 'production' ? 1 : 0;
const parsedProxyHops = configuredProxyHops === undefined
  ? defaultProxyHops
  : Number(configuredProxyHops);
const trustProxyHops = Number.isInteger(parsedProxyHops) && parsedProxyHops >= 0 && parsedProxyHops <= 1
  ? parsedProxyHops
  : defaultProxyHops;
app.set('trust proxy', trustProxyHops);

app.use(helmet());
app.use(cors({
  origin: (origin, callback) => {
    if (!origin || isAllowedOrigin(origin)) {
      callback(null, true);
    } else {
      callback(new Error('Origin not allowed by CORS'));
    }
  },
  credentials: true,
}));
app.use(cookieParser());
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

const authLimiter = rateLimit({ windowMs: 15*60*1000, max: 20, standardHeaders: true, legacyHeaders: false });
app.post(['/api/auth/login', '/api/auth/signup'], authLimiter);
const uploadLimiter = rateLimit({ windowMs: 60*1000, max: 10, standardHeaders: true, legacyHeaders: false });
app.post(['/api/v1/auth/login', '/api/v1/auth/signup'], authLimiter);
// OTP endpoints: verification codes are 6 digits — cap guessing per IP
const otpLimiter = rateLimit({ windowMs: 15*60*1000, max: 10, standardHeaders: true, legacyHeaders: false });
app.post(['/api/v1/auth/verify-otp', '/api/v1/auth/resend-otp'], otpLimiter);
app.post('/api/v1/resumes', uploadLimiter);
app.use('/api/v1', csrfProtection);

// Create required directories (ephemeral, for temp processing only - primary storage is Supabase)
const uploadsDir = path.join(process.cwd(), 'uploads');
const tempDir = path.join(uploadsDir, 'temp');

[uploadsDir, tempDir].forEach(dir => {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
});

// Keepalive — public, no auth, touches DB to prevent Supabase pause after 7 days
// Mount BEFORE other routers so it is always reachable from cron (any path)
app.use('/keepalive', keepaliveRoutes);
app.use('/api/keepalive', keepaliveRoutes);

// Routes - legacy (keep for backward compat, will be deprecated)
app.use('/api/auth', authRoutes);
app.use('/api', uploadRoutes);
app.use('/api', analysisRoutes);

// V1 API (spec-compliant) — also exposes /api/v1/keepalive via v1Router
app.use('/api/v1', v1Router);

// Health check endpoint - keep log quiet (Render hits every 5s)
app.get('/health', (req, res) => {
  res.json({ 
    status: 'ok',
    timestamp: new Date().toISOString(),
    uptime: process.uptime()
  });
});

// Root endpoint
app.get('/', (req, res) => {
  res.json({
    message: 'Resume ATS & Job Recommendation System API',
    version: '1.0.0',
    endpoints: {
      auth: '/api/auth',
      resumes: '/api',
      analysis: '/api/analyze'
    }
  });
});

// 404 handler
app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: 'Endpoint not found',
    path: req.path
  });
});

// Error handling middleware (must be after all routes)
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  console.error('Unhandled error:', err);
  console.error('Error stack:', err.stack);
  
  // Don't send response if headers already sent
  if (res.headersSent) {
    return next(err);
  }
  
  const status = err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE' ? 413
    : err.status === 415 ? 415 : err.status === 413 ? 413 : 500;
  res.status(status).json({
    success: false,
    message: status === 413 ? 'Upload exceeds size limit' : status === 415 ? 'Only PDF files are allowed' : 'Internal server error',
  });
});

async function startServer(): Promise<void> {
  await checkSchemaReadiness(db);
  void processRecommendationRuns();
  setInterval(() => void processRecommendationRuns(), 5_000).unref();
  void processResumeFileDeletions();
  setInterval(() => void processResumeFileDeletions(), 60_000).unref();
  app.listen(PORT, '0.0.0.0', () => {
  console.log('='.repeat(50));
  console.log(`🚀 Server is running on http://localhost:${PORT}`);
  console.log(`📝 Environment: ${process.env.NODE_ENV || 'development'}`);
  // S8: banner used to check only DATABASE_URL while the app connects via
  // getDatabaseUrl() (PG_DATABASE_STRING first) — it printed "Not configured"
  // right above "Successfully connected". Print the source name, never the DSN.
  let dbStatus = 'Not configured';
  try {
    if (getDatabaseUrl()) {
      const src = process.env.PG_DATABASE_STRING ? 'PG_DATABASE_STRING'
        : process.env.DATABASE_URL ? 'DATABASE_URL'
        : process.env.SUPABASE_DB_URL ? 'SUPABASE_DB_URL' : 'env';
      dbStatus = `configured via ${src}`;
    }
  } catch { /* leave Not configured */ }
  console.log(`💾 Database: ${dbStatus}`);
  console.log(`🧠 Embedding provider: ${process.env.EMBEDDING_PROVIDER || 'auto'} (model=${process.env.LOCAL_EMBEDDING_MODEL || process.env.EMBEDDING_MODEL_ID || 'anass1209/resume-job-matcher-all-MiniLM-L6-v2'})`);
  if (process.env.AWS_SAGEMAKER_ENDPOINT_NAME) console.log(`☁️  SageMaker endpoint: ${process.env.AWS_SAGEMAKER_ENDPOINT_NAME} (${process.env.AWS_REGION})`);
  else console.log('☁️  SageMaker: not configured — no AWS calls will be made');
  console.log('='.repeat(50));
  // Warm up local model in background so the first user request doesn't pay the
  // ~60-90s cold SentenceTransformer load (frontend jd-match timeout is 180s).
  if ((process.env.EMBEDDING_PROVIDER || 'auto').toLowerCase() === 'local' || process.env.LOCAL_EMBEDDING_FALLBACK === 'true') {
    console.log('[embeddings] warming up local model in background...');
    import('./providers/embeddings/LocalEmbeddingProvider.js').then(async ({ getLocalEmbeddingProvider }) => {
      try {
        const t0 = Date.now();
        const p = getLocalEmbeddingProvider();
        const r = await p.embed({ texts: ['warmup'], purpose: 'jd' });
        console.log(`[embeddings] local warmup done model=${r.modelId} dim=${r.dimension} ms=${Date.now() - t0}`);
      } catch (e: any) {
        console.warn('[embeddings] local warmup failed, will load on first request:', e?.message || e);
      }
    }).catch((e: any) => console.warn('[embeddings] warmup import failed:', e?.message || e));
  }
  console.log('\nAvailable endpoints:');
  console.log('  GET  /health - Health check');
  console.log('  POST /api/auth/signup - Create account');
  console.log('  POST /api/auth/login - Login');
  console.log('  POST /api/upload-resume - Upload resume');
  console.log('  POST /api/analyze - Analyze resume');
  console.log('='.repeat(50));
  });
}

// Keep importing the app useful for tests, but never expose a partially ready
// process in production. A failed check exits before listen is called.
if (process.env.NODE_ENV !== 'test') {
  startServer().catch((error: unknown) => {
    console.error('Database schema readiness check failed:', error instanceof Error ? error.message : 'unknown error');
    process.exit(1);
  });
}

export default app;
