import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizePairingCode, pairWithCode, parseBindChunks, sendToTv, LoungeError } from "../src/lounge.js";
import { handleApi } from "../src/worker.js";

// Resposta real do canal "bind" (capturada contra o YouTube, sem TV ligada).
const BIND_OK = `664
[[0,["c","5463B9771254D788","",8]]
,[1,["S","4uDSWSYOya18lQXlqAnms251YdoJearBqE6FbRYDnPE"]]
,[2,["loungeStatus",{"queueId":"RQ9h","devices":"[{\\"app\\":\\"web\\",\\"name\\":\\"Karaoke\\",\\"type\\":\\"REMOTE_CONTROL\\"},{\\"name\\":\\"Sala\\",\\"type\\":\\"LOUNGE_SCREEN\\"}]"}]]
,[3,["onAutoplayModeChanged",{"autoplayMode":"UNSUPPORTED"}]]
]
`;

/** fetch falso: registra as chamadas e responde conforme a rota. */
function fakeFetch(routes) {
  const calls = [];
  const fn = async (url, init) => {
    const u = new URL(url);
    const body = new URLSearchParams(init?.body?.toString() ?? "");
    calls.push({ path: u.pathname, query: u.searchParams, body });
    const key = u.pathname.endsWith("/bc/bind") ? (u.searchParams.get("RID") === "1" ? "connect" : "command") : u.pathname.split("/").pop();
    const r = routes[key];
    const out = typeof r === "function" ? r(calls.length) : r;
    if (!out) return new Response("Not Found", { status: 404 });
    return new Response(typeof out.body === "string" ? out.body : JSON.stringify(out.body), { status: out.status ?? 200 });
  };
  fn.calls = calls;
  return fn;
}

test("normaliza o código da TV", () => {
  assert.equal(normalizePairingCode("123 456 789 012"), "123456789012");
  assert.throws(() => normalizePairingCode("1234"), LoungeError);
});

test("parseBindChunks lê os eventos, inclusive com JSON dentro de string", () => {
  const ev = parseBindChunks(BIND_OK);
  assert.equal(ev.length, 4);
  assert.deepEqual(ev[0], [0, ["c", "5463B9771254D788", "", 8]]);
  assert.equal(ev[2][1][0], "loungeStatus");
});

test("pareia com o código e devolve a tela", async () => {
  const f = fakeFetch({ get_screen: { body: { screen: { screenId: "scr123456", name: "TV da Sala", loungeToken: "tok1" } } } });
  const s = await pairWithCode("123456789012", f);
  assert.deepEqual(s, { screenId: "scr123456", name: "TV da Sala", loungeToken: "tok1" });
  assert.equal(f.calls[0].body.get("pairing_code"), "123456789012");
});

test("código inexistente vira erro amigável", async () => {
  const f = fakeFetch({});
  await assert.rejects(pairWithCode("123456789012", f), { code: "codigo_nao_encontrado" });
});

test("play conecta e envia setPlaylist com a fila inteira", async () => {
  const f = fakeFetch({ connect: { body: BIND_OK }, command: { body: "ok" } });
  const r = await sendToTv({ screenId: "scr123456", loungeToken: "tok1", deviceId: "dev-12345678", action: "play", videoIds: ["dQw4w9WgXcQ", "9bZkp7q19f0"], fetchFn: f });
  assert.equal(r.loungeToken, "tok1");
  assert.equal(r.screenOnline, true);
  const cmd = f.calls[1];
  assert.equal(cmd.body.get("req0__sc"), "setPlaylist");
  assert.equal(cmd.body.get("req0_videoId"), "dQw4w9WgXcQ");
  assert.equal(cmd.body.get("req0_videoIds"), "dQw4w9WgXcQ,9bZkp7q19f0");
  assert.equal(cmd.query.get("SID"), "5463B9771254D788");
  assert.equal(cmd.query.get("gsessionid"), "4uDSWSYOya18lQXlqAnms251YdoJearBqE6FbRYDnPE");
  assert.equal(cmd.query.get("AID"), "3");
  assert.equal(cmd.query.get("RID"), "2");
});

test("add manda um addVideo por vídeo, com ofs crescente", async () => {
  const f = fakeFetch({ connect: { body: BIND_OK }, command: { body: "ok" } });
  await sendToTv({ screenId: "scr123456", loungeToken: "tok1", deviceId: "dev-12345678", action: "add", videoIds: ["dQw4w9WgXcQ", "9bZkp7q19f0"], fetchFn: f });
  const cmds = f.calls.slice(1);
  assert.deepEqual(cmds.map((c) => c.body.get("req0__sc")), ["addVideo", "addVideo"]);
  assert.deepEqual(cmds.map((c) => c.body.get("ofs")), ["1", "2"]);
});

test("token expirado é renovado pelo screenId e devolvido", async () => {
  let connects = 0;
  const f = fakeFetch({
    connect: () => (++connects === 1 ? { status: 401, body: "Expired" } : { body: BIND_OK }),
    command: { body: "ok" },
    get_lounge_token_batch: { body: { screens: [{ screenId: "scr123456", loungeToken: "tok2" }] } },
  });
  const r = await sendToTv({ screenId: "scr123456", loungeToken: "tok1", deviceId: "dev-12345678", action: "pause", fetchFn: f });
  assert.equal(r.loungeToken, "tok2");
  assert.equal(f.calls.at(-1).body.get("req0__sc"), "pause");
});

test("rejeita IDs de vídeo inválidos", async () => {
  await assert.rejects(sendToTv({ screenId: "s", loungeToken: "t", deviceId: "d", action: "play", videoIds: ["<script>"], fetchFn: fakeFetch({}) }), { code: "video_invalido" });
});

test("API do Worker valida entrada e responde em JSON", async () => {
  const req = (path, body) => new Request(`https://x${path}`, { method: "POST", body: JSON.stringify(body) });
  let res = await handleApi(req("/api/tv/enviar", { screenId: "scr123456", deviceId: "dev-12345678", acao: "formatar" }), fakeFetch({}));
  assert.equal(res.status, 400);
  assert.equal((await res.json()).erro, "acao_invalida");

  res = await handleApi(req("/api/tv/parear", { codigo: "123456789012", deviceId: "dev-12345678" }), fakeFetch({}));
  assert.equal(res.status, 404);

  const f = fakeFetch({ connect: { body: BIND_OK }, command: { body: "ok" } });
  res = await handleApi(req("/api/tv/enviar", { screenId: "scr123456", loungeToken: "tok1", deviceId: "dev-12345678", acao: "play", videoIds: ["dQw4w9WgXcQ"] }), f);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, loungeToken: "tok1", tvConectada: true });
});
