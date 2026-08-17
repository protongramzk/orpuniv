import { Hono } from 'hono'
import { createClient } from '@supabase/supabase-js'
import { validator } from 'hono/validator'

const router = new Hono()

// ─────────────────────────────────────────────────────────────
// SUPABASE CLIENT
// ─────────────────────────────────────────────────────────────

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
  {
    auth: {
      autoRefreshToken: false,
      persistSession: false
    }
  }
)

// ─────────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────────

/**
 * Extract & verify JWT token from Authorization header
 * @param {string} token - JWT token
 * @returns {Promise<{user: object, session: object} | null>}
 */
async function verifyToken(token) {
  try {
    const { data, error } = await supabase.auth.getUser(token)
    if (error) throw error
    return data
  } catch (err) {
    console.error('[verifyToken]', err.message)
    return null
  }
}

/**
 * Extract token from Authorization header
 * Format: "Bearer <token>"
 */
function getTokenFromHeader(c) {
  const auth = c.req.header('Authorization') || ''
  const match = auth.match(/^Bearer\s+(.+)$/i)
  return match ? match[1] : null
}

/**
 * Middleware: Require valid JWT token
 */
export async function requireAuth(c, next) {
  const token = getTokenFromHeader(c)

  if (!token) {
    return c.json({ error: 'Missing Authorization token' }, 401)
  }

  const user = await verifyToken(token)
  if (!user) {
    return c.json({ error: 'Invalid or expired token' }, 401)
  }

  c.set('user', user)
  c.set('token', token)
  await next()
}

// ─────────────────────────────────────────────────────────────
// VALIDATORS
// ─────────────────────────────────────────────────────────────

const registerSchema = {
  email: (val) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val) ? val : undefined,
  password: (val) => val && val.length >= 8 ? val : undefined,
  username: (val) => /^[a-zA-Z0-9_]{3,}$/.test(val) ? val : undefined,
  full_name: (val) => val && val.trim().length > 0 ? val.trim() : undefined
}

const loginSchema = {
  email: (val) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val) ? val : undefined,
  password: (val) => val && val.length > 0 ? val : undefined
}

// ─────────────────────────────────────────────────────────────
// ROUTES
// ─────────────────────────────────────────────────────────────

/**
 * POST /api/auth/register
 * Register new user + create profile
 */
router.post('/register', validator('json', (value) => {
  if (!value.email || !value.password || !value.username) {
    throw new Error('Missing required fields: email, password, username')
  }
  return value
}), async (c) => {
  try {
    const { email, password, username, full_name } = await c.req.json()

    // Validate
    if (!registerSchema.email(email)) {
      return c.json({ error: 'Invalid email format' }, 400)
    }
    if (!registerSchema.password(password)) {
      return c.json({ error: 'Password must be at least 8 characters' }, 400)
    }
    if (!registerSchema.username(username)) {
      return c.json({ error: 'Username must be 3+ chars, alphanumeric + underscore only' }, 400)
    }

    // 1. Create Auth user
    const { data: authData, error: authError } = await supabase.auth.admin.createUser({
      email,
      password,
      email_confirm: true
    })

    if (authError) {
      console.error('[register] Auth error:', authError.message)
      if (authError.message.includes('already registered')) {
        return c.json({ error: 'Email already registered' }, 409)
      }
      return c.json({ error: authError.message }, 400)
    }

    // 2. Create Profile
    const { error: profileError } = await supabase
      .from('profiles')
      .insert({
        id: authData.user.id,
        username,
        full_name: full_name || null,
        role: 'user'
      })

    if (profileError) {
      console.error('[register] Profile error:', profileError.message)

      // Cleanup: Delete auth user if profile creation fails
      await supabase.auth.admin.deleteUser(authData.user.id)

      if (profileError.message.includes('duplicate key')) {
        return c.json({ error: 'Username already taken' }, 409)
      }
      return c.json({ error: 'Failed to create profile' }, 500)
    }

    return c.json({
      message: 'Registration successful',
      user: {
        id: authData.user.id,
        email: authData.user.email,
        username
      }
    }, 201)
  } catch (err) {
    console.error('[register]', err.message)
    return c.json({ error: err.message }, 500)
  }
})

/**
 * POST /api/auth/login
 * Login user, return JWT token
 */
router.post('/login', async (c) => {
  try {
    const { email, password } = await c.req.json()

    if (!loginSchema.email(email) || !loginSchema.password(password)) {
      return c.json({ error: 'Invalid email or password' }, 400)
    }

    // Sign in user
    const { data, error } = await supabase.auth.signInWithPassword({
      email,
      password
    })

    if (error) {
      console.error('[login] Auth error:', error.message)
      return c.json({ error: 'Invalid credentials' }, 401)
    }

    // Fetch profile
    const { data: profile, error: profileError } = await supabase
      .from('profiles')
      .select('id, username, full_name, role')
      .eq('id', data.user.id)
      .single()

    if (profileError) {
      console.error('[login] Profile fetch error:', profileError.message)
      return c.json({ error: 'User profile not found' }, 500)
    }

    return c.json({
      message: 'Login successful',
      session: {
        access_token: data.session.access_token,
        refresh_token: data.session.refresh_token,
        expires_in: data.session.expires_in,
        expires_at: data.session.expires_at
      },
      user: {
        id: data.user.id,
        email: data.user.email,
        ...profile
      }
    }, 200)
  } catch (err) {
    console.error('[login]', err.message)
    return c.json({ error: err.message }, 500)
  }
})

/**
 * POST /api/auth/refresh
 * Refresh access token using refresh_token
 */
router.post('/refresh', async (c) => {
  try {
    const { refresh_token } = await c.req.json()

    if (!refresh_token) {
      return c.json({ error: 'Missing refresh_token' }, 400)
    }

    const { data, error } = await supabase.auth.refreshSession({
      refresh_token
    })

    if (error) {
      console.error('[refresh] Error:', error.message)
      return c.json({ error: 'Failed to refresh token' }, 401)
    }

    return c.json({
      session: {
        access_token: data.session.access_token,
        refresh_token: data.session.refresh_token,
        expires_in: data.session.expires_in,
        expires_at: data.session.expires_at
      }
    }, 200)
  } catch (err) {
    console.error('[refresh]', err.message)
    return c.json({ error: err.message }, 500)
  }
})

/**
 * GET /api/auth/me
 * Get current user info (requires auth)
 */
router.get('/me', async (c, next) => {
  await requireAuth(c, next)
}, async (c) => {
  try {
    const user = c.get('user')

    // Fetch full profile
    const { data: profile, error } = await supabase
      .from('profiles')
      .select('id, username, full_name, role, created_at')
      .eq('id', user.user.id)
      .single()

    if (error) {
      console.error('[me] Profile fetch error:', error.message)
      return c.json({ error: 'Profile not found' }, 404)
    }

    return c.json({
      user: {
        id: user.user.id,
        email: user.user.email,
        ...profile
      }
    }, 200)
  } catch (err) {
    console.error('[me]', err.message)
    return c.json({ error: err.message }, 500)
  }
})

/**
 * POST /api/auth/logout
 * Logout user (client-side token invalidation)
 * Token invalidation happens on client; server just acknowledges
 */
router.post('/logout', async (c, next) => {
  await requireAuth(c, next)
}, async (c) => {
  return c.json({ message: 'Logout successful' }, 200)
})

export default router
export { getTokenFromHeader, verifyToken }
