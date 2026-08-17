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

    const { email, password, username, full_name } = body

    if (!email || !password || !username) {
      return c.json({
        ok: false,
        error: 'email, password, and username are required'
      }, 400)
    }

    const { data, error } = await supabase.auth.admin.createUser({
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

    const userId = data.user.id

    const { data: profile, error: profileError } = await supabase
      .from('profiles')
      .insert({
        id: userId,
        username,
        full_name: full_name ?? null
      })
      .select()
      .single()

    if (profileError) {
      // Hapus user Auth kalau pembuatan profile gagal
      await supabase.auth.admin.deleteUser(userId)

      return c.json({
        ok: false,
        error: profileError.message
      }, 500)
    }

    return c.json({
      ok: true,
      user: {
        id: userId,
        email: data.user.email
      },
      profile
    }, 201)

  } catch (error) {
    return c.json({
      ok: false,
      error: 'Invalid request body'
    }, 400)
  }
})

export default app
