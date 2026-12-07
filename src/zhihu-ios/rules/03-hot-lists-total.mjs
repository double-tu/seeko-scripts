export default {
  id: "hot-list-total",
  match: {
    input: "http.json",
    host: "api.zhihu.com",
    method: "GET",
    path: "/topstory/hot-lists/total",
    status: [200],
  },
  vars: {
    items: {
      expr: "(Array.isArray(input.response.json.data) ? input.response.json.data : []).filter(n => n && n.target && n.target.title_area && n.target.title_area.text && (n.card_id || (n.target.link && n.target.link.url)))",
    },
    qid: {
      expr: "(n => { const m = n.target && n.target.link && typeof n.target.link.url === 'string' && /\\/question\\/(\\d+)/.exec(n.target.link.url); if (m) return 'question:' + m[1]; const c = String(n.card_id || '').replace(/^Q_/, ''); return c ? 'question:' + c : ''; })",
    },
  },
  each: [
    {
      from: { expr: "vars.items.filter(n => vars.qid(n))" },
      as: "n",
      emit: [
        {
          type: "entity",
          model: "post",
          id: { expr: "vars.qid(n)" },
          fields: {
            title: { expr: "n.target.title_area.text" },
            body: {
              expr: "(n.target.excerpt_area && n.target.excerpt_area.text) || undefined",
              completeness: "preview",
            },
            canonicalURL: {
              expr: "(n.target.link && typeof n.target.link.url === 'string' && n.target.link.url.startsWith('http')) ? n.target.link.url : undefined",
            },
            media: {
              expr: "(() => { const u = n.target.image_area && n.target.image_area.url; if (typeof u !== 'string') return undefined; const clean = u.split('?')[0].split('#')[0]; if (!/^https?:\\/\\//.test(clean)) return undefined; const id = clean.slice(clean.lastIndexOf('/') + 1).slice(0, 128); return id ? [{ id, kind: 'image', role: 'cover', url: clean }] : undefined; })()",
            },
            "attribute.comments": {
              expr: "typeof (n.feed_specific && n.feed_specific.answer_count) === 'number' ? Math.round(n.feed_specific.answer_count) : undefined",
            },
          },
        },
        {
          type: "memberOccurrence",
          runID: { expr: "input.context.sourceRecordId" },
          member: { model: "post", id: { expr: "vars.qid(n)" } },
          position: { expr: "index" },
        },
      ],
    },
  ],
  emit: [
    {
      type: "collectionRun",
      collection: { model: "hot", id: { expr: "'total'" } },
      runID: { expr: "input.context.sourceRecordId" },
      pageContext: { kind: "home" },
    },
  ],
};
