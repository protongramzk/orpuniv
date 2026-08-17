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

    const { data, error } =
      await supabase.auth.admin.createUser({
        email,
        password,
        email_confirm: true
      })

    if (error) {
      return c.json({
        ok: false,
        error: error.message
      }, 400)
    }

    const user = data.user

    const { data: profile, error: profileError } =
      await supabase
        .from('profiles')
        .insert({
          id: user.id,
          username,
          full_name: full_name ?? null
        })
        .select()
        .single()

    if (profileError) {
      await supabase.auth.admin.deleteUser(user.id)

      return c.json({
        ok: false,
        error: profileError.message
      }, 500)
    }

    return c.json({
      ok: true,
      user: {
        id: user.id,
        email: user.email
      },
      profile
    }, 201)

  } catch (error) {
    return c.json({
      ok: false,
      error: 'Invalid JSON body'
    }, 400)
  }
})

export default app
