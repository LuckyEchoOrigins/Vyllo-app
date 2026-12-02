import { test } from 'node:test'
import assert from 'node:assert/strict'
import { redactSecrets } from '../_shared/redact.ts'

// Chave FALSA, so para o teste.
const KEY = 'ABCDEF0123456789ABCDEF0123456789'
const gone = (s: string) => !s.toLowerCase().includes(KEY.toLowerCase())

test('erro de rede do Deno com o URL simples', () => {
  const out = redactSecrets(`TypeError: error sending request for url (https://api.steampowered.com/x/?key=${KEY}&steamid=7656): dns error`, [KEY])
  assert.ok(gone(out))
  assert.ok(out.includes('key=***&steamid=7656'))
})

test('URL codificado uma e duas vezes, \u0026, minusculas e o valor solto', () => {
  const once = encodeURIComponent(`https://api.steampowered.com/x/?key=${KEY}&a=1`)
  const twice = encodeURIComponent(once)
  for (const text of [
    once, twice,
    `{"url":"https://a/x?appid=1\u0026key=${KEY}\u0026l=en"}`,
    `https://a/x?KEY=${KEY.toLowerCase()}`,
    `falhou com ${KEY} no meio`,
  ]) {
    assert.ok(gone(redactSecrets(text, [KEY])), text)
  }
})

test('sem a lista de segredos, o parametro key continua tapado (incluindo %3D)', () => {
  assert.equal(redactSecrets('x?appid=1&key=SECRETVALUE)'), 'x?appid=1&key=***)')
  assert.ok(!redactSecrets('x%3Fkey%3DSECRETVALUE%26a%3D1').includes('SECRETVALUE'))
  assert.equal(redactSecrets('Authorization: Bearer eyJ.a.b'), 'Authorization: Bearer ***')
})

test('texto sem credenciais fica igual; segredos curtos ou vazios sao ignorados', () => {
  assert.equal(redactSecrets('Signal timed out.', ['', 'abc']), 'Signal timed out.')
})
