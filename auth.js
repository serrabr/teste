(() => {
  "use strict";
  const SUPABASE_URL = "https://dtyblqhuanpjjobcjasn.supabase.co";
  const SUPABASE_KEY = "sb_publishable_DDJY-DkSM2o2x5ipA7w40Q_IgzA-4pv";
  const SITE_URL = "https://serrabr.github.io/teste/";
  const $ = s => document.querySelector(s);
  const trigger=$("#account-open"), modal=$("#account-modal"), content=$("#account-content"), status=$("#account-status");
  if(!trigger||!modal||!content)return;
  let client=null, user=null, mode="login", busy=false;
  const labels={
    login:["Bem-vindo de volta","Entre na sua conta para continuar.","Entrar","Ainda não tem conta?","Criar conta","Esqueceu sua senha?","Recuperar senha"],
    signup:["Crie sua conta","O cadastro é gratuito e opcional.","Criar conta","Já tem uma conta?","Fazer login","",""],
    recover:["Recuperar senha","Enviaremos um link para seu e-mail.","Enviar link","Lembrou sua senha?","Voltar ao login","",""],
    reset:["Nova senha","Escolha uma senha com pelo menos 8 caracteres.","Salvar nova senha","","","",""]
  };
  function message(value,error=false){status.textContent=value||"";status.classList.toggle("is-error",error);status.classList.toggle("is-success",!!value&&!error);}
  function open(next="login"){mode=next;render();modal.classList.add("open");modal.setAttribute("aria-hidden","false");document.body.classList.add("account-modal-open");setTimeout(()=>content.querySelector("input")?.focus(),50);}
  function close(){modal.classList.remove("open");modal.setAttribute("aria-hidden","true");document.body.classList.remove("account-modal-open");message("");}
  function render(){
    if(mode==="profile"){content.innerHTML='<div class="account-heading"><span class="account-kicker">SUA CONTA FILMY</span><h2>Conta conectada</h2><p class="account-profile-email"></p></div><p class="account-profile-note">Sua conta está ativa. O catálogo e a reprodução continuam disponíveis também para visitantes.</p><button class="account-submit" id="account-profile-close" type="button">Fechar</button>';content.querySelector(".account-profile-email").textContent=user?.email||"";$("#account-profile-close").onclick=close;return;}
    const l=labels[mode]||labels.login;
    content.innerHTML='<div class="account-heading"><span class="account-kicker">SUA CONTA FILMY</span><h2>'+l[0]+'</h2><p>'+l[1]+'</p></div><form id="account-form" class="account-form">'+
      (mode==="reset"?"":'<label for="account-email">E-mail</label><input id="account-email" name="email" type="email" autocomplete="email" placeholder="seu@email.com" required>')+
      (mode==="recover"?"":'<label for="account-password">Senha</label><input id="account-password" name="password" type="password" autocomplete="'+(mode==="login"?"current-password":"new-password")+'" minlength="8" placeholder="Mínimo de 8 caracteres" required>')+
      (mode==="reset"?'<label for="account-password-confirm">Confirme a nova senha</label><input id="account-password-confirm" name="passwordConfirm" type="password" autocomplete="new-password" minlength="8" placeholder="Repita a nova senha" required>':"")+
      '<button class="account-submit" type="submit" '+(busy?"disabled":"")+'>'+(busy?"Aguarde...":l[2])+'</button></form><div class="account-links">'+
      (l[3]?'<span>'+l[3]+'</span><button type="button" data-mode="'+(mode==="login"?"signup":"login")+'">'+l[4]+'</button>':"")+
      (l[5]?'<button type="button" data-mode="recover">'+l[6]+'</button>':"")+'</div>';
    $("#account-form").addEventListener("submit",submit);
    content.querySelectorAll("[data-mode]").forEach(b=>b.addEventListener("click",()=>{mode=b.dataset.mode;message("");render();}));
  }
  function setBusy(value){busy=value;const b=content.querySelector(".account-submit");if(b){b.disabled=value;b.textContent=value?"Aguarde...":({login:"Entrar",signup:"Criar conta",recover:"Enviar link",reset:"Salvar nova senha"}[mode]||"Continuar");}}
  async function submit(event){
    event.preventDefault();if(!client||busy)return;
    const data=new FormData(event.currentTarget),email=String(data.get("email")||"").trim(),password=String(data.get("password")||"");
    message("");setBusy(true);
    try{
      if(mode==="signup"){
        const {data:result,error}=await client.auth.signUp({email,password,options:{emailRedirectTo:SITE_URL}});if(error)throw error;
        if(result.session){message("Conta criada. Você já está conectado.");close();}else message("Cadastro iniciado! Confira seu e-mail e confirme o endereço para ativar sua conta.");
      }else if(mode==="login"){
        const {error}=await client.auth.signInWithPassword({email,password});if(error)throw error;message("Login realizado com sucesso.");close();
      }else if(mode==="recover"){
        const {error}=await client.auth.resetPasswordForEmail(email,{redirectTo:SITE_URL});if(error)throw error;message("Se o endereço estiver cadastrado, você receberá um link para redefinir a senha.");
      }else if(mode==="reset"){
        const confirm=String(data.get("passwordConfirm")||"");if(password.length<8)throw new Error("A senha precisa ter pelo menos 8 caracteres.");if(password!==confirm)throw new Error("As senhas não coincidem.");
        const {error}=await client.auth.updateUser({password});if(error)throw error;mode="login";render();message("Senha atualizada. Você já pode entrar normalmente.");
      }
    }catch(error){message(error?.message||"Não foi possível concluir. Tente novamente.",true);}
    finally{setBusy(false);}
  }
  function update(userData){
    user=userData||null;trigger.classList.toggle("is-authenticated",!!user);trigger.textContent=user?(user.email||"U").trim().charAt(0).toUpperCase():"♙";trigger.title=user?.email||"Entrar ou criar conta";trigger.setAttribute("aria-label",user?"Abrir menu da conta":"Entrar ou criar conta");
    const menu=$("#account-menu");menu.hidden=!user;menu.querySelector(".account-menu-email").textContent=user?.email||"";
  }
  trigger.addEventListener("click",()=>{if(!client){open();message("Serviço de contas indisponível no momento.",true);return;}if(user){const menu=$("#account-menu");menu.hidden=!menu.hidden;}else open();});
  $("#account-menu-profile").addEventListener("click",()=>{ $("#account-menu").hidden=true;mode="profile";render();modal.classList.add("open");modal.setAttribute("aria-hidden","false");document.body.classList.add("account-modal-open");});
  $("#account-menu-logout").addEventListener("click",async()=>{if(client){const {error}=await client.auth.signOut();if(error)message(error.message,true);}$("#account-menu").hidden=true;});
  $("#account-close").addEventListener("click",close);modal.addEventListener("click",e=>{if(e.target===modal)close();});
  document.addEventListener("click",e=>{const menu=$("#account-menu");if(!menu.hidden&&!menu.contains(e.target)&&e.target!==trigger)menu.hidden=true;});
  document.addEventListener("keydown",e=>{if(e.key==="Escape"&&modal.classList.contains("open"))close();});
  if(window.supabase?.createClient){
    client=window.supabase.createClient(SUPABASE_URL,SUPABASE_KEY,{auth:{autoRefreshToken:true,persistSession:true,detectSessionInUrl:true}});
    client.auth.onAuthStateChange((event,session)=>{update(session?.user);if(event==="PASSWORD_RECOVERY"){open("reset");message("Defina sua nova senha.");}});
    client.auth.getSession().then(({data})=>update(data?.session?.user)).catch(e=>console.warn("Falha ao restaurar sessão FILMY:",e));
  }else{console.error("Biblioteca Supabase indisponível.");trigger.title="Serviço de contas indisponível";}
})();