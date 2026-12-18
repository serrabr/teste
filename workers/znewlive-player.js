const UPSTREAM_HOST = "z.newlive.cfd";
const AUTH_HOST = "141-38-111-172.clients.gthost.com";
const ALLOWED_ORIGIN = "https://serrabr.github.io";
const MAX_REDIRECTS = 5;

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Allow-Headers":
      "Range, If-Range, If-None-Match, If-Modified-Since, Content-Type",
    "Access-Control-Expose-Headers":
      "Content-Length, Content-Range, Accept-Ranges, Content-Type, " +
      "Last-Modified, ETag, X-Proxy-Upstream-Status, " +
      "X-Proxy-Upstream-Type, X-Proxy-Final-Host, " +
      "X-Proxy-Redirect-Host, X-Proxy-Redirect-Rewritten, X-Proxy-Worker-Version",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}

function isAllowedPath(path) {
  return /^\/movie\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\.(?:mp4|mkv|avi)$/i.test(path) &&
    !path.includes("..") && !path.includes("\\") && !/%2f|%5c/i.test(path);
}

function buildUpstreamHeaders(request) {
  const headers = new Headers();
  for (const name of [
    "Range", "If-Range", "If-None-Match", "If-Modified-Since",
    "User-Agent", "Accept", "Accept-Language"
  ]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  return headers;
}

function isRedirect(status) {
  return [301, 302, 303, 307, 308].includes(status);
}

async function fetchFollowingSafeRedirects(startUrl, request) {
  let currentUrl = new URL(startUrl);
  const headers = buildUpstreamHeaders(request);
  let lastRedirectHost = "";
  let rewroteIpRedirect = false;

  for (let count = 0; count <= MAX_REDIRECTS; count++) {
    const response = await fetch(currentUrl.toString(), {
      method: request.method,
      headers,
      redirect: "manual",
      cache: "no-store"
    });

    if (!isRedirect(response.status)) {
      return {
        response,
        finalHost: currentUrl.hostname,
        lastRedirectHost,
        rewroteIpRedirect
      };
    }

    const location = response.headers.get("Location");
    if (!location) {
      return {
        response,
        finalHost: currentUrl.hostname,
        lastRedirectHost,
        rewroteIpRedirect
      };
    }

    if (count === MAX_REDIRECTS) {
      await response.body?.cancel();
      throw new Error("Limite de redirecionamentos excedido.");
    }

    const nextUrl = new URL(location, currentUrl);
    lastRedirectHost = nextUrl.hostname;

    // O Z.NEWLive devolve um IP direto em /vauth. Testamos o hostname reverso
    // associado ao IP sem expor o caminho ou o token nos cabeçalhos de diagnóstico.
    if (/^\\d{1,3}(?:\\.\\d{1,3}){3}$/.test(nextUrl.hostname)) {
      nextUrl.hostname = AUTH_HOST;
      nextUrl.port = "";
      rewroteIpRedirect = true;
    }

    if (nextUrl.hostname !== UPSTREAM_HOST && nextUrl.hostname !== AUTH_HOST) {
      await response.body?.cancel();
      throw new Error("Redirecionamento para host não autorizado.");
    }

    await response.body?.cancel();
    currentUrl = nextUrl;
  }

  throw new Error("Não foi possível concluir o redirecionamento.");
}

export default {
  async fetch(request) {
    const cors = corsHeaders();
    const origin = request.headers.get("Origin") || "";

    if (origin !== ALLOWED_ORIGIN) {
      return new Response("Origem não autorizada.", { status: 403, headers: cors });
    }
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Método não permitido.", { status: 405, headers: cors });
    }

    const incomingUrl = new URL(request.url);
    if (!isAllowedPath(incomingUrl.pathname)) {
      return new Response("Caminho não autorizado.", { status: 403, headers: cors });
    }

    const startUrl = `http://${UPSTREAM_HOST}${incomingUrl.pathname}${incomingUrl.search}`;

    try {
      const { response: upstream, finalHost, lastRedirectHost, rewroteIpRedirect } =
        await fetchFollowingSafeRedirects(startUrl, request);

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
      responseHeaders.set("X-Proxy-Final-Host", finalHost);
      responseHeaders.set("X-Proxy-Redirect-Host", lastRedirectHost || "nenhum");
      responseHeaders.set("X-Proxy-Redirect-Rewritten", String(rewroteIpRedirect));
      responseHeaders.set("X-Proxy-Worker-Version", "auth-host-diagnostic-1");

      return new Response(request.method === "HEAD" ? null : upstream.body, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers: responseHeaders
      });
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
