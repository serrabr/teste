const UPSTREAM_HOST = "z.newlive.cfd";
const ALLOWED_ORIGIN = "https://serrabr.github.io";

function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin":
      origin === ALLOWED_ORIGIN ? origin : ALLOWED_ORIGIN,
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Allow-Headers":
      "Range, If-Range, If-None-Match, If-Modified-Since, Content-Type",
    "Access-Control-Expose-Headers":
      "Content-Length, Content-Range, Accept-Ranges, Content-Type, " +
      "Last-Modified, ETag, X-Proxy-Upstream-Status, " +
      "X-Proxy-Upstream-Type, X-Proxy-Final-Host",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}

function isAllowedPath(path) {
  // Somente filmes do Z.NEWLive; aceita os formatos existentes na M3U.
  return /^\/movie\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\.(?:mp4|mkv|avi)$/i.test(path) &&
    !path.includes("..") &&
    !path.includes("\\") &&
    !/%2f|%5c/i.test(path);
}

function buildUpstreamHeaders(request) {
  const headers = new Headers();

  // Preserva Range para início, pausa e avanço dentro do vídeo.
  // Não encaminha Origin/Referer do FILMY ao host de mídia:
  // a autenticação final pode rejeitar esses cabeçalhos do site intermediário.
  const forwardedHeaders = [
    "Range",
    "If-Range",
    "If-None-Match",
    "If-Modified-Since",
    "User-Agent",
    "Accept",
    "Accept-Language"
  ];

  for (const name of forwardedHeaders) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }

  return headers;
}

export default {
  async fetch(request) {
    const origin = request.headers.get("Origin") || "";
    const cors = corsHeaders(origin);

    // Autoriza somente o site FILMY hospedado no GitHub Pages.
    if (origin !== ALLOWED_ORIGIN) {
      return new Response("Origem não autorizada.", {
        status: 403,
        headers: cors
      });
    }

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: cors
      });
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Método não permitido.", {
        status: 405,
        headers: cors
      });
    }

    const incomingUrl = new URL(request.url);
    const path = incomingUrl.pathname;

    if (!isAllowedPath(path)) {
      return new Response("Caminho não autorizado.", {
        status: 403,
        headers: cors
      });
    }

    const upstreamUrl =
      `http://${UPSTREAM_HOST}${path}${incomingUrl.search}`;

    try {
      // O servidor Z.NEWLive pode redirecionar para um endereço /vauth
      // temporário em outro host. O Worker acompanha esse redirecionamento.
      const upstream = await fetch(upstreamUrl, {
        method: request.method,
        headers: buildUpstreamHeaders(request),
        redirect: "follow",
        cache: "no-store"
      });

      // Mantém os cabeçalhos de vídeo e os dados de resposta parcial (206).
      const responseHeaders = new Headers(upstream.headers);

      for (const [name, value] of Object.entries(cors)) {
        responseHeaders.set(name, value);
      }

      responseHeaders.set("Cache-Control", "no-store");
      responseHeaders.set("X-Proxy-Upstream-Status", String(upstream.status));
      responseHeaders.set(
        "X-Proxy-Upstream-Type",
        upstream.headers.get("Content-Type") || "não informado"
      );

      let finalHost = UPSTREAM_HOST;
      try {
        if (upstream.url) finalHost = new URL(upstream.url).hostname;
      } catch {}

      responseHeaders.set("X-Proxy-Final-Host", finalHost);

      // Entrega o corpo como fluxo: não lê nem armazena o filme inteiro.
      return new Response(
        request.method === "HEAD" ? null : upstream.body,
        {
          status: upstream.status,
          statusText: upstream.statusText,
          headers: responseHeaders
        }
      );
    } catch (error) {
      return new Response(
        "Erro ao conectar ao servidor Z.NEWLive: " +
          (error?.message || "erro desconhecido"),
        {
          status: 502,
          headers: {
            ...cors,
            "Content-Type": "text/plain; charset=utf-8",
            "Cache-Control": "no-store"
          }
        }
      );
    }
  }
};
