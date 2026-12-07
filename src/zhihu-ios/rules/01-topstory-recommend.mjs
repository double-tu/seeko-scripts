import { kindPrefixFnExpr, parseNumFnExpr } from "../helpers.mjs";

export default {
  id: "topstory-recommend",
  match: {
    input: "http.json",
    host: "api.zhihu.com",
    method: "GET",
    path: "/topstory/recommend",
    status: [200],
  },
  vars: {
    items: {
      expr: "(Array.isArray(input.response.json.dataV1) ? input.response.json.dataV1 : []).map(x => x && x.unify_content).filter(n => n && n.content_info && (n.content_info.content_token || n.content_info.content_id) && n.content_info.detail && (n.content_info.detail.title || n.content_info.detail.summary))",
    },
    kindPrefix: { expr: kindPrefixFnExpr },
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
          id: {
            expr: "vars.kindPrefix(n.content_info.content_type) + String(n.content_info.content_token || n.content_info.content_id)",
          },
          fields: {
            title: { expr: "n.content_info.detail.title || undefined" },
            body: {
              expr: "n.content_info.detail.summary || undefined",
              completeness: "preview",
            },
            authorName: {
              expr: "(n.author && n.author.profile && n.author.profile.full_name) || undefined",
            },
            publishedAt: {
              expr: "typeof n.content_info.published_at === 'number' && n.content_info.published_at > 0 ? n.content_info.published_at : undefined",
            },
            canonicalURL: {
              expr: "(n.content_info.content_type === 'ARTICLE' ? 'https://zhuanlan.zhihu.com/p/' : n.content_info.content_type === 'PIN' ? 'https://www.zhihu.com/pin/' : 'https://www.zhihu.com/answer/') + String(n.content_info.content_token || n.content_info.content_id)",
            },
            media: {
              expr: "(() => { const url = n.author && n.author.profile && n.author.profile.avatar && n.author.profile.avatar.url; const uid = n.author && n.author.meta && (n.author.meta.hash_id || n.author.meta.url_token); if (typeof url !== 'string' || !uid) return undefined; const clean = url.split('?')[0].split('#')[0]; if (!/^https?:\\/\\//.test(clean)) return undefined; return [{ id: 'avatar:' + String(uid), kind: 'image', role: 'avatar', url: clean }]; })()",
            },
            "attribute.likes": {
              expr: "vars.num(n.statistics && (n.statistics.up_vote_count ?? n.statistics.like_count))",
            },
            "attribute.collects": {
              expr: "vars.num(n.statistics && n.statistics.collect_count)",
            },
            "attribute.comments": {
              expr: "vars.num(n.statistics && n.statistics.comment_count)",
            },
            "attribute.shares": {
              expr: "vars.num(n.statistics && n.statistics.share_count)",
            },
          },
        },
        {
          type: "memberOccurrence",
          runID: { expr: "input.context.sourceRecordId" },
          member: {
            model: "post",
            id: {
              expr: "vars.kindPrefix(n.content_info.content_type) + String(n.content_info.content_token || n.content_info.content_id)",
            },
          },
          position: { expr: "index" },
        },
      ],
    },
  ],
  emit: [
    {
      type: "collectionRun",
      collection: { model: "home", id: { expr: "'recommend'" } },
      runID: { expr: "input.context.sourceRecordId" },
      pageContext: { kind: "home" },
    },
  ],
};
