import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeQuery, searchKaraoke, toResults } from "../src/search.js";
import { handleApi } from "../src/worker.js";

const vr = (videoId, title, owner, length) => ({
  videoRenderer: { videoId, title: { runs: [{ text: title }] }, ownerText: { runs: [{ text: owner }] }, ...(length && { lengthText: { simpleText: length } }) },
});

// Formato resumido de uma resposta real de /youtubei/v1/search.
const RESPOSTA = {
  contents: { twoColumnSearchResultsRenderer: { primaryContents: { sectionListRenderer: { contents: [
    { itemSectionRenderer: { contents: [
      vr("aaaaaaaaaaa", "Evidências (ao vivo)", "Canal X", "4:10"),
      vr("bbbbbbbbbbb", "Evidências - Chitãozinho e Xororó (Karaokê Version)", "Singer! Karaokê", "4:58"),
      vr("ccccccccccc", "Live 24h", "Rádio", null),
      { shelfRenderer: { content: { verticalListRenderer: { items: [vr("bbbbbbbbbbb", "dup", "dup", "1:00")] } } } },
    ] } },
  ] } } } },
};

test("normaliza a busca (acentos, caixa e a palavra karaokê)", () => {
  assert.equal(normalizeQuery("  Evidências   KARAOKÊ "), "evidencias");
});

test("extrai vídeos, tira ao vivo e duplicados, e põe karaokê primeiro", () => {
  const r = toResults(RESPOSTA);
  assert.deepEqual(r.map((x) => x.videoId), ["bbbbbbbbbbb", "aaaaaaaaaaa"]);
  assert.equal(r[0].canal, "Singer! Karaokê");
  assert.equal(r[0].duracao, "4:58");
});

test("busca chama o YouTube (karaokê + original) uma vez e depois usa o cache", async () => {
  const consultas = [];
  const fetchFn = async (url, init) => {
    assert.match(url, /youtubei\/v1\/search/);
    consultas.push(JSON.parse(init.body).query);
    return new Response(JSON.stringify(RESPOSTA));
  };
  const mem = new Map();
  const cache = { match: async (r) => mem.get(r.url)?.clone(), put: async (r, res) => void mem.set(r.url, res) };
  const a = await searchKaraoke("Evidências", { cache, fetchFn });
  const b = await searchKaraoke("evidencias karaoke", { cache, fetchFn });
  assert.deepEqual(consultas.sort(), ["evidencias", "evidencias karaoke"]);
  assert.equal(a.cache, false);
  assert.equal(b.cache, true);
  assert.deepEqual(a.resultados, b.resultados);
});

test("rota /api/buscar responde JSON e trata busca vazia", async () => {
  let res = await handleApi(new Request("https://x/api/buscar?q=a"), {}, { fetchFn: async () => new Response("{}") });
  assert.equal(res.status, 400);
  res = await handleApi(new Request("https://x/api/buscar?q=evidencias"), {}, { fetchFn: async () => new Response(JSON.stringify(RESPOSTA)) });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).resultados.length, 2);
  res = await handleApi(new Request("https://x/api/buscar?q=evidencias"), {}, { fetchFn: async () => new Response("bloqueado", { status: 429 }) });
  assert.equal(res.status, 502);
});
