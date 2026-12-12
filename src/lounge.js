// Cliente mínimo da "Lounge API" do YouTube: o protocolo usado pelo recurso
// "Conectar com código de TV" do app do YouTube em smart TVs.
//
// ATENÇÃO: essa API NÃO é pública nem documentada pelo Google. Ela pode mudar
// ou parar de funcionar a qualquer momento, e usá-la vai contra a seção III.D.7
// das políticas para desenvolvedores da API do YouTube. Este módulo é
// experimental e fica isolado do resto do app (não usa a chave da Data API).
//
// Referências da comunidade: pyytlounge (Python) e ytcast (Go).

export const LOUNGE_BASE = "https://www.youtube.com/api/lounge";

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

export class LoungeError extends Error {
  /** @param {string} code @param {string} message @param {number} [status] */
  constructor(code, message, status) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export function isVideoId(id) {
  return typeof id === "string" && VIDEO_ID.test(id);
}

/** Normaliza o código mostrado na TV (12 dígitos, às vezes com espaços). */
export function normalizePairingCode(code) {
  const digits = String(code ?? "").replace(/\D/g, "");
  if (digits.length !== 12) {
    throw new LoungeError("codigo_invalido", "O código da TV tem 12 dígitos.");
  }
  return digits;
}

function form(data) {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(data)) {
    if (v !== undefined && v !== null) body.set(k, String(v));
  }
  return body;
}

async function postForm(fetchFn, url, data) {
  return fetchFn(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form(data),
  });
}

/**
 * Troca o código mostrado na TV pelos dados da tela.
 * @returns {Promise<{screenId: string, name: string, loungeToken: string}>}
 */
export async function pairWithCode(code, fetchFn = fetch) {
  const pairingCode = normalizePairingCode(code);
  const res = await postForm(fetchFn, `${LOUNGE_BASE}/pairing/get_screen`, {
    pairing_code: pairingCode,
  });
  if (res.status === 404) {
    throw new LoungeError("codigo_nao_encontrado", "Código não encontrado ou expirado. Gere um novo na TV.", 404);
  }
  if (!res.ok) {
    throw new LoungeError("falha_pareamento", `Falha ao parear (HTTP ${res.status}).`, res.status);
  }
  const { screen } = await res.json();
  if (!screen?.screenId || !screen?.loungeToken) {
    throw new LoungeError("resposta_inesperada", "Resposta inesperada do YouTube ao parear.");
  }
  return { screenId: screen.screenId, name: screen.name ?? "TV", loungeToken: screen.loungeToken };
}

/** Gera um loungeToken novo a partir do screenId (o token dura cerca de 14 dias). */
export async function refreshLoungeToken(screenId, fetchFn = fetch) {
  const res = await postForm(fetchFn, `${LOUNGE_BASE}/pairing/get_lounge_token_batch`, {
    screen_ids: screenId,
  });
  if (!res.ok) {
    throw new LoungeError("falha_token", `Falha ao renovar o acesso à TV (HTTP ${res.status}).`, res.status);
  }
  const data = await res.json();
  const token = data?.screens?.[0]?.loungeToken;
  if (!token) throw new LoungeError("resposta_inesperada", "Resposta inesperada ao renovar o acesso.");
  return token;
}

/**
 * Lê as respostas do canal "bind" (formato BrowserChannel): blocos
 * "<tamanho>\n<json>". Em vez de confiar no tamanho (bytes x caracteres),
 * localiza cada array JSON contando colchetes.
 * @returns {Array<[number, [string, ...any[]]]>}
 */
export function parseBindChunks(text) {
  const events = [];
  let i = 0;
  while (i < text.length) {
    const start = text.indexOf("[", i);
    if (start < 0) break;
    let depth = 0;
    let inString = false;
    let end = -1;
    for (let j = start; j < text.length; j++) {
      const ch = text[j];
      if (inString) {
        if (ch === "\\") j++;
        else if (ch === '"') inString = false;
      } else if (ch === '"') inString = true;
      else if (ch === "[") depth++;
      else if (ch === "]" && --depth === 0) {
        end = j;
        break;
      }
    }
    if (end < 0) break;
    events.push(...JSON.parse(text.slice(start, end + 1)));
    i = end + 1;
  }
  return events;
}

/**
 * Uma sessão de "controle remoto" com a TV. É curta: abre, manda comandos e
 * acaba junto com a requisição do Worker.
 */
export class LoungeSession {
  /**
   * @param {{loungeToken: string, deviceId: string, name?: string, fetchFn?: typeof fetch}} opts
   */
  constructor({ loungeToken, deviceId, name = "Karaokê", fetchFn = fetch }) {
    this.loungeToken = loungeToken;
    this.deviceId = deviceId;
    this.name = name;
    this.fetchFn = fetchFn;
    this.sid = null;
    this.gsessionid = null;
    this.lastEventId = null;
    this.ofs = 1;
    this.rid = 1;
    this.screenOnline = false;
    this.nowPlaying = null; // videoId tocando na TV, se ela informar
    this.upNext = undefined; // próxima sugestão do autoplay (undefined = TV não informou)
  }

  async connect() {
    const url = `${LOUNGE_BASE}/bc/bind?RID=1&VER=8&CVER=1&auth_failure_option=send_error`;
    const res = await postForm(this.fetchFn, url, {
      app: "web",
      "mdx-version": "3",
      name: this.name,
      id: this.deviceId,
      device: "REMOTE_CONTROL",
      capabilities: "que,dsdtr,atp",
      magnaKey: "cloudPairedDevice",
      ui: "false",
      theme: "cl",
      loungeIdToken: this.loungeToken,
    });
    if (res.status === 401) throw new LoungeError("token_expirado", "Acesso à TV expirou.", 401);
    if (!res.ok) throw new LoungeError("falha_conexao", `Falha ao conectar na TV (HTTP ${res.status}).`, res.status);
    this.handleEvents(parseBindChunks(await res.text()));
    if (!this.sid || !this.gsessionid) {
      throw new LoungeError("resposta_inesperada", "O YouTube não abriu a sessão com a TV.");
    }
  }

  handleEvents(events) {
    if (this.log) for (const ev of events) this.log.push(ev);
    for (const [id, [type, ...args]] of events) {
      this.lastEventId = id;
      if (!["c", "S", "loungeStatus", "noop"].includes(type)) (this.vistos ??= []).push(type === "nowPlaying" || type === "autoplayUpNext" ? [type, JSON.stringify(args).slice(0, 200)] : type);
      if (type === "c") this.sid = args[0];
      else if (type === "S") this.gsessionid = args[0];
      else if (type === "nowPlaying") {
        this.nowPlaying = args[0]?.videoId || this.nowPlaying;
        const cur = Number(args[0]?.currentTime), dur = Number(args[0]?.duration);
        if (dur > 0 && cur >= 0) this.tempo = { atual: cur, duracao: dur, em: Date.now() };
      }
      // Ao conectar, a TV manda o estado da fila dela: "videoId" é o vídeo atual
      // (inclusive os que o autoplay escolheu).
      else if (type === "autoplayUpNext") this.upNext = args[0]?.videoId || null;
      else if (type === "playlistModified") this.nowPlaying = args[0]?.videoId || this.nowPlaying;
      else if (type === "loungeStatus") {
        try {
          const devices = JSON.parse(args[0]?.devices ?? "[]");
          this.screenOnline = devices.some((d) => d.type === "LOUNGE_SCREEN");
        } catch {
          /* ignora */
        }
      }
    }
  }

  /** Envia um comando (ex.: setPlaylist, addVideo, pause, play, next). */
  async command(name, params = {}) {
    if (!this.sid) throw new LoungeError("sem_sessao", "Sessão com a TV não está aberta.");
    this.rid += 1;
    const query = new URLSearchParams({
      name: this.name,
      loungeIdToken: this.loungeToken,
      SID: this.sid,
      AID: String(this.lastEventId ?? 0),
      gsessionid: this.gsessionid,
      device: "REMOTE_CONTROL",
      app: "youtube-desktop",
      VER: "8",
      v: "2",
      RID: String(this.rid),
    });
    const body = { count: 1, ofs: this.ofs, req0__sc: name };
    for (const [k, v] of Object.entries(params)) body[`req0_${k}`] = v;
    this.ofs += 1;
    const res = await postForm(this.fetchFn, `${LOUNGE_BASE}/bc/bind?${query}`, body);
    if (res.status === 401) throw new LoungeError("token_expirado", "Acesso à TV expirou.", 401);
    if (!res.ok) throw new LoungeError("falha_comando", `A TV recusou o comando ${name} (HTTP ${res.status}).`, res.status);
  }

  /**
   * Lê os eventos que a TV mandar durante "ms" milissegundos (o canal de
   * eventos é um long-poll; cortamos a leitura no tempo limite).
   */
  async lerEventos(ms = 2500) {
    if (!this.sid) throw new LoungeError("sem_sessao", "Sessão com a TV não está aberta.");
    const query = new URLSearchParams({
      name: this.name,
      loungeIdToken: this.loungeToken,
      SID: this.sid,
      AID: String(this.lastEventId ?? 0),
      gsessionid: this.gsessionid,
      device: "REMOTE_CONTROL",
      app: "youtube-desktop",
      VER: "8",
      v: "2",
      RID: "rpc",
      CI: "0",
      TYPE: "xmlhttp",
    });
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ms);
    let texto = "";
    try {
      const f = this.fetchFn; // função solta: no Worker, fetch com outro "this" dá erro
      const res = await f(`${LOUNGE_BASE}/bc/bind?${query}`, { signal: ctrl.signal });
      if (!res.ok || !res.body) return;
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        texto += dec.decode(value, { stream: true });
      }
      reader.cancel().catch(() => {});
    } catch {
      // tempo esgotado ou conexão cortada: usa o que chegou
    } finally {
      clearTimeout(timer);
    }
    try {
      this.handleEvents(parseBindChunks(texto));
    } catch {
      /* resposta parcial */
    }
  }

  /** Substitui a fila da TV e começa a tocar o primeiro vídeo. */
  setQueue(videoIds) {
    return this.command("setPlaylist", {
      videoId: videoIds[0],
      videoIds: videoIds.join(","),
      currentIndex: 0,
      currentTime: 0,
      listId: "",
    });
  }

  addVideo(videoId) {
    return this.command("addVideo", { videoId });
  }
}

const ACTIONS = {
  play: (s, ids) => s.setQueue(ids),
  add: async (s, ids) => {
    for (const id of ids) await s.addVideo(id);
  },
  pause: (s) => s.command("pause"),
  resume: (s) => s.command("play"),
  next: (s) => s.command("next"),
  // Pergunta à TV o que está tocando.
  // Pergunta o que está tocando e escuta a TV por um tempo (só consulta, não muda nada na TV).
  status: async (s) => {
    await s.command("getNowPlaying");
    await s.lerEventos(s.ouvirMs ?? 2500);
  },
  previous: (s) => s.command("previous"),
};

export const ACTION_NAMES = Object.keys(ACTIONS);

/**
 * Abre uma sessão, executa a ação e devolve o token usado (renovado, se o
 * antigo tinha expirado), para o celular guardar.
 */
export async function sendToTv({ screenId, loungeToken, deviceId, action, videoIds = [], fetchFn = fetch, ouvirMs }) {
  const run = ACTIONS[action];
  if (!run) throw new LoungeError("acao_invalida", `Ação desconhecida: ${action}`);
  if ((action === "play" || action === "add") && videoIds.length === 0) {
    throw new LoungeError("fila_vazia", "Nenhum vídeo para enviar.");
  }
  if (!videoIds.every(isVideoId)) throw new LoungeError("video_invalido", "ID de vídeo inválido.");

  let token = loungeToken;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!token) token = await refreshLoungeToken(screenId, fetchFn);
    const session = new LoungeSession({ loungeToken: token, deviceId, fetchFn });
    session.ouvirMs = ouvirMs;
    try {
      await session.connect();
      await run(session, videoIds);
      return { loungeToken: token, screenOnline: session.screenOnline, nowPlaying: session.nowPlaying, upNext: session.upNext, tempo: session.tempo, vistos: session.vistos };
    } catch (err) {
      if (err instanceof LoungeError && err.code === "token_expirado" && attempt === 0) {
        token = null;
        continue;
      }
      throw err;
    }
  }
  throw new LoungeError("token_expirado", "Não foi possível renovar o acesso à TV. Pareie de novo.");
}
