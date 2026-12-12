// Pacote de integração para a Life Patterns: README, esquema, fixtures e
// MANIFEST (sha256), numa pasta e num ZIP em dist/. Valida todas as fixtures
// contra o esquema e recusa criar o pacote se encontrar algo parecido com um
// segredo, um projeto Supabase real ou um email.
//
//   node supabase/tests/lp_handoff/package.mjs <node_modules com ajv@8 e ajv-formats@3>

import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const schemaPath = join(here, '..', 'lp_contract_v1.schema.json')
const modules = process.argv[2]
if (!modules) throw new Error('falta a pasta node_modules com ajv')

const require = createRequire(join(modules, 'x.js'))
const Ajv = require('ajv/dist/2020').default ?? require('ajv/dist/2020')
const addFormats = require('ajv-formats').default ?? require('ajv-formats')
const ajv = new Ajv({ strict: false, allErrors: true })
addFormats(ajv)
const schema = JSON.parse(readFileSync(schemaPath, 'utf8'))
ajv.addSchema(schema)

const today = new Date().toISOString().slice(0, 10)
const name = `vyllo-life-patterns-v1-r1.0-${today.replaceAll('-', '')}`
const dist = join(here, 'dist')
const out = join(dist, name)
rmSync(out, { recursive: true, force: true })
rmSync(`${out}.zip`, { force: true })
mkdirSync(join(out, 'schema'), { recursive: true })
cpSync(join(here, 'README.md'), join(out, 'README.md'))
cpSync(schemaPath, join(out, 'schema', 'lp_contract_v1.schema.json'))
cpSync(join(here, 'fixtures'), join(out, 'fixtures'), { recursive: true })

// O README do repositório termina com as instruções internas da Vyllo.
const readme = readFileSync(join(out, 'README.md'), 'utf8')
writeFileSync(join(out, 'README.md'), readme.split('\n---\n')[0].trimEnd() + '\n')

const walk = (d) => readdirSync(d).flatMap((f) => statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)])
const files = walk(out).sort()

// Todas as fixtures validam contra a definição indicada em index.json.
const index = JSON.parse(readFileSync(join(out, 'fixtures', 'index.json'), 'utf8'))
const entries = index.fixtures ?? index
let checked = 0
for (const e of entries) {
  const v = ajv.getSchema(`vyllo.activity.v1${e.def ?? e.schema}`)
  const body = JSON.parse(readFileSync(join(out, 'fixtures', e.file ?? e.path), 'utf8'))
  if (!v(body)) throw new Error(`${e.file ?? e.path} não valida: ${JSON.stringify(v.errors).slice(0, 200)}`)
  checked++
}
if (checked !== 34) throw new Error(`esperava 34 fixtures, há ${checked}`)

// Nada que pareça um segredo, um projeto real ou dados pessoais.
const forbidden = [
  [/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, 'JWT'],
  [/sb_(secret|publishable)_[A-Za-z0-9_-]+/, 'chave Supabase'],
  [/(ftconymenqkhmcakatqn|awlluazqkdvfpqzbwyfe)/, 'ref de projeto real'],
  [/https:\/\/[a-z]{20}\.supabase\.co/, 'URL de projeto real'],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/, 'email'],
  [/vlp_(?![A-Za-z0-9_-]*EXAMPLE)[A-Za-z0-9_-]{43}/, 'token vlp_ que não é exemplo'],
  [/\bdc_(?![A-Za-z0-9_-]*EXAMPLE)[A-Za-z0-9_-]{43}/, 'device_code que não é exemplo'],
  [/(password|palavra-passe)\s*[:=]\s*\S+/i, 'palavra-passe'],
]
for (const f of files) {
  const text = readFileSync(f, 'utf8')
  for (const [re, what] of forbidden) {
    if (re.test(text)) throw new Error(`${relative(out, f)}: ${what}`)
  }
}

const sha = (f) => createHash('sha256').update(readFileSync(f)).digest('hex')
const manifest = {
  contract: 'vyllo.activity.v1',
  revision: '1.0',
  schema_sha256: sha(join(out, 'schema', 'lp_contract_v1.schema.json')),
  packaged_on: today,
  environment: 'staging',
  fixtures: checked,
  files: Object.fromEntries(files.map((f) => [relative(out, f).split(sep).join('/'), sha(f)])),
}
writeFileSync(join(out, 'MANIFEST.json'), JSON.stringify(manifest, null, 2) + '\n')

const tar = process.platform === 'win32' ? 'C:\\Windows\\System32\\tar.exe' : 'zip'
if (process.platform === 'win32') execFileSync(tar, ['-a', '-c', '-f', `${name}.zip`, name], { cwd: dist })
else execFileSync('zip', ['-r', '-q', `${name}.zip`, name], { cwd: dist })
if (!existsSync(`${out}.zip`)) throw new Error('ZIP não criado')
console.log(`${checked} fixtures válidas, nenhum segredo encontrado`)
console.log(`pasta: ${out}`)
console.log(`zip:   ${out}.zip (${statSync(`${out}.zip`).size} bytes)`)
console.log(`schema sha256: ${manifest.schema_sha256}`)
