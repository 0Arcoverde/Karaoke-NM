// Cloudflare Worker: serve a página estática (public/) e expõe uma API pequena
// que fala com o app do YouTube da TV. O navegador não consegue chamar a
// Lounge API direto (CORS), por isso o Worker faz a ponte.
//
// Rotas:
//   POST /api/tv/parear  { codigo, deviceId }                       -> { screenId, nome, loungeToken }
//   GET  /api/buscar?q=...                                         -> { resultados: [{ videoId, titulo, canal, duracao, thumb }] }
//   POST /api/tv/enviar  { screenId, loungeToken, deviceId, acao, videoIds? } -> { ok, loungeToken, tvConectada }
//
// acao: play (troca a fila e toca), add (adiciona ao fim), pause, resume, next, previous

import { ACTION_NAMES, LoungeError, pairWithCode, sendToTv } from "./lounge.js";
import { SearchError, searchKaraoke } from "./search.js";

const MAX_VIDEOS = 50;
const DEVICE_ID = /^[A-Za-z0-9-]{8,64}$/;
const SCREEN_ID = /^[A-Za-z0-9_-]{8,128}$/;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function errorResponse(err) {
  if (err instanceof SearchError) return json({ erro: err.code, mensagem: err.message }, err.status);
  if (err instanceof LoungeError) {
    // Sem status = erro de validação nosso; com status = resposta do YouTube.
    const status =
      err.code === "codigo_nao_encontrado" ? 404 : err.code === "token_expirado" ? 401 : !err.status || err.status === 400 ? 400 : 502;
    return json({ erro: err.code, mensagem: err.message }, status);
  }
  console.error(err);
  return json({ erro: "interno", mensagem: "Erro inesperado." }, 500);
}

async function readBody(request) {
  try {
    return await request.json();
  } catch {
    throw new LoungeError("json_invalido", "Corpo da requisição inválido.");
  }
}

function requireDeviceId(id) {
  if (!DEVICE_ID.test(String(id ?? ""))) throw new LoungeError("device_invalido", "deviceId inválido.");
  return id;
}

export async function handleApi(request, fetchFn = fetch, cache = undefined) {
  const url = new URL(request.url);
  const { pathname } = url;

  if (pathname === "/api/buscar" && request.method === "GET") {
    try {
      const { resultados } = await searchKaraoke(url.searchParams.get("q"), { cache, fetchFn });
      return json({ resultados });
    } catch (err) {
      return errorResponse(err);
    }
  }

  if (request.method !== "POST") return json({ erro: "metodo", mensagem: "Use POST." }, 405);

  try {
    const body = await readBody(request);

    if (pathname === "/api/tv/parear") {
      requireDeviceId(body.deviceId);
      const screen = await pairWithCode(body.codigo, fetchFn);
      return json({ screenId: screen.screenId, nome: screen.name, loungeToken: screen.loungeToken });
    }

    if (pathname === "/api/tv/enviar") {
      const { screenId, loungeToken, deviceId, acao } = body;
      requireDeviceId(deviceId);
      if (!SCREEN_ID.test(String(screenId ?? ""))) throw new LoungeError("tela_invalida", "screenId inválido.");
      if (!ACTION_NAMES.includes(acao)) throw new LoungeError("acao_invalida", "Ação inválida.");
      const videoIds = Array.isArray(body.videoIds) ? body.videoIds.slice(0, MAX_VIDEOS) : [];
      const result = await sendToTv({
        screenId,
        loungeToken: typeof loungeToken === "string" ? loungeToken : null,
        deviceId,
        action: acao,
        videoIds,
        fetchFn,
      });
      return json({ ok: true, loungeToken: result.loungeToken, tvConectada: result.screenOnline });
    }

    return json({ erro: "nao_encontrado", mensagem: "Rota não encontrada." }, 404);
  } catch (err) {
    return errorResponse(err);
  }
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith("/api/")) return handleApi(request, fetch, caches.default);
    return env.ASSETS.fetch(request);
  },
};
