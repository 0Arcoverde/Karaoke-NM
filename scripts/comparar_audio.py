#!/usr/bin/env python3
"""Compara a versão original de uma música com os vídeos de karaokê, sem ligar para o tom.

Para cada busca, o script:
  1. acha a versão original (clipe/estúdio) e os candidatos de karaokê no YouTube (yt-dlp);
  2. baixa só o áudio (baixa qualidade, ~1 MB por música) e decodifica com o ffmpeg;
  3. tira o "chroma" de cada áudio: quanto de cada uma das 12 notas (dó, dó#, ré...) soa em cada
     meio segundo, com a grade de notas ajustada à afinação da gravação (até meio semitom fora).
     O chroma ignora a oitava e o timbre, então a voz faltando pesa pouco. Silêncio e trechos
     mudos saem; áudio mudo ou com menos de 30 s de música é recusado;
  4. testa as 12 transposições (0 a 11 semitons) do karaokê e também uma mudança de tom no meio
     (karaokê que sobe o último refrão, ou que não sobe quando o original sobe). Assim um karaokê
     dois tons abaixo conta como igual ao original;
  5. alinha as duas músicas no tempo (DTW), o que tolera andamento diferente, vinheta antes,
     introdução mais curta, final cortado ou música repetida, e mede a semelhança média (0 a 1).
     Karaokê que cobre menos de 85% do original (só um trecho) perde nota.

Leva ~2 s por karaokê de 4 min (fora o download), no máximo ~10 s para áudios de 10 min.

O resultado vai para src/afinidade-dados.js, que o Worker usa para ordenar a busca.
O áudio nunca é alterado nem guardado: só a nota de semelhança e a diferença de tom.

Uso (no seu computador; o YouTube costuma bloquear downloads vindos de servidores):
    pip install yt-dlp numpy        # e ter o ffmpeg instalado
    python scripts/comparar_audio.py "evidencias" "garota de ipanema"
    python scripts/comparar_audio.py --arquivo musicas.txt     # uma busca por linha
    python scripts/comparar_audio.py --original ID_DO_CLIPE "evidencias"   # força o original

Depois é só fazer commit de src/afinidade-dados.js.
"""
from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import tempfile
import unicodedata
from pathlib import Path

import numpy as np

SR = 11025  # basta para o chroma (notas até ~2 kHz)
N_FFT = 4096
HOP = 1024  # ~10,8 quadros por segundo
SUAVIZAR = 9  # janela da média móvel (~0,8 s): tira ruído sem borrar a troca de acordes
PASSO = 4  # depois reduz para ~2,7 quadros por segundo
MAX_SEGUNDOS = 10 * 60  # clipes longos (cena antes da música) não perdem o fim da música
MIN_SEGUNDOS = 30  # menos música que isso não dá para comparar com segurança
FMIN, FMAX = 55.0, 2000.0
FAIXA = 0.25  # o alinhamento pode se afastar da diagonal 25% da duração (vinheta, intro diferente)...
MAX_DESLOCAMENTO = 90  # ...mas no máximo 90 s, para músicas longas não ficarem lentas
COBERTURA = 0.85  # o karaokê precisa cobrir 85% do original para não perder nota
MULTA_MODULACAO = 0.01  # custo de usar um tom diferente em cada parte do karaokê
MODULACOES = {1, 2, 10, 11}  # saltos de tom aceitos entre as partes: ±1 e ±2 semitons

RAIZ = Path(__file__).resolve().parent.parent
SAIDA = RAIZ / "src" / "afinidade-dados.js"

KARAOKE = re.compile(r"karaok|karaoque|playback|sing along|instrumental|com letra", re.I)
NAO_ORIGINAL = re.compile(r"karaok|karaoque|playback|instrumental|cover|reac|tutorial|aula|cifra|letra", re.I)


# ---------------------------------------------------------------- texto (igual a src/search.js)
def normalizar(q: str) -> str:
    q = unicodedata.normalize("NFD", q or "")
    q = "".join(c for c in q if not unicodedata.combining(c)).lower()
    q = re.sub(r"\b(karaoke|karaoque|playback)\b", " ", q)
    q = re.sub(r"[^a-z0-9 ]+", " ", q)
    return re.sub(r"\s+", " ", q).strip()[:80]


# ---------------------------------------------------------------- YouTube
def buscar(texto: str, n: int) -> list[dict]:
    out = subprocess.run(
        ["yt-dlp", "--flat-playlist", "--dump-json", "--no-warnings", f"ytsearch{n}:{texto}"],
        capture_output=True, text=True, check=True,
    ).stdout
    itens = [json.loads(l) for l in out.splitlines() if l.strip()]
    return [i for i in itens if i.get("id") and i.get("duration")]  # sem duração = ao vivo


def baixar_audio(video_id: str, pasta: Path) -> Path:
    destino = pasta / f"{video_id}.%(ext)s"
    subprocess.run(
        ["yt-dlp", "-q", "--no-warnings", "-f", "worstaudio/bestaudio", "-o", str(destino),
         f"https://www.youtube.com/watch?v={video_id}"],
        check=True,
    )
    return next(pasta.glob(f"{video_id}.*"))


def decodificar(arquivo: Path) -> np.ndarray:
    pcm = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", str(arquivo), "-t", str(MAX_SEGUNDOS),
         "-ac", "1", "-ar", str(SR), "-f", "f32le", "-"],
        capture_output=True, check=True,
    ).stdout
    return np.frombuffer(pcm, dtype=np.float32)


# ---------------------------------------------------------------- chroma
def _quadros(sinal: np.ndarray) -> np.ndarray:
    n = 1 + (len(sinal) - N_FFT) // HOP
    return np.lib.stride_tricks.as_strided(
        sinal, shape=(n, N_FFT), strides=(sinal.strides[0] * HOP, sinal.strides[0])
    )


def afinacao(sinal: np.ndarray) -> float:
    """Desvio da afinação em relação ao lá 440 Hz, em semitons (-0,5 a 0,5).

    Gravações antigas, fita acelerada ou instrumentos afinados "por ouvido" podem estar até meio
    semitom fora; aí cada nota cai na fronteira entre duas classes do chroma e a comparação piora.
    Mede o quanto os picos do espectro (interpolados) ficam fora da grade de semitons, em média
    circular ponderada pela força de cada pico.
    """
    q = _quadros(sinal)[::6]
    esp = np.abs(np.fft.rfft(q * np.hanning(N_FFT).astype(np.float32), axis=1)) + 1e-9
    lg = np.log(esp)
    a, b, c = lg[:, :-2], lg[:, 1:-1], lg[:, 2:]
    pico = (b > a) & (b > c) & (esp[:, 1:-1] > 0.05 * esp.max(axis=1, keepdims=True))
    k = np.arange(1, esp.shape[1] - 1)
    f = (k[None, :] + 0.5 * (a - c) / (a - 2 * b + c - 1e-12)) * SR / N_FFT
    ok = pico & (f > 100) & (f < FMAX)
    if not ok.any():
        return 0.0
    midi = 69 + 12 * np.log2(f[ok] / 440.0)
    fase = np.exp(2j * np.pi * (midi - np.round(midi)))
    return float(np.angle(np.sum(esp[:, 1:-1][ok] * fase)) / (2 * np.pi))


def _mapa_notas(desvio: float = 0.0) -> np.ndarray:
    """Matriz (12 x bins) que soma cada bin da FFT na sua classe de nota (grade deslocada pela afinação)."""
    freqs = np.fft.rfftfreq(N_FFT, 1 / SR)
    m = np.zeros((12, len(freqs)), dtype=np.float32)
    ok = (freqs >= FMIN) & (freqs <= FMAX)
    midi = 69 + 12 * np.log2(freqs[ok] / 440.0) - desvio
    classe = np.mod(np.round(midi), 12).astype(int)
    # bins graves são largos e pegam várias notas; pesa menos o que está longe do centro da nota
    m[classe, np.nonzero(ok)[0]] = 1 - np.abs(midi - np.round(midi))
    return m


def chroma(sinal: np.ndarray) -> np.ndarray:
    """Chroma suavizado e centrado, formato (quadros x 12), ~2,7 quadros por segundo.

    Só entram os quadros com som: o silêncio (e o ruído baixo de fade/dither) das pontas e os
    trechos mudos no meio (ex.: áudio silenciado por direitos autorais) saem, medidos pela energia
    do sinal ANTES de normalizar. Levanta ValueError se sobrar menos de MIN_SEGUNDOS de música.
    """
    if len(sinal) < SR * MIN_SEGUNDOS:
        raise ValueError("áudio curto demais")
    quadros = _quadros(sinal)
    espectro = np.abs(np.fft.rfft(quadros * np.hanning(N_FFT).astype(np.float32), axis=1))
    rms = np.sqrt(np.mean(quadros.astype(np.float64) ** 2, axis=1))
    c = np.log1p(100 * (espectro @ _mapa_notas(afinacao(sinal)).T))  # compressão logarítmica, como no CENS
    c /= np.linalg.norm(c, axis=1, keepdims=True) + 1e-9
    k = np.hanning(SUAVIZAR + 2)[1:-1]
    k /= k.sum()
    c = np.stack([np.convolve(c[:, i], k, mode="same") for i in range(12)], axis=1)[::PASSO]
    rms = np.convolve(rms, k, mode="same")[::PASSO]
    referencia = np.percentile(rms, 95)
    if referencia < 1e-4:  # ~ -80 dBFS: vídeo mudo ou bloqueado
        raise ValueError("áudio em silêncio")
    c = c[rms > 0.05 * referencia]
    if len(c) < MIN_SEGUNDOS * SR / HOP / PASSO:
        raise ValueError("pouca música no áudio")
    # centra cada quadro: o que conta é quais notas se destacam, não o "fundo" comum a tudo
    c = c - c.mean(axis=1, keepdims=True)
    return c / (np.linalg.norm(c, axis=1, keepdims=True) + 1e-9)


# ---------------------------------------------------------------- comparação
def transposicoes(a: np.ndarray, b: np.ndarray, quantas: int = 2) -> list[int]:
    """Semitons para girar b até bater com a, do mais provável ao menos (perfil médio das notas)."""
    pa, pb = a.mean(axis=0), b.mean(axis=0)
    corr = [float(pa @ np.roll(pb, k)) for k in range(12)]
    return sorted(range(12), key=lambda k: -corr[k])[:quantas]


def dtw(a: np.ndarray, b: np.ndarray, faixa: float = FAIXA, desvio: float = 0.15) -> float:
    """Semelhança 0..1 do melhor alinhamento entre a (original) e b (karaokê).

    Começo e fim são livres nas DUAS músicas: o karaokê pode ter vinheta ou contagem antes, intro
    mais curta, final cortado ou a música repetida; o original pode ter intro/final que o karaokê
    não tem. Mas a nota (1 - custo médio do caminho) é multiplicada pela fração do original que o
    caminho cobre, abaixo de COBERTURA: um trecho (só o refrão) perde nota. Só a cobertura do
    original conta, então karaokê mais longo, repetido ou com vinheta não perde.
    'faixa' limita o quanto o caminho pode se afastar da diagonal (fração da duração, no máximo
    MAX_DESLOCAMENTO segundos) e 'desvio' é a multa por passo fora da diagonal, para o alinhamento
    não "esticar" uma música qualquer até ela parecer com o original.
    Calcula por antidiagonais (vetorizado): ~0,1 s para 4 min.
    """
    d = (1 - a @ b.T) / 2  # distância de cosseno, 0 (igual) a 1 (oposto)
    n, m = d.shape
    larg = min(faixa * max(n, m), MAX_DESLOCAMENTO * SR / HOP / PASSO)
    larg = max(int(larg), abs(n - m) + 2)
    custo = np.full((n + 1, m + 1), np.inf)
    passos = np.zeros((n + 1, m + 1))
    inicio = np.zeros((n + 1, m + 1), dtype=np.int32)  # linha de a em que o caminho começou
    custo[0, :] = 0
    custo[:, 0] = 0
    inicio[:, 0] = np.arange(n + 1)
    for s in range(2, n + m + 1):  # células com i + j = s só dependem das antidiagonais anteriores
        i = np.arange(max(1, s - m), min(n, s - 1) + 1)
        i = i[np.abs(s - i - i * m / n) <= larg]
        if not len(i):
            continue
        j = s - i
        c_d, p_d = custo[i - 1, j - 1], passos[i - 1, j - 1]
        c_c, p_c = custo[i - 1, j] + desvio, passos[i - 1, j]
        c_e, p_e = custo[i, j - 1] + desvio, passos[i, j - 1]
        m_d, m_c, m_e = c_d / np.maximum(p_d, 1), c_c / np.maximum(p_c, 1), c_e / np.maximum(p_e, 1)
        cima = m_c < m_d  # empate: diagonal primeiro, depois cima, depois esquerda
        esq = m_e < np.where(cima, m_c, m_d)
        custo[i, j] = np.where(esq, c_e, np.where(cima, c_c, c_d)) + d[i - 1, j - 1]
        passos[i, j] = np.where(esq, p_e, np.where(cima, p_c, p_d)) + 1
        inicio[i, j] = np.where(esq, inicio[i, j - 1], np.where(cima, inicio[i - 1, j], inicio[i - 1, j - 1]))
    # fim livre: última linha (a acabou) ou última coluna (b acabou); caminho com pelo menos 30%
    fins_i = np.r_[np.full(m, n), np.arange(1, n + 1)]
    fins_j = np.r_[np.arange(1, m + 1), np.full(n, m)]
    c, p = custo[fins_i, fins_j], passos[fins_i, fins_j]
    validos = np.isfinite(c) & (p >= 0.3 * min(n, m))
    if not validos.any():
        return 0.0
    cobertura = (fins_i - inicio[fins_i, fins_j]) / n
    nota = (1 - c / np.maximum(p, 1)) * np.minimum(1.0, cobertura / COBERTURA)
    return float(np.max(np.where(validos, nota, -np.inf)))


def comparar(original: np.ndarray, karaoke: np.ndarray) -> dict:
    """Semelhança 0..1 entre as duas versões e a diferença de tom em semitons.

    Testa as 12 transposições inteiras do karaokê e também a mudança de tom no meio (o famoso
    "sobe meio tom no último refrão", que às vezes só o karaokê tem, ou que ele tira): o karaokê é
    cortado em 25/50/75% e cada parte pode ter a sua transposição, com uma multa pequena.
    Só valem saltos de até 2 semitons (as modulações comuns); com qualquer salto, um medley
    (metade outra música, em outro tom) ganhava nota de karaokê certo. O tom informado é o do começo.
    """
    melhor = max((dtw(original, np.roll(karaoke, k, axis=1)), k) for k in range(12))
    m = len(karaoke)
    for corte in (0.25, 0.5, 0.75):
        c = int(corte * m)
        primeira, segunda = karaoke[:c], karaoke[c:]
        for k1 in transposicoes(original, primeira):
            for k2 in transposicoes(original, segunda):
                if (k2 - k1) % 12 not in MODULACOES:
                    continue
                junto = np.concatenate([np.roll(primeira, k1, axis=1), np.roll(segunda, k2, axis=1)])
                s = dtw(original, junto) - MULTA_MODULACAO
                if s > melhor[0]:
                    melhor = (s, k1)
    s, k = melhor
    semitons = -k if k <= 6 else 12 - k  # rolar k para cima = karaokê estava k semitons abaixo
    return {"semelhanca": round(max(0.0, s), 3), "tom": semitons}


# ---------------------------------------------------------------- dados
def ler_dados() -> dict:
    if not SAIDA.exists():
        return {}
    txt = SAIDA.read_text(encoding="utf-8")
    corpo = txt[txt.index("export default") + len("export default"):]
    return json.loads(corpo.strip().rstrip(";"))


def gravar_dados(dados: dict) -> None:
    corpo = json.dumps(dados, ensure_ascii=False, indent=1, sort_keys=True)
    SAIDA.write_text(
        "// Gerado por scripts/comparar_audio.py. Não edite à mão.\n"
        "// busca normalizada -> { original, karaoke: { videoId: { semelhanca 0..1, tom em semitons } } }\n"
        f"export default {corpo};\n",
        encoding="utf-8",
    )


def processar(busca: str, n: int, original_id: str | None, pasta: Path) -> dict | None:
    norm = normalizar(busca)
    if original_id is None:
        originais = [v for v in buscar(norm, 8) if not NAO_ORIGINAL.search(v.get("title", ""))]
        if not originais:
            print(f"  ! não achei a versão original de '{norm}'", file=sys.stderr)
            return None
        original_id = originais[0]["id"]
        print(f"  original: {originais[0]['title']} ({original_id})")
    candidatos = [v for v in buscar(f"{norm} karaoke", n) if KARAOKE.search(v.get("title", ""))]

    try:
        ref = chroma(decodificar(baixar_audio(original_id, pasta)))
    except (subprocess.CalledProcessError, ValueError, StopIteration) as e:
        motivo = e if isinstance(e, ValueError) else "não consegui baixar/ler o áudio"
        print(f"  ! original {original_id}: {motivo}; tente outro com --original", file=sys.stderr)
        return None
    resultado = {}
    for v in candidatos:
        if v["id"] == original_id:
            continue
        try:
            r = comparar(ref, chroma(decodificar(baixar_audio(v["id"], pasta))))
        except Exception as e:  # vídeo bloqueado, removido, sem áudio...
            print(f"  - {v['id']}: pulei ({e.__class__.__name__}: {e})", file=sys.stderr)
            continue
        resultado[v["id"]] = r
        print(f"  {r['semelhanca']:.3f}  tom {r['tom']:+d}  {v.get('title', '')}")
    if resultado and max(r["semelhanca"] for r in resultado.values()) < 0.75:  # CONFIRMA em src/afinidade.js
        print("  ! nenhum karaokê bateu com o original (todos < 0,75): o original pode ser outra versão ou"
              " um clipe com cena longa; confira e, se for o caso, rode de novo com --original", file=sys.stderr)
    return {"original": original_id, "karaoke": resultado} if resultado else None


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("buscas", nargs="*", help="nome da música (como a pessoa digitaria na busca)")
    ap.add_argument("--arquivo", type=Path, help="arquivo com uma busca por linha")
    ap.add_argument("--candidatos", type=int, default=10, help="quantos vídeos de karaokê comparar")
    ap.add_argument("--original", help="videoId da versão original (só com uma busca)")
    args = ap.parse_args()

    buscas = list(args.buscas)
    if args.arquivo:
        buscas += [l.strip() for l in args.arquivo.read_text(encoding="utf-8").splitlines() if l.strip()]
    if not buscas:
        ap.error("diga ao menos uma música")
    if args.original and len(buscas) != 1:
        ap.error("--original só vale com uma busca")

    dados = ler_dados()
    with tempfile.TemporaryDirectory() as tmp:
        for b in buscas:
            print(f"* {b}")
            try:
                r = processar(b, args.candidatos, args.original, Path(tmp))
            except Exception as e:  # busca falhou, rede caiu...: segue para a próxima música
                print(f"  ! falhou: {e.__class__.__name__}: {e}", file=sys.stderr)
                continue
            if r:
                dados[normalizar(b)] = r
                gravar_dados(dados)  # grava a cada música, para não perder o que já foi feito
    print(f"Pronto: {SAIDA.relative_to(RAIZ)}")


if __name__ == "__main__":
    main()
