// Teste de ponta a ponta com uma "TV virtual": abre o youtube.com/tv num Chromium
// com user-agent de smart TV, pega o código de "Vincular com código de TV" e usa o
// site como dois celulares (Ana e o admin). Confere no vídeo da TV se a música
// começa, pausa, continua e pula. Usa a rede de verdade (YouTube). Não roda no CI.
//
// Uso:
//   echo 'ADMIN_PASSWORD="teste"' > .dev.vars && npm run dev      # num terminal
//   E2E_SENHA=teste npm run e2e:tv                                 # em outro
//   E2E_SENHA=... npm run e2e:tv -- https://karaoke-nm.bielgio10.workers.dev   (site publicado; mexe na fila real)
// Capturas de tela ficam em ./e2e-shots/.
import { mkdirSync } from "node:fs";
import { chromium, devices } from "playwright";

const SITE = process.argv[2] || "http://localhost:8787";
const SENHA = process.env.E2E_SENHA;
if (!SENHA) { console.error("Defina E2E_SENHA com a senha do admin (ADMIN_PASSWORD)."); process.exit(2); }
const S = "e2e-shots/";
mkdirSync(S, { recursive: true });
const UA_TV = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 Cobalt/25.lts.30.1034943-gold (unlike Gecko), Unknown_TV_Unknown_0/Unknown (Unknown, Unknown)";

const t0 = Date.now();
const log = (m) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1).padStart(5)}s] ${m}`);
let falhas = 0;
const confere = (ok, msg) => { log(`${ok ? "OK   " : "FALHA"} ${msg}`); if (!ok) falhas++; };

/** Estado do <video> da TV virtual. */
const estadoTv = (tv) => tv.evaluate(() => {
  const v = document.querySelector("video");
  return v ? { tocando: !v.paused, t: Math.round(v.currentTime) } : null;
});

/** Abre a TV virtual e devolve o código de 12 dígitos. As telas de boas-vindas variam, por isso tenta algumas vezes. */
async function abrirTv(tv) {
  for (let tentativa = 1; tentativa <= 4; tentativa++) {
    await tv.goto("https://www.youtube.com/tv", { waitUntil: "domcontentloaded" });
    await tv.waitForTimeout(8000);
    for (let k = 0; k < 4; k++) { // Get started → More options → Watch as guest
      let alvo = null;
      for (const x of ["Watch as guest", "More options", "Get started"]) {
        if (await tv.getByText(x, { exact: true }).first().isVisible().catch(() => false)) { alvo = x; break; }
      }
      if (!alvo) break;
      await tv.getByText(alvo, { exact: true }).first().click({ force: true });
      await tv.waitForTimeout(alvo === "Watch as guest" ? 6000 : 2500);
    }
    await tv.keyboard.press("ArrowLeft"); // menu lateral; "Settings" é o último item
    for (let i = 0; i < 15; i++) { await tv.keyboard.press("ArrowDown"); await tv.waitForTimeout(250); }
    await tv.keyboard.press("Enter");
    await tv.waitForTimeout(4000);
    if (!(await tv.getByText("Link with TV code").count())) { log(`TV virtual: tentativa ${tentativa} não chegou nas configurações`); continue; }
    await tv.getByText("Link with TV code").first().click({ force: true });
    await tv.waitForTimeout(6000);
    const m = (await tv.innerText("body")).match(/\d{3} \d{3} \d{3} \d{3}/);
    if (m) return m[0];
  }
  throw new Error("A TV virtual não mostrou o código de pareamento.");
}

async function celular(browser, nome) {
  const p = await (await browser.newContext({ ...devices["Pixel 5"] })).newPage();
  await p.goto(SITE);
  await p.fill("#nome", nome);
  await p.press("#nome", "Enter");
  await p.locator("#pag-buscar").waitFor();
  return p;
}
async function irPara(p, pag) { await p.click("#btnMenu"); await p.click(`#menu [data-pag=${pag}]`); await p.locator(`#pag-${pag}`).waitFor(); }
async function statusDepois(p, acao) {
  await p.evaluate(() => (document.getElementById("status").textContent = ""));
  await acao();
  await p.waitForFunction(() => { const t = document.getElementById("status").textContent; return t && !/Enviando|Conectando|Buscando/.test(t); }, null, { timeout: 30000 });
  return p.locator("#status").textContent();
}
async function pedir(p, busca) {
  await irPara(p, "buscar");
  await p.fill("#busca", busca);
  await p.evaluate(() => document.getElementById("resultados").replaceChildren()); // não confundir com a busca anterior
  const t = Date.now();
  await p.press("#busca", "Enter");
  await p.locator("#resultados li").first().waitFor({ timeout: 20000 });
  const titulo = await p.locator("#resultados li b").first().innerText();
  log(`busca "${busca}": ${await p.locator("#resultados li").count()} resultados em ${Date.now() - t} ms; 1º: ${titulo}`);
  log(`pedido → ${await statusDepois(p, () => p.locator("#resultados li button").first().click())}`);
  return titulo;
}

const browser = await chromium.launch({ args: ["--autoplay-policy=no-user-gesture-required"] });
try {
  const tv = await (await browser.newContext({ viewport: { width: 1280, height: 720 }, userAgent: UA_TV })).newPage();
  const codigo = await abrirTv(tv);
  log(`TV virtual pronta, código ${codigo}`);

  // Admin pareia a TV
  const admin = await celular(browser, "Admin");
  await irPara(admin, "config");
  await admin.fill("#senha", SENHA);
  log(`login admin → ${await statusDepois(admin, () => admin.press("#senha", "Enter"))}`);
  await admin.locator("#tvConectada, #formParear").first().waitFor();
  await admin.waitForTimeout(1000); // a sala chega logo depois do login
  if (await admin.locator("#tvConectada").isVisible()) await admin.click("#btnEsquecer"); // TV de uma rodada anterior
  await admin.locator("#formParear").waitFor();
  if (/localhost|127\.0\.0\.1/.test(SITE)) await statusDepois(admin, () => admin.click("#btnLimpar")); // fila limpa (só no ambiente local)
  await admin.fill("#codigo", "000000000000");
  log(`código errado → ${await statusDepois(admin, () => admin.press("#codigo", "Enter"))}`);
  await admin.fill("#codigo", codigo);
  const tp = Date.now();
  log(`código certo → ${await statusDepois(admin, () => admin.press("#codigo", "Enter"))} (${Date.now() - tp} ms)`);
  confere(await admin.locator("#tvConectada").isVisible(), "admin pareou a TV virtual");

  // Ana pede duas músicas (com o cooldown de 10s no meio)
  const ana = await celular(browser, "Ana");
  const m1 = await pedir(ana, "evidencias karaoke");
  log(`pedir de novo na hora → ${await statusDepois(ana, () => ana.locator("#resultados li button").nth(1).click())}`);
  await ana.waitForTimeout(10_500);
  const m2 = await pedir(ana, "anunciacao alceu valenca karaoke");

  // O admin vê a fila e toca
  await irPara(admin, "fila");
  await admin.locator("#fila li", { hasText: m2 }).waitFor({ timeout: 10000 });
  confere((await admin.locator("#fila li").count()) >= 2, `o admin vê as 2 músicas da Ana na fila`);
  log(`tocar → ${await statusDepois(admin, () => admin.click("[data-acao=tocar]"))}`);
  await tv.waitForTimeout(10000);
  const e1 = await estadoTv(tv);
  confere(e1?.tocando && e1.t > 0, `a TV começou a tocar (${JSON.stringify(e1)})`);
  await tv.screenshot({ path: S + "tv-tocando.png" });

  log(`pausar → ${await statusDepois(admin, () => admin.click("[data-acao=pause]"))}`);
  await tv.waitForTimeout(3000);
  confere((await estadoTv(tv))?.tocando === false, "a TV pausou");
  log(`continuar → ${await statusDepois(admin, () => admin.click("[data-acao=resume]"))}`);
  await tv.waitForTimeout(3000);
  confere((await estadoTv(tv))?.tocando === true, "a TV voltou a tocar");

  await irPara(ana, "fila");
  await ana.waitForTimeout(6000);
  log(`Ana vê: ${(await ana.locator("#agora").textContent()) || "(nada em 'tocando agora')"}`);
  confere((await ana.locator("#agora").textContent()).includes(m1), "a Ana vê a 1ª música em 'Tocando agora'");

  log(`próxima → ${await statusDepois(admin, () => admin.click("[data-acao=next]"))}`);
  await tv.waitForTimeout(8000);
  const e2 = await estadoTv(tv);
  log(`TV depois de pular: ${JSON.stringify(e2)} | ${(await tv.innerText("body")).replace(/\s+/g, " ").slice(0, 120)}`);
  await tv.screenshot({ path: S + "tv-proxima.png" });
  confere(e2 && e2.t < e1.t + 10, "a TV trocou de vídeo (o tempo voltou para o começo)");

  await admin.screenshot({ path: S + "admin-fila.png", fullPage: true });
  await ana.screenshot({ path: S + "ana-fila.png", fullPage: true });
} finally {
  await browser.close();
}
console.log(falhas ? `\n${falhas} verificação(ões) falharam.` : "\nTudo certo.");
process.exit(falhas ? 1 : 0);
