import { noteMediaExpr, parseCountFnExpr, postEngagementFields, postPublishedAtExpr } from "../helpers.mjs";

export default {
  "id": "home-feed",
  "match": {
    "input": "http.json",
    "host": "rec.xiaohongshu.com",
    "method": "GET",
    "path": "/api/sns/v6/homefeed",
    "status": [
      200
    ]
  },
  "vars": {
    "homeNotes": {
      "expr": "(Array.isArray(input.response.json.data) ? input.response.json.data : []).filter(n => n && n.model_type === 'note' && n.id)"
    },
    "parseCount": {
      "expr": parseCountFnExpr
    }
  },
  "each": [
    {
      "from": {
        "expr": "vars.homeNotes.filter(n => n.display_title || n.title || n.desc)"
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
              "expr": postPublishedAtExpr("n")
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
  ],
  "emit": [
    {
      "type": "collectionRun",
      "collection": {
        "model": "home",
        "id": {
          "expr": "'feed'"
        }
      },
      "runID": {
        "expr": "input.context.sourceRecordId"
      },
      "pageContext": {
        "kind": "home",
        "anchorMembers": {
          "expr": "vars.homeNotes.map(n => ({model:'post',id:n.id}))"
        },
        "refreshType": {
          "expr": "Number(input.request.query.refresh_type) === 1 ? 1 : Number(input.request.query.refresh_type) === 2 ? 2 : undefined"
        },
        "previousBegin": {
          "expr": "input.request.query.unread_begin_note_id ? {model:'post',id:input.request.query.unread_begin_note_id} : undefined"
        },
        "previousEnd": {
          "expr": "input.request.query.unread_end_note_id ? {model:'post',id:input.request.query.unread_end_note_id} : undefined"
        }
      }
    }
  ]
};
