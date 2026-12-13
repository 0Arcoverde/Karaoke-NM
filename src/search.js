// Busca de vídeos de karaokê usando a API interna do site do YouTube
// ("InnerTube", a mesma que youtube.com usa na página de resultados).
//
// ATENÇÃO: como a Lounge API, ela NÃO é oficial. Não precisa de chave nem tem
// cota, mas pode mudar sem aviso (o formato da resposta já mudou outras vezes)
// e o YouTube pode passar a bloquear chamadas vindas de servidores.
//
// Cada busca fica em cache por 1 dia na borda da Cloudflare (Cache API), para
// responder rápido e chamar o YouTube menos vezes.

import { escolherOriginal, ordenar } from "./afinidade.js";

const SEARCH_URL = "https://www.youtube.com/youtubei/v1/search?prettyPrint=false";
const CLIENT = { clientName: "WEB", clientVersion: "2.20261201.00.00", hl: "pt", gl: "BR" };
const ONLY_VIDEOS = "EgIQAQ%3D%3D"; // filtro "Tipo: vídeo"
const CACHE_TTL = 24 * 60 * 60;
const MAX_QUERY = 80;
const MAX_RESULTS = 20;

export class SearchError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/** Normaliza o texto para que "Evidências " e "evidencias karaoke" usem o mesmo cache. */
export function normalizeQuery(q) {
  return String(q ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\b(karaoke|karaoque|playback)\b/g, " ")
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_QUERY);
}

const text = (t) => t?.simpleText ?? (t?.runs ?? []).map((r) => r.text).join("");

/** Acha todos os "videoRenderer" na resposta, onde quer que estejam. */
function findVideos(node, out = []) {
  if (Array.isArray(node)) for (const v of node) findVideos(v, out);
  else if (node && typeof node === "object") {
    if (node.videoRenderer?.videoId) out.push(node.videoRenderer);
    else for (const v of Object.values(node)) findVideos(v, out);
  }
  return out;
}

/** Vídeos da resposta, na ordem do YouTube, sem ao vivo e sem repetidos. */
export function extrair(data) {
  const seen = new Set();
  const items = [];
  for (const v of findVideos(data?.contents)) {
    if (seen.has(v.videoId) || !v.lengthText) continue; // sem duração = ao vivo
    seen.add(v.videoId);
    items.push({
      videoId: v.videoId,
      titulo: text(v.title),
      canal: text(v.ownerText ?? v.longBylineText),
      duracao: text(v.lengthText),
      thumb: `https://i.ytimg.com/vi/${v.videoId}/mqdefault.jpg`,
    });
  }
  return items;
}

/**
 * Resultados finais: karaokê primeiro e, entre eles, os mais parecidos com a versão original
 * (duração e, quando já calculado, o áudio comparado sem ligar para o tom; ver afinidade.js).
 */
export function toResults(data, { norm, original } = {}) {
  return ordenar(extrair(data), { norm, original }).slice(0, MAX_RESULTS);
}

async function innertube(fetchFn, query) {
  return fetchFn(SEARCH_URL, {
    method: "POST",
    headers: { "content-type": "application/json", "accept-language": "pt-BR,pt;q=0.9" },
    body: JSON.stringify({ context: { client: CLIENT }, query, params: ONLY_VIDEOS }),
  });
}

/** A versão original (clipe/estúdio) da música, para comparar. Falhar aqui não atrapalha a busca. */
async function buscarOriginal(fetchFn, norm) {
  try {
    const res = await innertube(fetchFn, norm);
    return res.ok ? escolherOriginal(extrair(await res.json())) : null;
  } catch {
    return null;
  }
}

/**
 * @param {string} q
 * @param {{ cache?: Cache, fetchFn?: typeof fetch }} deps
 * @returns {Promise<{ resultados: object[], cache: boolean }>}
 */
export async function searchKaraoke(q, { cache, fetchFn = fetch } = {}) {
  const norm = normalizeQuery(q);
  if (norm.length < 2) throw new SearchError("busca_curta", "Digite o nome da música ou do artista.");

  const cacheKey = new Request(`https://cache.karaoke-nm/busca?q=${encodeURIComponent(norm)}`);
  if (cache) {
    const hit = await cache.match(cacheKey);
    if (hit) return { resultados: await hit.json(), cache: true };
  }

  const [res, original] = await Promise.all([innertube(fetchFn, `${norm} karaoke`), buscarOriginal(fetchFn, norm)]);
  if (!res.ok) throw new SearchError("falha_busca", `O YouTube recusou a busca (HTTP ${res.status}). Cole o link do vídeo por enquanto.`, 502);

  const resultados = toResults(await res.json(), { norm, original });
  if (cache && resultados.length) {
    await cache.put(
      cacheKey,
      new Response(JSON.stringify(resultados), {
        headers: { "content-type": "application/json", "cache-control": `public, max-age=${CACHE_TTL}` },
      }),
    );
  }
  return { resultados, cache: false };
}

const NEXT_URL = "https://www.youtube.com/youtubei/v1/next?prettyPrint=false";

function acharTodos(node, chave, out = []) {
  if (Array.isArray(node)) for (const v of node) acharTodos(v, chave, out);
  else if (node && typeof node === "object") {
    if (node[chave]) out.push(node[chave]);
    for (const v of Object.values(node)) acharTodos(v, chave, out);
  }
  return out;
}

const ehKaraoke = (t) => /karaok|karaoque|playback|sing along|com letra/i.test(t ?? "");

/**
 * Próxima música sugerida depois de "videoId", usando os vídeos relacionados
 * do YouTube (a mesma lista de onde sai o autoplay). Prefere vídeos de
 * karaokê e pula os que já estão na fila.
 * @returns {Promise<{id: string, titulo: string} | null>}
 */
export async function proximaSugestao(videoId, excluir = new Set(), fetchFn = fetch) {
  const res = await fetchFn(NEXT_URL, {
    method: "POST",
    headers: { "content-type": "application/json", "accept-language": "pt-BR,pt;q=0.9" },
    body: JSON.stringify({ context: { client: CLIENT }, videoId }),
  });
  if (!res.ok) return null;
  const r = (await res.json())?.contents?.twoColumnWatchNextResults ?? {};
  const candidatos = [];
  for (const l of acharTodos(r.secondaryResults, "lockupViewModel")) {
    if (l.contentType !== "LOCKUP_CONTENT_TYPE_VIDEO" || !l.contentId) continue;
    candidatos.push({ id: l.contentId, titulo: l.metadata?.lockupMetadataViewModel?.title?.content ?? "" });
  }
  for (const v of acharTodos(r.secondaryResults, "compactVideoRenderer")) {
    if (v.videoId) candidatos.push({ id: v.videoId, titulo: text(v.title) });
  }
  const auto = r.autoplay?.autoplay?.sets?.[0]?.autoplayVideo?.watchEndpoint?.videoId;
  if (auto) {
    const achado = candidatos.find((c) => c.id === auto);
    candidatos.unshift(achado ?? { id: auto, titulo: "" });
  }
  const livres = candidatos.filter((c) => c.id !== videoId && !excluir.has(c.id));
  return livres.find((c) => ehKaraoke(c.titulo)) ?? null;
}

/** Título de um vídeo pela página "next" (funciona mesmo quando o oEmbed recusa). */
export async function tituloPorNext(videoId, fetchFn = fetch) {
  const res = await fetchFn(NEXT_URL, {
    method: "POST",
    headers: { "content-type": "application/json", "accept-language": "pt-BR,pt;q=0.9" },
    body: JSON.stringify({ context: { client: CLIENT }, videoId }),
  });
  if (!res.ok) return null;
  const info = acharTodos(await res.json(), "videoPrimaryInfoRenderer")[0];
  return text(info?.title) || null;
}
