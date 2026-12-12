import { test } from "node:test";
import assert from "node:assert/strict";
import { SalaCore, Sala, CONTAGEM_ID } from "../src/sala.js";
import { criarToken, tokenValido, senhaConfere } from "../src/auth.js";
import { handleApi } from "../src/worker.js";

const BIND_OK = `100
[[0,["c","SID1","",8]]
,[1,["S","GS1"]]
,[2,["loungeStatus",{"devices":"[{\\"type\\":\\"LOUNGE_SCREEN\\",\\"name\\":\\"Sala\\"}]"}]]
,[3,["nowPlaying",{"videoId":"bbbbbbbbbbb"}]]
]
`;

function memoria() {
  const m = new Map();
  return { get: async (k) => structuredClone(m.get(k)), put: async (k, v) => void m.set(k, structuredClone(v)) };
}

function fakeYoutube() {
  const comandos = [];
  const fn = async (url, init) => {
    const u = new URL(url);
    if (u.pathname.endsWith("/get_screen")) return Response.json({ screen: { screenId: "scr123456", name: "TV da Sala", loungeToken: "tok" } });
    if (u.pathname.endsWith("/bc/bind")) {
      if (u.searchParams.get("RID") === "1") return new Response(BIND_OK);
      const b = new URLSearchParams(init.body.toString());
      comandos.push({ cmd: b.get("req0__sc"), ids: b.get("req0_videoIds") ?? b.get("req0_videoId") });
      return new Response("ok");
    }
    return new Response("?", { status: 404 });
  };
  fn.comandos = comandos;
  return fn;
}

const pedido = (over = {}) => ({ deviceId: "aparelho-1", nome: "Ana", videoId: "aaaaaaaaaaa", titulo: "Música A", ...over });

test("pedir exige nome e respeita o cooldown de 10s por aparelho e por nome", async () => {
  const sala = new SalaCore(memoria(), fakeYoutube());
  await assert.rejects(sala.adicionar(pedido({ nome: "  " }), 0), { code: "sem_nome" });
  const r = await sala.adicionar(pedido(), 1_000);
  assert.equal(r.fila[0].nome, "Ana");
  await assert.rejects(sala.adicionar(pedido({ videoId: "bbbbbbbbbbb" }), 5_000), (e) => e.code === "cooldown" && e.extra.espera === 6);
  // mesmo nome em outro aparelho também espera
  await assert.rejects(sala.adicionar(pedido({ deviceId: "aparelho-2", nome: "ana" }), 5_000), { code: "cooldown" });
  // outra pessoa pode pedir na hora
  await sala.adicionar(pedido({ deviceId: "aparelho-3", nome: "Bia" }), 5_000);
  // depois de 10s, Ana pode de novo
  const fim = await sala.adicionar(pedido({ videoId: "ccccccccccc" }), 11_001);
  assert.deepEqual(fim.fila.map((m) => m.nome), ["Ana", "Bia", "Ana"]);
});

test("admin pareia, toca a fila e músicas novas entram na TV com addVideo", async () => {
  const yt = fakeYoutube();
  const sala = new SalaCore(memoria(), yt);
  await sala.adicionar(pedido(), 0);
  await sala.adicionar(pedido({ deviceId: "aparelho-2", nome: "Bia", videoId: "bbbbbbbbbbb" }), 0);
  const p = await sala.parear("123456789012");
  assert.deepEqual(p.tv, { nome: "TV da Sala" }); // token não vaza para o público
  const t = await sala.controle("tocar");
  assert.equal(t.filaNaTv, true);
  assert.equal(t.tocando, "aaaaaaaaaaa"); // começa pela primeira da fila
  await sala.adicionar(pedido({ deviceId: "aparelho-3", nome: "Caio", videoId: "ccccccccccc" }), 20_000);
  assert.deepEqual(yt.comandos, [
    { cmd: "setPlaylist", ids: `aaaaaaaaaaa,${CONTAGEM_ID},bbbbbbbbbbb` },
    { cmd: "addVideo", ids: CONTAGEM_ID },
    { cmd: "addVideo", ids: "ccccccccccc" },
  ]);
});

test("tocar a partir de uma música, remover e limpar", async () => {
  const yt = fakeYoutube();
  const sala = new SalaCore(memoria(), yt);
  for (const [i, v] of ["aaaaaaaaaaa", "bbbbbbbbbbb", "ccccccccccc"].entries()) await sala.adicionar(pedido({ deviceId: `aparelho-${i}`, nome: `P${i}`, videoId: v }), 0);
  await sala.parear("123456789012");
  const { fila } = await sala.publico();
  await sala.controle("tocar", fila[1].uid);
  assert.equal(yt.comandos[0].ids, `bbbbbbbbbbb,${CONTAGEM_ID},ccccccccccc`);
  assert.equal((await sala.remover(fila[0].uid)).fila.length, 2);
  assert.equal((await sala.limpar()).fila.length, 0);
});

test("token de admin: válido, adulterado e expirado", async () => {
  const t = await criarToken("segredo", 0);
  assert.equal(await tokenValido(t, "segredo", 1000), true);
  assert.equal(await tokenValido(t, "outra", 1000), false);
  assert.equal(await tokenValido(t.replace(/.$/, "0"), "segredo", 1000), t.endsWith("0"));
  assert.equal(await tokenValido(t, "segredo", 13 * 3600 * 1000), false);
  assert.equal(await senhaConfere("abc", "abc"), true);
  assert.equal(await senhaConfere("abd", "abc"), false);
});

test("rotas do admin exigem login; login devolve token que funciona", async () => {
  // Durable Object falso, em memória, usando a classe real.
  const sala = new Sala({ storage: memoria() });
  sala.core.fetchFn = fakeYoutube();
  const env = { ADMIN_PASSWORD: "s3nha", SALA: { idFromName: () => "id", get: () => ({ fetch: (u, init) => sala.fetch(new Request(u, init)) }) } };
  const post = (path, body, token) => new Request(`https://x${path}`, { method: "POST", headers: token ? { authorization: `Bearer ${token}` } : {}, body: JSON.stringify(body) });

  let res = await handleApi(post("/api/admin/limpar", {}), env);
  assert.equal(res.status, 401);
  res = await handleApi(post("/api/admin/login", { senha: "s3nha" }), env);
  const { token } = await res.json();
  res = await handleApi(post("/api/admin/parear", { codigo: "123 456 789 012" }, token), env);
  assert.equal((await res.json()).tv.nome, "TV da Sala");

  res = await handleApi(post("/api/fila/adicionar", pedido()), env);
  assert.equal(res.status, 200);
  res = await handleApi(post("/api/fila/adicionar", pedido({ videoId: "bbbbbbbbbbb" })), env);
  assert.equal(res.status, 429);
  assert.ok((await res.json()).espera > 0);

  res = await handleApi(new Request("https://x/api/sala"), env);
  const publico = await res.json();
  assert.equal(publico.fila.filter((m) => !m.auto).length, 1);
  assert.equal(JSON.stringify(publico).includes("tok"), false);
});

test("música do autoplay entra na lista como automática, com título do oEmbed", async () => {
  const yt = fakeYoutube();
  const fetchFn = async (url, init) => {
    const u = new URL(url);
    if (u.pathname === "/oembed") return Response.json({ title: "Trem-Bala (Karaokê)" });
    if (u.pathname === "/youtubei/v1/next") return Response.json({ contents: { twoColumnWatchNextResults: {
      autoplay: { autoplay: { sets: [{ autoplayVideo: { watchEndpoint: { videoId: "xxxxxxxxxxx" } } }] } },
      secondaryResults: { results: [
        { lockupViewModel: { contentId: "xxxxxxxxxxx", contentType: "LOCKUP_CONTENT_TYPE_VIDEO", metadata: { lockupMetadataViewModel: { title: { content: "Clipe oficial" } } } } },
        { lockupViewModel: { contentId: "yyyyyyyyyyy", contentType: "LOCKUP_CONTENT_TYPE_VIDEO", metadata: { lockupMetadataViewModel: { title: { content: "Sugestão Y (Karaokê)" } } } } },
      ] } } } });
    if (u.pathname.endsWith("/bc/bind") && u.searchParams.get("RID") === "1") return new Response(BIND_SEM_NOW);
    if (u.pathname.endsWith("/bc/bind") && u.searchParams.get("RID") === "rpc") return new Response(`50\n[[4,["nowPlaying",{"videoId":"zzzzzzzzzzz","state":"1"}]]\n,[5,["autoplayUpNext",{"videoId":"yyyyyyyyyyy"}]]]\n`);
    return yt(url, init);
  };
  const sala = new SalaCore(memoria(), fetchFn);
  await sala.parear("123456789012");
  await sala.atualizarTocando(100_000);
  let p = await sala.publico();
  assert.equal(p.tocando, "zzzzzzzzzzz");
  assert.deepEqual(p.fila.map((m) => [m.titulo, m.auto]), [["Trem-Bala (Karaokê)", true]]);
  assert.equal(p.sugerida, null); // sugestão desligada
  assert.deepEqual(yt.comandos.map((c) => c.cmd), ["getNowPlaying"]); // só consulta, nada muda na TV
  // dentro de 15s não pergunta de novo; e não duplica a mesma música
  await sala.atualizarTocando(105_000);
  await sala.atualizarTocando(200_000);
  p = await sala.publico();
  assert.equal(p.fila.length, 1);
  // alguém pede uma música: a sugestão some
  p = await sala.adicionar(pedido(), 300_000);
  assert.equal(p.sugerida, null);
});

const BIND_SEM_NOW = `60
[[0,["c","SID1","",8]]
,[1,["S","GS1"]]
]
`;

test("playlistModified do connect informa o vídeo atual (caso real de TV)", async () => {
  const yt = fakeYoutube();
  const BIND_TV = `200
[[0,["c","SID1","",8]]
,[1,["S","GS1"]]
,[2,["loungeStatus",{"devices":"[{\\"type\\":\\"LOUNGE_SCREEN\\"}]"}]]
,[3,["playlistModified",{"listId":"RQ4K","firstVideoId":"aaaaaaaaaaa","videoId":"3nBAoA5sZC4"}]]
,[4,["onAutoplayModeChanged",{"autoplayMode":"ENABLED"}]]
]
`;
  const fetchFn = async (url, init) => {
    const u = new URL(url);
    if (u.pathname === "/oembed") return Response.json({ title: "Exagerado - Cazuza (Karaokê)" });
    if (u.pathname.endsWith("/bc/bind") && u.searchParams.get("RID") === "1") return new Response(BIND_TV);
    return yt(url, init);
  };
  const sala = new SalaCore(memoria(), fetchFn);
  await sala.adicionar(pedido(), 0);
  await sala.parear("123456789012");
  await sala.atualizarTocando(100_000);
  const p = await sala.publico();
  assert.equal(p.tocando, "3nBAoA5sZC4");
  assert.deepEqual(p.fila.map((m) => m.titulo), ["Música A", "Exagerado - Cazuza (Karaokê)"]);
  assert.ok(yt.comandos.every((c) => c.cmd === "getNowPlaying"));
});

test("perto do fim, a sugestão vai para a TV e entra na fila", async () => {
  const yt = fakeYoutube();
  const sala = new SalaCore(memoria(), yt);
  await sala.parear("123456789012");
  const s = await sala.carregar();
  s.tocando = "aaaaaaaaaaa";
  s.fila = [{ uid: 1, id: "aaaaaaaaaaa", titulo: "A", nome: "Ana" }];
  s.sugerida = { id: "yyyyyyyyyyy", titulo: "Y (Karaokê)", para: "aaaaaaaaaaa" };
  await sala.confirmarSugestao();
  const p = await sala.publico();
  assert.deepEqual(p.fila.map((m) => [m.id, !!m.auto]), [["aaaaaaaaaaa", false], ["yyyyyyyyyyy", true]]);
  assert.equal(p.sugerida, null);
  assert.deepEqual(yt.comandos, [{ cmd: "addVideo", ids: "yyyyyyyyyyy" }]);
});

test("se alguém pediu música, a sugestão não é enviada", async () => {
  const yt = fakeYoutube();
  const sala = new SalaCore(memoria(), yt);
  await sala.parear("123456789012");
  const s = await sala.carregar();
  s.tocando = "aaaaaaaaaaa";
  s.fila = [{ uid: 1, id: "aaaaaaaaaaa", titulo: "A", nome: "Ana" }];
  s.sugerida = { id: "yyyyyyyyyyy", titulo: "Y", para: "aaaaaaaaaaa" };
  await sala.adicionar(pedido({ videoId: "bbbbbbbbbbb" }), 0);
  await sala.confirmarSugestao();
  assert.ok(!yt.comandos.some((c) => c.ids === "yyyyyyyyyyy"));
});

test("contagem entre músicas não entra na fila e marca o intervalo", async () => {
  const BIND_CONT = `100
[[0,["c","SID1","",8]]
,[1,["S","GS1"]]
,[2,["playlistModified",{"videoId":"${CONTAGEM_ID}"}]]
]
`;
  const yt = fakeYoutube();
  const fetchFn = async (url, init) => {
    const u = new URL(url);
    if (u.pathname.endsWith("/bc/bind") && u.searchParams.get("RID") === "1") return new Response(BIND_CONT);
    return yt(url, init);
  };
  const sala = new SalaCore(memoria(), fetchFn);
  await sala.adicionar(pedido(), 0);
  await sala.parear("123456789012");
  (await sala.carregar()).tocando = "aaaaaaaaaaa";
  await sala.atualizarTocando(100_000);
  const p = await sala.publico();
  assert.equal(p.intervalo, true);
  assert.equal(p.tocando, "aaaaaaaaaaa");
  assert.equal(p.fila.length, 1);
});
