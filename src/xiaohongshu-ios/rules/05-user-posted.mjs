import { noteMediaExpr, parseCountFnExpr, postEngagementFields } from "../helpers.mjs";

export default {
  "id": "user-posted",
  "match": {
    "input": "http.json",
    "host": "edith.xiaohongshu.com",
    "method": "GET",
    "path": "/api/sns/v4/note/user/posted",
    "status": [
      200
    ]
  },
  "vars": {
    "parseCount": {
      "expr": parseCountFnExpr
    }
  },
  "each": [
    {
      "from": {
        "expr": "input.request.query.user_id ? [0] : []"
      },
      "as": "pageContextRow",
      "emit": [
        {
          "type": "collectionRun",
          "collection": {
            "model": "profile",
            "id": {
              "expr": "input.request.query.user_id"
            }
          },
          "runID": {
            "expr": "input.request.query.user_id"
          },
          "pageContext": {
            "kind": "profile",
            "subject": {
              "model": "user",
              "id": {
                "expr": "input.request.query.user_id"
              }
            },
            "page": {
              "expr": "Number(input.request.query.page) > 0 ? Number(input.request.query.page) : undefined"
            },
            "title": {
              "expr": "(((((input.response.json.data || {}).notes || []).find(n => n && n.user && n.user.nickname) || {}).user || {}).nickname) || undefined"
            }
          }
        }
      ],
      "each": [
        {
          "from": {
            "expr": "(((input.response.json.data || {}).notes) || []).filter(n => n && n.id && (n.display_title || n.title || n.desc))"
          },
          "as": "n",
          "emit": [
            {
              "type": "entity",
              "model": "post",
              "id": {
                "expr": "n.id"
              },
              "fields": {
                "title": {
                  "expr": "(n.display_title || n.title) || undefined"
                },
                "body": {
                  "expr": "n.desc || undefined",
                  "completeness": "preview"
                },
                "authorName": {
                  "expr": "(n.user && n.user.nickname) || undefined"
                },
                "publishedAt": {
                  "expr": "typeof n.create_time === 'number' && n.create_time > 0 ? n.create_time : undefined"
                },
                "canonicalURL": {
                  "expr": "'https://www.xiaohongshu.com/explore/' + n.id"
                },
                "media": {
                  "expr": noteMediaExpr("n.user")
                },
                ...postEngagementFields("n")
              }
            },
            {
              "type": "memberOccurrence",
              "runID": {
                "expr": "input.request.query.user_id"
              },
              "member": {
                "model": "post",
                "id": {
                  "expr": "n.id"
                }
              },
              "position": {
                "expr": "index"
              }
            }
          ]
        }
      ]
    }
  ]
};
