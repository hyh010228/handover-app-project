import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  try {
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: corsHeaders });

    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const anonKey = Deno.env.get('SUPABASE_ANON_KEY')!;
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const appBaseUrl = Deno.env.get('APP_BASE_URL') || '';

    const userClient = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: { user } } = await userClient.auth.getUser();
    if (!user) return new Response(JSON.stringify({ error: 'Invalid token' }), { status: 401, headers: corsHeaders });

    const { handoverId } = await req.json();
    if (!handoverId) return new Response(JSON.stringify({ error: 'Missing handoverId' }), { status: 400, headers: corsHeaders });

    const adminClient = createClient(supabaseUrl, serviceKey);
    const { data: ho } = await adminClient
      .from('handovers')
      .select('id, team_id, from_id, to_id, handover_date, shift_code, title, sent, status')
      .eq('id', handoverId)
      .single();

    if (!ho || ho.from_id !== user.id || !ho.sent) {
      return new Response(JSON.stringify({ error: 'Forbidden or unsent' }), { status: 403, headers: corsHeaders });
    }

    const { data: integration } = await adminClient
      .from('team_integrations')
      .select('wecom_webhook_url')
      .eq('team_id', ho.team_id)
      .single();

    if (!integration?.wecom_webhook_url) {
      return new Response(JSON.stringify({ ok: true, skipped: 'No webhook configured' }), { headers: corsHeaders });
    }

    const { data: members } = await adminClient
      .from('team_members')
      .select('user_id, display_name, wecom_mobile')
      .eq('team_id', ho.team_id)
      .in('user_id', [ho.from_id, ho.to_id]);

    const sender = members?.find((m) => m.user_id === ho.from_id);
    const receiver = members?.find((m) => m.user_id === ho.to_id);
    const actionLabel = ho.status === 'updated_pending' ? '更新了交接内容（待再确认）' : '发送了新的交接（待确认）';
    const linkLine = appBaseUrl ? `\n点击查看并确认：${appBaseUrl}` : '';

    const payload = {
      msgtype: 'text',
      text: {
        content: `【${ho.handover_date} ${ho.shift_code}班交接】\n${sender?.display_name || '同事'}${actionLabel}${ho.title ? `：${ho.title}` : ''}\n交接人：@${receiver?.display_name || '同事'}${linkLine}`,
        mentioned_mobile_list: receiver?.wecom_mobile ? [receiver.wecom_mobile] : [],
      },
    };

    const res = await fetch(integration.wecom_webhook_url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const result = await res.json();
    return new Response(JSON.stringify({ ok: true, wecom: result }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: String(err) }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});
