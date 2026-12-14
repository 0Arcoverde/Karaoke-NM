// Repassa /api/* para o Worker do karaokê (service binding "API", ver pages/wrangler.toml).
// A chamada fica dentro da Cloudflare: não passa pela internet nem pelo workers.dev.
export function onRequest({ request, env }) {
  return env.API.fetch(request);
}
