// 企业微信群机器人推送（带 @提醒）
// Webhook 来源优先级：小组后台配置 (team_integrations) > Supabase Secret WECOM_WEBHOOK_URL
import { authenticate, handle, json } from '../_shared/utils.ts';

async function push(webhook: string, content: string, mobiles: string[] = []) {
  const res = await fetch(webhook, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ msgtype: 'text', text: { content, mentioned_mobile_list: mobiles } }),
  });
  const result = await res.json().catch(() => ({}));
  return { ok: res.ok && result.errcode === 0, result };
}

Deno.serve(handle(async (req) => {
  const auth = await authenticate(req);
  if (auth instanceof Response) return auth;
  const { user, admin } = auth;
  const appBaseUrl = Deno.env.get('APP_BASE_URL') || '';
  const fallbackWebhook = Deno.env.get('WECOM_WEBHOOK_URL') || '';

  const { handoverId, test, teamId } = await req.json();

  const getWebhook = async (tid: string) => {
    const { data } = await admin
      .from('team_integrations').select('wecom_webhook_url').eq('team_id', tid).maybeSingle();
    return data?.wecom_webhook_url || fallbackWebhook;
  };

  // 管理员测试推送
  if (test) {
    const { data: caller } = await admin
      .from('team_members').select('role, status, display_name')
      .eq('team_id', teamId).eq('user_id', user.id).maybeSingle();
    if (!caller || caller.role !== 'admin' || caller.status !== 'active') {
      return json({ error: '需要管理员权限' }, 403);
    }
    const webhook = await getWebhook(teamId);
    if (!webhook) return json({ ok: false, skipped: '未配置企微 Webhook' });
    const r = await push(webhook, `【班次交接】${caller.display_name} 发送了一条测试提醒`);
    return json({ ok: r.ok, wecom: r.result });
  }

  if (!handoverId) return json({ error: 'Missing handoverId' }, 400);

  const { data: ho } = await admin
    .from('handovers')
    .select('id, team_id, from_id, to_id, handover_date, shift_code, title, sent, status')
    .eq('id', handoverId).maybeSingle();
  if (!ho || ho.from_id !== user.id || !ho.sent) {
    return json({ error: 'Forbidden or unsent' }, 403);
  }

  const webhook = await getWebhook(ho.team_id);
  if (!webhook) return json({ ok: false, skipped: '未配置企微 Webhook' });

  const { data: members } = await admin
    .from('team_members').select('user_id, display_name, wecom_mobile')
    .eq('team_id', ho.team_id).in('user_id', [ho.from_id, ho.to_id]);
  const sender = members?.find((m) => m.user_id === ho.from_id);
  const receiver = members?.find((m) => m.user_id === ho.to_id);
  const actionLabel = ho.status === 'updated_pending' ? '更新了交接内容（待再确认）' : '发送了新的交接（待确认）';
  const linkLine = appBaseUrl ? `\n点击查看并确认：${appBaseUrl}` : '';

  const r = await push(
    webhook,
    `【${ho.handover_date} ${ho.shift_code}班交接】\n${sender?.display_name || '同事'}${actionLabel}${ho.title ? `：${ho.title}` : ''}\n交接人：@${receiver?.display_name || '同事'}${linkLine}`,
    receiver?.wecom_mobile ? [receiver.wecom_mobile] : [],
  );
  return json({ ok: r.ok, wecom: r.result });
}));
