// Cartaz da Vyllo em canvas: no lugar de uma capa nas imagens exportadas
// (quando as capas nao entram, ver coverPolicy.js, ou quando nao ha capa).
// O mesmo desenho do CoverImage sem capa e da app Flutter: gradiente na cor da
// categoria, o icone e o titulo; nos pequenos, so o icone.
import { CAT_COLOR } from '../utils'

// Os icones do CategoryIcon (viewBox 24), como caminhos.
const ICONS = {
  book: [
    'M4 19.5A2.5 2.5 0 0 1 6.5 17H20',
    'M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z',
  ],
  game: [
    'M6 11h4', 'M8 9v4', 'M15 12h.01', 'M18 10h.01',
    'M5 6h14a3 3 0 0 1 3 3v6a3 3 0 0 1-3 3H5a3 3 0 0 1-3-3V9a3 3 0 0 1 3-3z',
  ],
  film: [
    'M4.5 2h15A2.5 2.5 0 0 1 22 4.5v15a2.5 2.5 0 0 1-2.5 2.5h-15A2.5 2.5 0 0 1 2 19.5v-15A2.5 2.5 0 0 1 4.5 2z',
    'M7 2v20', 'M17 2v20', 'M2 12h20', 'M2 7h5', 'M2 17h5', 'M17 17h5', 'M17 7h5',
  ],
}

/** O icone da categoria, com [size] px, com o canto superior esquerdo em (x, y). */
export function drawCategoryIcon(ctx, category, x, y, size, color, strokeWidth = 2) {
  const paths = ICONS[category] || ICONS.film
  ctx.save()
  ctx.translate(x, y)
  ctx.scale(size / 24, size / 24)
  ctx.strokeStyle = color
  ctx.lineWidth = strokeWidth
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  for (const d of paths) ctx.stroke(new Path2D(d))
  ctx.restore()
}

function wrap(ctx, text, maxW, maxLines) {
  const words = String(text || '').split(/\s+/).filter(Boolean)
  const lines = []
  let line = ''
  for (const w of words) {
    const t = line ? `${line} ${w}` : w
    if (ctx.measureText(t).width > maxW && line) { lines.push(line); line = w } else line = t
  }
  if (line) lines.push(line)
  if (lines.length > maxLines) {
    const kept = lines.slice(0, maxLines)
    let last = kept[maxLines - 1]
    while (last.length > 1 && ctx.measureText(`${last}…`).width > maxW) last = last.slice(0, -1)
    kept[maxLines - 1] = `${last}…`
    return kept
  }
  return lines.map((l) => {
    let s = l
    while (s.length > 1 && ctx.measureText(s).width > maxW) s = s.slice(0, -1)
    return s === l ? l : `${s}…`
  })
}

/** O cartaz da Vyllo no retangulo (x, y, w, h), com cantos [r]. */
export function drawVylloPoster(ctx, { x, y, w, h, r = 12, category, title }) {
  const color = CAT_COLOR[category] || '#7C3AED'
  ctx.save()
  ctx.beginPath()
  ctx.roundRect(x, y, w, h, r)
  ctx.clip()

  // Gradiente a 150 graus, como o do CoverImage.
  const g = ctx.createLinearGradient(x, y, x + w * 0.58, y + h)
  g.addColorStop(0, color)
  g.addColorStop(0.38, `${color}E6`)
  g.addColorStop(1, '#15151F')
  ctx.fillStyle = g
  ctx.fillRect(x, y, w, h)

  // Marca de agua: o icone grande, muito subtil, no canto.
  // Como no CoverImage: cerca de metade da largura, a sair 16% / 14% do canto.
  const wm = w * 0.55
  drawCategoryIcon(ctx, category, x + w - wm * 0.84, y + h - wm * 0.86, wm, 'rgba(255,255,255,0.10)', 1.5)

  // Brilho de cima.
  const shine = ctx.createLinearGradient(0, y, 0, y + h * 0.4)
  shine.addColorStop(0, 'rgba(255,255,255,0.12)')
  shine.addColorStop(1, 'rgba(255,255,255,0)')
  ctx.fillStyle = shine
  ctx.fillRect(x, y, w, h)

  const roomy = h >= 100 && w >= 64 && title
  if (!roomy) {
    const s = Math.max(12, Math.min(w, h) * 0.42)
    drawCategoryIcon(ctx, category, x + (w - s) / 2, y + (h - s) / 2, s, 'rgba(255,255,255,0.92)', 2.2)
    ctx.restore()
    return
  }

  // Proporcional a largura (o canvas do Wrapped tem 1080 px; o do item, 540).
  const fontSize = Math.max(14, Math.min(64, Math.round(w * 0.11)))
  ctx.font = `800 ${fontSize}px Nunito, system-ui, sans-serif`
  const lines = wrap(ctx, title, w * 0.8, w < 160 ? 3 : 4)
  const lineH = Math.round(fontSize * 1.28)
  const iconS = Math.max(16, Math.round(w * 0.1))
  const gap = Math.round(fontSize * 0.6)
  const blockH = iconS + gap + lines.length * lineH + gap + 2
  let cy = y + (h - blockH) / 2

  drawCategoryIcon(ctx, category, x + (w - iconS) / 2, cy, iconS, 'rgba(255,255,255,0.92)', 2.2)
  cy += iconS + gap

  ctx.fillStyle = '#fff'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'top'
  ctx.shadowColor = 'rgba(0,0,0,0.4)'
  ctx.shadowBlur = 6
  for (const l of lines) { ctx.fillText(l, x + w / 2, cy); cy += lineH }
  ctx.shadowBlur = 0

  ctx.fillStyle = 'rgba(255,255,255,0.55)'
  ctx.beginPath()
  ctx.roundRect(x + w / 2 - 11, cy + gap - 2, 22, 2, 1)
  ctx.fill()
  ctx.restore()
}
