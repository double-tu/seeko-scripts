import { commentEngagementFields, commentMediaFnExpr, parseCountFnExpr } from "../helpers.mjs";

export default {
  "id": "sub-comments",
  "match": {
    "input": "http.json",
    "host": "edith.xiaohongshu.com",
    "method": "GET",
    "path": "/api/sns/v3/note/comment/sub_comments",
    "status": [
      200
    ]
  },
  "vars": {
    "rootID": {
      "expr": "input.request.query.comment_id"
    },
    "commentMedia": {
      "expr": commentMediaFnExpr("r")
    },
    "parseCount": {
      "expr": parseCountFnExpr
    }
  },
  "each": [
    {
      "from": {
        "expr": "vars.rootID ? [0] : []"
      },
      "as": "pageContextRow",
      "emit": [
        {
          "type": "collectionRun",
          "collection": {
            "model": "replies",
            "id": {
              "expr": "vars.rootID"
            }
          },
          "runID": {
            "expr": "vars.rootID"
          },
          "pageContext": {
            "kind": "replies",
            "subject": {
              "model": "comment",
              "id": {
                "expr": "vars.rootID"
              }
            }
          }
        }
      ],
      "each": [
        {
          "from": {
            "expr": "vars.rootID ? (((input.response.json.data || {}).comments) || []).filter(r => r && typeof r.id === 'string' && r.id.trim() && ((typeof r.content === 'string' && r.content.trim()) || (vars.commentMedia(r) || []).some(m => m.role !== 'avatar'))) : []"
          },
          "as": "r",
          "emit": [
            {
              "type": "entity",
              "model": "comment",
              "id": {
                "expr": "r.id"
              },
              "fields": {
                "title": {
                  "expr": "typeof r.content === 'string' && r.content.trim() ? r.content.slice(0, 80) : '图片评论'"
                },
                "body": {
                  "expr": "typeof r.content === 'string' ? r.content : undefined",
                  "completeness": "complete"
                },
                "authorName": {
                  "expr": "(r.user && r.user.nickname) || undefined"
                },
                "publishedAt": {
                  "expr": "typeof r.time === 'number' && r.time > 0 ? r.time : undefined"
                },
                "attribute.authorUserID": {
                  "expr": "(r.user && r.user.userid) || undefined"
                },
                "media": {
                  "expr": "vars.commentMedia(r)"
                },
                ...commentEngagementFields("r")
              },
              "parent": {
                "model": "comment",
                "id": {
                  "expr": "(r.target_comment && typeof r.target_comment.id === 'string' && r.target_comment.id && r.target_comment.id !== r.id) ? r.target_comment.id : vars.rootID"
                }
              }
            },
            {
              "type": "memberOccurrence",
              "runID": {
                "expr": "vars.rootID"
              },
              "member": {
                "model": "comment",
                "id": {
                  "expr": "r.id"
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
