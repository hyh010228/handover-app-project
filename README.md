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
│       ├── admin-reset-password/  # 管理员重置本组成员密码
│       └── _shared/           # 公共 CORS / 鉴权工具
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
# 可选：全局兜底的企微机器人 Webhook（小组管理员也可在「我的」页单独配置）
supabase secrets set WECOM_WEBHOOK_URL='https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=xxx'
```

> `SUPABASE_URL`、`SUPABASE_ANON_KEY`、`SUPABASE_SERVICE_ROLE_KEY` 由 Supabase 自动注入 Edge Functions，**无需也不要**手动写进代码。
> 三个函数共用 `supabase/functions/_shared/utils.ts`，部署时会自动打包。
> 使用 `--no-verify-jwt` 是因为函数内部会自行校验登录用户的 JWT。

### 第 3 步：配置前端并部署到 Vercel
1. 将本项目推送到你的 GitHub 仓库。
2. 编辑 `web/config.js`，填入第 1 步获取的 `SUPABASE_URL` 与 `SUPABASE_ANON_KEY`。
3. 登录 [Vercel](https://vercel.com) 导入该 GitHub 仓库，直接点击 Deploy（已内置 `vercel.json` 自动识别 `web/` 目录）。
4. 将生成的链接固定在企业微信群置顶/群公告，同事点开即可使用或添加到手机主屏幕。

### 第 4 步：开启每周保活（防止免费库 7 天休眠）
在 GitHub 仓库 `Settings → Secrets and variables → Actions` 中添加 `SUPABASE_URL` 和 `SUPABASE_ANON_KEY` 即可自动生效。

## 使用流程
1. 管理员打开链接 → 注册工号 → 选择「我是管理员」创建小组，获得邀请码。
2. 同事注册工号 → 输入邀请码申请加入 → 管理员在「成员」页审批通过。
3. 每人首次进入选择固定班次与默认交接人；管理员可在「成员」页点击成员为其开启额外交接对象、重置密码。
4. 管理员在「我的」页填写企微群机器人 Webhook；成员可填写企微手机号以便被 @。

## 安全说明
- `web/config.js` 只放公开的 URL 与 anon key；service_role key 与企微 Webhook 只存在于 Supabase Secrets / 数据库（仅管理员可读）。
- 权限由数据库 RLS + 触发器强制：仅接收人可确认、发起人不可自确认、管理员只读不可代签、已确认交接禁止删除、已确认后再修改自动变为「待再确认」。
- `schema.sql` 可重复执行。
