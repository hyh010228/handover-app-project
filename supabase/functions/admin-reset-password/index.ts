// 管理员重置本组成员密码
import { authenticate, handle, json } from '../_shared/utils.ts';

Deno.serve(handle(async (req) => {
  const auth = await authenticate(req);
  if (auth instanceof Response) return auth;
  const { user, admin } = auth;

  const { teamId, targetUserId, newPassword } = await req.json();
  if (!teamId || !targetUserId || typeof newPassword !== 'string' || newPassword.length < 6) {
    return json({ error: '参数错误（新密码至少 6 位）' }, 400);
  }

  const { data: caller } = await admin
    .from('team_members').select('role, status')
    .eq('team_id', teamId).eq('user_id', user.id).maybeSingle();
  if (!caller || caller.role !== 'admin' || caller.status !== 'active') {
    return json({ error: '需要管理员权限' }, 403);
  }

  // 被重置的成员必须属于同一小组，防止跨组重置
  const { data: target } = await admin
    .from('team_members').select('user_id')
    .eq('team_id', teamId).eq('user_id', targetUserId).maybeSingle();
  if (!target) return json({ error: '该成员不在本小组' }, 403);

  const { error } = await admin.auth.admin.updateUserById(targetUserId, { password: newPassword });
  if (error) throw error;
  return json({ ok: true });
}));
