// So para as partilhas com capas (VITE_EXPORT_COVERS=true; por omissao o site
// nao o chama). Era um proxy aberto: ia buscar qualquer URL. Agora so os
// servicos de capas que o site usa.
const ALLOWED_HOSTS = new Set([
  'artworks.thetvdb.com', 'static.tvmaze.com', 'image.tmdb.org',
  'covers.openlibrary.org', 'books.google.com', 'books.googleusercontent.com',
  'upload.wikimedia.org', 'images.igdb.com', 'media.rawg.io',
  'cdn.akamai.steamstatic.com', 'cdn.cloudflare.steamstatic.com',
  'shared.cloudflare.steamstatic.com', 'cdn.steamstatic.com',
  'shared.akamai.steamstatic.com', 'steamcdn-a.akamaihd.net',
])

export default async function handler(req, res) {
  const { url } = req.query
  if (!url || typeof url !== 'string') return res.status(400).end()
  let parsed
  try { parsed = new URL(url) } catch { return res.status(400).end() }
  if (parsed.protocol !== 'https:' || !ALLOWED_HOSTS.has(parsed.hostname)) return res.status(400).end()

  try {
    const response = await fetch(url, { headers: { 'User-Agent': 'Vyllo/1.0' } })
    if (!response.ok) return res.status(response.status).end()

    const contentType = response.headers.get('content-type') || 'image/jpeg'
    if (!contentType.startsWith('image/')) return res.status(400).end()

    const buffer = await response.arrayBuffer()
    res.setHeader('Content-Type', contentType)
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Cache-Control', 'public, max-age=604800, immutable')
    res.send(Buffer.from(buffer))
  } catch {
    res.status(500).end()
  }
}
