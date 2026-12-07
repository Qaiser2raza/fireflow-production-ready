/**
 * Environment Configuration Validation
 * Ensures all required environment variables are present and correctly typed
 */

import { z } from 'zod';
import crypto from 'crypto';

const envSchema = z.object({
  // ==========================================
  // DATABASE
  // ==========================================
  DATABASE_URL: z.string().url('Invalid DATABASE_URL format'),

  // ==========================================
  // JWT & AUTHENTICATION
  // ==========================================
  JWT_SECRET: z.string().min(16, 'JWT_SECRET must be at least 16 characters').optional(),
  FIREFLOW_JWT_SECRET: z.string().min(16, 'FIREFLOW_JWT_SECRET must be at least 16 characters').optional(),
  JWT_REFRESH_SECRET: z.string().min(16, 'JWT_REFRESH_SECRET must be at least 16 characters').optional(),
  JWT_EXPIRY: z.string().default('900'), // 15 minutes in seconds
  JWT_REFRESH_EXPIRY: z.string().default('604800'), // 7 days in seconds

  // ==========================================
  // SUPABASE CLOUD (Optional - for SaaS features)
  // ==========================================
  VITE_SUPABASE_URL: z.string().url().optional(),
  VITE_SUPABASE_ANON_KEY: z.string().optional(),
  SUPABASE_URL: z.string().url().optional(),
  SUPABASE_ANON_KEY: z.string().optional(),
  SUPABASE_SERVICE_KEY: z.string().optional(),

  // ==========================================
  // SERVER CONFIG
  // ==========================================
  PORT: z.string().regex(/^\d+$/, 'PORT must be a number').default('3001'),
  NODE_ENV: z.enum(['development', 'staging', 'production', 'test']).default('development'),
  VITE_API_URL: z.string().url().default('http://localhost:3001'),

  // ==========================================
  // RATE LIMITING
  // ==========================================
  RATE_LIMIT_WINDOW: z.string().regex(/^\d+$/, 'RATE_LIMIT_WINDOW must be a number').default('900000'), // 15 minutes
  RATE_LIMIT_MAX: z.string().regex(/^\d+$/, 'RATE_LIMIT_MAX must be a number').default('100'),

  // ==========================================
  // FEATURES & TOGGLES
  // ==========================================
  NOTIFICATION_ENABLED: z.enum(['true', 'false']).default('false'),
  NOTIFICATION_WEBHOOK_URL: z.preprocess((val) => val === '' ? undefined : val, z.string().url().optional()),
  ENABLE_CLOUD_SYNC: z.enum(['true', 'false']).default('false'),
  ENABLE_ANALYTICS: z.enum(['true', 'false']).default('false'),
  ENABLE_AUDIT_LOGS: z.enum(['true', 'false']).default('true'),
  ENFORCE_RLS: z.enum(['true', 'false']).default('true'),
  ENABLE_MULTI_TENANCY: z.enum(['true', 'false']).default('false'),
  ENABLE_PUBLIC_SIGNUP: z.enum(['true', 'false']).default('false'),
  FIREFLOW_DEPLOYMENT_MODE: z.enum(['cloud', 'local']).default('cloud'),

  // ==========================================
  // LOGGING & MONITORING
  // ==========================================
  LOG_LEVEL: z.enum(['DEBUG', 'INFO', 'WARN', 'ERROR', 'CRITICAL', 'debug', 'info', 'warn', 'error']).default('INFO'),
  CLOUD_LOGGING: z.enum(['true', 'false']).default('false'),
  ALERT_WEBHOOK: z.preprocess((val) => val === '' ? undefined : val, z.string().url().optional()),

  // ==========================================
  // ERROR TRACKING (Sentry - Optional)
  // ==========================================
  SENTRY_DSN: z.string().optional(),

  // ==========================================
  // EMAIL DELIVERY (Task 05 Commit 2)
  // ==========================================
  EMAIL_PROVIDER: z.enum(['smtp', 'capture']).optional(),
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.string().regex(/^\d+$/).optional(),
  SMTP_SECURE: z.enum(['true', 'false']).optional(),
  SMTP_USER: z.string().optional(),
  SMTP_PASSWORD: z.string().optional(),
  SMTP_FROM: z.string().optional(),
  SMTP_FROM_NAME: z.string().optional(),
  // Required in production: the public base URL used for rendering
  // verification links. Must NOT silently fall back to localhost.
  // ──────────────────────────────────────────────────────────────
  // Public URLs (Task 06 + Cloud Deployment Preflight corrections)
  // ──────────────────────────────────────────────────────────────
  // Public API URL used for email verification links, webhooks, etc.
  // Must NOT be localhost in production.
  PUBLIC_API_URL: z.string().url('PUBLIC_API_URL must be a valid URL').optional(),
  // Public Menu URL used for customer-facing QR codes.
  // Separate from PUBLIC_API_URL so QR codes point to menu.fireflow.pk
  // while API calls go to api.fireflow.pk.
  PUBLIC_MENU_URL: z.string().url('PUBLIC_MENU_URL must be a valid URL').optional(),
  // Delivery timing (seconds)
  EMAIL_MAX_ATTEMPTS: z.string().regex(/^\d+$/, 'EMAIL_MAX_ATTEMPTS must be a number').default('5'),
  EMAIL_INITIAL_BACKOFF_SEC: z.string().regex(/^\d+$/, 'EMAIL_INITIAL_BACKOFF_SEC must be a number').default('30'),
  EMAIL_MAX_BACKOFF_SEC: z.string().regex(/^\d+$/, 'EMAIL_MAX_BACKOFF_SEC must be a number').default('3600'),
  // HMAC key for recipient_hash in audit logs (server-side only, never logged)
  AUDIT_HMAC_KEY: z.string().optional(),

  // ──────────────────────────────────────────────────────────────
  // QR table signature (Task 06)
  // ──────────────────────────────────────────────────────────────
  // Shared HMAC secret used to sign/verify table QR credentials.
  // In production this must be set explicitly. In dev/test a random
  // default is generated so signing/verification is exercised.
   QR_TABLE_SECRET: z.string().optional(),

  // ──────────────────────────────────────────────────────────────
  // CORS / Browser device auth (Task 07c)
  // ──────────────────────────────────────────────────────────────
   // Comma-separated list of allowed origins for credentialed cross-origin requests.
   // In dev/test, defaults to localhost origins. In production, must be set explicitly.
   ALLOWED_ORIGINS: z.string().optional(),
});

export type EnvConfig = z.infer<typeof envSchema>;

/**
 * Validates all environment variables on startup
 * Throws error if validation fails
 */
export function validateEnv(): EnvConfig {
  const isServer = typeof window === 'undefined';

  // Combine sources: process.env (Node) and import.meta.env (Vite)
  // Note: Vite replaces import.meta.env at build time, so we need careful access
  const envSource = {
    ...((globalThis as any).process?.env || {}),
    // @ts-ignore - Only exists in Vite projects
    ...(import.meta.env || {})
  };

  try {
    // In the browser, we only want to validate variables prefixed with VITE_
    // because server-only variables like DATABASE_URL aren't available.
    if (!isServer) {
      // Partial validation for client: only confirm essential VITE_ variables are strings if they exist
      const clientSchema = z.object({
        NODE_ENV: z.string().optional().default('development'),
        VITE_API_URL: z.string().url().default('http://localhost:3001'),
        VITE_SUPABASE_URL: z.string().url().optional(),
        VITE_SUPABASE_ANON_KEY: z.string().optional(),
      }).passthrough();

      return clientSchema.parse(envSource) as unknown as EnvConfig;
    }

    const parsed = envSchema.parse(envSource);

    // Validate Supabase consistency for server
    const hasSupabaseUrl = !!parsed.VITE_SUPABASE_URL || !!parsed.SUPABASE_URL;
    const hasSupabaseKey = !!parsed.VITE_SUPABASE_ANON_KEY || !!parsed.SUPABASE_ANON_KEY || !!parsed.SUPABASE_SERVICE_KEY;

    if (hasSupabaseUrl && !hasSupabaseKey) {
      throw new Error('Supabase Key is required when Supabase URL is provided');
    }

    // Ensure JWT_SECRET is available (compatibility)
    const finalConfig = { ...parsed };
    if (!finalConfig.JWT_SECRET && finalConfig.FIREFLOW_JWT_SECRET) {
      finalConfig.JWT_SECRET = finalConfig.FIREFLOW_JWT_SECRET;
    }

    // --- Email delivery provider validation (Task 05 Commit 2) ---
    // EMAIL_PROVIDER is optional. In dev/test it defaults to 'capture'.
    // In production, unset provider or 'capture' must fail startup.
    const isProd = finalConfig.NODE_ENV === 'production';
    if (!finalConfig.EMAIL_PROVIDER) {
      finalConfig.EMAIL_PROVIDER = isProd ? undefined : 'capture';
    }
    if (isProd) {
      if (finalConfig.EMAIL_PROVIDER !== 'smtp') {
        throw new Error(
          'EMAIL_PROVIDER must be "smtp" in production. Capture adapter is dev/test only.'
        );
      }
      if (!finalConfig.SMTP_HOST || !finalConfig.SMTP_FROM || !finalConfig.PUBLIC_API_URL) {
        throw new Error(
          'SMTP_HOST, SMTP_FROM, and PUBLIC_API_URL are required when EMAIL_PROVIDER=smtp in production.'
        );
      }
      // PUBLIC_API_URL must not be localhost in production.
      if (finalConfig.PUBLIC_API_URL.includes('localhost') || finalConfig.PUBLIC_API_URL.includes('127.0.0.1')) {
        throw new Error(
          'PUBLIC_API_URL must not be localhost or 127.0.0.1 in production.'
        );
      }
      // AUDIT_HMAC_KEY is required in production: Commit 3 wires email delivery
      // and verification audit logs to hmac() which calls getAuditHmacKey().
      // Without it, createDelivery / verifyToken throw at runtime. Fail fast.
      if (!finalConfig.AUDIT_HMAC_KEY) {
        throw new Error(
          'AUDIT_HMAC_KEY is required in production (Commit 3 email delivery + audit HMAC).'
        );
      }
      // QR_TABLE_SECRET is required in production for secure QR tenant routing.
      if (!finalConfig.QR_TABLE_SECRET) {
        throw new Error(
          'QR_TABLE_SECRET is required in production for secure QR tenant routing (Task 06).'
        );
      }
      // PUBLIC_MENU_URL is required in production for customer-facing QR codes.
      if (!finalConfig.PUBLIC_MENU_URL) {
        throw new Error(
          'PUBLIC_MENU_URL is required in production for customer-facing QR codes.'
        );
      }
      // PUBLIC_MENU_URL must not be localhost in production.
      if (finalConfig.PUBLIC_MENU_URL.includes('localhost') || finalConfig.PUBLIC_MENU_URL.includes('127.0.0.1')) {
        throw new Error(
          'PUBLIC_MENU_URL must not be localhost or 127.0.0.1 in production.'
        );
      }
    }
    if (finalConfig.EMAIL_PROVIDER === 'smtp' && !finalConfig.SMTP_HOST) {
      throw new Error('SMTP_HOST is required when EMAIL_PROVIDER=smtp');
    }

    return finalConfig as EnvConfig;
  } catch (error) {
    if (error instanceof z.ZodError) {
      console.error('❌ Environment validation failed:');
      error.issues.forEach((issue) => {
        console.error(`   ${issue.path.join('.')}: ${issue.message}`);
      });
    } else {
      console.error('❌ Environment validation error:', (error as Error).message);
    }

    // Only exit the process if we're on the server
    if (isServer) {
      process.exit(1);
    }

    // In browser, return raw source so the app can at least try to run
    return envSource as EnvConfig;
  }
}

/**
 * Helper functions to access config with type safety
 */
export const config = validateEnv();

export const getConfig = <K extends keyof EnvConfig>(key: K): EnvConfig[K] => {
  return config[key];
};

export const isProduction = () => config.NODE_ENV === 'production';
export const isStaging = () => config.NODE_ENV === 'staging';
export const isDevelopment = () => config.NODE_ENV === 'development';

// Browser/cloud-client capability only: a reachable Supabase URL plus a publishable
// (anon) key. This does NOT mean server-side sync is possible — writes through the
// service role need SUPABASE_SERVICE_KEY. Gate server-sync decisions on that key,
// never on this flag.
export const isCloudEnabled = () => {
  return !!(config.VITE_SUPABASE_URL || config.SUPABASE_URL) &&
    !!(config.VITE_SUPABASE_ANON_KEY || config.SUPABASE_ANON_KEY || config.SUPABASE_SERVICE_KEY);
};

export const isAuditLogsEnabled = () => config.ENABLE_AUDIT_LOGS === 'true';
export const isRLSEnabled = () => config.ENFORCE_RLS === 'true';
export const isPublicSignupEnabled = () => (process.env.ENABLE_PUBLIC_SIGNUP ?? config.ENABLE_PUBLIC_SIGNUP) === 'true';
export const isCloudDeploymentMode = () => (process.env.FIREFLOW_DEPLOYMENT_MODE ?? config.FIREFLOW_DEPLOYMENT_MODE) !== 'local';

export const getJWTExpiry = (): number => parseInt(config.JWT_EXPIRY, 10);
export const getJWTRefreshExpiry = (): number => parseInt(config.JWT_REFRESH_EXPIRY, 10);

export const getRateLimitConfig = () => ({
  windowMs: parseInt(config.RATE_LIMIT_WINDOW, 10),
  max: parseInt(config.RATE_LIMIT_MAX, 10)
});

// ── Email delivery config (Task 05 Commit 2) ────────────────────────

export const getEmailProvider = (): 'smtp' | 'capture' | undefined => {
  return config.EMAIL_PROVIDER;
};

export const getEmailTimingConfig = () => ({
  maxAttempts: parseInt(config.EMAIL_MAX_ATTEMPTS, 10),
  initialBackoffSec: parseInt(config.EMAIL_INITIAL_BACKOFF_SEC, 10),
  maxBackoffSec: parseInt(config.EMAIL_MAX_BACKOFF_SEC, 10),
});

export const getSmtpConfig = () => ({
  host: config.SMTP_HOST || '',
  port: config.SMTP_PORT ? parseInt(config.SMTP_PORT, 10) : undefined,
  secure: config.SMTP_SECURE === 'true',
  user: config.SMTP_USER,
  password: config.SMTP_PASSWORD,
  from: config.SMTP_FROM || '',
  fromName: config.SMTP_FROM_NAME || undefined,
  timeout: 30000, // 30s default
});

export const getPublicApiUrl = (): string => {
  if (!config.PUBLIC_API_URL) {
    throw new Error('PUBLIC_API_URL is not configured');
  }
  return config.PUBLIC_API_URL.replace(/\/$/, '');
};

export const getPublicMenuUrl = (): string => {
  if (!config.PUBLIC_MENU_URL) {
    throw new Error('PUBLIC_MENU_URL is not configured');
  }
  return config.PUBLIC_MENU_URL.replace(/\/$/, '');
};

export const getAuditHmacKey = (): string => {
  if (!config.AUDIT_HMAC_KEY) {
    throw new Error('AUDIT_HMAC_KEY is not configured');
  }
  return config.AUDIT_HMAC_KEY;
};

// ── QR table signature (Task 06) ──────────────────────────────────

let _qrTableSecret: string | null = null;

/**
 * Returns the server-side QR table signature secret.
 * In production, `QR_TABLE_SECRET` must be set explicitly.
 * In dev/test, a random secret is generated on first call so that
 * signing/verification is functional but non-deterministic across restarts.
 */
export const getQrTableSecret = (): string => {
  if (config.QR_TABLE_SECRET) {
    return config.QR_TABLE_SECRET;
  }

  if (config.NODE_ENV === 'production') {
    throw new Error(
      'QR_TABLE_SECRET is required in production for secure QR tenant routing.'
    );
  }

  // Dev/test: generate a random secret per process.
  if (!_qrTableSecret) {
    _qrTableSecret = crypto.randomBytes(32).toString('hex');
  }
   return _qrTableSecret;
};

// ──────────────────────────────────────────────────────────────
// CORS origins (Task 07c)
// ──────────────────────────────────────────────────────────────
// Returns the allow-list of origins for credentialed CORS requests.
// In production, ALLOWED_ORIGINS must be set. In dev/test, localhost origins
// are allowed so the Electron and local dev servers work without explicit config.
const DEFAULT_DEV_ORIGINS = [
  'http://localhost:3000',
  'http://localhost:3001',
  'http://localhost:3002',
  'http://localhost:3003',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:3001',
  'http://127.0.0.1:3002',
  'http://127.0.0.1:3003',
];

export function getAllowedOrigins(): string[] {
  if (config.ALLOWED_ORIGINS) {
    return config.ALLOWED_ORIGINS.split(',').map(o => o.trim()).filter(Boolean);
  }
  return DEFAULT_DEV_ORIGINS;
}
