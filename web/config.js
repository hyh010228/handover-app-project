// 前端公开配置：只允许填写 Supabase 的 Project URL 与 anon public key（这两个本身就是公开的）。
// ⚠️ 严禁在此填写 service_role key、企业微信 Webhook 等任何敏感密钥——它们只放在 Supabase Secrets 中。
// 未填写时页面会提示「尚未完成配置」。
window.HANDOVER_CONFIG = {
  SUPABASE_URL: '',
  SUPABASE_ANON_KEY: '',
  SYNTHETIC_EMAIL_DOMAIN: 'handover.local'
};
