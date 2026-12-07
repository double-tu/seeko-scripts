import { commentIpFnExpr, parseNumFnExpr, stripHtmlFnExpr } from "../helpers.mjs";

export default {
  id: "comments-root",
  match: {
    input: "http.json",
    host: "api.zhihu.com",
    method: "GET",
    pathPrefix: "/comment_v5/",
    status: [200],
  },
  vars: {
    parentPostID: {
      expr: "(() => { const m = /^\\/comment_v5\\/(answers|articles)\\/(\\d+)\\/root_comment$/.exec(input.endpoint.path); return m ? ((m[1] === 'articles' ? 'article:' : 'answer:') + m[2]) : undefined; })()",
    },
    strip: { expr: stripHtmlFnExpr },
    ipOf: { expr: commentIpFnExpr },
    num: { expr: parseNumFnExpr },
  },
  each: [
    {
      from: { expr: "vars.parentPostID ? [0] : []" },
      as: "g",
      emit: [
        {
          type: "collectionRun",
          collection: { model: "thread", id: { expr: "vars.parentPostID" } },
          runID: { expr: "vars.parentPostID" },
          pageContext: {
            kind: "comments",
            subject: { model: "post", id: { expr: "vars.parentPostID" } },
          },
        },
      ],
      each: [
        {
          from: {
            expr: "(Array.isArray(input.response.json.data) ? input.response.json.data : []).filter(c => c && c.id && !c.is_delete && vars.strip(c.content))",
          },
          as: "c",
          emit: [
            {
              type: "entity",
              model: "comment",
              id: { expr: "String(c.id)" },
              fields: {
                title: { expr: "vars.strip(c.content).slice(0, 80)" },
                body: { expr: "vars.strip(c.content)", completeness: "complete" },
                authorName: { expr: "(c.author && c.author.name) || undefined" },
                publishedAt: {
                  expr: "typeof c.created_time === 'number' && c.created_time > 0 ? c.created_time : undefined",
                },
                "attribute.authorUserID": {
                  expr: "(c.author && c.author.id) ? String(c.author.id) : undefined",
                },
                "attribute.likes": { expr: "vars.num(c.like_count)" },
                "attribute.comments": { expr: "vars.num(c.child_comment_count)" },
                "attribute.ipLocation": { expr: "vars.ipOf(c)" },
              },
              parent: { model: "post", id: { expr: "vars.parentPostID" } },
            },
            {
              type: "memberOccurrence",
              runID: { expr: "vars.parentPostID" },
              member: { model: "comment", id: { expr: "String(c.id)" } },
              position: { expr: "index" },
            },
          ],
          each: [
            {
              from: {
                expr: "(Array.isArray(c.child_comments) ? c.child_comments : []).filter(r => r && r.id && !r.is_delete && vars.strip(r.content))",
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
                      expr: "(r.reply_comment_id && String(r.reply_comment_id) !== '0' && String(r.reply_comment_id) !== String(r.id)) ? String(r.reply_comment_id) : String(c.id)",
                    },
                  },
                },
              ],
            },
          ],
        },
      ],
    },
  ],
};
