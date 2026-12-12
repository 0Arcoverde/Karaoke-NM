// Testes de interface do site (public/index.html) num celular simulado (Pixel 5).
// Rodam sem internet: a API do Worker é trocada por uma sala falsa com
// page.route, então dá para conferir o que o celular manda sem TV e sem YouTube.
// A lógica de verdade da sala (cooldown, fila, TV) é testada em test/sala.test.js.
// Uso: npm run test:ui   (precisa do Chromium do Playwright: npx playwright install chromium)
import { test as testeNode, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium, devices } from "playwright";

const HTML = await readFile(new URL("../../public/index.html", import.meta.url), "utf8");
const SITE = "https://karaoke.test/"; // https: o site usa crypto.randomUUID, que só existe em contexto seguro
const SENHA = "senha-certa";
const RESULTADOS = [
  { videoId: "9K7rZv5WT9Y", titulo: "Evidências (Karaokê)", canal: "Canal A", duracao: "5:08" },
  { videoId: "yHa0us26NcU", titulo: "Anunciação (Karaokê)", canal: "Canal B", duracao: "5:05" },
];

/** Sala falsa: guarda o que o celular pediu e responde como o Worker. */
function salaFalsa() {
  const s = { tv: null, fila: [], tocando: null, filaNaTv: false, chamadas: [], seq: 0, tokenValido: true };
  s.publico = () => ({ tv: s.tv, fila: s.fila, tocando: s.tocando, filaNaTv: s.filaNaTv });
  return s;
}

let browser, ctx, page, sala;
const test = (nome, fn) => testeNode(nome, { timeout: 20_000 }, fn);

before(async () => { browser = await chromium.launch(); });
after(async () => { await browser?.close(); });
afterEach(async () => { await ctx?.close(); });

beforeEach(async () => {
  ctx = await browser.newContext({ ...devices["Pixel 5"] });
  page = await ctx.newPage();
  sala = salaFalsa();
  await ctx.route("**/*", async (route) => {
    const req = route.request();
    const { pathname, searchParams } = new URL(req.url());
    const json = (body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    const body = req.method() === "POST" ? req.postDataJSON() : null;
    if (pathname.startsWith("/api/")) sala.chamadas.push({ rota: pathname, body, auth: req.headers().authorization });
    const admin = () => req.headers().authorization === "Bearer tok-admin" && sala.tokenValido;

    switch (pathname) {
      case "/": return route.fulfill({ contentType: "text/html", body: HTML });
      case "/api/sala": return json(sala.publico());
      case "/api/buscar": return json({ resultados: searchParams.get("q") ? RESULTADOS : [] });
      case "/api/fila/adicionar":
        sala.fila.push({ uid: `u${++sala.seq}`, id: body.videoId, titulo: body.titulo, nome: body.nome });
        return json({ ...sala.publico(), aviso: null });
      case "/api/admin/login":
        return body.senha === SENHA ? json({ token: "tok-admin" }) : json({ erro: "senha", mensagem: "Senha errada." }, 401);
    }
    if (pathname.startsWith("/api/admin/")) {
      if (!admin()) return json({ erro: "nao_autorizado", mensagem: "Entre como admin de novo." }, 401);
      if (pathname === "/api/admin/parear") {
        if (body.codigo.replace(/\D/g, "") !== "123456789012") return json({ erro: "codigo_nao_encontrado", mensagem: "Código não encontrado ou expirado." }, 404);
        sala.tv = { nome: "TV da Sala" };
      }
      if (pathname === "/api/admin/esquecer-tv") sala.tv = null;
      if (pathname === "/api/admin/limpar") sala.fila = [];
      if (pathname === "/api/admin/remover") sala.fila = sala.fila.filter((m) => m.uid !== body.uid);
      if (pathname === "/api/admin/controle" && body.acao === "tocar") {
        const i = body.de ? sala.fila.findIndex((m) => m.uid === body.de) : 0;
        sala.tocando = sala.fila[i]?.id ?? null; sala.filaNaTv = true;
      }
      return json({ ...sala.publico(), aviso: null });
    }
    return route.fulfill({ status: 204, body: "" }); // miniaturas
  });
  await page.goto(SITE);
});

// ---------- ajudantes ----------
const statusTxt = () => page.locator("#status").innerText();
const chamadas = (rota) => sala.chamadas.filter((c) => c.rota === rota);
const esperarChamada = async (rota, n = 1) => { while (chamadas(rota).length < n) await page.waitForTimeout(20); return chamadas(rota)[n - 1]; };
// Espera do lado do Node (e não com waitForFunction), porque o teste do relógio falso congela os timers da página.
const esperarStatus = async (re) => { while (!re.test(await page.locator("#status").textContent())) await page.waitForTimeout(20); };

async function entrar(nome = "Ana") {
  await page.fill("#nome", nome);
  await page.press("#nome", "Enter");
  await page.locator("#pag-buscar").waitFor();
}
async function irPara(pag) {
  await page.click("#btnMenu");
  await page.click(`#menu [data-pag=${pag}]`);
  await page.locator(`#pag-${pag}`).waitFor();
}
async function buscar(q = "evidencias") {
  await page.fill("#busca", q);
  await page.press("#busca", "Enter");
  await page.locator("#resultados li").first().waitFor();
}
async function virarAdmin() {
  await irPara("config");
  await page.fill("#senha", SENHA);
  await page.press("#senha", "Enter");
  await page.locator("#btnLimpar").waitFor();
}

// ---------- nome ----------
test("primeira visita pede o nome antes de tudo e recusa nome vazio", async () => {
  assert.equal(await page.locator("#pag-nome").isVisible(), true);
  assert.equal(await page.locator("#btnMenu").isVisible(), false);
  await page.fill("#nome", "   ");
  await page.press("#nome", "Enter");
  assert.match(await statusTxt(), /Digite seu nome/);
  assert.equal(await page.locator("#pag-buscar").isVisible(), false);
});

test("com o nome, abre a busca e mostra quem está usando", async () => {
  await entrar("Ana");
  assert.equal(await page.locator("#quem").innerText(), "Ana");
  assert.match(await page.locator("#tituloPagina").innerText(), /Buscar/);
});

test("menu sanduíche abre, troca de página e fecha", async () => {
  await entrar();
  await irPara("fila");
  assert.equal(await page.locator("#menu").isVisible(), false);
  assert.equal(await page.locator("#pag-buscar").isVisible(), false);
  assert.match(await page.locator("#tituloPagina").innerText(), /Fila/);
});

// ---------- pedir música ----------
test("busca mostra resultados e '+ Fila' pede a música com nome e título", async () => {
  await entrar("Ana");
  await buscar();
  assert.equal(await page.locator("#resultados li").count(), 2);
  await page.locator("#resultados li button").first().click();
  const c = await esperarChamada("/api/fila/adicionar");
  assert.equal(c.body.nome, "Ana");
  assert.equal(c.body.videoId, "9K7rZv5WT9Y");
  assert.equal(c.body.titulo, "Evidências (Karaokê)");
  assert.match(c.body.deviceId, /^[0-9a-f-]{36}$/);
  await esperarStatus(/entrou na fila \(posição 1\)/);
});

test("pedir de novo antes de 10s avisa e nem chama o servidor", async () => {
  await entrar();
  await buscar();
  await page.locator("#resultados li button").nth(0).click();
  await esperarChamada("/api/fila/adicionar");
  await esperarStatus(/entrou na fila/);
  await page.locator("#resultados li button").nth(1).click();
  assert.match(await statusTxt(), /Calma! Espere \d+s/);
  assert.equal(chamadas("/api/fila/adicionar").length, 1);
});

test("link do YouTube: aceita vários formatos e recusa texto que não é link", async () => {
  await page.clock.install();
  await page.reload();
  await entrar();
  await page.locator("summary").click();
  await page.fill("#video", "isso não é um link");
  await page.click("#btnLink");
  assert.match(await statusTxt(), /Não reconheci/);

  const casos = {
    "https://www.youtube.com/watch?v=9K7rZv5WT9Y&t=10": "9K7rZv5WT9Y",
    "https://youtu.be/tVRSdH9QI5Q?si=abc": "tVRSdH9QI5Q",
    "https://www.youtube.com/shorts/yHa0us26NcU": "yHa0us26NcU",
    "https://m.youtube.com/watch?v=dQw4w9WgXcQ": "dQw4w9WgXcQ",
    "dQw4w9WgXcQ": "dQw4w9WgXcQ",
  };
  let n = 0;
  for (const [link, id] of Object.entries(casos)) {
    await page.fill("#video", link);
    await page.click("#btnLink");
    const c = await esperarChamada("/api/fila/adicionar", ++n);
    assert.equal(c.body.videoId, id, link);
    await esperarStatus(new RegExp(`posição ${n}\\)`)); // resposta processada: o cooldown já começou
    await page.clock.fastForward(11_000); // passa o cooldown
  }
});

test("a fila mostra quem pediu e o que está tocando", async () => {
  sala.fila = [
    { uid: "u1", id: "9K7rZv5WT9Y", titulo: "Evidências", nome: "Ana" },
    { uid: "u2", id: "yHa0us26NcU", titulo: "Anunciação", nome: "Bruno" },
  ];
  sala.tocando = "9K7rZv5WT9Y";
  sala.tv = { nome: "TV da Sala" };
  await entrar();
  await irPara("fila");
  await page.locator("#fila li.tocando").waitFor();
  const itens = await page.locator("#fila li").allInnerTexts();
  assert.match(itens[0], /🎶 Evidências[\s\S]*pedida por Ana/);
  assert.match(itens[1], /2\. Anunciação[\s\S]*pedida por Bruno/);
  assert.match(await page.locator("#agora").innerText(), /Tocando agora: Evidências/);
  assert.match(await page.locator("#tvInfo").innerText(), /TV da Sala/);
});

test("quem não é admin não vê controles da TV nem botões na fila", async () => {
  sala.fila = [{ uid: "u1", id: "9K7rZv5WT9Y", titulo: "Evidências", nome: "Ana" }];
  await entrar();
  await irPara("fila");
  await page.locator("#fila li").first().waitFor();
  assert.equal(await page.locator("[data-acao=tocar]").isVisible(), false);
  assert.equal(await page.locator("#fila li button").count(), 0);
});

// ---------- admin ----------
test("senha errada do admin mostra erro e não libera nada", async () => {
  await entrar();
  await irPara("config");
  await page.fill("#senha", "chute");
  await page.press("#senha", "Enter");
  await esperarStatus(/Senha errada/);
  assert.equal(await page.locator("#btnLimpar").isVisible(), false);
});

test("admin pareia a TV (código errado e certo) e esquece a TV", async () => {
  await entrar();
  await virarAdmin();
  assert.match(await page.locator("#quem").innerText(), /👑/);
  await page.fill("#codigo", "000000000000");
  await page.press("#codigo", "Enter");
  await esperarStatus(/Código não encontrado/);
  await page.fill("#codigo", "123 456 789 012");
  await page.press("#codigo", "Enter");
  await page.locator("#tvConectada").waitFor();
  assert.equal(await page.locator("#nomeTv").innerText(), "TV da Sala");
  assert.equal((await esperarChamada("/api/admin/parear", 2)).auth, "Bearer tok-admin");
  await page.click("#btnEsquecer");
  await page.locator("#formParear").waitFor();
});

test("admin toca, pausa, continua, pula, toca a partir de uma música e remove", async () => {
  sala.fila = [
    { uid: "u1", id: "9K7rZv5WT9Y", titulo: "Evidências", nome: "Ana" },
    { uid: "u2", id: "yHa0us26NcU", titulo: "Anunciação", nome: "Bruno" },
  ];
  sala.tv = { nome: "TV da Sala" };
  await entrar();
  await virarAdmin();
  await irPara("fila");
  await page.locator("#fila li button").first().waitFor();
  let n = 0;
  for (const acao of ["tocar", "pause", "resume", "next"]) {
    await page.click(`[data-acao=${acao}]`);
    assert.equal((await esperarChamada("/api/admin/controle", ++n)).body.acao, acao);
  }
  await page.locator("#fila li").nth(1).locator("button[title^=Tocar]").click();
  assert.deepEqual((await esperarChamada("/api/admin/controle", ++n)).body, { acao: "tocar", de: "u2" });
  await page.locator("#fila li").nth(0).locator("button[title=Remover]").click();
  assert.deepEqual((await esperarChamada("/api/admin/remover")).body, { uid: "u1" });
  await page.waitForFunction(() => document.querySelectorAll("#fila li").length === 1);
});

test("admin limpa a fila", async () => {
  sala.fila = [{ uid: "u1", id: "9K7rZv5WT9Y", titulo: "Evidências", nome: "Ana" }];
  await entrar();
  await virarAdmin();
  await page.click("#btnLimpar");
  await esperarChamada("/api/admin/limpar");
  await irPara("fila");
  assert.match(await page.locator("#fila").innerText(), /fila está vazia/);
});

test("login de admin expirado (401) tira a pessoa do modo admin", async () => {
  await entrar();
  await virarAdmin();
  sala.tokenValido = false;
  await page.click("#btnLimpar");
  await page.locator("#secLogin").waitFor();
  assert.equal(await page.locator("#quem").innerText(), "Ana");
});

test("nome e admin continuam depois de recarregar; trocar o nome funciona", async () => {
  await entrar("Ana");
  await virarAdmin();
  await page.reload();
  await page.locator("#quem").waitFor();
  assert.equal(await page.locator("#quem").innerText(), "Ana 👑");
  await irPara("config");
  await page.fill("#novoNome", "Ana Paula");
  await page.press("#novoNome", "Enter");
  assert.equal(await page.locator("#quem").innerText(), "Ana Paula 👑");
});

test("as páginas cabem na largura do celular (sem rolagem para o lado)", async () => {
  sala.fila = RESULTADOS.map((r, i) => ({ uid: `u${i}`, id: r.videoId, titulo: r.titulo.repeat(4), nome: "Alguém com um nome bem comprido" }));
  await entrar();
  await virarAdmin();
  await irPara("buscar");
  await buscar();
  for (const pag of ["buscar", "fila", "config"]) {
    await irPara(pag);
    const sobra = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(sobra <= 0, `a página ${pag} passa ${sobra}px da largura da tela`);
  }
});
