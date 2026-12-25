// 로그인 페이지 스크립트. CSP(script-src 'self') 때문에 인라인이 아닌
// 외부 파일로 제공한다. /config.js가 먼저 로드돼야 한다.
var TOKEN_KEY = "oemocekeu.accessToken";
var config = window.__OEMO_CONFIG__ || {};
var statusEl = document.getElementById("status");

// 매직링크 복귀: URL fragment의 access_token 저장 후 홈으로
if (location.hash.indexOf("access_token=") !== -1) {
  var params = new URLSearchParams(location.hash.slice(1));
  var token = params.get("access_token");
  if (token) {
    localStorage.setItem(TOKEN_KEY, token);
    location.replace("/");
  }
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

document.getElementById("form").addEventListener("submit", function (e) {
  e.preventDefault();
  if (!config.supabaseUrl || !config.supabaseAnonKey) {
    statusEl.textContent = "서버에 Supabase 설정(SUPABASE_URL, SUPABASE_ANON_KEY)이 없어요.";
    return;
  }
  var email = document.getElementById("email").value.trim();
  var submit = document.getElementById("submit");
  submit.disabled = true;
  statusEl.textContent = "링크를 보내는 중…";
  fetch(config.supabaseUrl + "/auth/v1/otp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      apikey: config.supabaseAnonKey,
      authorization: "Bearer " + config.supabaseAnonKey,
    },
    body: JSON.stringify({
      email: email,
      create_user: true,
      options: { email_redirect_to: location.origin + "/login" },
    }),
  })
    .then(function (res) {
      if (!res.ok) throw new Error(String(res.status));
      statusEl.textContent = "메일함을 확인해주세요. 링크를 누르면 로그인됩니다.";
    })
    .catch(function () {
      statusEl.textContent = "링크 전송에 실패했어요. 이메일 주소를 확인하고 다시 시도해주세요.";
    })
    .finally(function () { submit.disabled = false; });
});
