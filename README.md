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

#### Karaokê mais parecido com o original (sem mexer no tom)

A ordem dos karaokês leva em conta o quanto cada um se parece com a gravação original. Nada no áudio
é alterado; muda só a ordem da lista (`src/afinidade.js`).

- **Duração, em toda busca:** junto com a busca de karaokê, o Worker busca a música sem "karaoke",
  pega o primeiro resultado que não é karaokê/cover como original e sobe os karaokês de duração
  parecida (trechos, medleys e outras músicas descem).
- **Áudio, para as músicas já analisadas:** `scripts/comparar_audio.py` baixa o áudio do original e dos
  karaokês, tira o *chroma* (as 12 notas, sem oitava, com a afinação da gravação corrigida), testa as 12
  transposições (e uma mudança de tom de ±1/±2 semitons no meio da música) e mede a semelhança com DTW,
  tolerando vinheta, intro/final diferentes e andamento de ×0,5 a ×2. Um karaokê 2 semitons abaixo conta
  como igual ao original, e a busca mostra "2 semitons abaixo do original". Com áudio real, a mesma
  música dá 0,76–0,88 e outras músicas, até ~0,71: a busca confirma a partir de 0,75 e descarta abaixo
  de 0,72. O resultado vai para `src/afinidade-dados.js`. Leva ~2–3 s por karaokê (fora o download).

O YouTube bloqueia download de áudio vindo de servidores (Cloudflare, GitHub Actions), então a análise
de áudio roda no seu computador e o resultado entra por commit:

```bash
pip install yt-dlp numpy     # e o ffmpeg
python scripts/comparar_audio.py "evidencias" "garota de ipanema"
python scripts/comparar_audio.py --arquivo musicas.txt      # uma música por linha
git add src/afinidade-dados.js && git commit -m "Afinidade de áudio" && git push
```

### Endereço no Cloudflare Pages

O site também sai em **https://karaoke-nm.pages.dev** (o nome do projeto no Pages vira o subdomínio).
O Pages serve a página (`public/`) e repassa `/api/*` ao Worker por um *service binding*
(`pages/wrangler.toml` e `pages/functions/api/[[path]].js`): a fila (Durable Object) e a senha do admin
continuam no Worker, porque o Pages não consegue declarar Durable Objects. Os dois endereços mostram a mesma fila.

O deploy do GitHub Actions publica o Worker e depois o Pages, e cria o projeto no Pages na primeira vez.
Para usar outro subdomínio, crie a variável `PAGES_PROJECT` (ex.: `vamoscantar`) no environment
"Cloudflare" do GitHub. O token `CLOUDFLARE_API_TOKEN` precisa da permissão **Cloudflare Pages: Edit**,
além das de Workers.

### Rodar localmente

```bash
npm install
npm run dev            # wrangler dev, abre em http://localhost:8787
npm run pages:dev      # com o "npm run dev" rodando: a versão do Pages em http://localhost:8788
npm test               # testes unitários (sem rede)
npm run smoke:lounge   # confere se o protocolo do YouTube ainda responde (usa a rede, não precisa de TV)
```

TV e celular **não** precisam estar na mesma rede: o pareamento passa pelos servidores do YouTube.

### Riscos (leia antes de lançar)

- A Lounge API e a busca (InnerTube) **não são oficiais nem documentadas**. O Google pode mudá-la ou bloqueá-la a qualquer momento.
  O `npm run smoke:lounge` ajuda a perceber rápido quando quebrar.
- As [políticas para desenvolvedores da API do YouTube](https://developers.google.com/youtube/terms/developer-policies)
  (seção III.D.7) proíbem usar APIs não documentadas sem permissão. O app não usa
  nenhuma chave da YouTube Data API, então não há chave para ser revogada.
- Algumas TVs mostram anúncios entre os vídeos, e o app pode exibir sugestões no fim da fila. Não temos controle sobre isso.
- Plano B: a "página da TV" aberta no navegador da TV com o IFrame Player oficial.
