import { EventRoom } from './durableObjects/EventRoom'
import { createEvent, endEvent, getEvent, updateEvent } from './handlers/events'
import {
  getSystemTokenStatus,
  handleSystemAuthCallback,
  initiateSystemAuth
} from './handlers/systemAuth'
import { handlePhotoUpload } from './handlers/upload'
import type { Env } from './types'
import { toFolderId } from './utils/eventId'

export { EventRoom }

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const allowedOrigin = getAllowedOrigin(request, env)
    const corsHeaders: Record<string, string> = {
      'Access-Control-Allow-Origin': allowedOrigin,
      'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Requested-With',
      'Access-Control-Max-Age': '86400',
    }

    if (allowedOrigin !== '*') {
      corsHeaders['Access-Control-Allow-Credentials'] = 'true'
    }

    try {
      return await route(request, env, corsHeaders)
    } catch (error) {
      // 沒有 CORS header 的 500 在瀏覽器端只會顯示成網路錯誤
      console.error('Unhandled error:', error)
      return new Response(
        JSON.stringify({ error: 'INTERNAL_ERROR', message: '伺服器發生錯誤，請稍後再試' }),
        { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }
  },
}

async function route(
  request: Request,
  env: Env,
  corsHeaders: Record<string, string>
): Promise<Response> {
  const url = new URL(request.url)

  // Handle preflight
  if (request.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders })
  }

  // Health check
  if (url.pathname === '/health') {
    return new Response(
      JSON.stringify({ status: 'ok', timestamp: Date.now() }),
      {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      }
    )
  }

  // Admin: System OAuth authorization
  if (url.pathname === '/admin/auth/google' && request.method === 'GET') {
    return await initiateSystemAuth(request, env)
  }

  // Admin: System OAuth callback
  if (url.pathname === '/admin/auth/google/callback' && request.method === 'GET') {
    return await handleSystemAuthCallback(request, env)
  }

  // Admin: Check system token status
  if (url.pathname === '/admin/token/status' && request.method === 'GET') {
    return await getSystemTokenStatus(env)
  }

  // POST /upload - Upload photo to Google Drive
  if (url.pathname === '/upload' && request.method === 'POST') {
    const response = await handlePhotoUpload(request, env)
    return addCorsHeaders(response, corsHeaders)
  }

  // POST /events - Create event
  if (url.pathname === '/events' && request.method === 'POST') {
    const response = await createEvent(request, env)
    return addCorsHeaders(response, corsHeaders)
  }

  // GET /events/:activityId - Get event
  // Match encrypted ID (Base64 URL safe: A-Z a-z 0-9 - _)
  const eventMatch = url.pathname.match(/^\/events\/([a-zA-Z0-9-_]+)$/)
  if (eventMatch && request.method === 'GET') {
    const response = await getEvent(eventMatch[1], env)
    return addCorsHeaders(response, corsHeaders)
  }

  // PATCH /events/:activityId - Update event (host only)
  if (eventMatch && request.method === 'PATCH') {
    const response = await updateEvent(eventMatch[1], request, env)
    return addCorsHeaders(response, corsHeaders)
  }

  // DELETE /events/:activityId - End event (host only)
  if (eventMatch && request.method === 'DELETE') {
    const response = await endEvent(eventMatch[1], env, request.headers.get('Authorization'))
    return addCorsHeaders(response, corsHeaders)
  }

  // WebSocket upgrade - GET /events/:activityId/ws
  const wsMatch = url.pathname.match(/^\/events\/([a-zA-Z0-9-_]+)\/ws$/)
  if (wsMatch && request.headers.get('Upgrade') === 'websocket') {
    const activityId = wsMatch[1]

    // Check Origin for WebSocket connections using the same logic as HTTP requests
    const origin = request.headers.get('Origin') || ''
    const allowedOrigin = getAllowedOrigin(request, env)

    if (origin && allowedOrigin === '*') {
      return new Response('Origin not allowed', { status: 403, headers: corsHeaders })
    }

    // Decrypt ID to get internal Drive Folder ID
    const internalId = await toFolderId(activityId, env)

    if (!internalId) {
      return new Response('Invalid activity ID', { status: 400, headers: corsHeaders })
    }

    const durableObjectId = env.EVENT_ROOM.idFromName(internalId)
    const stub = env.EVENT_ROOM.get(durableObjectId)

    // Add driveFolderId to request URL for auto-restart
    const wsUrl = new URL(request.url)
    wsUrl.searchParams.set('driveFolderId', internalId)
    const requestWithFolderId = new Request(wsUrl.toString(), request)

    return stub.fetch(requestWithFolderId)
  }

  return new Response('Not found', { status: 404, headers: corsHeaders })
}

function getAllowedOrigin(request: Request, env: Env): string {
  const origin = request.headers.get('Origin') || ''
  const allowedOrigins = env.CORS_ALLOWED_ORIGINS?.split(',').map(o => o.trim()) || [
    'http://localhost:3000',
  ]

  // Check for exact match first
  if (allowedOrigins.includes(origin)) {
    return origin
  }



  // If no origin header or not allowed, return '*' for public endpoints
  // This allows the request to go through but without credentials
  return '*'
}

function addCorsHeaders(response: Response, corsHeaders: Record<string, string>): Response {
  const newHeaders = new Headers(response.headers)
  for (const [key, value] of Object.entries(corsHeaders)) {
    newHeaders.set(key, value)
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: newHeaders,
  })
}
