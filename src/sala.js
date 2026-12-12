// A "sala" do karaokê: a fila compartilhada por todos os celulares e a TV
// pareada. Fica num Durable Object (um só para o site), assim todo mundo vê a
// mesma fila e o admin controla a mesma TV.

import { LoungeError, isVideoId, pairWithCode, sendToTv } from "./lounge.js";
import { proximaSugestao, tituloPorNext } from "./search.js";

export const COOLDOWN_MS = 10_000;
// Vídeo de contagem regressiva (5s) tocado entre uma música e outra.
export const CONTAGEM_ID = "z53sEOV21yY";

/** [a, b, c] -> [a, contagem, b, contagem, c] */
export function intercalar(ids) {
  return ids.flatMap((id, i) => (i === 0 ? [id] : [CONTAGEM_ID, id]));
}
const CHECAGEM_TV_MS = 15_000; // de quanto em quanto tempo perguntar à TV o que está tocando
export const NOME_AUTO = "📺 TV (automático)";
const SEM_TITULO = "Música escolhida pelo YouTube";
const MAX_FILA = 200;
const MAX_NOME = 30;
const MAX_TITULO = 150;

export class SalaError extends Error {
  constructor(code, message, status = 400, extra = {}) {
    super(message);
    this.code = code;
    this.status = status;
    this.extra = extra;
  }
}

const vazio = () => ({ tv: null, fila: [], filaNaTv: false, tocando: null, ultimos: {}, deviceId: crypto.randomUUID(), seq: 0 });

export function limparNome(nome) {
  return String(nome ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_NOME);
}

/** Lógica da sala, separada do Durable Object para poder testar em Node. */
export class SalaCore {
  /** @param {{get(k: string): Promise<any>, put(k: string, v: any): Promise<void>}} storage */
  constructor(storage, fetchFn = fetch) {
    this.storage = storage;
    this.fetchFn = fetchFn;
    this.s = null;
  }

  async carregar() {
    if (!this.s) this.s = (await this.storage.get("estado")) ?? vazio();
    return this.s;
  }

  async salvar() {
    await this.storage.put("estado", this.s);
  }

  async publico() {
    const s = await this.carregar();
    // A sugestão só aparece se não há música pedida depois da atual.
    const mostrarSugerida = s.sugerida && s.sugerida.para === s.tocando && s.fila.findLastIndex((m) => m.id === s.tocando) === s.fila.length - 1;
    return {
      tv: s.tv ? { nome: s.tv.nome } : null,
      sugerida: mostrarSugerida ? { id: s.sugerida.id, titulo: s.sugerida.titulo } : null,
      fila: s.fila.map(({ uid, id, titulo, nome, auto }) => ({ uid, id, titulo, nome, ...(auto && { auto: true }) })),
      tocando: s.tocando,
      intervalo: !!s.intervalo,
      filaNaTv: s.filaNaTv,
    };
  }

  /** Manda uma ação para a TV e guarda o token renovado e o que está tocando. */
  async tv(acao, videoIds = [], ouvirMs) {
    const s = await this.carregar();
    if (!s.tv) throw new SalaError("sem_tv", "Nenhuma TV conectada. O admin precisa parear a TV em Configuração.");
    const r = await sendToTv({ screenId: s.tv.screenId, loungeToken: s.tv.loungeToken, deviceId: s.deviceId, action: acao, videoIds, fetchFn: this.fetchFn, ouvirMs });
    s.tv.loungeToken = r.loungeToken;
    if (r.nowPlaying && r.nowPlaying !== CONTAGEM_ID) s.tocando = r.nowPlaying;
    await this.salvar();
    return r;
  }

  async adicionar({ deviceId, nome, videoId, titulo }, agora = Date.now()) {
    const s = await this.carregar();
    nome = limparNome(nome);
    if (!nome) throw new SalaError("sem_nome", "Diga seu nome antes de pedir uma música.");
    if (!isVideoId(videoId)) throw new SalaError("video_invalido", "Vídeo inválido.");
    if (typeof deviceId !== "string" || deviceId.length < 8 || deviceId.length > 64) throw new SalaError("device_invalido", "Aparelho inválido.");
    if (s.fila.length >= MAX_FILA) throw new SalaError("fila_cheia", "A fila está cheia. Espere algumas músicas tocarem.");

    // Cooldown por aparelho e por nome (trocar de nome ou limpar o navegador não burla).
    const chaves = [`d:${deviceId}`, `n:${nome.toLowerCase()}`];
    const ultimo = Math.max(-Infinity, ...chaves.map((k) => s.ultimos[k] ?? -Infinity));
    const espera = ultimo + COOLDOWN_MS - agora;
    if (espera > 0) {
      const seg = Math.ceil(espera / 1000);
      throw new SalaError("cooldown", `Calma! Espere ${seg}s para pedir outra música.`, 429, { espera: seg });
    }
    for (const k of Object.keys(s.ultimos)) if (s.ultimos[k] + COOLDOWN_MS < agora) delete s.ultimos[k];
    for (const k of chaves) s.ultimos[k] = agora;

    const item = { uid: ++s.seq, id: videoId, titulo: String(titulo ?? videoId).slice(0, MAX_TITULO), nome, em: agora };
    s.fila.push(item);
    s.sugerida = null; // a música pedida passa na frente da sugestão do YouTube
    await this.salvar();

    // Se a fila já está tocando na TV, a música entra no fim de lá também.
    let aviso = null;
    if (s.tv && s.filaNaTv) {
      try {
        await this.tv("add", [CONTAGEM_ID, videoId]);
      } catch (e) {
        aviso = "Música na fila, mas não consegui avisar a TV agora. O admin pode reenviar a fila.";
      }
    }
    return { ...(await this.publico()), aviso };
  }

  /**
   * Pergunta à TV o que está tocando (no máximo a cada 15s). Se for uma música
   * que não está na fila (o autoplay do YouTube escolheu sozinho quando a fila
   * acabou), ela entra na lista para todo mundo ver.
   */
  async atualizarTocando(agora = Date.now(), ouvirMs = 2500) {
    const s = await this.carregar();
    if (!s.tv || agora - (s.ultimaChecagem ?? 0) < CHECAGEM_TV_MS) return;
    s.ultimaChecagem = agora;
    let videoId, tempo;
    delete s.diag;
    try {
      ({ nowPlaying: videoId, tempo } = await this.tv("status", [], ouvirMs));
    } catch {
      return; // TV desligada ou YouTube fora do ar: tenta na próxima
    }
    if (tempo) s.tempo = tempo;
    s.intervalo = videoId === CONTAGEM_ID;
    if (s.intervalo) return this.salvar(); // contagem entre músicas: não entra na fila
    if (videoId && videoId !== s.tocando) {
      s.sugerida = null; // mudou de música: sugestão antiga não vale
      // Sugestão enviada que a TV não tocou (o autoplay escolheu outra): tira da lista.
      s.fila = s.fila.filter((m) => !m.pendente || m.id === videoId);
      for (const m of s.fila) if (m.id === videoId) delete m.pendente;
    }
    if (videoId) {
      s.tocando = videoId;
      const existente = s.fila.find((m) => m.id === videoId);
      if (existente?.auto && existente.titulo === SEM_TITULO) existente.titulo = await this.tituloDoVideo(videoId);
      if (!existente) {
        const titulo = await this.tituloDoVideo(videoId);
        s.fila.push({ uid: ++s.seq, id: videoId, titulo, nome: NOME_AUTO, em: agora, auto: true });
      }
    }
    // Conserta títulos que não vieram antes (até 2 por vez).
    for (const m of s.fila.filter((x) => x.titulo === SEM_TITULO).slice(0, 2)) m.titulo = await this.tituloDoVideo(m.id);
    s.sugerida = null; // sugestão de música removida a pedido
    await this.salvar();
  }

  /** Nada pedido depois da música atual? */
  semProxima() {
    const s = this.s;
    return !!s.tocando && s.fila.findLastIndex((m) => m.id === s.tocando) === s.fila.length - 1;
  }

  /**
   * Quando ninguém pediu a próxima, o site escolhe uma sugestão de karaokê
   * (relacionada à atual) e mostra em cinza. Se alguém pedir uma música, a
   * sugestão é descartada.
   */
  async atualizarSugestao() {
    const s = this.s;
    if (!this.semProxima()) {
      s.sugerida = null;
      return;
    }
    if (s.sugerida?.para === s.tocando) return;
    try {
      const sug = await proximaSugestao(s.tocando, new Set(s.fila.map((m) => m.id)), this.fetchFn);
      s.sugerida = sug ? { ...sug, para: s.tocando } : null;
    } catch {
      s.sugerida = null;
    }
  }

  /**
   * No último minuto da música, se ainda não há próxima, manda a sugestão para a
   * TV (no lugar do autoplay do YouTube, que pode escolher algo que não é karaokê).
   */
  async confirmarSugestao(agora = Date.now()) {
    const s = this.s;
    if (!s.tv || !s.sugerida || s.sugerida.para !== s.tocando || !this.semProxima()) return;
    const { id, titulo } = s.sugerida;
    s.sugerida = null;
    s.fila.push({ uid: ++s.seq, id, titulo, nome: NOME_AUTO, em: agora, auto: true, pendente: true });
    await this.salvar();
    try {
      await this.tv("add", [id]);
      s.filaNaTv = true;
      await this.salvar();
    } catch {
      /* se falhar, o autoplay do YouTube segue normalmente */
    }
  }

  /**
   * O YouTube só anuncia a próxima sugestão do autoplay nos segundos finais
   * do vídeo. Perto do fim, fica ouvindo a TV até a música acabar.
   */
  segundosRestantes(agora = Date.now()) {
    const t = this.s?.tempo;
    if (!t) return Infinity;
    return t.duracao - t.atual - (agora - t.em) / 1000;
  }

  /** Título pelo oEmbed público do YouTube (não precisa de chave). */
  async tituloDoVideo(videoId) {
    try {
      const url = `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}`;
      const f = this.fetchFn; // chamar como função solta: no Worker, fetch com outro "this" dá erro
      const res = await f(url);
      if (res.ok) return String((await res.json()).title ?? videoId).slice(0, MAX_TITULO);
      // oEmbed recusa vídeos com incorporação desativada (401): tenta pela página do vídeo
      const t = await tituloPorNext(videoId, f);
      if (t) return t.slice(0, MAX_TITULO);
    } catch {}
    return SEM_TITULO;
  }

  async aoVivo() {
    await this.carregar();
    const resta = this.segundosRestantes();
    // Envio automático da sugestão desligado: no teste real, o autoplay da TV
    // ignorou o addVideo e escolheu outra música.
    if (resta <= 35 && resta > -10 && !this.ouvindo) {
      // Escuta longa em segundo plano (não segura a resposta para o celular).
      this.ouvindo = true;
      this.s.ultimaChecagem = 0;
      this.atualizarTocando(Date.now(), Math.min(45_000, (Math.max(resta, 0) + 8) * 1000))
        .catch(() => {})
        .finally(() => (this.ouvindo = false));
    } else if (!this.ouvindo) {
      await this.atualizarTocando();
    }
    return this.publico();
  }

  // ---- Ações do admin ----

  async parear(codigo) {
    const s = await this.carregar();
    const tela = await pairWithCode(codigo, this.fetchFn);
    s.tv = { screenId: tela.screenId, nome: tela.name, loungeToken: tela.loungeToken };
    s.filaNaTv = false;
    s.tocando = null;
    await this.salvar();
    return this.publico();
  }

  async esquecerTv() {
    const s = await this.carregar();
    s.tv = null;
    s.filaNaTv = false;
    s.tocando = null;
    await this.salvar();
    return this.publico();
  }

  /** acao: tocar (envia a fila a partir de "de"), pause, resume, next, previous, status */
  async controle(acao, de) {
    const s = await this.carregar();
    let aviso = null;
    if (acao === "tocar") {
      const inicio = s.fila.findIndex((m) => m.uid === de);
      const lista = s.fila.slice(Math.max(0, inicio)).map((m) => m.id).slice(0, 25);
      if (!lista.length) throw new SalaError("fila_vazia", "A fila está vazia.");
      const r = await this.tv("play", intercalar(lista));
      s.filaNaTv = true;
      s.tocando = lista[0];
      s.intervalo = false;
      if (!r.screenOnline) aviso = "Enviado, mas a TV parece desligada ou com o app do YouTube fechado.";
    } else if (["pause", "resume", "next", "previous", "status"].includes(acao)) {
      const r = await this.tv(acao);
      if (!r.screenOnline) aviso = "A TV parece desligada ou com o app do YouTube fechado.";
    } else {
      throw new SalaError("acao_invalida", "Ação inválida.");
    }
    await this.salvar();
    return { ...(await this.publico()), aviso };
  }

  async remover(uid) {
    const s = await this.carregar();
    s.fila = s.fila.filter((m) => m.uid !== uid);
    await this.salvar();
    return this.publico();
  }

  async limpar() {
    const s = await this.carregar();
    s.fila = [];
    s.filaNaTv = false;
    s.tocando = null;
    await this.salvar();
    return this.publico();
  }
}

/** Durable Object: recebe {metodo, args} do Worker e chama a SalaCore. */
export class Sala {
  constructor(ctx) {
    this.core = new SalaCore(ctx.storage);
  }

  async fetch(request) {
    const { metodo, args = [] } = await request.json();
    const permitidos = ["aoVivo", "publico", "adicionar", "parear", "esquecerTv", "controle", "remover", "limpar"];
    try {
      if (!permitidos.includes(metodo)) throw new SalaError("metodo", "Método inválido.");
      return Response.json(await this.core[metodo](...args));
    } catch (e) {
      if (e instanceof SalaError) return Response.json({ erro: e.code, mensagem: e.message, ...e.extra }, { status: e.status });
      if (e instanceof LoungeError) {
        const status = e.code === "codigo_nao_encontrado" ? 404 : e.status ? 502 : 400;
        return Response.json({ erro: e.code, mensagem: e.message }, { status });
      }
      console.error(e);
      return Response.json({ erro: "interno", mensagem: "Erro inesperado." }, { status: 500 });
    }
  }
}
