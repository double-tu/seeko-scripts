import { stripHtmlFnExpr } from "../helpers.mjs";

export default {
  id: "question-detail",
  match: {
    input: "http.json",
    host: "api.zhihu.com",
    method: "GET",
    pathPrefix: "/questions/",
    status: [200],
  },
  vars: {
    items: {
      expr: "(/^\\/questions\\/(\\d+)$/.test(input.endpoint.path) && input.response.json && input.response.json.id && input.response.json.title) ? [input.response.json] : []",
    },
    strip: { expr: stripHtmlFnExpr },
  },
  each: [
    {
      from: { expr: "vars.items" },
      as: "n",
      emit: [
        {
          type: "entity",
          model: "post",
          id: { expr: "'question:' + String(n.id)" },
          fields: {
            title: { expr: "n.title" },
            body: {
              expr: "vars.strip(n.detail || n.excerpt || n.except) || undefined",
              completeness: "complete",
            },
            authorName: { expr: "(n.author && n.author.name) || undefined" },
            publishedAt: {
              expr: "typeof n.created === 'number' && n.created > 0 ? n.created : undefined",
            },
            canonicalURL: {
              expr: "'https://www.zhihu.com/question/' + String(n.id)",
            },
            "attribute.comments": {
              expr: "typeof n.answer_count === 'number' && n.answer_count >= 0 ? Math.round(n.answer_count) : undefined",
            },
            "attribute.collects": {
              expr: "typeof n.follower_count === 'number' && n.follower_count >= 0 ? Math.round(n.follower_count) : undefined",
            },
          },
        },
      ],
    },
  ],
};
