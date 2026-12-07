import {
  extractSegmentsMediaFnExpr,
  parseNumFnExpr,
  renderSegmentsFnExpr,
  structuredEngagementFields,
} from "../helpers.mjs";

export default {
  id: "article-detail-page-info",
  match: {
    input: "http.json",
    host: "page-info.zhihu.com",
    method: "GET",
    pathPrefix: "/articles/v2/",
    status: [200],
  },
  vars: {
    item: {
      expr: "(input.response.json && input.response.json.id && (input.response.json.structured_content || input.response.json.excerpt)) ? [input.response.json] : []",
    },
    renderBody: { expr: renderSegmentsFnExpr },
    extractMedia: { expr: extractSegmentsMediaFnExpr },
    num: { expr: parseNumFnExpr },
  },
  each: [
    {
      from: { expr: "vars.item" },
      as: "n",
      emit: [
        {
          type: "entity",
          model: "post",
          id: { expr: "'article:' + String(n.id)" },
          fields: {
            title: { expr: "(n.header && n.header.text) || n.title || undefined" },
            body: {
              expr: "vars.renderBody(n) || undefined",
              completeness: "complete",
            },
            authorName: {
              expr: "(n.author && (n.author.fullname || n.author.name)) || undefined",
            },
            canonicalURL: {
              expr: "'https://zhuanlan.zhihu.com/p/' + String(n.id)",
            },
            media: { expr: "vars.extractMedia(n)" },
            ...structuredEngagementFields("n"),
          },
        },
        {
          type: "collectionRun",
          collection: { model: "detail", id: { expr: "'article:' + String(n.id)" } },
          runID: { expr: "input.context.sourceRecordId" },
          pageContext: {
            kind: "detail",
            subject: { model: "post", id: { expr: "'article:' + String(n.id)" } },
          },
        },
      ],
    },
  ],
};
