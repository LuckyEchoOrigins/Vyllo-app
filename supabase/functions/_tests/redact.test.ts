import { test } from 'node:test'
import assert from 'node:assert/strict'
import { redactSecrets } from '../_shared/redact.ts'

test('a chave da Steam e tapada numa mensagem de erro de rede', () => {
  const msg = 'TypeError: error sending request for url (https://api.steampowered.com/IPlayerService/GetOwnedGames/v0001/?key=ABCDEF0123456789ABCDEF0123456789&steamid=76561198000000001&format=json): connection error'
  const out = redactSecrets(msg)
  assert.ok(!out.includes('ABCDEF0123456789ABCDEF0123456789'))
  assert.ok(out.includes('?key=***&steamid=76561198000000001'))
})

test('key no fim do URL, access_token e Bearer tambem', () => {
  assert.equal(redactSecrets('x?appid=1&key=SECRET)'), 'x?appid=1&key=***)')
  assert.equal(redactSecrets('u?access_token=abc.def'), 'u?access_token=***')
  assert.equal(redactSecrets('Authorization: Bearer eyJ.a.b'), 'Authorization: Bearer ***')
})

test('texto sem credenciais fica igual', () => {
  assert.equal(redactSecrets('Signal timed out.'), 'Signal timed out.')
})
