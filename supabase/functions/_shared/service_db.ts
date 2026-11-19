// Acesso a base de dados com a chave de servico (so nas Edge Functions; a
// chave nunca sai do servidor) e o utilizador da sessao.

const URL_BASE = Deno.env.get('SUPABASE_URL') ?? ''
const SERVICE = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''

const headers = (extra: Record<string, string> = {}) => ({
  apikey: SERVICE,
  Authorization: `Bearer ${SERVICE}`,
  'Content-Type': 'application/json',
  ...extra,
})

export async function rpc(fn: string, args: Record<string, unknown>): Promise<unknown> {
  const r = await fetch(`${URL_BASE}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(10000),
  })
  if (!r.ok) throw new Error(`rpc ${fn} ${r.status}`)
  const text = await r.text()
  return text ? JSON.parse(text) : null
}

export async function select<T>(path: string): Promise<T[]> {
  const r = await fetch(`${URL_BASE}/rest/v1/${path}`, {
    headers: headers(),
    signal: AbortSignal.timeout(10000),
  })
  if (!r.ok) throw new Error(`select ${path.split('?')[0]} ${r.status}`)
  return await r.json() as T[]
}

/** Id do utilizador da sessao (Authorization: Bearer <jwt>), ou null. */
export async function sessionUser(req: Request): Promise<string | null> {
  const auth = req.headers.get('Authorization')
  if (!auth?.startsWith('Bearer ')) return null
  try {
    const r = await fetch(`${URL_BASE}/auth/v1/user`, {
      headers: { Authorization: auth, apikey: Deno.env.get('SUPABASE_ANON_KEY') ?? '' },
      signal: AbortSignal.timeout(4000),
    })
    if (!r.ok) return null
    const user = await r.json()
    return typeof user?.id === 'string' ? user.id : null
  } catch {
    return null
  }
}
