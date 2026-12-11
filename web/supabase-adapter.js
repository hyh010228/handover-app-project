// Supabase 生产环境适配层：工号登录、Realtime 实时同步、私有图片签名上传、企微 Webhook 触发
export function createSupabaseService(url, anonKey, domain = 'handover.local') {
  const sb = window.supabase.createClient(url, anonKey, {
    auth: { persistSession: true, autoRefreshToken: true }
  });

  const toEmail = (username) => `${username.trim().toLowerCase()}@${domain}`;

  return {
    client: sb,

    async signInWithUsername(username, password) {
      return sb.auth.signInWithPassword({ email: toEmail(username), password });
    },

    async signUpWithUsername(username, password) {
      return sb.auth.signUp({ email: toEmail(username), password });
    },

    async createOrJoinTeam(payload) {
      return sb.functions.invoke('team-auth', { body: payload });
    },

    async fetchWorkspace(userId) {
      const { data: myMember, error } = await sb
        .from('team_members')
        .select('*')
        .eq('user_id', userId)
        .single();
      if (error || !myMember) return { myMember: null, members: [], handovers: [] };

      const [{ data: team }, { data: members }, { data: handovers }] = await Promise.all([
        sb.from('teams').select('*').eq('id', myMember.team_id).single(),
        sb.from('team_members').select('*').eq('team_id', myMember.team_id).order('created_at'),
        sb.from('handovers')
          .select('*, handover_items(*)')
          .eq('team_id', myMember.team_id)
          .order('handover_date', { ascending: false })
      ]);

      return { team, myMember, members: members || [], handovers: handovers || [] };
    },

    async uploadAttachment(teamId, handoverId, file) {
      const ext = (file.name.split('.').pop() || 'jpg').toLowerCase();
      const path = `${teamId}/${handoverId}/${crypto.randomUUID()}.${ext}`;
      const { error } = await sb.storage.from('handover-attachments').upload(path, file, { upsert: false });
      if (error) throw error;
      return path;
    },

    async getSignedImageUrl(storagePath) {
      const { data, error } = await sb.storage
        .from('handover-attachments')
        .createSignedUrl(storagePath, 3600);
      if (error) throw error;
      return data.signedUrl;
    },

    async triggerWecomNotify(handoverId) {
      return sb.functions.invoke('wecom-notify', { body: { handoverId } });
    },

    async adminResetPassword(teamId, targetUserId, newPassword) {
      return sb.functions.invoke('admin-reset-password', {
        body: { teamId, targetUserId, newPassword }
      });
    },

    subscribeRealtime(teamId, onChange) {
      return sb
        .channel(`team-handovers-${teamId}`)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'handovers', filter: `team_id=eq.${teamId}` }, onChange)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'handover_items' }, onChange)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'team_members', filter: `team_id=eq.${teamId}` }, onChange)
        .subscribe();
    }
  };
}
