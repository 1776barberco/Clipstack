import { createHash, createPublicKey, verify } from 'node:crypto'
import { NextResponse, type NextRequest } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { plaidClient } from '@/lib/plaid'

export const dynamic = 'force-dynamic'

const MAX_AGE_SECONDS = 5 * 60

// https://plaid.com/docs/api/webhooks/webhook-verification/
async function isSignedByPlaid(token: string, body: string) {
  const [header, claims, signature] = token.split('.')
  const { alg, kid } = JSON.parse(Buffer.from(header, 'base64url').toString())
  if (alg !== 'ES256') return false

  const { data: { key } } = await plaidClient.webhookVerificationKeyGet({ key_id: kid })
  const validSignature = verify(
    'sha256',
    Buffer.from(`${header}.${claims}`),
    { key: createPublicKey({ key: { ...key }, format: 'jwk' }), dsaEncoding: 'ieee-p1363' },
    Buffer.from(signature, 'base64url')
  )
  if (!validSignature) return false

  const { iat, request_body_sha256: bodyHash } = JSON.parse(Buffer.from(claims, 'base64url').toString())
  return iat >= Date.now() / 1000 - MAX_AGE_SECONDS && bodyHash === createHash('sha256').update(body).digest('hex')
}

// A failure is answered with 500, so that Plaid sends the webhook again
function notSaved(error: { message: string }) {
  console.error('Plaid webhook could not be saved:', error.message)
  return NextResponse.json({ error: 'Webhook could not be saved' }, { status: 500 })
}

export async function POST(request: NextRequest) {
  const body = await request.text()
  const verified = await isSignedByPlaid(request.headers.get('plaid-verification') ?? '', body).catch((error) => {
    console.error('Plaid webhook verification failed:', error instanceof Error ? error.message : 'unknown error')
    return false
  })
  if (!verified) return NextResponse.json({ error: 'Invalid signature' }, { status: 401 })

  const payload = JSON.parse(body)
  // Plaid has no user session, so the row can only be changed with the service role
  const items = () => createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!).from('plaid_items')

  if (payload.webhook_code === 'ERROR') {
    const { error } = await items()
      .update({
        status: 'error',
        error_code: payload.error?.error_code ?? null,
        error_message: payload.error?.error_message ?? null,
      })
      .eq('plaid_item_id', payload.item_id)
    if (error) return notSaved(error)
  }

  if (payload.webhook_code === 'USER_PERMISSION_REVOKED') {
    const { error } = await items()
      .update({ status: 'revoked' })
      .eq('plaid_item_id', payload.item_id)
    if (error) return notSaved(error)
  }

  // TRANSACTIONS updates are acknowledged here. Authenticated users can pull the
  // new cursor data via POST /api/plaid/sync; a service-role background worker can
  // call the same sync logic later without adding money-movement capability.
  return NextResponse.json({ received: true })
}
