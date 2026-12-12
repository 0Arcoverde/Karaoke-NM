# Karaokê NM

Karaokê online em português, gratuito. Toca vídeos de karaokê do YouTube.

## Protótipo: tocar no app do YouTube da smart TV (experimental)

O celular monta a fila e manda os vídeos direto para o **app do YouTube da TV**,
usando o mesmo pareamento do "Vincular com código de TV".

### Como funciona

```
Celular (public/index.html) ──► Cloudflare Worker (src/worker.js) ──► youtube.com/api/lounge ──► App do YouTube na TV
```

1. Na TV: YouTube → Configurações → **Vincular com código de TV**. Aparece um código de 12 dígitos.
2. No celular, a pessoa digita o código. O Worker troca o código por um `screenId` e um `loungeToken`
   (o token dura cerca de 14 dias e é renovado sozinho pelo `screenId`). O celular guarda isso no `localStorage`.
3. "Tocar fila na TV" envia `setPlaylist` com todos os vídeos; músicas adicionadas depois entram com `addVideo`.
   Pausar, continuar e próxima também funcionam.

O Worker existe porque o navegador não consegue chamar a Lounge API direto (CORS). Ele não guarda nada:
cada requisição abre uma sessão curta com a TV, manda o comando e termina.

### Como a festa funciona

- Cada pessoa abre o site no celular, diz o nome e pede músicas pela busca. Há um intervalo de **10 segundos**
  entre pedidos de uma mesma pessoa (conferido no servidor, por aparelho e por nome).
- A fila é **compartilhada**: todo mundo vê a mesma lista, com o nome de quem pediu. Ela fica num Durable Object
  da Cloudflare (`src/sala.js`).
- O **admin** entra em ⚙️ Configuração com a senha, pareia a TV e controla a fila (tocar, pausar, pular,
  remover, limpar). A senha vem do segredo `ADMIN_PASSWORD` do environment "Cloudflare" no GitHub; o deploy
  copia esse segredo para o Worker.
- O menu ☰ no topo separa Buscar, Fila e Configuração.

### Busca de músicas

`GET /api/buscar?q=...` usa a API interna do site do YouTube (InnerTube, `youtubei/v1/search`), também
**não oficial**: não precisa de chave nem tem cota, mas pode mudar ou ser bloqueada. A busca acrescenta
"karaoke" ao texto, ignora transmissões ao vivo e põe primeiro os vídeos com "karaokê" no título. Cada busca
fica 1 dia em cache na borda da Cloudflare. Se a busca falhar, ainda dá para colar o link do vídeo.

### Rodar localmente

```bash
npm install
npm run dev            # wrangler dev, abre em http://localhost:8787
npm test               # testes unitários (sem rede)
npm run smoke:lounge   # confere se o protocolo do YouTube ainda responde (usa a rede, não precisa de TV)
npm run test:ui        # testes de interface num celular simulado (Playwright, sem rede)
E2E_SENHA=... npm run e2e:tv   # ponta a ponta com uma "TV virtual" (youtube.com/tv no Chromium); veja o topo do script
```

Os testes de interface (`test/ui/`) trocam a API por uma sala falsa e conferem o que o celular manda
(nome, busca, cooldown, links, admin, controles, largura no celular). Precisam do Chromium do Playwright
(`npx playwright install chromium`) e rodam no GitHub Actions a cada push (workflow "Testes").

O `e2e:tv` abre o youtube.com/tv com user-agent de smart TV, pega o código de "Vincular com código de TV"
e confere no vídeo da TV se a música começa, pausa, continua e pula. Usa a rede de verdade e não roda no CI.
De IP de datacenter, o YouTube às vezes pede "confirme que não é um robô" na segunda música.

TV e celular **não** precisam estar na mesma rede: o pareamento passa pelos servidores do YouTube.

### Riscos (leia antes de lançar)

- A Lounge API e a busca (InnerTube) **não são oficiais nem documentadas**. O Google pode mudá-la ou bloqueá-la a qualquer momento.
  O `npm run smoke:lounge` ajuda a perceber rápido quando quebrar.
- As [políticas para desenvolvedores da API do YouTube](https://developers.google.com/youtube/terms/developer-policies)
  (seção III.D.7) proíbem usar APIs não documentadas sem permissão. O app não usa
  nenhuma chave da YouTube Data API, então não há chave para ser revogada.
- Algumas TVs mostram anúncios entre os vídeos, e o app pode exibir sugestões no fim da fila. Não temos controle sobre isso.
- Plano B: a "página da TV" aberta no navegador da TV com o IFrame Player oficial.
