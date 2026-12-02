// Tapa credenciais em texto de erro antes de o registar ou devolver. No Deno,
// um erro de rede do fetch traz o URL completo na mensagem ("error sending
// request for url (https://api.steampowered.com/...?key=...)"), e a Web API
// da Steam leva a chave no URL.
export function redactSecrets(text: string): string {
  return text
    .replace(/([?&](?:key|access_token|apikey)=)[^&\s)"']+/gi, '$1***')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/g, '$1***')
}
