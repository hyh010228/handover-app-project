// Supabase 生产环境适配层：工号登录、数据读写、Realtime、私有图片、企微推送
// 以普通 <script> 加载，挂载到 window.createSupabaseService
(function () {
  function createSupabaseService(url, anonKey, domain) {
    domain = domain || 'handover.local';
    const sb = window.supabase.createClient(url, anonKey, {
      auth: { persistSession: true, autoRefreshToken: true }
    });
    const BUCKET = 'handover-attachments';
    const toEmail = (username) => `${String(username).trim().toLowerCase()}@${domain}`;
    const normalizePin = (p) => {
      const s = String(p || '').trim();
      return /^\d{4}$/.test(s) ? `pin_${s}_ho` : s;
    };
    const must = ({ data, error }) => { if (error) throw error; return data; };

    // 调用 Edge Function，并把服务端返回的中文错误透出
    async function invoke(name, body) {
      const { data, error } = await sb.functions.invoke(name, { body });
      if (error) {
        let msg = error.message;
        try { const j = await error.context.json(); if (j && j.error) msg = j.error; } catch (e) {}
        throw new Error(msg);
      }
      return data;
    }

    const mapMember = (m) => ({
      id: m.user_id,
      rowId: m.id,
      teamId: m.team_id,
      username: m.username,
      name: m.display_name,
      role: m.role,
      status: m.status,
      duty: m.duty || '',
      shift: m.default_shift,
      partnerId: m.default_partner_id,
      extraPartnerIds: m.extra_partner_ids || [],
      color: m.avatar_color || 'bg-slate-500',
      avatarUrl: m.avatar_url || '',
      wecomMobile: m.wecom_mobile || ''
    });

    const mapHandover = (h) => ({
      id: h.id,
      fromId: h.from_id,
      toId: h.to_id,
      date: h.handover_date,
      shift: h.shift_code,
      title: h.title || '',
      sent: h.sent,
      status: h.status,
      confirmedAt: h.confirmed_at,
      updatedAt: h.updated_at,
      items: (h.handover_items || [])
        .slice()
        .sort((a, b) => a.sort_order - b.sort_order)
        .map(it => ({
          id: it.id,
          type: it.item_type,
          text: it.content || '',
          done: it.is_completed,
          path: it.storage_path || null,
          img: null
        }))
    });

    return {
      client: sb,

      async getUser() {
        const { data } = await sb.auth.getSession();
        return data.session ? data.session.user : null;
      },

      onAuthChange(cb) {
        return sb.auth.onAuthStateChange((event, session) => cb(event, session));
      },

      async signIn(username, password) {
        must(await sb.auth.signInWithPassword({ email: toEmail(username), password: normalizePin(password) }));
      },

      async signUp(username, password) {
        const data = must(await sb.auth.signUp({ email: toEmail(username), password: normalizePin(password) }));
        if (!data.session) {
          throw new Error('注册成功但未自动登录：请在 Supabase 关闭 Confirm email 后重试登录');
        }
      },

      async signOut() {
        await sb.auth.signOut();
      },

      async updateMyPin(newPin) {
        must(await sb.auth.updateUser({ password: normalizePin(newPin) }));
      },

      createTeam(teamName, displayName, duty) {
        return invoke('team-auth', { action: 'create_team', teamName, displayName, duty });
      },

      joinTeam(inviteCode, displayName, duty) {
        return invoke('team-auth', { action: 'join_team', inviteCode, displayName, duty });
      },

      updateUsername(newUsername) {
        return invoke('team-auth', { action: 'update_username', newUsername });
      },

      deleteMyAccount() {
        return invoke('team-auth', { action: 'delete_account' });
      },

      async updateTeamName(teamId, name) {
        must(await sb.from('teams').update({ name }).eq('id', teamId));
      },

      // 返回 { myMember, team, members, handovers, webhook }；未入组时 myMember 为 null
      async fetchWorkspace(userId) {
        const myRow = must(await sb.from('team_members').select('*').eq('user_id', userId).maybeSingle());
        if (!myRow) return { myMember: null, team: null, members: [], handovers: [] };
        const myMember = mapMember(myRow);
        if (myMember.status !== 'active') return { myMember, team: null, members: [myMember], handovers: [] };

        const isAdmin = myMember.role === 'admin';
        const [team, members, handovers, integ] = await Promise.all([
          sb.from('teams').select('*').eq('id', myRow.team_id).single().then(must),
          sb.from('team_members').select('*').eq('team_id', myRow.team_id).order('created_at').then(must),
          sb.from('handovers').select('*, handover_items(*)').eq('team_id', myRow.team_id)
            .order('handover_date', { ascending: false }).limit(500).then(must),
          isAdmin
            ? sb.from('team_integrations').select('wecom_webhook_url').eq('team_id', myRow.team_id).maybeSingle().then(must)
            : Promise.resolve(null)
        ]);

        return {
          myMember,
          team: {
            id: team.id,
            name: team.name,
            inviteCode: team.invite_code,
            requireApproval: team.require_approval,
            wecomWebhookUrl: integ ? integ.wecom_webhook_url || '' : ''
          },
          members: members.map(mapMember),
          handovers: handovers.map(mapHandover)
        };
      },

      // 批量签发图片临时链接
      async signImages(handovers) {
        const paths = [];
        handovers.forEach(h => h.items.forEach(it => { if (it.path) paths.push(it.path); }));
        if (!paths.length) return;
        const { data, error } = await sb.storage.from(BUCKET).createSignedUrls(paths, 3600);
        if (error || !data) return;
        const map = {};
        data.forEach(d => { if (d.signedUrl) map[d.path] = d.signedUrl; });
        handovers.forEach(h => h.items.forEach(it => { if (it.path) it.img = map[it.path] || null; }));
      },

      async updateMyProfile(rowId, patch) {
        const row = {};
        if ('shift' in patch) row.default_shift = patch.shift;
        if ('partnerId' in patch) row.default_partner_id = patch.partnerId;
        if ('duty' in patch) row.duty = patch.duty;
        if ('name' in patch) row.display_name = patch.name;
        if ('wecomMobile' in patch) row.wecom_mobile = patch.wecomMobile || null;
        if ('extraPartnerIds' in patch) row.extra_partner_ids = patch.extraPartnerIds || [];
        if ('avatarUrl' in patch) row.avatar_url = patch.avatarUrl || null;
        must(await sb.from('team_members').update(row).eq('id', rowId));
      },

      async uploadAvatar(userId, blob) {
        const path = `${userId}/avatar.jpg`;
        must(await sb.storage.from('avatars').upload(path, blob, { upsert: true, contentType: 'image/jpeg' }));
        const { data } = sb.storage.from('avatars').getPublicUrl(path);
        return `${data.publicUrl}?t=${Date.now()}`;
      },

      async adminUpdateMember(rowId, patch) {
        const row = {};
        if ('status' in patch) row.status = patch.status;
        if ('extraPartnerIds' in patch) row.extra_partner_ids = patch.extraPartnerIds;
        if ('duty' in patch) row.duty = patch.duty;
        must(await sb.from('team_members').update(row).eq('id', rowId));
      },

      async saveWebhook(teamId, webhookUrl) {
        must(await sb.from('team_integrations')
          .upsert({ team_id: teamId, wecom_webhook_url: webhookUrl || null }));
      },

      /**
       * 保存交接草稿（新建或更新）。blocks: [{id?, type, text, done, path?, file?}]
       * 新图片带 file 字段，会先上传到私有桶。返回 handoverId。
       */
      async saveHandover({ teamId, handoverId, fromId, toId, date, shift, title, prevTitle, blocks, existingItems }) {
        existingItems = existingItems || [];
        let id = handoverId;
        if (!id) {
          const row = must(await sb.from('handovers').insert({
            team_id: teamId, from_id: fromId, to_id: toId,
            handover_date: date, shift_code: shift || 'A', title: title || ''
          }).select('id').single());
          id = row.id;
        } else if ((title || '') !== (prevTitle || '')) {
          must(await sb.from('handovers').update({ title: title || '' }).eq('id', id));
        }

        // 上传新图片
        for (const b of blocks) {
          if (b.type === 'image' && b.file) {
            const ext = ((b.file.name || '').split('.').pop() || 'jpg').toLowerCase().replace(/[^a-z0-9]/g, '') || 'jpg';
            const path = `${teamId}/${id}/${crypto.randomUUID()}.${ext}`;
            must(await sb.storage.from(BUCKET).upload(path, b.file, { upsert: false, contentType: b.file.type || 'image/jpeg' }));
            b.path = path;
          }
        }

        const keepIds = new Set(blocks.filter(b => b.persisted).map(b => b.id));
        const toDelete = existingItems.map(x => x.id).filter(x => !keepIds.has(x));
        if (toDelete.length) must(await sb.from('handover_items').delete().in('id', toDelete));

        const rows = blocks.map((b, idx) => {
          const r = {
            handover_id: id,
            item_type: b.type,
            content: b.text || '',
            storage_path: b.path || null,
            is_completed: !!b.done,
            sort_order: idx,
            updated_by: fromId
          };
          if (b.persisted) r.id = b.id;
          return r;
        });
        // 只提交真正改动过的内容块，避免无改动保存也触发「待再确认」
        const orig = {};
        existingItems.forEach((x, idx) => { orig[x.id] = { ...x, idx }; });
        const updates = rows.filter(r => {
          if (!r.id) return false;
          const o = orig[r.id];
          return !o || o.type !== r.item_type || (o.text || '') !== r.content || !!o.done !== r.is_completed
            || (o.path || null) !== r.storage_path || o.idx !== r.sort_order;
        });
        const inserts = rows.filter(r => !r.id);
        if (updates.length) must(await sb.from('handover_items').upsert(updates));
        if (inserts.length) must(await sb.from('handover_items').insert(inserts));
        return id;
      },

      async sendHandover(handoverId, prevStatus) {
        const status = (prevStatus === 'confirmed' || prevStatus === 'updated_pending') ? 'updated_pending' : 'pending';
        must(await sb.from('handovers').update({ sent: true, status }).eq('id', handoverId));
        return status;
      },

      async confirmHandover(handoverId) {
        const row = must(await sb.from('handovers').update({ status: 'confirmed' })
          .eq('id', handoverId).select('confirmed_at').single());
        return row.confirmed_at;
      },

      async toggleTodo(itemId, done) {
        must(await sb.from('handover_items').update({ is_completed: done }).eq('id', itemId));
      },

      notifyHandover(handoverId) {
        return invoke('wecom-notify', { handoverId });
      },

      testWecom(teamId) {
        return invoke('wecom-notify', { test: true, teamId });
      },

      adminResetPassword(teamId, targetUserId, newPassword) {
        return invoke('admin-reset-password', { teamId, targetUserId, newPassword: normalizePin(newPassword) });
      },

      async transferAdmin(teamId, targetUserId) {
        must(await sb.rpc('transfer_team_admin', { p_team_id: teamId, p_target_user_id: targetUserId }));
      },

      subscribeRealtime(teamId, onChange) {
        const ch = sb
          .channel(`team-${teamId}`)
          .on('postgres_changes', { event: '*', schema: 'public', table: 'handovers', filter: `team_id=eq.${teamId}` }, onChange)
          .on('postgres_changes', { event: '*', schema: 'public', table: 'handover_items' }, onChange)
          .on('postgres_changes', { event: '*', schema: 'public', table: 'team_members', filter: `team_id=eq.${teamId}` }, onChange)
          .on('postgres_changes', { event: '*', schema: 'public', table: 'teams', filter: `id=eq.${teamId}` }, onChange)
          .subscribe();
        return () => sb.removeChannel(ch);
      }
    };
  }

  window.createSupabaseService = createSupabaseService;
})();
