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

    const userClient = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: { user } } = await userClient.auth.getUser();
    if (!user) return new Response(JSON.stringify({ error: 'Invalid token' }), { status: 401, headers: corsHeaders });

    const { action, teamName, inviteCode, username, displayName, duty } = await req.json();
    const adminClient = createClient(supabaseUrl, serviceKey);

    if (action === 'create_team') {
      const code = 'TEAM-' + Math.floor(1000 + Math.random() * 9000);
      const { data: team, error: tErr } = await adminClient
        .from('teams')
        .insert({ name: teamName || '我的值守小组', invite_code: code })
        .select()
        .single();
      if (tErr) throw tErr;

      const { error: mErr } = await adminClient.from('team_members').insert({
        team_id: team.id,
        user_id: user.id,
        username,
        display_name: displayName || username,
        duty: duty || '小组管理员',
        role: 'admin',
        status: 'active',
        avatar_color: 'bg-indigo-600',
      });
      if (mErr) throw mErr;

      return new Response(JSON.stringify({ ok: true, team, status: 'active' }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    if (action === 'join_team') {
      const { data: team } = await adminClient
        .from('teams')
        .select('id, name, invite_expires_at, require_approval')
        .eq('invite_code', (inviteCode || '').trim().toUpperCase())
        .single();

      if (!team) {
        return new Response(JSON.stringify({ error: '邀请码无效' }), { status: 404, headers: corsHeaders });
      }
      if (team.invite_expires_at && new Date(team.invite_expires_at) < new Date()) {
        return new Response(JSON.stringify({ error: '邀请码已过期，请联系管理员重置' }), { status: 400, headers: corsHeaders });
      }

      const memberStatus = team.require_approval ? 'pending_approval' : 'active';
      const colors = ['bg-emerald-600', 'bg-sky-600', 'bg-amber-600', 'bg-teal-600', 'bg-violet-600'];
      const color = colors[Math.floor(Math.random() * colors.length)];

      const { error: mErr } = await adminClient.from('team_members').insert({
        team_id: team.id,
        user_id: user.id,
        username,
        display_name: displayName || username,
        duty: duty || '轮班成员',
        role: 'member',
        status: memberStatus,
        avatar_color: color,
      });
      if (mErr) throw mErr;

      return new Response(JSON.stringify({ ok: true, team, status: memberStatus }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    return new Response(JSON.stringify({ error: 'Unknown action' }), { status: 400, headers: corsHeaders });
  } catch (err) {
    return new Response(JSON.stringify({ error: String(err) }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});
