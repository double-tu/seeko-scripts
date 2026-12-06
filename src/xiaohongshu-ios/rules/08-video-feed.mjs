import { detailEntrySourceExpr, noteMediaExpr, parseCountFnExpr, postEngagementFields } from "../helpers.mjs";

export default {
  "id": "video-feed",
  "match": {
    "input": "http.json",
    "host": "rec.xiaohongshu.com",
    "method": "GET",
    "path": "/api/sns/v4/note/videofeed",
    "status": [
      200
    ]
  },
  "vars": {
    "entry": {
      "expr": detailEntrySourceExpr
    },
    "parseCount": {
      "expr": parseCountFnExpr
    }
  },
  "each": [
    {
      "from": {
        "expr": "[0]"
      },
      "as": "pageContextRow",
      "emit": [
        {
          "type": "collectionRun",
          "collection": {
            "model": "home",
            "id": {
              "expr": "'video-feed'"
            }
          },
          "runID": {
            "expr": "input.context.sourceRecordId"
          },
          "pageContext": {
            "kind": "home",
            "entryKind": {
              "expr": "vars.entry.kind"
            }
          },
          "queryText": {
            "expr": "vars.entry.keyword || undefined"
          }
        }
      ],
      "each": [
        {
          "from": {
            "expr": "(Array.isArray(input.response.json.data) ? input.response.json.data : []).filter(n => n && (n.model_type === undefined || n.model_type === 'note') && typeof n.id === 'string' && n.id && (n.title || n.desc))"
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
                  "expr": "n.title || undefined"
                },
                "body": {
                  "expr": "n.desc || undefined",
                  "completeness": "complete"
                },
                "authorName": {
                  "expr": "(n.user && n.user.nickname) || undefined"
                },
                "publishedAt": {
                  "expr": "typeof n.time === 'number' && n.time > 0 ? n.time : undefined"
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
                "expr": "input.context.sourceRecordId"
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
