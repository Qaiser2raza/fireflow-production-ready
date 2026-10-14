# FireFlow Staging Deployment Guide

## Overview
This document describes the minimum changes and configuration needed for a browser-based staging deployment of FireFlow Core API and POS frontend on a single VPS.

## Architecture

```
app.fireflow.pk ────┐
menu.fireflow.pk ───┼──→ api.fireflow.pk ──→ PostgreSQL
hq.fireflow.pk ─────┘
```

- **api.fireflow.pk**: Core Express API + Socket.IO (port 3001, proxied via Nginx)
- **app.fireflow.pk**: POS frontend (static files served by Nginx)
- **menu.fireflow.pk**: QR-PWA customer menu (static files served by Nginx)
- **hq.fireflow.pk**: HQ admin portal (deployed separately on Vercel)

## 1. Static Frontend Serving (Not `vite preview`)

### POS Frontend (`app.fireflow.pk`)
- Build: `npm run build` → outputs to `dist/`
- Serve `dist/` via Nginx as static files
- **Do not use `vite preview` in production** — it is for local preview only

### QR-PWA Menu (`menu.fireflow.pk`)
- Build: `cd qr-pwa && npm run build` → outputs to `public/pwa/`
- Serve `public/pwa/` via Nginx as static files
- The Core API also serves `/pwa` statically (legacy), but production should use Nginx

### Nginx Configuration Example
```nginx
# api.fireflow.pk - Core API + Socket.IO
server {
    listen 443 ssl http2;
    server_name api.fireflow.pk;

    ssl_certificate /etc/letsencrypt/live/api.fireflow.pk/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/api.fireflow.pk/privkey.pem;

    # Socket.IO WebSocket upgrade
    location /socket.io/ {
        proxy_pass http://127.0.0.1:3001;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 86400;
    }

    # REST API
    location /api/ {
        proxy_pass http://127.0.0.1:3001;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    # Health check
    location /api/health {
        proxy_pass http://127.0.0.1:3001;
        access_log off;
    }
}

# app.fireflow.pk - POS Frontend (static)
server {
    listen 443 ssl http2;
    server_name app.fireflow.pk;

    ssl_certificate /etc/letsencrypt/live/app.fireflow.pk/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/app.fireflow.pk/privkey.pem;

    root /var/www/fireflow/dist;
    index index.html;

    location / {
        try_files $uri $uri/ /index.html;
    }

    # Cache static assets
    location ~* \.(js|css|png|jpg|jpeg|gif|ico|svg|woff|woff2)$ {
        expires 1y;
        add_header Cache-Control "public, immutable";
    }
}

# menu.fireflow.pk - QR-PWA Menu (static)
server {
    listen 443 ssl http2;
    server_name menu.fireflow.pk;

    ssl_certificate /etc/letsencrypt/live/menu.fireflow.pk/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/menu.fireflow.pk/privkey.pem;

    root /var/www/fireflow/public/pwa;
    index index.html;

    location / {
        try_files $uri $uri/ /index.html;
    }

    # Cache static assets
    location ~* \.(js|css|png|jpg|jpeg|gif|ico|svg|woff|woff2)$ {
        expires 1y;
        add_header Cache-Control "public, immutable";
    }
}
```

## 2. Environment Variables

### Required for Staging/Production
```bash
# Database
DATABASE_URL="postgresql://fireflow_app:password@localhost:5432/fireflow_staging"

# JWT & Auth
FIREFLOW_JWT_SECRET="<32+ char secret>"
JWT_REFRESH_SECRET="<32+ char secret>"
JWT_EXPIRY="900"
JWT_REFRESH_EXPIRY="604800"

# Server
NODE_ENV="staging"
PORT="3001"

# Public URLs (SEPARATE - critical for QR codes)
PUBLIC_API_URL="https://api.fireflow.pk"
PUBLIC_MENU_URL="https://menu.fireflow.pk"

# QR Security
QR_TABLE_SECRET="<64-char hex secret>"

# CORS - explicit allow-list for credentialed requests
ALLOWED_ORIGINS="https://app.fireflow.pk,https://menu.fireflow.pk,https://hq.fireflow.pk"

# Email (SMTP required in staging/production)
EMAIL_PROVIDER="smtp"
SMTP_HOST="smtp.example.com"
SMTP_PORT="587"
SMTP_SECURE="false"
SMTP_USER="user"
SMTP_PASSWORD="password"
SMTP_FROM="noreply@fireflow.pk"
SMTP_FROM_NAME="FireFlow"

# Audit
AUDIT_HMAC_KEY="<32+ char secret>"

# Rate limiting
RATE_LIMIT_WINDOW="900000"
RATE_LIMIT_MAX="100"

# Logging
LOG_LEVEL="INFO"
ENABLE_AUDIT_LOGS="true"
ENFORCE_RLS="true"
```

### Build-time Variables (Vite)
```bash
# For POS build (dist/)
VITE_API_URL="https://api.fireflow.pk"

# For QR-PWA build (public/pwa/)
VITE_API_URL="https://api.fireflow.pk"
VITE_SUPABASE_URL="https://xxx.supabase.co"  # Optional, legacy only
VITE_SUPABASE_ANON_KEY="xxx"                 # Optional, legacy only
```

## 3. PostgreSQL Roles: Migration vs Runtime

### Principle
**Running API must not have schema-changing privileges.** Migrations run with a separate elevated role.

### Roles
```sql
-- Migration role: used ONLY during deployment
CREATE ROLE fireflow_migrator WITH LOGIN PASSWORD 'migrator_password';
GRANT CREATE ON DATABASE fireflow_staging TO fireflow_migrator;
GRANT ALL ON SCHEMA public TO fireflow_migrator;

-- Runtime role: used by the running API
CREATE ROLE fireflow_app WITH LOGIN PASSWORD 'app_password';
GRANT CONNECT ON DATABASE fireflow_staging TO fireflow_app;
GRANT USAGE ON SCHEMA public TO fireflow_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO fireflow_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO fireflow_app;

-- Default privileges for future tables
ALTER DEFAULT PRIVILEGES IN SCHEMA public
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO fireflow_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
GRANT USAGE, SELECT ON SEQUENCES TO fireflow_app;
```

### Deployment Procedure
```bash
# 1. Run migrations with migration role
DATABASE_URL="postgresql://fireflow_migrator:...@localhost:5432/fireflow_staging" \
  npx prisma migrate deploy

# 2. Start API with runtime role
DATABASE_URL="postgresql://fireflow_app:...@localhost:5432/fireflow_staging" \
  NODE_ENV=staging node --import tsx src/api/server.ts
```

## 4. CORS Configuration

The `ALLOWED_ORIGINS` environment variable **must be explicitly set** in staging/production. It is a comma-separated list of origins allowed for credentialed cross-origin requests.

```bash
ALLOWED_ORIGINS="https://app.fireflow.pk,https://menu.fireflow.pk,https://hq.fireflow.pk"
```

- No wildcards (`*`) allowed with credentials
- Includes all frontend origins that send cookies/auth headers
- Socket.IO uses the same allow-list via `getAllowedOrigins()`

## 5. PM2 Process Management

```javascript
// ecosystem.config.cjs
module.exports = {
  apps: [
    {
      name: 'fireflow-api',
      script: 'node',
      args: '--import tsx src/api/server.ts',
      cwd: '/var/www/fireflow',
      env: {
        NODE_ENV: 'staging',
        PORT: 3001
      },
      instances: 1,
      autorestart: true,
      watch: false,
      max_memory_restart: '1G',
      error_file: '/var/log/fireflow/api-error.log',
      out_file: '/var/log/fireflow/api-out.log',
      log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
      kill_timeout: 5000,
      listen_timeout: 10000
    }
  ]
};
```

## 6. SIGTERM Handler (Graceful Shutdown)

Add to `src/api/server.ts` before `server.listen()`:

```typescript
// Graceful shutdown
const shutdown = async (signal: string) => {
  console.log(`[SHUTDOWN] Received ${signal}, closing server...`);
  
  // Stop accepting new connections
  server.close(async () => {
    console.log('[SHUTDOWN] HTTP server closed');
    
    // Close Socket.IO
    io.close(() => {
      console.log('[SHUTDOWN] Socket.IO closed');
    });
    
    // Disconnect Prisma
    await prisma.$disconnect();
    console.log('[SHUTDOWN] Prisma disconnected');
    
    process.exit(0);
  });
  
  // Force exit after 10s
  setTimeout(() => {
    console.error('[SHUTDOWN] Force exit after timeout');
    process.exit(1);
  }, 10000);
};

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
```

## 7. Electron Cloud-Client Mode: BLOCKER

**Status: DEFERRED — BLOCKER for desktop POS cloud deployment**

The Electron POS (`electron-main.cjs`) currently hardcodes `http://localhost:3001` for API and Socket.IO connections. Before deploying the desktop POS to cloud customers:

- [ ] Add configurable API URL (via app settings or env)
- [ ] Update Socket.IO client to use configured API host
- [ ] Verify CSP allows `wss://api.fireflow.pk`
- [ ] Test auto-updater with staged releases
- [ ] Verify printer integration works over network (not localhost)

**First staging validation MUST use browser POS at `app.fireflow.pk`.**

## 8. Verification Checklist

Before accepting real orders:

- [ ] Staff login at `app.fireflow.pk`
- [ ] Create dine-in order via POS
- [ ] KDS updates in real-time (Socket.IO)
- [ ] Scan table QR code → opens `menu.fireflow.pk`
- [ ] Place QR order → appears in POS approval queue
- [ ] Approve QR order → KDS receives it
- [ ] Track order status from customer phone
- [ ] Process payment → order closes
- [ ] Health endpoint returns healthy: `https://api.fireflow.pk/api/health`
- [ ] WebSocket connects: `wss://api.fireflow.pk/socket.io/`
- [ ] CORS works: browser DevTools shows no CORS errors

## 9. VPS Sizing (Hetzner)

| Server | vCPU | RAM | Storage | Price/mo (ex VAT) |
|--------|------|-----|---------|-------------------|
| CX23   | 2    | 4GB | 40GB SSD | ~$6.49 (check availability) |
| CX33   | 4    | 8GB | 80GB SSD | ~$9.99 |

**Recommendation**: Start with CX33 (8GB RAM) for staging to accommodate PostgreSQL + Node.js + Redis (if added) comfortably. Single VPS for all components initially.

## 10. Remaining Technical Debt (Not Blocking Staging)

- Legacy `pwa/` directory: retain until 30-day `qr_orders_queue` + Vercel analytics confirm zero usage
- Owner invitation Supabase Auth email delivery: unverified externally (separate issue)
- Supabase `qr_orders_queue` / `menu_items_cloud` / `menu_categories_cloud`: DEPRECATE after evidence