import {
  extractSegmentsMediaFnExpr,
  parseNumFnExpr,
  renderSegmentsFnExpr,
  structuredEngagementFields,
} from "../helpers.mjs";

export default {
  id: "next-render-answers",
  match: {
    input: "http.json",
    host: "api.zhihu.com",
    method: "GET",
    path: "/next-render",
    status: [200],
  },
  vars: {
    items: {
      expr: "(Array.isArray(input.response.json.data) ? input.response.json.data : []).filter(n => n && (n.type === 'answer' || n.type === 'article') && n.id && String(n.id) !== '0' && (n.structured_content || n.excerpt))",
    },
    renderBody: { expr: renderSegmentsFnExpr },
    extractMedia: { expr: extractSegmentsMediaFnExpr },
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
            expr: "(n.type === 'article' ? 'article:' : 'answer:') + String(n.id)",
          },
          fields: {
            title: {
              expr: "(n.question && n.question.title) || (n.header && n.header.text) || n.title || undefined",
            },
            body: {
              expr: "vars.renderBody(n) || undefined",
              completeness: "complete",
            },
            authorName: {
              expr: "(n.author && (n.author.fullname || n.author.name)) || undefined",
            },
            canonicalURL: {
              expr: "n.type === 'article' ? ('https://zhuanlan.zhihu.com/p/' + String(n.id)) : ((n.question && n.question.id ? 'https://www.zhihu.com/question/' + String(n.question.id) + '/answer/' : 'https://www.zhihu.com/answer/') + String(n.id))",
            },
            media: { expr: "vars.extractMedia(n)" },
            ...structuredEngagementFields("n"),
          },
        },
      ],
    },
  ],
};
