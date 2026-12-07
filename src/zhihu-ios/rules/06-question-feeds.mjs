import { parseNumFnExpr, stripHtmlFnExpr } from "../helpers.mjs";

export default {
  id: "question-feeds",
  match: {
    input: "http.json",
    host: "api.zhihu.com",
    method: "GET",
    pathPrefix: "/questions/",
    status: [200],
  },
  vars: {
    answers: {
      expr: "(/^\\/questions\\/(\\d+)\\/feeds$/.test(input.endpoint.path) && Array.isArray(input.response.json.data)) ? input.response.json.data.map(x => x && x.target).filter(n => n && n.type === 'answer' && n.id && (n.excerpt || n.content)) : []",
    },
    strip: { expr: stripHtmlFnExpr },
    num: { expr: parseNumFnExpr },
  },
  each: [
    {
      from: { expr: "vars.answers" },
      as: "n",
      emit: [
        {
          type: "entity",
          model: "post",
          id: { expr: "'answer:' + String(n.id)" },
          fields: {
            title: { expr: "(n.question && n.question.title) || undefined" },
            body: {
              expr: "vars.strip(n.content || n.excerpt) || undefined",
              completeness: "preview",
            },
            authorName: { expr: "(n.author && n.author.name) || undefined" },
            publishedAt: {
              expr: "typeof n.created_time === 'number' && n.created_time > 0 ? n.created_time : undefined",
            },
            canonicalURL: {
              expr: "(n.question && n.question.id ? 'https://www.zhihu.com/question/' + String(n.question.id) + '/answer/' : 'https://www.zhihu.com/answer/') + String(n.id)",
            },
            "attribute.likes": { expr: "vars.num(n.voteup_count)" },
            "attribute.collects": { expr: "vars.num(n.favlists_count)" },
            "attribute.comments": { expr: "vars.num(n.comment_count)" },
            "attribute.ipLocation": {
              expr: "typeof n.ip_info === 'string' && n.ip_info.trim() ? n.ip_info.replace(/^发布于\\s*/, '').trim().slice(0, 64) : undefined",
            },
          },
        },
      ],
    },
  ],
};
