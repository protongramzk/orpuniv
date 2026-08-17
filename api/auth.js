import { Hono } from 'hono'
import { createClient } from '@supabase/supabase-js'

const app = new Hono()

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
)

app.post('/register', async (c) => {
  try {
    const body = await c.req.json()

    const {
      email,
      password,
      username,
      full_name
    } = body

    if (!email || !password || !username) {
      return c.json({
        ok: false,
        error: 'email, password, and username are required'
      }, 400)
    }

    // Check username before creating Auth user
    const { data: existingUsername, error: usernameError } =
      await supabase
        .from('profiles')
        .select('id')
        .eq('username', username)
        .maybeSingle()

    if (usernameError) {
      return c.json({
        ok: false,
        error: usernameError.message
      }, 500)
    }

    if (existingUsername) {
      return c.json({
        ok: false,
        error: 'Username already taken'
      }, 409)
    }

    // Create Auth user.
    // Trigger will automatically create profiles row.
    const { data, error } =
      await supabase.auth.admin.createUser({
        email,
        password,
        email_confirm: true,

        user_metadata: {
          username,
          full_name: full_name ?? null
        }
      })

    if (error) {
      return c.json({
        ok: false,
        error: error.message
      }, 400)
    }

    return c.json({
      ok: true,
      message: 'Registration successful',
      user: {
        id: data.user.id,
        email: data.user.email,
        username
      }
    }, 201)

  } catch (error) {
    console.error(error)

    return c.json({
      ok: false,
      error: 'Invalid request body'
    }, 400)
  }
})
export default app
