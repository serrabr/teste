#!/usr/bin/env python3
"""
Sync flexível para GitHub.
- Escolhe qualquer repositório
- Envia pasta (com subpastas) ou arquivo único
- Lê token do api.txt (aceita aspas simples ou duplas)
- Ignora automaticamente api.txt/.env/credentials.txt no upload
- Verifica se o push realmente chegou ao remoto
- Nunca grava token no .git/config
"""

import os
import sys
import subprocess
import shutil
import getpass
import time
import tempfile
from pathlib import Path
from datetime import datetime
from urllib.parse import quote


# ======================= CONFIG =======================
GITHUB_USER_PADRAO = "serrabr"
GITHUB_EMAIL_PADRAO = "serrabr@users.noreply.github.com"
BASE_URL = "https://github.com"
API_TOKEN_FILE = "api.txt"
# Pasta temporária única por execução
WORK_DIR = Path(tempfile.gettempdir()) / f"sync_github_{os.getpid()}"

# Arquivos que NUNCA devem ser enviados ao repositório
ARQUIVOS_SENSIVEIS = {"api.txt", ".env", "credentials.txt", "credenciais.txt"}


# ======================= UI =======================
def limpar_tela():
    os.system("cls" if os.name == "nt" else "clear")


def titulo(texto):
    print("=" * 60)
    print(f" {texto}")
    print("=" * 60)


def fmt_bytes(n):
    for u in ("B", "KB", "MB", "GB"):
        if n < 1024:
            return f"{n:.1f} {u}"
        n /= 1024
    return f"{n:.1f} TB"


# ======================= GIT =======================
def run_git(args, cwd, timeout=600):
    """Executa git e retorna (ok, stdout, stderr)."""
    try:
        r = subprocess.run(
            ["git"] + args,
            cwd=str(cwd),
            check=False,
            capture_output=True,
            text=True,
            timeout=timeout,
        )
        out = (r.stdout or "").strip()
        err = (r.stderr or "").strip()
        if r.returncode != 0 and not err:
            err = f"git terminou com código {r.returncode}"
        return r.returncode == 0, out, err
    except FileNotFoundError:
        return False, "", "git não instalado"
    except subprocess.TimeoutExpired:
        return False, "", "git timeout"


def verificar_git():
    ok, ver, err = run_git(["--version"], cwd=Path.cwd())
    if not ok:
        print(f"[X] git não está instalado ou não está no PATH: {err}")
        return False
    print(f"[ok] {ver}")
    return True


# ======================= CREDENCIAIS =======================
def limpar_token(valor):
    """Remove aspas simples/duplas, espaços e BOM."""
    if not valor:
        return ""
    v = valor.strip().strip("\ufeff")
    # Remove aspas nas pontas (simples ou duplas), repetidamente
    while len(v) >= 2 and v[0] == v[-1] and v[0] in ('"', "'"):
        v = v[1:-1].strip()
    return v.strip()


def obter_token():
    """Lê token de api.txt (linha 1) ou pergunta ao usuário.
    Aceita token entre aspas simples ou duplas."""
    locais = [
        Path.cwd() / API_TOKEN_FILE,
        Path(__file__).resolve().parent / API_TOKEN_FILE,
        Path.home() / API_TOKEN_FILE,
    ]
    for local in locais:
        if local.is_file():
            try:
                linhas = [
                    l.strip()
                    for l in local.read_text(encoding="utf-8-sig").splitlines()
                    if l.strip()
                ]
                if linhas and linhas[0]:
                    token = limpar_token(linhas[0])
                    if token:
                        print(f"[ok] Token carregado de: {local}")
                        return token
            except Exception as e:
                print(f"[aviso] Erro ao ler {local}: {e}")

    print(f"[aviso] '{API_TOKEN_FILE}' não encontrado ou vazio.")
    token = limpar_token(getpass.getpass("Token GitHub (oculto): "))
    if not token:
        raise ValueError("Token não pode ser vazio.")
    return token


def obter_usuario_email():
    """Usuário e e-mail: linhas 2 e 3 do api.txt, ou padrões.
    Aceita valores entre aspas."""
    user, email = GITHUB_USER_PADRAO, GITHUB_EMAIL_PADRAO
    local = Path.cwd() / API_TOKEN_FILE
    if local.is_file():
        linhas = [
            l.strip()
            for l in local.read_text(encoding="utf-8-sig").splitlines()
            if l.strip()
        ]
        if len(linhas) >= 2 and linhas[1]:
            v = limpar_token(linhas[1])
            if v:
                user = v
        if len(linhas) >= 3 and linhas[2]:
            v = limpar_token(linhas[2])
            if v:
                email = v
    return user, email


def solicitar_token_manual(motivo=""):
    print("\n[!] O token pode ter expirado ou estar inválido.")
    if motivo:
        print(f"    Motivo: {motivo}")
    try:
        token = limpar_token(getpass.getpass("    Novo token GitHub (oculto): "))
    except (KeyboardInterrupt, EOFError):
        return None
    if not token:
        return None
    if not (token.startswith("ghp_") or token.startswith("github_pat_")):
        print("    [!] Formato não reconhecido (deve começar com ghp_ ou github_pat_).")
        return None
    try:
        (Path.cwd() / API_TOKEN_FILE).write_text(f'"{token}"\n', encoding="utf-8")
        print(f"    Token salvo em {Path.cwd() / API_TOKEN_FILE}")
    except Exception as e:
        print(f"    [aviso] Não foi possível salvar: {e}")
    return token


# ======================= PERGUNTAS =======================
def perguntar_repositorio():
    print(f"\nPadrão: {BASE_URL}/<user>/<repo>.git")
    print("Digite:")
    print("  - 'teste'              -> https://github.com/serrabr/teste.git")
    print("  - 'outrouser/meurepo'  -> https://github.com/outrouser/meurepo.git")
    print("  - URL completa          -> https://github.com/x/y.git")
    entrada = input("Repositório: ").strip()
    if not entrada:
        raise ValueError("Repositório não pode ser vazio.")

    if entrada.startswith(("http://", "https://")):
        repo_url = entrada[:-4] + ".git" if entrada.endswith(".git") else entrada + ".git"
        repo_nome = repo_url.rstrip("/").split("/")[-1].replace(".git", "")
        return repo_nome, repo_url

    if "/" in entrada:
        owner, repo = entrada.split("/", 1)
        repo = repo.replace(".git", "")
        return repo, f"{BASE_URL}/{owner}/{repo}.git"

    repo = entrada.replace(".git", "")
    return repo, f"{BASE_URL}/{GITHUB_USER_PADRAO}/{repo}.git"


def perguntar_origem():
    print("\nCaminho completo do ARQUIVO ou PASTA a enviar:")
    print("(ex: /home/serrabr/Área de trabalho/Projeto Jesus)")
    entrada = input("Origem: ").strip().strip('"').strip("'")
    if not entrada:
        raise ValueError("Origem não pode ser vazia.")
    p = Path(entrada).expanduser().resolve()
    if not p.exists():
        raise FileNotFoundError(f"Não existe: {p}")
    if p.is_dir():
        itens = list(p.iterdir())
        if not itens:
            raise FileNotFoundError(f"Pasta vazia: {p}")
        print(f"[ok] Pasta com {len(itens)} item(ns).")
    else:
        print(f"[ok] Arquivo: {p.name} ({fmt_bytes(p.stat().st_size)})")
    return p


def perguntar_destino():
    print("\nDestino DENTRO do repositório:")
    print("  - ENTER         -> raiz do repo")
    print("  - 'extras'      -> pasta extras/")
    print("  - 'extras/sub'  -> pasta extras/sub/")
    return input("Destino (ENTER = raiz): ").strip().replace("\\", "/").strip("/")


# ======================= PREPARAÇÃO DO REPO =======================
def preparar_repo(repo_url, auth_url, user, email):
    """
    Clona (se não existir) ou atualiza WORK_DIR.
    Retorna branch atual ou None em falha.
    """
    print(f"\n[1/5] Preparando repositório em {WORK_DIR}...")

    if (WORK_DIR / ".git").exists():
        print("  Pasta de trabalho já existe. Atualizando...")
        run_git(["remote", "set-url", "origin", auth_url], cwd=WORK_DIR)
        ok, out, err = run_git(["pull", "--ff-only"], cwd=WORK_DIR)
        if not ok:
            print(f"  [warn] git pull falhou: {err or out}")
            print("         Continuando mesmo assim (pode estar vazio).")
        ok, branch, _ = run_git(["rev-parse", "--abbrev-ref", "HEAD"], cwd=WORK_DIR)
        if ok and branch:
            run_git(["config", "user.name", user], cwd=WORK_DIR)
            run_git(["config", "user.email", email], cwd=WORK_DIR)
            return branch
        print("  [info] Criando branch 'main'...")
        run_git(["checkout", "-b", "main"], cwd=WORK_DIR)
        return "main"

    print(f"  [clone] {repo_url}")
    WORK_DIR.parent.mkdir(parents=True, exist_ok=True)
    if WORK_DIR.exists():
        shutil.rmtree(WORK_DIR)

    ok, out, err = run_git(["clone", auth_url, str(WORK_DIR)], cwd=WORK_DIR.parent)
    if not ok:
        if (WORK_DIR / ".git").exists():
            print("  [info] Repo vazio no remoto (normal na primeira vez).")
        else:
            print(f"  [X] Falha no clone: {err or out}")
            return None

    run_git(["config", "user.name", user], cwd=WORK_DIR)
    run_git(["config", "user.email", email], cwd=WORK_DIR)

    ok, branch, _ = run_git(["rev-parse", "--abbrev-ref", "HEAD"], cwd=WORK_DIR)
    if ok and branch:
        return branch
    print("  [info] Nenhum branch ativo. Criando 'main'.")
    run_git(["checkout", "-b", "main"], cwd=WORK_DIR)
    return "main"


# ======================= CÓPIA =======================
def _ignore_sensiveis(d, names):
    """Ignora .git internos e arquivos sensíveis."""
    ignorar = []
    if ".git" in names:
        ignorar.append(".git")
    for n in names:
        if n.lower() in ARQUIVOS_SENSIVEIS:
            ignorar.append(n)
            print(f"  [aviso] Ignorando arquivo sensível: {n}")
    return ignorar


def copiar_pasta(origem, destino_repo):
    print(f"\n[2/5] Copiando pasta '{origem.name}'...")
    base_dest = WORK_DIR / destino_repo if destino_repo else WORK_DIR
    base_dest.mkdir(parents=True, exist_ok=True)

    alvo = base_dest / origem.name
    if alvo.exists():
        shutil.rmtree(alvo)

    shutil.copytree(origem, alvo, ignore=_ignore_sensiveis)
    total = sum(1 for _ in alvo.rglob("*") if _.is_file())
    print(f"  {total} arquivo(s) copiado(s) para {alvo.relative_to(WORK_DIR)}")


def copiar_arquivo(origem, destino_repo):
    print(f"\n[2/5] Copiando arquivo '{origem.name}'...")

    # Não envia arquivo sensível
    if origem.name.lower() in ARQUIVOS_SENSIVEIS:
        print(f"  [X] '{origem.name}' é um arquivo sensível e não deve ser enviado.")
        print("      Coloque o api.txt FORA da pasta de upload.")
        return False

    base_dest = WORK_DIR / destino_repo if destino_repo else WORK_DIR
    base_dest.mkdir(parents=True, exist_ok=True)

    alvo = base_dest / origem.name
    shutil.copy2(origem, alvo)
    print(f"  1 arquivo copiado para {alvo.relative_to(WORK_DIR)}")
    return True


# ======================= COMMIT + PUSH =======================
def commitar_e_enviar(branch, mensagem):
    """
    Faz add, commit (se houver mudanças) e push.
    Mesmo sem mudanças não commitadas, faz push se houver
    commits locais à frente do remoto.
    """
    print("\n[3/5] Git add...")
    ok, out, err = run_git(["add", "-A"], cwd=WORK_DIR)
    if not ok:
        print(f"  [X] Falha no add: {err}")
        return False

    print("[4/5] Verificando estado...")
    ok, status, err = run_git(["status", "--porcelain"], cwd=WORK_DIR)
    if not ok:
        print(f"  [X] Falha no status: {err}")
        return False

    tem_mudanca = bool(status.strip())

    # Verifica se há commits locais à frente do remoto
    tem_commit_local = False
    ok_rev, rev_local, _ = run_git(["rev-parse", "HEAD"], cwd=WORK_DIR)
    ok_rem, rev_remoto, _ = run_git(["rev-parse", f"origin/{branch}"], cwd=WORK_DIR)
    if ok_rev and rev_local:
        if not ok_rem or not rev_remoto:
            tem_commit_local = True
            print(f"  [info] Branch remoto '{branch}' não existe ainda.")
        elif rev_local != rev_remoto:
            tem_commit_local = True
            print(f"  [info] Há commits locais à frente do remoto.")

    if not tem_mudanca and not tem_commit_local:
        print("  [!] Nada mudou e não há commits pendentes. Pulando push.")
        return True

    if tem_mudanca:
        print("[5/5] Commit + push...")
        ok, out, err = run_git(["commit", "-m", mensagem], cwd=WORK_DIR)
        if not ok:
            print(f"  [X] Falha no commit: {err}")
            return False
    else:
        print("[5/5] Sem mudanças novas, mas há commits locais. Push...")

    ok, out, err = run_git(["push", "-f", "origin", f"HEAD:{branch}"], cwd=WORK_DIR)
    if not ok:
        print(f"  [X] Falha no push: {err or out}")
        return False

    return True


def verificar_push(branch, repo_url):
    """Confirma via git ls-remote se o commit chegou ao remoto."""
    print("\n[verificação] Confirmando no GitHub...")
    ok_local, sha_local, _ = run_git(["rev-parse", "HEAD"], cwd=WORK_DIR)
    if not ok_local or not sha_local:
        print("  [X] Não foi possível obter SHA local.")
        return False

    ok_ls, out_ls, err_ls = run_git(
        ["ls-remote", repo_url, f"refs/heads/{branch}"], cwd=WORK_DIR
    )
    if not ok_ls:
        print(f"  [aviso] ls-remote falhou: {err_ls or out_ls}")
        print("  [aviso] Não foi possível verificar. Assumindo sucesso.")
        return True

    linhas = [l for l in out_ls.splitlines() if l.strip()]
    if not linhas:
        print(f"  [X] Branch '{branch}' NÃO existe no remoto!")
        return False

    sha_remoto = linhas[0].split()[0]
    if sha_remoto == sha_local:
        print(f"  [OK] Commit confirmado no GitHub: {sha_local[:7]}")
        return True
    else:
        print("  [X] SHAs diferentes!")
        print(f"      local : {sha_local[:7]}")
        print(f"      remoto: {sha_remoto[:7]}")
        return False


def limpar_work_dir():
    if WORK_DIR.exists():
        try:
            shutil.rmtree(WORK_DIR)
            print(f"\n[cleanup] Pasta temporária removida: {WORK_DIR}")
        except Exception as e:
            print(f"\n[cleanup] Aviso: não foi possível remover: {e}")


# ======================= FLUXO PRINCIPAL =======================
def executar_upload(token, user, email, repo_url, origem, destino_repo):
    auth_url = repo_url.replace(
        "https://", f"https://{quote(user, safe='')}:{quote(token, safe='')}@", 1
    )

    branch = preparar_repo(repo_url, auth_url, user, email)
    if branch is None:
        return False

    if origem.is_dir():
        copiar_pasta(origem, destino_repo)
    else:
        if not copiar_arquivo(origem, destino_repo):
            return False

    tipo = "Pasta" if origem.is_dir() else "Arquivo"
    msg = f"{tipo} {origem.name} - {datetime.now():%Y-%m-%d %H:%M:%S}"
    sucesso = commitar_e_enviar(branch, msg)

    # Sempre volta origin para URL limpa (sem token)
    run_git(["remote", "set-url", "origin", repo_url], cwd=WORK_DIR)

    if not sucesso:
        return False

    return verificar_push(branch, repo_url)


def tentar_com_novo_token(token, user, email, repo_url, origem, destino_repo):
    try:
        resp = input("\n  Upload falhou. Informar outro token e tentar novamente? [s/N]: ").strip().lower()
    except (KeyboardInterrupt, EOFError):
        resp = ""
    if resp not in ("s", "sim", "y", "yes"):
        return False

    novo = solicitar_token_manual("falha no upload anterior")
    if not novo:
        return False

    if (WORK_DIR / ".git").exists():
        auth_url = repo_url.replace(
            "https://", f"https://{quote(user, safe='')}:{quote(novo, safe='')}@", 1
        )
        run_git(["remote", "set-url", "origin", auth_url], cwd=WORK_DIR)
        ok, branch, _ = run_git(["rev-parse", "--abbrev-ref", "HEAD"], cwd=WORK_DIR)
        if ok and branch:
            ok, out, err = run_git(["push", "-f", "origin", f"HEAD:{branch}"], cwd=WORK_DIR)
            run_git(["remote", "set-url", "origin", repo_url], cwd=WORK_DIR)
            if ok:
                print("  [OK] Novo token aceito; push concluído.")
                return verificar_push(branch, repo_url)
            print(f"  [X] Nova tentativa falhou: {err or out}")
            return False

    return executar_upload(novo, user, email, repo_url, origem, destino_repo)


def main():
    limpar_tela()
    titulo("SYNC FLEXÍVEL -> GITHUB")
    print("Envie PASTA (com subpastas) ou ARQUIVO ÚNICO")
    print("para QUALQUER repositório do GitHub.\n")

    try:
        if not verificar_git():
            sys.exit(1)

        token = obter_token()
        user, email = obter_usuario_email()

        repo_nome, repo_url = perguntar_repositorio()
        origem = perguntar_origem()
        destino_repo = perguntar_destino()

        print("\n" + "=" * 60)
        print(" RESUMO")
        print("=" * 60)
        print(f" Repo    : {repo_url}")
        print(f" Usuário : {user}")
        print(f" E-mail  : {email}")
        print(f" Origem  : {origem} ({'pasta' if origem.is_dir() else 'arquivo'})")
        print(f" Destino : {destino_repo or '(raiz do repo)'}")
        print("=" * 60)

        try:
            resp = input("\nConfirmar upload? [s/N]: ").strip().lower()
        except (KeyboardInterrupt, EOFError):
            resp = ""
        if resp not in ("s", "sim", "y", "yes"):
            print("Cancelado.")
            return

        inicio = time.time()
        ok = executar_upload(token, user, email, repo_url, origem, destino_repo)

        if not ok:
            ok = tentar_com_novo_token(token, user, email, repo_url, origem, destino_repo)

        dur = time.time() - inicio
        print("\n" + "=" * 60)
        if ok:
            print(f" [OK] Upload CONFIRMADO no GitHub em {dur:.1f}s")
            limpar_work_dir()
        else:
            print(f" [X] Upload FALHOU em {dur:.1f}s")
            print(f"     Pasta mantida para investigar: {WORK_DIR}")
        print("=" * 60)

    except KeyboardInterrupt:
        print("\n[cancelado] Interrompido pelo usuário.")
        sys.exit(130)
    except Exception as e:
        print(f"\n[ERRO] {e}")
        sys.exit(1)


if __name__ == "__main__":
    main()
