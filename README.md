# Vitrine

Uma página estática e responsiva para explorar um catálogo demonstrativo de filmes e séries. Inclui busca, filtros por tipo e gênero e uma janela de detalhes; não reproduz conteúdo nem depende de serviços de streaming.

## Executar localmente

Abra `index.html` no navegador ou inicie um servidor estático na raiz do projeto, por exemplo:

```sh
python3 -m http.server 8000
```

Depois, acesse `http://localhost:8000`. O catálogo de demonstração fica em `app.js`; os arquivos de playlists existentes no repositório não são usados pelo site.

## Publicação

O workflow do GitHub Pages publica o site automaticamente quando há uma atualização em `main` ou por execução manual. O artefato publicado inclui somente `index.html`, `styles.css` e `app.js`; as playlists e os arquivos de detalhes do repositório ficam fora da publicação. Nas configurações do repositório, selecione **Settings → Pages → Build and deployment → GitHub Actions** para habilitar a primeira publicação.
