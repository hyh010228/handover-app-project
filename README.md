# 班次交接备忘录（v4 完整可部署版）

极简 iOS 备忘录风格的团队轮班交接应用，支持 **A/B 班次（08:00 换日、未完成不顺延）**、**默认一对一交接（后台可加多人）**、**顶部头像 `!` / `✓` 确认闭环**、**全屏混合备忘录编辑器**、**双角色数据库硬隔离（RLS）** 与 **企业微信群机器人 `@提醒`**。

## 目录结构

```text
handover-app-project/
├── web/
│   ├── index.html             # 最终确认版前端（含全套过渡动画、PWA 支持）
│   ├── config.js              # Supabase URL 与 Anon Key 配置文件
│   ├── supabase-adapter.js    # Supabase 登录、Realtime 实时同步、私有图片与企微推送封装
│   └── manifest.json          # 手机端添加到主屏幕（PWA）配置
├── supabase/
│   ├── schema.sql             # 完整建表 SQL、索引、双角色 RLS、Realtime 与私有图片桶策略
│   └── functions/
│       ├── team-auth/         # 建组（成为管理员）与凭邀请码加入小组
│       ├── wecom-notify/      # 企业微信群机器人推送（带 @提醒）
│       └── admin-reset-password/  # 管理员重置成员密码
├── .github/workflows/
│   └── supabase-keepalive.yml # 每周两次定时保活，防止 Supabase 免费版休眠
└── vercel.json                # Vercel 零配置静态部署
```

## 手机端零电脑部署指南（GitHub + Supabase + Vercel）

### 第 1 步：初始化 Supabase 数据库
1. 登录 [Supabase](https://supabase.com) 新建免费项目。
2. 进入 **SQL Editor**，新建查询，完整粘贴运行 `supabase/schema.sql`。
3. 进入 **Authentication → Providers → Email**，关闭 **Confirm email**（使工号映射的内部账号免邮件验证直接登录）。
4. 在 **Project Settings → API** 记下 `Project URL` 和 `anon public key`。

### 第 2 步：部署 Edge Functions（可在 GitHub Codespaces 中执行）
```bash
supabase login
supabase link --project-ref 你的项目Ref
supabase functions deploy team-auth --no-verify-jwt
supabase functions deploy wecom-notify --no-verify-jwt
supabase functions deploy admin-reset-password --no-verify-jwt
supabase secrets set APP_BASE_URL=https://你的域名.vercel.app
```

### 第 3 步：配置前端并部署到 Vercel
1. 将本项目推送到你的 GitHub 仓库。
2. 编辑 `web/config.js`，填入第 1 步获取的 `SUPABASE_URL` 与 `SUPABASE_ANON_KEY`。
3. 登录 [Vercel](https://vercel.com) 导入该 GitHub 仓库，直接点击 Deploy（已内置 `vercel.json` 自动识别 `web/` 目录）。
4. 将生成的链接固定在企业微信群置顶/群公告，同事点开即可使用或添加到手机主屏幕。

### 第 4 步：开启每周保活（防止免费库 7 天休眠）
在 GitHub 仓库 `Settings → Secrets and variables → Actions` 中添加 `SUPABASE_URL` 和 `SUPABASE_ANON_KEY` 即可自动生效。
