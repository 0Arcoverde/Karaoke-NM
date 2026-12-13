// Ordena os karaokês pela semelhança com a versão original da música, sem ligar para o tom.
//
// Dois sinais, os dois indiferentes ao tom (nenhum áudio é alterado):
//   1. Duração (na hora, em toda busca): a busca também procura a música sem "karaoke", pega o
//      primeiro resultado que não é karaokê/cover como a versão original e dá nota maior aos
//      karaokês com duração parecida. Um karaokê com metade do tempo costuma ser só um trecho,
//      um medley ou outra música.
//   2. Áudio (quando já foi calculado): scripts/comparar_audio.py compara o chroma (as 12 notas,
//      sem oitava) do original com o de cada karaokê, testando as 12 transposições, e grava a
//      semelhança em src/afinidade-dados.js. Esse sinal vale mais que a duração.
//
// A ordem do YouTube continua contando, para desempatar e para os vídeos ainda não analisados.

import DADOS from "./afinidade-dados.js";

export const KARAOKE = /karaok|karaoque|playback|sing along|lyrics|com letra/i;
// Semelhança de áudio (0..1): a partir de CONFIRMA o karaokê é a mesma música; abaixo de DESCARTA,
// não é. Entre os dois, inconclusivo. FOLGA: para confirmar, também precisa estar perto do melhor.
export const CONFIRMA = 0.75;
export const DESCARTA = 0.72;
export const FOLGA = 0.1;
const NAO_ORIGINAL = /karaok|karaoque|playback|instrumental|cover|reac|tutorial|aula|cifra|letra|lyrics/i;

/** "1:02:03" ou "4:58" -> segundos (null se não der para ler). */
export function segundos(duracao) {
  const partes = String(duracao ?? "").split(":").map(Number);
  if (partes.length < 2 || partes.some((n) => !Number.isFinite(n))) return null;
  return partes.reduce((s, n) => s * 60 + n, 0);
}

/** Primeiro resultado da busca sem "karaoke" que parece ser a música original. */
export function escolherOriginal(resultados) {
  return resultados.find((r) => !NAO_ORIGINAL.test(r.titulo) && segundos(r.duracao) >= 60) ?? null;
}

/** 1 quando as durações batem; cai até 0 quando uma tem 35% a mais que a outra. */
export function notaDuracao(karaoke, original) {
  if (!karaoke || !original) return null;
  return Math.max(0, 1 - Math.abs(Math.log(karaoke / original)) / Math.log(1.35));
}

/**
 * @param {object[]} itens resultados na ordem do YouTube
 * @param {{ norm?: string, original?: object | null, dados?: object }} ctx
 */
export function ordenar(itens, { norm, original, dados = DADOS } = {}) {
  const audio = (norm && dados[norm]?.karaoke) || {};
  const durOriginal = segundos(original?.duracao);
  const n = itens.length || 1;
  // 1 = o áudio bate com o original, 0 = ainda não comparado ou inconclusivo,
  // -1 = comparado e longe do original (outra música, trecho, medley...).
  // Limiares medidos com áudio real (scripts/comparar_audio.py): versões da mesma música dão
  // 0,76–0,88 (até 0,95 quando o karaokê é o próprio original sem voz), e outras músicas do mesmo
  // estilo, até 0,71. Se nenhum karaokê passou de CONFIRMA, o "original" escolhido provavelmente
  // estava errado (clipe com cena longa, outra versão...): aí não se confirma nem descarta nada.
  const melhor = Math.max(0, ...Object.values(audio).map((a) => a.semelhanca));
  const confiavel = melhor >= CONFIRMA;
  const bate = (a) => {
    if (!a || !confiavel) return 0;
    if (a.semelhanca >= CONFIRMA && a.semelhanca >= melhor - FOLGA) return 1;
    return a.semelhanca < DESCARTA ? -1 : 0;
  };
  const comNota = itens.map((r, i) => {
    const prior = 1 - i / n; // ordem do YouTube
    const dur = notaDuracao(segundos(r.duracao), durOriginal);
    const a = audio[r.videoId];
    let nota = prior;
    if (a) nota = 0.6 * a.semelhanca + 0.25 * (dur ?? 0.5) + 0.15 * prior;
    else if (dur !== null) nota = 0.5 * dur + 0.5 * prior;
    const extra = a ? { tom: a.tom } : {};
    return { r: { ...r, ...extra }, karaoke: KARAOKE.test(r.titulo) ? 1 : 0, bate: bate(a), nota };
  });
  // karaokê sempre antes do que não é; dentro disso, primeiro os que o áudio confirmou e por último os que ele descartou
  comNota.sort((x, y) => y.karaoke - x.karaoke || y.bate - x.bate || y.nota - x.nota);
  return comNota.map((x) => x.r);
}
