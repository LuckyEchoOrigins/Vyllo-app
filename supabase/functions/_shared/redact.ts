// Tapa credenciais em texto de erro antes de o registar ou devolver. No Deno,
// um erro de rede do fetch traz o URL completo na mensagem ("error sending
// request for url (https://api.steampowered.com/...?key=...)"), e a Web API
// da Steam leva a chave no URL.
//
// [secrets]: os valores a tapar onde quer que aparecam (simples, codificados
// em URL uma ou duas vezes, em maiusculas ou minusculas). Alem disso, o valor
// de qualquer parametro key/access_token/apikey, mesmo codificado (%3D, %26,
// \u0026), e os tokens Bearer.
export function redactSecrets(text: string, secrets: string[] = []): string {
  let out = text
  for (const secret of secrets) {
    if (!secret || secret.length < 8) continue
    const once = encodeURIComponent(secret)
    for (const form of new Set([secret, once, encodeURIComponent(once)])) {
      out = out.replace(new RegExp(form.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '***')
    }
  }
  return out
    .replace(
      /((?:[?&]|%3F|%26|\\u0026)(?:key|access_token|apikey)(?:=|%3D))(.*?)(?=%26|&|\\u0026|[\s)"'\\]|$)/gi,
      '$1***',
    )
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/g, '$1***')
}
