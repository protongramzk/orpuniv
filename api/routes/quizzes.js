import { Hono } from 'hono'
import { createClient } from '@supabase/supabase-js'
import { requireAuth, verifyToken } from './auth.js'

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
 * Get current user from context or Authorization header
 */
async function getCurrentUser(c) {
  // Try from context (if middleware set it)
  let user = c.get('user')
  if (user) return user

  // Try from Authorization header
  const auth = c.req.header('Authorization') || ''
  const match = auth.match(/^Bearer\s+(.+)$/i)
  if (!match) return null

  user = await verifyToken(match[1])
  return user
}

/**
 * Check if user has admin role
 */
async function isAdmin(userId) {
  const { data, error } = await supabase
    .from('profiles')
    .select('role')
    .eq('id', userId)
    .single()

  if (error) return false
  return data?.role === 'admin'
}

/**
 * Generate signed URL for quiz file (valid 1 hour)
 */
async function getSignedUrl(filePath) {
  try {
    const { data, error } = await supabase
      .storage
      .from('quizzes')
      .createSignedUrl(filePath, 3600) // 1 hour expiration

    if (error) throw error
    return data.signedUrl
  } catch (err) {
    console.error('[getSignedUrl]', err.message)
    return null
  }
}

/**
 * Format quiz response
 */
function formatQuiz(quiz, includeFile = false) {
  const response = {
    id: quiz.id,
    title: quiz.title,
    slug: quiz.slug,
    description: quiz.description,
    category: quiz.category,
    time_limit_minutes: quiz.time_limit_minutes,
    passing_score: quiz.passing_score,
    is_published: quiz.is_published,
    created_by: quiz.created_by,
    created_at: quiz.created_at,
    updated_at: quiz.updated_at
  }

  if (includeFile) {
    response.file_url = `/api/quizzes/${quiz.id}/file`
  }

  return response
}

// ─────────────────────────────────────────────────────────────
// ROUTES
// ─────────────────────────────────────────────────────────────

/**
 * GET /api/quizzes
 * List all published quizzes (or all if admin)
 * Query: ?category=string&page=1&limit=10&search=string
 */
router.get('/', async (c) => {
  try {
    const category = c.req.query('category')
    const page = parseInt(c.req.query('page') || '1', 10)
    const limit = Math.min(parseInt(c.req.query('limit') || '10', 10), 100)
    const search = c.req.query('search')

    let query = supabase
      .from('quizzes')
      .select('*', { count: 'exact' })

    // Admin can see all, others only published
    const user = await getCurrentUser(c)
    if (!user || !(await isAdmin(user.user.id))) {
      query = query.eq('is_published', true)
    }

    // Filters
    if (category) {
      query = query.eq('category', category)
    }
    if (search) {
      query = query.or(`title.ilike.%${search}%,description.ilike.%${search}%`)
    }

    // Pagination
    const offset = (page - 1) * limit
    query = query
      .order('created_at', { ascending: false })
      .range(offset, offset + limit - 1)

    const { data, error, count } = await query

    if (error) {
      console.error('[GET /quizzes]', error.message)
      return c.json({ error: 'Failed to fetch quizzes' }, 500)
    }

    return c.json({
      data: data.map(q => formatQuiz(q, true)),
      pagination: {
        page,
        limit,
        total: count,
        pages: Math.ceil(count / limit)
      }
    }, 200)
  } catch (err) {
    console.error('[GET /quizzes]', err.message)
    return c.json({ error: err.message }, 500)
  }
})

/**
 * GET /api/quizzes/:id
 * Get single quiz detail
 */
router.get('/:id', async (c) => {
  try {
    const quizId = c.req.param('id')

    const { data: quiz, error } = await supabase
      .from('quizzes')
      .select(`
        *,
        creator:created_by(id, username, full_name)
      `)
      .eq('id', quizId)
      .single()

    if (error || !quiz) {
      console.error('[GET /:id]', error?.message)
      return c.json({ error: 'Quiz not found' }, 404)
    }

    // Check permission
    const user = await getCurrentUser(c)
    const isCreator = user && user.user.id === quiz.created_by
    const canView = quiz.is_published || isCreator || (user && await isAdmin(user.user.id))

    if (!canView) {
      return c.json({ error: 'Not authorized to view this quiz' }, 403)
    }

    return c.json({
      ...formatQuiz(quiz, true),
      creator: quiz.creator
    }, 200)
  } catch (err) {
    console.error('[GET /:id]', err.message)
    return c.json({ error: err.message }, 500)
  }
})

/**
 * POST /api/quizzes
 * Create new quiz (admin only)
 * Body: { title, slug, description?, category, file_path, time_limit_minutes, passing_score }
 */
router.post('/', async (c, next) => {
  await requireAuth(c, next)
}, async (c) => {
  try {
    const user = c.get('user')

    // Check admin role
    const admin = await isAdmin(user.user.id)
    if (!admin) {
      return c.json({ error: 'Only admins can create quizzes' }, 403)
    }

    const { title, slug, description, category, file_path, time_limit_minutes, passing_score } = await c.req.json()

    // Validate
    if (!title || !title.trim()) {
      return c.json({ error: 'Title is required and cannot be empty' }, 400)
    }
    if (!slug || !/^[a-z0-9-]+$/.test(slug)) {
      return c.json({ error: 'Invalid slug format (lowercase, numbers, hyphens only)' }, 400)
    }
    if (!file_path) {
      return c.json({ error: 'file_path is required' }, 400)
    }
    if (time_limit_minutes < 0) {
      return c.json({ error: 'time_limit_minutes must be >= 0' }, 400)
    }
    if (passing_score < 0 || passing_score > 100) {
      return c.json({ error: 'passing_score must be between 0-100' }, 400)
    }

    // Create quiz
    const { data, error } = await supabase
      .from('quizzes')
      .insert({
        title: title.trim(),
        slug,
        description: description?.trim() || null,
        category: category || 'General',
        file_path,
        time_limit_minutes: time_limit_minutes || 0,
        passing_score: passing_score || 70.00,
        is_published: false,
        created_by: user.user.id
      })
      .select()
      .single()

    if (error) {
      console.error('[POST /]', error.message)
      if (error.message.includes('duplicate key')) {
        return c.json({ error: 'Slug already exists' }, 409)
      }
      return c.json({ error: error.message }, 400)
    }

    return c.json(formatQuiz(data), 201)
  } catch (err) {
    console.error('[POST /]', err.message)
    return c.json({ error: err.message }, 500)
  }
})

/**
 * PATCH /api/quizzes/:id
 * Update quiz (creator or admin only)
 */
router.patch('/:id', async (c, next) => {
  await requireAuth(c, next)
}, async (c) => {
  try {
    const user = c.get('user')
    const quizId = c.req.param('id')

    // Get existing quiz
    const { data: quiz, error: fetchError } = await supabase
      .from('quizzes')
      .select('created_by')
      .eq('id', quizId)
      .single()

    if (fetchError || !quiz) {
      return c.json({ error: 'Quiz not found' }, 404)
    }

    // Check permission
    const isCreator = user.user.id === quiz.created_by
    const admin = await isAdmin(user.user.id)

    if (!isCreator && !admin) {
      return c.json({ error: 'Not authorized to update this quiz' }, 403)
    }

    const updateData = await c.req.json()

    // Validate fields if present
    if ('title' in updateData && !updateData.title?.trim()) {
      return c.json({ error: 'Title cannot be empty' }, 400)
    }
    if ('slug' in updateData && !/^[a-z0-9-]+$/.test(updateData.slug)) {
      return c.json({ error: 'Invalid slug format' }, 400)
    }
    if ('time_limit_minutes' in updateData && updateData.time_limit_minutes < 0) {
      return c.json({ error: 'time_limit_minutes must be >= 0' }, 400)
    }
    if ('passing_score' in updateData && (updateData.passing_score < 0 || updateData.passing_score > 100)) {
      return c.json({ error: 'passing_score must be 0-100' }, 400)
    }

    // Prepare update
    const toUpdate = {}
    if ('title' in updateData) toUpdate.title = updateData.title.trim()
    if ('slug' in updateData) toUpdate.slug = updateData.slug
    if ('description' in updateData) toUpdate.description = updateData.description?.trim() || null
    if ('category' in updateData) toUpdate.category = updateData.category
    if ('file_path' in updateData) toUpdate.file_path = updateData.file_path
    if ('time_limit_minutes' in updateData) toUpdate.time_limit_minutes = updateData.time_limit_minutes
    if ('passing_score' in updateData) toUpdate.passing_score = updateData.passing_score
    if ('is_published' in updateData) toUpdate.is_published = updateData.is_published

    const { data, error } = await supabase
      .from('quizzes')
      .update(toUpdate)
      .eq('id', quizId)
      .select()
      .single()

    if (error) {
      console.error('[PATCH /:id]', error.message)
      if (error.message.includes('duplicate key')) {
        return c.json({ error: 'Slug already exists' }, 409)
      }
      return c.json({ error: error.message }, 400)
    }

    return c.json(formatQuiz(data), 200)
  } catch (err) {
    console.error('[PATCH /:id]', err.message)
    return c.json({ error: err.message }, 500)
  }
})

/**
 * DELETE /api/quizzes/:id
 * Delete quiz (creator or admin only)
 */
router.delete('/:id', async (c, next) => {
  await requireAuth(c, next)
}, async (c) => {
  try {
    const user = c.get('user')
    const quizId = c.req.param('id')

    // Get quiz
    const { data: quiz, error: fetchError } = await supabase
      .from('quizzes')
      .select('id, created_by')
      .eq('id', quizId)
      .single()

    if (fetchError || !quiz) {
      return c.json({ error: 'Quiz not found' }, 404)
    }

    // Check permission
    const isCreator = user.user.id === quiz.created_by
    const admin = await isAdmin(user.user.id)

    if (!isCreator && !admin) {
      return c.json({ error: 'Not authorized to delete this quiz' }, 403)
    }

    // Delete quiz
    const { error: deleteError } = await supabase
      .from('quizzes')
      .delete()
      .eq('id', quizId)

    if (deleteError) {
      console.error('[DELETE /:id]', deleteError.message)
      return c.json({ error: deleteError.message }, 400)
    }

    return c.json({ message: 'Quiz deleted successfully' }, 200)
  } catch (err) {
    console.error('[DELETE /:id]', err.message)
    return c.json({ error: err.message }, 500)
  }
})

/**
 * GET /api/quizzes/:id/file
 * Get signed URL for quiz file (requires auth)
 * WAJIB AUTH untuk download file quiz
 */
router.get('/:id/file', async (c, next) => {
  await requireAuth(c, next)
}, async (c) => {
  try {
    const quizId = c.req.param('id')

    // Get quiz to check access
    const { data: quiz, error: fetchError } = await supabase
      .from('quizzes')
      .select('id, file_path, is_published, created_by')
      .eq('id', quizId)
      .single()

    if (fetchError || !quiz) {
      return c.json({ error: 'Quiz not found' }, 404)
    }

    // Check permission
    const user = c.get('user')
    const isCreator = user.user.id === quiz.created_by
    const admin = await isAdmin(user.user.id)
    const canAccess = quiz.is_published || isCreator || admin

    if (!canAccess) {
      return c.json({ error: 'Not authorized to access this quiz file' }, 403)
    }

    // Generate signed URL
    const signedUrl = await getSignedUrl(quiz.file_path)
    if (!signedUrl) {
      return c.json({ error: 'Failed to generate file URL' }, 500)
    }

    return c.json({
      id: quiz.id,
      file_url: signedUrl,
      expires_in: 3600 // 1 hour
    }, 200)
  } catch (err) {
    console.error('[GET /:id/file]', err.message)
    return c.json({ error: err.message }, 500)
  }
})

export default router
