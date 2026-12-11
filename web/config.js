// 前端公开配置：只允许填写 Supabase 的 Project URL 与 anon public key（这两个本身就是公开的）。
// ⚠️ 严禁在此填写 service_role key、企业微信 Webhook 等任何敏感密钥——它们只放在 Supabase Secrets 中。
window.HANDOVER_CONFIG = {
  SUPABASE_URL: 'https://dusforltdahayqjzxrbb.supabase.co',
  SUPABASE_ANON_KEY: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImR1c2Zvcmx0ZGFoYXlxanp4cmJiIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTcwMDExMzEsImV4cCI6MjExMjU3NzEzMX0.S5LIDLXtIgxa0a5ALUWfYwwL1y6OkRpMxJswfxiPXJc',
  SYNTHETIC_EMAIL_DOMAIN: 'handover.local'
};
