#!/usr/bin/env python3
"""Compara a versão original de uma música com os vídeos de karaokê, sem ligar para o tom.

Para cada busca, o script:
  1. acha a versão original (clipe/estúdio) e os candidatos de karaokê no YouTube (yt-dlp);
  2. baixa só o áudio (baixa qualidade, ~1 MB por música) e decodifica com o ffmpeg;
  3. tira o "chroma" de cada áudio: quanto de cada uma das 12 notas (dó, dó#, ré...) soa em cada
     meio segundo. O chroma ignora a oitava e o timbre, então a voz faltando pesa pouco;
  4. descobre a transposição (0 a 11 semitons) que melhor alinha o karaokê ao original
     ("índice ótimo de transposição") e gira o chroma do karaokê por ela. Assim um karaokê
     dois tons abaixo conta como igual ao original;
  5. alinha as duas músicas no tempo (DTW), o que tolera andamento um pouco diferente,
     introdução mais curta ou final cortado, e mede a semelhança média (0 a 1).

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
MAX_SEGUNDOS = 6 * 60
FMIN, FMAX = 55.0, 2000.0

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
def _mapa_notas() -> np.ndarray:
    """Matriz (12 x bins) que soma cada bin da FFT na sua classe de nota."""
    freqs = np.fft.rfftfreq(N_FFT, 1 / SR)
    m = np.zeros((12, len(freqs)), dtype=np.float32)
    ok = (freqs >= FMIN) & (freqs <= FMAX)
    midi = 69 + 12 * np.log2(freqs[ok] / 440.0)
    classe = np.mod(np.round(midi), 12).astype(int)
    # bins graves são largos e pegam várias notas; pesa menos o que está longe do centro da nota
    peso = 1 - np.abs(midi - np.round(midi))
    m[classe, np.nonzero(ok)[0]] = peso
    return m


MAPA = _mapa_notas()


def chroma(sinal: np.ndarray) -> np.ndarray:
    """Chroma suavizado e centrado, formato (quadros x 12), ~2,7 quadros por segundo."""
    if len(sinal) < N_FFT:
        raise ValueError("áudio curto demais")
    janela = np.hanning(N_FFT).astype(np.float32)
    n = 1 + (len(sinal) - N_FFT) // HOP
    quadros = np.lib.stride_tricks.as_strided(
        sinal, shape=(n, N_FFT), strides=(sinal.strides[0] * HOP, sinal.strides[0])
    )
    espectro = np.abs(np.fft.rfft(quadros * janela, axis=1)).astype(np.float32)
    c = np.log1p(100 * (espectro @ MAPA.T))  # compressão logarítmica, como no CENS
    c /= np.linalg.norm(c, axis=1, keepdims=True) + 1e-9
    k = np.hanning(SUAVIZAR + 2)[1:-1]
    k /= k.sum()
    c = np.stack([np.convolve(c[:, i], k, mode="same") for i in range(12)], axis=1)[::PASSO]
    # tira os trechos de silêncio (início e fim), que só atrapalham o alinhamento
    energia = c.sum(axis=1)
    c = c[energia > 0.1 * energia.max()]
    # centra cada quadro: o que conta é quais notas se destacam, não o "fundo" comum a tudo
    c = c - c.mean(axis=1, keepdims=True)
    return c / (np.linalg.norm(c, axis=1, keepdims=True) + 1e-9)


# ---------------------------------------------------------------- comparação
def transposicoes(a: np.ndarray, b: np.ndarray, quantas: int = 2) -> list[int]:
    """Semitons para girar b até bater com a, do mais provável ao menos (perfil médio das notas)."""
    pa, pb = a.mean(axis=0), b.mean(axis=0)
    corr = [float(pa @ np.roll(pb, k)) for k in range(12)]
    return sorted(range(12), key=lambda k: -corr[k])[:quantas]


def dtw(a: np.ndarray, b: np.ndarray, faixa: float = 0.1, desvio: float = 0.15) -> float:
    """Custo médio (distância de cosseno, 0..1) do melhor alinhamento entre a e b.

    Começo e fim são livres em b (o karaokê pode ter intro mais curta ou terminar antes).
    'faixa' limita o quanto o caminho pode se afastar da diagonal (fração da duração) e
    'desvio' é a multa por passo fora da diagonal, para o alinhamento não "esticar" uma música
    qualquer até ela parecer com o original.
    """
    d = (1 - a @ b.T) / 2  # distância de cosseno, 0 (igual) a 1 (oposto)
    n, m = d.shape
    larg = max(int(faixa * max(n, m)), abs(n - m) + 2)
    inf = np.inf
    custo = np.full((n + 1, m + 1), inf)
    passos = np.zeros((n + 1, m + 1))
    custo[0, :] = 0  # começo livre em b
    for i in range(1, n + 1):
        centro = i * m / n
        j0, j1 = max(1, int(centro - larg)), min(m, int(centro + larg))
        for j in range(j0, j1 + 1):
            op = ((custo[i - 1, j - 1], passos[i - 1, j - 1]),
                  (custo[i - 1, j] + desvio, passos[i - 1, j]),
                  (custo[i, j - 1] + desvio, passos[i, j - 1]))
            c, p = min(op, key=lambda t: t[0] / max(t[1], 1))
            custo[i, j] = c + d[i - 1, j - 1]
            passos[i, j] = p + 1
    ultima = custo[n, 1:] / np.maximum(passos[n, 1:], 1)  # fim livre em b
    return float(np.min(ultima))


def comparar(original: np.ndarray, karaoke: np.ndarray) -> dict:
    """Semelhança 0..1 entre as duas versões e a diferença de tom em semitons."""
    melhor = None
    for k in transposicoes(original, karaoke):
        s = 1 - dtw(original, np.roll(karaoke, k, axis=1))
        if melhor is None or s > melhor[0]:
            melhor = (s, k)
    s, k = melhor
    semitons = -k if k <= 6 else 12 - k  # rolar k para cima = karaokê estava k semitons abaixo
    return {"semelhanca": round(s, 3), "tom": semitons}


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

    ref = chroma(decodificar(baixar_audio(original_id, pasta)))
    resultado = {}
    for v in candidatos:
        if v["id"] == original_id:
            continue
        try:
            r = comparar(ref, chroma(decodificar(baixar_audio(v["id"], pasta))))
        except Exception as e:  # vídeo bloqueado, removido, sem áudio...
            print(f"  - {v['id']}: pulei ({e.__class__.__name__})", file=sys.stderr)
            continue
        resultado[v["id"]] = r
        print(f"  {r['semelhanca']:.3f}  tom {r['tom']:+d}  {v.get('title', '')}")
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
            except subprocess.CalledProcessError as e:
                print(f"  ! falhou: {e}", file=sys.stderr)
                continue
            if r:
                dados[normalizar(b)] = r
                gravar_dados(dados)  # grava a cada música, para não perder o que já foi feito
    print(f"Pronto: {SAIDA.relative_to(RAIZ)}")


if __name__ == "__main__":
    main()
