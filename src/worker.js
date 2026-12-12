// Cloudflare Worker: serve a página (public/) e a API do karaokê.
//
// Rotas públicas:
//   GET  /api/buscar?q=...                         busca vídeos de karaokê
//   GET  /api/sala                                 fila, TV conectada e o que está tocando
//   POST /api/fila/adicionar { deviceId, nome, videoId, titulo }   (cooldown de 10s por pessoa)
//   POST /api/admin/login    { senha }             -> { token }
//
// Rotas do admin (cabeçalho "authorization: Bearer <token>"):
//   POST /api/admin/parear   { codigo }
//   POST /api/admin/esquecer-tv
//   POST /api/admin/controle { acao: tocar|pause|resume|next|previous|status, de?: uid }
//   POST /api/admin/remover  { uid }
//   POST /api/admin/limpar

import { criarToken, senhaConfere, tokenValido } from "./auth.js";
import { SearchError, searchKaraoke } from "./search.js";

export { Sala } from "./sala.js";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

const erro = (code, mensagem, status) => json({ erro: code, mensagem }, status);

/** Chama um método da sala (o Durable Object único do site). */
async function sala(env, metodo, args = []) {
  const stub = env.SALA.get(env.SALA.idFromName("principal"));
  const res = await stub.fetch("https://sala/", { method: "POST", body: JSON.stringify({ metodo, args }) });
  return new Response(res.body, { status: res.status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}

async function corpo(request) {
  try {
    return await request.json();
  } catch {
    return {};
  }
}

export async function handleApi(request, env, { fetchFn = fetch, cache } = {}) {
  const url = new URL(request.url);
  const { pathname } = url;
  const metodo = request.method;

  if (pathname === "/api/buscar" && metodo === "GET") {
    try {
      const { resultados } = await searchKaraoke(url.searchParams.get("q"), { cache, fetchFn });
      return json({ resultados });
    } catch (e) {
      if (e instanceof SearchError) return erro(e.code, e.message, e.status);
      throw e;
    }
  }

  if (pathname === "/api/sala" && metodo === "GET") return sala(env, "aoVivo");
  if (pathname === "/api/debug/tv" && metodo === "GET") return sala(env, "debugTv"); // temporário

  if (metodo !== "POST") return erro("metodo", "Use POST.", 405);
  const body = await corpo(request);

  if (pathname === "/api/fila/adicionar") {
    const { deviceId, nome, videoId, titulo } = body;
    return sala(env, "adicionar", [{ deviceId, nome, videoId, titulo }]);
  }

  if (pathname === "/api/admin/login") {
    if (!env.ADMIN_PASSWORD) return erro("sem_senha", "A senha do admin ainda não foi configurada (segredo ADMIN_PASSWORD).", 503);
    if (!(await senhaConfere(body.senha, env.ADMIN_PASSWORD))) {
      await new Promise((r) => setTimeout(r, 1000)); // atrasa tentativas de adivinhar
      return erro("senha_errada", "Senha incorreta.", 401);
    }
    return json({ token: await criarToken(env.ADMIN_PASSWORD) });
  }

  if (pathname.startsWith("/api/admin/")) {
    const token = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
    if (!(await tokenValido(token, env.ADMIN_PASSWORD))) return erro("nao_autorizado", "Entre como admin de novo.", 401);

    switch (pathname) {
      case "/api/admin/parear":
        return sala(env, "parear", [body.codigo]);
      case "/api/admin/esquecer-tv":
        return sala(env, "esquecerTv");
      case "/api/admin/controle":
        return sala(env, "controle", [body.acao, Number(body.de) || undefined]);
      case "/api/admin/remover":
        return sala(env, "remover", [Number(body.uid)]);
      case "/api/admin/limpar":
        return sala(env, "limpar");
    }
  }

  return erro("nao_encontrado", "Rota não encontrada.", 404);
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith("/api/")) {
      try {
        return await handleApi(request, env, { cache: caches.default });
      } catch (e) {
        console.error(e);
        return erro("interno", "Erro inesperado.", 500);
      }
    }
    return env.ASSETS.fetch(request);
  },
};
