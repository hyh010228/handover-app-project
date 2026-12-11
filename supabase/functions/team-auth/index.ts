// 建组、凭邀请码加入、修改工号、账号软注销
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

  const body = await req.json();
  const { action, teamName, inviteCode, displayName, duty, newUsername } = body;

  // 1. 修改本人登录工号（同步更新 auth.users 邮箱与 team_members.username）
  if (action === 'update_username') {
    const next = String(newUsername || '').trim();
    if (!/^[A-Za-z0-9_.-]{2,32}$/.test(next)) {
      return json({ error: '工号仅支持字母、数字、下划线，2-32 位' }, 400);
    }
    const { data: me } = await admin
      .from('team_members').select('id, team_id, username, status').eq('user_id', user.id).maybeSingle();
    if (!me || me.status !== 'active') return json({ error: '当前账号不可修改工号' }, 403);
    if (me.username.toLowerCase() === next.toLowerCase()) return json({ ok: true, username: me.username });

    const domain = (user.email || '').split('@')[1] || 'handover.local';
    const nextEmail = `${next.toLowerCase()}@${domain}`;
    const { error: uErr } = await admin.auth.admin.updateUserById(user.id, { email: nextEmail, email_confirm: true });
    if (uErr) {
      if (/already|exists|duplicate/i.test(uErr.message)) return json({ error: '该工号已被占用，请换一个' }, 409);
      throw uErr;
    }
    const { error: mErr } = await admin.from('team_members').update({ username: next }).eq('id', me.id);
    if (mErr) {
      // 回滚邮箱
      await admin.auth.admin.updateUserById(user.id, { email: user.email, email_confirm: true });
      if (mErr.code === '23505') return json({ error: '该工号已在本小组中' }, 409);
      throw mErr;
    }
    return json({ ok: true, username: next });
  }

  // 2. 软注销当前账号：保留历史交接留痕，释放原工号供重新注册，清理他人交接指向
  if (action === 'delete_account') {
    const { data: me } = await admin
      .from('team_members').select('id, team_id, role, status').eq('user_id', user.id).maybeSingle();

    if (me && me.role === 'admin' && me.status === 'active') {
      const { count } = await admin
        .from('team_members')
        .select('id', { count: 'exact', head: true })
        .eq('team_id', me.team_id)
        .eq('status', 'active')
        .neq('user_id', user.id);
      if ((count || 0) > 0) {
        return json({ error: '你是当前管理员，请先在「成员」页将管理员权限转让给其他同事后再注销' }, 400);
      }
    }

    const archived = `del_${Date.now()}_${user.id.slice(0, 6)}`;
    // 禁用登录并释放原工号邮箱
    const { error: banErr } = await admin.auth.admin.updateUserById(user.id, {
      email: `${archived}@deleted.local`,
      email_confirm: true,
      ban_duration: '876000h',
    });
    if (banErr) throw banErr;

    if (me) {
      await admin.from('team_members')
        .update({ status: 'disabled', username: archived, default_partner_id: null, extra_partner_ids: [] })
        .eq('id', me.id);
      // 清理组内其他人指向该用户的默认交接人
      await admin.from('team_members')
        .update({ default_partner_id: null })
        .eq('team_id', me.team_id)
        .eq('default_partner_id', user.id);
    }
    return json({ ok: true });
  }

  // 3. 建组 / 加组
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
