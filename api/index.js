import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { logger } from 'hono/logger'
import { secureHeaders } from 'hono/secure-headers'

import authRoutes from './routes/auth.js'
import quizzesRoutes from './routes/quizzes.js'
import attemptRoutes from './routes/quiz_attempt.js'

const app = new Hono()

// ─────────────────────────────────────────────────────────────
// MIDDLEWARE
// ─────────────────────────────────────────────────────────────

// Logging
app.use(logger())

// Security headers
app.use(secureHeaders())

// CORS
app.use(cors({
  origin: process.env.ALLOWED_ORIGINS?.split(',') || ['http://localhost:3000'],
  credentials: true,
  allowMethods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization'],
  maxAge: 86400
}))

// ─────────────────────────────────────────────────────────────
// GLOBAL ERROR HANDLER
// ─────────────────────────────────────────────────────────────

app.onError((err, c) => {
  console.error('[ERROR]', err.message, err.stack)

  if (err.status) {
    return c.json({
      error: err.message,
      code: err.status
    }, err.status)
  }

  return c.json({
    error: 'Internal Server Error',
    code: 500
  }, 500)
})

// ─────────────────────────────────────────────────────────────
// HEALTH CHECK
// ─────────────────────────────────────────────────────────────

app.get('/', (c) => c.json({
  status: 'ok',
  service: 'orpuniv-api',
  version: '1.0.0'
}))

app.get('/health', (c) => c.json({ status: 'healthy' }))

// ─────────────────────────────────────────────────────────────
// ROUTES
// ─────────────────────────────────────────────────────────────

// Auth routes (public)
app.route('/api/auth', authRoutes)

// Quiz routes (public GET, protected POST/PATCH/DELETE)
app.route('/api/quizzes', quizzesRoutes)

// Attempt routes (protected)
app.route('/api/attempts', attemptRoutes)

// ─────────────────────────────────────────────────────────────
// 404 FALLBACK
// ─────────────────────────────────────────────────────────────

app.notFound((c) => c.json({
  error: 'Not Found',
  code: 404
}, 404))

export default app
