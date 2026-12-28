// 로그인 페이지 스크립트. CSP(script-src 'self') 때문에 인라인이 아닌
// 외부 파일로 제공한다. /config.js가 먼저 로드돼야 한다.
var TOKEN_KEY = "oemocekeu.accessToken";
var config = window.__OEMO_CONFIG__ || {};
var statusEl = document.getElementById("status");

// 매직링크에는 일회용 코드만 사용하고, 요청한 브라우저에서 교환한다.
var PKCE_KEY = "oemocekeu.pkce";
var hadHash = !!location.hash;
var code = new URLSearchParams(location.search).get("code");
if (location.hash || location.search) history.replaceState(null, "", location.pathname);

function base64Url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function exchangeCode() {
  var pending = JSON.parse(localStorage.getItem(PKCE_KEY) || "null");
  if (!pending || pending.expiresAt < Date.now()) throw new Error("expired");
  var res = await fetch(config.supabaseUrl + "/auth/v1/token?grant_type=pkce", {
    method: "POST",
    headers: { "content-type": "application/json", apikey: config.supabasePublishableKey },
    body: JSON.stringify({ auth_code: code, code_verifier: pending.verifier }),
  });
  if (!res.ok) throw new Error("exchange");
  var session = await res.json();
  if (!session.access_token) throw new Error("session");
  localStorage.removeItem(PKCE_KEY);
  localStorage.setItem(TOKEN_KEY, session.access_token);
  try { sessionStorage.setItem("oemo-login-complete", "1"); } catch { /* 안내 표시만 생략 */ }
  location.replace("/");
}

if (code && config.supabaseUrl && config.supabasePublishableKey) {
  statusEl.textContent = "로그인 중…";
  exchangeCode().catch(function () {
    statusEl.textContent = "링크를 요청한 브라우저에서 열어주세요. 만료됐다면 새 링크를 받아주세요.";
  });
} else if (code || hadHash) {
  statusEl.textContent = "새 로그인 링크를 받아주세요.";
}
if (config.authMode === "dev" || config.authMode === "staging") {
  statusEl.textContent =
    config.authMode === "staging"
      ? "staging 테스트 환경입니다. 로그인 없이 사용할 수 있고, 기록은 임시 저장되어 사라질 수 있어요."
      : "개발 모드입니다. 로그인 없이 사용할 수 있어요.";
  var btn = document.createElement("button");
  btn.textContent = "바로 시작하기";
  btn.onclick = function () { location.assign("/"); };
  document.querySelector("main").appendChild(btn);
}

document.getElementById("form").addEventListener("submit", async function (e) {
  e.preventDefault();
  if (!config.supabaseUrl || !config.supabasePublishableKey) {
    statusEl.textContent = "서버에 Supabase 설정(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY)이 없어요.";
    return;
  }
  var email = document.getElementById("email").value.trim();
  var submit = document.getElementById("submit");
  submit.disabled = true;
  statusEl.textContent = "링크를 보내는 중…";
  try {
    var verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
    var hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    localStorage.setItem(PKCE_KEY, JSON.stringify({ verifier: verifier, expiresAt: Date.now() + 3600000 }));
    var res = await fetch(config.supabaseUrl + "/auth/v1/otp?redirect_to=" + encodeURIComponent(location.origin + "/login"), {
      method: "POST",
      headers: { "content-type": "application/json", apikey: config.supabasePublishableKey },
      body: JSON.stringify({
        email: email,
        create_user: true,
        code_challenge: base64Url(new Uint8Array(hash)),
        code_challenge_method: "s256",
      }),
    });
    if (!res.ok) throw new Error("otp");
    statusEl.textContent = "메일함을 확인하고 이 브라우저에서 링크를 열어주세요.";
  } catch {
    statusEl.textContent = "링크 전송에 실패했어요. 이메일 주소를 확인하고 다시 시도해주세요.";
  } finally {
    submit.disabled = false;
  }
});
