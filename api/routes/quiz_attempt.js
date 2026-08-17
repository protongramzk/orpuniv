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
  let user = c.get('user')
  if (user) return user

  const auth = c.req.header('Authorization') || ''
  const match = auth.match(/^Bearer\s+(.+)$/i)
  if (!match) return null

  user = await verifyToken(match[1])
  return user
}

/**
 * Check if user is admin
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
 * Score attempt berdasarkan answers_detail
 * answers_detail: { question_id: { answer: string, correct: boolean }, ... }
 */
function calculateScore(answersDetail, totalQuestions) {
  if (!answersDetail || totalQuestions === 0) return 0

  const correctCount = Object.values(answersDetail).filter(a => a.correct === true).length
  return Math.round((correctCount / totalQuestions) * 100 * 100) / 100 // 2 decimal places
}

/**
 * Format attempt response
 */
function formatAttempt(attempt, includeAnswers = false) {
  const response = {
    id: attempt.id,
    user_id: attempt.user_id,
    quiz_id: attempt.quiz_id,
    score: attempt.score,
    passed: attempt.passed,
    total_questions: attempt.total_questions,
    correct_answers: attempt.correct_answers,
    duration_seconds: attempt.duration_seconds,
    completed_at: attempt.completed_at
  }

  if (includeAnswers) {
    response.answers_detail = attempt.answers_detail
  }

  return response
}

// ─────────────────────────────────────────────────────────────
// ROUTES
// ─────────────────────────────────────────────────────────────

/**
 * POST /api/quizzes/:id/attempt
 * Submit quiz attempt dengan scoring
 * Body: {
 *   answers: { question_id: { answer: string, correct: boolean }, ... },
 *   duration_seconds: number
 * }
 */
router.post('/quizzes/:id/attempt', async (c, next) => {
  await requireAuth(c, next)
}, async (c) => {
  try {
    const user = c.get('user')
    const quizId = c.req.param('id')
    const { answers, duration_seconds } = await c.req.json()

    // Validate input
    if (!answers || typeof answers !== 'object') {
      return c.json({ error: 'Invalid answers format' }, 400)
    }

    // Get quiz
    const { data: quiz, error: quizError } = await supabase
      .from('quizzes')
      .select('id, passing_score, is_published')
      .eq('id', quizId)
      .single()

    if (quizError || !quiz) {
      return c.json({ error: 'Quiz not found' }, 404)
    }

    // Check access (published or creator/admin)
    const { data: quizFull } = await supabase
      .from('quizzes')
      .select('created_by')
      .eq('id', quizId)
      .single()

    const isCreator = user.user.id === quizFull.created_by
    const admin = await isAdmin(user.user.id)
    const canTake = quiz.is_published || isCreator || admin

    if (!canTake) {
      return c.json({ error: 'Quiz not accessible' }, 403)
    }

    // Calculate stats
    const totalQuestions = Object.keys(answers).length
    const correctAnswers = Object.values(answers).filter(a => a.correct === true).length
    const score = calculateScore(answers, totalQuestions)
    const passed = score >= quiz.passing_score

    // Validate data integrity
    if (totalQuestions === 0) {
      return c.json({ error: 'No questions answered' }, 400)
    }
    if (duration_seconds !== undefined && duration_seconds < 0) {
      return c.json({ error: 'duration_seconds must be >= 0' }, 400)
    }

    // Create attempt
    const { data: attempt, error: attemptError } = await supabase
      .from('quiz_attempts')
      .insert({
        user_id: user.user.id,
        quiz_id: quizId,
        score,
        passed,
        total_questions: totalQuestions,
        correct_answers: correctAnswers,
        answers_detail: answers,
        duration_seconds: duration_seconds || null,
        completed_at: new Date().toISOString()
      })
      .select()
      .single()

    if (attemptError) {
      console.error('[POST /quizzes/:id/attempt]', attemptError.message)
      return c.json({ error: attemptError.message }, 400)
    }

    return c.json({
      message: passed ? 'Quiz passed!' : 'Quiz completed',
      attempt: {
        ...formatAttempt(attempt),
        answers_detail: answers // Include answers in response
      }
    }, 201)
  } catch (err) {
    console.error('[POST /quizzes/:id/attempt]', err.message)
    return c.json({ error: err.message }, 500)
  }
})

/**
 * GET /api/attempts
 * Get user's own attempts (or all if admin)
 * Query: ?page=1&limit=10&quiz_id=uuid
 */
router.get('/', async (c, next) => {
  await requireAuth(c, next)
}, async (c) => {
  try {
    const user = c.get('user')
    const page = parseInt(c.req.query('page') || '1', 10)
    const limit = Math.min(parseInt(c.req.query('limit') || '10', 10), 100)
    const quizId = c.req.query('quiz_id')

    let query = supabase
      .from('quiz_attempts')
      .select('*', { count: 'exact' })

    // Regular user: only own attempts
    // Admin: all attempts
    const admin = await isAdmin(user.user.id)
    if (!admin) {
      query = query.eq('user_id', user.user.id)
    }

    // Filter by quiz if provided
    if (quizId) {
      query = query.eq('quiz_id', quizId)
    }

    // Pagination
    const offset = (page - 1) * limit
    query = query
      .order('completed_at', { ascending: false })
      .range(offset, offset + limit - 1)

    const { data, error, count } = await query

    if (error) {
      console.error('[GET /attempts]', error.message)
      return c.json({ error: 'Failed to fetch attempts' }, 500)
    }

    return c.json({
      data: data.map(a => formatAttempt(a, false)), // Don't include answers in list
      pagination: {
        page,
        limit,
        total: count,
        pages: Math.ceil(count / limit)
      }
    }, 200)
  } catch (err) {
    console.error('[GET /attempts]', err.message)
    return c.json({ error: err.message }, 500)
  }
})

/**
 * GET /api/attempts/:id
 * Get single attempt detail (user's own atau admin)
 */
router.get('/:id', async (c, next) => {
  await requireAuth(c, next)
}, async (c) => {
  try {
    const user = c.get('user')
    const attemptId = c.req.param('id')

    // Get attempt with quiz info
    const { data: attempt, error } = await supabase
      .from('quiz_attempts')
      .select(`
        *,
        quiz:quiz_id(id, title, slug, passing_score)
      `)
      .eq('id', attemptId)
      .single()

    if (error || !attempt) {
      console.error('[GET /:id]', error?.message)
      return c.json({ error: 'Attempt not found' }, 404)
    }

    // Check permission
    const isOwner = user.user.id === attempt.user_id
    const admin = await isAdmin(user.user.id)

    if (!isOwner && !admin) {
      return c.json({ error: 'Not authorized to view this attempt' }, 403)
    }

    return c.json({
      ...formatAttempt(attempt, true), // Include answers detail
      quiz: attempt.quiz
    }, 200)
  } catch (err) {
    console.error('[GET /:id]', err.message)
    return c.json({ error: err.message }, 500)
  }
})

/**
 * GET /api/quizzes/:id/attempts
 * Get all attempts for a quiz (creator atau admin)
 * Query: ?page=1&limit=10
 */
router.get('/quizzes/:id/attempts', async (c, next) => {
  await requireAuth(c, next)
}, async (c) => {
  try {
    const user = c.get('user')
    const quizId = c.req.param('id')
    const page = parseInt(c.req.query('page') || '1', 10)
    const limit = Math.min(parseInt(c.req.query('limit') || '10', 10), 100)

    // Get quiz to check access
    const { data: quiz, error: quizError } = await supabase
      .from('quizzes')
      .select('created_by')
      .eq('id', quizId)
      .single()

    if (quizError || !quiz) {
      return c.json({ error: 'Quiz not found' }, 404)
    }

    // Check permission (creator atau admin)
    const isCreator = user.user.id === quiz.created_by
    const admin = await isAdmin(user.user.id)

    if (!isCreator && !admin) {
      return c.json({ error: 'Not authorized to view quiz attempts' }, 403)
    }

    // Get attempts
    let query = supabase
      .from('quiz_attempts')
      .select(`
        *,
        user:user_id(id, username, full_name)
      `, { count: 'exact' })
      .eq('quiz_id', quizId)

    const offset = (page - 1) * limit
    query = query
      .order('completed_at', { ascending: false })
      .range(offset, offset + limit - 1)

    const { data, error, count } = await query

    if (error) {
      console.error('[GET /quizzes/:id/attempts]', error.message)
      return c.json({ error: 'Failed to fetch attempts' }, 500)
    }

    return c.json({
      quiz_id: quizId,
      data: data.map(a => ({
        ...formatAttempt(a, false),
        user: a.user
      })),
      pagination: {
        page,
        limit,
        total: count,
        pages: Math.ceil(count / limit)
      },
      stats: {
        total_attempts: count,
        avg_score: data.length > 0
          ? Math.round(data.reduce((sum, a) => sum + a.score, 0) / data.length * 100) / 100
          : 0,
        pass_rate: count > 0
          ? Math.round(data.filter(a => a.passed).length / count * 100)
          : 0
      }
    }, 200)
  } catch (err) {
    console.error('[GET /quizzes/:id/attempts]', err.message)
    return c.json({ error: err.message }, 500)
  }
})

export default router
