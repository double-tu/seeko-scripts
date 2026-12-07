import { commentIpFnExpr, parseNumFnExpr, stripHtmlFnExpr } from "../helpers.mjs";

export default {
  id: "comments-child",
  match: {
    input: "http.json",
    host: "api.zhihu.com",
    method: "GET",
    pathPrefix: "/comment_v5/comment/",
    status: [200],
  },
  vars: {
    rootID: {
      expr: "(() => { const m = /^\\/comment_v5\\/comment\\/(\\d+)\\/child_comment$/.exec(input.endpoint.path); return m ? m[1] : undefined; })()",
    },
    strip: { expr: stripHtmlFnExpr },
    ipOf: { expr: commentIpFnExpr },
    num: { expr: parseNumFnExpr },
  },
  each: [
    {
      from: { expr: "vars.rootID ? [0] : []" },
      as: "g",
      emit: [
        {
          type: "collectionRun",
          collection: { model: "replies", id: { expr: "vars.rootID" } },
          runID: { expr: "vars.rootID" },
          pageContext: {
            kind: "replies",
            subject: { model: "comment", id: { expr: "vars.rootID" } },
          },
        },
      ],
      each: [
        {
          from: {
            expr: "(Array.isArray(input.response.json.data) ? input.response.json.data : []).filter(r => r && r.id && !r.is_delete && vars.strip(r.content))",
          },
          as: "r",
          emit: [
            {
              type: "entity",
              model: "comment",
              id: { expr: "String(r.id)" },
              fields: {
                title: { expr: "vars.strip(r.content).slice(0, 80)" },
                body: { expr: "vars.strip(r.content)", completeness: "complete" },
                authorName: { expr: "(r.author && r.author.name) || undefined" },
                publishedAt: {
                  expr: "typeof r.created_time === 'number' && r.created_time > 0 ? r.created_time : undefined",
                },
                "attribute.authorUserID": {
                  expr: "(r.author && r.author.id) ? String(r.author.id) : undefined",
                },
                "attribute.likes": { expr: "vars.num(r.like_count)" },
                "attribute.ipLocation": { expr: "vars.ipOf(r)" },
              },
              parent: {
                model: "comment",
                id: {
                  expr: "(r.reply_comment_id && String(r.reply_comment_id) !== '0' && String(r.reply_comment_id) !== String(r.id)) ? String(r.reply_comment_id) : vars.rootID",
                },
              },
            },
            {
              type: "memberOccurrence",
              runID: { expr: "vars.rootID" },
              member: { model: "comment", id: { expr: "String(r.id)" } },
              position: { expr: "index" },
            },
          ],
        },
      ],
    },
  ],
};
