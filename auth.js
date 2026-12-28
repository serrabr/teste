(() => {
  "use strict";

  const SUPABASE_URL = "https://dtyblqhuanpjjobcjasn.supabase.co";
  const SUPABASE_KEY = "sb_publishable_DDJY-DkSM2o2x5ipA7w40Q_IgzA-4pv";
  const SITE_URL = "https://serrabr.github.io/teste/";

  const $ = selector => document.querySelector(selector);
  const trigger = $("#account-open");
  const modal = $("#account-modal");
  const content = $("#account-content");
  const status = $("#account-status");

  if (!trigger || !modal || !content || !status) return;

  let client = null;
  let user = null;
  let mode = "login";
  let busy = false;
  let signupEmail = "";
  let resendSeconds = 0;
  let resendTimer = null;

  const labels = {
    login: ["Bem-vindo de volta", "Entre na sua conta para continuar.", "Entrar", "Ainda não tem conta?", "Criar conta", "Esqueceu sua senha?", "Recuperar senha"],
    signup: ["Crie sua conta", "O cadastro é gratuito e opcional.", "Criar conta", "Já tem uma conta?", "Fazer login", "", ""],
    recover: ["Recuperar senha", "Enviaremos um link para seu e-mail.", "Enviar link", "Lembrou sua senha?", "Voltar ao login", "", ""],
    reset: ["Nova senha", "Escolha uma senha com pelo menos 8 caracteres.", "Salvar nova senha", "", "", "", ""]
  };

  const submitLabels = {
    login: ["Entrar", "Entrando na sua conta..."],
    signup: ["Criar conta", "Criando sua conta..."],
    recover: ["Enviar link", "Enviando instruções..."],
    reset: ["Salvar nova senha", "Atualizando senha..."]
  };

  function message(value, error = false) {
    status.textContent = value || "";
    status.classList.toggle("is-error", !!value && error);
    status.classList.toggle("is-success", !!value && !error);
  }

  function friendlyError(error, action) {
    const original = String(error?.message || "").toLowerCase();
    const code = String(error?.code || error?.errorCode || "").toLowerCase();
    const statusCode = Number(error?.status || error?.statusCode || 0);

    // O Supabase diferencia a cota de envio de e-mails do limite por IP.
    // O projeto FILMY ainda usa o SMTP padrão, cuja cota é compartilhada.
    if (code === "over_email_send_rate_limit" || original.includes("email rate limit exceeded")) {
      return "O serviço de e-mail do FILMY atingiu o limite temporário de envios do projeto. Isso não é um bloqueio da sua conta nem do seu IP. Aguarde um pouco e tente novamente mais tarde.";
    }
    if (code === "over_request_rate_limit") {
      return "Muitas solicitações foram feitas por esta conexão. Aguarde alguns minutos e tente novamente.";
    }

    if (original.includes("invalid login credentials")) return "E-mail ou senha incorretos. Confira os dados ou recupere sua senha.";
    if (original.includes("email not confirmed")) return "Seu e-mail ainda não foi confirmado. Confira a mensagem enviada pelo FILMY.";
    if (original.includes("user already registered") || original.includes("already been registered")) return "Este endereço pode já ter uma conta. Tente entrar ou recuperar sua senha.";
    if (original.includes("password") && (original.includes("at least") || original.includes("characters") || original.includes("weak"))) return "A senha precisa ter pelo menos 8 caracteres.";
    if (original.includes("email") && (original.includes("invalid") || original.includes("valid"))) return "Confira se o endereço de e-mail foi digitado corretamente.";
    if (statusCode === 429 || original.includes("rate limit") || original.includes("too many requests") || original.includes("too many")) {
      return "Não foi possível concluir por causa de um limite temporário de segurança. Aguarde um pouco e tente novamente.";
    }
    if (original.includes("fetch") || original.includes("network") || original.includes("failed to fetch")) return "Não foi possível conectar ao serviço. Verifique sua internet e tente novamente.";

    if (action === "signup") return "Não foi possível criar sua conta agora. Confira os dados e tente novamente.";
    if (action === "login") return "Não foi possível entrar. Confira seus dados e tente novamente.";
    if (action === "recover") return "Não foi possível solicitar a recuperação agora. Tente novamente em instantes.";
    if (action === "resend") return "Não foi possível reenviar a confirmação. Aguarde um pouco e tente novamente.";
    if (action === "reset") return "Não foi possível atualizar sua senha. Verifique o link recebido e tente novamente.";
    return "Não foi possível concluir. Tente novamente.";
  }

  function mailProvider(email) {
    const domain = String(email || "").split("@")[1]?.toLowerCase() || "";
    if (domain === "gmail.com" || domain === "googlemail.com") return { label: "Abrir Gmail", url: "https://mail.google.com/" };
    if (["outlook.com", "hotmail.com", "live.com", "msn.com"].includes(domain)) return { label: "Abrir Outlook", url: "https://outlook.live.com/mail/" };
    if (domain === "yahoo.com" || domain === "yahoo.com.br") return { label: "Abrir Yahoo Mail", url: "https://mail.yahoo.com/" };
    return null;
  }

  function startResendCooldown(seconds = 45) {
    if (resendTimer) clearInterval(resendTimer);
    resendSeconds = seconds;
    updateResendButton();

    resendTimer = setInterval(() => {
      resendSeconds = Math.max(0, resendSeconds - 1);
      updateResendButton();
      if (resendSeconds === 0) {
        clearInterval(resendTimer);
        resendTimer = null;
      }
    }, 1000);
  }

  function updateResendButton() {
    const button = $("#account-resend");
    if (!button) return;
    button.disabled = busy || resendSeconds > 0;
    button.textContent = resendSeconds > 0 ? "Reenviar em " + resendSeconds + "s" : "Reenviar e-mail de confirmação";
  }

  function renderResult(type) {
    const isSignup = type === "check-email";
    const title = isSignup ? "Confira seu e-mail" : "Verifique sua caixa de entrada";
    const description = isSignup
      ? "Enviamos uma mensagem com o link para confirmar seu endereço. Abra o e-mail e clique no link para ativar sua conta."
      : "Se esse endereço estiver cadastrado, você receberá um link para redefinir sua senha.";
    const provider = isSignup ? mailProvider(signupEmail) : null;

    content.innerHTML =
      '<div class="account-result">' +
        '<div class="account-result-icon" aria-hidden="true">' + (isSignup ? "✉" : "✓") + '</div>' +
        '<span class="account-kicker">SUA CONTA FILMY</span>' +
        '<h2 id="account-title">' + title + '</h2>' +
        '<p class="account-result-description">' + description + '</p>' +
        (isSignup ? '<p class="account-result-label">ENDEREÇO INFORMADO</p><p class="account-result-email" id="account-result-email"></p>' : '<p class="account-result-email" id="account-result-email"></p>') +
        '<div class="account-result-hint">' +
          (isSignup
            ? 'Não encontrou a mensagem? Confira a pasta de spam ou lixo eletrônico. Você também pode solicitar um novo link abaixo.'
            : 'Por segurança, não informamos se o endereço está ou não cadastrado.') +
        '</div>' +
        (provider ? '<a class="account-mail-link" href="' + provider.url + '" target="_blank" rel="noopener noreferrer">' + provider.label + '</a>' : '') +
        (isSignup ? '<button class="account-resend" id="account-resend" type="button">Reenviar e-mail de confirmação</button>' : '') +
        '<button class="account-result-back" id="account-result-back" type="button">Voltar para entrar</button>' +
      '</div>';

    const emailTarget = $("#account-result-email");
    if (emailTarget) emailTarget.textContent = isSignup ? signupEmail : recoveryEmail;
    $("#account-result-back").addEventListener("click", () => {
      mode = "login";
      message("");
      render();
      content.querySelector("#account-email")?.focus();
    });

    const resend = $("#account-resend");
    if (resend) {
      updateResendButton();
      resend.addEventListener("click", resendConfirmation);
    }
  }

  let recoveryEmail = "";

  function render() {
    if (mode === "profile") {
      content.innerHTML =
        '<div class="account-heading">' +
          '<span class="account-kicker">SUA CONTA FILMY</span>' +
          '<h2 id="account-title">Conta conectada</h2>' +
          '<p class="account-profile-email"></p>' +
        '</div>' +
        '<p class="account-profile-note">Sua conta está ativa. O catálogo e a reprodução continuam disponíveis também para visitantes.</p>' +
        '<button class="account-submit" id="account-profile-close" type="button">Fechar</button>';
      content.querySelector(".account-profile-email").textContent = user?.email || "";
      $("#account-profile-close").addEventListener("click", close);
      return;
    }

    if (mode === "check-email" || mode === "recover-sent") {
      renderResult(mode);
      return;
    }

    const current = labels[mode] || labels.login;
    content.innerHTML =
      '<div class="account-heading">' +
        '<span class="account-kicker">SUA CONTA FILMY</span>' +
        '<h2 id="account-title">' + current[0] + '</h2>' +
        '<p>' + current[1] + '</p>' +
      '</div>' +
      '<form id="account-form" class="account-form" aria-describedby="account-status">' +
        (mode === "reset" ? "" :
          '<label for="account-email">E-mail</label>' +
          '<input id="account-email" name="email" type="email" autocomplete="email" placeholder="seu@email.com" required>') +
        (mode === "recover" ? "" :
          '<label for="account-password">Senha</label>' +
          '<input id="account-password" name="password" type="password" autocomplete="' + (mode === "login" ? "current-password" : "new-password") + '" minlength="8" placeholder="Mínimo de 8 caracteres" required>') +
        (mode === "reset" ?
          '<label for="account-password-confirm">Confirme a nova senha</label>' +
          '<input id="account-password-confirm" name="passwordConfirm" type="password" autocomplete="new-password" minlength="8" placeholder="Repita a nova senha" required>' : "") +
        '<button class="account-submit" type="submit">' + current[2] + '</button>' +
      '</form>' +
      '<div class="account-links">' +
        (current[3] ? '<span>' + current[3] + '</span><button type="button" data-mode="' + (mode === "login" ? "signup" : "login") + '">' + current[4] + '</button>' : "") +
        (current[5] ? '<button type="button" data-mode="recover">' + current[6] + '</button>' : "") +
      '</div>';

    $("#account-form").addEventListener("submit", submit);
    content.querySelectorAll("[data-mode]").forEach(button => {
      button.addEventListener("click", () => {
        mode = button.dataset.mode;
        message("");
        render();
        content.querySelector("#account-email")?.focus();
      });
    });
    content.querySelectorAll("input").forEach(input => {
      input.addEventListener("input", () => {
        if (status.textContent) message("");
      });
    });
    if (busy) setBusy(true);
  }

  function setBusy(value) {
    busy = value;
    const button = content.querySelector(".account-submit");
    if (button) {
      button.disabled = value;
      const labelsForMode = submitLabels[mode] || ["Continuar", "Processando..."];
      button.innerHTML = value
        ? '<span class="account-spinner" aria-hidden="true"></span><span>' + labelsForMode[1] + '</span>'
        : labelsForMode[0];
      button.classList.toggle("is-loading", value);
    }
    content.querySelectorAll("input,[data-mode]").forEach(element => {
      element.disabled = value;
    });
    updateResendButton();
  }

  async function resendConfirmation() {
    if (!client || busy || resendSeconds > 0 || !signupEmail) return;
    const button = $("#account-resend");
    if (button) {
      button.disabled = true;
      button.innerHTML = '<span class="account-spinner" aria-hidden="true"></span><span>Reenviando...</span>';
    }

    try {
      const { error } = await client.auth.resend({
        type: "signup",
        email: signupEmail,
        options: { emailRedirectTo: SITE_URL }
      });
      if (error) throw error;
      message("Solicitação aceita. Confira sua caixa de entrada e a pasta de spam.");
      startResendCooldown(45);
    } catch (error) {
      message(friendlyError(error, "resend"), true);
      updateResendButton();
    }
  }

  async function submit(event) {
    event.preventDefault();
    if (!client || busy) return;

    const data = new FormData(event.currentTarget);
    const email = String(data.get("email") || "").trim();
    const password = String(data.get("password") || "");

    message("");
    setBusy(true);

    try {
      if (mode === "signup") {
        const { data: result, error } = await client.auth.signUp({
          email,
          password,
          options: { emailRedirectTo: SITE_URL }
        });
        if (error) throw error;

        if (result.session) {
          close();
        } else {
          signupEmail = email;
          mode = "check-email";
          render();
          message("");
        }
      } else if (mode === "login") {
        const { error } = await client.auth.signInWithPassword({ email, password });
        if (error) throw error;
        close();
      } else if (mode === "recover") {
        const { error } = await client.auth.resetPasswordForEmail(email, { redirectTo: SITE_URL });
        if (error) throw error;
        recoveryEmail = email;
        mode = "recover-sent";
        render();
        message("");
      } else if (mode === "reset") {
        const confirmation = String(data.get("passwordConfirm") || "");
        if (password.length < 8) throw new Error("A senha precisa ter pelo menos 8 caracteres.");
        if (password !== confirmation) throw new Error("As senhas não coincidem.");

        const { error } = await client.auth.updateUser({ password });
        if (error) throw error;
        mode = "login";
        render();
        message("Senha atualizada. Você já pode entrar normalmente.");
      }
    } catch (error) {
      const action = mode === "signup" ? "signup" : mode === "login" ? "login" : mode === "recover" ? "recover" : "reset";
      const custom = error?.message === "As senhas não coincidem." ? error.message :
        error?.message === "A senha precisa ter pelo menos 8 caracteres." ? error.message :
        friendlyError(error, action);
      message(custom, true);
    } finally {
      setBusy(false);
    }
  }

  function open(next = "login") {
    mode = next;
    message("");
    render();
    modal.classList.add("open");
    modal.setAttribute("aria-hidden", "false");
    document.body.classList.add("account-modal-open");
    setTimeout(() => {
      (content.querySelector("input") || content.querySelector("button"))?.focus();
    }, 50);
  }

  function close() {
    modal.classList.remove("open");
    modal.setAttribute("aria-hidden", "true");
    document.body.classList.remove("account-modal-open");
    message("");
  }

  function update(userData) {
    user = userData || null;
    trigger.classList.toggle("is-authenticated", !!user);
    trigger.textContent = user ? (user.email || "U").trim().charAt(0).toUpperCase() : "♙";
    trigger.title = user?.email || "Entrar ou criar conta";
    trigger.setAttribute("aria-label", user ? "Abrir menu da conta" : "Entrar ou criar conta");

    const menu = $("#account-menu");
    if (menu) {
      menu.hidden = true;
      const email = menu.querySelector(".account-menu-email");
      if (email) email.textContent = user?.email || "";
    }
  }

  trigger.addEventListener("click", () => {
    if (!client) {
      open();
      message("Serviço de contas indisponível no momento.", true);
      return;
    }
    if (user) {
      const menu = $("#account-menu");
      menu.hidden = !menu.hidden;
    } else {
      open();
    }
  });

  $("#account-menu-profile")?.addEventListener("click", () => {
    $("#account-menu").hidden = true;
    open("profile");
  });

  $("#account-menu-logout")?.addEventListener("click", async () => {
    if (!client) return;
    const button = $("#account-menu-logout");
    button.disabled = true;
    button.textContent = "Saindo...";
    try {
      const { error } = await client.auth.signOut();
      if (error) throw error;
      $("#account-menu").hidden = true;
    } catch (error) {
      $("#account-menu").hidden = true;
      open("login");
      message("Não foi possível sair da conta. Tente novamente.", true);
    } finally {
      button.disabled = false;
      button.textContent = "Sair";
    }
  });

  $("#account-close").addEventListener("click", close);
  modal.addEventListener("click", event => {
    if (event.target === modal) close();
  });
  document.addEventListener("click", event => {
    const menu = $("#account-menu");
    if (menu && !menu.hidden && !menu.contains(event.target) && event.target !== trigger) menu.hidden = true;
  });
  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && modal.classList.contains("open")) close();
  });

  if (window.supabase?.createClient) {
    client = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
      auth: {
        autoRefreshToken: true,
        persistSession: true,
        detectSessionInUrl: true
      }
    });
    client.auth.onAuthStateChange((event, session) => {
      update(session?.user);
      if (event === "PASSWORD_RECOVERY") {
        open("reset");
        message("Defina sua nova senha.");
      }
    });
    client.auth.getSession()
      .then(({ data }) => update(data?.session?.user))
      .catch(error => console.warn("Falha ao restaurar sessão FILMY:", error));
  } else {
    console.error("Biblioteca Supabase indisponível.");
    trigger.title = "Serviço de contas indisponível";
  }
})();