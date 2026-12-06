import { detailEntrySourceExpr, noteMediaExpr, parseCountFnExpr, postEngagementFields } from "../helpers.mjs";

export default {
  "id": "note-detail",
  "match": {
    "input": "http.json",
    "host": "edith.xiaohongshu.com",
    "method": "GET",
    "path": "/api/sns/v1/note/imagefeed",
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
        "expr": "input.request.query.note_id ? [0] : []"
      },
      "as": "pageContextRow",
      "emit": [
        {
          "type": "collectionRun",
          "collection": {
            "model": "detail",
            "id": {
              "expr": "input.request.query.note_id"
            }
          },
          "runID": {
            "expr": "input.context.sourceRecordId"
          },
          "pageContext": {
            "kind": "detail",
            "subject": {
              "model": "post",
              "id": {
                "expr": "input.request.query.note_id"
              }
            },
            "entryKind": {
              "expr": "vars.entry.kind"
            },
            "searchID": {
              "expr": "vars.entry.searchID"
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
            "expr": "(Array.isArray(input.response.json.data) ? input.response.json.data : []).filter(g => g && Array.isArray(g.note_list))"
          },
          "as": "g",
          "each": [
            {
              "from": {
                "expr": "g.note_list.filter(n => n && n.id && (n.title || n.desc))"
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
                      "expr": "(g.user && g.user.nickname) || undefined"
                    },
                    "publishedAt": {
                      "expr": "typeof n.time === 'number' && n.time > 0 ? n.time : undefined"
                    },
                    "canonicalURL": {
                      "expr": "'https://www.xiaohongshu.com/explore/' + n.id"
                    },
                    "media": {
                      "expr": noteMediaExpr("g.user")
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
    }
  ]
};
