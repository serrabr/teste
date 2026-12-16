
#!/usr/bin/env python3
# -*- coding: utf-8 -*-

"""
BRUNOPLAY — COLETOR DE DETALHES TMDB

ENTRADAS:
    fichas.txt
    detalhes.txt

SAÍDAS:
    filmesdetalhes.txt
    seriesdetalhes.txt
    progresso.txt

RECURSOS:
    - Consulta filmes e séries pela API do TMDB.
    - Obtém sinopses em português.
    - Cruza os dados pelos IDs e títulos.
    - Salva arquivos TXT separados por tabulação.
    - Registra consultas concluídas.
    - Permite interromper e continuar.
    - Não repete consultas concluídas.
    - Tenta novamente falhas temporárias.
"""

import csv
import json
import os
import sys
import time
import argparse

from pathlib import Path
from urllib.request import Request, urlopen
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode


# ============================================================
# CONFIGURAÇÕES
# ============================================================

PASTA = Path(__file__).resolve().parent

FICHAS = PASTA / "fichas.txt"
DETALHES = PASTA / "detalhes.txt"

ARQUIVO_FILMES = PASTA / "filmesdetalhes.txt"
ARQUIVO_SERIES = PASTA / "seriesdetalhes.txt"
ARQUIVO_PROGRESSO = PASTA / "progresso.txt"

BASE_API = "https://api.themoviedb.org/3"
BASE_IMAGEM = "https://image.tmdb.org/t/p/"

# Credenciais TMDB fornecidas pelo usuário.
TMDB_READ_TOKEN = (
    "eyJhbGciOiJIUzI1NiJ9.eyJhdWQiOiIxYWYyZDcyOTVmOTljYmQ0OTkyMDc1MTcx"
    "YWYxOWNhOCIsIm5iZiI6MTc5NjA5MDg1My4wNTc5OTk4LCJzdWIiOiI2YjBlMmJl"
    "NWZjOTJmNjczMTE4ZmM1YzYiLCJzY29wZXMiOlsiYXBpX3JlYWQiXSwidmVyc2lv"
    "biI6MX0.RDCxI3TIkDamIBYRNgTvPSu5q-jH_5YWUXM_jgc62Do"
)

TMDB_API_KEY = "1af2d7295f99cbd4992075171af19ca8"

INTERVALO = 0.35
SALVAR_A_CADA = 50
TENTATIVAS = 5

CAMPOS = [
    "tmdb_id",
    "tipo",
    "titulo",
    "titulo_catalogo",
    "ano",
    "sinopse",
    "frase",
    "duracao_minutos",
    "classificacao",
    "nota_tmdb",
    "nota_catalogo",
    "popularidade",
    "classificacao_catalogo",
    "generos",
    "direcao",
    "roteiro",
    "produtora",
    "temporadas",
    "poster",
    "fundo",
    "elenco",
]


# ============================================================
# AUTENTICAÇÃO
# ============================================================

def cabecalhos_api():

    if TMDB_READ_TOKEN:
        return {
            "Authorization": f"Bearer {TMDB_READ_TOKEN}",
            "accept": "application/json",
            "User-Agent": "BrunoPlayCatalog/1.0",
        }

    return {
        "User-Agent": "BrunoPlayCatalog/1.0",
    }


def parametros_api():

    if TMDB_READ_TOKEN:
        return {
            "language": "pt-BR",
            "append_to_response": (
                "credits,release_dates"
            ),
        }

    return {
        "api_key": TMDB_API_KEY,
        "language": "pt-BR",
        "append_to_response": (
            "credits,release_dates"
        ),
    }


# ============================================================
# LEITURA DOS ARQUIVOS ORIGINAIS
# ============================================================

def carregar_fichas():

    registros = {}

    with FICHAS.open(
        "r",
        encoding="utf-8"
    ) as arquivo:

        for linha in arquivo:

            linha = linha.rstrip("\r\n")

            if (
                not linha
                or linha.startswith("#")
                or linha.startswith("capa:")
            ):
                continue

            campos = linha.split("\t")

            if len(campos) < 4:
                continue

            tipo = campos[0].strip()
            titulo = campos[1].strip()
            id_tmdb = campos[2].strip()
            poster = campos[3].strip()

            generos = (
                campos[4].strip()
                if len(campos) > 4
                else ""
            )

            if tipo not in ("f", "s") or not titulo:
                continue

            chave = f"{tipo}|{titulo}"

            registros[chave] = {
                "tipo": tipo,
                "titulo": titulo,
                "id_tmdb": id_tmdb,
                "poster": poster,
                "generos": [
                    g.strip()
                    for g in generos.split(",")
                    if g.strip()
                ],
            }

    return registros


def carregar_detalhes():

    registros = {}

    with DETALHES.open(
        "r",
        encoding="utf-8"
    ) as arquivo:

        for linha in arquivo:

            linha = linha.rstrip("\r\n")

            if not linha or linha.startswith("#"):
                continue

            campos = linha.split("\t")

            if len(campos) < 6:
                continue

            tipo = campos[0].strip()
            titulo = campos[1].strip()

            if tipo not in ("f", "s") or not titulo:
                continue

            try:
                ano = (
                    int(campos[2])
                    if campos[2].strip()
                    else None
                )
            except ValueError:
                ano = None

            try:
                nota = (
                    float(campos[3])
                    if campos[3].strip()
                    else None
                )
            except ValueError:
                nota = None

            idade = campos[4].strip()

            try:
                idade = (
                    0 if idade == "L"
                    else int(idade) if idade
                    else None
                )
            except ValueError:
                idade = None

            try:
                popularidade = (
                    float(campos[5])
                    if campos[5].strip()
                    else None
                )
            except ValueError:
                popularidade = None

            chave = f"{tipo}|{titulo}"

            registros[chave] = {
                "ano": ano,
                "nota": nota,
                "idade": idade,
                "popularidade": popularidade,
            }

    return registros


# ============================================================
# CONTROLE DE PROGRESSO
# ============================================================

def carregar_progresso():

    concluidos = {}

    if not ARQUIVO_PROGRESSO.exists():
        return concluidos

    with ARQUIVO_PROGRESSO.open(
        "r",
        encoding="utf-8",
        newline=""
    ) as arquivo:

        leitor = csv.reader(
            arquivo,
            delimiter="\t"
        )

        for campos in leitor:

            if len(campos) < 4:
                continue

            status, chave, tipo, id_tmdb = campos[:4]

            if status in ("OK", "NAO_ENCONTRADO"):
                concluidos[chave] = {
                    "status": status,
                    "tipo": tipo,
                    "id_tmdb": id_tmdb,
                }

    return concluidos


def salvar_progresso(status, chave, tipo, id_tmdb):

    with ARQUIVO_PROGRESSO.open(
        "a",
        encoding="utf-8",
        newline=""
    ) as arquivo:

        escritor = csv.writer(
            arquivo,
            delimiter="\t",
            lineterminator="\n"
        )

        escritor.writerow([
            status,
            chave,
            tipo,
            id_tmdb,
        ])


# ============================================================
# CONSULTA TMDB
# ============================================================

def consultar_tmdb(tipo, id_tmdb):

    categoria = (
        "movie" if tipo == "f"
        else "tv"
    )

    parametros = parametros_api()

    # Séries usam content_ratings em vez de release_dates.
    if tipo == "s":
        parametros["append_to_response"] = (
            "credits,content_ratings"
        )

    url = (
        f"{BASE_API}/{categoria}/{id_tmdb}?"
        f"{urlencode(parametros)}"
    )

    for tentativa in range(1, TENTATIVAS + 1):

        try:

            requisicao = Request(
                url,
                headers=cabecalhos_api()
            )

            with urlopen(
                requisicao,
                timeout=40
            ) as resposta:

                return json.loads(
                    resposta.read().decode("utf-8")
                )

        except HTTPError as erro:

            if erro.code == 404:
                return None

            if erro.code == 401:
                raise RuntimeError(
                    "TMDB recusou as credenciais. "
                    "Verifique o token de leitura."
                )

            if erro.code == 429 or erro.code >= 500:

                try:
                    espera = int(
                        erro.headers.get("Retry-After", 5)
                    )
                except (ValueError, TypeError):
                    espera = 5

                espera = max(espera, 5)

                print(
                    f"Limite ou instabilidade da API. "
                    f"Aguardando {espera}s..."
                )

                time.sleep(espera)
                continue

            raise RuntimeError(
                f"Erro HTTP {erro.code}: {erro.reason}"
            )

        except (
            URLError,
            TimeoutError,
            OSError,
            json.JSONDecodeError
        ) as erro:

            if tentativa == TENTATIVAS:
                raise RuntimeError(
                    f"Falha após {TENTATIVAS} tentativas: {erro}"
                )

            espera = tentativa * 3

            print(
                f"Falha de conexão. "
                f"Nova tentativa em {espera}s..."
            )

            time.sleep(espera)

    raise RuntimeError("Não foi possível consultar o TMDB.")


# ============================================================
# CLASSIFICAÇÃO BRASILEIRA
# ============================================================

def classificacao_br(dados, tipo):

    if tipo == "s":

        resultados = (
            dados.get("content_ratings", {})
            .get("results", [])
        )

        for item in resultados:

            if item.get("iso_3166_1") == "BR":
                return item.get("rating") or ""

    else:

        resultados = (
            dados.get("release_dates", {})
            .get("results", [])
        )

        for pais in resultados:

            if pais.get("iso_3166_1") == "BR":

                for item in pais.get("release_dates", []):

                    if item.get("certification"):
                        return item["certification"]

    return ""


# ============================================================
# MONTAGEM DOS REGISTROS
# ============================================================

def montar_registro(ficha, detalhe, dados):

    tipo = ficha["tipo"]

    creditos = dados.get("credits", {})

    equipe = creditos.get("crew", [])
    elenco = creditos.get("cast", [])

    diretores = [
        pessoa["name"]
        for pessoa in equipe
        if pessoa.get("job") == "Director"
    ]

    roteiristas = [
        pessoa["name"]
        for pessoa in equipe
        if pessoa.get("job") in (
            "Screenplay",
            "Writer",
            "Story"
        )
    ]

    criadores = [
        pessoa.get("name", "")
        for pessoa in dados.get("created_by", [])
        if pessoa.get("name")
    ]

    data = (
        dados.get("first_air_date")
        if tipo == "s"
        else dados.get("release_date")
    ) or ""

    poster = (
        dados.get("poster_path")
        or ficha["poster"]
    )

    generos = [
        genero.get("name")
        for genero in dados.get("genres", [])
        if genero.get("name")
    ]

    elenco_formatado = []

    for pessoa in elenco[:20]:

        nome = pessoa.get("name", "")
        personagem = pessoa.get("character", "")

        if nome and personagem:
            elenco_formatado.append(
                f"{nome} ({personagem})"
            )
        elif nome:
            elenco_formatado.append(nome)

    return {
        "tmdb_id": ficha["id_tmdb"],

        "tipo": (
            "serie" if tipo == "s"
            else "filme"
        ),

        "titulo": (
            dados.get("name")
            or dados.get("title")
            or ficha["titulo"]
        ),

        "titulo_catalogo": ficha["titulo"],

        "ano": (
            data[:4]
            or detalhe["ano"]
            or ""
        ),

        "sinopse": dados.get("overview") or "",

        "frase": dados.get("tagline") or "",

        "duracao_minutos": (
            (dados.get("episode_run_time") or [""])[0]
            if tipo == "s"
            else dados.get("runtime") or ""
        ),

        "classificacao": classificacao_br(
            dados,
            tipo
        ),

        "nota_tmdb": dados.get("vote_average") or "",

        "nota_catalogo": detalhe["nota"] or "",

        "popularidade": detalhe["popularidade"] or "",

        "classificacao_catalogo": (
            detalhe["idade"]
            if detalhe["idade"] is not None
            else ""
        ),

        "generos": " | ".join(
            generos or ficha["generos"]
        ),

        "direcao": ", ".join(
            (diretores or criadores)[:2]
        ),

        "roteiro": ", ".join(
            list(dict.fromkeys(roteiristas))[:2]
        ),

        "produtora": (
            (dados.get("production_companies") or [{}])[0]
            .get("name", "")
        ),

        "temporadas": (
            dados.get("number_of_seasons") or ""
            if tipo == "s"
            else ""
        ),

        "poster": (
            f"{BASE_IMAGEM}w500{poster}"
            if poster and poster.startswith("/")
            else ""
        ),

        "fundo": (
            f"{BASE_IMAGEM}w1280{dados['backdrop_path']}"
            if dados.get("backdrop_path")
            else ""
        ),

        "elenco": " | ".join(elenco_formatado),
    }


# ============================================================
# GRAVAÇÃO DOS ARQUIVOS TXT
# ============================================================

def exportar(concluidos, registros):

    filmes = []
    series = []

    for chave, dados in registros.items():

        if chave not in concluidos:
            continue

        if concluidos[chave]["status"] != "OK":
            continue

        registro = dados

        if registro["tipo"] == "filme":
            filmes.append(registro)
        else:
            series.append(registro)

    filmes.sort(
        key=lambda x: x["titulo"].casefold()
    )

    series.sort(
        key=lambda x: x["titulo"].casefold()
    )

    gravar_txt(
        ARQUIVO_FILMES,
        filmes
    )

    gravar_txt(
        ARQUIVO_SERIES,
        series
    )

    print(
        f"\nCATÁLOGOS ATUALIZADOS:"
        f"\nFilmes: {len(filmes):,}"
        f"\nSéries: {len(series):,}\n"
    )


def gravar_txt(caminho, registros):

    temporario = caminho.with_suffix(".tmp")

    with temporario.open(
        "w",
        encoding="utf-8",
        newline=""
    ) as arquivo:

        escritor = csv.DictWriter(
            arquivo,
            fieldnames=CAMPOS,
            delimiter="\t",
            lineterminator="\n",
            extrasaction="ignore"
        )

        escritor.writeheader()

        for registro in registros:

            linha = {}

            for campo in CAMPOS:

                valor = registro.get(campo, "")

                if valor is None:
                    valor = ""

                linha[campo] = str(valor).replace(
                    "\x00",
                    ""
                )

            escritor.writerow(linha)

    os.replace(temporario, caminho)


# ============================================================
# EXECUÇÃO PRINCIPAL
# ============================================================

def main():

    parser = argparse.ArgumentParser(
        description="Coletor de detalhes do BrunoPlay"
    )

    parser.add_argument(
        "--limite",
        type=int,
        default=0,
        help="Limita consultas desta execução. Zero = todas."
    )

    args = parser.parse_args()

    if not TMDB_READ_TOKEN and not TMDB_API_KEY:
        raise RuntimeError(
            "Nenhuma credencial TMDB configurada."
        )

    if not FICHAS.exists():
        raise FileNotFoundError(
            "fichas.txt não encontrado."
        )

    if not DETALHES.exists():
        raise FileNotFoundError(
            "detalhes.txt não encontrado."
        )

    print("\nBRUNOPLAY — COLETOR TMDB")
    print("=" * 45)

    print("\nLendo arquivos de origem...")

    fichas = carregar_fichas()
    detalhes = carregar_detalhes()

    chaves_comuns = sorted(
        set(fichas) & set(detalhes)
    )

    tarefas = []

    for chave in chaves_comuns:

        ficha = fichas[chave]

        if ficha["id_tmdb"].isdigit():
            tarefas.append((
                chave,
                ficha,
                detalhes[chave]
            ))

    concluidos = carregar_progresso()

    registros = {}

    # Recupera os registros existentes nos TXT para
    # manter os catálogos completos durante a retomada.
    for arquivo in (
        ARQUIVO_FILMES,
        ARQUIVO_SERIES
    ):

        if not arquivo.exists():
            continue

        with arquivo.open(
            "r",
            encoding="utf-8",
            newline=""
        ) as entrada:

            leitor = csv.DictReader(
                entrada,
                delimiter="\t"
            )

            for registro in leitor:

                tipo = (
                    "s" if registro.get("tipo") == "serie"
                    else "f"
                )

                titulo = registro.get(
                    "titulo_catalogo",
                    ""
                )

                chave = f"{tipo}|{titulo}"

                if chave:
                    registros[chave] = registro

    pendentes = [
        tarefa
        for tarefa in tarefas
        if tarefa[0] not in concluidos
    ]

    if args.limite > 0:
        pendentes = pendentes[:args.limite]

    print(f"\nFichas encontradas: {len(fichas):,}")
    print(f"Detalhes encontrados: {len(detalhes):,}")
    print(f"Correspondências: {len(chaves_comuns):,}")
    print(f"Registros com ID TMDB: {len(tarefas):,}")
    print(f"Consultas concluídas: {len(concluidos):,}")
    print(f"Consultas pendentes: {len(pendentes):,}")

    if not pendentes:
        exportar(concluidos, registros)
        print("Nenhuma consulta pendente.")
        return

    print("\nIniciando consultas ao TMDB...\n")

    try:

        for numero, tarefa in enumerate(
            pendentes,
            start=1
        ):

            chave, ficha, detalhe = tarefa

            try:

                dados = consultar_tmdb(
                    ficha["tipo"],
                    ficha["id_tmdb"]
                )

                if dados is None:

                    salvar_progresso(
                        "NAO_ENCONTRADO",
                        chave,
                        ficha["tipo"],
                        ficha["id_tmdb"]
                    )

                    concluidos[chave] = {
                        "status": "NAO_ENCONTRADO",
                        "tipo": ficha["tipo"],
                        "id_tmdb": ficha["id_tmdb"],
                    }

                else:

                    registro = montar_registro(
                        ficha,
                        detalhe,
                        dados
                    )

                    registros[chave] = registro

                    salvar_progresso(
                        "OK",
                        chave,
                        ficha["tipo"],
                        ficha["id_tmdb"]
                    )

                    concluidos[chave] = {
                        "status": "OK",
                        "tipo": ficha["tipo"],
                        "id_tmdb": ficha["id_tmdb"],
                    }

                print(
                    f"[{numero:,}/{len(pendentes):,}] "
                    f"{ficha['titulo']}"
                )

            except RuntimeError as erro:

                print(
                    f"\nERRO em {ficha['titulo']}: {erro}"
                )

                print(
                    "Registro não marcado como concluído. "
                    "Será tentado novamente na próxima execução."
                )

                continue

            if (
                numero % SALVAR_A_CADA == 0
                or numero == len(pendentes)
            ):

                exportar(
                    concluidos,
                    registros
                )

                print(
                    f"Consultas desta execução: "
                    f"{numero:,}/{len(pendentes):,}\n"
                )

            time.sleep(INTERVALO)

    except KeyboardInterrupt:

        print(
            "\n\nExecução interrompida pelo usuário."
        )

        print(
            "O progresso já registrado foi preservado."
        )

    exportar(
        concluidos,
        registros
    )

    print("\nPROCESSAMENTO ENCERRADO.")
    print("=" * 45)


if __name__ == "__main__":

    try:
        main()

    except Exception as erro:

        print(f"\nERRO FATAL: {erro}")
        sys.exit(1)
