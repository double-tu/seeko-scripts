import { kindPrefixFnExpr, parseNumFnExpr, stripHtmlFnExpr } from "../helpers.mjs";

export default {
  id: "moments-feed",
  match: {
    input: "http.json",
    host: "api.zhihu.com",
    method: "GET",
    path: "/moments_v3",
    status: [200],
  },
  vars: {
    items: {
      expr: "(() => { const findTitle = node => { if (!node || typeof node !== 'object') return ''; if (node.id === 'title_isOrigin' && typeof node.text === 'string' && node.text.trim()) return node.text.trim(); if (Array.isArray(node.children)) { for (const ch of node.children) { const t = findTitle(ch); if (t) return t; } } return ''; }; return (Array.isArray(input.response.json.data) ? input.response.json.data : []).map(card => { const b = card && card.extra && card.extra.business_ext_map; if (!b || !b.content_info) return null; const ci = b.content_info; const token = ci.content_token || ci.content_id; if (!token) return null; const title = (ci.detail && ci.detail.title) || findTitle(card) || ''; const rawBody = (ci.detail && (ci.detail.content || ci.detail.summary)) || ''; if (!title && !rawBody) return null; return { b, ci, token: String(token), title, rawBody }; }).filter(Boolean); })()",
    },
    kindPrefix: { expr: kindPrefixFnExpr },
    strip: { expr: stripHtmlFnExpr },
    num: { expr: parseNumFnExpr },
  },
  each: [
    {
      from: { expr: "vars.items" },
      as: "n",
      emit: [
        {
          type: "entity",
          model: "post",
          id: { expr: "vars.kindPrefix(n.ci.content_type) + n.token" },
          fields: {
            title: { expr: "n.title || undefined" },
            body: {
              expr: "vars.strip(n.rawBody) || undefined",
              completeness: "preview",
            },
            authorName: {
              expr: "(n.b.author && n.b.author.profile && n.b.author.profile.full_name) || undefined",
            },
            publishedAt: {
              expr: "typeof n.ci.published_at === 'number' && n.ci.published_at > 0 ? n.ci.published_at : undefined",
            },
            canonicalURL: {
              expr: "(typeof n.b.router === 'string' && /^https?:\\/\\//.test(n.b.router)) ? n.b.router : ((n.ci.content_type === 'ARTICLE' ? 'https://zhuanlan.zhihu.com/p/' : n.ci.content_type === 'PIN' ? 'https://www.zhihu.com/pin/' : 'https://www.zhihu.com/answer/') + n.token)",
            },
            media: {
              expr: "(() => { const out = [], seen = {}; const clean = u => { if (typeof u !== 'string') return undefined; const s = u.split('?')[0].split('#')[0]; return /^https?:\\/\\//.test(s) ? s : undefined; }; const av = n.b.author && n.b.author.profile && n.b.author.profile.avatar && n.b.author.profile.avatar.url; const uid = n.b.author && n.b.author.meta && (n.b.author.meta.hash_id || n.b.author.meta.url_token); const avu = clean(av); if (avu && uid) { const aid = 'avatar:' + String(uid); seen[aid] = 1; out.push({ id: aid, kind: 'image', role: 'avatar', url: avu }); } const imgs = (n.b.pic_viewer_data && Array.isArray(n.b.pic_viewer_data.images)) ? n.b.pic_viewer_data.images : []; let first = true; for (const m of imgs) { if (!m || typeof m !== 'object') continue; const u = clean(m.url); const id = String(m.original_token || m.token || (u ? u.slice(u.lastIndexOf('/') + 1) : '')).slice(0, 128); if (!u || !id || seen[id]) continue; seen[id] = 1; out.push({ id, kind: 'image', role: first ? 'cover' : 'inline', url: u }); first = false; if (out.length >= 32) break; } return out.length ? out : undefined; })()",
            },
            "attribute.likes": {
              expr: "vars.num(n.b.statistics && (n.b.statistics.up_vote_count ?? n.b.statistics.like_count))",
            },
            "attribute.collects": {
              expr: "vars.num(n.b.statistics && n.b.statistics.collect_count)",
            },
            "attribute.comments": {
              expr: "vars.num(n.b.statistics && n.b.statistics.comment_count)",
            },
            "attribute.shares": {
              expr: "vars.num(n.b.statistics && n.b.statistics.share_count)",
            },
          },
        },
        {
          type: "memberOccurrence",
          runID: { expr: "input.context.sourceRecordId" },
          member: {
            model: "post",
            id: { expr: "vars.kindPrefix(n.ci.content_type) + n.token" },
          },
          position: { expr: "index" },
        },
      ],
    },
  ],
  emit: [
    {
      type: "collectionRun",
      collection: { model: "home", id: { expr: "'moments'" } },
      runID: { expr: "input.context.sourceRecordId" },
      pageContext: { kind: "home" },
    },
  ],
};
