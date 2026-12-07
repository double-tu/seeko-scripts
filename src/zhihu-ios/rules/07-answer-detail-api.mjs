import {
  extractSegmentsMediaFnExpr,
  parseNumFnExpr,
  renderSegmentsFnExpr,
  structuredEngagementFields,
} from "../helpers.mjs";

export default {
  id: "answer-detail-api",
  match: {
    input: "http.json",
    host: "api.zhihu.com",
    method: "GET",
    pathPrefix: "/answers/v2/",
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
          id: { expr: "'answer:' + String(n.id)" },
          fields: {
            title: { expr: "(n.question && n.question.title) || undefined" },
            body: {
              expr: "vars.renderBody(n) || undefined",
              completeness: "complete",
            },
            authorName: {
              expr: "(n.author && (n.author.fullname || n.author.name)) || undefined",
            },
            canonicalURL: {
              expr: "(n.question && n.question.id ? 'https://www.zhihu.com/question/' + String(n.question.id) + '/answer/' : 'https://www.zhihu.com/answer/') + String(n.id)",
            },
            media: { expr: "vars.extractMedia(n)" },
            ...structuredEngagementFields("n"),
          },
        },
        {
          type: "collectionRun",
          collection: { model: "detail", id: { expr: "'answer:' + String(n.id)" } },
          runID: { expr: "input.context.sourceRecordId" },
          pageContext: {
            kind: "detail",
            subject: { model: "post", id: { expr: "'answer:' + String(n.id)" } },
          },
        },
      ],
    },
  ],
};
