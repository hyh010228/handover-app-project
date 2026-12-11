// 建组（成为管理员）与凭邀请码加入小组
import { authenticate, handle, json } from '../_shared/utils.ts';

const COLORS = ['bg-emerald-600', 'bg-sky-600', 'bg-amber-600', 'bg-teal-600', 'bg-violet-600', 'bg-rose-600', 'bg-cyan-600'];

function randomCode() {
  const n = crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000;
  return 'TEAM-' + String(n).padStart(6, '0');
}

Deno.serve(handle(async (req) => {
  const auth = await authenticate(req);
  if (auth instanceof Response) return auth;
  const { user, admin } = auth;

  const { action, teamName, inviteCode, displayName, duty } = await req.json();
  // 工号以登录账号为准，防止伪造
  const username = (user.email || '').split('@')[0];
  const name = String(displayName || '').trim().slice(0, 30) || username;
  if (!username) return json({ error: '账号异常，缺少工号' }, 400);

  const { data: existing } = await admin
    .from('team_members').select('team_id, status').eq('user_id', user.id).maybeSingle();
  if (existing) return json({ error: '该账号已加入小组', status: existing.status }, 409);

  if (action === 'create_team') {
    let team = null;
    for (let i = 0; i < 5 && !team; i++) {
      const { data, error } = await admin
        .from('teams')
        .insert({ name: String(teamName || '').trim().slice(0, 40) || '我的值守小组', invite_code: randomCode() })
        .select().single();
      if (!error) team = data;
      else if (error.code !== '23505') throw error;
    }
    if (!team) throw new Error('生成邀请码失败，请重试');

    const { error: mErr } = await admin.from('team_members').insert({
      team_id: team.id, user_id: user.id, username, display_name: name,
      duty: String(duty || '').slice(0, 60) || '小组管理员',
      role: 'admin', status: 'active', avatar_color: 'bg-indigo-600',
    });
    if (mErr) {
      await admin.from('teams').delete().eq('id', team.id);
      throw mErr;
    }
    return json({ ok: true, team, status: 'active' });
  }

  if (action === 'join_team') {
    const { data: team } = await admin
      .from('teams')
      .select('id, name, invite_expires_at, require_approval')
      .eq('invite_code', String(inviteCode || '').trim().toUpperCase())
      .maybeSingle();
    if (!team) return json({ error: '邀请码无效' }, 404);
    if (team.invite_expires_at && new Date(team.invite_expires_at) < new Date()) {
      return json({ error: '邀请码已过期，请联系管理员重置' }, 400);
    }

    const status = team.require_approval ? 'pending_approval' : 'active';
    const { error: mErr } = await admin.from('team_members').insert({
      team_id: team.id, user_id: user.id, username, display_name: name,
      duty: String(duty || '').slice(0, 60) || '轮班成员',
      role: 'member', status,
      avatar_color: COLORS[Math.floor(Math.random() * COLORS.length)],
    });
    if (mErr) {
      if (mErr.code === '23505') return json({ error: '工号已在该小组中' }, 409);
      throw mErr;
    }
    return json({ ok: true, team: { id: team.id, name: team.name }, status });
  }

  return json({ error: 'Unknown action' }, 400);
}));
