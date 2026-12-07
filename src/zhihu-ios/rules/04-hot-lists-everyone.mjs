export default {
  id: "hot-list-everyone",
  match: {
    input: "http.json",
    host: "api.zhihu.com",
    method: "GET",
    path: "/v2/topstory/hot-lists/everyone-seeing",
    status: [200],
  },
  vars: {
    items: {
      expr: "(Array.isArray(input.response.json.data && input.response.json.data.data) ? input.response.json.data.data : []).filter(n => n && n.target && n.target.title_area && n.target.title_area.text && (n.card_id || (n.target.link && n.target.link.url)))",
    },
    entityID: {
      expr: "(n => { const u = (n.target && n.target.link && typeof n.target.link.url === 'string') ? n.target.link.url : ''; const ma = /\\/answer\\/(\\d+)/.exec(u); if (ma) return 'answer:' + ma[1]; const mp = /\\/p\\/(\\d+)/.exec(u); if (mp) return 'article:' + mp[1]; const mq = /\\/question\\/(\\d+)/.exec(u); if (mq) return 'question:' + mq[1]; const cid = String(n.card_id || ''); if (cid.startsWith('A_')) return 'answer:' + cid.slice(2); if (cid.startsWith('P_')) return 'article:' + cid.slice(2); if (cid.startsWith('Q_')) return 'question:' + cid.slice(2); return ''; })",
    },
  },
  each: [
    {
      from: { expr: "vars.items.filter(n => vars.entityID(n))" },
      as: "n",
      emit: [
        {
          type: "entity",
          model: "post",
          id: { expr: "vars.entityID(n)" },
          fields: {
            title: { expr: "n.target.title_area.text" },
            body: {
              expr: "(n.target.excerpt_area && n.target.excerpt_area.text) || undefined",
              completeness: "preview",
            },
            authorName: {
              expr: "(n.target.author_area && n.target.author_area.name) || undefined",
            },
            canonicalURL: {
              expr: "(n.target.link && typeof n.target.link.url === 'string' && n.target.link.url.startsWith('http')) ? n.target.link.url : undefined",
            },
            media: {
              expr: "(() => { const out = [], seen = {}; const clean = u => { if (typeof u !== 'string') return undefined; const s = u.split('?')[0].split('#')[0]; return /^https?:\\/\\//.test(s) ? s : undefined; }; const av = n.target.author_area && n.target.author_area.avatar_url; const uid = n.target.author_area && (n.target.author_area.id || n.target.author_area.url_token); const avu = clean(av); if (avu && uid) { const aid = 'avatar:' + String(uid); seen[aid] = 1; out.push({ id: aid, kind: 'image', role: 'avatar', url: avu }); } const urls = (n.target.image_area && Array.isArray(n.target.image_area.urls)) ? n.target.image_area.urls : (n.target.image_area && n.target.image_area.url ? [n.target.image_area.url] : []); let first = true; for (const raw of urls) { const u = clean(raw); const id = u ? u.slice(u.lastIndexOf('/') + 1).slice(0, 128) : ''; if (!u || !id || seen[id]) continue; seen[id] = 1; out.push({ id, kind: 'image', role: first ? 'cover' : 'inline', url: u }); first = false; if (out.length >= 16) break; } return out.length ? out : undefined; })()",
            },
          },
        },
        {
          type: "memberOccurrence",
          runID: { expr: "input.context.sourceRecordId" },
          member: { model: "post", id: { expr: "vars.entityID(n)" } },
          position: { expr: "index" },
        },
      ],
    },
  ],
  emit: [
    {
      type: "collectionRun",
      collection: { model: "hot", id: { expr: "'everyone-seeing'" } },
      runID: { expr: "input.context.sourceRecordId" },
      pageContext: { kind: "home" },
    },
  ],
};
